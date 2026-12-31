import { describe, expect, it } from 'vitest';
import {
  localizeApiErrorMessage,
  localizeBreakingChangeLine,
  localizeHostGate,
  localizePluginReason,
  localizePluginReasons,
  localizeSnapshotNote,
  localizeToolSummaryNote,
  localizeUpgradeStepSummary,
  localizeUpgradeStepTitle,
  resolveQuarantineUpgradeVersion,
  selectPrimaryReason,
} from '../../src/client/localize.js';
import type {
  HostGateFinding,
  PluginCompatibilityAssessment,
  QuarantineRecord,
  SnapshotManifest,
  UpgradeExecutionState,
  UpgradeStepState,
} from '../../src/core/types.js';

function createPlugin(
  overrides: Partial<PluginCompatibilityAssessment> = {},
): PluginCompatibilityAssessment {
  return {
    id: 'demo-plugin',
    packageName: 'dsh-context',
    displayName: 'dsh-context',
    source: 'npm',
    currentVersion: '0.47.0',
    enabled: true,
    pinned: false,
    quarantined: false,
    fiberState: 'active',
    risk: 'blocking',
    reasons: [],
    evidenceBadges: [],
    declaredDshRange: null,
    staticHits: [],
    warnings: {
      hasNativeAddon: false,
      hasDoubleMount: false,
      shadowsCorePackages: [],
      overridesPresetOrProjection: false,
    },
    recommendedAction: 'quarantine',
    ...overrides,
  };
}

