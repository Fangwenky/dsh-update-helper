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

    const pinnedCheckbox = screen.getByRole('checkbox', {
      name: '同步升级 @deepseek-ai/dsh-notion',
    }) as HTMLInputElement;
    expect(pinnedCheckbox.checked).toBe(false);
    expect(screen.getByText('已锁定（Pin）· 默认跳过')).toBeTruthy();

    const mcpCheckbox = screen.getByRole('checkbox', {
      name: '同步升级 @xxxyz/dsh-mcp-manager',
    }) as HTMLInputElement;
    expect(mcpCheckbox.checked).toBe(true);

    expect(screen.queryByText('声明支持 dsh >=0.3.0 <0.5.0')).toBeNull();
    await user.click(screen.getByRole('button', { name: '展开' }));
    expect(screen.getByText('声明支持 dsh >=0.3.0 <0.5.0')).toBeTruthy();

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

  it('assembles exact CreatePlanRequestDto payload when toggling unknown risk segmented control and snapshot option', async () => {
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

    expect(
      screen.getByRole('button', { name: '安全升级（协同更新 1 个、临时隔离 1 个）' }),
    ).toBeTruthy();

    const unknownGroup = screen.getByRole('group', {
      name: 'local-workflow-hooks 处理方式',
    });
    const quarantineBtn = unknownGroup.querySelectorAll('button')[1];
    expect(quarantineBtn).toBeDefined();
    if (quarantineBtn) {
      await user.click(quarantineBtn);
    }

    const submitBtn = screen.getByRole('button', {
      name: '安全升级（协同更新 1 个、临时隔离 2 个）',
    });

    const snapCheckbox = screen.getByRole('checkbox', {
      name: /升级前自动创建回滚快照/,
    });
    await user.click(snapCheckbox);
    expect(screen.getByText('未创建快照将无法一键回滚')).toBeTruthy();
    await user.click(snapCheckbox);
    expect(screen.queryByText('未创建快照将无法一键回滚')).toBeNull();

    await user.click(submitBtn);

    expect(onSubmitUpgrade).toHaveBeenCalledTimes(1);
    const submittedPayload = onSubmitUpgrade.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(submittedPayload).not.toHaveProperty('hostBlockersAcknowledged');
    expect(onSubmitUpgrade).toHaveBeenCalledWith({
      reportId: 'rep-20261226-01',
      profile: 'web',
      targetDshVersion: '0.4.0',
      createSnapshot: true,
      autoRollback: true,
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

  it('guards home-readonly plugins as fixed keep, disallows co-upgrade without candidate, and shows quarantined summary when 0 compatible', async () => {
    const user = userEvent.setup();
    const onSubmitUpgrade = vi.fn();

    const edgeReport = createMockReport({
      plugins: [
        {
          id: 'readonly-blocking',
          packageName: 'dsh-home-readonly-legacy',
          displayName: 'Home Readonly Legacy',
          source: 'home-readonly',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'blocking',
          reasons: ['位于全局只读层'],
          evidenceBadges: [],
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
            dshPluginAppUrl: 'https://dshplugin.app/plugins/dsh-home-readonly-legacy',
          },
          recommendedAction: 'quarantine',
        },
        {
          id: 'missing-candidate',
          packageName: 'dsh-missing-candidate',
          displayName: 'Missing Candidate',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'co-upgrade-available',
          reasons: ['元数据缺少候选版本'],
          evidenceBadges: [],
          declaredDshRange: '<0.4.0',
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
          id: 'already-quarantined',
          packageName: 'dsh-prev-quarantined',
          displayName: 'Prev Quarantined',
          source: 'github',
          currentVersion: '0.5.0',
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
      counts: {
        total: 3,
        blocking: 1,
        coUpgradeAvailable: 1,
        unknown: 0,
        compatible: 0,
        quarantined: 1,
      },
    });

    render(
      <div className="du-root">
        <PreflightView report={edgeReport} onBack={vi.fn()} onSubmitUpgrade={onSubmitUpgrade} />
      </div>,
    );

    // Home-readonly checkbox is disabled and unchecked.
    const readonlyCheckbox = screen.getByRole('checkbox', {
      name: '临时隔离 dsh-home-readonly-legacy',
    }) as HTMLInputElement;
    expect(readonlyCheckbox.disabled).toBe(true);
    expect(readonlyCheckbox.checked).toBe(false);

    // Blocking plugin with 0 staticHits still exposes its sanitized community link.
    expect(screen.getByRole('link', { name: '在插件目录查看详情 ↗' }).getAttribute('href')).toBe(
      'https://dshplugin.app/plugins/dsh-home-readonly-legacy',
    );

    // Missing coUpgradeCandidate checkbox is disabled and cannot produce a co-upgrade action.
    const missingCandidateCheckbox = screen.getByRole('checkbox', {
      name: '同步升级 dsh-missing-candidate',
    }) as HTMLInputElement;
    expect(missingCandidateCheckbox.disabled).toBe(true);
    expect(missingCandidateCheckbox.checked).toBe(false);

    // Quarantined plugin count is still surfaced even when compatible count is 0.
    expect(screen.getByText(/另有 1 个已隔离插件在本次升级中保持原态/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '一键安全升级至 v0.4.0' }));
    expect(onSubmitUpgrade).toHaveBeenCalledWith(
      expect.objectContaining({
        actions: [
          expect.objectContaining({ packageName: 'dsh-home-readonly-legacy', action: 'keep' }),
          expect.objectContaining({ packageName: 'dsh-missing-candidate', action: 'keep' }),
        ],
      }),
    );
  });

  it('blocks one-click safe upgrade via defense-in-depth host gate blocker and disables back nav while submitting', () => {
    const blockedReport = createMockReport({
      // Even if flag is false, severity='blocker' in hostGates must still block.
      hasHardHostBlocker: false,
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
        <PreflightView
          report={blockedReport}
          isSubmitting={true}
          onBack={vi.fn()}
          onSubmitUpgrade={vi.fn()}
        />
      </div>,
    );

    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(screen.getByText(/检测到工作区位于 Windows 安装目录内/)).toBeTruthy();
    expect(screen.getByText(/请先将工作区目录迁移至独立数据盘/)).toBeTruthy();
    expect(screen.getByText('已拦截一键升级：请先修复主机阻塞项')).toBeTruthy();

    const backBtn = screen.getByRole('button', { name: '‹ DSH 更新助手' }) as HTMLButtonElement;
    expect(backBtn.disabled).toBe(true);

    const submitBtn = screen.getByRole('button', {
      name: '正在生成并执行安全升级…',
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
  });

  it('excludes already-quarantined blocking plugins from top summary badge, header chip, group header, and rendered cards', () => {
    const baseReport = createMockReport();
    const activeBlocking = baseReport.plugins[0];
    if (!activeBlocking) {
      throw new Error('Expected active blocking fixture');
    }

    const reportWithQuarantined = createMockReport({
      plugins: [
        activeBlocking,
        {
          ...activeBlocking,
          id: 'historical-quarantined',
          packageName: 'dsh-historical-quarantined',
          displayName: 'Historical Quarantined',
          enabled: false,
          quarantined: true,
          fiberState: 'disabled',
          risk: 'blocking',
        },
      ],
      // Even if a caller passes stale counts including the quarantined plugin, UI stays 1:1 with active groups.
      counts: {
        total: 2,
        blocking: 2,
        coUpgradeAvailable: 0,
        unknown: 0,
        compatible: 0,
        quarantined: 1,
      },
    });

    render(
      <div className="du-root">
        <PreflightView report={reportWithQuarantined} onBack={vi.fn()} onSubmitUpgrade={vi.fn()} />
      </div>,
    );

    // Header chip and top summary stat tile both show 1 (never 2).
    expect(screen.getByText('含 1 项不兼容插件')).toBeTruthy();
    const statStrip = screen.getByRole('region', { name: '风险分级统计' });
    const statValues = Array.from(statStrip.querySelectorAll('.du-stat-value')).map(
      (node) => node.textContent,
    );
    expect(statValues).toEqual(['1', '0', '0', '0']);

    // Group header and rendered cards show exactly 1 active blocking plugin and exclude the quarantined one.
    const blockingGroup = screen.getByRole('region', { name: '明确不兼容插件' });
    expect(blockingGroup.textContent).toContain('明确不兼容（1）');
    expect(blockingGroup.querySelectorAll('article')).toHaveLength(1);
    expect(blockingGroup.textContent).toContain('dsh-legacy-theme-bridge');
    expect(blockingGroup.textContent).not.toContain('dsh-historical-quarantined');
  });

  it('scrolls top error banner into view and renders compact inline error inside sticky footer when errorMessage is set', () => {
    const scrollIntoViewMock = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    try {
      const { rerender } = render(
        <div className="du-root">
          <PreflightView
            report={createMockReport()}
            errorMessage={null}
            onBack={vi.fn()}
            onSubmitUpgrade={vi.fn()}
          />
        </div>,
      );

      expect(screen.queryByRole('alert')).toBeNull();
      expect(document.querySelector('[data-du-sticky-error="true"]')).toBeNull();
      expect(scrollIntoViewMock).not.toHaveBeenCalled();

      rerender(
        <div className="du-root">
          <PreflightView
            report={createMockReport()}
            errorMessage="启动安全升级失败：检测到计划动作异常"
            onBack={vi.fn()}
            onSubmitUpgrade={vi.fn()}
          />
        </div>,
      );

      const topAlert = screen.getByRole('alert');
      expect(topAlert.textContent).toContain('启动安全升级失败：检测到计划动作异常');
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
      expect(scrollIntoViewMock).toHaveBeenCalledWith({
        behavior: 'smooth',
        block: 'nearest',
      });

      const stickyErr = document.querySelector('[data-du-sticky-error="true"]');
      expect(stickyErr).not.toBeNull();
      expect(stickyErr?.textContent).toContain('启动安全升级失败：检测到计划动作异常');
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('truncates action reasons longer than 500 characters and forwards githubSpec for GitHub co-upgrade candidates', async () => {
    const user = userEvent.setup();
    const onSubmitUpgrade = vi.fn();
    const longReason = `原因说明：${'A'.repeat(620)}`;
    const report = createMockReport({
      plugins: [
        {
          id: '@anionex/dsh-vision-toolkit',
          packageName: '@anionex/dsh-vision-toolkit',
          displayName: 'Vision Toolkit',
          source: 'github',
          currentVersion: '0.1.50',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'co-upgrade-available',
          reasons: [longReason],
          evidenceBadges: ['契约: engines.dsh'],
          declaredDshRange: '^0.3.0',
          coUpgradeCandidate: {
            version: '0.1.56',
            source: 'github',
            githubRef: 'v0.1.56',
            githubSpec: 'github:Anionex/dsh-vision-toolkit#v0.1.56',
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
      ],
    });

    render(
      <div className="du-root">
        <PreflightView report={report} onBack={vi.fn()} onSubmitUpgrade={onSubmitUpgrade} />
      </div>,
    );

    await user.click(screen.getByRole('button', { name: '安全升级（协同更新 1 个）' }));
    expect(onSubmitUpgrade).toHaveBeenCalledTimes(1);
    const payload = onSubmitUpgrade.mock.calls[0]?.[0] as {
      actions: Array<{ targetVersion?: string; source?: string; reason?: string }>;
    };
    expect(payload.actions[0]?.source).toBe('github');
    expect(payload.actions[0]?.targetVersion).toBe('github:Anionex/dsh-vision-toolkit#v0.1.56');
    expect(payload.actions[0]?.reason?.length).toBeLessThanOrEqual(500);
  });

  it('[v0.2.5] localizes English host gates / breaking rules and disables submit when currentVersion === targetDshVersion', () => {
    const sameVersionReport = createMockReport({
      env: {
        ...createMockReport().env,
        dshVersion: '0.4.0',
      },
      targetDshVersion: '0.4.0',
      breakingChangesSummary: [
        'Cordis v4 ctx.on() boolean 3rd arg removed (cordis-ctx-on-boolean-third-arg)',
      ],
      hostGates: [
        {
          code: 'ACTIVE_LONG_CONNECTIONS',
          severity: 'warning',
          title: 'Active long-lived sessions detected',
          detail: 'Close active terminal sessions before upgrading.',
          remediation: 'Stop running sessions first.',
          evidencePaths: ['/tmp/sessions'],
        },
      ],
    });

    render(
      <div className="du-root">
        <PreflightView report={sameVersionReport} onBack={vi.fn()} onSubmitUpgrade={vi.fn()} />
      </div>,
    );

    // [P1-1]: English host gate & breaking change summary are rendered in Chinese
    expect(screen.queryByText('Active long-lived sessions detected')).toBeNull();
    expect(screen.getAllByText(/长连接|活跃会话/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/ctx\.on/).length).toBeGreaterThanOrEqual(1);

    // [P1-2]: Same-version guard disables bottom primary CTA
    const sameVerBtn = screen.getByRole('button', {
      name: '当前已是目标版本，无需升级',
    }) as HTMLButtonElement;
    expect(sameVerBtn.disabled).toBe(true);
  });
});
