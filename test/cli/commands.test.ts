import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, runCli } from '../../src/cli/bin.js';
import type { PreflightService, TransactionService } from '../../src/core/contracts.js';
import {
  CLI_EXIT_CODES,
  type DoctorReport,
  type HostEnvironmentInfo,
  type PreflightReport,
  type RollbackResult,
  type SnapshotManifest,
  type UpgradeExecutionState,
  type UpgradePlan,
} from '../../src/core/types.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-uh-cli-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createCaptureStreams() {
  let stdout = '';
  let stderr = '';
  return {
    streams: {
      stdout: {
        write(chunk: string) {
          stdout += chunk;
        },
      },
      stderr: {
        write(chunk: string) {
          stderr += chunk;
        },
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

function createFixture() {
  const env: HostEnvironmentInfo = {
    platform: 'linux',
    arch: 'x64',
    distribution: 'npm-global',
    dshVersion: '0.3.2',
    dshChannel: 'latest',
    installDir: '/usr/local/lib/node_modules/@deepseek-ai/dsh',
    dshHomeDir: '/tmp/dsh-home',
    activeProfile: 'web',
    profileDir: '/tmp/dsh-home/profiles/web',
    availableProfiles: ['web'],
    nodeRuntime: {
      executablePath: '/usr/bin/node',
      version: '22.15.0',
      source: 'system-path',
    },
    canSelfUpgradeHostBinary: true,
    detectedAt: '2026-12-26T05:00:00.000Z',
  };

  const compatibleReport: PreflightReport = {
    reportId: 'rep-ok-01',
    generatedAt: '2026-12-26T05:00:00.000Z',
    durationMs: 30,
    env,
    targetDshVersion: '0.4.0-alpha.1',
    isDowngrade: false,
    hostGates: [],
    hasHardHostBlocker: false,
    breakingChangesSummary: [],
    plugins: [
      {
        id: 'plugin-a',
        packageName: 'plugin-a',
        displayName: 'Plugin A',
        source: 'npm',
        currentVersion: '1.0.0',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'co-upgrade-available',
        reasons: ['Upgradable to 2.0.0'],
        evidenceBadges: ['engines.dsh'],
        declaredDshRange: '>=0.2.1 <0.4.0',
        coUpgradeCandidate: { version: '2.0.0', source: 'npm' },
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
      total: 1,
      blocking: 0,
      coUpgradeAvailable: 1,
      unknown: 0,
      compatible: 0,
      quarantined: 0,
    },
    catalogDegraded: false,
  };

  const snapshot: SnapshotManifest = {
    snapshotId: 'snap-cli-01',
    createdAt: '2026-12-26T05:00:00.000Z',
    trigger: 'auto-upgrade',
    profile: 'web',
    dshVersion: '0.3.2',
    distribution: 'npm-global',
    nodeVersion: '22.15.0',
    pluginCount: 1,
    enabledPlugins: ['plugin-a'],
    files: [],
    totalSizeBytes: 128,
  };

  const plan: UpgradePlan = {
    planId: 'plan-cli-01',
    reportId: 'rep-ok-01',
    createdAt: '2026-12-26T05:01:00.000Z',
    profile: 'web',
    track: 'cli-detached',
    fromDshVersion: '0.3.2',
    targetDshVersion: '0.4.0-alpha.1',
    isDowngrade: false,
    createSnapshot: true,
    autoRollback: true,
    actions: [
      {
        id: 'plugin-a',
        packageName: 'plugin-a',
        action: 'co-upgrade',
        currentVersion: '1.0.0',
        targetVersion: '2.0.0',
        source: 'npm',
      },
    ],
  };

  const committedState: UpgradeExecutionState = {
    executionId: 'exec-cli-01',
    planId: plan.planId,
    track: 'cli-detached',
    profile: 'web',
    fromDshVersion: '0.3.2',
    targetDshVersion: '0.4.0-alpha.1',
    phase: 'committed',
    progressPercent: 100,
    snapshotId: snapshot.snapshotId,
    steps: [
      {
        id: 'snapshot',
        title: 'Create Snapshot',
        status: 'completed',
      },
    ],
    startedAt: '2026-12-26T05:02:00.000Z',
    updatedAt: '2026-12-26T05:02:20.000Z',
  };

  const rollbackOk: RollbackResult = {
    success: true,
    snapshotId: snapshot.snapshotId,
    profile: 'web',
    restoredDshVersion: '0.3.2',
    restoredFiles: ['profile-package.json'],
    restoredPlugins: ['plugin-a'],
    hostDowngraded: true,
    warnings: [],
  };

  const healthyDoctor: DoctorReport = {
    checkedAt: '2026-12-26T05:00:00.000Z',
    profile: 'web',
    healthy: true,
    issues: [],
    detectedBakFiles: [],
    pendingPlanPresent: false,
    staleLockDetected: false,
  };

  const preflight: PreflightService = {
    detectEnvironment: vi.fn(async () => env),
    getLatestReleaseInfo: vi.fn(async () => ({
      version: '0.4.0-alpha.1',
      channel: 'alpha' as const,
      offlineDegraded: false,
      checkedAt: '2026-12-26T05:00:00.000Z',
    })),
    runPreflight: vi.fn(async () => compatibleReport),
    explainIssue: vi.fn(async () => ({
      found: false,
      title: 'None',
      summary: 'None',
      remediation: 'None',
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
    getSnapshot: vi.fn(async () => snapshot),
    createPlan: vi.fn(async () => plan),
    loadPlan: vi.fn(async (id) => (id === plan.planId ? plan : null)),
    applyPlan: vi.fn(async () => committedState),
    getExecutionState: vi.fn(async () => committedState),
    rollback: vi.fn(async () => rollbackOk),
    listQuarantined: vi.fn(async () => []),
    restoreQuarantined: vi.fn(async (input) => ({
      restored: input.all ? ['legacy-plugin'] : [...(input.packageNames ?? [])],
      failed: [],
    })),
    togglePlugin: vi.fn(async (i) => ({ packageName: i.packageName, enabled: i.enabled })),
    setPluginPinned: vi.fn(async (i) => ({ packageName: i.packageName, pinned: i.pinned })),
    getPreferences: vi.fn(async () => ({ pinnedPlugins: [] })),
    enterSafeMode: vi.fn(async () => ({ snapshot, disabledPlugins: ['plugin-a'] })),
    runDoctor: vi.fn(async () => healthyDoctor),
    checkPendingDesktopPlan: vi.fn(async () => null),
    resumePendingDesktopPlan: vi.fn(async () => null),
  };

  return { preflight, tx, compatibleReport, plan, snapshot, committedState, rollbackOk };
}

describe('CLI commands & all 6 exit codes (0/1/2/3/4/5)', () => {
  it('supports --version and --help with exit code 0', async () => {
    const cap1 = createCaptureStreams();
    expect(await main(['--version'], { streams: cap1.streams })).toBe(CLI_EXIT_CODES.OK);
    expect(cap1.getStdout()).toContain('dsh-update-helper 0.1.0');

    const cap2 = createCaptureStreams();
    expect(await runCli(['--help'], { streams: cap2.streams })).toBe(CLI_EXIT_CODES.OK);
    expect(cap2.getStdout()).toContain('restore-quarantined');
  });

  it('check returns exit code 0 when compatible and exit code 2 on blocking plugin or hard host blocker', async () => {
    const { preflight, tx, compatibleReport } = createFixture();

    // Compatible -> 0 (--json)
    const capOk = createCaptureStreams();
    const okCode = await runCli(
      ['check', '--target', '0.4.0-alpha.1', '--profile', 'web', '--json'],
      { preflight, tx, streams: capOk.streams },
    );
    expect(okCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(capOk.getStdout()).reportId).toBe('rep-ok-01');

    // Blocking plugin -> 2
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce({
      ...compatibleReport,
      counts: { ...compatibleReport.counts, blocking: 1 },
    });
    const capBlocked = createCaptureStreams();
    const blockedCode = await runCli(['check', '--target', '0.4.0-alpha.1'], {
      preflight,
      tx,
      streams: capBlocked.streams,
    });
    expect(blockedCode).toBe(CLI_EXIT_CODES.PREFLIGHT_BLOCKED);
    expect(capBlocked.getStdout()).toContain('BLOCKED');

    // Hard host blocker -> 2
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce({
      ...compatibleReport,
      hasHardHostBlocker: true,
      hostGates: [
        {
          code: 'WINDOWS_WORKSPACE_IN_INSTALL_DIR',
          severity: 'blocker',
          title: 'Workspace inside install dir',
          detail: 'Move workspace before upgrading.',
          remediation: 'Relocate project files.',
        },
      ],
    });
    const capHostBlocked = createCaptureStreams();
    const hostBlockedCode = await runCli(['check'], {
      preflight,
      tx,
      streams: capHostBlocked.streams,
    });
    expect(hostBlockedCode).toBe(CLI_EXIT_CODES.PREFLIGHT_BLOCKED);
  });

  it('plan writes UpgradePlan JSON to --out and apply executes from the saved file', async () => {
    const { preflight, tx } = createFixture();
    const dir = createTempDir();
    const planFile = path.join(dir, 'upgrade-plan.json');

    const capPlan = createCaptureStreams();
    const planCode = await runCli(
      ['plan', '--target', '0.4.0-alpha.1', '--profile', 'web', '--out', planFile],
      { preflight, tx, streams: capPlan.streams },
    );
    expect(planCode).toBe(CLI_EXIT_CODES.OK);
    expect(fs.existsSync(planFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(planFile, 'utf8')).planId).toBe('plan-cli-01');

    const capApply = createCaptureStreams();
    const applyCode = await runCli(
      ['apply', '--plan', planFile, '--wait-pid', '12345', '--auto-rollback'],
      { preflight, tx, streams: capApply.streams },
    );
    expect(applyCode).toBe(CLI_EXIT_CODES.OK);
    expect(tx.applyPlan).toHaveBeenCalledWith({
      planId: 'plan-cli-01',
      waitPid: 12345,
      autoRollback: true,
      approvedByUser: true,
    });
  });

  it('apply returns exit code 3 on concurrent lock conflict or wait-pid timeout', async () => {
    const { preflight, tx } = createFixture();

    vi.mocked(tx.applyPlan).mockRejectedValueOnce(
      Object.assign(new Error('Lockfile held by PID 9999'), { code: 'LOCK_CONFLICT' }),
    );
    const capLock = createCaptureStreams();
    expect(
      await runCli(['apply', '--plan', 'plan-cli-01'], { preflight, tx, streams: capLock.streams }),
    ).toBe(CLI_EXIT_CODES.LOCK_OR_TIMEOUT);

    vi.mocked(tx.applyPlan).mockRejectedValueOnce(
      Object.assign(new Error('Host exit wait-pid timed out after 15s'), {
        code: 'WAIT_PID_TIMEOUT',
      }),
    );
    const capTimeout = createCaptureStreams();
    expect(
      await runCli(['apply', '--plan', 'plan-cli-01', '--wait-pid', '42'], {
        preflight,
        tx,
        streams: capTimeout.streams,
      }),
    ).toBe(CLI_EXIT_CODES.LOCK_OR_TIMEOUT);
  });

  it('apply returns exit code 4 when upgrade fails and auto-rollback succeeds', async () => {
    const { preflight, tx, committedState } = createFixture();

    // Case A: tx.applyPlan directly reports phase: 'rolled-back'
    vi.mocked(tx.applyPlan).mockResolvedValueOnce({
      ...committedState,
      phase: 'rolled-back',
      error: 'Watchdog failed; restored snapshot snap-cli-01.',
    });
    const cap1 = createCaptureStreams();
    expect(
      await runCli(['apply', '--plan', 'plan-cli-01', '--auto-rollback'], {
        preflight,
        tx,
        streams: cap1.streams,
      }),
    ).toBe(CLI_EXIT_CODES.UPGRADE_FAILED_ROLLED_BACK);

    // Case B: tx.applyPlan reports phase: 'failed' with snapshotId and CLI triggers fallback rollback
    vi.mocked(tx.applyPlan).mockResolvedValueOnce({
      ...committedState,
      phase: 'failed',
      error: 'Host startup watchdog failed.',
    });
    const cap2 = createCaptureStreams();
    expect(
      await runCli(['apply', '--plan', 'plan-cli-01', '--auto-rollback'], {
        preflight,
        tx,
        streams: cap2.streams,
      }),
    ).toBe(CLI_EXIT_CODES.UPGRADE_FAILED_ROLLED_BACK);
    expect(tx.rollback).toHaveBeenCalledWith({
      snapshotId: 'snap-cli-01',
      profile: 'web',
      approvedByUser: true,
    });
  });

  it('apply returns exit code 5 with clear manual recovery guidance when both upgrade and rollback fail', async () => {
    const { preflight, tx, committedState, rollbackOk } = createFixture();

    vi.mocked(tx.applyPlan).mockResolvedValueOnce({
      ...committedState,
      phase: 'failed',
      error: 'Host startup crashed.',
    });
    vi.mocked(tx.rollback).mockResolvedValueOnce({
      ...rollbackOk,
      success: false,
      error: 'Snapshot checksum mismatch.',
    });

    const cap = createCaptureStreams();
    const code = await runCli(['apply', '--plan', 'plan-cli-01', '--auto-rollback'], {
      preflight,
      tx,
      streams: cap.streams,
      dshHomeDir: '/tmp/custom-dsh',
    });

    expect(code).toBe(CLI_EXIT_CODES.UPGRADE_FAILED_ROLLBACK_FAILED);
    expect(cap.getStderr()).toContain('MANUAL RECOVERY REQUIRED');
    expect(cap.getStderr()).toContain('dsh-update-helper doctor');
    expect(cap.getStderr()).toContain('dsh-update-helper rollback');
    expect(cap.getStderr()).toContain('dsh-update-helper safe-mode');
  });

  it('supports rollback, safe-mode, restore-quarantined, and doctor commands', async () => {
    const { preflight, tx } = createFixture();
    const dshHomeDir = createTempDir();

    const capRb = createCaptureStreams();
    expect(
      await runCli(['rollback', 'snap-cli-01', '--profile', 'web'], {
        preflight,
        tx,
        streams: capRb.streams,
      }),
    ).toBe(CLI_EXIT_CODES.OK);
    expect(tx.rollback).toHaveBeenCalledWith({
      snapshotId: 'snap-cli-01',
      profile: 'web',
      approvedByUser: true,
    });

    const capSafe = createCaptureStreams();
    expect(
      await runCli(['safe-mode', '--profile', 'web'], {
        preflight,
        tx,
        streams: capSafe.streams,
      }),
    ).toBe(CLI_EXIT_CODES.OK);
    expect(capSafe.getStdout()).toContain('Safe Mode Enabled');

    const capRestoreAll = createCaptureStreams();
    expect(
      await runCli(['restore-quarantined', '--profile', 'web', '--all'], {
        preflight,
        tx,
        streams: capRestoreAll.streams,
      }),
    ).toBe(CLI_EXIT_CODES.OK);

    const capRestorePkg = createCaptureStreams();
    expect(
      await runCli(
        ['restore-quarantined', '--profile', 'web', 'legacy-plugin', '--upgrade-first'],
        {
          preflight,
          tx,
          streams: capRestorePkg.streams,
        },
      ),
    ).toBe(CLI_EXIT_CODES.OK);
    expect(tx.restoreQuarantined).toHaveBeenCalledWith({
      profile: 'web',
      packageNames: ['legacy-plugin'],
      upgradeBeforeRestore: true,
    });

    const capDoctor = createCaptureStreams();
    expect(
      await runCli(['doctor', '--profile', 'web', '--fix'], {
        preflight,
        tx,
        dshHomeDir,
        streams: capDoctor.streams,
      }),
    ).toBe(CLI_EXIT_CODES.OK);
    expect(fs.existsSync(path.join(dshHomeDir, 'update-helper', 'rescue.sh'))).toBe(true);
    expect(fs.existsSync(path.join(dshHomeDir, 'update-helper', 'rescue.command'))).toBe(true);
    expect(fs.existsSync(path.join(dshHomeDir, 'update-helper', 'rescue.bat'))).toBe(true);
  });

  it('returns exit code 1 on validation errors, missing args, unknown commands, or unwired services', async () => {
    const { preflight, tx } = createFixture();
    const cases: Array<readonly string[]> = [
      ['unknown-cmd'],
      ['plan'], // missing --target
      ['plan', '--target', 'not-semver'],
      ['apply'], // missing --plan
      ['apply', '--plan', 'plan-cli-01', '--wait-pid', '-5'],
      ['restore-quarantined'], // neither --all nor pkg
      ['restore-quarantined', '--all', 'plugin-a'], // mutually exclusive
      ['restore-quarantined', '-evil-flag'],
      ['rollback', '../escape'],
    ];

    for (const argv of cases) {
      const cap = createCaptureStreams();
      expect(await runCli(argv, { preflight, tx, streams: cap.streams })).toBe(
        CLI_EXIT_CODES.RUNTIME_ERROR,
      );
    }

    // Unwired services -> exit code 1
    const capUnwired = createCaptureStreams();
    expect(await runCli(['check'], { streams: capUnwired.streams })).toBe(
      CLI_EXIT_CODES.RUNTIME_ERROR,
    );
  });
});
