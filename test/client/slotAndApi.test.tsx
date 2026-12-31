import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_ROUTES, DSH_SLOT_IDS, type DshHostContextLike } from '../../src/core/contracts.js';
import type { SnapshotManifest, UpgradeExecutionState } from '../../src/core/types.js';
import {
  DU_STYLES,
  DU_STYLE_ATTRIBUTE,
  PreflightToolCard,
  SETTINGS_SECTION_TITLE,
  SettingsPanel,
  UpdateHelperApiError,
  apply,
  clearPendingNavigationIntent,
  consumePendingNavigationIntent,
  createApiClient,
  defaultApiClient,
  dispatchOpenPreflightView,
  inject,
  mountDuStyles,
  registerHostSettingsOpener,
  resolveDefaultApiBasePath,
  toSafeHttpsUrl,
} from '../../src/client/index.js';

afterEach(() => {
  cleanup();
  clearPendingNavigationIntent();
  vi.restoreAllMocks();
  for (const el of document.head.querySelectorAll(`style[${DU_STYLE_ATTRIBUTE}]`)) {
    el.remove();
  }
  for (const baseEl of document.head.querySelectorAll('base')) {
    baseEl.remove();
  }
});

describe('DSH dual slot registration & styles isolation', () => {
  it('registers both settings.section (order 120) and tool.call.toolview slots, cleans up idempotently, and clears pending intent', () => {
    const injected: Array<{ slotName: string; entry: Readonly<Record<string, unknown>> }> = [];
    const disposeFirst = vi.fn(() => {
      throw new Error('slot dispose failure should not break remaining cleanups');
    });
    const disposeSecond = vi.fn();
    const openSection = vi.fn();

    const ctx: DshHostContextLike & { settings: { openSection: (id: string) => void } } = {
      inject: vi.fn(),
      settings: { openSection },
      slots: {
        inject(slotName, entry) {
          injected.push({ slotName, entry: entry as Readonly<Record<string, unknown>> });
          return injected.length === 1 ? disposeFirst : { dispose: disposeSecond };
        },
      },
    };

    expect(Array.isArray(inject)).toBe(true);
    expect(inject).toEqual(['slots']);
    const dispose = apply(ctx);

    expect(injected).toHaveLength(2);

    const settingsSlot = injected[0];
    expect(settingsSlot?.slotName).toBe('settings.section');
    expect(settingsSlot?.entry).toMatchObject({
      id: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
      group: DSH_SLOT_IDS.SETTINGS_SECTION_GROUP,
      order: 120,
      registrant: 'dsh-update-helper',
      title: 'DSH 更新助手',
      component: SettingsPanel,
    });
    expect(SETTINGS_SECTION_TITLE).toBe('DSH 更新助手');

    const toolSlot = injected[1];
    expect(toolSlot?.slotName).toBe('tool.call.toolview');
    expect(toolSlot?.entry).toMatchObject({
      key: 'update_helper_preflight',
      registrant: 'dsh-update-helper',
      component: PreflightToolCard,
    });

    // Host navigation bridge fires when chat card opens preflight view.
    dispatchOpenPreflightView();
    expect(openSection).toHaveBeenCalledWith('dsh-update-helper');

    // Dispose is idempotent, tolerates throwing disposables, and clears pending navigation intent.
    dispose();
    dispose();
    expect(disposeFirst).toHaveBeenCalledTimes(1);
    expect(disposeSecond).toHaveBeenCalledTimes(1);
    expect(consumePendingNavigationIntent()).toBeNull();
  });

  it('rolls back first slot registration without crashing host Web startup when second slot injection throws, and supports async ctx.inject fallback', () => {
    const rollbackFirst = vi.fn();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failingCtx: DshHostContextLike = {
      inject: vi.fn(),
      slots: {
        inject(slotName) {
          if (slotName === 'settings.section') {
            return rollbackFirst;
          }
          throw new Error('toolview slot unavailable');
        },
      },
    };

    const safeDispose = apply(failingCtx);
    expect(rollbackFirst).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '[dsh-update-helper] client apply failed:',
      expect.any(Error),
    );
    expect(() => safeDispose()).not.toThrow();

    // Async ctx.inject(['slots'], ...) fallback when ctx.slots is absent initially.
    const asyncSlotsInject = vi.fn();
    let capturedCallback: ((ctx: DshHostContextLike) => unknown) | undefined;
    const asyncCtx: DshHostContextLike = {
      inject(deps, cb) {
        expect(deps).toEqual(['slots']);
        capturedCallback = cb;
      },
    };

    const disposeAsync = apply(asyncCtx);
    expect(asyncSlotsInject).not.toHaveBeenCalled();
    capturedCallback?.({
      inject: vi.fn(),
      slots: { inject: asyncSlotsInject },
    });
    expect(asyncSlotsInject).toHaveBeenCalledTimes(2);
    disposeAsync();
  });

  it('resolves API base path safely against document.baseURI for subpaths and Electron schemes while keeping about:blank / root fallback clean', () => {
    expect(
      resolveDefaultApiBasePath('https://dsh.example.com/app/', 'https://dsh.example.com'),
    ).toBe('https://dsh.example.com/app/dsh-update-helper/api');
    expect(resolveDefaultApiBasePath('dsh-app://desktop/', 'dsh-app://desktop')).toBe(
      'dsh-app://desktop/dsh-update-helper/api',
    );
    expect(resolveDefaultApiBasePath('app://dsh-client/', 'app://dsh-client')).toBe(
      'app://dsh-client/dsh-update-helper/api',
    );
    expect(resolveDefaultApiBasePath('about:blank', 'null')).toBe('/dsh-update-helper/api');
    expect(resolveDefaultApiBasePath('file:///Users/demo/index.html', 'null')).toBe(
      '/dsh-update-helper/api',
    );
    expect(resolveDefaultApiBasePath('', undefined)).toBe('/dsh-update-helper/api');
    expect(resolveDefaultApiBasePath('http://localhost:3000/', 'http://localhost:3000')).toBe(
      '/dsh-update-helper/api',
    );
  });

  it('prevents SPA deep-route 404 when no <base href> exists while honoring explicit <base href="/app/"> (P0-2)', () => {
    // 1. Deep SPA route on http:// with NO <base href> element -> root-relative /dsh-update-helper/api
    const baseUriSpy = vi
      .spyOn(document, 'baseURI', 'get')
      .mockReturnValue('http://127.0.0.1:3000/settings/dsh-update-helper');
    expect(document.querySelector('base[href]')).toBeNull();
    expect(resolveDefaultApiBasePath()).toBe('/dsh-update-helper/api');

    // 2. Deep Electron route dsh-app://desktop/settings/dsh-update-helper with NO <base href> -> origin-rooted
    baseUriSpy.mockReturnValue('dsh-app://desktop/settings/dsh-update-helper');
    expect(resolveDefaultApiBasePath()).toBe('dsh-app://desktop/dsh-update-helper/api');

    baseUriSpy.mockReturnValue('app://dsh-client/settings/dsh-update-helper');
    expect(resolveDefaultApiBasePath()).toBe('app://dsh-client/dsh-update-helper/api');

    baseUriSpy.mockRestore();

    // 3. Page WITH explicit <base href="/app/"> inherits /app/ subpath cleanly
    const baseEl = document.createElement('base');
    baseEl.setAttribute('href', '/app/');
    document.head.appendChild(baseEl);
    try {
      const expected = new URL('/app/dsh-update-helper/api', document.baseURI)
        .toString()
        .replace(/\/+$/, '');
      expect(resolveDefaultApiBasePath()).toBe(expected);
      expect(resolveDefaultApiBasePath()).toMatch(/^https?:\/\/.+\/app\/dsh-update-helper\/api$/);
    } finally {
      baseEl.remove();
    }
  });

  it('binds client dispose to ctx.effect / ctx.on("dispose") and guards delayed slots.inject callbacks against ghost registrations (P1-5)', () => {
    // Part 1: Cordis v4 ctx.effect hot-reload unload
    const registeredViaEffect: string[] = [];
    const disposedViaEffect: string[] = [];
    const delayedFactories: Array<() => unknown> = [];
    const effectCleanups: Array<() => void> = [];

    const effectCtx: DshHostContextLike = {
      inject: vi.fn(),
      effect: vi.fn((cb: () => (() => void) | undefined) => {
        const cleanupFn = cb();
        if (typeof cleanupFn === 'function') {
          effectCleanups.push(cleanupFn);
        }
        return () => undefined;
      }),
      slots: {
        register(options) {
          registeredViaEffect.push(options.name);
          return () => disposedViaEffect.push(options.name);
        },
        inject(_slotName, factory) {
          const fn = factory as () => unknown;
          delayedFactories.push(fn);
          return fn();
        },
      },
    };

    apply(effectCtx);
    expect(effectCtx.effect).toHaveBeenCalledTimes(1);
    expect(registeredViaEffect).toEqual([
      'settings.section',
      'settings.section.icon',
      'plugins.tab',
      'tool.call.toolview',
    ]);
    expect(delayedFactories).toHaveLength(4);

    // Trigger hot-reload unload via ctx.effect cleanup
    for (const cleanupFn of effectCleanups) {
      cleanupFn();
    }
    expect(disposedViaEffect).toEqual([
      'settings.section',
      'settings.section.icon',
      'plugins.tab',
      'tool.call.toolview',
    ]);

    // Replaying delayed slots.inject factories after unload must return undefined and never register
    for (const factory of delayedFactories) {
      expect(factory()).toBeUndefined();
    }
    expect(registeredViaEffect).toEqual([
      'settings.section',
      'settings.section.icon',
      'plugins.tab',
      'tool.call.toolview',
    ]);

    // Part 2: Fallback to ctx.on('dispose', ..., { prepend: false }) when ctx.effect is absent
    const registeredViaOn: string[] = [];
    const disposedViaOn: string[] = [];
    const delayedOnFactories: Array<() => unknown> = [];
    const onCalls: Array<{
      event: string;
      listener: (...args: unknown[]) => unknown;
      options: unknown;
    }> = [];

    const onCtx: DshHostContextLike = {
      inject: vi.fn(),
      on: vi.fn((event, listener, options) => {
        onCalls.push({ event, listener, options });
        return () => undefined;
      }),
      slots: {
        register(options) {
          registeredViaOn.push(options.name);
          return () => disposedViaOn.push(options.name);
        },
        inject(_slotName, factory) {
          const fn = factory as () => unknown;
          delayedOnFactories.push(fn);
          return fn();
        },
      },
    };

    apply(onCtx);
    expect(onCalls).toHaveLength(1);
    expect(onCalls[0]?.event).toBe('dispose');
    expect(onCalls[0]?.options).toEqual({ prepend: false });
    expect(typeof onCalls[0]?.options).toBe('object');
    expect(registeredViaOn).toEqual([
      'settings.section',
      'settings.section.icon',
      'plugins.tab',
      'tool.call.toolview',
    ]);

    onCalls[0]?.listener();
    expect(disposedViaOn).toEqual([
      'settings.section',
      'settings.section.icon',
      'plugins.tab',
      'tool.call.toolview',
    ]);
    for (const factory of delayedOnFactories) {
      expect(factory()).toBeUndefined();
    }
    expect(registeredViaOn).toEqual([
      'settings.section',
      'settings.section.icon',
      'plugins.tab',
      'tool.call.toolview',
    ]);
  });

  it('prevents stale hot-reload cleanup from clobbering newer host settings opener', () => {
    const openerOld = vi.fn();
    const openerNew = vi.fn();

    const cleanupOld = registerHostSettingsOpener(openerOld);
    const cleanupNew = registerHostSettingsOpener(openerNew);

    // Stale cleanup must NOT clear openerNew.
    cleanupOld();
    dispatchOpenPreflightView();
    expect(openerNew).toHaveBeenCalledTimes(1);
    expect(openerOld).not.toHaveBeenCalled();

    cleanupNew();
  });

  it('mounts a single <style data-du-styles> idempotently and removes it when last consumer unmounts', () => {
    const unmountA = mountDuStyles(document);
    const unmountB = mountDuStyles(document);

    const tags = document.head.querySelectorAll(`style[${DU_STYLE_ATTRIBUTE}]`);
    expect(tags).toHaveLength(1);
    expect(tags[0]?.textContent).toContain('.du-root');
    expect(tags[0]?.textContent).toContain('--dsw-alias-bg-base');
    expect(tags[0]?.textContent).toContain('prefers-reduced-motion: reduce');
    expect(tags[0]?.textContent).toContain('[tabindex]:focus-visible');

    unmountA();
    expect(document.head.querySelectorAll(`style[${DU_STYLE_ATTRIBUTE}]`)).toHaveLength(1);

    unmountA();
    expect(document.head.querySelectorAll(`style[${DU_STYLE_ATTRIBUTE}]`)).toHaveLength(1);

    unmountB();
    expect(document.head.querySelectorAll(`style[${DU_STYLE_ATTRIBUTE}]`)).toHaveLength(0);
  });

  it('uses only DSH CSS variables with zero hardcoded hex/rgb/hsl color values in DU_STYLES', () => {
    expect(DU_STYLES).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(DU_STYLES).not.toMatch(/\b(?:rgba?|hsla?)\s*\(/i);
    expect(DU_STYLES).toContain('--dsw-alias-button-primary-fill');
    expect(DU_STYLES).toContain('--dsw-alias-state-error-primary');
    expect(DU_STYLES).toContain('--dsw-radius-md');
    expect(DU_STYLES).toContain('--ds-font-family-code');
  });

  it('prevents Settings modal sticky-footer overlap, 4-tile squeeze, dark box mismatch, and drawer z-index clipping', () => {
    // Native modal surface blending: .du-root uses transparent background
    expect(DU_STYLES).toMatch(/\.du-root\s*\{[^}]*background:\s*transparent;/);

    // No flex: 1 / min-height: 100% clamping trap on .du-panel / .du-scroll
    expect(DU_STYLES).not.toMatch(/\.du-root\.du-panel\s*\{[^}]*min-height:\s*100%/);
    expect(DU_STYLES).not.toMatch(/\.du-root\s+\.du-scroll\s*\{[^}]*flex:\s*1(?:\s*;|\s+1)/);
    expect(DU_STYLES).toMatch(/\.du-root\s+\.du-scroll\s*\{[^}]*flex:\s*0 0 auto;/);

    // Container query on .du-panel-body and responsive 2x2 stat grid
    expect(DU_STYLES).toMatch(
      /\.du-root\s+\.du-panel-body\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*du-panel;/,
    );
    expect(DU_STYLES).toContain('@container du-panel (max-width: 720px)');
    expect(DU_STYLES).toContain('@container du-panel (max-width: 640px)');
    expect(DU_STYLES).toContain('grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));');

    // SnapshotDrawer z-index above DSH Settings modal (1000)
    expect(DU_STYLES).toMatch(/\.du-root\s+\.du-drawer-backdrop\s*\{[^}]*z-index:\s*1100;/);
  });
});

