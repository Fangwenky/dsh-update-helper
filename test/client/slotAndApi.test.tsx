import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_ROUTES, DSH_SLOT_IDS, type DshHostContextLike } from '../../src/core/contracts.js';
import {
  DU_STYLES,
  DU_STYLE_ATTRIBUTE,
  PreflightToolCard,
  SETTINGS_SECTION_TITLE,
  SettingsPanel,
  UpdateHelperApiError,
  apply,
  createApiClient,
  dispatchOpenPreflightView,
  mountDuStyles,
  toSafeHttpsUrl,
} from '../../src/client/index.js';

afterEach(() => {
  cleanup();
  for (const el of document.head.querySelectorAll(`style[${DU_STYLE_ATTRIBUTE}]`)) {
    el.remove();
  }
});

describe('DSH dual slot registration & styles isolation', () => {
  it('registers both settings.section (order 18) and tool.call.toolview slots and cleans up on dispose', () => {
    const injected: Array<{ slotName: string; entry: Readonly<Record<string, unknown>> }> = [];
    const disposeFirst = vi.fn();
    const disposeSecond = vi.fn();
    const openSection = vi.fn();

    const ctx: DshHostContextLike & { settings: { openSection: (id: string) => void } } = {
      inject: vi.fn(),
      settings: { openSection },
      slots: {
        inject(slotName, entry) {
          injected.push({ slotName, entry });
          return injected.length === 1 ? disposeFirst : { dispose: disposeSecond };
        },
      },
    };

    const dispose = apply(ctx);

    expect(injected).toHaveLength(2);

    const settingsSlot = injected[0];
    expect(settingsSlot?.slotName).toBe('settings.section');
    expect(settingsSlot?.entry).toMatchObject({
      id: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
      group: DSH_SLOT_IDS.SETTINGS_SECTION_GROUP,
      order: 18,
      registrant: 'dsh-update-helper',
      title: SETTINGS_SECTION_TITLE,
      component: SettingsPanel,
    });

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

    dispose();
    expect(disposeFirst).toHaveBeenCalledTimes(1);
    expect(disposeSecond).toHaveBeenCalledTimes(1);
  });

  it('mounts a single <style data-du-styles> idempotently and removes it when last consumer unmounts', () => {
    const unmountA = mountDuStyles(document);
    const unmountB = mountDuStyles(document);

    const tags = document.head.querySelectorAll(`style[${DU_STYLE_ATTRIBUTE}]`);
    expect(tags).toHaveLength(1);
    expect(tags[0]?.textContent).toContain('.du-root');
    expect(tags[0]?.textContent).toContain('--dsw-alias-bg-base');
    expect(tags[0]?.textContent).toContain('prefers-reduced-motion: reduce');

    // First unmount keeps the shared style tag alive for second consumer.
    unmountA();
    expect(document.head.querySelectorAll(`style[${DU_STYLE_ATTRIBUTE}]`)).toHaveLength(1);

    // Calling unmountA again is a no-op (idempotent).
    unmountA();
    expect(document.head.querySelectorAll(`style[${DU_STYLE_ATTRIBUTE}]`)).toHaveLength(1);

    // Final unmount cleans up the style tag.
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
});

describe('createApiClient & URL sanitizer', () => {
  function mockJsonResponse(body: unknown, status = 200): Response {
    return new Response(body === null && status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('invokes all 11 API endpoints with same-origin credentials and AbortSignal', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, init });
      if (url.startsWith(API_ROUTES.EXECUTION_STATE)) {
        return mockJsonResponse(null, 204);
      }
      if (url.startsWith(API_ROUTES.SNAPSHOTS) && init?.method === 'GET') {
        return mockJsonResponse({ ok: true, data: [] });
      }
      return mockJsonResponse({ ok: true, data: { mocked: true } });
    }) as unknown as typeof fetch;

    const api = createApiClient({ fetchImpl: fetchMock });
    const controller = new AbortController();

    await api.getStatus({ profile: 'desktop', signal: controller.signal });
    await api.runPreflight({ targetDshVersion: '0.4.0' }, { signal: controller.signal });
    await api.togglePlugin({ packageName: 'demo-plugin', enabled: false });
    await api.setPluginPinned({ packageName: 'demo-plugin', pinned: true });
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
    expect(calls).toHaveLength(11);
    expect(calls[0]?.url).toBe(`${API_ROUTES.STATUS}?profile=desktop`);
    expect(calls[0]?.init?.credentials).toBe('same-origin');
    expect(calls[0]?.init?.signal).toBe(controller.signal);
    expect(calls[1]?.url).toBe(API_ROUTES.PREFLIGHT);
    expect(calls[1]?.init?.method).toBe('POST');
    expect(calls[2]?.url).toBe(API_ROUTES.PLUGIN_TOGGLE);
    expect(calls[3]?.url).toBe(API_ROUTES.PLUGIN_PIN);
    expect(calls[4]?.url).toBe(API_ROUTES.QUARANTINE_RESTORE);
    expect(calls[5]?.url).toBe(`${API_ROUTES.SNAPSHOTS}?profile=desktop`);
    expect(calls[6]?.url).toBe(API_ROUTES.SNAPSHOTS);
    expect(calls[7]?.url).toBe(API_ROUTES.ROLLBACK);
    expect(calls[8]?.url).toBe(API_ROUTES.PLAN);
    expect(calls[9]?.url).toBe(API_ROUTES.APPLY);
    expect(calls[10]?.url).toBe(API_ROUTES.EXECUTION_STATE);
  });

  it('normalizes structured ApiErrorResponse and network failures into UpdateHelperApiError', async () => {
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
      .mockRejectedValueOnce(new Error('Failed to fetch')) as unknown as typeof fetch;

    const api = createApiClient({ fetchImpl: fetchMock });

    await expect(api.getStatus()).rejects.toMatchObject({
      name: 'UpdateHelperApiError',
      code: 'LOCK_BUSY',
      message: '已有升级任务正在运行',
      status: 409,
    });

    await expect(api.getStatus()).rejects.toBeInstanceOf(UpdateHelperApiError);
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
});
