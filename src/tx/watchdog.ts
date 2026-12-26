import type { DshPluginInventoryEntryLike, DshPluginInventoryLike } from '../core/index.js';
import { type PidAliveChecker, defaultIsPidAlive } from './lockfile.js';

export const DEFAULT_WATCHDOG_TIMEOUT_MS = 20_000;
export const DEFAULT_WATCHDOG_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_WATCHDOG_HTTP_TIMEOUT_MS = 3_000;

export type WatchdogFailureReason =
  | 'host-exited'
  | 'http-unhealthy'
  | 'failed-plugins'
  | 'timeout'
  | 'probe-error';

export interface WatchdogHttpProbeResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly detail?: string;
}

export interface WatchdogProbeOptions {
  /** PID of the newly started host process (checked via `process.kill(pid, 0)`). */
  readonly hostPid?: number;
  /** Optional local HTTP health endpoint URL (e.g. `http://127.0.0.1:3000/health`). */
  readonly healthUrl?: string;
  /** Optional custom HTTP health probe (takes precedence over `healthUrl`). */
  readonly httpProbe?: () => Promise<WatchdogHttpProbeResult | boolean>;
  /** Optional Cordis `pluginInventory` service to verify zero plugins are in `failed` state. */
  readonly pluginInventory?: DshPluginInventoryLike;
  /** Optional custom async callback returning plugin inventory entries. */
  readonly getPluginInventory?: () =>
    | Promise<readonly DshPluginInventoryEntryLike[]>
    | readonly DshPluginInventoryEntryLike[];
  /** Total health-check window in milliseconds (default 20_000 ms, within 15–30s). */
  readonly timeoutMs?: number;
  /** Delay between probe attempts in milliseconds (default 1_000 ms). */
  readonly pollIntervalMs?: number;
  /** Per-request HTTP probe timeout in milliseconds (default 3_000 ms). */
  readonly httpTimeoutMs?: number;
  /** Number of consecutive healthy checks required before declaring success (default 1). */
  readonly requiredConsecutiveSuccesses?: number;
  readonly isPidAlive?: PidAliveChecker;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onLog?: (line: string) => void;
}

export interface WatchdogResult {
  readonly healthy: boolean;
  readonly elapsedMs: number;
  readonly attempts: number;
  readonly reason?: WatchdogFailureReason;
  readonly failedPlugins: readonly string[];
  readonly detail: string;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAllowedHealthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
    }
    return false;
  } catch {
    return false;
  }
}

