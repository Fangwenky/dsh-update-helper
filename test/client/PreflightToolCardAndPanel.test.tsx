import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StatusResponseDto } from '../../src/core/contracts.js';
import type { PreflightReport, UpgradeExecutionState, UpgradePlan } from '../../src/core/types.js';
import type { UpdateHelperApiClient } from '../../src/client/api.js';
import {
  clearPendingNavigationIntent,
  consumePendingNavigationIntent,
  dispatchOpenPreflightView,
} from '../../src/client/api.js';
import { PreflightToolCard } from '../../src/client/components/PreflightToolCard.js';
import { SettingsPanel } from '../../src/client/SettingsPanel.js';
import { DU_STYLES, DU_STYLE_ATTRIBUTE } from '../../src/client/styles.js';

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

function createLaneCCompactPayload() {
  return {
    reportId: 'rep-lane-c-01',
    generatedAt: '2026-12-26T05:00:00.000Z',
    durationMs: 650,
    currentDshVersion: '0.3.2',
    targetDshVersion: '0.4.0',
    distribution: 'electron-desktop' as const,
    profile: 'desktop',
    isDowngrade: false,
    catalogDegraded: false,
    hasHardHostBlocker: false,
    counts: {
      total: 4,
      blocking: 1,
      coUpgradeAvailable: 1,
      unknown: 1,
      compatible: 1,
      quarantined: 0,
    },
    hostGates: [],
    breakingChangesSummary: ['移除了 ctx.theme.injectStyle'],
    blockingPlugins: [
      {
        packageName: 'dsh-legacy-theme-bridge',
        displayName: 'Legacy Theme Bridge',
        currentVersion: '1.4.2',
        risk: 'blocking' as const,
        reasons: ['engines.dsh 声明 <0.4.0'],
        evidenceBadges: ['扫描: v0.4.0'],
        staticHitsCount: 2,
        recommendedAction: 'quarantine' as const,
      },
    ],
    coUpgradePlugins: [
      {
        packageName: '@xxxyz/dsh-mcp-manager',
        displayName: 'MCP Manager',
        currentVersion: '3.1.1',
        targetVersion: '3.2.0',
        source: 'npm' as const,
        pinned: false,
        recommendedAction: 'co-upgrade' as const,
      },
    ],
    unknownPlugins: [
      {
        packageName: 'local-workflow-hooks',
        displayName: 'Local Workflow Hooks',
        currentVersion: '0.2.0',
        reasons: ['未声明 engines.dsh 区间'],
        recommendedAction: 'keep' as const,
      },
    ],
    settingsAction: {
      sectionId: 'dsh-update-helper',
      view: 'preflight' as const,
      reportId: 'rep-lane-c-01',
    },
    nextStepHint: '请前往设置页核对隔离与协同更新清单后再确认升级。',
  };
}

describe('PreflightToolCard', () => {
  it('renders JSON-stringified full PreflightReport, strips unsafe URLs, and avoids duplicate event dispatch when onOpenPreflight is passed', async () => {
    const user = userEvent.setup();
    const report = createReport();
    const onOpenPreflight = vi.fn();

    render(<PreflightToolCard result={JSON.stringify(report)} onOpenPreflight={onOpenPreflight} />);

    expect(screen.getByText('安全更新体检摘要')).toBeTruthy();
    expect(screen.getByText('v0.3.2 → v0.4.0')).toBeTruthy();
    expect(screen.getByText('需处理 1 项不兼容')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '查看不兼容详情' }));
    expect(screen.getByText(/lib\/client\.js:42/)).toBeTruthy();

    const allLinks = screen.getAllByRole('link');
    expect(allLinks.length).toBeGreaterThanOrEqual(1);
    for (const link of allLinks) {
      const href = link.getAttribute('href') ?? '';
      expect(href.startsWith('https://')).toBe(true);
      expect(href).not.toContain('javascript:');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }

    await user.click(screen.getByRole('button', { name: '打开更新体检详情 ↗' }));
    expect(onOpenPreflight).toHaveBeenCalledWith(report, {
      focusIncompatible: false,
      targetDshVersion: '0.4.0',
      profile: 'web',
    });
    // Because onOpenPreflight was provided, dispatchOpenPreflightView must NOT have queued a duplicate intent.
    expect(consumePendingNavigationIntent()).toBeNull();
  });

  it('renders real Lane C compact PreflightToolCardPayload and navigates with target/profile hints instead of a half-synthesized report', async () => {
    const user = userEvent.setup();
    const compactPayload = createLaneCCompactPayload();

    render(<PreflightToolCard result={compactPayload} />);

    expect(screen.getByText('安全更新体检摘要')).toBeTruthy();
    expect(screen.getByText('v0.3.2 → v0.4.0')).toBeTruthy();
    expect(screen.getByText('desktop')).toBeTruthy();
    expect(screen.getByText(/命中 2 处静态风险/)).toBeTruthy();
    expect(screen.getByText(/@xxxyz\/dsh-mcp-manager \(→ v3\.2\.0\)/)).toBeTruthy();
    expect(screen.getByText(/local-workflow-hooks/)).toBeTruthy();
    expect(screen.getByText(compactPayload.nextStepHint)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '查看不兼容详情' }));
    expect(screen.getByText(/共命中 2 处静态扫描风险/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '打开更新体检详情 ↗' }));
    const intent = consumePendingNavigationIntent();
    expect(intent).toEqual({
      view: 'preflight',
      focusIncompatible: false,
      targetDshVersion: '0.4.0',
      profile: 'desktop',
    });
    expect(intent?.report).toBeUndefined();
  });

  it('renders loading, degraded { degraded, code, message }, and Error fallback states safely', () => {
    const { rerender } = render(<PreflightToolCard status="running" />);
    expect(screen.getByText('正在运行安全体检')).toBeTruthy();

    rerender(
      <PreflightToolCard
        result={{
          degraded: true,
          code: 'SERVICE_UNAVAILABLE',
          message: 'PreflightService is not available; running in read-only degraded mode.',
        }}
      />,
    );
    expect(screen.getByText('安全更新体检暂未返回结构化结果')).toBeTruthy();
    expect(
      screen.getByText('PreflightService is not available; running in read-only degraded mode.'),
    ).toBeTruthy();

    rerender(<PreflightToolCard result="not-json" error={new Error('底层体检进程超时')} />);
    expect(screen.getByText('底层体检进程超时')).toBeTruthy();
  });
});