describe('client/localize', () => {
  it('[P0-1] selectPrimaryReason never picks positive SemVer text for blocking plugins when high static hit exists', () => {
    const plugin = createPlugin({
      risk: 'blocking',
      reasons: [
        'All 3 @deepseek-ai/dsh* peerDependencies satisfy target DSH 0.4.0-rc.2.',
        'Detected breaking API pattern: cordis-ctx-on-boolean-third-arg',
      ],
      staticHits: [
        {
          ruleId: 'cordis-ctx-on-boolean-third-arg',
          severity: 'high',
          introducedInDsh: '0.4.0',
          symbolOrPattern: 'ctx.on(..., true)',
          file: 'lib/index.js',
          line: 42,
          snippet: "ctx.on('ready', init, true)",
        },
      ],
    });

    const primary = selectPrimaryReason(plugin);
    expect(primary).not.toContain('satisfy');
    expect(primary).not.toContain('已满足');
    expect(primary).toContain('ctx.on');

    const allReasons = localizePluginReasons(plugin);
    expect(allReasons[0]).toBe(primary);
    expect(allReasons.length).toBeGreaterThanOrEqual(2);
  });

  it('localizes breaking change summary lines using breaking-rules.json titleZh and profile patch descriptions', () => {
    const ruleLine = localizeBreakingChangeLine(
      'Cordis v4 ctx.on() boolean 3rd arg removed (cordis-ctx-on-boolean-third-arg)',
    );
    expect(ruleLine).toContain('ctx.on');
    expect(ruleLine).not.toContain('Cordis v4 ctx.on() boolean 3rd arg removed');

    const profileLine = localizeBreakingChangeLine(
      'Active profile "desktop" cordis.patch.yml has 2 custom entry(ies).',
    );
    expect(profileLine).toContain('desktop');
    expect(profileLine).toContain('2');

    // Already-Chinese lines are preserved verbatim.
    expect(localizeBreakingChangeLine('主题注入 API 已变更')).toBe('主题注入 API 已变更');
  });

  it('localizes all 6 HostGateCode entries cleanly while preserving CJK text', () => {
    const codes: HostGateFinding['code'][] = [
      'NODE_VERSION_TOO_LOW',
      'WINDOWS_WORKSPACE_IN_INSTALL_DIR',
      'CORE_PACKAGE_SHADOWED',
      'ACTIVE_PROCESS_LOCK',
      'ACTIVE_LONG_CONNECTIONS',
      'EXEMPTIONS_WILL_EXPIRE',
    ];

    for (const code of codes) {
      const finding: HostGateFinding = {
        code,
        severity: code === 'ACTIVE_LONG_CONNECTIONS' ? 'warning' : 'blocker',
        title: `English title for ${code}`,
        detail: `English detail for ${code}`,
        remediation: `English remediation for ${code}`,
        evidencePaths: ['/tmp/demo'],
      };
      const localized = localizeHostGate(finding);
      expect(localized.title).not.toContain('English title');
      expect(localized.detail).not.toContain('English detail');
      expect(localized.remediation).not.toContain('English remediation');
    }

    const cjkFinding: HostGateFinding = {
      code: 'NODE_VERSION_TOO_LOW',
      severity: 'blocker',
      title: '自定义中文标题',
      detail: '自定义中文详情',
      remediation: '自定义中文修复建议',
      evidencePaths: [],
    };
    expect(localizeHostGate(cjkFinding)).toEqual({
      title: '自定义中文标题',
      detail: '自定义中文详情',
      remediation: '自定义中文修复建议',
    });
  });

  it('localizes 5-step upgrade titles, summaries, and Desktop handoff Step 4 concise text', () => {
    const state: UpgradeExecutionState = {
      executionId: 'exec-1',
      planId: 'plan-1',
      track: 'electron-desktop',
      profile: 'desktop',
      fromDshVersion: '0.3.2',
      targetDshVersion: '0.4.0',
      phase: 'awaiting-desktop-restart',
      progressPercent: 55,
      snapshotId: 'snap-20261231-01',
      steps: [],
      startedAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:05.000Z',
    };

    expect(localizeUpgradeStepTitle('host-upgrade', true)).toBe('移交 Desktop 官方签名更新器');
    expect(localizeUpgradeStepTitle('host-upgrade', false)).toBe('升级 DSH 本体并重启');

    const handoffStep: UpgradeStepState = {
      id: 'host-upgrade',
      title: 'Hand off to official Desktop updater',
      status: 'waiting-user',
      summary: 'Handoff ready for DeepSeek Harness Desktop v0.4.0.',
    };
    expect(localizeUpgradeStepSummary(handoffStep, state, true)).toBe(
      '已就绪，请点击上方按钮启动官方更新器',
    );

    const snapStep: UpgradeStepState = {
      id: 'snapshot',
      title: 'Create pre-upgrade snapshot',
      status: 'completed',
      summary: 'Created snapshot snap-20261231-01 (4 files)',
    };
    expect(localizeUpgradeStepSummary(snapStep, state, true)).toContain('snap-20261231-01');
    expect(localizeUpgradeStepSummary(snapStep, state, true)).toContain('4');

    const coUpgradeStep: UpgradeStepState = {
      id: 'co-upgrade',
      title: 'Co-upgrade compatible plugins',
      status: 'pending',
      summary: 'Queued 2 plugin co-upgrade(s) for automatic first-boot resume.',
    };
    expect(localizeUpgradeStepSummary(coUpgradeStep, state, true)).toContain('2 个适配插件');
  });

  it('localizes snapshot notes, tool summary notes, plugin reasons, and backend HTTP error codes', () => {
    const snap: SnapshotManifest = {
      snapshotId: 'snap-1',
      createdAt: '2026-12-31T00:00:00.000Z',
      trigger: 'auto-upgrade',
      profile: 'desktop',
      dshVersion: '0.3.2',
      targetDshVersion: '0.4.0',
      distribution: 'electron-desktop',
      nodeVersion: '22.15.0',
      pluginCount: 3,
      enabledPlugins: [],
      files: [],
      totalSizeBytes: 1024,
      note: 'Pre-handoff Desktop snapshot for plan plan-abc (0.3.2 -> 0.4.0)',
    };
    expect(localizeSnapshotNote(snap)).toContain('Desktop 升级交接前自动快照');
    expect(localizeSnapshotNote(snap)).toContain('0.3.2 → 0.4.0');

    expect(
      localizeToolSummaryNote(
        'Review the compatibility report in Settings > Update Helper to generate a dry-run UpgradePlan, then confirm before applying.',
      ),
    ).toContain('DSH 更新助手');
    expect(
      localizeToolSummaryNote(
        'Resolve the blocking host safety gate(s) before generating or applying an upgrade plan.',
      ),
    ).toContain('主机安全门禁');
    expect(
      localizeToolSummaryNote(
        'All checked plugins appear compatible. Create a dry-run UpgradePlan and approve it to proceed with the upgrade.',
      ),
    ).toContain('均已验证兼容');

    expect(
      localizePluginReason(
        'All 3 @deepseek-ai/dsh* peerDependencies satisfy target DSH 0.4.0-rc.2.',
        [],
      ),
    ).toContain('均满足目标版本');

    // [Round 2 P2-2]: Narrowed semver capture prevents non-version words like "Latest" becoming "vLatest"
    expect(localizePluginReason('v1.2.3 requires dsh >=0.4.0', [])).toBe(
      'v1.2.3 要求 DSH 版本满足 >=0.4.0',
    );
    expect(localizePluginReason('Latest requires dsh >=0.4.0', [])).not.toContain('vLatest');

    expect(localizeApiErrorMessage('LOCK_CONFLICT', 'Another transaction holds lock')).toContain(
      '当前有其他升级或插件操作正在执行',
    );
    expect(
      localizeApiErrorMessage('INCOMPATIBLE_PLUGIN_UPDATE', 'No compatible version for foo'),
    ).toContain('所选插件更新与当前 DSH 版本不兼容');
    expect(
      localizeApiErrorMessage('COMPATIBILITY_CHECK_UNAVAILABLE', 'Preflight service missing'),
    ).toContain('当前无法在线校验插件兼容性');
    expect(localizeApiErrorMessage('PENDING_PLAN_NOT_FOUND', 'No pending plan')).toContain(
      '没有待处理的 Desktop 升级交接计划',
    );
    expect(localizeApiErrorMessage('PLUGIN_NOT_QUARANTINED', 'Not quarantined')).toContain(
      '未处于隔离状态',
    );
  });

  it('[P0-4] resolveQuarantineUpgradeVersion resolves compatible availableUpdate, coUpgradeCandidate, or QuarantineRecord version', () => {
    const baseRecord: QuarantineRecord = {
      id: 'q1',
      packageName: 'dsh-legacy',
      displayName: 'dsh-legacy',
      previousVersion: '1.0.0',
      previousEnabled: true,
      quarantinedAt: '2026-12-31T00:00:00.000Z',
      reason: 'incompatible',
      targetDshVersion: '0.4.0',
    };

    const pluginWithAvailable = createPlugin({
      quarantined: true,
      availableUpdate: {
        latestCompatibleVersion: '2.1.0',
        latestVersion: '2.1.0',
        source: 'npm',
        compatibleWithCurrentDsh: true,
      },
    });
    expect(resolveQuarantineUpgradeVersion(pluginWithAvailable, baseRecord)).toBe('2.1.0');

    const pluginWithIncompatibleAvailable = createPlugin({
      quarantined: true,
      availableUpdate: {
        latestVersion: '3.0.0',
        source: 'npm',
        compatibleWithCurrentDsh: false,
      },
      coUpgradeCandidate: {
        version: '3.0.0',
        source: 'npm',
      },
    });
    // [Round 2 P1-2]: Must NOT fall back to coUpgradeCandidate or stale QuarantineRecord when incompatible with current DSH
    expect(
      resolveQuarantineUpgradeVersion(pluginWithIncompatibleAvailable, {
        ...baseRecord,
        availableUpgradeVersion: '2.0.5',
      }),
    ).toBeUndefined();

    const pluginWithCoUpgrade = createPlugin({
      quarantined: true,
      coUpgradeCandidate: { version: '2.2.0', source: 'github', githubRef: 'v2.2.0' },
    });
    expect(resolveQuarantineUpgradeVersion(pluginWithCoUpgrade, baseRecord)).toBe('2.2.0');

    expect(
      resolveQuarantineUpgradeVersion(undefined, {
        ...baseRecord,
        availableUpgradeVersion: '2.0.5',
      }),
    ).toBe('2.0.5');
  });
});
