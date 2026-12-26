import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type HostEnvironmentInfo,
  resolveProfileControlFiles,
  resolveProfileDir,
  resolveQuarantineFile,
  resolveUpdateHelperPaths,
} from '../../src/core/index.js';
import {
  createUpgradePlan,
  executeCliUpgrade,
  readExecutionState,
  runTransactionalPluginCoUpgrades,
  spawnDetachedUpgradeWorker,
  waitForPidExit,
} from '../../src/tx/cliSupervisor.js';
import {
  checkPendingDesktopPlan,
  executeDesktopHandoff,
  hasDesktopVersionProgressed,
  resumePendingDesktopPlan,
} from '../../src/tx/desktopHandoff.js';
import { createTransactionService } from '../../src/tx/index.js';
import {
  LockConflictError,
  SafeReadFileError,
  acquireLock,
  cleanStaleLockfile,
  inspectLockfile,
} from '../../src/tx/lockfile.js';
import {
  QuarantineStoreError,
  listQuarantined,
  quarantinePlugins,
  restoreQuarantinedPlugins,
} from '../../src/tx/quarantineStore.js';
import {
  type CommandRunner,
  TransactionServiceError,
  enterSafeMode,
  executeRollback,
  resolvePackageManagerInvocation,
  runDoctor,
} from '../../src/tx/rollback.js';
import {
  SnapshotStoreError,
  createSnapshot,
  listSnapshots,
  verifySnapshotIntegrity,
} from '../../src/tx/snapshotStore.js';
import { isAllowedHealthUrl, runWatchdog } from '../../src/tx/watchdog.js';
import {
  YamlPatchError,
  applyQuarantineOverridesYaml,
  listCordisPatchEntries,
  mergeFatalRecoveryBackupYaml,
  patchCordisYaml,
  removeQuarantineOverridesYaml,
} from '../../src/tx/yamlPatcher.js';