describe('SettingsPanel lifecycle, zero-loop guard, and end-to-end flow', () => {
  function createPanelFixtures() {
    const report = createReport();
    const execState: UpgradeExecutionState = {
      executionId: 'exec-e2e-1',
      planId: 'plan-e2e-1',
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
      executionState: execState,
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

    return { report, statusDto, plan, execState };
  }

  it('calls getStatus exactly once on mount even when executionState is present (no infinite refetch loop)', async () => {
    const { report, statusDto, plan, execState } = createPanelFixtures();

    const mockApi: UpdateHelperApiClient = {
      getStatus: vi.fn().mockResolvedValue(statusDto),
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn().mockResolvedValue({ packageName: 'demo', enabled: false }),
      setPluginPinned: vi.fn().mockResolvedValue({ packageName: 'demo', pinned: true }),
      updatePlugins: vi.fn().mockResolvedValue({
        success: true,
        profile: 'web',
        snapshotId: 'snap-auto-1',
        updated: [],
        skipped: [],
        failed: [],
        rolledBack: false,
        restartRecommended: false,
      }),
      restoreQuarantined: vi.fn().mockResolvedValue({ restored: [], failed: [] }),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn().mockResolvedValue(execState),
      getExecutionState: vi.fn().mockResolvedValue(execState),
    };

    render(<SettingsPanel api={mockApi} />);

    await waitFor(() => {
      expect(screen.getByText('v0.3.2 → v0.4.0')).toBeTruthy();
    });

    // Wait a few ticks to guarantee no second mount-loop getStatus fires.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockApi.getStatus).toHaveBeenCalledTimes(1);

    // Live DU_NAVIGATE_EVENT clears pending intent so a future mount will NOT replay it.
    dispatchOpenPreflightView(undefined, { targetDshVersion: '0.4.0', profile: 'desktop' });
    await waitFor(() => {
      expect(mockApi.runPreflight).toHaveBeenCalledWith(
        { profile: 'desktop', targetDshVersion: '0.4.0', forceRefresh: false },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(consumePendingNavigationIntent()).toBeNull();
  });

  it('fetches full PreflightReport from compact chat card handoff and executes createPlan -> applyPlan -> UpgradeProgressView', async () => {
    const user = userEvent.setup();
    const { report, statusDto, plan, execState } = createPanelFixtures();
    const compactPayload = createLaneCCompactPayload();

    const mockApi: UpdateHelperApiClient = {
      getStatus: vi.fn().mockResolvedValue({ ...statusDto, executionState: null }),
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn().mockResolvedValue({ packageName: 'demo', enabled: false }),
      setPluginPinned: vi.fn().mockResolvedValue({ packageName: 'demo', pinned: true }),
      updatePlugins: vi.fn().mockResolvedValue({
        success: true,
        profile: 'web',
        snapshotId: 'snap-auto-1',
        updated: [],
        skipped: [],
        failed: [],
        rolledBack: false,
        restartRecommended: false,
      }),
      restoreQuarantined: vi.fn().mockResolvedValue({ restored: [], failed: [] }),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn().mockResolvedValue(execState),
      getExecutionState: vi.fn().mockResolvedValue(execState),
    };

    // Click compact Lane C chat card before SettingsPanel mounts.
    const { unmount } = render(<PreflightToolCard result={compactPayload} />);
    await user.click(screen.getByRole('button', { name: '打开更新体检详情 ↗' }));
    unmount();

    // Mounting SettingsPanel consumes intent, invokes runPreflight with hints, and renders full PreflightView.
    render(<SettingsPanel api={mockApi} />);

    await waitFor(() => {
      expect(screen.getByText('DeepSeek Harness v0.3.2 → v0.4.0 安全升级方案')).toBeTruthy();
    });
    expect(mockApi.runPreflight).toHaveBeenCalledWith(
      { profile: 'desktop', targetDshVersion: '0.4.0', forceRefresh: false },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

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

  it('wraps panel content in .du-panel-body while keeping SnapshotDrawer outside .du-panel-body for fixed-position safety', async () => {
    const user = userEvent.setup();
    const { report, statusDto, plan, execState } = createPanelFixtures();

    const mockApi: UpdateHelperApiClient = {
      getStatus: vi.fn().mockResolvedValue({ ...statusDto, executionState: null }),
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn().mockResolvedValue({ packageName: 'demo', enabled: false }),
      setPluginPinned: vi.fn().mockResolvedValue({ packageName: 'demo', pinned: true }),
      updatePlugins: vi.fn().mockResolvedValue({
        success: true,
        profile: 'web',
        snapshotId: 'snap-auto-1',
        updated: [],
        skipped: [],
        failed: [],
        rolledBack: false,
        restartRecommended: false,
      }),
      restoreQuarantined: vi.fn().mockResolvedValue({ restored: [], failed: [] }),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn().mockResolvedValue(execState),
      getExecutionState: vi.fn().mockResolvedValue(execState),
    };

    const { container } = render(<SettingsPanel api={mockApi} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'DSH 更新助手' })).toBeTruthy();
    });

    const panelBody = container.querySelector('.du-root.du-panel > .du-panel-body');
    expect(panelBody).toBeTruthy();
    expect(panelBody?.querySelector('.du-scroll')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /历史快照/ }));
    const drawerBackdrop = container.querySelector('.du-root.du-panel > .du-drawer-backdrop');
    expect(drawerBackdrop).toBeTruthy();
    expect(panelBody?.contains(drawerBackdrop)).toBe(false);
  });

  it('injects docked flat-bottom .du-sticky-foot and 26px opaque ::after skirt inside both @container and @media narrow blocks', async () => {
    const { report, statusDto, plan, execState } = createPanelFixtures();

    const mockApi: UpdateHelperApiClient = {
      getStatus: vi.fn().mockResolvedValue({ ...statusDto, executionState: null }),
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn().mockResolvedValue({ packageName: 'demo', enabled: false }),
      setPluginPinned: vi.fn().mockResolvedValue({ packageName: 'demo', pinned: true }),
      updatePlugins: vi.fn().mockResolvedValue({
        success: true,
        profile: 'web',
        snapshotId: 'snap-auto-1',
        updated: [],
        skipped: [],
        failed: [],
        rolledBack: false,
        restartRecommended: false,
      }),
      restoreQuarantined: vi.fn().mockResolvedValue({ restored: [], failed: [] }),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn().mockResolvedValue(execState),
      getExecutionState: vi.fn().mockResolvedValue(execState),
    };

    render(<SettingsPanel api={mockApi} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'DSH 更新助手' })).toBeTruthy();
    });

    const styleEl = document.head.querySelector<HTMLStyleElement>(`style[${DU_STYLE_ATTRIBUTE}]`);
    expect(styleEl).toBeTruthy();
    const css = styleEl?.textContent ?? '';

    // Base sticky-foot keeps sticky anchor positioning so ::after is anchored directly to it.
    expect(css).toMatch(
      /\.du-root\s+\.du-sticky-foot\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*0;[^}]*z-index:\s*10;/,
    );

    const extractAtRuleBlock = (source: string, header: string): string => {
      const startIdx = source.indexOf(header);
      expect(startIdx).toBeGreaterThanOrEqual(0);
      const openBraceIdx = source.indexOf('{', startIdx);
      expect(openBraceIdx).toBeGreaterThan(startIdx);
      let depth = 0;
      for (let i = openBraceIdx; i < source.length; i += 1) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') {
          depth -= 1;
          if (depth === 0) {
            return source.slice(openBraceIdx + 1, i);
          }
        }
      }
      throw new Error(`Unclosed CSS block for ${header}`);
    };

    for (const blockHeader of [
      '@container du-panel (max-width: 720px)',
      '@media (max-width: 900px)',
    ]) {
      const block = extractAtRuleBlock(css, blockHeader);

      expect(block).toMatch(
        /\.du-root\s+\.du-sticky-foot\s*\{[^}]*border:\s*1px solid var\(--dsw-alias-border-l2\);[^}]*border-bottom:\s*none;[^}]*border-radius:\s*var\(--dsw-radius-md,\s*12px\)\s+var\(--dsw-radius-md,\s*12px\)\s+0\s+0;/,
      );

      expect(block).toMatch(
        /\.du-root\s+\.du-sticky-foot::after\s*\{[^}]*content:\s*'';[^}]*position:\s*absolute;[^}]*left:\s*-1px;[^}]*right:\s*-1px;[^}]*top:\s*100%;[^}]*height:\s*26px;[^}]*background:\s*var\(--dsw-alias-bg-layer-1\);[^}]*border-left:\s*1px solid var\(--dsw-alias-border-l2\);[^}]*border-right:\s*1px solid var\(--dsw-alias-border-l2\);[^}]*pointer-events:\s*none;/,
      );
    }
  });

  it('executes single-plugin 安全更新 and batch 安全更新插件 directly via api.updatePlugins (never opening Preflight) and renders snapshot success banner', async () => {
    const user = userEvent.setup();
    const { report, statusDto, plan, execState } = createPanelFixtures();

    const upToDateStatus: StatusResponseDto = {
      ...statusDto,
      executionState: null,
      target: {
        ...statusDto.target,
        currentVersion: '0.3.2',
        targetVersion: '0.3.2',
        isUpToDate: true,
        breakingChangesCount: 0,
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
          reasons: ['已兼容 v0.3.2'],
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
          reasons: ['已兼容 v0.3.2'],
          evidenceBadges: ['契约: engines.dsh'],
          declaredDshRange: '>=0.3.0 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '2.2.0',
            latestVersion: '2.2.0',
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
      ],
    };

    const updatePluginsMock = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        profile: 'web',
        snapshotId: 'snap-single-1',
        updated: [
          {
            packageName: 'dsh-daily-ok',
            fromVersion: '1.0.0',
            toVersion: '1.2.0',
            source: 'npm',
          },
        ],
        skipped: [],
        failed: [],
        rolledBack: false,
        restartRecommended: true,
      })
      .mockResolvedValueOnce({
        success: true,
        profile: 'web',
        snapshotId: 'snap-batch-2',
        updated: [
          {
            packageName: 'dsh-daily-ok',
            fromVersion: '1.0.0',
            toVersion: '1.2.0',
            source: 'npm',
          },
        ],
        skipped: [{ packageName: 'dsh-daily-pinned', reason: '已锁定版本（Pin）' }],
        failed: [],
        rolledBack: false,
        restartRecommended: true,
      });

    const mockApi: UpdateHelperApiClient = {
      getStatus: vi.fn().mockResolvedValue(upToDateStatus),
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn().mockResolvedValue({ packageName: 'demo', enabled: false }),
      setPluginPinned: vi.fn().mockResolvedValue({ packageName: 'demo', pinned: true }),
      updatePlugins: updatePluginsMock,
      restoreQuarantined: vi.fn().mockResolvedValue({ restored: [], failed: [] }),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn().mockResolvedValue(execState),
      getExecutionState: vi.fn().mockResolvedValue(null),
    };

    render(<SettingsPanel api={mockApi} />);

    await waitFor(() => {
      expect(screen.getByText('dsh-daily-ok')).toBeTruthy();
    });

    // 1. Single-plugin 安全更新 calls api.updatePlugins directly (never runPreflight)
    const singleBtns = screen.getAllByRole('button', { name: '安全更新' });
    expect(singleBtns.length).toBeGreaterThanOrEqual(1);
    await user.click(singleBtns[0] as HTMLElement);

    await waitFor(() => {
      expect(screen.getByText(/snap-single-1/)).toBeTruthy();
    });
    expect(updatePluginsMock).toHaveBeenNthCalledWith(1, {
      profile: 'web',
      plugins: [{ packageName: 'dsh-daily-ok', targetVersion: '1.2.0', source: 'npm' }],
      createSnapshot: true,
      autoRollback: true,
      respectPinned: false,
    });
    expect(mockApi.runPreflight).not.toHaveBeenCalled();

    // 2. Batch 安全更新插件 (1) calls api.updatePlugins with respectPinned: true & shows detailed banner
    await user.click(screen.getByRole('button', { name: '安全更新插件 (1)' }));
    await waitFor(() => {
      expect(screen.getByText(/snap-batch-2/)).toBeTruthy();
    });
    expect(updatePluginsMock).toHaveBeenNthCalledWith(2, {
      profile: 'web',
      plugins: [{ packageName: 'dsh-daily-ok', targetVersion: '1.2.0', source: 'npm' }],
      createSnapshot: true,
      autoRollback: true,
      respectPinned: true,
    });
    expect(screen.getByText(/snap-batch-2/).textContent).toContain('dsh-daily-pinned');
    expect(mockApi.getStatus).toHaveBeenCalledTimes(3);
  });

  it('[P1-2] enforces unified write-operation mutex across DashboardView and SnapshotDrawer while a plugin update is in flight', async () => {
    const user = userEvent.setup();
    const { report, statusDto, plan, execState } = createPanelFixtures();

    let resolveUpdate!: (value: {
      success: boolean;
      profile: string;
      snapshotId: string;
      updated: Array<{
        packageName: string;
        fromVersion: string;
        toVersion: string;
        source: 'npm';
      }>;
      skipped: [];
      failed: [];
      rolledBack: boolean;
      restartRecommended: boolean;
    }) => void;
    const pendingUpdatePromise = new Promise<{
      success: boolean;
      profile: string;
      snapshotId: string;
      updated: Array<{
        packageName: string;
        fromVersion: string;
        toVersion: string;
        source: 'npm';
      }>;
      skipped: [];
      failed: [];
      rolledBack: boolean;
      restartRecommended: boolean;
    }>((resolve) => {
      resolveUpdate = resolve;
    });

    const mutexStatus: StatusResponseDto = {
      ...statusDto,
      executionState: null,
      target: {
        ...statusDto.target,
        currentVersion: '0.3.2',
        targetVersion: '0.3.2',
        isUpToDate: true,
        breakingChangesCount: 0,
      },
      snapshots: [
        {
          snapshotId: 'snap-existing-1',
          createdAt: '2026-12-27T04:00:00.000Z',
          trigger: 'manual',
          profile: 'web',
          dshVersion: '0.3.2',
          distribution: 'npm-global',
          nodeVersion: '22.15.0',
          pluginCount: 2,
          enabledPlugins: ['dsh-daily-ok'],
          files: [],
          totalSizeBytes: 1024,
        },
      ],
      quarantined: [
        {
          id: 'quar-1',
          packageName: 'dsh-quar-1',
          displayName: 'Quarantined One',
          previousVersion: '1.0.0',
          previousEnabled: true,
          quarantinedAt: '2026-12-27T03:00:00.000Z',
          reason: 'incompatible',
          targetDshVersion: '0.4.0',
        },
      ],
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
          reasons: ['已兼容 v0.3.2'],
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
      ],
    };

    const mockApi: UpdateHelperApiClient = {
      getStatus: vi.fn().mockResolvedValue(mutexStatus),
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn().mockResolvedValue({ packageName: 'dsh-daily-ok', enabled: false }),
      setPluginPinned: vi.fn().mockResolvedValue({ packageName: 'dsh-daily-ok', pinned: true }),
      updatePlugins: vi.fn().mockReturnValue(pendingUpdatePromise),
      restoreQuarantined: vi.fn().mockResolvedValue({ restored: ['dsh-quar-1'], failed: [] }),
      listSnapshots: vi.fn().mockResolvedValue(mutexStatus.snapshots),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn().mockResolvedValue(execState),
      getExecutionState: vi.fn().mockResolvedValue(null),
    };

    render(<SettingsPanel api={mockApi} />);

    await waitFor(() => {
      expect(screen.getByText('dsh-daily-ok')).toBeTruthy();
    });

    // Kick off plugin update (remains pending)
    await user.click(screen.getByRole('button', { name: '安全更新' }));

    await waitFor(() => {
      expect(mockApi.updatePlugins).toHaveBeenCalledTimes(1);
    });

    // All conflicting DashboardView write controls must be disabled while update is in flight
    const pinBtn = screen.getByRole('button', {
      name: '锁定 dsh-daily-ok 版本',
    }) as HTMLButtonElement;
    const toggleSwitch = screen.getByRole('switch', {
      name: '切换 dsh-daily-ok 启用状态',
    }) as HTMLButtonElement;
    const batchBtn = screen.getByRole('button', { name: '安全更新插件 (1)' }) as HTMLButtonElement;
    expect(pinBtn.disabled).toBe(true);
    expect(toggleSwitch.disabled).toBe(true);
    expect(batchBtn.disabled).toBe(true);

    // Open SnapshotDrawer while update is in flight: create snapshot, rollback & restore must ALL be disabled
    await user.click(screen.getByRole('button', { name: /历史快照/ }));
    expect((screen.getByRole('button', { name: '+ 手动快照' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole('button', { name: '回滚到此快照' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByRole('button', { name: '恢复启用' }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // Zero conflicting write API calls happened
    expect(mockApi.setPluginPinned).not.toHaveBeenCalled();
    expect(mockApi.togglePlugin).not.toHaveBeenCalled();
    expect(mockApi.createSnapshot).not.toHaveBeenCalled();
    expect(mockApi.rollback).not.toHaveBeenCalled();
    expect(mockApi.restoreQuarantined).not.toHaveBeenCalled();

    // Settle the in-flight plugin update and verify controls re-enable cleanly
    resolveUpdate({
      success: true,
      profile: 'web',
      snapshotId: 'snap-mutex-done',
      updated: [
        {
          packageName: 'dsh-daily-ok',
          fromVersion: '1.0.0',
          toVersion: '1.2.0',
          source: 'npm',
        },
      ],
      skipped: [],
      failed: [],
      rolledBack: false,
      restartRecommended: true,
    });

    await waitFor(() => {
      expect(screen.getByText(/snap-mutex-done/)).toBeTruthy();
    });
    expect((screen.getByRole('button', { name: '+ 手动快照' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(pinBtn.disabled).toBe(false);
    expect(toggleSwitch.disabled).toBe(false);
  });

  it('[v0.2.2] displays BOTH green success banner and isolated failure alert on partial batch update, refreshes plugin versions, and clears stale error on Retry', async () => {
    const user = userEvent.setup();
    const { report, statusDto, plan, execState } = createPanelFixtures();

    const makePlugin = (
      packageName: string,
      currentVersion: string,
      latestCompatibleVersion?: string,
    ): StatusResponseDto['plugins'][number] => ({
      id: packageName,
      packageName,
      displayName: packageName,
      source: 'npm',
      currentVersion,
      enabled: true,
      pinned: false,
      quarantined: false,
      fiberState: 'active',
      risk: 'compatible',
      reasons: ['已兼容 v0.3.2'],
      evidenceBadges: [],
      declaredDshRange: '>=0.3.0 <0.5.0',
      ...(latestCompatibleVersion
        ? {
            availableUpdate: {
              latestCompatibleVersion,
              latestVersion: latestCompatibleVersion,
              source: 'npm',
              compatibleWithCurrentDsh: true,
            },
          }
        : {}),
      staticHits: [],
      warnings: {
        hasNativeAddon: false,
        hasDoubleMount: false,
        shadowsCorePackages: [],
        overridesPresetOrProjection: false,
      },
      recommendedAction: 'keep',
    });

    const initialStatus: StatusResponseDto = {
      ...statusDto,
      executionState: null,
      target: {
        ...statusDto.target,
        currentVersion: '0.3.2',
        targetVersion: '0.3.2',
        isUpToDate: true,
        breakingChangesCount: 0,
      },
      plugins: [
        makePlugin('dsh-plugin-ok', '1.0.0', '1.2.0'),
        makePlugin('dshmarket', '1.89.1', '1.89.3'),
      ],
    };

    const refreshedAfterPartialStatus: StatusResponseDto = {
      ...initialStatus,
      plugins: [makePlugin('dsh-plugin-ok', '1.2.0'), makePlugin('dshmarket', '1.89.1', '1.89.3')],
    };

    const getStatusMock = vi
      .fn()
      .mockResolvedValueOnce(initialStatus)
      .mockResolvedValueOnce(refreshedAfterPartialStatus)
      .mockResolvedValueOnce(refreshedAfterPartialStatus);

    const updatePluginsMock = vi.fn().mockResolvedValueOnce({
      success: true,
      profile: 'web',
      snapshotId: 'snap-partial-ui-1',
      updated: [
        {
          packageName: 'dsh-plugin-ok',
          fromVersion: '1.0.0',
          toVersion: '1.2.0',
          source: 'npm',
        },
      ],
      skipped: [],
      failed: [
        {
          packageName: 'dshmarket',
          error: 'ERR_PNPM_FETCH_404',
        },
      ],
      rolledBack: false,
      restartRecommended: true,
      error: 'dshmarket: ERR_PNPM_FETCH_404',
    });

    const mockApi: UpdateHelperApiClient = {
      getStatus: getStatusMock,
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn().mockResolvedValue({ packageName: 'demo', enabled: false }),
      setPluginPinned: vi.fn().mockResolvedValue({ packageName: 'demo', pinned: true }),
      updatePlugins: updatePluginsMock,
      restoreQuarantined: vi.fn().mockResolvedValue({ restored: [], failed: [] }),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn().mockResolvedValue(execState),
      getExecutionState: vi.fn().mockResolvedValue(null),
    };

    render(<SettingsPanel api={mockApi} />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '安全更新插件 (2)' })).toBeTruthy();
    });

    await user.click(screen.getByRole('button', { name: '安全更新插件 (2)' }));

    // Wait for BOTH success notice banner AND isolated failure alert banner to remain visible after status refresh
    await waitFor(() => {
      expect(screen.getByText(/snap-partial-ui-1/)).toBeTruthy();
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(screen.getByRole('button', { name: '安全更新插件 (1)' })).toBeTruthy();
    });

    const noticeText = screen.getByText(/snap-partial-ui-1/).textContent ?? '';
    expect(noticeText).toContain('已安全更新 1 个插件');
    expect(noticeText).toContain('dsh-plugin-ok (v1.0.0 → v1.2.0)');
    expect(noticeText).toContain('建议重载或重启 DSH');

    const alertText = screen.getByRole('alert').textContent ?? '';
    expect(alertText).toContain('以下 1 个插件更新失败（不影响其余插件）');
    expect(alertText).toContain('dshmarket: ERR_PNPM_FETCH_404');

    // Status refreshed: dsh-plugin-ok is now v1.2.0 (no longer updatable), while dshmarket remains retryable
    expect(getStatusMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText('v1.2.0')).toBeTruthy();

    // [v0.2.5 P1-12]: Action error banner offers "重试失败插件 (1)" and "关闭" (not generic status-refresh "重试")
    const alertBanner = screen.getByRole('alert');
    expect(within(alertBanner).getByRole('button', { name: '重试失败插件 (1)' })).toBeTruthy();
    await user.click(within(alertBanner).getByRole('button', { name: '关闭' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  it('[v0.2.3] preserves narrow-width banner and plugin-card flex rules and keeps direct banner buttons unstretched', async () => {
    // Zero hardcoded colors in DU_STYLES
    expect(DU_STYLES).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(DU_STYLES).not.toMatch(/\b(?:rgba?|hsla?)\s*\(/i);

    // Plugin card body & actions wrap cleanly before squeezing text in narrow panes
    expect(DU_STYLES).toMatch(
      /\.du-root\s+\.du-pbody\s*\{[^}]*flex:\s*1 1 200px;[^}]*min-width:\s*0;/,
    );
    expect(DU_STYLES).toMatch(/\.du-root\s+\.du-pacts\s*\{[^}]*flex-wrap:\s*wrap;/);

    // Banner base + narrow container query rules
    expect(DU_STYLES).toMatch(/\.du-root\s+\.du-banner\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(DU_STYLES).toMatch(/\.du-root\s+\.du-banner-body\s*\{[^}]*flex:\s*1 1 240px;/);
    const container720 = DU_STYLES.slice(
      DU_STYLES.indexOf('@container du-panel (max-width: 720px)'),
      DU_STYLES.indexOf('@container du-panel (max-width: 640px)'),
    );
    expect(container720).toMatch(
      /\.du-root\s+\.du-banner\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;/,
    );
    expect(container720).toMatch(
      /\.du-root\s+\.du-banner\s*>\s*\.du-btn\s*\{[^}]*align-self:\s*flex-start;/,
    );

    // Error fallback banner renders direct child .du-btn ("重试") matching `.du-banner > .du-btn`
    const { report, plan, execState } = createPanelFixtures();
    const mockApi: UpdateHelperApiClient = {
      getStatus: vi.fn().mockRejectedValueOnce(new Error('host offline')),
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn(),
      setPluginPinned: vi.fn(),
      updatePlugins: vi.fn(),
      restoreQuarantined: vi.fn(),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn().mockResolvedValue(execState),
      getExecutionState: vi.fn().mockResolvedValue(null),
    };

    render(<SettingsPanel api={mockApi} />);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy();
    });

    const alertBanner = screen.getByRole('alert');
    expect(alertBanner.classList.contains('du-banner')).toBe(true);
    expect(alertBanner.querySelector(':scope > .du-banner-body')).toBeTruthy();
    const retryBtn = alertBanner.querySelector(':scope > .du-btn');
    expect(retryBtn?.textContent).toBe('重试');
  });

  it('[v0.2.5] handles up-to-date 检查更新 without jumping into same-version Preflight and checks quarantined plugin updates online', async () => {
    const user = userEvent.setup();
    const { report, statusDto, plan } = createPanelFixtures();

    const upToDateStatus: StatusResponseDto = {
      ...statusDto,
      executionState: null,
      target: {
        ...statusDto.target,
        currentVersion: '0.3.2',
        targetVersion: '0.3.2',
        isUpToDate: true,
        breakingChangesCount: 0,
      },
      plugins: [
        {
          id: 'q-check',
          packageName: 'dsh-q-check',
          displayName: 'Q Check',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: false,
          pinned: false,
          quarantined: true,
          fiberState: 'disabled',
          risk: 'blocking',
          reasons: ['已隔离'],
          evidenceBadges: [],
          declaredDshRange: '<0.3.2',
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
          id: 'q-check',
          packageName: 'dsh-q-check',
          displayName: 'Q Check',
          previousVersion: '1.0.0',
          previousEnabled: true,
          quarantinedAt: '2026-12-31T00:00:00.000Z',
          reason: 'incompatible',
          targetDshVersion: '0.3.2',
        },
      ],
    };

    const qPlugin = upToDateStatus.plugins[0];
    if (!qPlugin) {
      throw new Error('Expected fixture plugin');
    }
    const refreshedWithQuarantineUpdate: StatusResponseDto = {
      ...upToDateStatus,
      plugins: [
        {
          ...qPlugin,
          availableUpdate: {
            latestCompatibleVersion: '1.2.0',
            latestVersion: '1.2.0',
            source: 'npm',
            compatibleWithCurrentDsh: true,
          },
        },
      ],
    };

    const getStatusMock = vi
      .fn()
      .mockResolvedValueOnce(upToDateStatus)
      .mockResolvedValueOnce(upToDateStatus)
      .mockResolvedValueOnce(refreshedWithQuarantineUpdate);

    const runPreflightMock = vi.fn().mockResolvedValue(report);

    const mockApi: UpdateHelperApiClient = {
      getStatus: getStatusMock,
      runPreflight: runPreflightMock,
      togglePlugin: vi.fn(),
      setPluginPinned: vi.fn(),
      updatePlugins: vi.fn(),
      restoreQuarantined: vi.fn(),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn(),
      getExecutionState: vi.fn().mockResolvedValue(null),
    };

    render(<SettingsPanel api={mockApi} />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '检查更新' })).toBeTruthy();
    });

    // [P1-2]: Clicking "检查更新" when up-to-date refreshes status and stays on Dashboard with notice
    await user.click(screen.getByRole('button', { name: '检查更新' }));
    await waitFor(() => {
      expect(screen.getByText('当前已是最新版本（v0.3.2），无需升级。')).toBeTruthy();
    });
    expect(runPreflightMock).not.toHaveBeenCalled();

    // [P0-4]: Clicking "检查新版" on quarantined plugin refreshes with forceRefresh: true and reports found compatible version
    await user.click(screen.getByRole('button', { name: '检查新版' }));
    await waitFor(() => {
      expect(screen.getByText(/已检测到 dsh-q-check 兼容新版 v1\.2\.0/)).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: '升级并恢复' })).toBeTruthy();
  });

  it('[v0.2.5] cancels pending Desktop handoff from UpgradeProgressView and returns to Dashboard', async () => {
    const user = userEvent.setup();
    const { report, statusDto, plan } = createPanelFixtures();

    const baseStatus: StatusResponseDto = {
      ...statusDto,
      executionState: null,
      target: {
        ...statusDto.target,
        currentVersion: '0.3.2',
        targetVersion: '0.4.0',
        isUpToDate: false,
      },
      plugins: [],
      quarantined: [],
    };

    const handoffExec: UpgradeExecutionState = {
      executionId: 'exec-desktop-1',
      planId: 'plan-desktop-1',
      track: 'electron-desktop',
      profile: 'desktop',
      fromDshVersion: '0.3.2',
      targetDshVersion: '0.4.0',
      phase: 'awaiting-desktop-restart',
      progressPercent: 55,
      snapshotId: 'snap-desktop-1',
      currentStepId: 'host-upgrade',
      steps: [
        { id: 'snapshot', title: 'Create snapshot', status: 'completed' },
        { id: 'quarantine', title: 'Quarantine', status: 'completed' },
        { id: 'co-upgrade', title: 'Co-upgrade', status: 'pending' },
        { id: 'host-upgrade', title: 'Handoff', status: 'waiting-user' },
        { id: 'watchdog', title: 'Watchdog', status: 'pending' },
      ],
      startedAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:05.000Z',
    };

    const cancelHandoffMock = vi.fn().mockResolvedValue({
      cancelled: true,
      profile: 'desktop',
      planId: 'plan-desktop-1',
      snapshotId: 'snap-desktop-1',
      restoredFromSnapshot: true,
      restoredPlugins: ['dsh-q-check'],
      warnings: ['Snapshot rollback fell back to manual unquarantine'],
    });

    const handoffApi: UpdateHelperApiClient = {
      getStatus: vi
        .fn()
        .mockResolvedValueOnce({ ...baseStatus, executionState: handoffExec })
        .mockResolvedValueOnce({ ...baseStatus, executionState: null }),
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn(),
      setPluginPinned: vi.fn(),
      updatePlugins: vi.fn(),
      restoreQuarantined: vi.fn(),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn(),
      getExecutionState: vi.fn().mockResolvedValue(handoffExec),
      cancelPendingDesktopHandoff: cancelHandoffMock,
    };

    render(<SettingsPanel api={handoffApi} />);

    // Dashboard shows active Desktop handoff banner; click "查看升级进度" to enter UpgradeProgressView
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '查看升级进度' })).toBeTruthy();
    });
    await user.click(screen.getByRole('button', { name: '查看升级进度' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '取消本次交接并恢复预隔离' })).toBeTruthy();
    });

    await user.click(screen.getByRole('button', { name: '取消本次交接并恢复预隔离' }));
    const confirmDialog = screen.getByRole('alertdialog', {
      name: '确认取消本次 Desktop 升级交接',
    });
    await user.click(within(confirmDialog).getByRole('button', { name: '确认取消并恢复预隔离' }));

    await waitFor(() => {
      expect(cancelHandoffMock).toHaveBeenCalledWith({ profile: 'desktop' });
      expect(screen.getByText(/已取消本次 Desktop 升级交接/)).toBeTruthy();
      expect(screen.getByText(/已回退解除隔离，请注意核对状态/)).toBeTruthy();
      expect(screen.getByRole('heading', { name: 'DSH 更新助手' })).toBeTruthy();
    });
  });

  it('[v0.2.5 Round 2 P1-1] displays dismissible Chinese error banner in UpgradeProgressView when cancelling Desktop handoff fails', async () => {
    const user = userEvent.setup();
    const { UpdateHelperApiError } = await import('../../src/client/api.js');
    const { report, statusDto, plan } = createPanelFixtures();

    const handoffExec: UpgradeExecutionState = {
      executionId: 'exec-desktop-err',
      planId: 'plan-desktop-err',
      track: 'electron-desktop',
      profile: 'desktop',
      fromDshVersion: '0.3.2',
      targetDshVersion: '0.4.0',
      phase: 'awaiting-desktop-restart',
      progressPercent: 55,
      snapshotId: 'snap-desktop-err',
      currentStepId: 'host-upgrade',
      steps: [
        { id: 'snapshot', title: 'Create snapshot', status: 'completed' },
        { id: 'quarantine', title: 'Quarantine', status: 'completed' },
        { id: 'co-upgrade', title: 'Co-upgrade', status: 'pending' },
        { id: 'host-upgrade', title: 'Handoff', status: 'waiting-user' },
        { id: 'watchdog', title: 'Watchdog', status: 'pending' },
      ],
      startedAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:05.000Z',
    };

    const failApi: UpdateHelperApiClient = {
      getStatus: vi.fn().mockResolvedValue({ ...statusDto, executionState: handoffExec }),
      runPreflight: vi.fn().mockResolvedValue(report),
      togglePlugin: vi.fn(),
      setPluginPinned: vi.fn(),
      updatePlugins: vi.fn(),
      restoreQuarantined: vi.fn(),
      listSnapshots: vi.fn().mockResolvedValue([]),
      createSnapshot: vi.fn(),
      rollback: vi.fn(),
      createPlan: vi.fn().mockResolvedValue(plan),
      applyPlan: vi.fn(),
      getExecutionState: vi.fn().mockResolvedValue(handoffExec),
      cancelPendingDesktopHandoff: vi
        .fn()
        .mockRejectedValueOnce(
          new UpdateHelperApiError('PENDING_PLAN_NOT_CANCELLABLE', 'Plan is already resuming', 409),
        ),
    };

    render(<SettingsPanel api={failApi} />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '查看升级进度' })).toBeTruthy();
    });
    await user.click(screen.getByRole('button', { name: '查看升级进度' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '取消本次交接并恢复预隔离' })).toBeTruthy();
    });
    await user.click(screen.getByRole('button', { name: '取消本次交接并恢复预隔离' }));
    const confirmDialog = screen.getByRole('alertdialog', {
      name: '确认取消本次 Desktop 升级交接',
    });
    await user.click(within(confirmDialog).getByRole('button', { name: '确认取消并恢复预隔离' }));

    await waitFor(() => {
      const alertBanner = screen.getByRole('alert');
      expect(alertBanner.textContent).toContain('当前交接计划正在恢复中或已结束，无法取消。');
    });

    await user.click(within(screen.getByRole('alert')).getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
