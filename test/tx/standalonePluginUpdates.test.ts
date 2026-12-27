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

    const executedCommands: Array<{ bin: string; args: readonly string[] }> = [];
    const commandRunner: CommandRunner = vi.fn(async (bin, args) => {
      executedCommands.push({ bin, args });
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

  it('automatically rolls back from pre-snapshot inside active lock WITHOUT deadlocking when plugin install fails', async () => {
    const dshHomeDir = createTempHome();
    seedProfile(
      dshHomeDir,
      'desktop',
      { 'plugin-ok': '^1.0.0', 'plugin-boom': '^1.0.0' },
      { 'plugin-ok': '1.0.0', 'plugin-boom': '1.0.0' },
    );
    const controlFiles = resolveProfileControlFiles(dshHomeDir, 'desktop');
    const originalPkgJson = fs.readFileSync(controlFiles.packageJson, 'utf8');

    const commandRunner: CommandRunner = vi.fn(async (_bin, args) => {
      if (args.includes('plugin-ok@1.1.0')) {
        // Simulate partial mutation to package.json before second plugin fails
        fs.writeFileSync(
          controlFiles.packageJson,
          JSON.stringify({ name: 'corrupted-mid-flight', dependencies: {} }),
          'utf8',
        );
        return { stdout: 'installed plugin-ok', stderr: '', exitCode: 0 };
      }
      if (args.includes('plugin-boom@1.2.0')) {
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
      plugins: [
        { packageName: 'plugin-ok', targetVersion: '1.1.0', source: 'npm' },
        { packageName: 'plugin-boom', targetVersion: '1.2.0', source: 'npm' },
      ],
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
});
