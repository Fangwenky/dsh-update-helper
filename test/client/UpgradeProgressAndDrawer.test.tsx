import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  QuarantineRecord,
  SnapshotManifest,
  UpgradeExecutionState,
} from '../../src/core/types.js';
import { SnapshotDrawer } from '../../src/client/components/SnapshotDrawer.js';
import { UpgradeProgressView } from '../../src/client/components/UpgradeProgressView.js';
import { DU_STYLES } from '../../src/client/styles.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(globalThis, 'dshDesktop');
});

function createWebExecutionState(
  overrides: Partial<UpgradeExecutionState> = {},
): UpgradeExecutionState {
  return {
    executionId: 'exec-web-1',
    planId: 'plan-1',
    track: 'cli-detached',
    profile: 'web',
    fromDshVersion: '0.3.2',
    targetDshVersion: '0.4.0',
    phase: 'running',
    progressPercent: 76,
    snapshotId: 'snap-20261226-0442',
    currentStepId: 'host-upgrade',
    steps: [
      {
        id: 'snapshot',
        title: '创建配置与版本快照',
        status: 'completed',
        durationMs: 400,
        summary: '已写入 snap-20261226-0442',
      },
      {
        id: 'quarantine',
        title: '临时隔离不兼容插件',
        status: 'completed',
        durationMs: 200,
        summary: '已隔离 dsh-legacy-theme-bridge（保留配置）',
      },
      {
        id: 'co-upgrade',
        title: '协同更新适配插件',
        status: 'completed',
        durationMs: 3800,
        summary: '@xxxyz/dsh-mcp-manager → v3.2.0',
      },
      {
        id: 'host-upgrade',
        title: '升级 DSH 本体并重启',
        status: 'running',
        durationMs: 12100,
        summary: '正在校验 @deepseek-ai/dsh@0.4.0 并准备平滑重启…',
        detailLog: '[04:42:18] verify sha512 integrity OK',
      },
      {
        id: 'watchdog',
        title: '首启健康自检',
        status: 'pending',
        summary: '重启后自动校验活跃插件挂载状态',
      },
    ],
    currentLogLine: '[04:42:18] verify sha512 integrity OK · preparing graceful restart',
    startedAt: '2026-12-26T04:42:00.000Z',
    updatedAt: '2026-12-26T04:42:18.000Z',
    ...overrides,
  };
}

