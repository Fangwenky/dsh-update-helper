import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StatusResponseDto } from '../../src/core/contracts.js';
import { DashboardView } from '../../src/client/components/DashboardView.js';

afterEach(() => {
  cleanup();
});

function createMockStatus(overrides: Partial<StatusResponseDto> = {}): StatusResponseDto {
  return {
    env: {
      platform: 'darwin',
      arch: 'arm64',
      distribution: 'electron-desktop',
      dshVersion: '0.3.2',
      dshChannel: 'latest',
      installDir: '/Applications/DeepSeek Harness.app',
      dshHomeDir: '/Users/demo/.dsh',
      activeProfile: 'desktop',
      profileDir: '/Users/demo/.dsh/profiles/desktop',
      availableProfiles: ['desktop', 'web'],
      nodeRuntime: {
        executablePath: '/usr/local/bin/node',
        version: '22.15.0',
        source: 'system-path',
      },
      canSelfUpgradeHostBinary: false,
      detectedAt: '2026-12-26T04:00:00.000Z',
    },
    target: {
      currentVersion: '0.3.2',
      targetVersion: '0.4.0',
      channel: 'latest',
      isUpToDate: false,
      isDowngrade: false,
      publishedAt: '2026-12-24T12:00:00.000Z',
      breakingChangesCount: 1,
      offlineDegraded: false,
      lastCheckedAt: '2026-12-26T04:00:00.000Z',
    },
    plugins: [
      {
        id: 'mcp-manager',
        packageName: '@xxxyz/dsh-mcp-manager',
        displayName: 'MCP Manager',
        source: 'npm',
        currentVersion: '3.1.1',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'co-upgrade-available',
        reasons: ['v3.2.0 已适配 dsh v0.4.0 槽位规范'],
        evidenceBadges: ['契约: engines.dsh'],
        declaredDshRange: '>=0.3.0 <0.4.0',
        coUpgradeCandidate: {
          version: '3.2.0',
          source: 'npm',
          changelogSummary: '适配 v0.4.0 槽位校验',
        },
        staticHits: [],
        warnings: {
          hasNativeAddon: false,
          hasDoubleMount: false,
          shadowsCorePackages: [],
          overridesPresetOrProjection: false,
        },
        recommendedAction: 'co-upgrade',
      },
      {
        id: 'legacy-theme',
        packageName: 'dsh-legacy-theme-bridge',
        displayName: 'Legacy Theme Bridge',
        source: 'github',
        currentVersion: '1.4.2',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'blocking',
        reasons: ['调用了已在 v0.4.0 移除的 ctx.theme.injectStyle'],
        evidenceBadges: ['扫描: v0.4.0'],
        declaredDshRange: '<0.4.0',
        staticHits: [],
        warnings: {
          hasNativeAddon: false,
          hasDoubleMount: false,
          shadowsCorePackages: [],
          overridesPresetOrProjection: false,
        },
        recommendedAction: 'quarantine',
      },
      {
        id: 'agent-compare',
        packageName: 'dsh-agent-compare',
        displayName: 'Agent Compare',
        source: 'npm',
        currentVersion: '3.3.0',
        enabled: true,
        pinned: true,
        quarantined: false,
        fiberState: 'active',
        risk: 'compatible',
        reasons: ['声明支持 dsh >=0.3.0 <0.5.0'],
        evidenceBadges: ['契约: engines.dsh'],
        declaredDshRange: '>=0.3.0 <0.5.0',
        staticHits: [],
        warnings: {
          hasNativeAddon: false,
          hasDoubleMount: false,
          shadowsCorePackages: [],
          overridesPresetOrProjection: false,
        },
        recommendedAction: 'keep',
      },
      {
        id: 'auto-commit',
        packageName: 'dsh-auto-commit-helper',
        displayName: 'Auto Commit Helper',
        source: 'github',
        currentVersion: '0.5.1',
        enabled: false,
        pinned: false,
        quarantined: true,
        fiberState: 'disabled',
        risk: 'blocking',
        reasons: ['上次升级时因不兼容自动隔离（用户配置已保留）'],
        evidenceBadges: [],
        declaredDshRange: '<0.4.0',
        staticHits: [],
        warnings: {
          hasNativeAddon: false,
          hasDoubleMount: false,
          shadowsCorePackages: [],
          overridesPresetOrProjection: false,
        },
        recommendedAction: 'quarantine',
      },
      {
        id: 'home-guard',
        packageName: 'dsh-global-readonly-plugin',
        displayName: 'Global Readonly Plugin',
        source: 'home-readonly',
        currentVersion: '1.0.0',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'compatible',
        reasons: ['全局层只读插件'],
        evidenceBadges: [],
        declaredDshRange: '>=0.3.0 <0.5.0',
        staticHits: [],
        warnings: {
          hasNativeAddon: false,
          hasDoubleMount: false,
          shadowsCorePackages: [],
          overridesPresetOrProjection: false,
        },
        recommendedAction: 'keep',
      },
    ],
    quarantined: [
      {
        id: 'auto-commit',
        packageName: 'dsh-auto-commit-helper',
        displayName: 'Auto Commit Helper',
        previousVersion: '0.5.1',
        previousEnabled: true,
        quarantinedAt: '2026-12-20T10:00:00.000Z',
        reason: '不兼容 v0.4.0',
        targetDshVersion: '0.4.0',
      },
    ],
    snapshots: [
      {
        snapshotId: 'snap-20261226-0442',
        createdAt: '2026-12-26T04:42:00.000Z',
        trigger: 'auto-upgrade',
        profile: 'desktop',
        dshVersion: '0.3.2',
        targetDshVersion: '0.4.0',
        distribution: 'electron-desktop',
        nodeVersion: '22.15.0',
        pluginCount: 5,
        enabledPlugins: ['@xxxyz/dsh-mcp-manager', 'dsh-agent-compare'],
        files: [],
        totalSizeBytes: 24576,
      },
    ],
    preferences: {
      pinnedPlugins: ['dsh-agent-compare'],
    },
    executionState: null,
    pendingDesktopPlan: null,
    ...overrides,
  };
}

