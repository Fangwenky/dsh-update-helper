import {
  type DshDefineToolFn,
  type DshDisposable,
  type DshEventOptions,
  type DshHostContextLike,
  type DshLoggerLike,
  type DshPluginInventoryLike,
  type DshPluginManagerLike,
  type DshToolsServiceLike,
  type DshWebServerLike,
  type PreflightService,
  type TransactionService,
  safeGetOptionalService,
} from '../core/contracts.js';
import type { UpgradeExecutionState } from '../core/types.js';
import { type HostRuntimeState, createHostRuntimeState, registerHostHttpApi } from './httpApi.js';
import { type ToolApprovalHook, registerModelTools } from './modelTools.js';

export const name = 'dsh-update-helper' as const;

/**
 * Cordis v4 `inject` MUST be an array of required service names (never `{ optional: [...] }`).
 * Keeping `inject = []` ensures immediate activation on Desktop / Web / Headless / SDK profiles
 * without stalling on "Waiting for dependencies". Optional services are bound via `ctx.inject(...)`.
 */
export const inject = [] as const;

export interface DshUpdateHelperServices {
  readonly preflight: PreflightService;
  readonly tx: TransactionService;
}

export interface DshUpdateHelperPluginConfig {
  readonly services?: Partial<DshUpdateHelperServices>;
  readonly autoResumeDesktopPlan?: boolean;
  readonly resumeCheckDelayMs?: number;
  readonly allowedOrigins?: readonly string[];
  readonly trustedHosts?: readonly string[];
  readonly approvalHook?: ToolApprovalHook;
  readonly defineTool?: DshDefineToolFn;
  readonly onDesktopPlanResumed?: (state: UpgradeExecutionState | null) => void;
}

export interface DshUpdateHelperPluginHandle {
  readonly degraded: boolean;
  readonly runtimeState: HostRuntimeState;
  readonly dispose: () => void;
  readonly waitForStartupTasks: () => Promise<void>;
}

const DEFAULT_EVENT_OPTIONS: DshEventOptions = { prepend: false };

function invokeDisposable(disposable: unknown): void {
  if (typeof disposable === 'function') {
    (disposable as () => void)();
  } else if (
    disposable &&
    typeof disposable === 'object' &&
    'dispose' in disposable &&
    typeof (disposable as { dispose?: unknown }).dispose === 'function'
  ) {
    (disposable as { dispose: () => void }).dispose();
  }
}

/**
 * Probes an optional host service safely across DSH v0.2.x / v0.3.x / v0.4.x contexts:
 * prefers Cordis v4 `ctx.get(key)` (with `remote:*` / `remote.*` aliases) inside `try/catch`
 * and falls back to `ctx[key]` inside `try/catch` ONLY when `ctx.get` is absent.
 */
export function probeHostService<T>(
  ctx: DshHostContextLike | undefined,
  serviceKey: string,
): T | undefined {
  return safeGetOptionalService<T>(ctx, serviceKey, true);
}

function probeWebServer(ctx: DshHostContextLike | undefined): DshWebServerLike | undefined {
  return (
    probeHostService<DshWebServerLike>(ctx, 'webServer') ??
    probeHostService<DshWebServerLike>(ctx, 'webserver')
  );
}

/**
 * Resolves optional plugin manager and inventory handles across 0.2.x / 0.3.x / 0.4.x contexts.
 */
export function resolveOptionalHostAdapters(ctx: DshHostContextLike): {
  readonly pluginManager?: DshPluginManagerLike;
  readonly pluginInventory?: DshPluginInventoryLike;
} {
  return {
    pluginManager: probeHostService<DshPluginManagerLike>(ctx, 'pluginManager'),
    pluginInventory: probeHostService<DshPluginInventoryLike>(ctx, 'pluginInventory'),
  };
}