describe('createApiClient & URL sanitizer', () => {
  function mockJsonResponse(body: unknown, status = 200): Response {
    return new Response(body === null && status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('invokes all 12 API endpoints with same-origin credentials and AbortSignal', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, init });
      if (url.startsWith(API_ROUTES.EXECUTION_STATE)) {
        return mockJsonResponse(null, 204);
      }
      if (url.startsWith(API_ROUTES.SNAPSHOTS) && init?.method === 'GET') {
        return mockJsonResponse({ snapshots: [] });
      }
      return mockJsonResponse({ ok: true, data: { mocked: true } });
    }) as unknown as typeof fetch;

    const api = createApiClient({ fetchImpl: fetchMock });
    const controller = new AbortController();

    await api.getStatus({ profile: 'desktop', signal: controller.signal });
    await api.runPreflight({ targetDshVersion: '0.4.0' }, { signal: controller.signal });
    await api.togglePlugin({ packageName: 'demo-plugin', enabled: false });
    await api.setPluginPinned({ packageName: 'demo-plugin', pinned: true });
    await api.updatePlugins({
      plugins: [{ packageName: 'demo-plugin', targetVersion: '1.2.0', source: 'npm' }],
      createSnapshot: true,
      autoRollback: true,
    });
    await api.restoreQuarantined({ packageNames: ['demo-plugin'], upgradeBeforeRestore: true });
    await api.listSnapshots({ profile: 'desktop' });
    await api.createSnapshot({ note: 'manual' });
    await api.rollback({ snapshotId: 'snap-1' });
    await api.createPlan({
      reportId: 'rep-1',
      targetDshVersion: '0.4.0',
      actions: [],
    });
    await api.applyPlan({ planId: 'plan-1', autoRollback: true });
    const execState = await api.getExecutionState();

    expect(execState).toBeNull();
    expect(calls).toHaveLength(12);
    expect(calls[0]?.url).toBe(`${API_ROUTES.STATUS}?profile=desktop`);
    expect(calls[0]?.init?.credentials).toBe('same-origin');
    expect(calls[0]?.init?.signal).toBe(controller.signal);
    expect(calls[1]?.url).toBe(API_ROUTES.PREFLIGHT);
    expect(calls[1]?.init?.method).toBe('POST');
    expect(calls[2]?.url).toBe(API_ROUTES.PLUGIN_TOGGLE);
    expect(calls[3]?.url).toBe(API_ROUTES.PLUGIN_PIN);
    expect(calls[4]?.url).toBe(API_ROUTES.PLUGIN_UPDATE);
    expect(calls[5]?.url).toBe(API_ROUTES.QUARANTINE_RESTORE);
    expect(calls[6]?.url).toBe(`${API_ROUTES.SNAPSHOTS}?profile=desktop`);
    expect(calls[7]?.url).toBe(API_ROUTES.SNAPSHOTS);
    expect(calls[8]?.url).toBe(API_ROUTES.ROLLBACK);
    expect(calls[9]?.url).toBe(API_ROUTES.PLAN);
    expect(calls[10]?.url).toBe(API_ROUTES.APPLY);
    expect(calls[11]?.url).toBe(API_ROUTES.EXECUTION_STATE);
  });

  it('unwraps Lane C { executionState } and { snapshots } response envelopes alongside bare payloads', async () => {
    const sampleExec: UpgradeExecutionState = {
      executionId: 'exec-1',
      planId: 'plan-1',
      track: 'cli-detached',
      profile: 'web',
      fromDshVersion: '0.3.2',
      targetDshVersion: '0.4.0',
      phase: 'running',
      progressPercent: 50,
      steps: [],
      startedAt: '2026-12-26T04:00:00.000Z',
      updatedAt: '2026-12-26T04:00:10.000Z',
    };

    const sampleSnapshot: SnapshotManifest = {
      snapshotId: 'snap-1',
      createdAt: '2026-12-26T04:00:00.000Z',
      trigger: 'manual',
      profile: 'web',
      dshVersion: '0.3.2',
      distribution: 'npm-global',
      nodeVersion: '22.15.0',
      pluginCount: 2,
      enabledPlugins: ['demo'],
      files: [],
      totalSizeBytes: 1024,
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mockJsonResponse({ executionState: sampleExec }))
      .mockResolvedValueOnce(mockJsonResponse({ executionState: null }))
      .mockResolvedValueOnce(mockJsonResponse(sampleExec))
      .mockResolvedValueOnce(mockJsonResponse({ snapshots: [sampleSnapshot] }))
      .mockResolvedValueOnce(mockJsonResponse([sampleSnapshot])) as unknown as typeof fetch;

    const api = createApiClient({ fetchImpl: fetchMock });

    expect(await api.getExecutionState()).toEqual(sampleExec);
    expect(await api.getExecutionState()).toBeNull();
    expect(await api.getExecutionState()).toEqual(sampleExec);
    expect(await api.listSnapshots()).toEqual([sampleSnapshot]);
    expect(await api.listSnapshots()).toEqual([sampleSnapshot]);
  });

  it('normalizes ApiErrorResponse, response.text() AbortError, empty 200 body, and dynamically reads globalThis.fetch', async () => {
    const abortErr = new DOMException('Body stream aborted', 'AbortError');
    const brokenBodyResponse = {
      ok: true,
      status: 200,
      text: vi.fn().mockRejectedValueOnce(abortErr),
    } as unknown as Response;

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        mockJsonResponse(
          {
            ok: false,
            error: {
              code: 'LOCK_BUSY',
              message: '已有升级任务正在运行',
              details: { pid: 1234 },
            },
          },
          409,
        ),
      )
      .mockResolvedValueOnce(brokenBodyResponse)
      .mockResolvedValueOnce(new Response('', { status: 200 }))
      .mockRejectedValueOnce(new Error('Failed to fetch')) as unknown as typeof fetch;

    const api = createApiClient({ fetchImpl: fetchMock });

    await expect(api.getStatus()).rejects.toMatchObject({
      name: 'UpdateHelperApiError',
      code: 'LOCK_BUSY',
      message: '已有升级任务正在运行',
      status: 409,
    });

    await expect(api.getStatus()).rejects.toMatchObject({
      name: 'UpdateHelperApiError',
      code: 'ABORTED',
      status: 200,
    });

    await expect(api.getStatus()).rejects.toMatchObject({
      name: 'UpdateHelperApiError',
      code: 'INVALID_JSON',
      status: 200,
    });

    await expect(api.getStatus()).rejects.toBeInstanceOf(UpdateHelperApiError);

    // defaultApiClient resolves globalThis.fetch dynamically at request time.
    const spyFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(mockJsonResponse({ snapshots: [] }));
    expect(await defaultApiClient.listSnapshots()).toEqual([]);
    expect(spyFetch).toHaveBeenCalledTimes(1);
  });

  it('sanitizes external URLs to allow only clean https:// links', () => {
    expect(toSafeHttpsUrl('https://github.com/Fangwenky/dsh-update-helper')).toBe(
      'https://github.com/Fangwenky/dsh-update-helper',
    );
    expect(toSafeHttpsUrl('javascript:alert(1)')).toBeNull();
    expect(toSafeHttpsUrl('http://example.com/insecure')).toBeNull();
    expect(toSafeHttpsUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(toSafeHttpsUrl('https://user:pass@example.com')).toBeNull();
    expect(toSafeHttpsUrl('')).toBeNull();
  });

  it('[P0-6 & P1-1] calls POST /pending-plan/cancel and localizes backend HTTP error codes in formatErrorMessage', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, init });
      return mockJsonResponse({
        ok: true,
        data: {
          cancelled: true,
          profile: 'desktop',
          planId: 'plan-1',
          snapshotRolledBack: true,
          restoredPlugins: ['dsh-legacy'],
        },
      });
    }) as unknown as typeof fetch;

    const api = createApiClient({ fetchImpl: fetchMock });
    const res = await api.cancelPendingDesktopHandoff?.({ profile: 'desktop' });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(API_ROUTES.PENDING_PLAN_CANCEL);
    expect(calls[0]?.init?.method).toBe('POST');
    expect(res?.cancelled).toBe(true);
    expect(res?.restoredPlugins).toEqual(['dsh-legacy']);

    const { formatErrorMessage } = await import('../../src/client/api.js');
    expect(
      formatErrorMessage(new UpdateHelperApiError('LOCK_CONFLICT', 'Lock held', 409), '操作失败'),
    ).toContain('当前有其他升级或插件操作正在执行');
    expect(
      formatErrorMessage(
        new UpdateHelperApiError('INCOMPATIBLE_PLUGIN_UPDATE', 'No compatible release', 409),
        '恢复失败',
      ),
    ).toContain('所选插件更新与当前 DSH 版本不兼容');
    expect(
      formatErrorMessage(
        new UpdateHelperApiError('COMPATIBILITY_CHECK_UNAVAILABLE', 'Preflight missing', 503),
        '恢复失败',
      ),
    ).toContain('当前无法在线校验插件兼容性');
  });
});
