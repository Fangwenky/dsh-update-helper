import { describe, expect, it, vi } from 'vitest';
import {
  DSH_SLOT_IDS,
  type DshModelToolDefinition,
  MODEL_TOOL_NAMES,
  type PreflightService,
  type TransactionService,
} from '../../src/core/contracts.js';
import type {
  HostEnvironmentInfo,
  PreflightReport,
  ReleaseInfo,
  RollbackResult,
  SnapshotManifest,
  UpgradeExecutionState,
  UpgradePlan,
} from '../../src/core/types.js';
import { createHostRuntimeState } from '../../src/host/httpApi.js';
import {
  type PreflightToolCardPayload,
  type RollbackDiffSummary,
  createModelTools,
  registerModelTools,
} from '../../src/host/modelTools.js';

function createFixture() {
  const env: HostEnvironmentInfo = {
    platform: 'darwin',
    arch: 'arm64',
    distribution: 'electron-desktop',
    dshVersion: '0.3.5',
    dshChannel: 'latest',
    installDir: '/Applications/DeepSeek Harness.app',
    dshHomeDir: '/Users/dev/.dsh',
    activeProfile: 'desktop',
    profileDir: '/Users/dev/.dsh/profiles/desktop',
    availableProfiles: ['desktop', 'web'],
    nodeRuntime: {
      executablePath: '/usr/local/bin/node',
      version: '24.22.3',
      source: 'desktop-bundled',
    },
    canSelfUpgradeHostBinary: false,
    detectedAt: '2026-12-26T05:00:00.000Z',
  };

  const release: ReleaseInfo = {
    version: '0.4.0-alpha.1',
    channel: 'alpha',
    breakingChangesCount: 3,
    breakingHighlights: ['ctx.on boolean arg removed'],
    offlineDegraded: false,
    checkedAt: '2026-12-26T05:00:00.000Z',
  };

  const report: PreflightReport = {
    reportId: 'rep-desktop-01',
    generatedAt: '2026-12-26T05:00:00.000Z',
    durationMs: 95,
    env,
    targetDshVersion: '0.4.0-alpha.1',
    isDowngrade: false,
    hostGates: [
      {
        code: 'ACTIVE_LONG_CONNECTIONS',
        severity: 'warning',
        title: 'Active long connections',
        detail: 'Close active sessions before restarting Desktop.',
        remediation: 'Finish active tasks before restart.',
      },
    ],
    hasHardHostBlocker: false,
    breakingChangesSummary: ['ctx.on(event, fn, true) removed in 0.4.0-alpha.1'],
    plugins: [
      {
        id: 'legacy-plugin',
        packageName: 'legacy-plugin',
        displayName: 'Legacy Plugin',
        source: 'npm',
        currentVersion: '1.2.0',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'blocking',
        reasons: ['Uses removed ctx.on(event, fn, true) boolean shorthand'],
        evidenceBadges: ['扫描: v0.4.0-alpha.1'],
        declaredDshRange: '*',
        staticHits: [
          {
            ruleId: 'cordis-on-boolean-prepend',
            severity: 'high',
            introducedInDsh: '0.4.0-alpha.1',
            symbolOrPattern: 'ctx.on(event, fn, true)',
            file: 'lib/index.js',
            line: 42,
            snippet: "ctx.on('ready', init, true);",
            upgradeGuideUrl: 'https://github.com/deepseek-ai/dsh/releases/tag/v0.4.0-alpha.1',
          },
          {
            ruleId: 'bad-url-rule',
            severity: 'medium',
            introducedInDsh: '0.4.0-alpha.1',
            symbolOrPattern: 'unsafeLink',
            file: 'lib/index.js',
            line: 55,
            snippet: 'unsafeLink()',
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
        id: 'co-up-plugin',
        packageName: 'co-up-plugin',
        displayName: 'Co-Up Plugin',
        source: 'npm',
        currentVersion: '0.9.0',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'co-upgrade-available',
        reasons: ['New version 1.1.0 supports 0.4.0-alpha.1'],
        evidenceBadges: ['engines.dsh'],
        declaredDshRange: '>=0.2.1 <0.4.0',
        coUpgradeCandidate: {
          version: '1.1.0',
          source: 'npm',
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
    counts: {
      total: 2,
      blocking: 1,
      coUpgradeAvailable: 1,
      unknown: 0,
      compatible: 0,
      quarantined: 0,
    },
    catalogDegraded: false,
  };

  const snapshot: SnapshotManifest = {
    snapshotId: 'snap-20261226-01',
    createdAt: '2026-12-26T04:55:00.000Z',
    trigger: 'manual',
    profile: 'desktop',
    dshVersion: '0.3.2',
    distribution: 'electron-desktop',
    nodeVersion: '24.22.3',
    pluginCount: 2,
    enabledPlugins: ['co-up-plugin', 'older-plugin'],
    files: [
      {
        relativePath: 'profile-package.json',
        originalPath: '/Users/dev/.dsh/profiles/desktop/package.json',
        sha256: 'deadbeef',
        sizeBytes: 120,
      },
    ],
    totalSizeBytes: 120,
    note: 'baseline',
  };

  const plan: UpgradePlan = {
    planId: 'plan-desktop-01',
    reportId: 'rep-desktop-01',
    createdAt: '2026-12-26T05:01:00.000Z',
    profile: 'desktop',
    track: 'electron-desktop',
    fromDshVersion: '0.3.5',
    targetDshVersion: '0.4.0-alpha.1',
    isDowngrade: false,
    createSnapshot: true,
    autoRollback: true,
    actions: [
      {
        id: 'legacy-plugin',
        packageName: 'legacy-plugin',
        action: 'quarantine',
        currentVersion: '1.2.0',
      },
      {
        id: 'co-up-plugin',
        packageName: 'co-up-plugin',
        action: 'co-upgrade',
        currentVersion: '0.9.0',
        targetVersion: '1.1.0',
        source: 'npm',
      },
    ],
  };

  const executionState: UpgradeExecutionState = {
    executionId: 'exec-desktop-01',
    planId: plan.planId,
    track: 'electron-desktop',
    profile: 'desktop',
    fromDshVersion: '0.3.5',
    targetDshVersion: '0.4.0-alpha.1',
    phase: 'awaiting-desktop-restart',
    progressPercent: 50,
    snapshotId: snapshot.snapshotId,
    steps: [],
    startedAt: '2026-12-26T05:02:00.000Z',
    updatedAt: '2026-12-26T05:02:10.000Z',
  };

  const rollbackResult: RollbackResult = {
    success: true,
    snapshotId: snapshot.snapshotId,
    profile: 'desktop',
    restoredDshVersion: '0.3.2',
    restoredFiles: ['profile-package.json'],
    restoredPlugins: ['co-up-plugin', 'older-plugin'],
    hostDowngraded: false,
    warnings: [],
  };

  const preflight: PreflightService = {
    detectEnvironment: vi.fn(async () => env),
    getLatestReleaseInfo: vi.fn(async () => release),
    runPreflight: vi.fn(async () => report),
    explainIssue: vi.fn(async () => ({
      found: true,
      ruleId: 'cordis-on-boolean-prepend',
      title: 'Cordis ctx.on boolean prepend removed',
      summary: 'Boolean 3rd argument to ctx.on was removed in 0.4.0-alpha.1.',
      remediation: 'Replace ctx.on(ev, fn, true) with ctx.on(ev, fn, { prepend: true }).',
      introducedInDsh: '0.4.0-alpha.1',
      upgradeGuideUrl: 'https://github.com/deepseek-ai/dsh/releases/tag/v0.4.0-alpha.1',
    })),
    loadBreakingRules: vi.fn(async () => ({
      schemaVersion: 1 as const,
      version: '0.1.0',
      generatedAt: '2026-12-26T00:00:00.000Z',
      sourceRepo: 'deepseek-ai/dsh',
      minDshVersion: '0.2.1',
      maxDshVersion: '0.4.0-alpha.1',
      rules: [],
    })),
  };

  const tx: TransactionService = {
    createSnapshot: vi.fn(async () => snapshot),
    listSnapshots: vi.fn(async () => [snapshot]),
    getSnapshot: vi.fn(async (id) => (id === snapshot.snapshotId ? snapshot : null)),
    createPlan: vi.fn(async () => plan),
    loadPlan: vi.fn(async (id) => (id === plan.planId ? plan : null)),
    applyPlan: vi.fn(async () => executionState),
    getExecutionState: vi.fn(async () => null),
    rollback: vi.fn(async () => rollbackResult),
    listQuarantined: vi.fn(async () => []),
    restoreQuarantined: vi.fn(async () => ({ restored: [], failed: [] })),
    togglePlugin: vi.fn(async (i) => ({ packageName: i.packageName, enabled: i.enabled })),
    setPluginPinned: vi.fn(async (i) => ({ packageName: i.packageName, pinned: i.pinned })),
    getPreferences: vi.fn(async () => ({ pinnedPlugins: ['co-up-plugin'] })),
    enterSafeMode: vi.fn(async () => ({ snapshot, disabledPlugins: [] })),
    runDoctor: vi.fn(async () => ({
      checkedAt: '2026-12-26T05:00:00.000Z',
      profile: 'desktop',
      healthy: true,
      issues: [],
      detectedBakFiles: [],
      pendingPlanPresent: false,
      staleLockDetected: false,
    })),
    checkPendingDesktopPlan: vi.fn(async () => null),
    resumePendingDesktopPlan: vi.fn(async () => null),
  };

  return { preflight, tx, report, snapshot, plan, executionState };
}

function getTool(tools: readonly DshModelToolDefinition[], name: string): DshModelToolDefinition {
  const found = tools.find((tool) => tool.name === name);
  if (!found) {
    throw new Error(`Tool not found: ${name}`);
  }
  return found;
}

describe('Model Tools (6 update_helper_* tools & write approval gates)', () => {
  it('defines all 6 canonical update_helper_* tools with accurate readOnly/requiresApproval flags', () => {
    const { preflight, tx } = createFixture();
    const tools = createModelTools({ preflight, tx });

    expect(tools.map((t) => t.name)).toEqual([
      MODEL_TOOL_NAMES.STATUS,
      MODEL_TOOL_NAMES.PREFLIGHT,
      MODEL_TOOL_NAMES.EXPLAIN_ISSUE,
      MODEL_TOOL_NAMES.SNAPSHOT,
      MODEL_TOOL_NAMES.APPLY_PLAN,
      MODEL_TOOL_NAMES.ROLLBACK,
    ]);

    expect(getTool(tools, MODEL_TOOL_NAMES.STATUS).readOnly).toBe(true);
    expect(getTool(tools, MODEL_TOOL_NAMES.STATUS).requiresApproval).toBe(false);
    expect(getTool(tools, MODEL_TOOL_NAMES.PREFLIGHT).readOnly).toBe(true);
    expect(getTool(tools, MODEL_TOOL_NAMES.PREFLIGHT).requiresApproval).toBe(false);
    expect(getTool(tools, MODEL_TOOL_NAMES.EXPLAIN_ISSUE).readOnly).toBe(true);
    expect(getTool(tools, MODEL_TOOL_NAMES.EXPLAIN_ISSUE).requiresApproval).toBe(false);

    expect(getTool(tools, MODEL_TOOL_NAMES.SNAPSHOT).readOnly).toBe(false);
    expect(getTool(tools, MODEL_TOOL_NAMES.SNAPSHOT).requiresApproval).toBe(true);
    expect(getTool(tools, MODEL_TOOL_NAMES.APPLY_PLAN).readOnly).toBe(false);
    expect(getTool(tools, MODEL_TOOL_NAMES.APPLY_PLAN).requiresApproval).toBe(true);
    expect(getTool(tools, MODEL_TOOL_NAMES.ROLLBACK).readOnly).toBe(false);
    expect(getTool(tools, MODEL_TOOL_NAMES.ROLLBACK).requiresApproval).toBe(true);
  });

  it('executes read-only status, preflight (aligned with toolview card), and explain_issue tools', async () => {
    const { preflight, tx } = createFixture();
    const state = createHostRuntimeState();
    const tools = createModelTools({ preflight, tx, state });

    const preflightRes = (await getTool(tools, MODEL_TOOL_NAMES.PREFLIGHT).execute({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'desktop',
    })) as PreflightToolCardPayload;

    expect(preflightRes.reportId).toBe('rep-desktop-01');
    expect(preflightRes.counts).toEqual({
      total: 2,
      blocking: 1,
      coUpgradeAvailable: 1,
      unknown: 0,
      compatible: 0,
      quarantined: 0,
    });
    expect(preflightRes.blockingPlugins).toHaveLength(1);
    expect(preflightRes.coUpgradePlugins).toHaveLength(1);
    expect(preflightRes.hostGates).toHaveLength(1);
    expect(preflightRes.settingsAction).toEqual({
      sectionId: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
      view: 'preflight',
      reportId: 'rep-desktop-01',
    });

    const statusRes = (await getTool(tools, MODEL_TOOL_NAMES.STATUS).execute({})) as {
      degraded: boolean;
      pluginSummary: { blocking: number; pinned: number };
      snapshots: { count: number };
    };
    expect(statusRes.degraded).toBe(false);
    expect(statusRes.pluginSummary.blocking).toBe(1);
    expect(statusRes.pluginSummary.pinned).toBe(1);
    expect(statusRes.snapshots.count).toBe(1);

    const explainRes = (await getTool(tools, MODEL_TOOL_NAMES.EXPLAIN_ISSUE).execute({
      packageName: 'legacy-plugin',
      reportId: 'rep-desktop-01',
    })) as {
      found: boolean;
      staticHits: Array<{ line: number; upgradeGuideUrl?: string }>;
      recommendedAction: string;
    };
    expect(explainRes.found).toBe(true);
    expect(explainRes.recommendedAction).toBe('quarantine');
    expect(explainRes.staticHits).toHaveLength(2);
    expect(explainRes.staticHits[0]?.line).toBe(42);
    expect(explainRes.staticHits[0]?.upgradeGuideUrl).toMatch(/^https:\/\//);
    // Unsafe javascript: URL stripped
    expect(explainRes.staticHits[1]?.upgradeGuideUrl).toBeUndefined();
  });

  it('strictly refuses update_helper_apply_plan when planId is missing, invalid, unknown, or unapproved', async () => {
    const { preflight, tx } = createFixture();
    const tools = createModelTools({ preflight, tx });
    const applyTool = getTool(tools, MODEL_TOOL_NAMES.APPLY_PLAN);

    // 1. Missing planId
    const missingId = (await applyTool.execute({}, { approved: true })) as {
      executed: boolean;
      code: string;
    };
    expect(missingId.executed).toBe(false);
    expect(missingId.code).toBe('PLAN_ID_REQUIRED');

    // 2. Invalid planId
    const badId = (await applyTool.execute({ planId: '../escape' }, { approved: true })) as {
      executed: boolean;
      code: string;
    };
    expect(badId.executed).toBe(false);
    expect(badId.code).toBe('INVALID_IDENTIFIER');

    // 3. Unknown planId
    const unknownId = (await applyTool.execute(
      { planId: 'plan-nonexistent' },
      { approved: true },
    )) as { executed: boolean; code: string };
    expect(unknownId.executed).toBe(false);
    expect(unknownId.code).toBe('PLAN_NOT_FOUND');

    // 4. Valid planId but NOT approved (even if AI attempts to pass approved: true inside input!)
    const unapproved = (await applyTool.execute({
      planId: 'plan-desktop-01',
      approved: true,
    })) as { executed: boolean; requiresApproval: boolean; code: string };
    expect(unapproved.executed).toBe(false);
    expect(unapproved.requiresApproval).toBe(true);
    expect(unapproved.code).toBe('APPROVAL_REQUIRED');
    expect(tx.applyPlan).not.toHaveBeenCalled();

    // 5. Valid planId AND explicit context.approved === true
    const approved = (await applyTool.execute(
      { planId: 'plan-desktop-01', autoRollback: true },
      { approved: true },
    )) as { executed: boolean; planId: string };
    expect(approved.executed).toBe(true);
    expect(approved.planId).toBe('plan-desktop-01');
    expect(tx.applyPlan).toHaveBeenCalledWith({
      planId: 'plan-desktop-01',
      autoRollback: true,
      approvedByUser: true,
    });
  });

  it('requires explicit approval for snapshot and rollback, showing clear version/plugin diff before rollback', async () => {
    const { preflight, tx } = createFixture();
    const state = createHostRuntimeState();
    const approvalHook = vi.fn(async () => false);
    const tools = createModelTools({ preflight, tx, state, approvalHook });

    // Populate report so rollback diff includes plugin delta
    await getTool(tools, MODEL_TOOL_NAMES.PREFLIGHT).execute({});

    // Snapshot denied by hook
    const snapDenied = (await getTool(tools, MODEL_TOOL_NAMES.SNAPSHOT).execute({
      note: 'pre-test',
    })) as { executed: boolean; code: string };
    expect(snapDenied.executed).toBe(false);
    expect(snapDenied.code).toBe('APPROVAL_REQUIRED');
    expect(tx.createSnapshot).not.toHaveBeenCalled();

    // Snapshot approved via context
    const snapApproved = (await getTool(tools, MODEL_TOOL_NAMES.SNAPSHOT).execute(
      { note: 'pre-test' },
      { approved: true },
    )) as { executed: boolean };
    expect(snapApproved.executed).toBe(true);
    expect(tx.createSnapshot).toHaveBeenCalledOnce();

    // Rollback denied -> returns clear diff without mutating
    const rbDenied = (await getTool(tools, MODEL_TOOL_NAMES.ROLLBACK).execute({
      snapshotId: 'snap-20261226-01',
    })) as {
      executed: boolean;
      code: string;
      diff: RollbackDiffSummary;
    };
    expect(rbDenied.executed).toBe(false);
    expect(rbDenied.code).toBe('APPROVAL_REQUIRED');
    expect(rbDenied.diff.currentDshVersion).toBe('0.3.5');
    expect(rbDenied.diff.targetDshVersion).toBe('0.3.2');
    expect(rbDenied.diff.dshVersionChanged).toBe(true);
    expect(rbDenied.diff.pluginsToReEnable).toEqual(['older-plugin']);
    expect(rbDenied.diff.pluginsToDisable).toEqual(['legacy-plugin']);
    expect(tx.rollback).not.toHaveBeenCalled();

    // Rollback approved via approvalHook returning true
    approvalHook.mockResolvedValueOnce(true);
    const rbApproved = (await getTool(tools, MODEL_TOOL_NAMES.ROLLBACK).execute({
      snapshotId: 'snap-20261226-01',
    })) as { executed: boolean };
    expect(rbApproved.executed).toBe(true);
    expect(tx.rollback).toHaveBeenCalledWith({
      snapshotId: 'snap-20261226-01',
      profile: 'desktop',
      restoreHostBinary: false,
      approvedByUser: true,
    });
  });

  it('registers all 6 tools via registerModelTools and disposes cleanly', () => {
    const { preflight, tx } = createFixture();
    const registered: string[] = [];
    const disposed: string[] = [];

    const dispose = registerModelTools(
      {
        register(tool) {
          registered.push(tool.name);
          return { dispose: () => disposed.push(tool.name) };
        },
      },
      { preflight, tx },
    );

    expect(registered).toHaveLength(6);
    dispose();
    dispose();
    expect(disposed).toHaveLength(6);
  });
});
