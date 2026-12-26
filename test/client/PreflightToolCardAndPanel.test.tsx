import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StatusResponseDto } from '../../src/core/contracts.js';
import type { PreflightReport, UpgradeExecutionState, UpgradePlan } from '../../src/core/types.js';
import type { UpdateHelperApiClient } from '../../src/client/api.js';
import { clearPendingNavigationIntent } from '../../src/client/api.js';
import { PreflightToolCard } from '../../src/client/components/PreflightToolCard.js';
import { SettingsPanel } from '../../src/client/SettingsPanel.js';

afterEach(() => {
  cleanup();
  clearPendingNavigationIntent();
});

function createReport(): PreflightReport {
  return {
    reportId: 'rep-chat-01',
    generatedAt: '2026-12-26T04:40:00.000Z',
    durationMs: 800,
    env: {
      platform: 'darwin',
      arch: 'arm64',
      distribution: 'npm-global',
      dshVersion: '0.3.2',
      dshChannel: 'latest',
      installDir: '/usr/local/lib/node_modules/@deepseek-ai/dsh',
      dshHomeDir: '/Users/demo/.dsh',
      activeProfile: 'web',
      profileDir: '/Users/demo/.dsh/profiles/web',
      availableProfiles: ['web'],
      nodeRuntime: {
        executablePath: '/usr/local/bin/node',
        version: '22.15.0',
        source: 'system-path',
      },
      canSelfUpgradeHostBinary: true,
      detectedAt: '2026-12-26T04:40:00.000Z',
    },
    targetDshVersion: '0.4.0',
    isDowngrade: false,
    hostGates: [],
    hasHardHostBlocker: false,
    breakingChangesSummary: ['移除 ctx.theme.injectStyle'],
    plugins: [
      {
        id: 'legacy-xss',
        packageName: 'dsh-legacy-theme-bridge',
        displayName: 'Legacy Theme Bridge',
        source: 'github',
        currentVersion: '1.4.2',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'blocking',
        reasons: ['调用已移除 API ctx.theme.injectStyle'],
        evidenceBadges: ['扫描: v0.4.0'],
        declaredDshRange: '<0.4.0',
        staticHits: [
          {
            ruleId: 'evil-url-rule',
            severity: 'high',
            introducedInDsh: '0.4.0',
            symbolOrPattern: 'ctx.theme.injectStyle',
            file: 'lib/client.js',
            line: 42,
            snippet: 'ctx.theme.injectStyle("<img src=x onerror=alert(1)>")',
            upgradeGuideUrl: 'javascript:alert(document.cookie)',
          },
          {
            ruleId: 'safe-url-rule',
            severity: 'high',
            introducedInDsh: '0.4.0',
            symbolOrPattern: 'ctx.slots.register',
            file: 'lib/slots.js',
            line: 12,
            snippet: 'ctx.slots.register({ id: "demo" })',
            upgradeGuideUrl:
              'https://github.com/deepseek-ai/deepseek-harness/blob/main/MIGRATION.md',
          },
        ],
        warnings: {
          hasNativeAddon: false,
          hasDoubleMount: false,
          shadowsCorePackages: [],
          overridesPresetOrProjection: false,
        },
        communityMeta: {
          catalogSource: 'awesome-dsh-plugin',
          dshPluginAppUrl: 'javascript:void(0)',
        },
        recommendedAction: 'quarantine',
      },
      {
        id: 'mcp-mgr',
        packageName: '@xxxyz/dsh-mcp-manager',
        displayName: 'MCP Manager',
        source: 'npm',
        currentVersion: '3.1.1',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'co-upgrade-available',
        reasons: ['已有适配新版 v3.2.0'],
        evidenceBadges: [],
        declaredDshRange: '>=0.3.0 <0.4.0',
        coUpgradeCandidate: {
          version: '3.2.0',
          source: 'npm',
          changelogSummary: '支持 v0.4.0 槽位校验',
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
          dshPluginAppUrl: 'http://insecure.example.com/plugin',
        },
        recommendedAction: 'co-upgrade',
      },
      {
        id: 'compat-1',
        packageName: 'dsh-agent-compare',
        displayName: 'Agent Compare',
        source: 'npm',
        currentVersion: '3.3.0',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'compatible',
        reasons: ['已兼容 v0.4.0'],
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
    counts: {
      total: 3,
      blocking: 1,
      coUpgradeAvailable: 1,
      unknown: 0,
      compatible: 1,
      quarantined: 0,
    },
    catalogDegraded: false,
  };
}

describe('PreflightToolCard', () => {
  it('renders JSON-stringified tool results, strips javascript:/http: URLs, and only allows safe https:// links', async () => {
    const user = userEvent.setup();
    const report = createReport();
    const onOpenPreflight = vi.fn();

    render(<PreflightToolCard result={JSON.stringify(report)} onOpenPreflight={onOpenPreflight} />);

    expect(screen.getByText('安全更新体检摘要')).toBeTruthy();
    expect(screen.getByText('v0.3.2 → v0.4.0')).toBeTruthy();
    expect(screen.getByText('需处理 1 项不兼容')).toBeTruthy();
    expect(screen.getByText('1 个不兼容')).toBeTruthy();
    expect(screen.getByText('1 个可协同升级')).toBeTruthy();
    expect(screen.getByText('1 个已验证兼容')).toBeTruthy();

    // Expand incompatible details inside chat card.
    await user.click(screen.getByRole('button', { name: '查看不兼容详情' }));
    expect(screen.getByText(/lib\/client\.js:42/)).toBeTruthy();

    // Ensure NO link uses javascript:, data:, or http: protocol!
    const allLinks = screen.getAllByRole('link');
    expect(allLinks.length).toBeGreaterThanOrEqual(1);
    for (const link of allLinks) {
      const href = link.getAttribute('href') ?? '';
      expect(href.startsWith('https://')).toBe(true);
      expect(href).not.toContain('javascript:');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }

    // Trigger navigation to Settings preflight view.
    await user.click(screen.getByRole('button', { name: '打开更新体检详情 ↗' }));
    expect(onOpenPreflight).toHaveBeenCalledWith(report, { focusIncompatible: false });
  });

  it('renders loading and fallback states safely when report is unavailable', () => {
    const { rerender } = render(<PreflightToolCard status="running" />);
    expect(screen.getByText('正在运行安全体检')).toBeTruthy();

    rerender(<PreflightToolCard result="not-json" error="网络超时" />);
    expect(screen.getByText('安全更新体检暂未返回结构化结果')).toBeTruthy();
    expect(screen.getByText('网络超时')).toBeTruthy();
  });
});

describe('SettingsPanel end-to-end flow with PreflightToolCard navigation', () => {
  it('opens PreflightView from chat card intent and executes createPlan -> applyPlan -> UpgradeProgressView', async () => {
    const user = userEvent.setup();
    const report = createReport();

    const statusDto: StatusResponseDto = {
      env: report.env,
      target: {
        currentVersion: '0.3.2',
        targetVersion: '0.4.0',
        channel: 'latest',
        isUpToDate: false,
        isDowngrade: false,
        breakingChangesCount: 1,
        offlineDegraded: false,
        lastCheckedAt: report.generatedAt,
      },
      plugins: report.plugins,
      quarantined: [],
      snapshots: [],
      preferences: { pinnedPlugins: [] },
      executionState: null,
      pendingDesktopPlan: null,
    };

    const plan: UpgradePlan = {
      planId: 'plan-e2e-1',
      reportId: report.reportId,
      createdAt: '2026-12-26T04:41:00.000Z',
      profile: 'web',
      track: 'cli-detached',
      fromDshVersion: '0.3.2',
      targetDshVersion: '0.4.0',
      isDowngrade: false,
      createSnapshot: true,
      autoRollback: true,
      actions: [],
    };

    const execState: UpgradeExecutionState = {
      executionId: 'exec-e2e-1',
      planId: plan.planId,
      track: 'cli-detached',
      profile: 'web',
      fromDshVersion: '0.3.2',
      targetDshVersion: '0.4.0',
      phase: 'committed',
      progressPercent: 100,
      snapshotId: 'snap-e2e-1',
      steps: [
        { id: 'snapshot', title: '创建配置与版本快照', status: 'completed', durationMs: 300 },
        { id: 'quarantine', title: '临时隔离不兼容插件', status: 'completed', durationMs: 120 },
        { id: 'co-upgrade', title: '协同更新适配插件', status: 'completed', durationMs: 2100 },
        { id: 'host-upgrade', title: '升级 DSH 本体并重启', status: 'completed', durationMs: 4200 },
        { id: 'watchdog', title: '首启健康自检', status: 'completed', durationMs: 900 },
      ],
      startedAt: '2026-12-26T04:41:00.000Z',
      updatedAt: '2026-12-26T04:41:08.000Z',
      finishedAt: '2026-12-26T04:41:08.000Z',
    };

    const mockApi: UpdateHelperApiClient = {
      getStatus: vi.fn().mockResolvedValue(statusDto),
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn().mockResolvedValue({ packageName: 'demo', enabled: false }),
      setPluginPinned: vi.fn().mockResolvedValue({ packageName: 'demo', pinned: true }),
      restoreQuarantined: vi.fn().mockResolvedValue({ restored: [], failed: [] }),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn().mockResolvedValue(execState),
      getExecutionState: vi.fn().mockResolvedValue(execState),
    };

    // Click the chat card CTA before SettingsPanel mounts to verify pending intent handoff.
    const { unmount } = render(<PreflightToolCard report={report} />);
    await user.click(screen.getByRole('button', { name: '打开更新体检详情 ↗' }));
    unmount();

    // Mounting SettingsPanel consumes the pending intent and lands straight in PreflightView.
    render(<SettingsPanel api={mockApi} />);

    await waitFor(() => {
      expect(screen.getByText('DeepSeek Harness v0.3.2 → v0.4.0 安全升级方案')).toBeTruthy();
    });

    // Click primary Safe Upgrade CTA -> createPlan -> applyPlan -> UpgradeProgressView.
    await user.click(
      screen.getByRole('button', { name: '安全升级（协同更新 1 个、临时隔离 1 个）' }),
    );

    await waitFor(() => {
      expect(screen.getByText('已安全升级至 v0.4.0')).toBeTruthy();
    });

    expect(mockApi.createPlan).toHaveBeenCalledTimes(1);
    expect(mockApi.applyPlan).toHaveBeenCalledWith({
      planId: 'plan-e2e-1',
      autoRollback: true,
    });
  });
});
