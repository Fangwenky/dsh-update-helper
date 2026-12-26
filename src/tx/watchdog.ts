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
  | 'probe-error'
  | 'aborted';

export interface WatchdogHttpProbeResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly detail?: string;
}

export interface WatchdogProbeOptions {
  /** PID of the newly started host process (checked via `process.kill(pid, 0)`). */
  readonly hostPid?: number;
  /** Optional local loopback HTTP/HTTPS health endpoint URL (e.g. `http://127.0.0.1:3000/health`). */
  readonly healthUrl?: string;
  /** Optional custom HTTP health probe (takes precedence over `healthUrl`). */
  readonly httpProbe?: () => Promise<WatchdogHttpProbeResult | boolean>;
  /** Optional Cordis `pluginInventory` service to verify zero non-excluded plugins are `failed`. */
  readonly pluginInventory?: DshPluginInventoryLike;
  /** Optional custom async callback returning plugin inventory entries. */
  readonly getPluginInventory?: () =>
    | Promise<readonly DshPluginInventoryEntryLike[]>
    | readonly DshPluginInventoryEntryLike[];
  /**
   * [P1-13]: Plugin IDs/package names to ignore during failure detection (e.g., quarantined,
   * pre-disabled, or baseline pre-failed plugins before the upgrade began).
   */
  readonly ignoredPluginIds?: readonly string[];
  /** Optional AbortSignal to cancel watchdog probing cleanly. */
  readonly signal?: AbortSignal;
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

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * [P2-7]: Permits ONLY local loopback endpoints (`127.0.0.1`, `localhost`, `::1`, `[::1]`) on
 * `http:` or `https:` to prevent SSRF via external health URLs.
 */
export function isAllowedHealthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

async function defaultHttpProbe(
  healthUrl: string,
  httpTimeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<WatchdogHttpProbeResult> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (outerSignal?.aborted) {
    controller.abort();
  } else {
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  }

  const timer = setTimeout(() => controller.abort(), httpTimeoutMs);
  let response: Response | undefined;
  try {
    response = await fetch(healthUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
    });
    const ok = response.status >= 200 && response.status < 300;
    return {
      ok,
      status: response.status,
      detail: ok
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
    outerSignal?.removeEventListener('abort', onOuterAbort);
    // [P2-7]: Cancel body stream to avoid leaking sockets/handles.
    await response?.body?.cancel().catch(() => undefined);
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

function assertPositiveFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Watchdog ${label} must be a positive finite number, got: ${String(value)}`);
  }
}

/**
 * Post-upgrade health watchdog (`15–30s` configurable window, default 20s).
 * Probes host process liveness, optional local loopback HTTP health endpoint, and optional
 * `pluginInventory` (excluding disabled/quarantined/baseline-failed plugins).
 */
export async function runWatchdog(options: WatchdogProbeOptions = {}): Promise<WatchdogResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WATCHDOG_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_WATCHDOG_POLL_INTERVAL_MS;
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_WATCHDOG_HTTP_TIMEOUT_MS;
  const requiredSuccesses = options.requiredConsecutiveSuccesses ?? 1;
  const checkAlive = options.isPidAlive ?? defaultIsPidAlive;
  const now = options.now ?? (() => Date.now());
  const signal = options.signal;
  const sleep = options.sleep ?? ((ms: number) => sleepWithAbort(ms, signal));

  // [P1-13]: Validate all timing & threshold options upfront.
  assertPositiveFinite(timeoutMs, 'timeoutMs');
  assertPositiveFinite(pollIntervalMs, 'pollIntervalMs');
  assertPositiveFinite(httpTimeoutMs, 'httpTimeoutMs');
  if (!Number.isInteger(requiredSuccesses) || requiredSuccesses < 1) {
    throw new Error(
      `Watchdog requiredConsecutiveSuccesses must be a positive integer, got: ${String(requiredSuccesses)}`,
    );
  }

  // [P2-7]: Fail fast on disallowed/invalid healthUrl instead of polling until timeout.
  if (
    !options.httpProbe &&
    options.healthUrl !== undefined &&
    !isAllowedHealthUrl(options.healthUrl)
  ) {
    const detail = `Refusing non-loopback or invalid health endpoint URL: ${options.healthUrl}`;
    options.onLog?.(detail);
    return {
      healthy: false,
      elapsedMs: 0,
      attempts: 0,
      reason: 'probe-error',
      failedPlugins: [],
      detail,
    };
  }

  const ignoredSet = new Set<string>(options.ignoredPluginIds ?? []);
  const startedAt = now();
  let attempts = 0;
  let consecutiveSuccesses = 0;
  let lastDetail = `Watchdog timed out after ${timeoutMs}ms waiting for host readiness.`;

  while (true) {
    if (signal?.aborted) {
      const elapsedMs = Math.max(0, now() - startedAt);
      const detail = `Watchdog aborted after ${elapsedMs}ms.`;
      options.onLog?.(detail);
      return {
        healthy: false,
        elapsedMs,
        attempts,
        reason: 'aborted',
        failedPlugins: [],
        detail,
      };
    }

    attempts += 1;
    const elapsedMs = Math.max(0, now() - startedAt);

    // 1. Check host PID liveness (wrapped in try/catch per [P1-13]).
    if (options.hostPid !== undefined) {
      let alive: boolean;
      try {
        alive = checkAlive(options.hostPid);
      } catch (aliveErr) {
        const detail = `Host PID liveness check threw for pid=${options.hostPid}: ${aliveErr instanceof Error ? aliveErr.message : String(aliveErr)}`;
        options.onLog?.(detail);
        return {
          healthy: false,
          elapsedMs,
          attempts,
          reason: 'probe-error',
          failedPlugins: [],
          detail,
        };
      }

      if (!alive) {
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
          : await defaultHttpProbe(options.healthUrl as string, httpTimeoutMs, signal);
        const result: WatchdogHttpProbeResult =
          typeof rawResult === 'boolean' ? { ok: rawResult } : rawResult;
        if (!result.ok) {
          httpOk = false;
          consecutiveSuccesses = 0;
          lastDetail =
            result.detail ??
            `HTTP health check failed${result.status !== undefined ? ` (status ${result.status})` : ''}.`;
          options.onLog?.(`Watchdog attempt #${attempts}: ${lastDetail}`);
        }
      } catch (error) {
        httpOk = false;
        consecutiveSuccesses = 0;
        lastDetail = `HTTP health probe threw: ${error instanceof Error ? error.message : String(error)}`;
        options.onLog?.(`Watchdog attempt #${attempts}: ${lastDetail}`);
      }
    }

    // 3. Check Cordis pluginInventory for any non-excluded `failed` FiberState.
    let inventoryReady = true;
    if (httpOk && (options.getPluginInventory || options.pluginInventory)) {
      try {
        const entries = await readInventoryEntries(options);
        if (entries) {
          const isIgnored = (entry: DshPluginInventoryEntryLike): boolean =>
            ignoredSet.has(entry.id) ||
            (entry.name !== undefined && ignoredSet.has(entry.name)) ||
            (entry.packageName !== undefined && ignoredSet.has(entry.packageName));

          const activeEntries = entries.filter(
            (entry) => entry.state !== 'disabled' && !isIgnored(entry),
          );
          const failedEntries = activeEntries.filter((entry) => entry.state === 'failed');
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

          const stillLoading = activeEntries.some(
            (entry) => entry.state === 'loading' || entry.state === 'pending',
          );
          if (stillLoading) {
            inventoryReady = false;
            consecutiveSuccesses = 0;
            lastDetail = 'Waiting for plugins to finish loading in pluginInventory.';
            options.onLog?.(`Watchdog attempt #${attempts}: ${lastDetail}`);
          }
        }
      } catch (error) {
        inventoryReady = false;
        consecutiveSuccesses = 0;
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
      const detail = `Watchdog timed out after ${afterAttemptElapsed}ms (${attempts} attempts): ${lastDetail}`;
      options.onLog?.(detail);
      return {
        healthy: false,
        elapsedMs: afterAttemptElapsed,
        attempts,
        reason: 'timeout',
        failedPlugins: [],
        detail,
      };
    }

    const remainingMs = Math.max(0, timeoutMs - afterAttemptElapsed);
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }
}
