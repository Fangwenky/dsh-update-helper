import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type HostEnvironmentInfo,
  resolveProfileControlFiles,
  resolveProfileDir,
  resolveUpdateHelperPaths,
} from '../../src/core/index.js';
import { createUpgradePlan, readExecutionState } from '../../src/tx/cliSupervisor.js';
import {
  cancelPendingDesktopHandoff,
  checkPendingDesktopPlan,
  executeDesktopHandoff,
  hasDesktopVersionProgressed,
  resumePendingDesktopPlan,
} from '../../src/tx/desktopHandoff.js';
import { listQuarantined } from '../../src/tx/quarantineStore.js';
import { type CommandRunner, TransactionServiceError } from '../../src/tx/rollback.js';

function makeDesktopEnv(dshHomeDir: string, dshVersion = '0.3.2'): HostEnvironmentInfo {
  return {
    platform: 'darwin',
    arch: 'arm64',
    distribution: 'electron-desktop',
    dshVersion,
    dshChannel: 'latest',
    installDir: '/Applications/DeepSeek Harness.app',
    dshHomeDir,
    activeProfile: 'desktop',
    profileDir: resolveProfileDir(dshHomeDir, 'desktop'),
    availableProfiles: ['desktop'],
    nodeRuntime: {
      executablePath: process.execPath,
      version: process.versions.node,
      source: 'desktop-bundled',
    },
    canSelfUpgradeHostBinary: false,
    detectedAt: '2026-04-01T00:00:00.000Z',
  };
}