function makeEnv(
  dshHomeDir: string,
  overrides: Partial<HostEnvironmentInfo> = {},
): HostEnvironmentInfo {
  const profile = overrides.activeProfile ?? 'web';
  const distribution = overrides.distribution ?? 'pnpm-global';
  return {
    platform: 'linux',
    arch: 'x64',
    distribution,
    dshVersion: '0.3.2',
    dshChannel: 'latest',
    installDir: '/opt/dsh',
    dshHomeDir,
    activeProfile: profile,
    profileDir: resolveProfileDir(dshHomeDir, profile),
    availableProfiles: [profile],
    nodeRuntime: {
      executablePath: process.execPath,
      version: process.versions.node,
      source: 'current-process',
    },
    canSelfUpgradeHostBinary: distribution === 'npm-global' || distribution === 'pnpm-global',
    detectedAt: '2026-04-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('tx Round 2 security & reliability hardening (P0/P1/P2 regressions)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-tx-r2-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('[P0-1][P1-1][P2-1] fail-closed lock release protects replaced locks and cross-host locks use TTL instead of local kill', async () => {
    const lockPath = resolveUpdateHelperPaths(tmpDir).lockFile;
    const baseMs = Date.parse('2026-04-01T00:00:00.000Z');

    // Acquire lock1 on host-a.
    const lock1 = await acquireLock({
      dshHomeDir: tmpDir,
      operation: 'op-1',
      profile: 'web',
      currentPid: 1001,
      hostname: 'host-a',
      now: () => new Date(baseMs),
    });

    // On host-b, even if local isPidAlive returns false for PID 1001, lock must NOT be reclaimed before TTL!
    await expect(
      acquireLock({
        dshHomeDir: tmpDir,
        operation: 'op-2',
        profile: 'web',
        currentPid: 2002,
        hostname: 'host-b',
        staleTtlMs: 60_000,
        isPidAlive: () => false,
        now: () => new Date(baseMs + 10_000),
      }),
    ).rejects.toThrow(LockConflictError);

    // After TTL expires on host-b, host-b safely reclaims and acquires lock2.
    const lock2 = await acquireLock({
      dshHomeDir: tmpDir,
      operation: 'op-2',
      profile: 'web',
      currentPid: 2002,
      hostname: 'host-b',
      staleTtlMs: 60_000,
      isPidAlive: () => false,
      now: () => new Date(baseMs + 120_000),
    });

    // Fail-closed: calling lock1.release() MUST NOT delete lock2 (different token!).
    await lock1.release();
    expect(fs.existsSync(lockPath)).toBe(true);

    // Fail-closed: if lock.json is corrupted externally, lock2.release() must NOT blindly unlink it.
    await fs.promises.writeFile(lockPath, '{corrupted', 'utf8');
    await lock2.release();
    expect(fs.existsSync(lockPath)).toBe(true);

    const inspected = await inspectLockfile(tmpDir);
    expect(inspected.isStale).toBe(true);
  });

  it('[P0-2][P1-2] rejects intra-root symlinks in snapshotStore and symlink lockfile reads', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    // Plant secrets inside BOTH profileDir AND dshHomeDir to test true intra-root symlinks
    // where assertPathWithinRoot alone would pass.
    const profileSecretPath = path.join(control.profileDir, '.env');
    const homeSecretPath = path.join(tmpDir, '.env');
    await fs.promises.writeFile(profileSecretPath, 'PROFILE_SECRET_KEY=leaked\n', 'utf8');
    await fs.promises.writeFile(homeSecretPath, 'HOME_SECRET_KEY=leaked\n', 'utf8');

    let symlinkCreated = false;
    try {
      await fs.promises.symlink(profileSecretPath, control.cordisPatch);
      symlinkCreated = true;
    } catch (err) {
      // On non-elevated Windows runners, symlink creation may fail with EPERM.
      if ((err as NodeJS.ErrnoException | null)?.code !== 'EPERM') {
        throw err;
      }
    }

    if (symlinkCreated) {
      // 1. Intra-profileDir symlink: profile/cordis.patch.yml -> profile/.env
      await expect(
        createSnapshot({
          dshHomeDir: tmpDir,
          profile: 'web',
        }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(SnapshotStoreError);
        expect((error as SnapshotStoreError).code).toBe('SNAPSHOT_UNSAFE_SOURCE');
        return true;
      });
      expect(await listSnapshots(tmpDir)).toHaveLength(0);

      // 2. Intra-dshHomeDir symlink: ~/.dsh/cordis.patch.yml -> ~/.dsh/.env
      await fs.promises.unlink(control.cordisPatch);
      await fs.promises.symlink(homeSecretPath, control.globalCordisPatch);
      await expect(
        createSnapshot({
          dshHomeDir: tmpDir,
          profile: 'web',
        }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(SnapshotStoreError);
        expect((error as SnapshotStoreError).code).toBe('SNAPSHOT_UNSAFE_SOURCE');
        return true;
      });
      expect(await listSnapshots(tmpDir)).toHaveLength(0);

      // 3. Symlinked lockfile inside update-helper root must be rejected by acquireLock.
      const lockPath = resolveUpdateHelperPaths(tmpDir).lockFile;
      await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
      const insideHelperTarget = path.join(path.dirname(lockPath), 'fake-target.json');
      await fs.promises.writeFile(insideHelperTarget, '{}', 'utf8');
      await fs.promises.symlink(insideHelperTarget, lockPath);
      await expect(
        acquireLock({
          dshHomeDir: tmpDir,
          operation: 'test',
          profile: 'web',
        }),
      ).rejects.toThrow(SafeReadFileError);
    }
  });

  it('[P0-3][P1-5][P1-6][P2-4] preserves root YAMLMap (incl. null map entries), never clobbers !!js on quarantine, and restores !!js from .bak-*', () => {
    // Root YAMLMap with null-valued `plugins.foo:` and custom top-level key.
    const mapYaml = 'version: 2\nplugins:\n  foo:\n  bar:\n    disabled: false\n';
    const patched = patchCordisYaml(mapYaml, [
      { packageName: 'foo', enabled: false },
      { packageName: 'baz', enabled: false },
    ]);
    expect(patched.yaml).toContain('version: 2');
    const entries = listCordisPatchEntries(patched.yaml);
    expect(entries.find((e) => e.name === 'foo')?.disabled).toBe(true);
    expect(entries.find((e) => e.name === 'bar')?.disabled).toBe(false);
    expect(entries.find((e) => e.name === 'baz')?.disabled).toBe(true);

    // Unsupported scalar root throws structured YamlPatchError instead of wiping document.
    expect(() =>
      patchCordisYaml('just-a-scalar-string\n', [{ packageName: 'foo', enabled: false }]),
    ).toThrow(YamlPatchError);

    // [P2-4]: mergeFatalRecoveryBackupYaml restores stripped `!!js` guard on last effective entry.
    const backupWithJs = `- insert:\n    - id: dsh-update-helper\n      name: dsh-update-helper\n      disabled: !!js "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && !e.disabled)"\n`;
    const flattenedCurrent =
      '- insert:\n    - id: dsh-update-helper\n      name: dsh-update-helper\n      disabled: true\n';
    const merged = mergeFatalRecoveryBackupYaml(flattenedCurrent, backupWithJs);
    expect(merged.restoredEntries).toContain('dsh-update-helper');
    expect(merged.yaml).toContain('disabled: !!js');
  });

  it('[P0-4][P0-5][P1-3][P1-12][P1-14] rollback creates pre-rollback backup, hard-forbids Desktop binary downgrade, denies cross-profile, and rejects split-brain host failure', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({ dependencies: { 'p-a': '1.0.0' } }),
      'utf8',
    );

    const snap = await createSnapshot({
      dshHomeDir: tmpDir,
      profile: 'web',
      dshVersion: '0.3.2',
      distribution: 'npm-global',
    });

    // [P1-3]: verifySnapshotIntegrity buffers verifiedContents in memory.
    const integrity = await verifySnapshotIntegrity(tmpDir, snap.snapshotId);
    expect(integrity.valid).toBe(true);
    expect(integrity.verifiedContents.get('profile-package.json')?.toString('utf8')).toContain(
      'p-a',
    );

    // [P1-14]: Cross-profile rollback is denied.
    const crossProfile = await executeRollback({
      dshHomeDir: tmpDir,
      profile: 'desktop',
      snapshotId: snap.snapshotId,
    });
    expect(crossProfile.success).toBe(false);
    expect(crossProfile.error).toContain('Cross-profile rollback denied');

    // [P0-5]: Desktop host binary downgrade is HARD FORBIDDEN (throws DESKTOP_HOST_BINARY_FORBIDDEN).
    await expect(
      executeRollback({
        dshHomeDir: tmpDir,
        profile: 'web',
        snapshotId: snap.snapshotId,
        restoreHostBinary: true,
        currentDistribution: 'electron-desktop',
        canSelfUpgradeHostBinary: false,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(TransactionServiceError);
      expect((error as TransactionServiceError).code).toBe('DESKTOP_HOST_BINARY_FORBIDDEN');
      return true;
    });

    // [P1-12]: When restoreHostBinary is requested and global downgrade fails, rollback MUST report success: false!
    const failingHostRunner: CommandRunner = async (_bin, args) => {
      if (args.includes('-g')) {
        return { stdout: '', stderr: 'EACCES global prefix', exitCode: 1 };
      }
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    };
    const splitBrain = await executeRollback({
      dshHomeDir: tmpDir,
      profile: 'web',
      snapshotId: snap.snapshotId,
      restoreHostBinary: true,
      currentDistribution: 'npm-global',
      canSelfUpgradeHostBinary: true,
      commandRunner: failingHostRunner,
      platform: 'linux',
    });
    expect(splitBrain.success).toBe(false);
    expect(splitBrain.hostDowngraded).toBe(false);
    expect(splitBrain.error).toContain('EACCES global prefix');

    // [P0-4]: Confirm `pre-rollback` backup snapshot was automatically created while preserving target!
    const snaps = await listSnapshots(tmpDir, { profile: 'web' });
    expect(snaps.some((s) => s.trigger === 'pre-rollback')).toBe(true);
    expect(snaps.some((s) => s.snapshotId === snap.snapshotId)).toBe(true);
  });

  it('[P0-6][P0-10] resolvePackageManagerInvocation never confuses pnpm.cjs for npm, injects ELECTRON_RUN_AS_NODE, and finds Windows pnpm.exe & v9 paths', async () => {
    // [P0-6]: npm_execpath pointing at pnpm.cjs MUST NOT be chosen when kind === 'npm'!
    const fakePnpmCjs = path.join(tmpDir, 'pnpm.cjs');
    await fs.promises.writeFile(fakePnpmCjs, '// pnpm', 'utf8');
    const npmInv = resolvePackageManagerInvocation('npm', {
      platform: 'linux',
      env: { npm_execpath: fakePnpmCjs },
    });
    expect(npmInv.bin).toBe('npm');
    expect(npmInv.prefixArgs).toEqual([]);

    // [P0-10]: Electron runtime injects ELECTRON_RUN_AS_NODE=1 when invoking JS via process.execPath.
    const electronInv = resolvePackageManagerInvocation('pnpm', {
      platform: 'linux',
      nodeExecPath: process.execPath,
      isElectronRuntime: true,
      env: { npm_execpath: fakePnpmCjs },
    });
    expect(electronInv.bin).toBe(process.execPath);
    expect(electronInv.prefixArgs).toEqual([fakePnpmCjs]);
    expect(electronInv.envOverrides).toEqual({ ELECTRON_RUN_AS_NODE: '1' });

    // [P0-10]: Windows standalone native pnpm.exe is preferred (works with shell: false).
    const pnpmHome = path.join(tmpDir, 'pnpm-home');
    const pnpmExe = path.join(pnpmHome, 'pnpm.exe');
    await fs.promises.mkdir(pnpmHome, { recursive: true });
    await fs.promises.writeFile(pnpmExe, 'MZ', 'utf8');
    const winExeInv = resolvePackageManagerInvocation('pnpm', {
      platform: 'win32',
      env: { PNPM_HOME: pnpmHome },
    });
    expect(winExeInv.bin).toBe(pnpmExe);
    expect(winExeInv.prefixArgs).toEqual([]);

    // [P0-10]: Windows pnpm v9+ global/5/node_modules/pnpm/bin/pnpm.cjs fallback when no pnpm.exe.
    await fs.promises.unlink(pnpmExe);
    const v9Cjs = path.join(pnpmHome, 'global', '5', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
    await fs.promises.mkdir(path.dirname(v9Cjs), { recursive: true });
    await fs.promises.writeFile(v9Cjs, '// pnpm v9', 'utf8');
    const winV9Inv = resolvePackageManagerInvocation('pnpm', {
      platform: 'win32',
      nodeExecPath: '/fake/node.exe',
      env: { PNPM_HOME: pnpmHome },
    });
    expect(winV9Inv.bin).toBe('/fake/node.exe');
    expect(winV9Inv.prefixArgs).toEqual([v9Cjs]);
  });

  it('[P0-7][P1-15][P2-9] enforces approvedByUser, hostBlockersAcknowledged, structured error codes, and refuses corrupt preferences.json', async () => {
    const env = makeEnv(tmpDir, { distribution: 'electron-desktop', activeProfile: 'desktop' });
    const service = createTransactionService({
      dshHomeDir: tmpDir,
      getEnvironment: () => env,
    });

    const planBlocked = await service.createPlan({
      reportId: 'rep-gate-1',
      targetDshVersion: '0.4.0-alpha.1',
      actions: [],
      hostBlockersAcknowledged: false,
    });

    await expect(
      service.applyPlan({ planId: planBlocked.planId, approvedByUser: false }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TransactionServiceError);
      expect((err as TransactionServiceError).code).toBe('USER_APPROVAL_REQUIRED');
      return true;
    });

    await expect(
      service.applyPlan({ planId: planBlocked.planId, approvedByUser: true }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TransactionServiceError);
      expect((err as TransactionServiceError).code).toBe('HOST_BLOCKERS_NOT_ACKNOWLEDGED');
      return true;
    });

    await expect(service.applyPlan({ planId: 'plan-missing-1' })).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(TransactionServiceError);
        expect((err as TransactionServiceError).code).toBe('PLAN_NOT_FOUND');
        return true;
      },
    );

    await expect(service.rollback({ approvedByUser: false })).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TransactionServiceError);
      expect((err as TransactionServiceError).code).toBe('USER_APPROVAL_REQUIRED');
      return true;
    });

    // [P2-9]: Corrupted preferences.json throws PREFERENCES_CORRUPT instead of silently overwriting!
    const prefPath = resolveUpdateHelperPaths(tmpDir).preferencesFile;
    await fs.promises.mkdir(path.dirname(prefPath), { recursive: true });
    await fs.promises.writeFile(prefPath, '{broken-json', 'utf8');
    await expect(service.getPreferences()).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TransactionServiceError);
      expect((err as TransactionServiceError).code).toBe('PREFERENCES_CORRUPT');
      return true;
    });
  });

  it('[P0-8][P1-10][P2-6] prevents Desktop resume crash loops, rejects intermediate patch versions, and expires stale >7d pending plans', async () => {
    // [P1-10]: Intermediate patch `0.3.3` must NOT prematurely trigger a `0.4.0` resume!
    expect(hasDesktopVersionProgressed('0.3.3', '0.3.2', '0.4.0')).toBe(false);
    expect(hasDesktopVersionProgressed('0.4.0', '0.3.2', '0.4.0')).toBe(true);
    expect(hasDesktopVersionProgressed('0.4.1', '0.3.2', '0.4.0')).toBe(true);
    expect(hasDesktopVersionProgressed('0.3.5', '0.4.0', '0.3.2')).toBe(false);
    expect(hasDesktopVersionProgressed('0.3.1', '0.4.0', '0.3.2')).toBe(true);

    const env = makeEnv(tmpDir, {
      distribution: 'electron-desktop',
      activeProfile: 'desktop',
      dshVersion: '0.3.2',
    });
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(control.packageJson, '{"dependencies":{}}', 'utf8');

    const plan = await createUpgradePlan(
      tmpDir,
      {
        reportId: 'rep-loop-1',
        profile: 'desktop',
        targetDshVersion: '0.4.0',
        actions: [],
      },
      env,
      { now: () => new Date('2026-04-01T00:00:00.000Z') },
    );

    await executeDesktopHandoff({
      dshHomeDir: tmpDir,
      plan,
      env,
      now: () => new Date('2026-04-01T00:00:00.000Z'),
    });

    // Simulate a prior crash leaving `status: 'resuming'` on disk!
    const pendingPath = resolveUpdateHelperPaths(tmpDir).pendingPlanFile;
    const rawPending = JSON.parse(await fs.promises.readFile(pendingPath, 'utf8'));
    rawPending.status = 'resuming';
    await fs.promises.writeFile(pendingPath, JSON.stringify(rawPending, null, 2), 'utf8');

    // [P0-8]: First resume sees stranded 'resuming', marks it 'failed' and returns terminal state.
    const stranded = await resumePendingDesktopPlan({
      dshHomeDir: tmpDir,
      currentDshVersion: '0.4.0',
      now: () => new Date('2026-04-01T01:00:00.000Z'),
    });
    expect(stranded?.phase).toBe('failed');
    expect((await checkPendingDesktopPlan(tmpDir))?.status).toBe('failed');

    // Second startup sees `status: 'failed'` and returns `null` (NO infinite loop!).
    const secondBoot = await resumePendingDesktopPlan({
      dshHomeDir: tmpDir,
      currentDshVersion: '0.4.0',
      now: () => new Date('2026-04-01T02:00:00.000Z'),
    });
    expect(secondBoot).toBeNull();

    // [P1-10]: Expired > 7 days pending plan transitions cleanly to failed.
    rawPending.status = 'awaiting-desktop-restart';
    await fs.promises.writeFile(pendingPath, JSON.stringify(rawPending, null, 2), 'utf8');
    const expired = await resumePendingDesktopPlan({
      dshHomeDir: tmpDir,
      currentDshVersion: '0.4.0',
      now: () => new Date('2026-04-15T00:00:00.000Z'),
    });
    expect(expired?.phase).toBe('failed');
    expect(expired?.error).toContain('expired');
  });

  it('[P0-9][P1-11][P2-5] enforces non-self-upgradable pre-check, github: prefix, npm package-lock backup, and terminal state on thrown errors', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({ dependencies: { 'pkg-x': '1.0.0' } }),
      'utf8',
    );
    const pkgLockPath = path.join(control.profileDir, 'package-lock.json');
    const origPkgLock = JSON.stringify({ lockfileVersion: 3, packages: { 'pkg-x': {} } });
    await fs.promises.writeFile(pkgLockPath, origPkgLock, 'utf8');

    // [P2-5]: GitHub co-upgrade without `github:` prefix is rejected!
    const env = makeEnv(tmpDir, { distribution: 'npm-global' });
    await expect(
      createUpgradePlan(
        tmpDir,
        {
          reportId: 'rep-gh-1',
          profile: 'web',
          targetDshVersion: '0.4.0',
          actions: [
            {
              id: 'gh-plugin',
              packageName: 'gh-plugin',
              action: 'co-upgrade',
              currentVersion: '1.0.0',
              targetVersion: '2.0.0',
              source: 'github',
            },
          ],
        },
        env,
      ),
    ).rejects.toThrow(/github:owner\/repo/);

    // [P2-5]: Non-self-upgradable host (git-source) is pre-rejected before creating snapshot.
    const gitEnv = makeEnv(tmpDir, { distribution: 'git-source', canSelfUpgradeHostBinary: false });
    const gitPlan = await createUpgradePlan(
      tmpDir,
      { reportId: 'rep-git', profile: 'web', targetDshVersion: '0.4.0', actions: [] },
      gitEnv,
    );
    await expect(
      executeCliUpgrade({ dshHomeDir: tmpDir, plan: gitPlan, env: gitEnv }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TransactionServiceError);
      expect((err as TransactionServiceError).code).toBe('NON_SELF_UPGRADABLE_HOST');
      return true;
    });
    expect(await listSnapshots(tmpDir)).toHaveLength(0);

    // [P1-11]: npm co-upgrade failure restores BOTH package.json and package-lock.json!
    const npmCalls: string[][] = [];
    const npmFailRunner: CommandRunner = async (bin, args) => {
      npmCalls.push([bin, ...args]);
      if (args.includes('install') && !args.includes('--offline')) {
        await fs.promises.writeFile(pkgLockPath, '{"corrupted":true}', 'utf8');
        return { stdout: '', stderr: 'npm ERR! 404', exitCode: 1 };
      }
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    };
    const coRes = await runTransactionalPluginCoUpgrades({
      dshHomeDir: tmpDir,
      profile: 'web',
      distribution: 'npm-global',
      platform: 'linux',
      commandRunner: npmFailRunner,
      actions: [
        {
          id: 'pkg-x',
          packageName: 'pkg-x',
          action: 'co-upgrade',
          currentVersion: '1.0.0',
          targetVersion: '2.0.0',
        },
      ],
    });
    expect(coRes.success).toBe(false);
    expect(coRes.restoredManifests).toBe(true);
    expect(await fs.promises.readFile(pkgLockPath, 'utf8')).toBe(origPkgLock);
    expect(npmCalls.some((c) => c.includes('ci') && c.includes('--offline'))).toBe(true);

    // [P0-9]: Even if watchdog throws (e.g., invalid options), executeCliUpgrade catches it and persists terminal state!
    const validPlan = await createUpgradePlan(
      tmpDir,
      { reportId: 'rep-wd-throw', profile: 'web', targetDshVersion: '0.4.0', actions: [] },
      env,
    );
    const state = await executeCliUpgrade({
      dshHomeDir: tmpDir,
      plan: validPlan,
      env,
      platform: 'linux',
      autoRollback: false,
      commandRunner: async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }),
      watchdogProbe: { timeoutMs: -1 },
    });
    expect(state.phase).toBe('failed');
    expect((await readExecutionState(tmpDir))?.phase).toBe('failed');

    // [P2-5]: Boundary validation on waitForPidExit & spawnDetachedUpgradeWorker.
    await expect(waitForPidExit(1234, { pollIntervalMs: 0 })).rejects.toThrow(/pollIntervalMs/);
    expect(() =>
      spawnDetachedUpgradeWorker({
        dshHomeDir: tmpDir,
        planId: validPlan.planId,
        cliBinPath: '/opt/bin.js',
        waitPid: -5,
        spawnProcess: vi.fn(),
      }),
    ).toThrow(/Invalid waitPid/);
  });

  it('[P1-13][P2-7] watchdog enforces loopback-only healthUrl, fails fast on bad URL, excludes ignoredPluginIds, and supports AbortSignal', async () => {
    expect(isAllowedHealthUrl('http://127.0.0.1:3000/health')).toBe(true);
    expect(isAllowedHealthUrl('http://localhost:3000/health')).toBe(true);
    expect(isAllowedHealthUrl('https://evil.example/health')).toBe(false);

    // Non-loopback URL fails fast on attempt 0 without waiting for timeout!
    const badUrl = await runWatchdog({
      healthUrl: 'https://evil.example/health',
      timeoutMs: 20_000,
    });
    expect(badUrl.healthy).toBe(false);
    expect(badUrl.attempts).toBe(0);
    expect(badUrl.reason).toBe('probe-error');

    // [P1-13]: Ignored (quarantined / pre-failed) plugins do NOT fail watchdog.
    const okWithIgnored = await runWatchdog({
      ignoredPluginIds: ['known-bad'],
      getPluginInventory: async () => [
        { id: 'good-plugin', state: 'active' },
        { id: 'known-bad', packageName: 'known-bad', state: 'failed' },
      ],
    });
    expect(okWithIgnored.healthy).toBe(true);

    // [P1-13]: AbortSignal cancels immediately with reason: 'aborted'.
    const ac = new AbortController();
    ac.abort();
    const aborted = await runWatchdog({
      signal: ac.signal,
      httpProbe: async () => ({ ok: false }),
    });
    expect(aborted.healthy).toBe(false);
    expect(aborted.reason).toBe('aborted');
  });

  it('[P1-4][P1-14][P2-3][P2-8] protects active snapshots from rotation, preserves prior.previousEnabled, rejects corrupt quarantine store, archives .bak-* without re-enabling quarantined plugins, and disables non-npm IDs in safe-mode', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.cordisPatch,
      '- insert:\n    - id: Local_Custom_Plugin\n      name: Local_Custom_Plugin\n    - id: bad-plugin\n      name: bad-plugin\n',
      'utf8',
    );

    // [P2-3]: Re-quarantining preserves original `prior.previousEnabled: false`.
    await quarantinePlugins(tmpDir, 'desktop', [
      {
        packageName: 'bad-plugin',
        previousVersion: '1.0.0',
        previousEnabled: false,
        reason: 'first reason',
        targetDshVersion: '0.4.0',
      },
    ]);
    await quarantinePlugins(tmpDir, 'desktop', [
      {
        packageName: 'bad-plugin',
        previousVersion: '1.0.0',
        previousEnabled: true,
        reason: 'second reason',
        targetDshVersion: '0.4.0',
      },
    ]);
    const qList = await listQuarantined(tmpDir, 'desktop');
    expect(qList[0]?.previousEnabled).toBe(false);

    // [P1-14]: Doctor --fix merges .bak-* while excluding quarantined `bad-plugin`, and archives .bak-* so second doctor is healthy!
    const bakPath = path.join(control.profileDir, 'cordis.patch.yml.bak-1710000001');
    await fs.promises.writeFile(
      bakPath,
      '- insert:\n    - id: good-restored\n      name: good-restored\n    - id: bad-plugin\n      name: bad-plugin\n',
      'utf8',
    );
    const fixReport = await runDoctor({ dshHomeDir: tmpDir, profile: 'desktop', fix: true });
    expect(fixReport.healthy).toBe(true);
    expect(fs.existsSync(bakPath)).toBe(false);
    const secondReport = await runDoctor({ dshHomeDir: tmpDir, profile: 'desktop' });
    expect(secondReport.healthy).toBe(true);
    expect(secondReport.detectedBakFiles).toEqual([]);
    const yamlAfterFix = await fs.promises.readFile(control.cordisPatch, 'utf8');
    expect(yamlAfterFix).toContain('good-restored');

    // [P2-8]: enterSafeMode disables non-npm safe plugin ID `Local_Custom_Plugin`!
    const safeRes = await enterSafeMode({ dshHomeDir: tmpDir, profile: 'desktop' });
    expect(safeRes.disabledPlugins).toContain('Local_Custom_Plugin');

    // [P1-4]: Protected snapshot referenced by pending-plan.json survives rotation!
    const protectedSnap = safeRes.snapshot;
    const helperPaths = resolveUpdateHelperPaths(tmpDir);
    await fs.promises.writeFile(
      helperPaths.pendingPlanFile,
      JSON.stringify({
        planId: 'plan-protect-1',
        snapshotId: protectedSnap.snapshotId,
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
        profile: 'desktop',
        fromDshVersion: '0.3.2',
        targetDshVersion: '0.4.0',
        coUpgradePlugins: [],
        quarantinedPlugins: [],
        status: 'awaiting-desktop-restart',
      }),
      'utf8',
    );
    await createSnapshot({
      dshHomeDir: tmpDir,
      profile: 'desktop',
      maxRetained: 1,
      now: () => new Date('2026-04-02T00:00:00.000Z'),
    });
    expect(
      (await listSnapshots(tmpDir)).some((s) => s.snapshotId === protectedSnap.snapshotId),
    ).toBe(true);

    // [P2-3]: Corrupt quarantine file throws QuarantineStoreError instead of wiping!
    const qFile = resolveQuarantineFile(tmpDir, 'desktop');
    await fs.promises.writeFile(qFile, '{bad-json', 'utf8');
    await expect(listQuarantined(tmpDir, 'desktop')).rejects.toThrow(QuarantineStoreError);

    // [P2-3]: restoreQuarantinedPlugins({ all: true }) isolates one invalid record without blocking valid ones!
    await fs.promises.writeFile(
      qFile,
      JSON.stringify({
        schemaVersion: 1,
        profile: 'desktop',
        updatedAt: '2026-04-01T00:00:00.000Z',
        records: [
          {
            id: 'bad-id',
            packageName: 'INVALID_UPPERCASE_PKG',
            displayName: 'Bad',
            previousVersion: '1.0.0',
            previousEnabled: true,
            quarantinedAt: '2026-04-01T00:00:00.000Z',
            reason: 'x',
            targetDshVersion: '0.4.0',
          },
          {
            id: 'valid-pkg',
            packageName: 'valid-pkg',
            displayName: 'Valid',
            previousVersion: '1.0.0',
            previousEnabled: true,
            quarantinedAt: '2026-04-01T00:00:00.000Z',
            reason: 'x',
            targetDshVersion: '0.4.0',
          },
        ],
      }),
      'utf8',
    );
    const partialRestore = await restoreQuarantinedPlugins(tmpDir, 'desktop', { all: true });
    expect(partialRestore.restored).toEqual(['valid-pkg']);
    expect(partialRestore.failed).toHaveLength(1);
    expect(partialRestore.failed[0]?.packageName).toBe('INVALID_UPPERCASE_PKG');
  });

  it('[Round2-P0-1] cleanStaleLockfile eliminates TOCTOU race and refuses to unlink a newly acquired live lock or fresh partial write', async () => {
    const lockPath = resolveUpdateHelperPaths(tmpDir).lockFile;
    await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });

    // 1. Seed a stale zombie lock (PID 9001 dead).
    await fs.promises.writeFile(
      lockPath,
      JSON.stringify({
        pid: 9001,
        startedAt: '2026-04-01T00:00:00.000Z',
        operation: 'old-op',
        profile: 'web',
        hostname: 'test-box',
        token: 'dead-token',
      }),
      'utf8',
    );

    // Simulate a concurrent process acquiring a fresh LIVE lock (PID 9002) right between
    // inspectLockfile() and cleanStaleLockfile()'s re-read!
    let injectedRace = false;
    const cleaned = await cleanStaleLockfile(tmpDir, {
      hostname: 'test-box',
      isPidAlive: (pid) => {
        if (pid === 9001 && !injectedRace) {
          injectedRace = true;
          fs.writeFileSync(
            lockPath,
            JSON.stringify({
              pid: 9002,
              startedAt: '2026-04-01T00:01:00.000Z',
              operation: 'new-live-op',
              profile: 'web',
              hostname: 'test-box',
              token: 'live-token',
            }),
            'utf8',
          );
          return false;
        }
        return pid === 9002;
      },
    });

    expect(cleaned).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);
    const surviving = JSON.parse(await fs.promises.readFile(lockPath, 'utf8'));
    expect(surviving.pid).toBe(9002);
    expect(surviving.token).toBe('live-token');

    // 2. Freshly written partial/incomplete JSON (< PARTIAL_FILE_GRACE_MS) must NOT be deleted immediately.
    await fs.promises.writeFile(lockPath, '{"pid": 123', 'utf8');
    const cleanedPartial = await cleanStaleLockfile(tmpDir, { hostname: 'test-box' });
    expect(cleanedPartial).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it('[Round2-P1-1] quarantine markers prevent foo/foo-bar prefix collision, protect plugins YAMLMap !!js guards/comments, and clean synthetic seq overrides', () => {
    // 1. Coexisting `foo` and `foo-bar` in YAMLSeq: quarantining both and removing `foo` MUST keep `foo-bar` quarantined!
    const qBoth = applyQuarantineOverridesYaml('', [
      { packageName: 'foo-bar' },
      { packageName: 'foo' },
    ]);
    const afterRemoveFoo = removeQuarantineOverridesYaml(qBoth.yaml, [
      { packageName: 'foo', previousEnabled: true },
    ]);
    expect(afterRemoveFoo.removedPackages).toEqual(['foo']);
    expect(afterRemoveFoo.yaml).toContain('dsh-update-helper:quarantine:foo-bar');
    expect(afterRemoveFoo.yaml).not.toContain('dsh-update-helper:quarantine:foo\n');

    // Removing synthetic seq entry when `previousEnabled: false` MUST also remove the synthetic `- update:` item (not leave unmarked `disabled: true`).
    const afterRemoveFooBar = removeQuarantineOverridesYaml(afterRemoveFoo.yaml, [
      { packageName: 'foo-bar', previousEnabled: false },
    ]);
    expect(afterRemoveFooBar.yaml).not.toContain('foo-bar');
    expect(afterRemoveFooBar.yaml).not.toContain('disabled: true');

    // 2. Root `plugins: YAMLMap` with `!!js` guard AND user comment: quarantine + restore MUST preserve BOTH!
    const mapWithJsAndComment = `plugins:
  # user custom note for helper
  dsh-update-helper:
    disabled: !!js "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && !e.disabled)"
  # user custom note for foo
  foo:
    config:
      retries: 2
`;
    const quarantinedMap = applyQuarantineOverridesYaml(mapWithJsAndComment, [
      { packageName: 'dsh-update-helper' },
      { packageName: 'foo' },
    ]);
    expect(quarantinedMap.preservedJsTags).toBe(1);
    expect(quarantinedMap.yaml).toContain('# user custom note for helper');
    expect(quarantinedMap.yaml).toContain('# user custom note for foo');

    const restoredMap = removeQuarantineOverridesYaml(quarantinedMap.yaml, [
      { packageName: 'dsh-update-helper', previousEnabled: true },
      { packageName: 'foo', previousEnabled: true },
    ]);
    expect(restoredMap.preservedJsTags).toBe(1);
    expect(restoredMap.yaml).toContain('disabled: !!js');
    expect(restoredMap.yaml).toContain('# user custom note for helper');
    expect(restoredMap.yaml).toContain('# user custom note for foo');
    expect(restoredMap.yaml).not.toContain('dsh-update-helper:quarantine:');
    expect(restoredMap.yaml).toContain('retries: 2');
  });

  it('[Round2-P1-2] rejects malicious sub-items in pending-plan.json and execution-state.json', async () => {
    const helperPaths = resolveUpdateHelperPaths(tmpDir);
    await fs.promises.mkdir(helperPaths.rootDir, { recursive: true });

    // Malicious `coUpgradePlugins` item with shell injection in targetVersion.
    await fs.promises.writeFile(
      helperPaths.pendingPlanFile,
      JSON.stringify({
        planId: 'plan-mal-1',
        snapshotId: 'snap-mal-1',
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
        profile: 'desktop',
        fromDshVersion: '0.3.2',
        targetDshVersion: '0.4.0',
        quarantinedPlugins: [],
        status: 'awaiting-desktop-restart',
        coUpgradePlugins: [
          {
            id: 'evil',
            packageName: 'valid-pkg',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            source: 'github',
            targetVersion: 'github:owner/repo#main;rm -rf /',
          },
        ],
      }),
      'utf8',
    );
    expect(await checkPendingDesktopPlan(tmpDir)).toBeNull();

    // Malicious `execution-state.json` with path-traversal snapshotId and malformed steps entry.
    await fs.promises.writeFile(
      helperPaths.executionStateFile,
      JSON.stringify({
        executionId: 'exec-mal-1',
        planId: 'plan-mal-1',
        track: 'cli-detached',
        profile: 'web',
        fromDshVersion: '0.3.2',
        targetDshVersion: '0.4.0',
        phase: 'running',
        progressPercent: 50,
        snapshotId: '../escape',
        steps: [{ id: 'snapshot', title: 'ok', status: 'running' }],
        startedAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
      }),
      'utf8',
    );
    expect(await readExecutionState(tmpDir)).toBeNull();

    // Malformed `steps[]` item (invalid step id / status).
    await fs.promises.writeFile(
      helperPaths.executionStateFile,
      JSON.stringify({
        executionId: 'exec-mal-2',
        planId: 'plan-mal-1',
        track: 'cli-detached',
        profile: 'web',
        fromDshVersion: '0.3.2',
        targetDshVersion: '0.4.0',
        phase: 'running',
        progressPercent: 50,
        steps: [{ id: 'bogus-step', title: 'bad', status: 'invalid-status' }],
        startedAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
      }),
      'utf8',
    );
    expect(await readExecutionState(tmpDir)).toBeNull();
  });

  it('[Round2-P2-1][Round2-P2-2] discovers Windows pnpm.exe via PATH/Path and force-enables previously disabled quarantined plugin via togglePlugin', async () => {
    // [P2-1]: Winget/Scoop/Chocolatey pnpm.exe on Windows env.Path!
    const scoopDir = path.join(tmpDir, 'scoop-shims');
    const scoopPnpmExe = path.join(scoopDir, 'pnpm.exe');
    await fs.promises.mkdir(scoopDir, { recursive: true });
    await fs.promises.writeFile(scoopPnpmExe, 'MZ', 'utf8');

    const pathInv = resolvePackageManagerInvocation('pnpm', {
      platform: 'win32',
      env: { Path: `C:\\nonexistent;${scoopDir}` },
    });
    expect(pathInv.bin).toBe(scoopPnpmExe);
    expect(pathInv.prefixArgs).toEqual([]);

    // [P2-2]: Plugin was originally disabled (`disabled: true`) before quarantine (`previousEnabled: false`).
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.cordisPatch,
      '- insert:\n    - id: dormant-plugin\n      name: dormant-plugin\n      disabled: true\n',
      'utf8',
    );
    await quarantinePlugins(tmpDir, 'desktop', [
      {
        id: 'dormant-plugin',
        packageName: 'dormant-plugin',
        previousVersion: '1.0.0',
        previousEnabled: false,
        reason: 'Incompatible',
        targetDshVersion: '0.4.0',
      },
    ]);

    const service = createTransactionService({
      dshHomeDir: tmpDir,
      defaultProfile: 'desktop',
      getEnvironment: () =>
        makeEnv(tmpDir, { distribution: 'electron-desktop', activeProfile: 'desktop' }),
    });
    const res = await service.togglePlugin({
      profile: 'desktop',
      packageName: 'dormant-plugin',
      enabled: true,
      forceEnableQuarantined: true,
    });
    expect(res).toEqual({ packageName: 'dormant-plugin', enabled: true });
    expect(await service.listQuarantined({ profile: 'desktop' })).toEqual([]);

    // Verify `dormant-plugin` is now genuinely enabled (`disabled: false`) in cordis.patch.yml!
    const finalYaml = await fs.promises.readFile(control.cordisPatch, 'utf8');
    const entries = listCordisPatchEntries(finalYaml).filter((e) => e.name === 'dormant-plugin');
    expect(entries[entries.length - 1]?.disabled).toBe(false);
  });
});
