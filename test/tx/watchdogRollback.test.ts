import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type HostEnvironmentInfo,
  resolveProfileControlFiles,
  resolveProfileDir,
  resolveSnapshotDir,
  resolveUpdateHelperPaths,
} from '../../src/core/index.js';
import { createTransactionService } from '../../src/tx/index.js';
import { quarantinePlugins } from '../../src/tx/quarantineStore.js';
import {
  type CommandRunner,
  enterSafeMode,
  executeRollback,
  runDoctor,
} from '../../src/tx/rollback.js';
import { createSnapshot } from '../../src/tx/snapshotStore.js';
import { runWatchdog } from '../../src/tx/watchdog.js';
import { listCordisPatchEntries } from '../../src/tx/yamlPatcher.js';

describe('tx/watchdog, tx/rollback, safe-mode, doctor & TransactionService', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-tx-wd-rb-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('runWatchdog waits through loading plugins, fails immediately on dead host PID or failed FiberState, and times out cleanly', async () => {
    // 1. Waits through loading -> active transition and succeeds.
    let attempt = 0;
    let clock = 0;
    const ok = await runWatchdog({
      hostPid: 5000,
      isPidAlive: () => true,
      timeoutMs: 20_000,
      pollIntervalMs: 1_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      httpProbe: async () => ({ ok: true, status: 200 }),
      getPluginInventory: async () => {
        attempt += 1;
        return [{ id: 'p1', state: attempt < 2 ? 'loading' : 'active' }];
      },
    });
    expect(ok.healthy).toBe(true);
    expect(ok.attempts).toBe(2);

    // 2. Host PID dies -> fails immediately without polling to timeout.
    const crashed = await runWatchdog({
      hostPid: 5001,
      isPidAlive: () => false,
      timeoutMs: 20_000,
    });
    expect(crashed.healthy).toBe(false);
    expect(crashed.reason).toBe('host-exited');
    expect(crashed.attempts).toBe(1);

    // 3. Plugin inventory reports `failed` FiberState -> fails immediately with failedPlugins list.
    const failedPlugin = await runWatchdog({
      hostPid: 5002,
      isPidAlive: () => true,
      pluginInventory: {
        listPlugins: async () => [
          { id: 'ok-plugin', state: 'active' },
          { id: 'bad-plugin', packageName: 'bad-plugin', state: 'failed' },
        ],
      },
    });
    expect(failedPlugin.healthy).toBe(false);
    expect(failedPlugin.reason).toBe('failed-plugins');
    expect(failedPlugin.failedPlugins).toEqual(['bad-plugin']);

    // 4. HTTP health probe stays 503 past timeout -> returns reason: 'timeout' with 503 detail.
    let t = 0;
    const timedOut = await runWatchdog({
      timeoutMs: 3_000,
      pollIntervalMs: 1_000,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      httpProbe: async () => ({ ok: false, status: 503 }),
    });
    expect(timedOut.healthy).toBe(false);
    expect(timedOut.reason).toBe('timeout');
    expect(timedOut.detail).toContain('503');
  });

  it('executeRollback verifies SHA-256, refuses tampered snapshots, restores control files without touching sessions/secrets, and handles .bak-*', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    const origPkg = JSON.stringify({ dependencies: { 'my-plugin': '1.0.0' } });
    const origYaml = '- insert:\n    - id: my-plugin\n      name: my-plugin\n';
    await fs.promises.writeFile(control.packageJson, origPkg, 'utf8');
    await fs.promises.writeFile(control.cordisPatch, origYaml, 'utf8');

    // User session & secret files that MUST NEVER be touched by rollback.
    const envPath = path.join(tmpDir, '.env');
    const sessionPath = path.join(tmpDir, 'sessions', 'keep.json');
    await fs.promises.writeFile(envPath, 'API_KEY=keep-secret\n', 'utf8');
    await fs.promises.mkdir(path.dirname(sessionPath), { recursive: true });
    await fs.promises.writeFile(sessionPath, '{"important":true}', 'utf8');

    const snap = await createSnapshot({
      dshHomeDir: tmpDir,
      profile: 'web',
      dshVersion: '0.3.2',
      distribution: 'npm-global',
    });

    // Mutate live control-plane files and plant an official fatal-recovery .bak-* file.
    await fs.promises.writeFile(control.packageJson, '{"dependencies":{}}', 'utf8');
    await fs.promises.writeFile(
      control.cordisPatch,
      '- update:\n    id: my-plugin\n    disabled: true\n',
      'utf8',
    );
    await fs.promises.writeFile(
      path.join(control.profileDir, 'cordis.patch.yml.bak-20260401T150000Z'),
      origYaml,
      'utf8',
    );
    await quarantinePlugins(tmpDir, 'web', [
      {
        packageName: 'my-plugin',
        previousVersion: '1.0.0',
        reason: 'test',
        targetDshVersion: '0.4.0-alpha.1',
      },
    ]);

    const runner: CommandRunner = vi.fn(async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));

    // Tamper snapshot file -> rollback MUST REFUSE and NOT overwrite live files!
    const snapPkgFile = path.join(
      resolveSnapshotDir(tmpDir, snap.snapshotId),
      'profile-package.json',
    );
    await fs.promises.writeFile(snapPkgFile, '{"dependencies":{"tampered":"9.9.9"}}', 'utf8');

    const tamperedRes = await executeRollback({
      dshHomeDir: tmpDir,
      profile: 'web',
      snapshotId: snap.snapshotId,
      commandRunner: runner,
      platform: 'linux',
    });
    expect(tamperedRes.success).toBe(false);
    expect(tamperedRes.error).toContain('integrity verification failed');
    expect(await fs.promises.readFile(control.packageJson, 'utf8')).toBe('{"dependencies":{}}');

    // Restore valid snapshot content -> rollback succeeds, clears post-snapshot quarantine, downgrades npm-global host, preserves .env & sessions.
    await fs.promises.writeFile(snapPkgFile, origPkg, 'utf8');
    const okRes = await executeRollback({
      dshHomeDir: tmpDir,
      profile: 'web',
      snapshotId: snap.snapshotId,
      restoreHostBinary: true,
      commandRunner: runner,
      platform: 'linux',
    });

    expect(okRes.success).toBe(true);
    expect(okRes.hostDowngraded).toBe(true);
    expect(okRes.warnings.some((w) => w.includes('cordis.patch.yml.bak-'))).toBe(true);
    expect(await fs.promises.readFile(control.packageJson, 'utf8')).toBe(origPkg);
    expect(await fs.promises.readFile(control.cordisPatch, 'utf8')).toBe(origYaml);
    expect(await fs.promises.readFile(envPath, 'utf8')).toBe('API_KEY=keep-secret\n');
    expect(await fs.promises.readFile(sessionPath, 'utf8')).toBe('{"important":true}');
  });

  it('enterSafeMode snapshots first and disables only non-core plugins, keeping core & dsh-update-helper intact', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({
        dependencies: {
          '@deepseek-ai/dsh-tools': '0.3.2',
          '@deepseek-ai/cordis': '4.0.0',
          'dsh-update-helper': '0.1.0',
          'community-plugin-a': '1.0.0',
          'community-plugin-b': '2.0.0',
        },
      }),
      'utf8',
    );
    await fs.promises.writeFile(
      control.cordisPatch,
      `- insert:
    - id: dsh-update-helper
      name: 'dsh-update-helper'
      disabled: !!js "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && !e.disabled)"
    - id: community-plugin-a
      name: community-plugin-a
`,
      'utf8',
    );

    const safeResult = await enterSafeMode({
      dshHomeDir: tmpDir,
      profile: 'desktop',
      dshVersion: '0.3.2',
      distribution: 'electron-desktop',
    });

    expect(safeResult.snapshot.trigger).toBe('safe-mode');
    expect(safeResult.disabledPlugins).toEqual(['community-plugin-a', 'community-plugin-b']);

    const patchedYaml = await fs.promises.readFile(control.cordisPatch, 'utf8');
    expect(patchedYaml).toContain('disabled: !!js');
    const entries = listCordisPatchEntries(patchedYaml);
    expect(entries.find((e) => e.name === 'dsh-update-helper')?.hasJsDisabledGuard).toBe(true);
    expect(entries.find((e) => e.name === 'community-plugin-a')?.disabled).toBe(true);
    expect(entries.find((e) => e.name === 'community-plugin-b')?.disabled).toBe(true);
  });

  it('runDoctor detects and fixes stale locks, official .bak-* files, and failed pending-plan.json', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    const helperPaths = resolveUpdateHelperPaths(tmpDir);
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.mkdir(helperPaths.rootDir, { recursive: true });

    // Plant zombie lockfile, official fatal-recovery .bak-*, and failed pending-plan.json.
    await fs.promises.writeFile(
      helperPaths.lockFile,
      JSON.stringify({
        pid: 999_999,
        startedAt: '2026-01-01T00:00:00Z',
        operation: 'old',
        profile: 'desktop',
      }),
      'utf8',
    );
    await fs.promises.writeFile(
      control.cordisPatch,
      '- insert:\n    - id: dsh-update-helper\n      name: dsh-update-helper\n',
      'utf8',
    );
    await fs.promises.writeFile(
      path.join(control.profileDir, 'cordis.patch.yml.bak-1710000000'),
      '- insert:\n    - id: recovered-plugin\n      name: recovered-plugin\n',
      'utf8',
    );
    await fs.promises.writeFile(
      helperPaths.pendingPlanFile,
      JSON.stringify({ status: 'failed', targetDshVersion: '0.4.0-alpha.1' }),
      'utf8',
    );

    const reportBefore = await runDoctor({
      dshHomeDir: tmpDir,
      profile: 'desktop',
      isPidAlive: () => false,
    });
    expect(reportBefore.healthy).toBe(false);
    expect(reportBefore.staleLockDetected).toBe(true);
    expect(reportBefore.pendingPlanPresent).toBe(true);
    expect(reportBefore.detectedBakFiles).toHaveLength(1);

    const reportFixed = await runDoctor({
      dshHomeDir: tmpDir,
      profile: 'desktop',
      fix: true,
      isPidAlive: () => false,
    });
    expect(reportFixed.healthy).toBe(true);
    expect(fs.existsSync(helperPaths.lockFile)).toBe(false);
    expect(fs.existsSync(helperPaths.pendingPlanFile)).toBe(false);
    const mergedYaml = await fs.promises.readFile(control.cordisPatch, 'utf8');
    expect(mergedYaml).toContain('recovered-plugin');
  });

  it('createTransactionService exposes the complete frozen TransactionService contract', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({ dependencies: { 'demo-plugin': '1.0.0' } }),
      'utf8',
    );
    await fs.promises.writeFile(
      control.cordisPatch,
      '- insert:\n    - id: demo-plugin\n      name: demo-plugin\n',
      'utf8',
    );

    let currentVersion = '0.3.2';
    const envResolver = (profile = 'web'): HostEnvironmentInfo => ({
      platform: 'linux',
      arch: 'x64',
      distribution: 'electron-desktop',
      dshVersion: currentVersion,
      dshChannel: 'latest',
      installDir: '/opt/dsh',
      dshHomeDir: tmpDir,
      activeProfile: profile,
      profileDir: resolveProfileDir(tmpDir, profile),
      availableProfiles: [profile],
      nodeRuntime: {
        executablePath: process.execPath,
        version: process.versions.node,
        source: 'current-process',
      },
      canSelfUpgradeHostBinary: false,
      detectedAt: '2026-04-01T00:00:00.000Z',
    });

    const service = createTransactionService({
      dshHomeDir: tmpDir,
      defaultProfile: 'web',
      getEnvironment: envResolver,
      platform: 'linux',
      commandRunner: async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }),
      watchdogProbe: {
        getPluginInventory: async () => [{ id: 'demo-plugin', state: 'active' }],
      },
    });

    // Pin preferences
    await service.setPluginPinned({ packageName: 'demo-plugin', pinned: true });
    expect((await service.getPreferences()).pinnedPlugins).toEqual(['demo-plugin']);
    await service.setPluginPinned({ packageName: 'demo-plugin', pinned: false });
    expect((await service.getPreferences()).pinnedPlugins).toEqual([]);

    // Manual snapshot & listing
    const snap = await service.createSnapshot({ profile: 'web', note: 'manual check' });
    expect((await service.listSnapshots({ profile: 'web' })).map((s) => s.snapshotId)).toContain(
      snap.snapshotId,
    );
    expect((await service.getSnapshot(snap.snapshotId))?.note).toBe('manual check');

    // Create & apply Desktop handoff plan (quarantines demo-plugin)
    const plan = await service.createPlan({
      reportId: 'rep-tx-1',
      profile: 'web',
      targetDshVersion: '0.4.0-alpha.1',
      actions: [
        {
          id: 'demo-plugin',
          packageName: 'demo-plugin',
          action: 'quarantine',
          currentVersion: '1.0.0',
          reason: 'Incompatible',
        },
      ],
    });
    expect((await service.loadPlan(plan.planId))?.planId).toBe(plan.planId);

    const handoff = await service.applyPlan({ planId: plan.planId, approvedByUser: true });
    expect(handoff.phase).toBe('awaiting-desktop-restart');
    expect((await service.checkPendingDesktopPlan())?.planId).toBe(plan.planId);
    expect(await service.listQuarantined({ profile: 'web' })).toHaveLength(1);

    // togglePlugin refuses enabling quarantined plugin without forceEnableQuarantined
    await expect(
      service.togglePlugin({ profile: 'web', packageName: 'demo-plugin', enabled: true }),
    ).rejects.toThrow(/currently quarantined/);

    // Force-enabling clears quarantine record and enables plugin
    const toggled = await service.togglePlugin({
      profile: 'web',
      packageName: 'demo-plugin',
      enabled: true,
      forceEnableQuarantined: true,
    });
    expect(toggled).toEqual({ packageName: 'demo-plugin', enabled: true });
    expect(await service.listQuarantined({ profile: 'web' })).toEqual([]);

    // Resume Desktop plan once version advances
    currentVersion = '0.4.0-alpha.1';
    const resumed = await service.resumePendingDesktopPlan();
    expect(resumed?.phase).toBe('committed');
    expect((await service.getExecutionState())?.phase).toBe('committed');

    // Rollback & doctor
    const rb = await service.rollback({ snapshotId: snap.snapshotId, profile: 'web' });
    expect(rb.success).toBe(true);

    const doctor = await service.runDoctor({ profile: 'web' });
    expect(doctor.healthy).toBe(true);
  });

  it('[P0-6] standalone executeRollback cleans up same-profile pending-plan.json and converges active execution-state.json', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({ name: 'desktop-profile', dependencies: { 'demo-plugin': '1.0.0' } }),
      'utf8',
    );
    await fs.promises.writeFile(
      control.cordisPatch,
      '- insert:\n    - id: demo-plugin\n      name: demo-plugin\n',
      'utf8',
    );

    const snap = await createSnapshot({
      dshHomeDir: tmpDir,
      profile: 'desktop',
      trigger: 'manual',
      dshVersion: '0.3.2',
      distribution: 'electron-desktop',
    });

    const helperPaths = resolveUpdateHelperPaths(tmpDir);
    await fs.promises.writeFile(
      helperPaths.pendingPlanFile,
      JSON.stringify({
        planId: 'plan-stale-1',
        snapshotId: snap.snapshotId,
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
        profile: 'desktop',
        fromDshVersion: '0.3.2',
        targetDshVersion: '0.4.0-rc.2',
        coUpgradePlugins: [],
        quarantinedPlugins: [],
        status: 'awaiting-desktop-restart',
      }),
      'utf8',
    );
    await fs.promises.writeFile(
      helperPaths.executionStateFile,
      JSON.stringify({
        executionId: 'exec-stale-1',
        planId: 'plan-stale-1',
        track: 'electron-desktop',
        profile: 'desktop',
        fromDshVersion: '0.3.2',
        targetDshVersion: '0.4.0-rc.2',
        phase: 'awaiting-desktop-restart',
        progressPercent: 55,
        snapshotId: snap.snapshotId,
        steps: [],
        startedAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
      }),
      'utf8',
    );

    const rb = await executeRollback({
      dshHomeDir: tmpDir,
      profile: 'desktop',
      snapshotId: snap.snapshotId,
      restoreDependencies: false,
      skipPreRollbackSnapshot: true,
    });
    expect(rb.success).toBe(true);
    expect(fs.existsSync(helperPaths.pendingPlanFile)).toBe(false);

    const execState = JSON.parse(
      await fs.promises.readFile(helperPaths.executionStateFile, 'utf8'),
    );
    expect(execState.phase).toBe('rolled-back');
    expect(execState.finishedAt).toBeTruthy();
  });

  it('[P0-4] TransactionService.restoreQuarantined upgrades GitHub and npm quarantined plugins with pre-upgrade snapshot', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({
        name: 'desktop-profile',
        dependencies: {
          'gh-quar-plugin': 'github:Alice/Gh-Quar#v1.0.0',
          'npm-quar-plugin': '^1.0.0',
        },
      }),
      'utf8',
    );
    await fs.promises.writeFile(control.pnpmLock, 'lockfileVersion: 9.0\n', 'utf8');
    await fs.promises.writeFile(
      control.cordisPatch,
      '- insert:\n    - id: gh-quar-plugin\n      name: gh-quar-plugin\n    - id: npm-quar-plugin\n      name: npm-quar-plugin\n',
      'utf8',
    );

    await quarantinePlugins(tmpDir, 'desktop', [
      {
        id: 'gh-quar-plugin',
        packageName: 'gh-quar-plugin',
        previousVersion: '1.0.0',
        previousEnabled: true,
        reason: 'Incompatible',
        targetDshVersion: '0.4.0-rc.2',
      },
      {
        id: 'npm-quar-plugin',
        packageName: 'npm-quar-plugin',
        previousVersion: '1.0.0',
        previousEnabled: true,
        reason: 'Incompatible',
        targetDshVersion: '0.4.0-rc.2',
      },
    ]);

    const installedSpecs: string[] = [];
    const runner: CommandRunner = vi.fn(async (_bin, args) => {
      const spec = args[args.length - 1];
      if (spec) installedSpecs.push(spec);
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    });

    const service = createTransactionService({
      dshHomeDir: tmpDir,
      platform: 'linux',
      commandRunner: runner,
      getEnvironment: async (): Promise<HostEnvironmentInfo> => ({
        platform: 'linux',
        arch: 'x64',
        distribution: 'electron-desktop',
        dshVersion: '0.4.0-rc.2',
        dshChannel: 'next',
        installDir: '/opt/dsh',
        dshHomeDir: tmpDir,
        activeProfile: 'desktop',
        profileDir: resolveProfileDir(tmpDir, 'desktop'),
        availableProfiles: ['desktop'],
        nodeRuntime: {
          executablePath: process.execPath,
          version: process.versions.node,
          source: 'desktop-bundled',
        },
        canSelfUpgradeHostBinary: false,
        detectedAt: '2026-04-01T00:00:00.000Z',
      }),
    });

    expect(await service.listSnapshots({ profile: 'desktop' })).toHaveLength(0);

    const res = await service.restoreQuarantined({
      profile: 'desktop',
      packageNames: ['gh-quar-plugin', 'npm-quar-plugin'],
      upgradeBeforeRestore: true,
      upgradeTargets: {
        'gh-quar-plugin': {
          source: 'github',
          targetVersion: '2.0.0',
          githubSpec: 'github:Alice/Gh-Quar#v2.0.0',
        },
        'npm-quar-plugin': {
          source: 'npm',
          targetVersion: '2.1.0',
        },
      },
    });

    expect(res.failed).toEqual([]);
    expect(res.restored).toEqual(['gh-quar-plugin', 'npm-quar-plugin']);
    expect(installedSpecs).toEqual(['github:Alice/Gh-Quar#v2.0.0', 'npm-quar-plugin@2.1.0']);
    // Automatic pre-upgrade safety snapshot was created once before upgrading
    expect(await service.listSnapshots({ profile: 'desktop' })).toHaveLength(1);
    expect(await service.listQuarantined({ profile: 'desktop' })).toEqual([]);
  });

  it('[Round2 P0-1, P1-1, P2-1] refuses blind npm @latest and unpinned GitHub upgrades in restoreQuarantined, guards snapshot creation failure, and applies fallback quarantine names in rollback', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({
        name: 'desktop-profile',
        dependencies: {
          'gh-no-target': 'github:Alice/Gh-No-Target#v1.0.0',
          'npm-no-target': '^1.0.0',
        },
      }),
      'utf8',
    );
    await fs.promises.writeFile(control.pnpmLock, 'lockfileVersion: 9.0\n', 'utf8');
    await fs.promises.writeFile(
      control.cordisPatch,
      '- insert:\n    - id: gh-no-target\n      name: gh-no-target\n    - id: npm-no-target\n      name: npm-no-target\n',
      'utf8',
    );

    const preSnap = await createSnapshot({
      dshHomeDir: tmpDir,
      profile: 'desktop',
      trigger: 'manual',
      dshVersion: '0.3.2',
      distribution: 'electron-desktop',
    });

    await quarantinePlugins(tmpDir, 'desktop', [
      {
        id: 'gh-no-target',
        packageName: 'gh-no-target',
        previousVersion: '1.0.0',
        previousEnabled: true,
        reason: 'Incompatible',
        targetDshVersion: '0.4.0-rc.2',
      },
      {
        id: 'npm-no-target',
        packageName: 'npm-no-target',
        previousVersion: '1.0.0',
        previousEnabled: true,
        reason: 'Incompatible',
        targetDshVersion: '0.4.0-rc.2',
      },
    ]);

    const runner: CommandRunner = vi.fn(async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));
    const service = createTransactionService({
      dshHomeDir: tmpDir,
      platform: 'linux',
      commandRunner: runner,
      getEnvironment: async (): Promise<HostEnvironmentInfo> => ({
        platform: 'linux',
        arch: 'x64',
        distribution: 'electron-desktop',
        dshVersion: '0.4.0-rc.2',
        dshChannel: 'next',
        installDir: '/opt/dsh',
        dshHomeDir: tmpDir,
        activeProfile: 'desktop',
        profileDir: resolveProfileDir(tmpDir, 'desktop'),
        availableProfiles: ['desktop'],
        nodeRuntime: {
          executablePath: process.execPath,
          version: process.versions.node,
          source: 'desktop-bundled',
        },
        canSelfUpgradeHostBinary: false,
        detectedAt: '2026-04-01T00:00:00.000Z',
      }),
    });

    // 1. [P0-1]: Direct restoreQuarantined({ upgradeBeforeRestore: true }) with NO version target MUST refuse both npm & GitHub blind upgrades
    const blindRes = await service.restoreQuarantined({
      profile: 'desktop',
      packageNames: ['npm-no-target', 'gh-no-target'],
      upgradeBeforeRestore: true,
    });
    expect(blindRes.restored).toEqual([]);
    expect(blindRes.failed).toHaveLength(2);
    expect(blindRes.failed[0]?.error).toContain('verified target version');
    expect(blindRes.failed[1]?.error).toContain('verified target version');
    expect(runner).not.toHaveBeenCalled();
    expect(await service.listQuarantined({ profile: 'desktop' })).toHaveLength(2);

    // 1b. [P0-1]: Explicit unpinned github:owner/repo (without #ref) is also rejected
    const unpinnedGhRes = await service.restoreQuarantined({
      profile: 'desktop',
      packageNames: ['gh-no-target'],
      upgradeBeforeRestore: true,
      upgradeTargets: {
        'gh-no-target': {
          source: 'github',
          githubSpec: 'github:Alice/Gh-No-Target',
        },
      },
    });
    expect(unpinnedGhRes.restored).toEqual([]);
    expect(unpinnedGhRes.failed).toHaveLength(1);
    expect(unpinnedGhRes.failed[0]?.error).toContain('#ref');
    expect(runner).not.toHaveBeenCalled();

    // 2. [P1-1]: If createSnapshot fails (e.g., in-root symlink rejected by O_NOFOLLOW inside createSnapshot), NEVER proceed on subsequent items in batch
    const inProfileTarget = path.join(control.profileDir, 'in-profile-cordis.yml');
    await fs.promises.writeFile(inProfileTarget, '- insert: []\n', 'utf8');
    const origCordis = await fs.promises.readFile(control.cordisPatch, 'utf8');
    await fs.promises.unlink(control.cordisPatch);
    let symlinkCreated = false;
    try {
      await fs.promises.symlink(inProfileTarget, control.cordisPatch);
      symlinkCreated = true;
    } catch {
      await fs.promises.writeFile(control.cordisPatch, origCordis, 'utf8');
    }
    if (symlinkCreated) {
      const snapFailRes = await service.restoreQuarantined({
        profile: 'desktop',
        packageNames: ['npm-no-target', 'gh-no-target'],
        upgradeBeforeRestore: true,
        upgradeTargets: {
          'npm-no-target': { source: 'npm', targetVersion: '2.0.0' },
          'gh-no-target': {
            source: 'github',
            targetVersion: '2.0.0',
            githubSpec: 'github:Alice/Gh-No-Target#v2.0.0',
          },
        },
      });
      // Both plugins MUST fail because preUpgradeSnapshotCreated was NOT flipped to true after failure!
      expect(snapFailRes.restored).toEqual([]);
      expect(snapFailRes.failed).toHaveLength(2);
      expect(runner).not.toHaveBeenCalled();
      // Restore normal cordis.patch.yml for step 3
      await fs.promises.unlink(control.cordisPatch);
      await fs.promises.writeFile(control.cordisPatch, origCordis, 'utf8');
    }

    // 3. [P2-1]: Even if quarantine/desktop.json is missing/corrupt, preserveQuarantine + preservedQuarantinePackageNames still re-applies cordis.patch.yml quarantine overrides
    const helperPaths = resolveUpdateHelperPaths(tmpDir);
    await fs.promises.writeFile(
      path.join(helperPaths.quarantineDir, 'desktop.json'),
      '{corrupt-json',
      'utf8',
    );
    const rb = await executeRollback({
      dshHomeDir: tmpDir,
      profile: 'desktop',
      snapshotId: preSnap.snapshotId,
      restoreDependencies: false,
      skipPreRollbackSnapshot: true,
      preserveQuarantine: true,
      preservedQuarantinePackageNames: ['gh-no-target'],
    });
    expect(rb.success).toBe(true);
    expect(rb.warnings.some((w) => w.includes('fallback package(s)'))).toBe(true);
    const rolledCordis = await fs.promises.readFile(control.cordisPatch, 'utf8');
    expect(rolledCordis).toContain('dsh-update-helper:quarantine:gh-no-target');
    expect(rolledCordis).toContain('disabled: true');
  });
});