describe('tx/desktopHandoff', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-tx-desktop-'));
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({
        name: 'dsh-desktop-profile',
        dependencies: {
          'co-upgrade-plugin': '1.0.0',
          'blocking-plugin': '0.9.0',
        },
      }),
      'utf8',
    );
    await fs.promises.writeFile(control.pnpmLock, 'lockfileVersion: 9.0\n', 'utf8');
    await fs.promises.writeFile(
      control.cordisPatch,
      '- insert:\n    - id: blocking-plugin\n      name: blocking-plugin\n      config:\n        keepMe: true\n',
      'utf8',
    );
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('writes snapshot, pre-quarantines blocking plugins, persists pending-plan.json, and resumes cleanly after Desktop updates', async () => {
    const env = makeDesktopEnv(tmpDir, '0.3.2');
    const plan = await createUpgradePlan(
      tmpDir,
      {
        reportId: 'rep-desktop-1',
        profile: 'desktop',
        targetDshVersion: '0.4.0-alpha.1',
        actions: [
          {
            id: 'blocking-plugin',
            packageName: 'blocking-plugin',
            action: 'quarantine',
            currentVersion: '0.9.0',
            reason: 'Incompatible with 0.4',
          },
          {
            id: 'co-upgrade-plugin',
            packageName: 'co-upgrade-plugin',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: '2.1.0',
            source: 'npm',
          },
        ],
      },
      env,
    );
    expect(plan.track).toBe('electron-desktop');

    // Handoff stage: MUST NOT modify any Electron app binary.
    const handoffState = await executeDesktopHandoff({
      dshHomeDir: tmpDir,
      plan,
      env,
    });

    expect(handoffState.phase).toBe('awaiting-desktop-restart');
    expect(handoffState.currentStepId).toBe('host-upgrade');
    expect(handoffState.snapshotId).toBeTruthy();
    expect(handoffState.currentLogLine).toContain('long connections');
    expect(handoffState.currentLogLine).toContain('official Desktop updater');
    const coUpgradeStep = handoffState.steps.find((s) => s.id === 'co-upgrade');
    expect(coUpgradeStep?.status).toBe('pending');
    expect(coUpgradeStep?.summary).toContain('no manual action needed');
    expect(handoffState.steps.find((s) => s.id === 'host-upgrade')?.status).toBe('waiting-user');
    expect(handoffState.steps.filter((s) => s.status === 'waiting-user')).toHaveLength(1);

    // Blocking plugin is pre-quarantined and pending-plan.json is written.
    const quarantined = await listQuarantined(tmpDir, 'desktop');
    expect(quarantined.map((q) => q.packageName)).toEqual(['blocking-plugin']);

    const pending = await checkPendingDesktopPlan(tmpDir);
    expect(pending).not.toBeNull();
    expect(pending?.status).toBe('awaiting-desktop-restart');
    expect(pending?.coUpgradePlugins).toHaveLength(1);
    expect(pending?.quarantinedPlugins).toEqual(['blocking-plugin']);

    // If user restarts BEFORE Desktop updated (still 0.3.2), resume returns null & preserves pending-plan.json.
    const premature = await resumePendingDesktopPlan({
      dshHomeDir: tmpDir,
      currentDshVersion: '0.3.2',
    });
    expect(premature).toBeNull();
    expect(await checkPendingDesktopPlan(tmpDir)).not.toBeNull();

    // Now Desktop boots on 0.4.0-alpha.1 -> resume runs co-upgrades + watchdog and deletes pending-plan.json!
    const runner: CommandRunner = vi.fn(async () => ({
      stdout: 'installed',
      stderr: '',
      exitCode: 0,
    }));
    const resumed = await resumePendingDesktopPlan({
      dshHomeDir: tmpDir,
      currentDshVersion: '0.4.0-alpha.1',
      platform: 'darwin',
      commandRunner: runner,
      watchdogProbe: {
        getPluginInventory: async () => [{ id: 'co-upgrade-plugin', state: 'active' }],
      },
    });

    expect(resumed).not.toBeNull();
    expect(resumed?.phase).toBe('committed');
    expect(resumed?.progressPercent).toBe(100);
    expect(runner).toHaveBeenCalledTimes(1);
    const [calledBin, calledArgs] = (runner as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      readonly string[],
    ];
    expect(calledBin).not.toMatch(/\.(?:cmd|bat)$/i);
    expect(calledArgs.slice(-2)).toEqual(['add', 'co-upgrade-plugin@2.1.0']);
    expect(await checkPendingDesktopPlan(tmpDir)).toBeNull();
    expect(fs.existsSync(resolveUpdateHelperPaths(tmpDir).pendingPlanFile)).toBe(false);
    expect((await readExecutionState(tmpDir))?.phase).toBe('committed');
  });

  it('rolls back control-plane (never Desktop binary) when resumed co-upgrade or post-boot watchdog fails', async () => {
    const env = makeDesktopEnv(tmpDir, '0.3.2');
    const plan = await createUpgradePlan(
      tmpDir,
      {
        reportId: 'rep-desktop-2',
        profile: 'desktop',
        targetDshVersion: '0.4.0-alpha.1',
        actions: [
          {
            id: 'co-upgrade-plugin',
            packageName: 'co-upgrade-plugin',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: '2.1.0',
          },
        ],
      },
      env,
    );

    await executeDesktopHandoff({ dshHomeDir: tmpDir, plan, env });

    const calls: string[][] = [];
    const runner: CommandRunner = async (bin, args) => {
      calls.push([bin, ...args]);
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    };

    // Post-boot watchdog detects failed plugin in pluginInventory -> triggers auto-rollback!
    const resumed = await resumePendingDesktopPlan({
      dshHomeDir: tmpDir,
      currentDshVersion: '0.4.0-alpha.1',
      platform: 'darwin',
      commandRunner: runner,
      watchdogProbe: {
        getPluginInventory: async () => [
          { id: 'co-upgrade-plugin', packageName: 'co-upgrade-plugin', state: 'failed' },
        ],
      },
    });

    expect(resumed?.phase).toBe('rolled-back');
    expect(resumed?.failedPlugins).toEqual(['co-upgrade-plugin']);
    // Must NEVER attempt global `@deepseek-ai/dsh` install/downgrade on Desktop!
    expect(calls.some((cmd) => cmd.some((arg) => arg.includes('@deepseek-ai/dsh')))).toBe(false);
    expect(await checkPendingDesktopPlan(tmpDir)).toBeNull();
  });

  it('hasDesktopVersionProgressed handles exact match, upgrade progression, and downgrade progression', () => {
    expect(hasDesktopVersionProgressed('0.4.0-alpha.1', '0.3.2', '0.4.0-alpha.1')).toBe(true);
    expect(hasDesktopVersionProgressed('0.4.0', '0.3.2', '0.4.0-alpha.1')).toBe(true);
    expect(hasDesktopVersionProgressed('0.3.2', '0.3.2', '0.4.0-alpha.1')).toBe(false);
    expect(hasDesktopVersionProgressed('0.3.1', '0.4.0', '0.3.2')).toBe(true);
  });

  it('[P0-3] preserves quarantine markers and records for incompatible plugins when Desktop first-boot resume fails and auto-rolls back', async () => {
    const env = makeDesktopEnv(tmpDir, '0.3.2');
    const plan = await createUpgradePlan(
      tmpDir,
      {
        reportId: 'rep-desktop-p0-3',
        profile: 'desktop',
        targetDshVersion: '0.4.0-rc.2',
        actions: [
          {
            id: 'blocking-plugin',
            packageName: 'blocking-plugin',
            action: 'quarantine',
            currentVersion: '0.9.0',
            reason: 'Incompatible with 0.4.0-rc.2',
          },
          {
            id: 'co-upgrade-plugin',
            packageName: 'co-upgrade-plugin',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: '2.1.0',
            source: 'npm',
          },
        ],
      },
      env,
    );

    const handoff = await executeDesktopHandoff({ dshHomeDir: tmpDir, plan, env });
    expect(handoff.phase).toBe('awaiting-desktop-restart');
    expect((await listQuarantined(tmpDir, 'desktop')).map((r) => r.packageName)).toEqual([
      'blocking-plugin',
    ]);

    // Simulate failed co-upgrade on first boot of upgraded Desktop v0.4.0-rc.2
    const failingRunner: CommandRunner = vi.fn(async (_bin, args) => {
      if (args.includes('add')) {
        return { stdout: '', stderr: 'E404 registry failure', exitCode: 1 };
      }
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    });

    const resumed = await resumePendingDesktopPlan({
      dshHomeDir: tmpDir,
      currentDshVersion: '0.4.0-rc.2',
      platform: 'darwin',
      commandRunner: failingRunner,
    });

    expect(resumed?.phase).toBe('rolled-back');
    expect(resumed?.currentLogLine).toContain('Preserved quarantine');
    expect(await checkPendingDesktopPlan(tmpDir)).toBeNull();

    // Critical P0-3 invariant: blocking-plugin MUST stay quarantined in BOTH quarantine store AND cordis.patch.yml!
    const stillQuarantined = await listQuarantined(tmpDir, 'desktop');
    expect(stillQuarantined.map((r) => r.packageName)).toEqual(['blocking-plugin']);

    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    const cordisYaml = await fs.promises.readFile(control.cordisPatch, 'utf8');
    expect(cordisYaml).toContain('dsh-update-helper:quarantine:blocking-plugin');
    expect(cordisYaml).toContain('disabled: true');
  });

  it('[P0-6] cancelPendingDesktopHandoff rolls back pre-handoff snapshot, unquarantines plugins, clears pending-plan.json, and converges execution-state.json', async () => {
    const env = makeDesktopEnv(tmpDir, '0.3.2');
    const plan = await createUpgradePlan(
      tmpDir,
      {
        reportId: 'rep-desktop-cancel',
        profile: 'desktop',
        targetDshVersion: '0.4.0-rc.2',
        actions: [
          {
            id: 'blocking-plugin',
            packageName: 'blocking-plugin',
            action: 'quarantine',
            currentVersion: '0.9.0',
            reason: 'Incompatible',
          },
        ],
      },
      env,
    );

    const handoff = await executeDesktopHandoff({ dshHomeDir: tmpDir, plan, env });
    expect(handoff.phase).toBe('awaiting-desktop-restart');
    expect(await listQuarantined(tmpDir, 'desktop')).toHaveLength(1);

    const cancelResult = await cancelPendingDesktopHandoff({
      dshHomeDir: tmpDir,
      profile: 'desktop',
    });

    expect(cancelResult.cancelled).toBe(true);
    expect(cancelResult.planId).toBe(plan.planId);
    expect(cancelResult.profile).toBe('desktop');
    expect(cancelResult.restoredFromSnapshot).toBe(true);

    // Pre-quarantined plugin restored, pending-plan removed, execution state converged to rolled-back
    expect(await listQuarantined(tmpDir, 'desktop')).toEqual([]);
    expect(await checkPendingDesktopPlan(tmpDir)).toBeNull();
    expect((await readExecutionState(tmpDir))?.phase).toBe('rolled-back');

    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    const cordisYaml = await fs.promises.readFile(control.cordisPatch, 'utf8');
    expect(cordisYaml).not.toContain('dsh-update-helper:quarantine:blocking-plugin');

    // Second cancel throws PENDING_PLAN_NOT_FOUND
    await expect(
      cancelPendingDesktopHandoff({ dshHomeDir: tmpDir, profile: 'desktop' }),
    ).rejects.toThrow(TransactionServiceError);
    await expect(
      cancelPendingDesktopHandoff({ dshHomeDir: tmpDir, profile: 'desktop' }),
    ).rejects.toMatchObject({ code: 'PENDING_PLAN_NOT_FOUND' });

    // Non-awaiting pending plan throws PENDING_PLAN_NOT_CANCELLABLE
    const helperPaths = resolveUpdateHelperPaths(tmpDir);
    await fs.promises.writeFile(
      helperPaths.pendingPlanFile,
      JSON.stringify({
        planId: 'plan-resuming',
        snapshotId: handoff.snapshotId,
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
        profile: 'desktop',
        fromDshVersion: '0.3.2',
        targetDshVersion: '0.4.0-rc.2',
        coUpgradePlugins: [],
        quarantinedPlugins: [],
        status: 'resuming',
      }),
      'utf8',
    );
    await expect(
      cancelPendingDesktopHandoff({ dshHomeDir: tmpDir, profile: 'desktop' }),
    ).rejects.toMatchObject({ code: 'PENDING_PLAN_NOT_CANCELLABLE' });
  });
});
