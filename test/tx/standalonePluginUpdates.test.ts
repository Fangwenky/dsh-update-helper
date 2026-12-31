import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type HostEnvironmentInfo,
  resolveProfileControlFiles,
  resolveUpdateHelperPaths,
} from '../../src/core/index.js';
import {
  type CommandRunner,
  TransactionServiceError,
  createTransactionService,
  inspectLockfile,
  quarantinePlugins,
} from '../../src/tx/index.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tx-standalone-'));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(
  dshHomeDir: string,
  overrides: Partial<HostEnvironmentInfo> = {},
): HostEnvironmentInfo {
  const profile = overrides.activeProfile ?? 'desktop';
  return {
    platform: 'linux',
    arch: 'x64',
    distribution: 'electron-desktop',
    dshVersion: '0.3.2',
    dshChannel: 'latest',
    installDir: '/Applications/DeepSeek Harness.app',
    dshHomeDir,
    activeProfile: profile,
    profileDir: path.join(dshHomeDir, 'profiles', profile),
    availableProfiles: [profile],
    nodeRuntime: {
      executablePath: process.execPath,
      version: '22.15.0',
      source: 'current-process',
    },
    canSelfUpgradeHostBinary: false,
    detectedAt: '2026-12-27T05:00:00.000Z',
    ...overrides,
  };
}

