import { describe, expect, it } from 'vitest';
import {
  hasCjk,
  isPositiveCompatibilityReason,
  localizeApiErrorMessage,
  localizeBreakingChangeLine,
  localizeExecutionError,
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
  HostEnvironmentInfo,
  HostGateFinding,
  PluginCompatibilityAssessment,
  QuarantineRecord,
  SnapshotManifest,
  UpgradeExecutionState,
  UpgradeStepState,
} from '../../src/core/types.js';
import { evaluateHostSafetyGates } from '../../src/engine/hostSafetyGate.js';
import { createPreflightEngine } from '../../src/engine/preflightEngine.js';
import {
  evaluateCompatibilityExemptions,
  evaluatePluginCompatibility,
} from '../../src/engine/semverCompat.js';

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

  it('[v0.2.6] localizes ALL real English reasons produced by semverCompat.ts and preflightEngine.ts with zero English sentence fallbacks', async () => {
    const targetDsh = '0.4.0-rc.2';

    // 1. Direct real-world MacBook verification strings + every semverCompat.ts branch
    const semverCases = [
      evaluatePluginCompatibility({ engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } }, '0.3.5'),
      evaluatePluginCompatibility({ engines: { dsh: '>=0.3.0-rc.1 <0.5.0-0' } }, targetDsh),
      evaluatePluginCompatibility({ engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } }, targetDsh),
      evaluatePluginCompatibility({ engines: { dsh: '>=0.3.not-a-semver' } }, targetDsh),
      evaluatePluginCompatibility({}, targetDsh),
      evaluatePluginCompatibility(
        { peerDependencies: { '@deepseek-ai/dsh-core': '>=0.3.0 <0.5.0-0' } },
        targetDsh,
      ),
      evaluatePluginCompatibility(
        {
          peerDependencies: {
            '@deepseek-ai/dsh': '>=0.3.0 <0.5.0-0',
            '@deepseek-ai/dsh-core': '>=0.3.0 <0.5.0-0',
            '@deepseek-ai/dsh-tools': '*',
          },
        },
        targetDsh,
      ),
      evaluatePluginCompatibility(
        {
          peerDependencies: {
            '@deepseek-ai/dsh-core': '>=0.3.0 <0.4.0',
            '@deepseek-ai/dsh-tools': 'invalid.semver.range',
          },
        },
        targetDsh,
      ),
    ];

    const exactMacBookEngineReason =
      'Declared engines.dsh (>=0.3.0-rc.1 <0.4.0) satisfies target DSH 0.4.0-rc.2.';
    const exactMacBookUndeclaredReason =
      'Plugin does not declare engines.dsh or @deepseek-ai/dsh* peerDependencies.';

    expect(localizePluginReason(exactMacBookEngineReason)).toBe(
      'engines.dsh（>=0.3.0-rc.1 <0.4.0）满足目标版本 v0.4.0-rc.2',
    );
    expect(isPositiveCompatibilityReason(exactMacBookEngineReason)).toBe(true);
    expect(localizePluginReason(exactMacBookUndeclaredReason)).toBe(
      '未声明 engines.dsh 或 DSH 核心 peerDependencies 兼容范围',
    );

    const allSemverReasons = [
      exactMacBookEngineReason,
      exactMacBookUndeclaredReason,
      ...semverCases.flatMap((res) => res.reasons),
      ...evaluateCompatibilityExemptions(
        {
          'plugin-valid': targetDsh,
          'plugin-expired': '0.3.5',
        },
        targetDsh,
      ).map((entry) => entry.reason),
    ];

    const leakedEnglishSentenceRe =
      /\b(?:Declared|Plugin does not declare|satisfies|does not satisfy|Invalid\s+(?:engines|peerDependencies)|current DSH|is incompatible with|Pre-quarantined|Incompatible with|remains valid|expires at)\b/i;

    for (const raw of allSemverReasons) {
      const localized = localizePluginReason(raw);
      expect(hasCjk(localized), `Expected Chinese localization for: ${raw}`).toBe(true);
      expect(localized, `Leaked English sentence in: ${localized} (from ${raw})`).not.toMatch(
        leakedEnglishSentenceRe,
      );
    }

    // 2. End-to-end PreflightEngine real report reasons (self-package, engines.dsh, peerDeps, undeclared, warnings, static hits)
    const engine = createPreflightEngine({
      dshHomeDir: '/tmp/dsh-localize-e2e-nonexistent',
      hostDetectorDeps: {
        platform: 'darwin',
        arch: 'arm64',
        hostDshVersion: '0.3.5',
        homeDir: '/tmp/dsh-localize-e2e-nonexistent',
      },
      discoverPlugins: async () => [
        {
          id: 'dsh-update-helper',
          packageName: 'dsh-update-helper',
          displayName: 'dsh-update-helper',
          source: 'npm',
          currentVersion: '0.2.6',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          manifest: { name: 'dsh-update-helper', engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' } },
        },
        {
          id: 'dsh-undeclared',
          packageName: 'dsh-undeclared',
          displayName: 'dsh-undeclared',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          manifest: { name: 'dsh-undeclared' },
          profileCordisMountCount: 2,
        },
        {
          id: 'dsh-old-engine',
          packageName: 'dsh-old-engine',
          displayName: 'dsh-old-engine',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          manifest: { name: 'dsh-old-engine', engines: { dsh: '>=0.3.0 <0.4.0' } },
        },
        {
          id: 'dsh-peer-ok',
          packageName: 'dsh-peer-ok',
          displayName: 'dsh-peer-ok',
          source: 'npm',
          currentVersion: '1.2.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          manifest: {
            name: 'dsh-peer-ok',
            peerDependencies: { '@deepseek-ai/dsh-core': '>=0.3.0 <0.5.0-0' },
          },
        },
      ],
    });

    const report = await engine.runPreflight({ targetDshVersion: targetDsh, offline: true });
    for (const plugin of report.plugins) {
      const localizedList = localizePluginReasons(plugin);
      expect(localizedList.length).toBeGreaterThan(0);
      for (const item of localizedList) {
        expect(hasCjk(item), `Plugin ${plugin.packageName} leaked non-CJK reason: ${item}`).toBe(
          true,
        );
        expect(item).not.toMatch(leakedEnglishSentenceRe);
      }
      const primary = selectPrimaryReason(plugin);
      expect(hasCjk(primary)).toBe(true);
      expect(primary).not.toMatch(leakedEnglishSentenceRe);
    }

    // 3. RegistryClient, QuarantineRecord, static scan/warning, and blocking-with-Declared-engines priority
    const extraReasons = [
      'v2.0.0 requires DSH >=0.4.0 (current DSH: 0.3.5).',
      'v2.0.0 is incompatible with current DSH 0.3.5.',
      'Pre-quarantined before Desktop upgrade to v0.4.0-rc.2',
      'Incompatible with DSH 0.4.0-rc.2',
      'Incompatible',
      'Static scan [cordis-ctx-on-boolean-third-arg] at lib/index.js:42 (ctx.on(..., true)).',
      'Static warning [theme-style-injection-changed] at src/ui/theme.ts:18 (injectStyle).',
      'Detected potential Cordis double-mount risk in cordis.patch.yml.',
      'Plugin overrides or registers Preset/Projection extensions.',
      'Compatible update v2.1.0 (npm) is available for DSH 0.4.0-rc.2.',
    ];
    for (const raw of extraReasons) {
      const localized = localizePluginReason(raw);
      expect(hasCjk(localized), `Expected CJK for: ${raw}`).toBe(true);
      expect(localized).not.toMatch(leakedEnglishSentenceRe);
    }
    expect(localizePluginReason('v2.0.0 requires DSH >=0.4.0 (current DSH: 0.3.5).')).toBe(
      'v2.0.0 要求 DSH 版本满足 >=0.4.0（当前 DSH：v0.3.5）',
    );

    const blockingWithDeclaredEngine = createPlugin({
      risk: 'blocking',
      reasons: [
        'Declared engines.dsh (>=0.3.0-rc.1 <0.5.0-0) satisfies target DSH 0.4.0-rc.2.',
        'Static scan [cordis-ctx-on-boolean-third-arg] at lib/index.js:42 (ctx.on(..., true)).',
      ],
    });
    expect(selectPrimaryReason(blockingWithDeclaredEngine)).toContain('静态扫描命中');
    expect(selectPrimaryReason(blockingWithDeclaredEngine)).not.toContain('满足目标版本');
  });

  it('[v0.2.6] localizes real hostSafetyGate NODE_VERSION_TOO_LOW, CLI step summaries, and pnpm minimum-release-age errors', () => {
    const lowNodeEnv: HostEnvironmentInfo = {
      platform: 'darwin',
      arch: 'arm64',
      distribution: 'electron-desktop',
      dshVersion: '0.3.5',
      dshChannel: 'latest',
      installDir: '/Applications/DeepSeek Harness.app',
      dshHomeDir: '/tmp/dsh-gate-test',
      activeProfile: 'desktop',
      profileDir: '/tmp/dsh-gate-test/profiles/desktop',
      availableProfiles: ['desktop'],
      nodeRuntime: {
        executablePath: '/usr/local/bin/node',
        version: '18.19.0',
        source: 'system-path',
      },
      canSelfUpgradeHostBinary: false,
      detectedAt: '2026-12-31T00:00:00.000Z',
    };
    const gates = evaluateHostSafetyGates({
      env: lowNodeEnv,
      targetDshVersion: '0.4.0-rc.2',
      requiredNodeRange: '>=20.11.0',
    });
    const nodeGate = gates.find((g) => g.code === 'NODE_VERSION_TOO_LOW');
    expect(nodeGate).toBeDefined();
    const localizedNodeGate = localizeHostGate(nodeGate as HostGateFinding);
    expect(localizedNodeGate.detail).toBe('当前 Node.js 为 v18.19.0，目标 DSH 要求 >=20.11.0。');

    const baseState: UpgradeExecutionState = {
      executionId: 'exec-v026',
      planId: 'plan-v026',
      track: 'cli-detached',
      profile: 'web',
      fromDshVersion: '0.3.5',
      targetDshVersion: '0.4.0-rc.2',
      phase: 'committed',
      progressPercent: 100,
      steps: [],
      startedAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:01:00.000Z',
    };

    expect(
      localizeUpgradeStepSummary(
        {
          id: 'snapshot',
          title: 'Snapshot',
          status: 'skipped',
          summary: 'Snapshot creation skipped by plan.',
        },
        baseState,
        false,
      ),
    ).toBe('已按配置跳过自动快照');

    expect(
      localizeUpgradeStepSummary(
        {
          id: 'quarantine',
          title: 'Quarantine',
          status: 'skipped',
          summary: 'No plugins selected for quarantine.',
        },
        baseState,
        false,
      ),
    ).toBe('无需隔离不兼容插件');

    expect(
      localizeUpgradeStepSummary(
        {
          id: 'co-upgrade',
          title: 'Co-upgrade',
          status: 'skipped',
          summary: 'No plugins selected for co-upgrade.',
        },
        baseState,
        false,
      ),
    ).toBe('无需协同升级插件');

    expect(
      localizeUpgradeStepSummary(
        {
          id: 'watchdog',
          title: 'Watchdog',
          status: 'completed',
          summary: 'Host health verified after 2 probe(s) (1200ms).',
        },
        baseState,
        false,
      ),
    ).toBe('新版宿主健康自检已通过（共探测 2 次）');

    expect(
      localizeApiErrorMessage(
        'PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
        'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
      ),
    ).toContain('minimum-release-age');
    expect(
      hasCjk(
        localizeApiErrorMessage(
          'UNKNOWN',
          'Co-upgrade failed: ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
        ),
      ),
    ).toBe(true);
    expect(
      localizeExecutionError(
        'Co-upgrade failed for dsh-context@0.48.0: ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
      ),
    ).toContain('pnpm 供应链冷却策略');
  });
});