async function defaultHttpProbe(
  healthUrl: string,
  httpTimeoutMs: number,
): Promise<WatchdogHttpProbeResult> {
  if (!isAllowedHealthUrl(healthUrl)) {
    return {
      ok: false,
      detail: `Refusing non-local/insecure health endpoint URL: ${healthUrl}`,
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), httpTimeoutMs);
  try {
    const response = await fetch(healthUrl, {
      method: 'GET',
      signal: controller.signal,
    });
    return {
      ok: response.ok,
      status: response.status,
      detail: response.ok
        ? `HTTP ${response.status} OK`
        : `HTTP health endpoint returned status ${response.status}`,
    };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readInventoryEntries(
  options: WatchdogProbeOptions,
): Promise<readonly DshPluginInventoryEntryLike[] | null> {
  if (options.getPluginInventory) {
    return await options.getPluginInventory();
  }
  if (!options.pluginInventory) {
    return null;
  }
  if (typeof options.pluginInventory.listPlugins === 'function') {
    return await options.pluginInventory.listPlugins();
  }
  if (typeof options.pluginInventory.entries === 'function') {
    return [...options.pluginInventory.entries()];
  }
  return null;
}

/**
 * Post-upgrade health watchdog (`15–30s` configurable window, default 20s).
 * Probes host process liveness, optional HTTP health endpoint, and optional `pluginInventory`
 * (verifying no active plugin has `FiberState === 'failed'`).
 */
export async function runWatchdog(options: WatchdogProbeOptions = {}): Promise<WatchdogResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WATCHDOG_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_WATCHDOG_POLL_INTERVAL_MS;
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_WATCHDOG_HTTP_TIMEOUT_MS;
  const requiredSuccesses = Math.max(1, options.requiredConsecutiveSuccesses ?? 1);
  const checkAlive = options.isPidAlive ?? defaultIsPidAlive;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Watchdog timeoutMs must be a positive finite number, got: ${timeoutMs}`);
  }

  const startedAt = now();
  let attempts = 0;
  let consecutiveSuccesses = 0;
  let lastReason: WatchdogFailureReason = 'timeout';
  let lastDetail = `Watchdog timed out after ${timeoutMs}ms waiting for host readiness.`;

  while (true) {
    attempts += 1;
    const elapsedMs = Math.max(0, now() - startedAt);

    // 1. Check host PID liveness (immediate fail on premature exit/crash).
    if (options.hostPid !== undefined) {
      if (!checkAlive(options.hostPid)) {
        const detail = `New host process (pid=${options.hostPid}) exited unexpectedly after ${elapsedMs}ms.`;
        options.onLog?.(detail);
        return {
          healthy: false,
          elapsedMs,
          attempts,
          reason: 'host-exited',
          failedPlugins: [],
          detail,
        };
      }
    }

    // 2. Check HTTP health endpoint if configured.
    let httpOk = true;
    if (options.httpProbe || options.healthUrl) {
      try {
        const rawResult = options.httpProbe
          ? await options.httpProbe()
          : await defaultHttpProbe(options.healthUrl as string, httpTimeoutMs);
        const result: WatchdogHttpProbeResult =
          typeof rawResult === 'boolean' ? { ok: rawResult } : rawResult;
        if (!result.ok) {
          httpOk = false;
          consecutiveSuccesses = 0;
          lastReason = 'http-unhealthy';
          lastDetail =
            result.detail ??
            `HTTP health check failed${result.status !== undefined ? ` (status ${result.status})` : ''}.`;
          options.onLog?.(`Watchdog attempt #${attempts}: ${lastDetail}`);
        }
      } catch (error) {
        httpOk = false;
        consecutiveSuccesses = 0;
        lastReason = 'probe-error';
        lastDetail = `HTTP health probe threw: ${error instanceof Error ? error.message : String(error)}`;
        options.onLog?.(`Watchdog attempt #${attempts}: ${lastDetail}`);
      }
    }

    // 3. Check Cordis pluginInventory for any `failed` FiberState.
    let inventoryReady = true;
    if (httpOk && (options.getPluginInventory || options.pluginInventory)) {
      try {
        const entries = await readInventoryEntries(options);
        if (entries) {
          const failedEntries = entries.filter((entry) => entry.state === 'failed');
          if (failedEntries.length > 0) {
            const failedPlugins = failedEntries.map(
              (entry) => entry.packageName ?? entry.name ?? entry.id,
            );
            const detail = `Plugin inventory reported failed plugin(s): ${failedPlugins.join(', ')}.`;
            options.onLog?.(detail);
            return {
              healthy: false,
              elapsedMs: Math.max(0, now() - startedAt),
              attempts,
              reason: 'failed-plugins',
              failedPlugins,
              detail,
            };
          }

          const stillLoading = entries.some(
            (entry) => entry.state === 'loading' || entry.state === 'pending',
          );
          if (stillLoading) {
            inventoryReady = false;
            consecutiveSuccesses = 0;
            lastReason = 'timeout';
            lastDetail = 'Waiting for plugins to finish loading in pluginInventory.';
            options.onLog?.(`Watchdog attempt #${attempts}: ${lastDetail}`);
          }
        }
      } catch (error) {
        inventoryReady = false;
        consecutiveSuccesses = 0;
        lastReason = 'probe-error';
        lastDetail = `Plugin inventory probe failed: ${error instanceof Error ? error.message : String(error)}`;
        options.onLog?.(`Watchdog attempt #${attempts}: ${lastDetail}`);
      }
    }

    if (httpOk && inventoryReady) {
      consecutiveSuccesses += 1;
      if (consecutiveSuccesses >= requiredSuccesses) {
        const finalElapsed = Math.max(0, now() - startedAt);
        const detail = `Host health verified after ${attempts} probe(s) (${finalElapsed}ms).`;
        options.onLog?.(detail);
        return {
          healthy: true,
          elapsedMs: finalElapsed,
          attempts,
          failedPlugins: [],
          detail,
        };
      }
    }

    const afterAttemptElapsed = Math.max(0, now() - startedAt);
    if (afterAttemptElapsed >= timeoutMs) {
      const detail = `Watchdog failed after ${afterAttemptElapsed}ms (${attempts} attempts): ${lastDetail}`;
      options.onLog?.(detail);
      return {
        healthy: false,
        elapsedMs: afterAttemptElapsed,
        attempts,
        reason: lastReason,
        failedPlugins: [],
        detail,
      };
    }

    const remainingMs = Math.max(0, timeoutMs - afterAttemptElapsed);
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }
}
