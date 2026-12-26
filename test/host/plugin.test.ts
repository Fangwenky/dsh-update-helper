import { describe, expect, it, vi } from 'vitest';
import type {
  DshEventOptions,
  DshHostContextLike,
  DshModelToolDefinition,
  DshWebRouteDefinition,
  PreflightService,
  TransactionService,
} from '../../src/core/contracts.js';
import type { PendingDesktopPlan, UpgradeExecutionState } from '../../src/core/types.js';
import pluginDefault, {
  apply,
  createUpdateHelperPlugin,
  inject,
  name,
  probeHostService,
} from '../../src/host/index.js';

function createMockHostContext(overrides: Partial<DshHostContextLike> = {}) {
  const routes: DshWebRouteDefinition[] = [];
  const tools: DshModelToolDefinition[] = [];
  const disposedRoutes: string[] = [];
  const disposedTools: string[] = [];
  const onCalls: Array<{
    event: string;
    listener: (...args: unknown[]) => unknown;
    options: unknown;
  }> = [];
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  const webserver = {
    registerRoute(route: DshWebRouteDefinition) {
      routes.push(route);
      return () => disposedRoutes.push(`${route.method} ${route.path}`);
    },
  };

  const toolsService = {
    registerTool(tool: DshModelToolDefinition) {
      tools.push(tool);
      return () => disposedTools.push(tool.name);
    },
  };

  const ctx: DshHostContextLike = {
    webserver,
    tools: toolsService,
    logger: () => logger,
    inject: vi.fn((deps: readonly string[], cb: (scopedCtx: DshHostContextLike) => unknown) => {
      const hasAll = deps.every((dep: string) => dep in ctx && ctx[dep] !== undefined);
      if (hasAll) {
        return cb(ctx);
      }
      return () => undefined;
    }),
    on: vi.fn(
      (event: string, listener: (...args: unknown[]) => unknown, options?: DshEventOptions) => {
        onCalls.push({ event, listener, options });
        return () => undefined;
      },
    ),
    ...overrides,
  };

  return { ctx, routes, tools, disposedRoutes, disposedTools, onCalls, logger };
}

function createMinimalServices(pendingPlan: PendingDesktopPlan | null = null) {
  const resumedState: UpgradeExecutionState = {
    executionId: 'exec-resume-01',
    planId: pendingPlan?.planId ?? 'plan-01',
    track: 'electron-desktop',
    profile: 'desktop',
    fromDshVersion: '0.3.5',
    targetDshVersion: '0.4.0-alpha.1',
    phase: 'committed',
    progressPercent: 100,
    steps: [],
    startedAt: '2026-12-26T05:00:00.000Z',
    updatedAt: '2026-12-26T05:00:10.000Z',
  };

  const preflight = {} as PreflightService;
  const tx = {
    checkPendingDesktopPlan: vi.fn(async () => pendingPlan),
    resumePendingDesktopPlan: vi.fn(async () => resumedState),
  } as unknown as TransactionService;

  return { preflight, tx, resumedState };
}

