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

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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
  it('polls /execution-state in Web detached mode, tolerates restart disconnect, and transitions to committed', async () => {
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

    const getExecutionState = vi
      .fn()
      .mockRejectedValueOnce(new Error('Connection reset during restart'))
      .mockResolvedValueOnce(committedState);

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

    expect(screen.getByText('正在安全升级至 v0.4.0')).toBeTruthy();
    expect(screen.getByText('Web / CLI 脱离守护轨')).toBeTruthy();
    expect(screen.getByText(/verify sha512 integrity OK/)).toBeTruthy();

    // First poll fails transiently (detached restart): shows reconnecting notice, does not crash.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByText('脱离守护进程正在重启宿主服务…')).toBeTruthy();

    // Second poll succeeds with committed state.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByText('已安全升级至 v0.4.0')).toBeTruthy();
    expect(screen.getByText(/所有活跃插件运行正常/)).toBeTruthy();
    expect(onStateChange).toHaveBeenCalledWith(committedState);

    // Polling stops once terminal phase is reached.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(getExecutionState).toHaveBeenCalledTimes(2);
  });

  it('renders Electron Desktop official updater handoff instructions and expandable detailed logs', async () => {
    const user = userEvent.setup();
    const desktopState = createWebExecutionState({
      track: 'electron-desktop',
      profile: 'desktop',
      phase: 'awaiting-desktop-restart',
      progressPercent: 60,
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

    render(
      <div className="du-root">
        <UpgradeProgressView
          executionState={desktopState}
          onBack={vi.fn()}
          onOpenSnapshots={vi.fn()}
        />
      </div>,
    );

    expect(screen.getByText('Desktop 官方交接轨')).toBeTruthy();
    expect(screen.getByText(/请移交官方签名更新器/)).toBeTruthy();
    expect(screen.getAllByText(/pending-plan\.json/).length).toBeGreaterThanOrEqual(1);

    // Toggle detailed logs.
    await user.click(screen.getByRole('button', { name: '查看详细日志' }));
    expect(screen.getByLabelText('详细终端日志').textContent).toContain(
      'wrote ~/.dsh/update-helper/pending-plan.json',
    );
  });

  it('offers isolate-failed-plugins and one-click rollback controls when watchdog detects failure', async () => {
    const user = userEvent.setup();
    const onRollback = vi.fn();
    const onIsolateFailedPlugins = vi.fn();

    const failedState = createWebExecutionState({
      phase: 'failed',
      progressPercent: 90,
      failedPlugins: ['dsh-broken-plugin'],
      error: 'dsh-broken-plugin 首启挂载超时',
    });

    render(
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

  it('supports quarantined recovery, manifest inspection, two-step rollback confirmation, and Escape close', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onCreateSnapshot = vi.fn();
    const onRollback = vi.fn();
    const onRestoreQuarantined = vi.fn();

    render(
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

    // Safety commitment text is always visible.
    expect(
      screen.getByText(
        '回滚仅恢复 DSH 版本、插件版本与启停配置，绝不修改对话记录与本地工作区文件。',
      ),
    ).toBeTruthy();

    // Quarantined recovery: upgrade and restore.
    expect(screen.getByText('1 个已有适配新版')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保持隔离' }));
    expect(screen.getByRole('button', { name: '已保持隔离' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '升级并恢复启用' }));
    expect(onRestoreQuarantined).toHaveBeenCalledWith({
      packageNames: ['dsh-legacy-theme-bridge'],
      upgradeBeforeRestore: true,
    });

    // Manual snapshot button.
    await user.click(screen.getByRole('button', { name: '+ 手动快照' }));
    expect(onCreateSnapshot).toHaveBeenCalledTimes(1);

    // Expand manifest files.
    await user.click(screen.getByRole('button', { name: '清单' }));
    expect(screen.getByText('profile-package.json')).toBeTruthy();

    // Two-step rollback confirmation.
    await user.click(screen.getByRole('button', { name: '回滚到此快照' }));
    expect(onRollback).not.toHaveBeenCalled();

    const confirmDialog = screen.getByRole('alertdialog', { name: '确认回滚快照' });
    await user.click(within(confirmDialog).getByRole('button', { name: '确认回滚' }));
    expect(onRollback).toHaveBeenCalledWith('snap-20261226-0442');

    // Escape closes drawer.
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
