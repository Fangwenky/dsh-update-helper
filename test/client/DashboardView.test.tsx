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
      releaseNotesUrl: 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/v0.4.0',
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
        communityMeta: {
          catalogSource: 'awesome-dsh-plugin',
          dshPluginAppUrl: 'https://dshplugin.app/plugins/dsh-mcp-manager',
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
        communityMeta: {
          catalogSource: 'awesome-dsh-plugin',
          dshPluginAppUrl: 'javascript:alert(1)',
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
  it('renders host status card, sanitized release/community links, filters tabs, and search query', async () => {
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

    expect(screen.getByRole('heading', { name: 'DSH 更新助手' })).toBeTruthy();
    expect(screen.getByText('v0.3.2 → v0.4.0')).toBeTruthy();
    expect(screen.getByText('Desktop')).toBeTruthy();
    expect(screen.getByText('历史快照 (1)')).toBeTruthy();

    // Release notes & safe plugin directory links are rendered, while javascript: URLs are stripped.
    const releaseLink = screen.getByRole('link', { name: '查看发行说明 ↗' });
    expect(releaseLink.getAttribute('href')).toBe(
      'https://github.com/deepseek-ai/deepseek-harness/releases/tag/v0.4.0',
    );
    expect(releaseLink.getAttribute('rel')).toBe('noopener noreferrer');

    const pluginLinks = screen.getAllByRole('link', { name: '插件详情 ↗' });
    expect(pluginLinks).toHaveLength(1);
    expect(pluginLinks[0]?.getAttribute('href')).toBe(
      'https://dshplugin.app/plugins/dsh-mcp-manager',
    );

    await user.click(screen.getByRole('button', { name: '更新前体检' }));
    expect(onOpenPreflight).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: /历史快照/ }));
    expect(onOpenSnapshots).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '刷新状态' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('tab', { name: /不兼容/ }));
    expect(screen.getByText('dsh-legacy-theme-bridge')).toBeTruthy();
    expect(screen.queryByText('@xxxyz/dsh-mcp-manager')).toBeNull();

    await user.click(screen.getByRole('tab', { name: /有更新/ }));
    expect(screen.getByText('@xxxyz/dsh-mcp-manager')).toBeTruthy();
    expect(screen.queryByText('dsh-legacy-theme-bridge')).toBeNull();

    await user.click(screen.getByRole('tab', { name: /已禁用/ }));
    expect(screen.getByText('dsh-auto-commit-helper')).toBeTruthy();

    await user.click(screen.getByRole('tab', { name: /全部/ }));
    const searchInput = screen.getByRole('searchbox', { name: '搜索插件' });
    await user.type(searchInput, 'compare');
    expect(screen.getByText('dsh-agent-compare')).toBeTruthy();
    expect(screen.queryByText('@xxxyz/dsh-mcp-manager')).toBeNull();
  });

  it('handles Pin toggle, switch toggle, quarantined confirmation, readonly protection, and busy disables', async () => {
    const user = userEvent.setup();
    const onTogglePin = vi.fn();
    const onTogglePlugin = vi.fn();
    const onUpdatePlugin = vi.fn();

    const { rerender } = render(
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

    const pinBtn = screen.getByRole('button', { name: '锁定 @xxxyz/dsh-mcp-manager 版本' });
    expect(pinBtn.getAttribute('aria-pressed')).toBe('false');
    await user.click(pinBtn);
    expect(onTogglePin).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: '@xxxyz/dsh-mcp-manager' }),
    );

    await user.click(screen.getByRole('button', { name: '更新' }));
    expect(onUpdatePlugin).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: '@xxxyz/dsh-mcp-manager' }),
    );

    const mcpSwitch = screen.getByRole('switch', {
      name: '切换 @xxxyz/dsh-mcp-manager 启用状态',
    });
    await user.click(mcpSwitch);
    expect(onTogglePlugin).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: '@xxxyz/dsh-mcp-manager' }),
      false,
    );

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

    expect(
      screen.queryByRole('switch', { name: '切换 dsh-global-readonly-plugin 启用状态' }),
    ).toBeNull();
    expect(screen.getAllByText('全局只读').length).toBeGreaterThanOrEqual(1);

    // Verify busy states disable single-plugin "更新" and quarantined "检查新版".
    rerender(
      <div className="du-root">
        <DashboardView
          status={createMockStatus()}
          isRunningPreflight={true}
          busyQuarantinePackages={new Set(['dsh-auto-commit-helper'])}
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

    expect((screen.getByRole('button', { name: '更新' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '检查新版' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('displays offline cache badge (never green up-to-date) and separates role=alert errors from offline banner', async () => {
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
          errorMessage="切换插件状态失败"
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

    // Error banner is announced via role="alert" AND does not hide the offline notice.
    expect(screen.getByRole('alert').textContent).toContain('切换插件状态失败');
    expect(screen.getByText(/无法连接版本源/)).toBeTruthy();

    // Offline cache must NOT show green "已是最新".
    expect(screen.queryByText(/已是最新/)).toBeNull();
    expect(screen.getByText('离线缓存 v0.3.2')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '锁定 dsh-agent-compare 版本' }));
    expect(onTogglePin).toHaveBeenCalledTimes(1);
  });

  it('displays daily standalone plugin updates when DSH is already up-to-date, blocks blind incompatible updates, and supports batch safe update excluding pinned plugins', async () => {
    const user = userEvent.setup();
    const onSafeUpdatePlugin = vi.fn();
    const onBatchUpdatePlugins = vi.fn();
    const onOpenPreflight = vi.fn();

    const upToDateStatus = createMockStatus({
      target: {
        currentVersion: '0.3.2',
        targetVersion: '0.3.2',
        channel: 'latest',
        isUpToDate: true,
        isDowngrade: false,
        breakingChangesCount: 0,
        offlineDegraded: false,
        lastCheckedAt: '2026-12-27T05:00:00.000Z',
      },
      plugins: [
        {
          id: 'daily-ok',
          packageName: 'dsh-daily-ok',
          displayName: 'Daily OK',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['声明支持 dsh >=0.3.0 <0.5.0'],
          evidenceBadges: ['契约: engines.dsh'],
          declaredDshRange: '>=0.3.0 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '1.2.0',
            latestVersion: '1.2.0',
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
          recommendedAction: 'keep',
        },
        {
          id: 'daily-pinned',
          packageName: 'dsh-daily-pinned',
          displayName: 'Daily Pinned',
          source: 'npm',
          currentVersion: '2.0.0',
          enabled: true,
          pinned: true,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['声明支持 dsh >=0.3.0 <0.5.0'],
          evidenceBadges: ['契约: engines.dsh'],
          declaredDshRange: '>=0.3.0 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '2.1.0',
            latestVersion: '2.1.0',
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
          recommendedAction: 'keep',
        },
        {
          id: 'daily-future',
          packageName: 'dsh-daily-future',
          displayName: 'Daily Future',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['当前版本兼容 v0.3.2'],
          evidenceBadges: ['契约: engines.dsh'],
          declaredDshRange: '>=0.3.0 <0.4.0',
          availableUpdate: {
            latestVersion: '3.0.0',
            source: 'npm',
            compatibleWithCurrentDsh: false,
            incompatibilityReason: 'v3.0.0 requires DSH >=0.5.0 (current DSH: 0.3.2).',
          },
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
    });

    render(
      <div className="du-root">
        <DashboardView
          status={upToDateStatus}
          onRefresh={vi.fn()}
          onOpenPreflight={onOpenPreflight}
          onOpenSnapshots={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePin={vi.fn()}
          onUpdatePlugin={vi.fn()}
          onSafeUpdatePlugin={onSafeUpdatePlugin}
          onBatchUpdatePlugins={onBatchUpdatePlugins}
          onCheckQuarantinedPlugin={vi.fn()}
        />
      </div>,
    );

    // DSH is up-to-date, yet "有更新" filter tab shows 2 compatible updatable plugins
    const updatableTab = screen.getByRole('tab', { name: /有更新/ });
    expect(updatableTab.textContent).toContain('2');

    // Batch button counts ONLY unpinned compatible plugins (1: dsh-daily-ok, excluding pinned dsh-daily-pinned)
    const batchBtn = screen.getByRole('button', { name: '安全更新插件 (1)' });
    await user.click(batchBtn);
    expect(onBatchUpdatePlugins).toHaveBeenCalledWith([
      expect.objectContaining({ packageName: 'dsh-daily-ok' }),
    ]);

    // Incompatible newer version shows amber badge with title and NO blind update button
    const amberBadge = screen.getByText('新版 v3.0.0 需更高 DSH');
    expect(amberBadge.getAttribute('title')).toContain('>=0.5.0');
    const futureRow = screen.getByText('dsh-daily-future').closest('li');
    expect(futureRow).toBeTruthy();
    expect(within(futureRow as HTMLElement).queryByRole('button', { name: '安全更新' })).toBeNull();
    expect(within(futureRow as HTMLElement).queryByRole('button', { name: '更新' })).toBeNull();

    // Compatible standalone update row shows version arrow + 有新版可升 pill + 安全更新 button
    const okRow = screen.getByText('dsh-daily-ok').closest('li') as HTMLElement;
    expect(okRow.textContent).toContain('v1.0.0 → v1.2.0');
    expect(within(okRow).getByText('有新版可升')).toBeTruthy();
    await user.click(within(okRow).getByRole('button', { name: '安全更新' }));
    expect(onSafeUpdatePlugin).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: 'dsh-daily-ok' }),
    );
    expect(onOpenPreflight).not.toHaveBeenCalled();
  });

  it('[P2-3 & P1-2] shows "可更新" summary copy even when only pinned plugins have standalone updates and disables all write controls when anyWriteInFlight is true', () => {
    const pinnedOnlyStatus = createMockStatus({
      target: {
        currentVersion: '0.3.2',
        targetVersion: '0.3.2',
        channel: 'latest',
        isUpToDate: true,
        isDowngrade: false,
        breakingChangesCount: 0,
        offlineDegraded: false,
        lastCheckedAt: '2026-12-27T05:00:00.000Z',
      },
      plugins: [
        {
          id: 'daily-pinned-only',
          packageName: 'dsh-daily-pinned-only',
          displayName: 'Daily Pinned Only',
          source: 'npm',
          currentVersion: '2.0.0',
          enabled: true,
          pinned: true,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['声明支持 dsh >=0.3.0 <0.5.0'],
          evidenceBadges: ['契约: engines.dsh'],
          declaredDshRange: '>=0.3.0 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '2.1.0',
            latestVersion: '2.1.0',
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
          recommendedAction: 'keep',
        },
        {
          id: 'quarantined-item',
          packageName: 'dsh-auto-commit-helper',
          displayName: 'Auto Commit Helper',
          source: 'github',
          currentVersion: '0.5.1',
          enabled: false,
          pinned: false,
          quarantined: true,
          fiberState: 'disabled',
          risk: 'blocking',
          reasons: ['已隔离'],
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
      ],
    });

    render(
      <div className="du-root">
        <DashboardView
          status={pinnedOnlyStatus}
          anyWriteInFlight={true}
          onRefresh={vi.fn()}
          onOpenPreflight={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePin={vi.fn()}
          onUpdatePlugin={vi.fn()}
          onSafeUpdatePlugin={vi.fn()}
          onBatchUpdatePlugins={vi.fn()}
          onCheckQuarantinedPlugin={vi.fn()}
        />
      </div>,
    );

    // [P2-3]: Summary must say "1 可更新" (NOT "1 可协同升") even though the only standalone-updatable plugin is pinned!
    expect(screen.getByText(/1 可更新/)).toBeTruthy();
    expect(screen.queryByText(/可协同升/)).toBeNull();

    // [P1-2]: All competing write controls are disabled while anyWriteInFlight is true
    expect((screen.getByRole('button', { name: '安全更新' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole('button', { name: '锁定 dsh-daily-pinned-only 版本' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (
        screen.getByRole('switch', {
          name: '切换 dsh-daily-pinned-only 启用状态',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect((screen.getByRole('button', { name: '检查新版' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('[v0.2.2] renders isolated failure banner with Retry button that invokes onRefresh and disables while refreshing', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();

    const { rerender } = render(
      <div className="du-root">
        <DashboardView
          status={createMockStatus()}
          errorMessage="以下 1 个插件更新失败（不影响其余插件）：dshmarket: ERR_PNPM_FETCH_404"
          isRefreshing={false}
          onRefresh={onRefresh}
          onOpenPreflight={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePin={vi.fn()}
          onUpdatePlugin={vi.fn()}
          onCheckQuarantinedPlugin={vi.fn()}
        />
      </div>,
    );

    const alertEl = screen.getByRole('alert');
    expect(alertEl.textContent).toContain('以下 1 个插件更新失败（不影响其余插件）');
    expect(alertEl.textContent).toContain('dshmarket: ERR_PNPM_FETCH_404');

    const retryBtn = within(alertEl).getByRole('button', { name: '重试' });
    await user.click(retryBtn);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    rerender(
      <div className="du-root">
        <DashboardView
          status={createMockStatus()}
          errorMessage="以下 1 个插件更新失败（不影响其余插件）：dshmarket: ERR_PNPM_FETCH_404"
          isRefreshing={true}
          onRefresh={onRefresh}
          onOpenPreflight={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePin={vi.fn()}
          onUpdatePlugin={vi.fn()}
          onCheckQuarantinedPlugin={vi.fn()}
        />
      </div>,
    );

    const refreshingRetryBtn = within(screen.getByRole('alert')).getByRole('button', {
      name: '刷新中…',
    }) as HTMLButtonElement;
    expect(refreshingRetryBtn.disabled).toBe(true);
  });

  it('[v0.2.5] selects blocking static hit over positive SemVer reason, shows quarantine upgrade from availableUpdate, supports dismissible action error + keyboard a11y + true empty state', async () => {
    const user = userEvent.setup();
    const onDismissError = vi.fn();
    const onRetryFailedPlugins = vi.fn();
    const onCheckUpdates = vi.fn();

    const status = createMockStatus({
      target: {
        currentVersion: '0.4.0-rc.2',
        targetVersion: '0.4.0-rc.2',
        channel: 'latest',
        isUpToDate: true,
        isDowngrade: false,
        breakingChangesCount: 0,
        offlineDegraded: false,
        lastCheckedAt: '2026-12-31T00:00:00.000Z',
      },
      plugins: [
        {
          id: 'dsh-context',
          packageName: 'dsh-context',
          displayName: 'dsh-context',
          source: 'npm',
          currentVersion: '0.47.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'blocking',
          reasons: [
            'All 3 @deepseek-ai/dsh* peerDependencies satisfy target DSH 0.4.0-rc.2.',
            'Static scan detected breaking API call',
          ],
          evidenceBadges: ['静态扫描'],
          declaredDshRange: '>=0.3.0 <0.5.0',
          staticHits: [
            {
              ruleId: 'cordis-ctx-on-boolean-third-arg',
              severity: 'high',
              introducedInDsh: '0.4.0',
              symbolOrPattern: 'ctx.on(..., true)',
              file: 'lib/index.js',
              line: 12,
              snippet: "ctx.on('ready', fn, true)",
            },
          ],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'quarantine',
        },
        {
          id: 'q-upgrade',
          packageName: 'dsh-quarantined-with-update',
          displayName: 'Quarantined With Update',
          source: 'github',
          currentVersion: '1.0.0',
          enabled: false,
          pinned: false,
          quarantined: true,
          fiberState: 'disabled',
          risk: 'blocking',
          reasons: ['已隔离'],
          evidenceBadges: [],
          declaredDshRange: '<0.4.0',
          availableUpdate: {
            latestCompatibleVersion: '1.3.0',
            latestVersion: '1.3.0',
            source: 'github',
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
      ],
      quarantined: [
        {
          id: 'q-upgrade',
          packageName: 'dsh-quarantined-with-update',
          displayName: 'Quarantined With Update',
          previousVersion: '1.0.0',
          previousEnabled: true,
          quarantinedAt: '2026-12-31T00:00:00.000Z',
          reason: 'incompatible',
          targetDshVersion: '0.4.0-rc.2',
        },
      ],
    });

    const { rerender } = render(
      <div className="du-root">
        <DashboardView
          status={status}
          errorMessage="以下 1 个插件更新失败：dsh-context"
          errorKind="action"
          failedUpdatePlugins={status.plugins.slice(0, 1)}
          onDismissError={onDismissError}
          onRetryFailedPlugins={onRetryFailedPlugins}
          onCheckUpdates={onCheckUpdates}
          onRefresh={vi.fn()}
          onOpenPreflight={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePin={vi.fn()}
          onUpdatePlugin={vi.fn()}
          onCheckQuarantinedPlugin={vi.fn()}
        />
      </div>,
    );

    // [P0-1]: Blocking plugin shows localized static hit reason, NOT positive peerDependencies text!
    expect(screen.queryByText(/All 3 @deepseek-ai\/dsh\* peerDependencies/)).toBeNull();
    expect(screen.getByText(/ctx\.on/)).toBeTruthy();

    // [P0-4]: Quarantined plugin with availableUpdate.latestCompatibleVersion shows "升级并恢复" and v1.3.0
    expect(screen.getByRole('button', { name: '升级并恢复' })).toBeTruthy();
    expect(screen.getByText('v1.3.0')).toBeTruthy();

    // [P1-2]: Up-to-date "检查更新" calls onCheckUpdates
    await user.click(screen.getByRole('button', { name: '检查更新' }));
    expect(onCheckUpdates).toHaveBeenCalledTimes(1);

    // [P1-12]: Action error banner renders "重试失败插件 (1)" and "关闭"
    const alertEl = screen.getByRole('alert');
    await user.click(within(alertEl).getByRole('button', { name: '重试失败插件 (1)' }));
    expect(onRetryFailedPlugins).toHaveBeenCalledTimes(1);
    await user.click(within(alertEl).getByRole('button', { name: '关闭' }));
    expect(onDismissError).toHaveBeenCalledTimes(1);

    // [P2-3]: ArrowRight navigates tablist focus and selection
    const allTab = screen.getByRole('tab', { name: /全部/ });
    allTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: /有更新/ }).getAttribute('aria-selected')).toBe('true');

    // [P2-3]: Escape closes confirmForceEnablePkg alertdialog
    await user.click(screen.getByRole('tab', { name: /全部/ }));
    await user.click(
      screen.getByRole('switch', { name: '切换 dsh-quarantined-with-update 启用状态' }),
    );
    expect(screen.getByRole('alertdialog', { name: '确认强制启用已隔离插件' })).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog', { name: '确认强制启用已隔离插件' })).toBeNull();

    // [P2-3]: True empty state when status.plugins is empty
    rerender(
      <div className="du-root">
        <DashboardView
          status={createMockStatus({ plugins: [] })}
          onRefresh={vi.fn()}
          onOpenPreflight={vi.fn()}
          onOpenSnapshots={vi.fn()}
          onTogglePlugin={vi.fn()}
          onTogglePin={vi.fn()}
          onUpdatePlugin={vi.fn()}
          onCheckQuarantinedPlugin={vi.fn()}
        />
      </div>,
    );
    expect(
      screen.getByText('当前 profile 尚未安装扩展插件，可直接检查 DSH 本体更新。'),
    ).toBeTruthy();

    // [P2-3]: Narrow modal style guards in DU_STYLES
    const { DU_STYLES } = await import('../../src/client/styles.js');
    expect(DU_STYLES).toMatch(
      /\.du-root\s+\.du-ver-pill\s*\{[^}]*12px\/1\.4[^}]*overflow-wrap:\s*anywhere;/,
    );
    expect(DU_STYLES).toMatch(
      /\.du-root\s+\.du-pver\s*\{[^}]*12px\/1\.4[^}]*overflow-wrap:\s*anywhere;/,
    );
    expect(DU_STYLES).toMatch(/\.du-root\s+\.du-drawer\s*\{[^}]*max-width:\s*100%;/);
  });
});