describe('Cordis Host plugin (soft dependencies, cross-version compat & teardown)', () => {
  it('exports canonical name, empty Cordis v4 inject array, and default plugin object', () => {
    expect(name).toBe('dsh-update-helper');
    expect(Array.isArray(inject)).toBe(true);
    expect(inject).toEqual([]);
    expect(pluginDefault.name).toBe('dsh-update-helper');
    expect(Array.isArray(pluginDefault.inject)).toBe(true);
    expect(pluginDefault.inject).toEqual([]);
    expect(pluginDefault.apply).toBe(apply);
  });

  it('degrades gracefully to read-only mode without crashing when services are not injected', async () => {
    const { ctx, routes, tools, onCalls, logger } = createMockHostContext();

    const handle = apply(ctx, { services: { preflight: undefined, tx: undefined } });
    expect(handle.degraded).toBe(true);
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(routes).toHaveLength(11);
    expect(tools).toHaveLength(6);

    // Every ctx.on call MUST use EventOptions object form (never boolean 3rd arg!)
    expect(onCalls.length).toBeGreaterThan(0);
    for (const call of onCalls) {
      expect(typeof call.options).toBe('object');
      expect(typeof call.options).not.toBe('boolean');
    }

    // Read-only status tool returns degraded hint instead of throwing
    const statusTool = tools.find((t) => t.name === 'update_helper_status');
    const result = (await statusTool?.execute({})) as { degraded: boolean; readOnly: boolean };
    expect(result.degraded).toBe(true);
    expect(result.readOnly).toBe(true);

    handle.dispose();
  });

  it('probes direct, remote:* (0.2/0.3), and remote.* (0.4) host service keys', () => {
    const mockWeb = { registerRoute: vi.fn() };
    const mockTools = { registerTool: vi.fn() };

    const ctxColon: DshHostContextLike = {
      inject: vi.fn(),
      'remote:webserver': mockWeb,
      'remote:tools': mockTools,
    };
    expect(probeHostService(ctxColon, 'webserver')).toBe(mockWeb);
    expect(probeHostService(ctxColon, 'tools')).toBe(mockTools);

    const ctxDot: DshHostContextLike = {
      inject: vi.fn(),
      'remote.webserver': mockWeb,
      'remote.tools': mockTools,
    };
    expect(probeHostService(ctxDot, 'webserver')).toBe(mockWeb);
    expect(probeHostService(ctxDot, 'tools')).toBe(mockTools);

    // Mounts routes and tools when services are exposed only via remote.webserver / remote.tools
    const handle = apply(ctxDot, { services: { preflight: undefined, tx: undefined } });
    expect(mockWeb.registerRoute).toHaveBeenCalledTimes(11);
    expect(mockTools.registerTool).toHaveBeenCalledTimes(6);
    handle.dispose();
  });

  it('auto-resumes pending-plan.json on Desktop first boot and reports resumed state', async () => {
    const pendingPlan: PendingDesktopPlan = {
      planId: 'plan-desktop-resume',
      snapshotId: 'snap-001',
      createdAt: '2026-12-26T04:50:00.000Z',
      updatedAt: '2026-12-26T04:50:00.000Z',
      profile: 'desktop',
      fromDshVersion: '0.3.5',
      targetDshVersion: '0.4.0-alpha.1',
      coUpgradePlugins: [],
      quarantinedPlugins: ['legacy-plugin'],
      status: 'awaiting-desktop-restart',
    };
    const { preflight, tx, resumedState } = createMinimalServices(pendingPlan);
    const { ctx } = createMockHostContext();
    const onDesktopPlanResumed = vi.fn();

    const boundPlugin = createUpdateHelperPlugin({
      services: { preflight, tx },
      onDesktopPlanResumed,
    });
    const handle = boundPlugin.apply(ctx);
    await handle.waitForStartupTasks();

    expect(tx.checkPendingDesktopPlan).toHaveBeenCalledOnce();
    expect(tx.resumePendingDesktopPlan).toHaveBeenCalledOnce();
    expect(onDesktopPlanResumed).toHaveBeenCalledWith(resumedState);
    handle.dispose();
  });

  it('cleans up all routes, tools, timers, and listeners on host dispose without leaks', async () => {
    vi.useFakeTimers();
    try {
      const pendingPlan: PendingDesktopPlan = {
        planId: 'plan-delayed',
        snapshotId: 'snap-001',
        createdAt: '2026-12-26T04:50:00.000Z',
        updatedAt: '2026-12-26T04:50:00.000Z',
        profile: 'desktop',
        fromDshVersion: '0.3.5',
        targetDshVersion: '0.4.0-alpha.1',
        coUpgradePlugins: [],
        quarantinedPlugins: [],
        status: 'awaiting-desktop-restart',
      };
      const { preflight, tx } = createMinimalServices(pendingPlan);
      const { ctx, disposedRoutes, disposedTools, onCalls } = createMockHostContext();

      apply(ctx, {
        services: { preflight, tx },
        resumeCheckDelayMs: 5_000,
      });

      // Trigger host dispose event before delayed timer fires
      const disposeListener = onCalls.find((c) => c.event === 'dispose')?.listener;
      expect(disposeListener).toBeDefined();
      disposeListener?.();
      disposeListener?.(); // idempotent

      // Advancing timers must NOT trigger resume because timer was cancelled on dispose
      await vi.advanceTimersByTimeAsync(10_000);
      expect(tx.checkPendingDesktopPlan).not.toHaveBeenCalled();
      expect(disposedRoutes).toHaveLength(11);
      expect(disposedTools).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves waitForStartupTasks() immediately on early dispose without hanging (P1-9)', async () => {
    vi.useFakeTimers();
    try {
      const { preflight, tx } = createMinimalServices(null);
      const { ctx } = createMockHostContext();

      const handle = apply(ctx, {
        services: { preflight, tx },
        resumeCheckDelayMs: 60_000,
      });

      const waitPromise = handle.waitForStartupTasks();
      handle.dispose();
      // Must resolve immediately without advancing timers
      await expect(waitPromise).resolves.toBeUndefined();
      expect(tx.checkPendingDesktopPlan).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('disposes routes and tools when scopedCtx fires dispose on Cordis hot-reload and merges services in createUpdateHelperPlugin (P1-10, P2-4)', () => {
    const scopedDisposers: Array<() => void> = [];
    const disposedRoutes: string[] = [];
    const { preflight, tx } = createMinimalServices(null);

    const webserver = {
      registerRoute(route: DshWebRouteDefinition) {
        return () => disposedRoutes.push(`${route.method} ${route.path}`);
      },
    };

    const scopedCtx: DshHostContextLike = {
      webserver,
      inject: vi.fn(),
      on: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
        if (event === 'dispose') {
          scopedDisposers.push(() => listener());
        }
        return () => undefined;
      }),
    };

    const rootCtx: DshHostContextLike = {
      inject: vi.fn((deps: readonly string[], cb: (c: DshHostContextLike) => unknown) => {
        if (deps.includes('webserver')) {
          return cb(scopedCtx);
        }
        return () => undefined;
      }),
      on: vi.fn(),
    };

    // Also verify createUpdateHelperPlugin shallowly merges default + override services
    const bound = createUpdateHelperPlugin({ services: { preflight } });
    const handle = bound.apply(rootCtx, { services: { tx } });
    expect(handle.degraded).toBe(false);

    // Hot-reload disposes scopedCtx -> routes must be torn down immediately
    expect(scopedDisposers.length).toBeGreaterThan(0);
    for (const fn of scopedDisposers) {
      fn();
    }
    expect(disposedRoutes).toHaveLength(11);
    handle.dispose();
  });

  it('prefers real DSH ctx.inject(["webServer"]) with camelCase S, ctx.get(), and scopedCtx.effect without double-registering', () => {
    const registeredPrefixRoutes: unknown[] = [];
    const disposedPrefixRoutes: number[] = [];
    const effectCleanups: Array<() => void> = [];

    const webServer = {
      register(route: unknown) {
        const idx = registeredPrefixRoutes.push(route);
        return () => disposedPrefixRoutes.push(idx);
      },
    };

    const scopedCtx: DshHostContextLike = {
      inject: vi.fn(),
      get: (key: string) => (key === 'webServer' ? webServer : undefined),
      effect: vi.fn((cb: () => (() => void) | undefined) => {
        const cleanup = cb();
        if (typeof cleanup === 'function') {
          effectCleanups.push(cleanup);
        }
        return () => undefined;
      }),
    };

    const rootCtx: DshHostContextLike = {
      webServer,
      webserver: webServer,
      inject: vi.fn((deps: readonly string[], cb: (c: DshHostContextLike) => unknown) => {
        if (deps.includes('webServer')) {
          return cb(scopedCtx);
        }
        return () => undefined;
      }),
      on: vi.fn(),
    };

    const handle = apply(rootCtx, { services: { preflight: undefined, tx: undefined } });
    // Registered ONCE via real webServer.register prefix route (zero double registration!)
    expect(registeredPrefixRoutes).toHaveLength(1);
    expect(scopedCtx.effect).toHaveBeenCalledTimes(1);

    // Simulating scopedCtx effect cleanup tears down the prefix route cleanly
    for (const cleanup of effectCleanups) {
      cleanup();
    }
    expect(disposedPrefixRoutes).toEqual([1]);

    handle.dispose();
    // Idempotent: second dispose does not re-invoke already disposed route
    expect(disposedPrefixRoutes).toEqual([1]);
  });

  it('falls back to root ctx.effect(() => dispose) when root ctx.on is absent (P2-4)', () => {
    const disposedRoutes: string[] = [];
    const disposedTools: string[] = [];
    const rootEffectCleanups: Array<() => void> = [];

    const rootCtx: DshHostContextLike = {
      webserver: {
        registerRoute(route: DshWebRouteDefinition) {
          return () => disposedRoutes.push(`${route.method} ${route.path}`);
        },
      },
      tools: {
        registerTool(tool: DshModelToolDefinition) {
          return () => disposedTools.push(tool.name);
        },
      },
      inject: vi.fn(() => () => undefined),
      effect: vi.fn((cb: () => (() => void) | undefined) => {
        const cleanup = cb();
        if (typeof cleanup === 'function') {
          rootEffectCleanups.push(cleanup);
        }
        return () => undefined;
      }),
    };

    apply(rootCtx, { services: { preflight: undefined, tx: undefined } });
    expect(rootCtx.effect).toHaveBeenCalledTimes(1);
    expect(rootEffectCleanups).toHaveLength(1);

    rootEffectCleanups[0]?.();
    expect(disposedRoutes).toHaveLength(11);
    expect(disposedTools).toHaveLength(6);
  });
});
