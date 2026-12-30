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
      MODEL_TOOL_NAMES.UPDATE_PLUGINS,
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
    expect(getTool(tools, MODEL_TOOL_NAMES.UPDATE_PLUGINS).readOnly).toBe(false);
    expect(getTool(tools, MODEL_TOOL_NAMES.UPDATE_PLUGINS).requiresApproval).toBe(true);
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
          const named = tool as { readonly name: string };
          registered.push(named.name);
          return { dispose: () => disposed.push(named.name) };
        },
      },
      { preflight, tx },
    );

    expect(registered).toHaveLength(7);
    dispose();
    dispose();
    expect(disposed).toHaveLength(7);
  });

  it('enforces P1-7 explicit context.approved === false precedence and fail-closed approvalHook', async () => {
    const { preflight, tx } = createFixture();
    const approvingHook = vi.fn(async () => true);
    const tools = createModelTools({ preflight, tx, approvalHook: approvingHook });

    // Explicit context.approved === false MUST override an approving hook!
    const denied = (await getTool(tools, MODEL_TOOL_NAMES.SNAPSHOT).execute(
      { note: 'explicit-deny' },
      { approved: false },
    )) as { executed: boolean; code: string };
    expect(denied.executed).toBe(false);
    expect(denied.code).toBe('APPROVAL_REQUIRED');
    expect(approvingHook).not.toHaveBeenCalled();
    expect(tx.createSnapshot).not.toHaveBeenCalled();

    // Throwing approvalHook must fail closed instead of crashing or executing
    const throwingHook = vi.fn(async () => {
      throw new Error('Approval UI crashed at /Users/secret/ui.ts');
    });
    const toolsWithBadHook = createModelTools({ preflight, tx, approvalHook: throwingHook });
    const failedClosed = (await getTool(toolsWithBadHook, MODEL_TOOL_NAMES.APPLY_PLAN).execute({
      planId: 'plan-desktop-01',
    })) as { executed: boolean; code: string };
    expect(failedClosed.executed).toBe(false);
    expect(failedClosed.code).toBe('APPROVAL_REQUIRED');
    expect(tx.applyPlan).not.toHaveBeenCalled();
  });

  it('catches and sanitizes all exceptions across read and write tools without leaking stacks or paths (P1-8)', async () => {
    const { preflight, tx } = createFixture();
    const tools = createModelTools({ preflight, tx });

    // Invalid input throws SecurityValidationError -> caught and returned as structured error
    const badStatus = (await getTool(tools, MODEL_TOOL_NAMES.STATUS).execute({
      profile: '../escape',
    })) as { ok: boolean; code: string };
    expect(badStatus.ok).toBe(false);
    expect(badStatus.code).toBe('INVALID_IDENTIFIER');

    // Internal crash with secret path -> caught and sanitized
    vi.mocked(preflight.runPreflight).mockRejectedValueOnce(
      new Error('Crash reading /Users/alice/secret/key.pem\n    at internalFn (secret.ts:1:1)'),
    );
    const crashedPreflight = (await getTool(tools, MODEL_TOOL_NAMES.PREFLIGHT).execute({})) as {
      ok: boolean;
      code: string;
      message: string;
    };
    expect(crashedPreflight.ok).toBe(false);
    expect(crashedPreflight.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(crashedPreflight)).not.toContain('alice');
    expect(JSON.stringify(crashedPreflight)).not.toContain('internalFn');

    // Write tool internal crash -> executed: false, zero path leak
    vi.mocked(tx.createSnapshot).mockRejectedValueOnce(
      new Error('Disk error at C:\\Users\\secret\\snapshot.tmp'),
    );
    const crashedSnap = (await getTool(tools, MODEL_TOOL_NAMES.SNAPSHOT).execute(
      {},
      { approved: true },
    )) as { executed: boolean; ok: boolean; code: string };
    expect(crashedSnap.executed).toBe(false);
    expect(crashedSnap.ok).toBe(false);
    expect(crashedSnap.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(crashedSnap)).not.toContain('secret');
  });

  it('enforces P2-3 & P2-4 hardening: snapshot checks tx before approval and strips originalPath; rollback blocks profile mismatch and Desktop restoreHostBinary; registerModelTools rolls back partial registration', async () => {
    const { preflight, tx } = createFixture();

    // 1. Snapshot checks !deps.tx BEFORE calling approvalHook
    const hook = vi.fn(async () => true);
    const degradedTools = createModelTools({ approvalHook: hook });
    const degradedSnap = (await getTool(degradedTools, MODEL_TOOL_NAMES.SNAPSHOT).execute({})) as {
      executed: boolean;
      code: string;
    };
    expect(degradedSnap.executed).toBe(false);
    expect(degradedSnap.code).toBe('SERVICE_UNAVAILABLE');
    expect(hook).not.toHaveBeenCalled();

    // 2. Snapshot tool output omits files[].originalPath
    const tools = createModelTools({ preflight, tx });
    const createdSnap = (await getTool(tools, MODEL_TOOL_NAMES.SNAPSHOT).execute(
      {},
      { approved: true },
    )) as {
      executed: boolean;
      snapshot: { files: Array<Record<string, unknown>> };
    };
    expect(createdSnap.executed).toBe(true);
    expect(createdSnap.snapshot.files[0]?.originalPath).toBeUndefined();
    expect(JSON.stringify(createdSnap)).not.toContain('/Users/dev');

    // 3. Rollback blocks profile mismatch
    const mismatch = (await getTool(tools, MODEL_TOOL_NAMES.ROLLBACK).execute(
      { snapshotId: 'snap-20261226-01', profile: 'web' },
      { approved: true },
    )) as { executed: boolean; code: string };
    expect(mismatch.executed).toBe(false);
    expect(mismatch.code).toBe('PROFILE_MISMATCH');
    expect(tx.rollback).not.toHaveBeenCalled();

    // 4. Rollback blocks restoreHostBinary: true on Desktop distribution
    const desktopBinaryBlocked = (await getTool(tools, MODEL_TOOL_NAMES.ROLLBACK).execute(
      { snapshotId: 'snap-20261226-01', restoreHostBinary: true },
      { approved: true },
    )) as { executed: boolean; code: string };
    expect(desktopBinaryBlocked.executed).toBe(false);
    expect(desktopBinaryBlocked.code).toBe('DESKTOP_HOST_BINARY_PROTECTED');
    expect(tx.rollback).not.toHaveBeenCalled();

    // 5. Partial tool registration rolls back already-registered tools
    const rolledBack: string[] = [];
    let count = 0;
    expect(() =>
      registerModelTools(
        {
          registerTool(tool) {
            count += 1;
            if (count === 3) {
              throw new Error('Tool registration failure');
            }
            return () => rolledBack.push(tool.name);
          },
        },
        { preflight, tx },
      ),
    ).toThrow('Tool registration failure');
    expect(rolledBack).toHaveLength(2);
  });

  it('excludes already-quarantined plugins from PreflightToolCardPayload blockingPlugins/coUpgradePlugins/unknownPlugins and active counts', async () => {
    const { preflight, tx, report } = createFixture();
    const activeBlocking = report.plugins[0];
    if (!activeBlocking) {
      throw new Error('Expected active blocking fixture');
    }

    vi.mocked(preflight.runPreflight).mockResolvedValueOnce({
      ...report,
      plugins: [
        activeBlocking,
        {
          ...activeBlocking,
          id: 'already-quarantined-plugin',
          packageName: 'already-quarantined-plugin',
          displayName: 'Already Quarantined Plugin',
          enabled: false,
          quarantined: true,
          fiberState: 'disabled',
          risk: 'blocking',
        },
      ],
      counts: {
        total: 2,
        blocking: 1,
        coUpgradeAvailable: 0,
        unknown: 0,
        compatible: 0,
        quarantined: 1,
      },
    });

    const tools = createModelTools({ preflight, tx });
    const payload = (await getTool(tools, MODEL_TOOL_NAMES.PREFLIGHT).execute({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'desktop',
    })) as PreflightToolCardPayload;

    expect(payload.counts).toEqual({
      total: 2,
      blocking: 1,
      coUpgradeAvailable: 0,
      unknown: 0,
      compatible: 0,
      quarantined: 1,
    });
    expect(payload.blockingPlugins).toHaveLength(1);
    expect(payload.blockingPlugins[0]?.packageName).toBe('legacy-plugin');
    expect(
      payload.blockingPlugins.some((p) => p.packageName === 'already-quarantined-plugin'),
    ).toBe(false);
  });

  it('exposes updatablePluginsCount/updatablePlugins on update_helper_status and enforces fail-closed approval & compatibility guards on 7th tool update_helper_update_plugins', async () => {
    const { preflight, tx, report } = createFixture();
    const updatePluginsSpy = vi.fn(async (input) => ({
      success: true,
      profile: input.profile ?? 'desktop',
      snapshotId: 'snap-tool-1',
      updated: input.plugins.map((p: { packageName: string; targetVersion?: string }) => ({
        packageName: p.packageName,
        fromVersion: '1.0.0',
        toVersion: p.targetVersion ?? '1.3.0',
        source: 'npm' as const,
      })),
      skipped: [],
      failed: [],
      rolledBack: false,
      restartRecommended: true,
    }));
    tx.updatePlugins = updatePluginsSpy;

    const upToDateReport: PreflightReport = {
      ...report,
      targetDshVersion: report.env.dshVersion,
      plugins: [
        {
          id: 'daily-ok',
          packageName: 'daily-ok',
          displayName: 'Daily OK',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '1.3.0',
            latestVersion: '1.3.0',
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
          packageName: 'daily-pinned',
          displayName: 'Daily Pinned',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: true,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '1.5.0',
            latestVersion: '1.5.0',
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
          id: 'daily-incompat',
          packageName: 'daily-incompat',
          displayName: 'Daily Incompat',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0 <0.4.0',
          availableUpdate: {
            latestVersion: '2.0.0',
            source: 'npm',
            compatibleWithCurrentDsh: false,
            incompatibilityReason: 'v2.0.0 requires DSH >=0.5.0 (current DSH: 0.3.2).',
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
      counts: {
        total: 3,
        blocking: 0,
        coUpgradeAvailable: 0,
        unknown: 0,
        compatible: 3,
        quarantined: 0,
      },
    };
    vi.mocked(preflight.getLatestReleaseInfo).mockResolvedValue({
      version: report.env.dshVersion,
      channel: 'latest',
      offlineDegraded: false,
      checkedAt: '2026-12-27T05:00:00.000Z',
    });
    vi.mocked(preflight.runPreflight).mockResolvedValue(upToDateReport);

    const state = createHostRuntimeState();
    const tools = createModelTools({ preflight, tx, state });

    // 1. update_helper_status returns updatablePluginsCount & updatablePlugins even when DSH is up-to-date
    const statusRes = (await getTool(tools, MODEL_TOOL_NAMES.STATUS).execute({})) as {
      target: { isUpToDate: boolean };
      updatablePluginsCount: number;
      updatablePlugins: Array<{
        packageName: string;
        currentVersion: string;
        latestCompatibleVersion: string | null;
        latestVersion: string | null;
        compatibleWithCurrentDsh: boolean;
        incompatibilityReason?: string;
        pinned: boolean;
        source: string;
      }>;
    };
    expect(statusRes.target.isUpToDate).toBe(true);
    expect(statusRes.updatablePluginsCount).toBe(2);
    expect(statusRes.updatablePlugins).toHaveLength(3);
    expect(statusRes.updatablePlugins[2]?.compatibleWithCurrentDsh).toBe(false);
    expect(statusRes.updatablePlugins[2]?.incompatibilityReason).toContain('>=0.5.0');

    const updateTool = getTool(tools, MODEL_TOOL_NAMES.UPDATE_PLUGINS);

    // 1b. [P0-1] Schema & parameters must NEVER expose an AI-writable `approved` argument
    expect(
      Object.hasOwn(updateTool.inputSchema.properties as Record<string, unknown>, 'approved'),
    ).toBe(false);
    expect(Object.hasOwn(updateTool.parameters, 'approved')).toBe(false);

    // 2. Unapproved call fails closed with structured preview (fromVersion -> toVersion, skipped, snapshot notice)
    const previewRes = (await updateTool.execute({ all: true })) as {
      executed: boolean;
      requiresApproval: boolean;
      code: string;
      preview: {
        updates: Array<{ packageName: string; transition: string }>;
        skipped: Array<{ packageName: string; reason: string }>;
        snapshotProtectionNotice: string;
      };
    };
    expect(previewRes.executed).toBe(false);
    expect(previewRes.requiresApproval).toBe(true);
    expect(previewRes.code).toBe('APPROVAL_REQUIRED');
    expect(previewRes.preview.updates).toEqual([
      expect.objectContaining({ packageName: 'daily-ok', transition: '1.0.0 → 1.3.0' }),
    ]);
    expect(previewRes.preview.skipped.map((s) => s.packageName)).toEqual([
      'daily-pinned',
      'daily-incompat',
    ]);
    expect(previewRes.preview.snapshotProtectionNotice).toContain('snapshot');
    expect(updatePluginsSpy).not.toHaveBeenCalled();

    // 2b. [P0-1] AI self-approval bypass attempt ({ all: true, approved: true } in tool args without host approval) MUST be refused!
    const selfApproveAttempt = (await updateTool.execute({ all: true, approved: true })) as {
      executed: boolean;
      requiresApproval: boolean;
      code: string;
      preview: { updates: Array<{ packageName: string }> };
    };
    expect(selfApproveAttempt.executed).toBe(false);
    expect(selfApproveAttempt.requiresApproval).toBe(true);
    expect(selfApproveAttempt.code).toBe('APPROVAL_REQUIRED');
    expect(selfApproveAttempt.preview.updates).toHaveLength(1);
    expect(updatePluginsSpy).not.toHaveBeenCalled();

    // 3. Explicitly requesting incompatible plugin refuses with INCOMPATIBLE_PLUGIN_UPDATE
    const incompatRes = (await updateTool.execute(
      { plugins: ['daily-incompat'] },
      { approved: true },
    )) as { executed: boolean; code: string };
    expect(incompatRes.executed).toBe(false);
    expect(incompatRes.code).toBe('INCOMPATIBLE_PLUGIN_UPDATE');
    expect(updatePluginsSpy).not.toHaveBeenCalled();

    // 4. ONLY host-approved context ({ approved: true }) executes tx.updatePlugins and invalidates cached reports
    const execRes = (await updateTool.execute({ all: true }, { approved: true })) as {
      executed: boolean;
      result: { success: boolean; snapshotId: string };
    };
    expect(execRes.executed).toBe(true);
    expect(execRes.result.success).toBe(true);
    expect(execRes.result.snapshotId).toBe('snap-tool-1');
    expect(updatePluginsSpy).toHaveBeenCalledWith({
      profile: 'desktop',
      plugins: [{ packageName: 'daily-ok', targetVersion: '1.3.0', source: 'npm' }],
      createSnapshot: true,
      autoRollback: true,
      respectPinned: true,
      approvedByUser: true,
    });
    expect(state.getLatestReport('desktop')).toBeNull();

    // 5. [P0-1] Host approvalHook returning false fails closed; returning true executes
    const denyHook = vi.fn().mockResolvedValue(false);
    const denyTools = createModelTools({ preflight, tx, approvalHook: denyHook });
    const denyRes = (await getTool(denyTools, MODEL_TOOL_NAMES.UPDATE_PLUGINS).execute({
      all: true,
      approved: true,
    })) as { executed: boolean; code: string };
    expect(denyRes.executed).toBe(false);
    expect(denyRes.code).toBe('APPROVAL_REQUIRED');
    expect(denyHook).toHaveBeenCalledTimes(1);
    expect(updatePluginsSpy).toHaveBeenCalledTimes(1);

    const allowHook = vi.fn().mockResolvedValue(true);
    const allowTools = createModelTools({ preflight, tx, approvalHook: allowHook });
    const allowRes = (await getTool(allowTools, MODEL_TOOL_NAMES.UPDATE_PLUGINS).execute({
      all: true,
    })) as { executed: boolean; result: { success: boolean } };
    expect(allowRes.executed).toBe(true);
    expect(allowRes.result.success).toBe(true);
    expect(allowHook).toHaveBeenCalledTimes(1);
    expect(updatePluginsSpy).toHaveBeenCalledTimes(2);
  });

  it('[P1-3] forces online preflight refresh in update_helper_update_plugins when cached report is offlineDegraded', async () => {
    const { preflight, tx, report } = createFixture();
    const updatePluginsSpy = vi.fn();
    tx.updatePlugins = updatePluginsSpy;

    const dailyOkPlugin: PreflightReport['plugins'][number] = {
      id: 'daily-ok',
      packageName: 'daily-ok',
      displayName: 'Daily OK',
      source: 'npm',
      currentVersion: '1.0.0',
      enabled: true,
      pinned: false,
      quarantined: false,
      fiberState: 'active',
      risk: 'compatible',
      reasons: ['compatible'],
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
    };

    const offlineCachedReport: PreflightReport = {
      ...report,
      reportId: 'rpt-offline-cached',
      offlineDegraded: true,
      plugins: [dailyOkPlugin],
    };

    const freshOnlineReport: PreflightReport = {
      ...offlineCachedReport,
      reportId: 'rpt-online-fresh',
      offlineDegraded: false,
      plugins: [
        {
          ...dailyOkPlugin,
          availableUpdate: {
            latestCompatibleVersion: '1.4.0',
            latestVersion: '1.4.0',
            source: 'npm',
            compatibleWithCurrentDsh: true,
          },
        },
      ],
    };

    const state = createHostRuntimeState();
    state.recordReport(offlineCachedReport);
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce(freshOnlineReport);

    const tools = createModelTools({ preflight, tx, state });
    const updateTool = getTool(tools, MODEL_TOOL_NAMES.UPDATE_PLUGINS);

    // Must NOT return false NO_UPDATES_AVAILABLE from offline cache; must refresh online!
    const res = (await updateTool.execute({ all: true })) as {
      executed: boolean;
      code: string;
      preview: { updates: Array<{ packageName: string; toVersion: string }> };
    };
    expect(preflight.runPreflight).toHaveBeenCalledWith({
      profile: 'desktop',
      offline: false,
    });
    expect(res.executed).toBe(false);
    expect(res.code).toBe('APPROVAL_REQUIRED');
    expect(res.preview.updates).toEqual([
      expect.objectContaining({ packageName: 'daily-ok', toVersion: '1.4.0' }),
    ]);

    // If online refresh STILL returns offlineDegraded: true, fail closed with COMPATIBILITY_CHECK_UNAVAILABLE
    state.recordReport(offlineCachedReport);
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce(offlineCachedReport);
    const degradedRes = (await updateTool.execute({ all: true }, { approved: true })) as {
      executed: boolean;
      code: string;
    };
    expect(degradedRes.executed).toBe(false);
    expect(degradedRes.code).toBe('COMPATIBILITY_CHECK_UNAVAILABLE');
    expect(updatePluginsSpy).not.toHaveBeenCalled();
  });

  it('[v0.2.2] forwards per-plugin updated/failed/skipped details and readable partial-success summary in update_helper_update_plugins', async () => {
    const { preflight, tx, report } = createFixture();
    const updatePluginsSpy = vi.fn().mockResolvedValue({
      success: true,
      profile: 'desktop',
      snapshotId: 'snap-partial-tool',
      updated: [
        {
          packageName: 'daily-ok',
          fromVersion: '1.0.0',
          toVersion: '1.3.0',
          source: 'npm',
        },
      ],
      skipped: [],
      failed: [
        {
          packageName: 'daily-fail',
          error: 'ERR_PNPM_FETCH_404',
        },
      ],
      rolledBack: false,
      restartRecommended: true,
      error: 'daily-fail: ERR_PNPM_FETCH_404',
    });
    tx.updatePlugins = updatePluginsSpy;

    const partialReport: PreflightReport = {
      ...report,
      targetDshVersion: report.env.dshVersion,
      plugins: [
        {
          id: 'daily-ok',
          packageName: 'daily-ok',
          displayName: 'Daily OK',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '1.3.0',
            latestVersion: '1.3.0',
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
          id: 'daily-fail',
          packageName: 'daily-fail',
          displayName: 'Daily Fail',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '1.4.0',
            latestVersion: '1.4.0',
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
          id: 'daily-incompat',
          packageName: 'daily-incompat',
          displayName: 'Daily Incompat',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0 <0.4.0',
          availableUpdate: {
            latestVersion: '2.0.0',
            source: 'npm',
            compatibleWithCurrentDsh: false,
            incompatibilityReason: 'v2.0.0 requires DSH >=0.5.0.',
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

    const state = createHostRuntimeState();
    state.recordReport(partialReport);
    const tools = createModelTools({ preflight, tx, state });
    const updateTool = getTool(tools, MODEL_TOOL_NAMES.UPDATE_PLUGINS);

    const execRes = (await updateTool.execute(
      { plugins: ['daily-ok', 'daily-fail', 'daily-incompat'] },
      { approved: true },
    )) as {
      executed: boolean;
      partialSuccess: boolean;
      summary: string;
      updated: Array<{ packageName: string; toVersion: string }>;
      failed: Array<{ packageName: string; error: string }>;
      skipped: Array<{ packageName: string; reason: string }>;
      result: { success: boolean; failed: Array<{ packageName: string; error: string }> };
    };

    expect(execRes.executed).toBe(true);
    expect(execRes.partialSuccess).toBe(true);
    expect(execRes.updated).toEqual([
      expect.objectContaining({ packageName: 'daily-ok', toVersion: '1.3.0' }),
    ]);
    expect(execRes.failed).toEqual([
      { packageName: 'daily-fail', error: 'ERR_PNPM_FETCH_404' },
      { packageName: 'daily-incompat', error: 'v2.0.0 requires DSH >=0.5.0.' },
    ]);
    expect(execRes.result.success).toBe(true);
    expect(execRes.result.failed).toHaveLength(2);
    expect(execRes.summary).toContain('daily-ok');
    expect(execRes.summary).toContain('daily-fail');
    expect(execRes.summary).toContain('daily-incompat');
    expect(execRes.summary).toContain('snap-partial-tool');
  });
});