describe('UpgradeProgressView', () => {
  it('polls serially via setTimeout, tolerates slow/disconnected polls without aborting in-flight requests, and stops on committed', async () => {
    vi.useFakeTimers();

    const committedState = createWebExecutionState({
      phase: 'committed',
      progressPercent: 100,
      currentStepId: 'watchdog',
      steps: createWebExecutionState().steps.map((step) => ({
        ...step,
        status: 'completed',
      })),
    });

    let resolveSlowPoll: ((val: UpgradeExecutionState) => void) | undefined;
    const getExecutionState = vi
      .fn()
      .mockRejectedValueOnce(new Error('Connection reset during restart'))
      .mockImplementationOnce(
        () =>
          new Promise<UpgradeExecutionState>((resolve) => {
            resolveSlowPoll = resolve;
          }),
      );

    const onStateChange = vi.fn();

    render(
      <div className="du-root">
        <UpgradeProgressView
          executionState={createWebExecutionState()}
          api={{ getExecutionState }}
          pollIntervalMs={1000}
          onStateChange={onStateChange}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
        />
      </div>,
    );

    expect(screen.getByRole('button', { name: '‹ DSH 更新助手' })).toBeTruthy();
    expect(screen.getByText('正在安全升级至 v0.4.0')).toBeTruthy();
    expect(screen.getByText('Web / CLI 脱离守护轨')).toBeTruthy();
    expect(screen.getByText(/verify sha512 integrity OK/)).toBeTruthy();

    // First poll fails transiently -> shows reconnecting banner.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByText('脱离守护进程正在重启宿主服务…')).toBeTruthy();

    // Second poll starts after 1000ms and stays pending for 3500ms -> serial setTimeout MUST NOT overlap a 3rd poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });
    expect(getExecutionState).toHaveBeenCalledTimes(2);

    // Resolve slow poll with committed state -> clears reconnecting and stops polling.
    await act(async () => {
      resolveSlowPoll?.(committedState);
      await Promise.resolve();
    });
    expect(screen.getByText('已安全升级至 v0.4.0')).toBeTruthy();
    expect(screen.queryByText('脱离守护进程正在重启宿主服务…')).toBeNull();
    expect(onStateChange).toHaveBeenCalledWith(committedState);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(getExecutionState).toHaveBeenCalledTimes(2);
  });

  it('does NOT auto-poll during Electron Desktop handoff and provides manual recheck button', async () => {
    vi.useFakeTimers();

    const desktopState = createWebExecutionState({
      track: 'electron-desktop',
      profile: 'desktop',
      phase: 'awaiting-desktop-restart',
      progressPercent: Number.NaN,
      snapshotId: undefined,
      currentStepId: 'host-upgrade',
      steps: [
        { id: 'snapshot', title: '创建配置与版本快照', status: 'completed', durationMs: 300 },
        { id: 'quarantine', title: '临时隔离不兼容插件', status: 'completed', durationMs: 150 },
        {
          id: 'co-upgrade',
          title: '协同更新适配插件',
          status: 'pending',
          summary: '将于新版 Desktop 首启后自动补齐',
        },
        {
          id: 'host-upgrade',
          title: '移交 Desktop 官方签名更新器',
          status: 'waiting-user',
          summary: '已写入 pending-plan.json',
          detailLog: 'wrote ~/.dsh/update-helper/pending-plan.json',
        },
        { id: 'watchdog', title: '首启健康自检', status: 'pending' },
      ],
    });

    const getExecutionState = vi.fn().mockResolvedValue(desktopState);

    render(
      <div className="du-root">
        <UpgradeProgressView
          executionState={desktopState}
          api={{ getExecutionState }}
          pollIntervalMs={1000}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
        />
      </div>,
    );

    expect(screen.getByText('Desktop 官方交接轨')).toBeTruthy();
    expect(screen.getByText(/请移交官方签名更新器/)).toBeTruthy();
    expect(screen.getAllByText(/pending-plan\.json/).length).toBeGreaterThanOrEqual(1);
    // NaN progressPercent is safely clamped to 0%.
    expect(screen.getByText('第 4 / 5 步 · 0%')).toBeTruthy();
    // Missing snapshotId shows neutral badge instead of "已受快照保护".
    expect(screen.queryByText('已受快照保护')).toBeNull();
    expect(screen.getByText('未创建回滚快照')).toBeTruthy();

    // Advance timers: ZERO background polls during awaiting-desktop-restart.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(getExecutionState).not.toHaveBeenCalled();

    // Clicking manual "重新检查状态" triggers one check.
    vi.useRealTimers();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '重新检查状态' }));
    expect(getExecutionState).toHaveBeenCalledTimes(1);

    // Toggle detailed logs.
    await user.click(screen.getByRole('button', { name: '查看详细日志' }));
    expect(screen.getByLabelText('详细终端日志').textContent).toContain(
      'wrote ~/.dsh/update-helper/pending-plan.json',
    );
  });

  it('guards failure actions against double-click and renders dedicated rolled-back banner without rollback button', async () => {
    const user = userEvent.setup();
    const onRollback = vi.fn();
    const onIsolateFailedPlugins = vi.fn();

    const failedState = createWebExecutionState({
      phase: 'failed',
      progressPercent: 90,
      failedPlugins: ['dsh-broken-plugin'],
      error: 'dsh-broken-plugin 首启挂载超时',
    });

    const { rerender } = render(
      <div className="du-root">
        <UpgradeProgressView
          executionState={failedState}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onRollback={onRollback}
          onIsolateFailedPlugins={onIsolateFailedPlugins}
        />
      </div>,
    );

    await user.click(screen.getByRole('button', { name: '仅隔离异常插件' }));
    expect(onIsolateFailedPlugins).toHaveBeenCalledWith(['dsh-broken-plugin']);

    await user.click(screen.getByRole('button', { name: '一键回滚至 v0.3.2' }));
    expect(onRollback).toHaveBeenCalledWith('snap-20261226-0442');

    // Busy flags disable both recovery buttons.
    rerender(
      <div className="du-root">
        <UpgradeProgressView
          executionState={failedState}
          isRollbackBusy={true}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onRollback={onRollback}
          onIsolateFailedPlugins={onIsolateFailedPlugins}
        />
      </div>,
    );
    expect((screen.getByRole('button', { name: '回滚中…' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole('button', { name: '仅隔离异常插件' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    // Rolled-back phase renders dedicated banner & hides rollback button.
    rerender(
      <div className="du-root">
        <UpgradeProgressView
          executionState={createWebExecutionState({
            phase: 'rolled-back',
            progressPercent: 100,
            error: '首启健康自检失败，已自动回滚',
          })}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onRollback={onRollback}
        />
      </div>,
    );
    expect(screen.getByText('已自动回滚至 v0.3.2')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /一键回滚/ })).toBeNull();
  });

  it('[v0.2.3] protects .du-banner and snapshot protection card against narrow-width (564px) vertical squeeze', () => {
    // Base banner rules: wrap enabled + flex-basis 240px on body + non-shrinking direct button
    expect(DU_STYLES).toMatch(/\.du-root\s+\.du-banner\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(DU_STYLES).toMatch(
      /\.du-root\s+\.du-banner-body\s*\{[^}]*flex:\s*1 1 240px;[^}]*min-width:\s*0;/,
    );
    expect(DU_STYLES).toMatch(/\.du-root\s+\.du-banner\s*>\s*\.du-btn\s*\{[^}]*flex:\s*none;/);

    // Narrow-width blocks (@media <= 900px and @container du-panel <= 720px) must stack banners
    // vertically, reset body flex-basis to auto (preventing 240px vertical inflation), and keep
    // direct child buttons left-aligned instead of stretching to 100% width.
    const mediaStart = DU_STYLES.indexOf('@media (max-width: 900px)');
    const containerStart = DU_STYLES.indexOf('@container du-panel (max-width: 720px)');
    const container640Start = DU_STYLES.indexOf('@container du-panel (max-width: 640px)');
    expect(mediaStart).toBeGreaterThan(-1);
    expect(containerStart).toBeGreaterThan(mediaStart);
    expect(container640Start).toBeGreaterThan(containerStart);

    const mediaBlock = DU_STYLES.slice(mediaStart, containerStart);
    const containerBlock = DU_STYLES.slice(containerStart, container640Start);

    for (const block of [mediaBlock, containerBlock]) {
      expect(block).toMatch(
        /\.du-root\s+\.du-banner\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;/,
      );
      expect(block).toMatch(/\.du-root\s+\.du-banner-body\s*\{[^}]*flex:\s*0 1 auto;/);
      expect(block).toMatch(
        /\.du-root\s+\.du-banner\s*>\s*\.du-btn\s*\{[^}]*align-self:\s*flex-start;/,
      );
      // Preserve v0.1.5 2x2 stat grid and 26px sticky-footer skirt with zero regressions
      expect(block).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));');
      expect(block).toContain('height: 26px;');
    }

    // Rendered Desktop handoff banner & bottom snapshot card protect text width against .du-status-acts
    const desktopState = createWebExecutionState({
      track: 'electron-desktop',
      profile: 'desktop',
      phase: 'awaiting-desktop-restart',
      progressPercent: 40,
      snapshotId: 'snap-20261230-0640',
      currentStepId: 'host-upgrade',
    });

    const { container } = render(
      <div className="du-root">
        <UpgradeProgressView
          executionState={desktopState}
          api={{ getExecutionState: vi.fn().mockResolvedValue(desktopState) }}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
        />
      </div>,
    );

    const handoffBanner = container.querySelector('.du-banner.du-banner--warn');
    expect(handoffBanner).toBeTruthy();
    expect(handoffBanner?.querySelector('.du-banner-body')).toBeTruthy();
    expect(handoffBanner?.querySelector('.du-status-acts')).toBeTruthy();

    const protectionCard = screen.getByRole('region', { name: '快照保护与日志操作' });
    const protectionDesc = protectionCard.querySelector<HTMLElement>('.du-tdesc');
    expect(protectionDesc).toBeTruthy();
    expect(protectionDesc?.style.flex).toBe('1 1 220px');
    expect(protectionDesc?.style.minWidth).toBe('0');
  });

  it('[v0.2.3] renders single waiting-user step (Step 4 only), labels Step 3 as automatic on restart, and renders currentLogLine only once', () => {
    const sharedLog =
      'Handoff ready for DeepSeek Harness Desktop v0.4.0. Trigger the official Desktop updater.';

    // 1. Canonical v0.2.3 Desktop handoff state: Step 3 pending + Step 4 waiting-user
    const canonicalDesktopState = createWebExecutionState({
      track: 'electron-desktop',
      profile: 'desktop',
      phase: 'awaiting-desktop-restart',
      progressPercent: 55,
      currentStepId: 'host-upgrade',
      currentLogLine: sharedLog,
      steps: [
        { id: 'snapshot', title: '创建配置与版本快照', status: 'completed', durationMs: 300 },
        { id: 'quarantine', title: '临时隔离不兼容插件', status: 'completed', durationMs: 120 },
        {
          id: 'co-upgrade',
          title: '协同更新适配插件',
          status: 'pending',
          summary:
            'Queued 1 plugin co-upgrade(s) for automatic first-boot resume (no manual action needed).',
        },
        {
          id: 'host-upgrade',
          title: '移交 Desktop 官方签名更新器',
          status: 'waiting-user',
          summary: '请通过官方签名更新器安装 v0.4.0',
        },
        { id: 'watchdog', title: '首启健康自检', status: 'pending' },
      ],
    });

    const { container, rerender } = render(
      <div className="du-root">
        <UpgradeProgressView
          executionState={canonicalDesktopState}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
        />
      </div>,
    );

    expect(screen.getAllByText('等待用户操作')).toHaveLength(1);
    expect(screen.getByText('重启后自动执行')).toBeTruthy();
    expect(screen.getByText('已就绪，请点击上方按钮启动官方更新器')).toBeTruthy();
    // [v0.2.5 P1-1]: Desktop handoff Step 4 suppresses duplicate raw English inline log box;
    // raw technical log remains available inside "查看详细日志".
    expect(container.querySelectorAll('.du-log-line')).toHaveLength(0);

    // 2. Even if a legacy persisted state had BOTH Step 3 and Step 4 as waiting-user,
    // no duplicate inline log box is rendered on Desktop handoff Step 4.
    const legacyDuplicateWaitingState = createWebExecutionState({
      ...canonicalDesktopState,
      steps: canonicalDesktopState.steps.map((step) =>
        step.id === 'co-upgrade' ? { ...step, status: 'waiting-user' as const } : step,
      ),
    });

    rerender(
      <div className="du-root">
        <UpgradeProgressView
          executionState={legacyDuplicateWaitingState}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
        />
      </div>,
    );

    expect(container.querySelectorAll('.du-log-line')).toHaveLength(0);
  });

  it('[v0.2.3] integrates globalThis.dshDesktop.updates bridge for one-click launch, live phase updates, error recovery, and unmount cleanup', async () => {
    const user = userEvent.setup();
    let listener: ((state: unknown) => void) | undefined;
    const unsubscribe = vi.fn();
    const statusMock = vi.fn().mockResolvedValue({ phase: 'available', version: '0.4.0' });
    const openMock = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('updater window busy'));
    const subscribeMock = vi.fn((cb: (state: unknown) => void) => {
      listener = cb;
      return unsubscribe;
    });

    (globalThis as Record<string, unknown>).dshDesktop = {
      protocolVersion: 1,
      updates: {
        status: statusMock,
        open: openMock,
        subscribe: subscribeMock,
      },
    };

    const desktopState = createWebExecutionState({
      track: 'electron-desktop',
      profile: 'desktop',
      phase: 'awaiting-desktop-restart',
      progressPercent: 55,
      currentStepId: 'host-upgrade',
    });

    const getExecutionState = vi.fn().mockResolvedValue(desktopState);

    const { unmount } = render(
      <div className="du-root">
        <UpgradeProgressView
          executionState={desktopState}
          api={{ getExecutionState }}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
        />
      </div>,
    );

    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(statusMock).toHaveBeenCalledTimes(1);

    // Primary official updater button + secondary manual recheck button both render
    const launchBtn = screen.getByRole('button', {
      name: '立即启动官方更新器升级 v0.4.0',
    }) as HTMLButtonElement;
    expect(launchBtn.disabled).toBe(false);
    expect(screen.getByRole('button', { name: '重新检查状态' })).toBeTruthy();

    // Clicking primary button calls globalThis.dshDesktop.updates.open()
    await user.click(launchBtn);
    expect(openMock).toHaveBeenCalledTimes(1);

    // Live progress events via subscribe()
    await act(async () => {
      listener?.({ phase: 'checking' });
    });
    expect(
      (screen.getByRole('button', { name: '正在检查更新…' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await act(async () => {
      listener?.({ phase: 'downloading', percent: 62.4 });
    });
    expect(
      (screen.getByRole('button', { name: '正在下载更新（62%）…' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await act(async () => {
      listener?.({ phase: 'verifying' });
    });
    expect(
      (screen.getByRole('button', { name: '正在校验安装包…' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await act(async () => {
      listener?.({ phase: 'installing' });
    });
    expect(
      (screen.getByRole('button', { name: '正在安装并准备重启…' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await act(async () => {
      listener?.({ phase: 'ready', version: '0.4.0' });
    });
    const readyBtn = screen.getByRole('button', {
      name: '更新已就绪 · 立即重启安装',
    }) as HTMLButtonElement;
    expect(readyBtn.disabled).toBe(false);

    // Error phase from bridge displays failure and exposes retry button
    await act(async () => {
      listener?.({ phase: 'error', failure: '签名校验失败' });
    });
    expect(screen.getByText('签名校验失败')).toBeTruthy();
    const retryBtn = screen.getByRole('button', { name: '重试官方更新器' }) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);

    // Clicking open() when it rejects surfaces friendly error without throwing
    await user.click(retryBtn);
    expect(openMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText('updater window busy')).toBeTruthy();

    // Unmount cleans up subscription to prevent memory leaks
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('[v0.2.3] degrades gracefully when dshDesktop bridge is absent or protocolVersion mismatches', () => {
    (globalThis as Record<string, unknown>).dshDesktop = {
      protocolVersion: 99,
      updates: { open: vi.fn() },
    };

    const desktopState = createWebExecutionState({
      track: 'electron-desktop',
      profile: 'desktop',
      phase: 'awaiting-desktop-restart',
      progressPercent: 55,
      currentStepId: 'host-upgrade',
    });

    render(
      <div className="du-root">
        <UpgradeProgressView
          executionState={desktopState}
          api={{ getExecutionState: vi.fn().mockResolvedValue(desktopState) }}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
        />
      </div>,
    );

    expect(screen.queryByRole('button', { name: /立即启动官方更新器/ })).toBeNull();
    expect(screen.getByText(/再点击 DeepSeek Harness 官方更新弹窗安装/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '重新检查状态' })).toBeTruthy();
  });

  it('[v0.2.5] renders concise Chinese summary on Desktop handoff Step 4, preserves raw English log inside detail panel, and supports cancelling Desktop handoff', async () => {
    const user = userEvent.setup();
    const onCancelHandoff = vi.fn();
    const handoffGuidance =
      'Handoff ready for DeepSeek Harness Desktop v0.4.0. Close active long connections (MCP/SSE/terminal sessions), then trigger the official Desktop updater to restart. Co-upgrades will resume automatically on first boot.';

    const duplicatedDesktopState = createWebExecutionState({
      track: 'electron-desktop',
      profile: 'desktop',
      phase: 'awaiting-desktop-restart',
      progressPercent: 55,
      currentStepId: 'host-upgrade',
      currentLogLine: handoffGuidance,
      steps: [
        {
          id: 'snapshot',
          title: 'Create pre-upgrade snapshot',
          status: 'completed',
          summary: 'Created snapshot snap-20261226-0442 (3 files)',
          durationMs: 300,
        },
        { id: 'quarantine', title: 'Quarantine incompatible plugins', status: 'skipped' },
        {
          id: 'co-upgrade',
          title: 'Co-upgrade compatible plugins',
          status: 'pending',
          summary:
            'Queued 1 plugin co-upgrade(s) for automatic first-boot resume (no manual action needed).',
        },
        {
          id: 'host-upgrade',
          title: 'Hand off to official Desktop updater',
          status: 'waiting-user',
          summary: handoffGuidance,
        },
        { id: 'watchdog', title: 'First-boot health watchdog', status: 'pending' },
      ],
    });

    const { container, rerender } = render(
      <div className="du-root">
        <UpgradeProgressView
          executionState={duplicatedDesktopState}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onCancelHandoff={onCancelHandoff}
        />
      </div>,
    );

    // [P1-1]: Chinese step titles always override English backend titles.
    expect(screen.queryByText(/Create pre-upgrade snapshot/)).toBeNull();
    expect(screen.getByText(/创建配置与版本快照/)).toBeTruthy();
    expect(screen.getByText('已就绪，请点击上方按钮启动官方更新器')).toBeTruthy();
    expect(container.querySelectorAll('.du-log-line')).toHaveLength(0);

    // Raw English technical log is preserved inside the collapsible "查看详细日志" section.
    await user.click(screen.getByRole('button', { name: '查看详细日志' }));
    expect(screen.getByText(new RegExp(handoffGuidance.slice(0, 40)))).toBeTruthy();

    // [P0-6]: Cancel Desktop handoff secondary button -> alertdialog (Escape closes) -> confirm triggers onCancelHandoff
    await user.click(screen.getByRole('button', { name: '取消本次交接并恢复预隔离' }));
    expect(screen.getByRole('alertdialog', { name: '确认取消本次 Desktop 升级交接' })).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog', { name: '确认取消本次 Desktop 升级交接' })).toBeNull();

    await user.click(screen.getByRole('button', { name: '取消本次交接并恢复预隔离' }));
    const confirmCancelDialog = screen.getByRole('alertdialog', {
      name: '确认取消本次 Desktop 升级交接',
    });
    await user.click(
      within(confirmCancelDialog).getByRole('button', { name: '确认取消并恢复预隔离' }),
    );
    expect(onCancelHandoff).toHaveBeenCalledTimes(1);

    // When a distinct step.detailLog exists alongside Desktop handoff Step 4,
    // render the distinct detailLog once without duplicating summary.
    const distinctDetailLog = 'wrote ~/.dsh/update-helper/pending-plan.json';
    rerender(
      <div className="du-root">
        <UpgradeProgressView
          executionState={{
            ...duplicatedDesktopState,
            steps: duplicatedDesktopState.steps.map((step) =>
              step.id === 'host-upgrade' ? { ...step, detailLog: distinctDetailLog } : step,
            ),
          }}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
        />
      </div>,
    );

    const logLines = container.querySelectorAll('.du-log-line');
    expect(logLines).toHaveLength(1);
    expect(logLines[0]?.textContent).toBe(distinctDetailLog);
  });

  it('[v0.2.5 Round 2 P1-1] renders dismissible error banner in UpgradeProgressView when errorMessage is provided', async () => {
    const user = userEvent.setup();
    const onDismissError = vi.fn();

    render(
      <div className="du-root">
        <UpgradeProgressView
          executionState={createWebExecutionState({
            track: 'electron-desktop',
            profile: 'desktop',
            phase: 'awaiting-desktop-restart',
            progressPercent: 55,
            currentStepId: 'host-upgrade',
          })}
          errorMessage="当前交接计划正在恢复中或已结束，无法取消。"
          onDismissError={onDismissError}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
        />
      </div>,
    );

    const alertBanner = screen.getByRole('alert');
    expect(alertBanner.textContent).toContain('当前交接计划正在恢复中或已结束，无法取消。');
    await user.click(within(alertBanner).getByRole('button', { name: '关闭' }));
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });
});

describe('SnapshotDrawer', () => {
  const snapshots: readonly SnapshotManifest[] = [
    {
      snapshotId: 'snap-20261226-0442',
      createdAt: '2026-12-26T04:42:00.000Z',
      trigger: 'auto-upgrade',
      profile: 'desktop',
      dshVersion: '0.3.2',
      targetDshVersion: '0.4.0',
      distribution: 'electron-desktop',
      nodeVersion: '22.15.0',
      pluginCount: 7,
      enabledPlugins: ['@xxxyz/dsh-mcp-manager', 'dsh-agent-compare'],
      files: [
        {
          relativePath: 'profile-package.json',
          originalPath: '/Users/demo/.dsh/profiles/desktop/package.json',
          sha256: 'abcdef0123456789abcdef0123456789',
          sizeBytes: 2048,
        },
      ],
      totalSizeBytes: 24576,
    },
  ];

  const quarantined: readonly QuarantineRecord[] = [
    {
      id: 'legacy-theme',
      packageName: 'dsh-legacy-theme-bridge',
      displayName: 'Legacy Theme Bridge',
      previousVersion: '1.4.2',
      previousEnabled: true,
      quarantinedAt: '2026-12-26T04:42:02.000Z',
      reason: '移除 ctx.theme.injectStyle',
      targetDshVersion: '0.4.0',
      availableUpgradeVersion: '1.5.0',
    },
  ];

  it('supports quarantined recovery, manifest inspection, Escape precedence (confirm -> drawer), focus restore, and shared mutation lock', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onCreateSnapshot = vi.fn();
    const onRollback = vi.fn();
    const onRestoreQuarantined = vi.fn();

    const triggerBtn = document.createElement('button');
    triggerBtn.textContent = 'open trigger';
    document.body.appendChild(triggerBtn);
    triggerBtn.focus();

    const { rerender } = render(
      <div className="du-root">
        <SnapshotDrawer
          open={true}
          snapshots={snapshots}
          quarantined={quarantined}
          activeSnapshotId="snap-20261226-0442"
          onClose={onClose}
          onCreateSnapshot={onCreateSnapshot}
          onRollback={onRollback}
          onRestoreQuarantined={onRestoreQuarantined}
        />
      </div>,
    );

    const dialogEl = screen.getByRole('dialog', { name: '快照回滚与隔离恢复' });
    expect(dialogEl.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).not.toBe(triggerBtn);
    expect(dialogEl.contains(document.activeElement)).toBe(true);

    // Scrim button is excluded from Tab order.
    const scrimBtn = screen.getByRole('button', { name: '关闭快照抽屉' });
    expect(scrimBtn.getAttribute('tabindex')).toBe('-1');

    expect(
      screen.getByText(
        '回滚仅恢复 DSH 版本、插件版本与启停配置，绝不修改对话记录与本地工作区文件。',
      ),
    ).toBeTruthy();

    expect(screen.getByText('1 个已有适配新版')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保持隔离' }));
    expect(screen.getByRole('button', { name: '已保持隔离' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '升级并恢复启用' }));
    expect(onRestoreQuarantined).toHaveBeenCalledWith({
      packageNames: ['dsh-legacy-theme-bridge'],
      upgradeBeforeRestore: true,
    });

    await user.click(screen.getByRole('button', { name: '+ 手动快照' }));
    expect(onCreateSnapshot).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '清单' }));
    expect(screen.getByText('profile-package.json')).toBeTruthy();

    // Open two-step rollback confirmation; first Escape closes confirm box ONLY (not drawer!).
    await user.click(screen.getByRole('button', { name: '回滚到此快照' }));
    expect(screen.getByRole('alertdialog', { name: '确认回滚快照' })).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog', { name: '确认回滚快照' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Open confirm box again and confirm rollback.
    await user.click(screen.getByRole('button', { name: '回滚到此快照' }));
    const confirmDialog = screen.getByRole('alertdialog', { name: '确认回滚快照' });
    await user.click(within(confirmDialog).getByRole('button', { name: '确认回滚' }));
    expect(onRollback).toHaveBeenCalledWith('snap-20261226-0442');

    // While busySnapshotId is set, confirmation shows "回滚中…" and locks all other mutation actions.
    rerender(
      <div className="du-root">
        <SnapshotDrawer
          open={true}
          snapshots={snapshots}
          quarantined={quarantined}
          activeSnapshotId="snap-20261226-0442"
          busySnapshotId="snap-20261226-0442"
          onClose={onClose}
          onCreateSnapshot={onCreateSnapshot}
          onRollback={onRollback}
          onRestoreQuarantined={onRestoreQuarantined}
        />
      </div>,
    );
    expect((screen.getByRole('button', { name: '回滚中…' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole('button', { name: '+ 手动快照' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole('button', { name: '升级并恢复启用' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    // Clear busySnapshotId -> confirm dialog auto-closes; Escape now closes drawer.
    rerender(
      <div className="du-root">
        <SnapshotDrawer
          open={true}
          snapshots={snapshots}
          quarantined={quarantined}
          activeSnapshotId="snap-20261226-0442"
          busySnapshotId={null}
          onClose={onClose}
          onCreateSnapshot={onCreateSnapshot}
          onRollback={onRollback}
          onRestoreQuarantined={onRestoreQuarantined}
        />
      </div>,
    );
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);

    // Closing restores focus back to original trigger button.
    rerender(
      <div className="du-root">
        <SnapshotDrawer
          open={false}
          snapshots={snapshots}
          quarantined={quarantined}
          onClose={onClose}
          onCreateSnapshot={onCreateSnapshot}
          onRollback={onRollback}
          onRestoreQuarantined={onRestoreQuarantined}
        />
      </div>,
    );
    expect(document.activeElement).toBe(triggerBtn);
    triggerBtn.remove();
  });

  it('[v0.2.5] resolves quarantined compatible updates from live plugins prop, supports 检查新版, and localizes English snapshot notes', async () => {
    const user = userEvent.setup();
    const onCheckQuarantinedUpdates = vi.fn();
    const onRestoreQuarantined = vi.fn();

    const firstSnapshot = snapshots[0];
    const firstQuarantined = quarantined[0];
    if (!firstSnapshot || !firstQuarantined) {
      throw new Error('Expected snapshot and quarantine fixtures');
    }

    render(
      <div className="du-root">
        <SnapshotDrawer
          open={true}
          snapshots={[
            {
              ...firstSnapshot,
              note: 'Pre-handoff Desktop snapshot for plan plan-99 (0.3.2 -> 0.4.0)',
            },
          ]}
          quarantined={[
            {
              ...firstQuarantined,
              availableUpgradeVersion: undefined,
            },
            {
              id: 'q-no-update',
              packageName: 'dsh-still-incompatible',
              displayName: 'Still Incompatible',
              previousVersion: '0.9.0',
              previousEnabled: true,
              quarantinedAt: '2026-12-31T00:00:00.000Z',
              reason: 'incompatible',
              targetDshVersion: '0.4.0',
            },
          ]}
          plugins={[
            {
              id: 'legacy-theme',
              packageName: 'dsh-legacy-theme-bridge',
              displayName: 'Legacy Theme Bridge',
              source: 'npm',
              currentVersion: '1.4.2',
              enabled: false,
              pinned: false,
              quarantined: true,
              fiberState: 'disabled',
              risk: 'blocking',
              reasons: ['已隔离'],
              evidenceBadges: [],
              declaredDshRange: '<0.4.0',
              availableUpdate: {
                latestCompatibleVersion: '1.6.0',
                latestVersion: '1.6.0',
                source: 'npm',
                compatibleWithCurrentDsh: true,
              },
              staticHits: [],
              warnings: {
                hasNativeAddon: false,
                hasDoubleMount: false,
                shadowsCorePackages: [],
                overridesPresetOrProjection: false,
              },
              recommendedAction: 'quarantine',
            },
          ]}
          onClose={vi.fn()}
          onCreateSnapshot={vi.fn()}
          onRollback={vi.fn()}
          onRestoreQuarantined={onRestoreQuarantined}
          onCheckQuarantinedUpdates={onCheckQuarantinedUpdates}
        />
      </div>,
    );

    // Localized snapshot note
    expect(screen.getByText(/Desktop 升级交接前自动快照/)).toBeTruthy();

    // Live availableUpdate.latestCompatibleVersion unlocks "升级并恢复启用"
    expect(screen.getByText('1 个已有适配新版')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '升级并恢复启用' }));
    expect(onRestoreQuarantined).toHaveBeenCalledWith({
      packageNames: ['dsh-legacy-theme-bridge'],
      upgradeBeforeRestore: true,
    });

    // Record without known compatible version offers "检查新版"
    await user.click(screen.getByRole('button', { name: '检查新版' }));
    expect(onCheckQuarantinedUpdates).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: 'dsh-still-incompatible' }),
    );
  });
});