function seedProfile(
  dshHomeDir: string,
  profile: string,
  dependencies: Record<string, string>,
  installedVersions: Record<string, string> = {},
): void {
  const files = resolveProfileControlFiles(dshHomeDir, profile);
  fs.mkdirSync(files.profileDir, { recursive: true });
  fs.writeFileSync(
    files.packageJson,
    JSON.stringify({ name: `dsh-profile-${profile}`, private: true, dependencies }, null, 2),
    'utf8',
  );
  fs.writeFileSync(files.pnpmLock, 'lockfileVersion: 9.0\n', 'utf8');
  for (const [pkg, version] of Object.entries(installedVersions)) {
    const pkgDir = path.join(files.nodeModulesDir, ...pkg.split('/'));
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: pkg, version }, null, 2),
      'utf8',
    );
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('TransactionService.updatePlugins standalone safe plugin updater', () => {
  it('rejects approvedByUser: false with USER_APPROVAL_REQUIRED and invalid inputs before touching disk', async () => {
    const dshHomeDir = createTempHome();
    seedProfile(dshHomeDir, 'desktop', { 'plugin-a': '^1.0.0' }, { 'plugin-a': '1.0.0' });
    const commandRunner = vi.fn<CommandRunner>();

    const tx = createTransactionService({
      dshHomeDir,
      getEnvironment: () => makeEnv(dshHomeDir),
      commandRunner,
      platform: 'linux',
    });

    await expect(
      tx.updatePlugins?.({
        plugins: [{ packageName: 'plugin-a', targetVersion: '1.2.0' }],
        approvedByUser: false,
      }),
    ).rejects.toMatchObject({
      name: 'TransactionServiceError',
      code: 'USER_APPROVAL_REQUIRED',
    });

    await expect(
      tx.updatePlugins?.({
        plugins: [],
        approvedByUser: true,
      }),
    ).rejects.toBeInstanceOf(TransactionServiceError);

    expect(commandRunner).not.toHaveBeenCalled();
    expect(await tx.listSnapshots({ profile: 'desktop' })).toHaveLength(0);
  });

  it('creates mandatory pre-snapshot, updates single & batch plugins (npm + GitHub), skips pinned/local/tarball/quarantined/missing/up-to-date, and never touches host binary or pending-plan.json', async () => {
    const dshHomeDir = createTempHome();
    seedProfile(
      dshHomeDir,
      'desktop',
      {
        'plugin-npm': '^1.0.0',
        'plugin-gh': 'github:alice/plugin-gh#v1.0.0',
        'plugin-pinned': '^1.0.0',
        'plugin-local': 'file:../local-plugin',
        'plugin-tarball': 'https://example.com/pkg.tgz',
        'plugin-quarantined': '^1.0.0',
        'plugin-same': '^2.0.0',
      },
      {
        'plugin-npm': '1.0.0',
        'plugin-gh': '1.0.0',
        'plugin-pinned': '1.0.0',
        'plugin-local': '1.0.0',
        'plugin-tarball': '1.0.0',
        'plugin-quarantined': '1.0.0',
        'plugin-same': '2.0.0',
      },
    );

    const controlFiles = resolveProfileControlFiles(dshHomeDir, 'desktop');
    const executedCommands: Array<{ bin: string; args: readonly string[] }> = [];
    const commandRunner: CommandRunner = vi.fn(async (bin, args) => {
      executedCommands.push({ bin, args });
      if (args.includes('plugin-npm@1.3.0')) {
        fs.writeFileSync(
          path.join(controlFiles.nodeModulesDir, 'plugin-npm', 'package.json'),
          JSON.stringify({ name: 'plugin-npm', version: '1.3.0' }, null, 2),
          'utf8',
        );
      }
      if (args.includes('github:alice/plugin-gh#v1.4.0')) {
        fs.writeFileSync(
          path.join(controlFiles.nodeModulesDir, 'plugin-gh', 'package.json'),
          JSON.stringify({ name: 'plugin-gh', version: '1.4.0' }, null, 2),
          'utf8',
        );
      }
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    });

    const tx = createTransactionService({
      dshHomeDir,
      getEnvironment: () => makeEnv(dshHomeDir, { distribution: 'electron-desktop' }),
      commandRunner,
      platform: 'linux',
    });

    await tx.setPluginPinned({ packageName: 'plugin-pinned', pinned: true });
    await quarantinePlugins(dshHomeDir, 'desktop', [
      {
        id: 'plugin-quarantined',
        packageName: 'plugin-quarantined',
        displayName: 'Quarantined',
        previousVersion: '1.0.0',
        previousEnabled: true,
        reason: 'incompatible',
        targetDshVersion: '0.4.0',
      },
    ]);

    const result = await tx.updatePlugins?.({
      profile: 'desktop',
      plugins: [
        { packageName: 'plugin-npm', targetVersion: '1.3.0', source: 'npm' },
        { packageName: 'plugin-gh', targetVersion: '1.4.0', source: 'github' },
        { packageName: 'plugin-pinned', targetVersion: '1.5.0', source: 'npm' },
        { packageName: 'plugin-local', targetVersion: '1.5.0', source: 'npm' },
        { packageName: 'plugin-tarball', targetVersion: '1.5.0', source: 'npm' },
        { packageName: 'plugin-quarantined', targetVersion: '1.5.0', source: 'npm' },
        { packageName: 'plugin-same', targetVersion: '2.0.0', source: 'npm' },
        { packageName: 'plugin-missing', targetVersion: '1.1.0', source: 'npm' },
      ],
      createSnapshot: true,
      autoRollback: true,
      respectPinned: true,
      approvedByUser: true,
    });

    expect(result).toBeDefined();
    expect(result?.success).toBe(true);
    expect(result?.profile).toBe('desktop');
    expect(result?.snapshotId).toMatch(/^snap-/);
    expect(result?.rolledBack).toBe(false);
    expect(result?.restartRecommended).toBe(true);
    expect(result?.failed).toEqual([]);
    expect(result?.updated).toEqual([
      { packageName: 'plugin-npm', fromVersion: '1.0.0', toVersion: '1.3.0', source: 'npm' },
      { packageName: 'plugin-gh', fromVersion: '1.0.0', toVersion: '1.4.0', source: 'github' },
    ]);
    expect(result?.skipped.map((s) => s.packageName)).toEqual([
      'plugin-pinned',
      'plugin-local',
      'plugin-tarball',
      'plugin-quarantined',
      'plugin-same',
      'plugin-missing',
    ]);

    // Verify exact pnpm add commands: npm pkg@ver + github:owner/repo#vX.Y.Z, NEVER @deepseek-ai/dsh!
    expect(executedCommands).toEqual([
      { bin: 'pnpm', args: ['add', 'plugin-npm@1.3.0'] },
      { bin: 'pnpm', args: ['add', 'github:alice/plugin-gh#v1.4.0'] },
    ]);
    expect(executedCommands.some((c) => c.args.some((a) => a.includes('@deepseek-ai/dsh')))).toBe(
      false,
    );

    // Must NEVER write pending-plan.json even on electron-desktop!
    const helperPaths = resolveUpdateHelperPaths(dshHomeDir);
    expect(fs.existsSync(helperPaths.pendingPlanFile)).toBe(false);

    // Snapshot recorded with trigger: 'auto-upgrade'
    const snapshots = await tx.listSnapshots({ profile: 'desktop' });
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.trigger).toBe('auto-upgrade');
  });

  it('skips snapshot creation when zero actionable plugins remain after filtering', async () => {
    const dshHomeDir = createTempHome();
    seedProfile(dshHomeDir, 'desktop', { 'plugin-pinned': '^1.0.0' }, { 'plugin-pinned': '1.0.0' });
    const commandRunner = vi.fn<CommandRunner>();

    const tx = createTransactionService({
      dshHomeDir,
      getEnvironment: () => makeEnv(dshHomeDir),
      commandRunner,
      platform: 'linux',
    });
    await tx.setPluginPinned({ packageName: 'plugin-pinned', pinned: true });

    const result = await tx.updatePlugins?.({
      plugins: [{ packageName: 'plugin-pinned', targetVersion: '1.2.0' }],
      respectPinned: true,
      createSnapshot: true,
      approvedByUser: true,
    });

    expect(result).toEqual({
      success: true,
      profile: 'desktop',
      updated: [],
      skipped: [
        {
          packageName: 'plugin-pinned',
          reason: expect.any(String),
        },
      ],
      failed: [],
      rolledBack: false,
      restartRecommended: false,
    });
    expect(commandRunner).not.toHaveBeenCalled();
    expect(await tx.listSnapshots({ profile: 'desktop' })).toHaveLength(0);
  });

  it('automatically rolls back from pre-snapshot inside active lock WITHOUT deadlocking when all plugin installs fail (single or batch)', async () => {
    const dshHomeDir = createTempHome();
    seedProfile(dshHomeDir, 'desktop', { 'plugin-boom': '^1.0.0' }, { 'plugin-boom': '1.0.0' });
    const controlFiles = resolveProfileControlFiles(dshHomeDir, 'desktop');
    const originalPkgJson = fs.readFileSync(controlFiles.packageJson, 'utf8');

    const commandRunner: CommandRunner = vi.fn(async (_bin, args) => {
      if (args.includes('plugin-boom@1.2.0')) {
        // Simulate partial mutation to package.json before install exits non-zero
        fs.writeFileSync(
          controlFiles.packageJson,
          JSON.stringify({ name: 'corrupted-mid-flight', dependencies: {} }),
          'utf8',
        );
        return { stdout: '', stderr: 'ERR_PNPM_IGNORED_BUILDS', exitCode: 1 };
      }
      // Offline restore sync during rollback
      return { stdout: 'offline sync ok', stderr: '', exitCode: 0 };
    });

    const tx = createTransactionService({
      dshHomeDir,
      getEnvironment: () => makeEnv(dshHomeDir),
      commandRunner,
      platform: 'linux',
    });

    const result = await tx.updatePlugins?.({
      plugins: [{ packageName: 'plugin-boom', targetVersion: '1.2.0', source: 'npm' }],
      createSnapshot: true,
      autoRollback: true,
      approvedByUser: true,
    });

    expect(result?.success).toBe(false);
    expect(result?.rolledBack).toBe(true);
    expect(result?.snapshotId).toMatch(/^snap-/);
    expect(result?.updated).toEqual([]);
    expect(result?.failed).toHaveLength(1);
    expect(result?.failed[0]?.packageName).toBe('plugin-boom');
    expect(result?.restartRecommended).toBe(false);

    // package.json was cleanly restored to original bytes & lock was released (zero deadlock)
    expect(fs.readFileSync(controlFiles.packageJson, 'utf8')).toBe(originalPkgJson);
    const lockInspection = await inspectLockfile(dshHomeDir);
    expect(lockInspection.exists).toBe(false);
  });

  it('[v0.2.2] isolates per-plugin failures in a 3-plugin batch: restores only the failing step control files while preserving succeeded plugins 1 & 3', async () => {
    const dshHomeDir = createTempHome();
    seedProfile(
      dshHomeDir,
      'desktop',
      {
        'plugin-one': '^1.0.0',
        'plugin-two-fail': '^1.0.0',
        'plugin-three': '^1.0.0',
      },
      {
        'plugin-one': '1.0.0',
        'plugin-two-fail': '1.0.0',
        'plugin-three': '1.0.0',
      },
    );
    const controlFiles = resolveProfileControlFiles(dshHomeDir, 'desktop');
    const originalPatchYml = 'plugins:\n  plugin-one: {}\n';
    fs.writeFileSync(controlFiles.cordisPatch, originalPatchYml, 'utf8');

    const executedCommands: Array<{ bin: string; args: readonly string[] }> = [];
    const commandRunner: CommandRunner = vi.fn(async (bin, args) => {
      executedCommands.push({ bin, args });
      if (args.includes('plugin-one@1.1.0')) {
        const pkg = JSON.parse(fs.readFileSync(controlFiles.packageJson, 'utf8')) as {
          dependencies: Record<string, string>;
        };
        pkg.dependencies['plugin-one'] = '^1.1.0';
        fs.writeFileSync(controlFiles.packageJson, JSON.stringify(pkg, null, 2), 'utf8');
        fs.writeFileSync(
          path.join(controlFiles.nodeModulesDir, 'plugin-one', 'package.json'),
          JSON.stringify({ name: 'plugin-one', version: '1.1.0' }, null, 2),
          'utf8',
        );
        return { stdout: 'installed plugin-one', stderr: '', exitCode: 0 };
      }
      if (args.includes('plugin-two-fail@1.2.0')) {
        // Simulate partial mid-flight corruption across package.json, pnpm-lock.yaml, and cordis.patch.yml
        fs.writeFileSync(
          controlFiles.packageJson,
          JSON.stringify({ name: 'corrupted-by-plugin-two', dependencies: {} }),
          'utf8',
        );
        fs.writeFileSync(controlFiles.pnpmLock, 'CORRUPTED_LOCKFILE\n', 'utf8');
        fs.writeFileSync(controlFiles.cordisPatch, 'CORRUPTED_PATCH: true\n', 'utf8');
        return {
          stdout: '',
          stderr: 'ERR_PNPM_FETCH_404 Failed at /Users/alice/.dsh/profiles/desktop/package.json',
          exitCode: 1,
        };
      }
      if (args.includes('plugin-three@1.3.0')) {
        const pkg = JSON.parse(fs.readFileSync(controlFiles.packageJson, 'utf8')) as {
          dependencies: Record<string, string>;
        };
        pkg.dependencies['plugin-three'] = '^1.3.0';
        fs.writeFileSync(controlFiles.packageJson, JSON.stringify(pkg, null, 2), 'utf8');
        fs.writeFileSync(
          path.join(controlFiles.nodeModulesDir, 'plugin-three', 'package.json'),
          JSON.stringify({ name: 'plugin-three', version: '1.3.0' }, null, 2),
          'utf8',
        );
        return { stdout: 'installed plugin-three', stderr: '', exitCode: 0 };
      }
      // Offline sync after step-2 manifest restore
      return { stdout: 'offline sync ok', stderr: '', exitCode: 0 };
    });

    const tx = createTransactionService({
      dshHomeDir,
      getEnvironment: () => makeEnv(dshHomeDir),
      commandRunner,
      platform: 'linux',
    });

    const result = await tx.updatePlugins?.({
      plugins: [
        { packageName: 'plugin-one', targetVersion: '1.1.0', source: 'npm' },
        { packageName: 'plugin-two-fail', targetVersion: '1.2.0', source: 'npm' },
        { packageName: 'plugin-three', targetVersion: '1.3.0', source: 'npm' },
      ],
      createSnapshot: true,
      autoRollback: true,
      approvedByUser: true,
    });

    // Partial success: plugin-one & plugin-three succeeded; plugin-two-fail recorded individually; batch NOT rolled back!
    expect(result?.success).toBe(true);
    expect(result?.rolledBack).toBe(false);
    expect(result?.restartRecommended).toBe(true);
    expect(result?.snapshotId).toMatch(/^snap-/);
    expect(result?.updated).toEqual([
      { packageName: 'plugin-one', fromVersion: '1.0.0', toVersion: '1.1.0', source: 'npm' },
      { packageName: 'plugin-three', fromVersion: '1.0.0', toVersion: '1.3.0', source: 'npm' },
    ]);
    expect(result?.failed).toHaveLength(1);
    expect(result?.failed[0]?.packageName).toBe('plugin-two-fail');
    expect(result?.failed[0]?.error).toContain('ERR_PNPM_FETCH_404');
    expect(result?.failed[0]?.error).not.toContain('/Users/alice');

    // Only 1 pre-batch snapshot was created
    expect(await tx.listSnapshots({ profile: 'desktop' })).toHaveLength(1);

    // Final on-disk package.json preserves BOTH plugin-one (^1.1.0) & plugin-three (^1.3.0) and original plugin-two-fail (^1.0.0)
    const finalPkg = JSON.parse(fs.readFileSync(controlFiles.packageJson, 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(finalPkg.dependencies).toEqual({
      'plugin-one': '^1.1.0',
      'plugin-two-fail': '^1.0.0',
      'plugin-three': '^1.3.0',
    });
    // cordis.patch.yml & pnpm-lock.yaml were restored from plugin-two-fail's corruption
    expect(fs.readFileSync(controlFiles.cordisPatch, 'utf8')).toBe(originalPatchYml);
    expect(fs.readFileSync(controlFiles.pnpmLock, 'utf8')).toBe('lockfileVersion: 9.0\n');

    // Verify per-plugin sequential execution + offline restore between step 2 & step 3
    expect(executedCommands).toEqual([
      { bin: 'pnpm', args: ['add', 'plugin-one@1.1.0'] },
      { bin: 'pnpm', args: ['add', 'plugin-two-fail@1.2.0'] },
      { bin: 'pnpm', args: ['install', '--offline', '--frozen-lockfile'] },
      { bin: 'pnpm', args: ['add', 'plugin-three@1.3.0'] },
    ]);

    // Lock cleanly released
    const lockInspection = await inspectLockfile(dshHomeDir);
    expect(lockInspection.exists).toBe(false);
  });

  it('[P2-1 & P2-2] reads actual on-disk installed version first (falling back to requestedTargetVersion only if unreadable) and supports codeload.github.com URLs', async () => {
    const dshHomeDir = createTempHome();
    seedProfile(
      dshHomeDir,
      'desktop',
      {
        'plugin-disk-actual': '^1.0.0',
        'plugin-unreadable-after': '^1.0.0',
        'plugin-codeload-v':
          'https://codeload.github.com/alice/plugin-codeload-v/tar.gz/refs/tags/v1.0.0',
        'plugin-codeload-nov': 'https://codeload.github.com/alice/plugin-codeload-nov/tar.gz/1.0.0',
      },
      {
        'plugin-disk-actual': '1.0.0',
        'plugin-unreadable-after': '1.0.0',
        'plugin-codeload-v': '1.0.0',
        'plugin-codeload-nov': '1.0.0',
      },
    );

    const controlFiles = resolveProfileControlFiles(dshHomeDir, 'desktop');
    const executedCommands: Array<{ bin: string; args: readonly string[] }> = [];
    const commandRunner: CommandRunner = vi.fn(async (bin, args) => {
      executedCommands.push({ bin, args });
      if (args.includes('plugin-disk-actual@1.3.0')) {
        // Simulate actual on-disk version differing from requestedTargetVersion
        fs.writeFileSync(
          path.join(controlFiles.nodeModulesDir, 'plugin-disk-actual', 'package.json'),
          JSON.stringify({ name: 'plugin-disk-actual', version: '1.3.2' }, null, 2),
          'utf8',
        );
      }
      if (args.includes('plugin-unreadable-after@1.5.0')) {
        // Remove package.json so disk read fails and falls back to requestedTargetVersion
        fs.rmSync(
          path.join(controlFiles.nodeModulesDir, 'plugin-unreadable-after', 'package.json'),
        );
      }
      if (args.includes('github:alice/plugin-codeload-v#v1.4.0')) {
        fs.writeFileSync(
          path.join(controlFiles.nodeModulesDir, 'plugin-codeload-v', 'package.json'),
          JSON.stringify({ name: 'plugin-codeload-v', version: '1.4.0' }, null, 2),
          'utf8',
        );
      }
      if (args.includes('github:alice/plugin-codeload-nov#1.6.0')) {
        fs.writeFileSync(
          path.join(controlFiles.nodeModulesDir, 'plugin-codeload-nov', 'package.json'),
          JSON.stringify({ name: 'plugin-codeload-nov', version: '1.6.0' }, null, 2),
          'utf8',
        );
      }
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    });

    const tx = createTransactionService({
      dshHomeDir,
      getEnvironment: () => makeEnv(dshHomeDir),
      commandRunner,
      platform: 'linux',
    });

    const result = await tx.updatePlugins?.({
      profile: 'desktop',
      plugins: [
        { packageName: 'plugin-disk-actual', targetVersion: '1.3.0', source: 'npm' },
        { packageName: 'plugin-unreadable-after', targetVersion: '1.5.0', source: 'npm' },
        { packageName: 'plugin-codeload-v', targetVersion: '1.4.0', source: 'github' },
        { packageName: 'plugin-codeload-nov', targetVersion: '1.6.0', source: 'github' },
      ],
      createSnapshot: true,
      autoRollback: true,
      approvedByUser: true,
    });

    expect(result?.success).toBe(true);
    expect(result?.skipped).toEqual([]);
    expect(result?.updated).toEqual([
      {
        packageName: 'plugin-disk-actual',
        fromVersion: '1.0.0',
        toVersion: '1.3.2',
        source: 'npm',
      },
      {
        packageName: 'plugin-unreadable-after',
        fromVersion: '1.0.0',
        toVersion: '1.5.0',
        source: 'npm',
      },
      {
        packageName: 'plugin-codeload-v',
        fromVersion: '1.0.0',
        toVersion: '1.4.0',
        source: 'github',
      },
      {
        packageName: 'plugin-codeload-nov',
        fromVersion: '1.0.0',
        toVersion: '1.6.0',
        source: 'github',
      },
    ]);
    expect(executedCommands).toEqual([
      { bin: 'pnpm', args: ['add', 'plugin-disk-actual@1.3.0'] },
      { bin: 'pnpm', args: ['add', 'plugin-unreadable-after@1.5.0'] },
      { bin: 'pnpm', args: ['add', 'github:alice/plugin-codeload-v#v1.4.0'] },
      { bin: 'pnpm', args: ['add', 'github:alice/plugin-codeload-nov#1.6.0'] },
    ]);
  });

  it('[v0.2.4] cleans up dangling symlinks created during a failing batch step via lstat in restoreControlFileFromBackup', async () => {
    const dshHomeDir = createTempHome();
    seedProfile(
      dshHomeDir,
      'desktop',
      {
        'plugin-ok': '^1.0.0',
        'plugin-dangling-fail': '^1.0.0',
      },
      {
        'plugin-ok': '1.0.0',
        'plugin-dangling-fail': '1.0.0',
      },
    );
    const controlFiles = resolveProfileControlFiles(dshHomeDir, 'desktop');
    // Ensure cordis.patch.yml does NOT exist before the batch starts (so backup is null).
    expect(fs.existsSync(controlFiles.cordisPatch)).toBe(false);

    let symlinkCreated = false;
    const commandRunner: CommandRunner = vi.fn(async (_bin, args) => {
      if (args.includes('plugin-ok@1.1.0')) {
        fs.writeFileSync(
          path.join(controlFiles.nodeModulesDir, 'plugin-ok', 'package.json'),
          JSON.stringify({ name: 'plugin-ok', version: '1.1.0' }, null, 2),
          'utf8',
        );
        return { stdout: 'ok', stderr: '', exitCode: 0 };
      }
      if (args.includes('plugin-dangling-fail@1.2.0')) {
        // Simulate a failing step creating a dangling symlink at cordis.patch.yml
        // (where fs.existsSync returns false, but lstat detects the dangling link!).
        try {
          fs.symlinkSync(
            path.join(controlFiles.profileDir, 'nonexistent-target.yml'),
            controlFiles.cordisPatch,
          );
          symlinkCreated = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException | null)?.code !== 'EPERM') {
            throw err;
          }
        }
        return { stdout: '', stderr: 'install failed mid-step', exitCode: 1 };
      }
      return { stdout: 'offline sync ok', stderr: '', exitCode: 0 };
    });

    const tx = createTransactionService({
      dshHomeDir,
      getEnvironment: () => makeEnv(dshHomeDir),
      commandRunner,
      platform: 'linux',
    });

    const result = await tx.updatePlugins?.({
      profile: 'desktop',
      plugins: [
        { packageName: 'plugin-ok', targetVersion: '1.1.0', source: 'npm' },
        { packageName: 'plugin-dangling-fail', targetVersion: '1.2.0', source: 'npm' },
      ],
      createSnapshot: true,
      autoRollback: true,
      approvedByUser: true,
    });

    expect(result?.success).toBe(true);
    expect(result?.updated).toHaveLength(1);
    expect(result?.failed).toHaveLength(1);

    if (symlinkCreated) {
      // Dangling symlink MUST be removed (lstat throws ENOENT), not left orphaned!
      expect(() => fs.lstatSync(controlFiles.cordisPatch)).toThrow(/ENOENT/);
    }
  });
});