describe('DashboardView', () => {
  it('renders host status card, filters tabs, search query, and triggers primary actions', async () => {
    const user = userEvent.setup();
    const onOpenPreflight = vi.fn();
    const onOpenSnapshots = vi.fn();
    const onRefresh = vi.fn();

    render(
      <div className="du-root">
        <DashboardView
          status={createMockStatus()}
          onRefresh={onRefresh}
          onOpenPreflight={onOpenPreflight}
          onOpenSnapshots={onOpenSnapshots}
          onTogglePlugin={vi.fn()}
          onTogglePin={vi.fn()}
          onUpdatePlugin={vi.fn()}
          onCheckQuarantinedPlugin={vi.fn()}
        />
      </div>,
    );

    expect(screen.getByText('v0.3.2 → v0.4.0')).toBeTruthy();
    expect(screen.getByText('Desktop')).toBeTruthy();
    expect(screen.getByText('历史快照 (1)')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '更新前体检' }));
    expect(onOpenPreflight).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: /历史快照/ }));
    expect(onOpenSnapshots).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '刷新状态' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Filter to "不兼容" -> only dsh-legacy-theme-bridge (non-quarantined blocking).
    await user.click(screen.getByRole('tab', { name: /不兼容/ }));
    expect(screen.getByText('dsh-legacy-theme-bridge')).toBeTruthy();
    expect(screen.queryByText('@xxxyz/dsh-mcp-manager')).toBeNull();

    // Filter to "有更新" -> only @xxxyz/dsh-mcp-manager.
    await user.click(screen.getByRole('tab', { name: /有更新/ }));
    expect(screen.getByText('@xxxyz/dsh-mcp-manager')).toBeTruthy();
    expect(screen.queryByText('dsh-legacy-theme-bridge')).toBeNull();

    // Filter to "已禁用" -> quarantined plugin.
    await user.click(screen.getByRole('tab', { name: /已禁用/ }));
    expect(screen.getByText('dsh-auto-commit-helper')).toBeTruthy();

    // Reset back to all and search.
    await user.click(screen.getByRole('tab', { name: /全部/ }));
    const searchInput = screen.getByRole('searchbox', { name: '搜索插件' });
    await user.type(searchInput, 'compare');
    expect(screen.getByText('dsh-agent-compare')).toBeTruthy();
    expect(screen.queryByText('@xxxyz/dsh-mcp-manager')).toBeNull();
  });

  it('handles Pin toggle, normal switch toggle, quarantined force-enable confirmation, and readonly protection', async () => {
    const user = userEvent.setup();
    const onTogglePin = vi.fn();
    const onTogglePlugin = vi.fn();
    const onUpdatePlugin = vi.fn();

    render(
      <div className="du-root">
        <DashboardView
          status={createMockStatus()}
          onRefresh={vi.fn()}
          onOpenPreflight={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onTogglePlugin={onTogglePlugin}
          onTogglePin={onTogglePin}
          onUpdatePlugin={onUpdatePlugin}
          onCheckQuarantinedPlugin={vi.fn()}
        />
      </div>,
    );

    // Pin button for @xxxyz/dsh-mcp-manager.
    const pinBtn = screen.getByRole('button', { name: '锁定 @xxxyz/dsh-mcp-manager 版本' });
    expect(pinBtn.getAttribute('aria-pressed')).toBe('false');
    await user.click(pinBtn);
    expect(onTogglePin).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: '@xxxyz/dsh-mcp-manager' }),
    );

    // Single-plugin update button.
    await user.click(screen.getByRole('button', { name: '更新' }));
    expect(onUpdatePlugin).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: '@xxxyz/dsh-mcp-manager' }),
    );

    // Normal enabled switch toggles immediately.
    const mcpSwitch = screen.getByRole('switch', {
      name: '切换 @xxxyz/dsh-mcp-manager 启用状态',
    });
    await user.click(mcpSwitch);
    expect(onTogglePlugin).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: '@xxxyz/dsh-mcp-manager' }),
      false,
    );

    // Quarantined switch requires confirmation before calling onTogglePlugin with forceEnableQuarantined=true.
    const quarantinedSwitch = screen.getByRole('switch', {
      name: '切换 dsh-auto-commit-helper 启用状态',
    });
    await user.click(quarantinedSwitch);
    expect(onTogglePlugin).toHaveBeenCalledTimes(1);

    const dialog = screen.getByRole('alertdialog', { name: '确认强制启用已隔离插件' });
    await user.click(within(dialog).getByRole('button', { name: '确认强制启用' }));
    expect(onTogglePlugin).toHaveBeenLastCalledWith(
      expect.objectContaining({ packageName: 'dsh-auto-commit-helper' }),
      true,
      true,
    );

    // Global readonly plugin has no toggle switch and displays "全局只读".
    expect(
      screen.queryByRole('switch', { name: '切换 dsh-global-readonly-plugin 启用状态' }),
    ).toBeNull();
    expect(screen.getAllByText('全局只读').length).toBeGreaterThanOrEqual(1);
  });

  it('displays offline degraded notice without blocking local plugin controls', async () => {
    const user = userEvent.setup();
    const onTogglePin = vi.fn();
    const status = createMockStatus({
      target: {
        currentVersion: '0.3.2',
        targetVersion: '0.3.2',
        channel: 'latest',
        isUpToDate: true,
        isDowngrade: false,
        breakingChangesCount: 0,
        offlineDegraded: true,
        lastCheckedAt: '2026-12-26T04:00:00.000Z',
      },
    });

    render(
      <div className="du-root">
        <DashboardView
          status={status}
          onRefresh={vi.fn()}
          onOpenPreflight={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePin={onTogglePin}
          onUpdatePlugin={vi.fn()}
          onCheckQuarantinedPlugin={vi.fn()}
        />
      </div>,
    );

    expect(screen.getByText(/无法连接版本源/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '检查更新' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '锁定 dsh-agent-compare 版本' }));
    expect(onTogglePin).toHaveBeenCalledTimes(1);
  });
});