/**
 * Cordis host plugin entrypoint for `dsh-update-helper`.
 * - Zero hard dependency on any DSH internal package (soft `ctx.inject` + structural types).
 * - Uses v0.2/v0.3/v0.4-safe `EventOptions` objects for all event subscriptions.
 * - Gracefully degrades to read-only hints if `PreflightService` / `TransactionService` are absent.
 * - Automatically resumes `pending-plan.json` on Desktop first boot when detected.
 * - Cleans up all routes, model tools, event listeners, and timers on unload (including scoped hot-reload).
 */
export function apply(
  ctx: DshHostContextLike,
  config: DshUpdateHelperPluginConfig = {},
): DshUpdateHelperPluginHandle {
  let logger: DshLoggerLike | undefined;
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger(name) : undefined;
  } catch {
    logger = undefined;
  }
  const runtimeState = createHostRuntimeState();
  const disposables: unknown[] = [];
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  const startupPromises: Promise<void>[] = [];

  const preflight = config.services?.preflight;
  const tx = config.services?.tx;
  const degraded = !preflight || !tx;

  let disposed = false;
  let httpApiDispose: (() => void) | null = null;
  let modelToolsDispose: (() => void) | null = null;
  let mountedWebServer: DshWebServerLike | null = null;
  let mountedToolsService: DshToolsServiceLike | null = null;
  let legacyLowerWebInjectHandle: unknown = null;
  let connectionAuthContext: DshHostContextLike | undefined;

  const trackDisposable = (handle: unknown): void => {
    if (handle === undefined || handle === null) {
      return;
    }
    if (disposed) {
      invokeDisposable(handle);
      return;
    }
    disposables.push(handle as DshDisposable);
  };

  const attachScopedDispose = (
    scopedCtx: DshHostContextLike | undefined,
    teardown: () => void,
  ): (() => void) => {
    let offScoped: unknown;
    let done = false;
    const wrapped = (): void => {
      if (done) {
        return;
      }
      done = true;
      if (offScoped !== undefined && offScoped !== null) {
        const handle = offScoped;
        offScoped = undefined;
        try {
          invokeDisposable(handle);
        } catch {
          // Ignore scoped listener cleanup error.
        }
      }
      teardown();
    };

    if (scopedCtx && scopedCtx !== ctx) {
      if (typeof scopedCtx.effect === 'function') {
        offScoped = scopedCtx.effect(() => wrapped);
      } else if (typeof scopedCtx.on === 'function') {
        offScoped = scopedCtx.on('dispose', wrapped, DEFAULT_EVENT_OPTIONS);
      }
    }
    return wrapped;
  };

  const mountWebserver = (
    webserver: DshWebServerLike | undefined,
    scopedCtx?: DshHostContextLike,
  ): (() => void) | undefined => {
    if (!webserver || disposed || httpApiDispose || mountedWebServer === webserver) {
      return undefined;
    }
    mountedWebServer = webserver;
    let teardown: () => void;
    try {
      teardown = registerHostHttpApi(webserver, {
        preflight,
        tx,
        state: runtimeState,
        logger,
        allowedOrigins: config.allowedOrigins,
        trustedHosts: config.trustedHosts,
        hostContext: scopedCtx ?? ctx,
        connectionContext: () => connectionAuthContext,
      });
    } catch (error) {
      mountedWebServer = null;
      throw error;
    }
    const release = attachScopedDispose(scopedCtx, () => {
      if (httpApiDispose === release) {
        httpApiDispose = null;
      }
      if (mountedWebServer === webserver) {
        mountedWebServer = null;
      }
      teardown();
    });
    httpApiDispose = release;
    if (legacyLowerWebInjectHandle !== null && legacyLowerWebInjectHandle !== undefined) {
      const staleHandle = legacyLowerWebInjectHandle;
      legacyLowerWebInjectHandle = null;
      try {
        invokeDisposable(staleHandle);
      } catch {
        // Ignore fallback inject cleanup error.
      }
    }
    return release;
  };

  const mountTools = (
    tools: DshToolsServiceLike | undefined,
    scopedCtx?: DshHostContextLike,
  ): (() => void) | undefined => {
    if (!tools || disposed || modelToolsDispose || mountedToolsService === tools) {
      return undefined;
    }
    mountedToolsService = tools;
    let teardown: () => void;
    try {
      teardown = registerModelTools(tools, {
        preflight,
        tx,
        state: runtimeState,
        logger,
        approvalHook: config.approvalHook,
        defineTool: config.defineTool,
      });
    } catch (error) {
      mountedToolsService = null;
      throw error;
    }
    const release = attachScopedDispose(scopedCtx, () => {
      if (modelToolsDispose === release) {
        modelToolsDispose = null;
      }
      if (mountedToolsService === tools) {
        mountedToolsService = null;
      }
      teardown();
    });
    modelToolsDispose = release;
    return release;
  };

  if (degraded) {
    logger?.warn(
      '[dsh-update-helper] Started in read-only degraded mode: PreflightService and/or TransactionService were not injected. Host endpoints and tools will stay safe without mutating the host.',
    );
  }

  // Optional scoped binding for `connection` + `connection.authentication` so Cordis v4
  // `connection.admit()` has its required sibling service injected when invoked without a peer.
  if (typeof ctx.inject === 'function') {
    try {
      const injectConnectionAuthHandle = ctx.inject(
        ['connection', 'connection.authentication'],
        (scopedConnCtx) => {
          if (disposed) {
            return undefined;
          }
          connectionAuthContext = scopedConnCtx;
          return attachScopedDispose(scopedConnCtx, () => {
            if (connectionAuthContext === scopedConnCtx) {
              connectionAuthContext = undefined;
            }
          });
        },
      );
      trackDisposable(injectConnectionAuthHandle);
    } catch {
      // Ignore if host context does not support optional dot-separated service injection.
    }
  }

  // Primary live path: Cordis v4 `ctx.inject(['webServer'], ...)` (camelCase S).
  if (typeof ctx.inject === 'function') {
    const injectWebHandle = ctx.inject(['webServer'], (scopedCtx) => {
      const server = probeWebServer(scopedCtx) ?? probeWebServer(ctx);
      return mountWebserver(server, scopedCtx);
    });
    trackDisposable(injectWebHandle);
  }
  // Direct / remote fallback probing (`webServer`, `webserver`, `remote:*`, `remote.*`, `ctx.get`).
  if (!httpApiDispose) {
    const directOrRemoteWebserver = probeWebServer(ctx);
    if (directOrRemoteWebserver) {
      trackDisposable(mountWebserver(directOrRemoteWebserver));
    }
  }
  // Legacy lowercase `ctx.inject(['webserver'], ...)` fallback for older stubs/mocks.
  if (!httpApiDispose && typeof ctx.inject === 'function') {
    const lowerHandle = ctx.inject(['webserver'], (scopedCtx) => {
      const server = probeWebServer(scopedCtx) ?? probeWebServer(ctx);
      return mountWebserver(server, scopedCtx);
    });
    if (!httpApiDispose) {
      legacyLowerWebInjectHandle = lowerHandle;
    }
    trackDisposable(lowerHandle);
  }

  // Soft-inject model tools service (with fallback probing for remote:tools / remote.tools / ctx.get).
  if (typeof ctx.inject === 'function') {
    const injectToolsHandle = ctx.inject(['tools'], (scopedCtx) => {
      const toolsService =
        probeHostService<DshToolsServiceLike>(scopedCtx, 'tools') ??
        probeHostService<DshToolsServiceLike>(ctx, 'tools');
      return mountTools(toolsService, scopedCtx);
    });
    trackDisposable(injectToolsHandle);
  }
  if (!modelToolsDispose) {
    const directOrRemoteTools = probeHostService<DshToolsServiceLike>(ctx, 'tools');
    if (directOrRemoteTools) {
      trackDisposable(mountTools(directOrRemoteTools));
    }
  }

  // Probe optional pluginManager / pluginInventory without hard requirements.
  const optionalAdapters = resolveOptionalHostAdapters(ctx);
  if (!optionalAdapters.pluginManager && !optionalAdapters.pluginInventory) {
    logger?.debug?.(
      '[dsh-update-helper] pluginManager/pluginInventory not exposed on host context; relying on injected services.',
    );
  }

  // Desktop first-boot pending-plan.json automatic resume check.
  if (tx && config.autoResumeDesktopPlan !== false) {
    const runDesktopResumeCheck = async (): Promise<void> => {
      if (disposed) {
        return;
      }
      try {
        const pendingPlan = await tx.checkPendingDesktopPlan();
        if (disposed || !pendingPlan) {
          return;
        }
        if (
          pendingPlan.status === 'awaiting-desktop-restart' ||
          pendingPlan.status === 'resuming'
        ) {
          logger?.info(
            `[dsh-update-helper] Detected pending Desktop upgrade plan ${pendingPlan.planId} (${pendingPlan.fromDshVersion} -> ${pendingPlan.targetDshVersion}); resuming post-boot steps.`,
          );
          const resumedState = await tx.resumePendingDesktopPlan();
          if (!disposed) {
            runtimeState.invalidateReports(pendingPlan.profile);
            config.onDesktopPlanResumed?.(resumedState);
          }
        }
      } catch (error) {
        logger?.error(
          '[dsh-update-helper] Failed while checking/resuming pending Desktop plan:',
          error instanceof Error ? error.message : String(error),
        );
      }
    };

    const delayMs = config.resumeCheckDelayMs ?? 0;
    if (delayMs > 0) {
      const deferred = new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          resolve();
        };
        const timer = setTimeout(() => {
          timers.delete(timer);
          void runDesktopResumeCheck().finally(finish);
        }, delayMs);
        timer.unref?.();
        timers.set(timer, finish);
      });
      startupPromises.push(deferred);
    } else {
      startupPromises.push(runDesktopResumeCheck());
    }
  }

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    connectionAuthContext = undefined;

    for (const [timer, resolveTimer] of timers.entries()) {
      clearTimeout(timer);
      resolveTimer();
    }
    timers.clear();

    if (httpApiDispose) {
      try {
        httpApiDispose();
      } catch {
        // Ignore teardown errors during unload.
      }
    }
    if (modelToolsDispose) {
      try {
        modelToolsDispose();
      } catch {
        // Ignore teardown errors during unload.
      }
    }

    while (disposables.length > 0) {
      const handle = disposables.pop();
      try {
        invokeDisposable(handle);
      } catch {
        // Ignore teardown errors during unload.
      }
    }

    runtimeState.clear();
  };

  // Subscribe to host dispose event strictly using EventOptions object (never boolean 3rd arg),
  // falling back to Cordis v4 ctx.effect when ctx.on is absent.
  if (typeof ctx.on === 'function') {
    const offDispose = ctx.on('dispose', dispose, DEFAULT_EVENT_OPTIONS);
    trackDisposable(offDispose);
  } else if (typeof ctx.effect === 'function') {
    const offDispose = ctx.effect(() => dispose);
    trackDisposable(offDispose);
  }

  return {
    degraded,
    runtimeState,
    dispose,
    waitForStartupTasks: async (): Promise<void> => {
      await Promise.allSettled(startupPromises);
    },
  };
}

/**
 * Convenience factory used by Stage 2 `bootstrap.ts` to bind concrete `PreflightService` and
 * `TransactionService` implementations into a Cordis-compatible plugin object.
 */
export function createUpdateHelperPlugin(defaultConfig: DshUpdateHelperPluginConfig = {}): {
  readonly name: typeof name;
  readonly inject: typeof inject;
  readonly apply: (
    ctx: DshHostContextLike,
    overrideConfig?: DshUpdateHelperPluginConfig,
  ) => DshUpdateHelperPluginHandle;
} {
  return {
    name,
    inject,
    apply(ctx: DshHostContextLike, overrideConfig?: DshUpdateHelperPluginConfig) {
      const mergedServices =
        defaultConfig.services || overrideConfig?.services
          ? {
              ...defaultConfig.services,
              ...overrideConfig?.services,
            }
          : undefined;
      return apply(ctx, {
        ...defaultConfig,
        ...overrideConfig,
        services: mergedServices,
      });
    },
  };
}
