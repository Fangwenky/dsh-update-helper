import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreflightReport } from '../../src/core/types.js';
import { PreflightView } from '../../src/client/components/PreflightView.js';

afterEach(() => {
  cleanup();
});

function createMockReport(overrides: Partial<PreflightReport> = {}): PreflightReport {
  return {
    reportId: 'rep-20261226-01',
    generatedAt: '2026-12-26T04:40:00.000Z',
    durationMs: 820,
    env: {
      platform: 'linux',
      arch: 'x64',
      distribution: 'npm-global',
      dshVersion: '0.3.2',
      dshChannel: 'latest',
      installDir: '/usr/local/lib/node_modules/@deepseek-ai/dsh',
      dshHomeDir: '/home/demo/.dsh',
      activeProfile: 'web',
      profileDir: '/home/demo/.dsh/profiles/web',
      availableProfiles: ['web'],
      nodeRuntime: {
        executablePath: '/usr/bin/node',
        version: '22.15.0',
        source: 'current-process',
      },
      canSelfUpgradeHostBinary: true,
      detectedAt: '2026-12-26T04:40:00.000Z',
    },
    targetDshVersion: '0.4.0',
    isDowngrade: false,
    hostGates: [],
    hasHardHostBlocker: false,
    breakingChangesSummary: ['移除了已废弃的 ctx.theme.injectStyle，请改用 --dsw-alias-*'],
    plugins: [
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
        reasons: ['engines.dsh 声明 <0.4.0', '静态扫描命中已移除 API ctx.theme.injectStyle'],
        evidenceBadges: ['契约: engines.dsh', '扫描: v0.4.0'],
        declaredDshRange: '<0.4.0',
        staticHits: [
          {
            ruleId: 'removed-theme-inject',
            severity: 'high',
            introducedInDsh: '0.4.0',
            symbolOrPattern: 'ctx.theme.injectStyle',
            file: 'lib/client.js',
            line: 42,
            snippet: 'ctx.theme.injectStyle(".legacy { color: red }")',
            upgradeGuideUrl: 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/v0.4.0',
          },
          {
            ruleId: 'malicious-guide-test',
            severity: 'medium',
            introducedInDsh: '0.4.0',
            symbolOrPattern: 'ctx.on(event, fn, true)',
            file: 'lib/index.js',
            line: 18,
            snippet: 'ctx.on("ready", init, true)',
            upgradeGuideUrl: 'javascript:alert(1)',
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
        reasons: ['v3.2.0 已声明兼容 dsh >=0.4.0'],
        evidenceBadges: ['契约: engines.dsh'],
        declaredDshRange: '>=0.3.0 <0.4.0',
        coUpgradeCandidate: {
          version: '3.2.0',
          source: 'npm',
          changelogSummary: '补齐 slot registrant 字段',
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
        id: 'pinned-notion',
        packageName: '@deepseek-ai/dsh-notion',
        displayName: 'Notion',
        source: 'npm',
        currentVersion: '0.9.4',
        enabled: true,
        pinned: true,
        quarantined: false,
        fiberState: 'active',
        risk: 'co-upgrade-available',
        reasons: ['存在适配新版 v0.10.0，但插件已锁定版本'],
        evidenceBadges: [],
        declaredDshRange: '>=0.3.0 <0.4.0',
        coUpgradeCandidate: {
          version: '0.10.0',
          source: 'npm',
          changelogSummary: '适配 v0.4.0 OAuth 回调',
        },
        staticHits: [],
        warnings: {
          hasNativeAddon: false,
          hasDoubleMount: false,
          shadowsCorePackages: [],
          overridesPresetOrProjection: false,
        },
        recommendedAction: 'skip-pinned',
      },
      {
        id: 'local-hooks',
        packageName: 'local-workflow-hooks',
        displayName: 'Local Workflow Hooks',
        source: 'local-link',
        currentVersion: '0.2.0',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'unknown',
        reasons: ['未声明 engines.dsh，静态扫描仅命中标准槽位 API'],
        evidenceBadges: [],
        declaredDshRange: null,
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
        id: 'linear',
        packageName: '@deepseek-ai/dsh-linear',
        displayName: 'Linear',
        source: 'npm',
        currentVersion: '1.2.0',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'compatible',
        reasons: ['声明支持 dsh >=0.3.0 <0.5.0'],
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
      total: 5,
      blocking: 1,
      coUpgradeAvailable: 2,
      unknown: 1,
      compatible: 1,
      quarantined: 0,
    },
    catalogDegraded: false,
    ...overrides,
  };
}

describe('PreflightView', () => {
  it('renders 4-level risk groups, collapses compatible plugins by default, and filters unsafe hit URLs', async () => {
    const user = userEvent.setup();
    render(
      <div className="du-root">
        <PreflightView report={createMockReport()} onBack={vi.fn()} onSubmitUpgrade={vi.fn()} />
      </div>,
    );

    // Pinned co-upgrade plugin is unchecked by default and marked as pinned.
    const pinnedCheckbox = screen.getByRole('checkbox', {
      name: '同步升级 @deepseek-ai/dsh-notion',
    }) as HTMLInputElement;
    expect(pinnedCheckbox.checked).toBe(false);
    expect(screen.getByText('已锁定（Pin）· 默认跳过')).toBeTruthy();

    // Unpinned co-upgrade plugin is checked by default.
    const mcpCheckbox = screen.getByRole('checkbox', {
      name: '同步升级 @xxxyz/dsh-mcp-manager',
    }) as HTMLInputElement;
    expect(mcpCheckbox.checked).toBe(true);

    // Compatible group is collapsed by default; clicking "展开" reveals details.
    expect(screen.queryByText('声明支持 dsh >=0.3.0 <0.5.0')).toBeNull();
    await user.click(screen.getByRole('button', { name: '展开' }));
    expect(screen.getByText('声明支持 dsh >=0.3.0 <0.5.0')).toBeTruthy();

    // Expand blocking plugin static hits panel and verify sanitized links.
    await user.click(screen.getByRole('button', { name: '查看源码命中' }));
    expect(screen.getByText(/lib\/client\.js:42/)).toBeTruthy();
    expect(screen.getByText(/lib\/index\.js:18/)).toBeTruthy();

    const guideLinks = screen.getAllByRole('link', { name: /查看迁移指南/ });
    expect(guideLinks).toHaveLength(1);
    expect(guideLinks[0]?.getAttribute('href')).toBe(
      'https://github.com/deepseek-ai/deepseek-harness/releases/tag/v0.4.0',
    );
    expect(guideLinks[0]?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('assembles exact CreatePlanRequestDto payload when toggling unknown risk radio and snapshot option', async () => {
    const user = userEvent.setup();
    const onSubmitUpgrade = vi.fn();

    render(
      <div className="du-root">
        <PreflightView
          report={createMockReport()}
          onBack={vi.fn()}
          onSubmitUpgrade={onSubmitUpgrade}
        />
      </div>,
    );

    // Initially: 1 co-upgrade (@xxxyz/dsh-mcp-manager) + 1 quarantine (dsh-legacy-theme-bridge).
    expect(
      screen.getByRole('button', { name: '安全升级（协同更新 1 个、临时隔离 1 个）' }),
    ).toBeTruthy();

    // Switch unknown risk plugin to "临时隔离".
    const unknownGroup = screen.getByRole('group', {
      name: 'local-workflow-hooks 处理方式',
    });
    const quarantineBtn = unknownGroup.querySelectorAll('button')[1];
    expect(quarantineBtn).toBeDefined();
    if (quarantineBtn) {
      await user.click(quarantineBtn);
    }

    // CTA dynamically updates to 2 temporary quarantines.
    const submitBtn = screen.getByRole('button', {
      name: '安全升级（协同更新 1 个、临时隔离 2 个）',
    });

    // Uncheck automatic snapshot shows warning; re-check before submitting.
    const snapCheckbox = screen.getByRole('checkbox', {
      name: /升级前自动创建回滚快照/,
    });
    await user.click(snapCheckbox);
    expect(screen.getByText('未创建快照将无法一键回滚')).toBeTruthy();
    await user.click(snapCheckbox);
    expect(screen.queryByText('未创建快照将无法一键回滚')).toBeNull();

    await user.click(submitBtn);

    expect(onSubmitUpgrade).toHaveBeenCalledTimes(1);
    expect(onSubmitUpgrade).toHaveBeenCalledWith({
      reportId: 'rep-20261226-01',
      profile: 'web',
      targetDshVersion: '0.4.0',
      createSnapshot: true,
      autoRollback: true,
      hostBlockersAcknowledged: false,
      actions: [
        expect.objectContaining({
          packageName: 'dsh-legacy-theme-bridge',
          action: 'quarantine',
        }),
        expect.objectContaining({
          packageName: '@xxxyz/dsh-mcp-manager',
          action: 'co-upgrade',
          targetVersion: '3.2.0',
          source: 'npm',
        }),
        expect.objectContaining({
          packageName: '@deepseek-ai/dsh-notion',
          action: 'skip-pinned',
        }),
        expect.objectContaining({
          packageName: 'local-workflow-hooks',
          action: 'quarantine',
        }),
        expect.objectContaining({
          packageName: '@deepseek-ai/dsh-linear',
          action: 'keep',
        }),
      ],
    });
  });

  it('blocks one-click safe upgrade with red host gate banner when hasHardHostBlocker is true', () => {
    const blockedReport = createMockReport({
      hasHardHostBlocker: true,
      hostGates: [
        {
          code: 'WINDOWS_WORKSPACE_IN_INSTALL_DIR',
          severity: 'blocker',
          title: '检测到工作区位于 Windows 安装目录内（#16390 高危）',
          detail: '升级安装器会清空安装目录，继续升级可能导致 2.33GB 用户工作区文件丢失。',
          remediation:
            '请先将工作区目录迁移至独立数据盘（例如 D:\\Workspaces），然后重新运行体检。',
          evidencePaths: ['C:\\Users\\demo\\AppData\\Local\\Programs\\DeepSeek Harness\\workspace'],
        },
        {
          code: 'NODE_VERSION_TOO_LOW',
          severity: 'blocker',
          title: 'Node.js 版本不满足目标版本要求',
          detail: '当前 Node v18.19.0 低于目标要求 >=20.11.0。',
          remediation: '请升级系统 Node.js 至 v20.11.0 或更高版本。',
        },
      ],
    });

    render(
      <div className="du-root">
        <PreflightView report={blockedReport} onBack={vi.fn()} onSubmitUpgrade={vi.fn()} />
      </div>,
    );

    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(screen.getByText(/检测到工作区位于 Windows 安装目录内/)).toBeTruthy();
    expect(screen.getByText(/请先将工作区目录迁移至独立数据盘/)).toBeTruthy();
    expect(screen.getByText('已拦截一键升级：请先修复主机阻塞项')).toBeTruthy();

    const submitBtn = screen.getByRole('button', {
      name: '安全升级（协同更新 1 个、临时隔离 1 个）',
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
  });
});
