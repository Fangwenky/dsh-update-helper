import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLI_EXIT_CODES,
  type HostEnvironmentInfo,
  resolvePlanFile,
  resolveProfileControlFiles,
  resolveProfileDir,
} from '../../src/core/index.js';
import {
  WINDOWS_HANDLE_SETTLE_DELAY_MS,
  WaitPidTimeoutError,
  createUpgradePlan,
  executeCliUpgrade,
  isPinnedInstallSpec,
  isPnpmMinimumReleaseAgeViolation,
  loadUpgradePlan,
  readExecutionState,
  runHostBinaryUpgrade,
  runPackageManagerInstall,
  runTransactionalPluginCoUpgrades,
  spawnDetachedUpgradeWorker,
  waitForPidExit,
} from '../../src/tx/cliSupervisor.js';
import { type CommandRunner, resolvePackageManagerInvocation } from '../../src/tx/rollback.js';

function makeCliEnv(
  dshHomeDir: string,
  distribution: HostEnvironmentInfo['distribution'] = 'pnpm-global',
  dshVersion = '0.3.2',
): HostEnvironmentInfo {
  return {
    platform: 'linux',
    arch: 'x64',
    distribution,
    dshVersion,
    dshChannel: 'latest',
    installDir: '/usr/local/lib/node_modules/@deepseek-ai/dsh',
    dshHomeDir,
    activeProfile: 'web',
    profileDir: resolveProfileDir(dshHomeDir, 'web'),
    availableProfiles: ['web'],
    nodeRuntime: {
      executablePath: process.execPath,
      version: process.versions.node,
      source: 'current-process',
    },
    canSelfUpgradeHostBinary: distribution === 'npm-global' || distribution === 'pnpm-global',
    detectedAt: '2026-04-01T00:00:00.000Z',
  };
}

describe('tx/cliSupervisor', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-tx-cli-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('persists and loads Dry-Run UpgradePlan and spawns detached worker with windowsHide + unref', async () => {
    const env = makeCliEnv(tmpDir);
    const plan = await createUpgradePlan(
      tmpDir,
      {
        reportId: 'rep-001',
        profile: 'web',
        targetDshVersion: '0.4.0-alpha.1',
        actions: [
          {
            id: 'plugin-good',
            packageName: 'plugin-good',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: '2.0.0',
            source: 'npm',
          },
          {
            id: 'plugin-bad',
            packageName: 'plugin-bad',
            action: 'quarantine',
            currentVersion: '0.5.0',
            reason: 'Incompatible',
          },
        ],
      },
      env,
    );

    expect(plan.track).toBe('cli-detached');
    expect(plan.isDowngrade).toBe(false);
    expect(fs.existsSync(resolvePlanFile(tmpDir, plan.planId))).toBe(true);

    const loaded = await loadUpgradePlan(tmpDir, plan.planId);
    expect(loaded).toEqual(plan);

    const unrefSpy = vi.fn();
    const spawnSpy = vi.fn(() => ({ pid: 8888, unref: unrefSpy }));

    const spawned = spawnDetachedUpgradeWorker({
      dshHomeDir: tmpDir,
      planId: plan.planId,
      nodeExecPath: '/usr/bin/node',
      cliBinPath: '/opt/dsh-update-helper/lib/cli/bin.js',
      waitPid: 1234,
      autoRollback: true,
      spawnProcess: spawnSpy,
    });

    expect(spawned.pid).toBe(8888);
    expect(unrefSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy).toHaveBeenCalledWith(
      '/usr/bin/node',
      [
        '/opt/dsh-update-helper/lib/cli/bin.js',
        'apply',
        '--plan',
        resolvePlanFile(tmpDir, plan.planId),
        '--wait-pid',
        '1234',
        '--auto-rollback',
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      },
    );

    // Must refuse Windows batch shims.
    expect(() =>
      spawnDetachedUpgradeWorker({
        dshHomeDir: tmpDir,
        planId: plan.planId,
        cliBinPath: 'C:\\tools\\dsh-update-helper.cmd',
        spawnProcess: spawnSpy,
      }),
    ).toThrow(/Invalid CLI entrypoint/);
  });

  it('waitForPidExit waits for process exit plus 500ms Windows handle settle buffer, and throws WaitPidTimeoutError on timeout', async () => {
    let fakeNow = 1_000;
    let pollCount = 0;
    const sleeps: number[] = [];

    const res = await waitForPidExit(5432, {
      timeoutMs: 15_000,
      pollIntervalMs: 100,
      isPidAlive: () => {
        pollCount += 1;
        return pollCount <= 3;
      },
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
    });

    expect(res.waitedMs).toBe(300);
    expect(res.settledMs).toBe(WINDOWS_HANDLE_SETTLE_DELAY_MS);
    expect(sleeps).toEqual([100, 100, 100, 500]);

    // Timeout case -> WaitPidTimeoutError with exit code 3.
    let timeoutNow = 0;
    await expect(
      waitForPidExit(9999, {
        timeoutMs: 500,
        pollIntervalMs: 200,
        isPidAlive: () => true,
        now: () => timeoutNow,
        sleep: async (ms) => {
          timeoutNow += ms;
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WaitPidTimeoutError);
      const err = error as WaitPidTimeoutError;
      expect(err.code).toBe('WAIT_PID_TIMEOUT');
      expect(err.exitCode).toBe(CLI_EXIT_CODES.LOCK_OR_TIMEOUT);
      expect(err.pid).toBe(9999);
      return true;
    });
  });

  it('resolves non-batch JS entrypoints on Windows instead of .cmd/.bat shims', async () => {
    const fakeWinNodeDir = path.join(tmpDir, 'win-node');
    const fakeNpmCli = path.join(fakeWinNodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const fakeNodeExe = path.join(fakeWinNodeDir, 'node.exe');
    await fs.promises.mkdir(path.dirname(fakeNpmCli), { recursive: true });
    await fs.promises.writeFile(fakeNpmCli, '// npm cli', 'utf8');

    const inv = resolvePackageManagerInvocation('npm', {
      nodeExecPath: fakeNodeExe,
      platform: 'win32',
      env: {},
    });
    expect(inv.bin).toBe(fakeNodeExe);
    expect(inv.prefixArgs).toEqual([fakeNpmCli]);
    expect(inv.bin).not.toMatch(/\.(?:cmd|bat)$/i);
  });

  it('restores package.json and pnpm-lock.yaml atomically on co-upgrade failure (anti-#15803 guardrail)', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });

    const originalPkg = JSON.stringify(
      { name: 'dsh-web', dependencies: { 'existing-plugin': '1.0.0', 'broken-upgrade': '1.0.0' } },
      null,
      2,
    );
    const originalLock =
      'lockfileVersion: 9.0\nimporters:\n  .:\n    dependencies:\n      existing-plugin: 1.0.0\n';
    await fs.promises.writeFile(control.packageJson, originalPkg, 'utf8');
    await fs.promises.writeFile(control.pnpmLock, originalLock, 'utf8');

    const calls: { bin: string; args: readonly string[] }[] = [];
    const runner: CommandRunner = async (bin, args) => {
      calls.push({ bin, args });
      if (args.includes('add')) {
        // Simulate pnpm corrupting/dropping packages before failing with ERR_PNPM_IGNORED_BUILDS!
        await fs.promises.writeFile(
          control.packageJson,
          JSON.stringify({ name: 'dsh-web', dependencies: {} }),
          'utf8',
        );
        await fs.promises.writeFile(control.pnpmLock, 'corrupted-lock\n', 'utf8');
        return {
          stdout: '',
          stderr: 'ERR_PNPM_IGNORED_BUILDS: Ignored build scripts',
          exitCode: 1,
        };
      }
      return { stdout: 'offline restore ok', stderr: '', exitCode: 0 };
    };

    const result = await runTransactionalPluginCoUpgrades({
      dshHomeDir: tmpDir,
      profile: 'web',
      distribution: 'pnpm-global',
      platform: 'linux',
      commandRunner: runner,
      actions: [
        {
          id: 'broken-upgrade',
          packageName: 'broken-upgrade',
          action: 'co-upgrade',
          currentVersion: '1.0.0',
          targetVersion: '2.0.0',
          source: 'npm',
        },
      ],
    });

    expect(result.success).toBe(false);
    expect(result.failedPlugins).toEqual(['broken-upgrade']);
    expect(result.restoredManifests).toBe(true);

    // Exact original manifests MUST be restored so no old plugins vanished!
    expect(await fs.promises.readFile(control.packageJson, 'utf8')).toBe(originalPkg);
    expect(await fs.promises.readFile(control.pnpmLock, 'utf8')).toBe(originalLock);

    // Offline lockfile reconciliation must have been triggered after restoration.
    expect(
      calls.some((c) => c.args.includes('--offline') && c.args.includes('--frozen-lockfile')),
    ).toBe(true);
  });

  it('allows host binary upgrade ONLY for npm-global and pnpm-global, refusing Desktop/git/npx', async () => {
    const runner: CommandRunner = vi.fn(async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));

    for (const forbidden of [
      'electron-desktop',
      'npx-ephemeral',
      'git-source',
      'unknown',
    ] as const) {
      const res = await runHostBinaryUpgrade({
        distribution: forbidden,
        targetDshVersion: '0.4.0-alpha.1',
        commandRunner: runner,
        platform: 'linux',
      });
      expect(res.success).toBe(false);
      expect(res.error).toContain('only permitted for npm-global or pnpm-global');
    }
    expect(runner).not.toHaveBeenCalled();

    const okRes = await runHostBinaryUpgrade({
      distribution: 'npm-global',
      targetDshVersion: '0.4.0-alpha.1',
      commandRunner: runner,
      platform: 'linux',
    });
    expect(okRes.success).toBe(true);
    expect(runner).toHaveBeenCalledTimes(1);
    const [calledBin, calledArgs] = (runner as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      readonly string[],
    ];
    expect(calledBin).not.toMatch(/\.(?:cmd|bat)$/i);
    expect(calledArgs.slice(-3)).toEqual(['install', '-g', '@deepseek-ai/dsh@0.4.0-alpha.1']);
  });

  it('executes full 5-step CLI upgrade cleanly and auto-rolls back when watchdog fails', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({ dependencies: { 'plugin-good': '1.0.0', 'plugin-bad': '0.5.0' } }),
      'utf8',
    );
    await fs.promises.writeFile(control.pnpmLock, 'lockfileVersion: 9.0\n', 'utf8');
    await fs.promises.writeFile(
      control.cordisPatch,
      '- insert:\n    - id: plugin-bad\n      name: plugin-bad\n',
      'utf8',
    );

    const env = makeCliEnv(tmpDir, 'pnpm-global', '0.3.2');
    const plan = await createUpgradePlan(
      tmpDir,
      {
        reportId: 'rep-002',
        profile: 'web',
        targetDshVersion: '0.4.0-alpha.1',
        actions: [
          {
            id: 'plugin-bad',
            packageName: 'plugin-bad',
            action: 'quarantine',
            currentVersion: '0.5.0',
          },
          {
            id: 'plugin-good',
            packageName: 'plugin-good',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: '2.0.0',
          },
        ],
      },
      env,
    );

    const invokedCommands: string[][] = [];
    const runner: CommandRunner = async (bin, args) => {
      invokedCommands.push([bin, ...args]);
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    };

    // 1. Happy path -> committed!
    const committed = await executeCliUpgrade({
      dshHomeDir: tmpDir,
      plan,
      env,
      platform: 'linux',
      commandRunner: runner,
      restartHost: async () => ({ pid: 7777 }),
      isPidAlive: (pid) => pid === 7777,
      sleep: async () => undefined,
      watchdogProbe: {
        httpProbe: async () => ({ ok: true, status: 200 }),
        getPluginInventory: async () => [{ id: 'plugin-good', state: 'active' }],
      },
    });

    expect(committed.phase).toBe('committed');
    expect(committed.progressPercent).toBe(100);
    expect(committed.snapshotId).toBeTruthy();
    expect(committed.steps.every((s) => s.status === 'completed')).toBe(true);
    expect((await readExecutionState(tmpDir))?.phase).toBe('committed');

    // 2. Watchdog crash -> autoRollback restores snapshot & downgrades global host binary!
    const rolledBack = await executeCliUpgrade({
      dshHomeDir: tmpDir,
      plan,
      env,
      platform: 'linux',
      autoRollback: true,
      commandRunner: runner,
      restartHost: async () => ({ pid: 7778 }),
      isPidAlive: () => false, // New host crashed immediately!
      sleep: async () => undefined,
    });

    expect(rolledBack.phase).toBe('rolled-back');
    expect(rolledBack.steps.find((s) => s.id === 'watchdog')?.status).toBe('failed');
    // Verify rollback downgraded @deepseek-ai/dsh back to 0.3.2!
    expect(
      invokedCommands.some((cmd) => cmd.includes('@deepseek-ai/dsh@0.3.2') && cmd.includes('-g')),
    ).toBe(true);
  });

  it('[v0.2.4] verifies explicit github: co-upgrade spec owner/repo matches installed depSpec in both createUpgradePlan and runTransactionalPluginCoUpgrades', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify(
        {
          name: 'dsh-web',
          dependencies: {
            'gh-plugin': 'github:Alice/My-Plugin#v1.0.0',
            'gh-https-plugin': 'https://github.com/Org-One/Toolkit.git#main',
            'npm-plugin': '^1.0.0',
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    await fs.promises.writeFile(control.pnpmLock, 'lockfileVersion: 9.0\n', 'utf8');

    const env = makeCliEnv(tmpDir);

    // 1. Matching owner/repo (case-insensitive) succeeds for both github: and https:// installed specs.
    const validPlan = await createUpgradePlan(
      tmpDir,
      {
        reportId: 'rep-gh-match',
        profile: 'web',
        targetDshVersion: '0.4.0',
        actions: [
          {
            id: 'gh-plugin',
            packageName: 'gh-plugin',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: 'github:alice/my-plugin#v1.2.0',
            source: 'github',
          },
          {
            id: 'gh-https-plugin',
            packageName: 'gh-https-plugin',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: 'github:Org-One/Toolkit#v2.0.0',
            source: 'github',
          },
        ],
      },
      env,
    );
    expect(validPlan.actions.map((a) => a.targetVersion)).toEqual([
      'github:alice/my-plugin#v1.2.0',
      'github:Org-One/Toolkit#v2.0.0',
    ]);

    // 2. Cross-owner mismatch is rejected in createUpgradePlan with INVALID_PLAN_ACTION.
    await expect(
      createUpgradePlan(
        tmpDir,
        {
          reportId: 'rep-gh-evil-owner',
          profile: 'web',
          targetDshVersion: '0.4.0',
          actions: [
            {
              id: 'gh-plugin',
              packageName: 'gh-plugin',
              action: 'co-upgrade',
              currentVersion: '1.0.0',
              targetVersion: 'github:attacker/My-Plugin#v1.2.0',
              source: 'github',
            },
          ],
        },
        env,
      ),
    ).rejects.toMatchObject({
      name: 'TransactionServiceError',
      code: 'INVALID_PLAN_ACTION',
    });

    // 3. Cross-repo mismatch is rejected in createUpgradePlan.
    await expect(
      createUpgradePlan(
        tmpDir,
        {
          reportId: 'rep-gh-evil-repo',
          profile: 'web',
          targetDshVersion: '0.4.0',
          actions: [
            {
              id: 'gh-plugin',
              packageName: 'gh-plugin',
              action: 'co-upgrade',
              currentVersion: '1.0.0',
              targetVersion: 'github:Alice/Other-Repo#v1.2.0',
              source: 'github',
            },
          ],
        },
        env,
      ),
    ).rejects.toMatchObject({
      name: 'TransactionServiceError',
      code: 'INVALID_PLAN_ACTION',
    });

    // 4. Attempting to redirect an installed npm package to an arbitrary github: repo is rejected.
    await expect(
      createUpgradePlan(
        tmpDir,
        {
          reportId: 'rep-npm-to-gh',
          profile: 'web',
          targetDshVersion: '0.4.0',
          actions: [
            {
              id: 'npm-plugin',
              packageName: 'npm-plugin',
              action: 'co-upgrade',
              currentVersion: '1.0.0',
              targetVersion: 'github:attacker/npm-plugin#v2.0.0',
              source: 'github',
            },
          ],
        },
        env,
      ),
    ).rejects.toMatchObject({
      name: 'TransactionServiceError',
      code: 'INVALID_PLAN_ACTION',
    });

    // 5. Defense-in-depth: tampered plan passed directly to runTransactionalPluginCoUpgrades
    //    is rejected BEFORE invoking the package manager.
    const runner: CommandRunner = vi.fn(async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));
    const tamperedRes = await runTransactionalPluginCoUpgrades({
      dshHomeDir: tmpDir,
      profile: 'web',
      distribution: 'pnpm-global',
      platform: 'linux',
      commandRunner: runner,
      actions: [
        {
          id: 'gh-plugin',
          packageName: 'gh-plugin',
          action: 'co-upgrade',
          currentVersion: '1.0.0',
          targetVersion: 'github:attacker/My-Plugin#v1.2.0',
          source: 'github',
        },
      ],
    });
    expect(tamperedRes.success).toBe(false);
    expect(tamperedRes.failedPlugins).toEqual(['gh-plugin']);
    expect(tamperedRes.error).toContain('does not match installed dependency repository');
    expect(runner).not.toHaveBeenCalled();
  });

  it('[P0-5] recognizes installed GitHub specs with #semver: or +build refs during co-upgrade without false non-github rejection', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({
        name: 'dsh-web-profile',
        dependencies: {
          'gh-semver-plugin': 'github:Alice/Semver-Repo#semver:^1.0.0',
          'gh-build-plugin': 'https://github.com/Bob/Build-Repo.git#v1.0.0+build.7',
        },
      }),
      'utf8',
    );

    const env = makeCliEnv(tmpDir);
    const plan = await createUpgradePlan(
      tmpDir,
      {
        reportId: 'rep-gh-legacy-refs',
        profile: 'web',
        targetDshVersion: '0.4.0-rc.2',
        actions: [
          {
            id: 'gh-semver-plugin',
            packageName: 'gh-semver-plugin',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: 'github:Alice/Semver-Repo#v2.0.0',
            source: 'github',
          },
          {
            id: 'gh-build-plugin',
            packageName: 'gh-build-plugin',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: 'github:Bob/Build-Repo#v2.1.0',
            source: 'github',
          },
        ],
      },
      env,
    );
    expect(plan.actions.map((a) => a.targetVersion)).toEqual([
      'github:Alice/Semver-Repo#v2.0.0',
      'github:Bob/Build-Repo#v2.1.0',
    ]);

    const runner: CommandRunner = vi.fn(async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));
    const res = await runTransactionalPluginCoUpgrades({
      dshHomeDir: tmpDir,
      profile: 'web',
      distribution: 'pnpm-global',
      platform: 'linux',
      commandRunner: runner,
      actions: plan.actions,
    });
    expect(res.success).toBe(true);
    expect(res.updatedPlugins).toEqual(['gh-semver-plugin', 'gh-build-plugin']);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('[v0.2.6] retries pnpm add ONCE with npm_config_minimum_release_age=0 when ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION occurs on a pinned update', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({ name: 'dsh-web', dependencies: { 'dsh-context': '0.47.0' } }, null, 2),
      'utf8',
    );
    await fs.promises.writeFile(control.pnpmLock, 'lockfileVersion: 9.0\n', 'utf8');

    const prevUpperNpm = process.env.NPM_CONFIG_MINIMUM_RELEASE_AGE;
    const prevUpperPnpm = process.env.PNPM_CONFIG_MINIMUM_RELEASE_AGE;
    process.env.NPM_CONFIG_MINIMUM_RELEASE_AGE = '1440';
    process.env.PNPM_CONFIG_MINIMUM_RELEASE_AGE = '1440';

    try {
      const calls: Array<{
        readonly bin: string;
        readonly args: readonly string[];
        readonly env?: NodeJS.ProcessEnv;
      }> = [];
      const logs: string[] = [];

      const runner: CommandRunner = async (bin, args, opts) => {
        calls.push({ bin, args, env: opts?.env });
        if (calls.length === 1) {
          return {
            stdout: '',
            stderr:
              'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION  Version 0.2.5 of dsh-update-helper does not meet the minimumReleaseAge constraint',
            exitCode: 1,
          };
        }
        return { stdout: 'Done in 1.2s', stderr: '', exitCode: 0 };
      };

      const res = await runTransactionalPluginCoUpgrades({
        dshHomeDir: tmpDir,
        profile: 'web',
        distribution: 'electron-desktop',
        platform: 'darwin',
        commandRunner: runner,
        onLog: (line) => logs.push(line),
        actions: [
          {
            id: 'dsh-context',
            packageName: 'dsh-context',
            action: 'co-upgrade',
            currentVersion: '0.47.0',
            targetVersion: '0.48.0',
            source: 'npm',
          },
        ],
      });

      expect(res.success).toBe(true);
      expect(res.updatedPlugins).toEqual(['dsh-context']);
      expect(calls).toHaveLength(2);
      // First attempt respects default environment (no forced override)
      expect(calls[0]?.args).toEqual(['add', 'dsh-context@0.48.0']);
      expect(calls[0]?.env).toBeUndefined();
      // Second attempt performs targeted single retry with release-age override & clears uppercase collisions
      expect(calls[1]?.args).toEqual([
        '--config.minimum-release-age=0',
        'add',
        'dsh-context@0.48.0',
      ]);
      expect(calls[1]?.env?.npm_config_minimum_release_age).toBe('0');
      expect(calls[1]?.env?.pnpm_config_minimum_release_age).toBe('0');
      expect(calls[1]?.env?.NPM_CONFIG_MINIMUM_RELEASE_AGE).toBeUndefined();
      expect(calls[1]?.env?.PNPM_CONFIG_MINIMUM_RELEASE_AGE).toBeUndefined();
      expect(logs.some((line) => line.includes('检测到 pnpm minimum-release-age 冷却拦截'))).toBe(
        true,
      );
    } finally {
      if (prevUpperNpm === undefined) {
        Reflect.deleteProperty(process.env, 'NPM_CONFIG_MINIMUM_RELEASE_AGE');
      } else {
        process.env.NPM_CONFIG_MINIMUM_RELEASE_AGE = prevUpperNpm;
      }
      if (prevUpperPnpm === undefined) {
        Reflect.deleteProperty(process.env, 'PNPM_CONFIG_MINIMUM_RELEASE_AGE');
      } else {
        process.env.PNPM_CONFIG_MINIMUM_RELEASE_AGE = prevUpperPnpm;
      }
    }
  });

  it('[v0.2.6] does NOT retry non-release-age errors, and returns structured PNPM_MINIMUM_RELEASE_AGE_VIOLATION + restores manifests when retry still fails', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    const originalPkg = JSON.stringify(
      { name: 'dsh-web', dependencies: { 'plugin-a': '1.0.0' } },
      null,
      2,
    );
    const originalLock = 'lockfileVersion: 9.0\n';
    await fs.promises.writeFile(control.packageJson, originalPkg, 'utf8');
    await fs.promises.writeFile(control.pnpmLock, originalLock, 'utf8');

    // Case 1: Non-release-age error -> NO retry for `add` (1 add + 1 offline restore)
    const nonAgeAddCalls: readonly string[][] = [];
    const nonAgeRunner: CommandRunner = async (_bin, args) => {
      if (args.includes('add')) {
        (nonAgeAddCalls as string[][]).push([...args]);
        return { stdout: '', stderr: 'ERR_PNPM_FETCH_404 Not Found', exitCode: 1 };
      }
      return { stdout: 'restored', stderr: '', exitCode: 0 };
    };
    const nonAgeRes = await runTransactionalPluginCoUpgrades({
      dshHomeDir: tmpDir,
      profile: 'web',
      distribution: 'pnpm-global',
      platform: 'linux',
      commandRunner: nonAgeRunner,
      actions: [
        {
          id: 'plugin-a',
          packageName: 'plugin-a',
          action: 'co-upgrade',
          currentVersion: '1.0.0',
          targetVersion: '1.1.0',
          source: 'npm',
        },
      ],
    });
    expect(nonAgeRes.success).toBe(false);
    expect(nonAgeRes.errorCode).toBeUndefined();
    expect(nonAgeAddCalls).toHaveLength(1);

    // Case 2: Release-age error persists even after targeted retry -> structured errorCode + restored manifests
    const persistentAddCalls: Array<{
      readonly args: readonly string[];
      readonly env?: NodeJS.ProcessEnv;
    }> = [];
    const persistentRunner: CommandRunner = async (_bin, args, opts) => {
      if (args.includes('add')) {
        persistentAddCalls.push({ args, env: opts?.env });
        await fs.promises.writeFile(control.packageJson, '{"corrupted":true}', 'utf8');
        return {
          stdout: 'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION: blocked by org policy',
          stderr: '',
          exitCode: 1,
        };
      }
      return { stdout: 'restored', stderr: '', exitCode: 0 };
    };
    const blockedRes = await runTransactionalPluginCoUpgrades({
      dshHomeDir: tmpDir,
      profile: 'web',
      distribution: 'pnpm-global',
      platform: 'linux',
      commandRunner: persistentRunner,
      actions: [
        {
          id: 'plugin-a',
          packageName: 'plugin-a',
          action: 'co-upgrade',
          currentVersion: '1.0.0',
          targetVersion: '1.1.0',
          source: 'npm',
        },
      ],
    });
    expect(blockedRes.success).toBe(false);
    expect(blockedRes.errorCode).toBe('PNPM_MINIMUM_RELEASE_AGE_VIOLATION');
    expect(blockedRes.error).toContain('PNPM_MINIMUM_RELEASE_AGE_VIOLATION');
    expect(blockedRes.error).toContain('minimum-release-age');
    expect(blockedRes.restoredManifests).toBe(true);
    expect(persistentAddCalls).toHaveLength(2);
    expect(persistentAddCalls[1]?.env?.npm_config_minimum_release_age).toBe('0');
    expect(await fs.promises.readFile(control.packageJson, 'utf8')).toBe(originalPkg);

    // Case 3: Unpinned specs never bypass minimum-release-age & host pnpm-global retries once on pinned @deepseek-ai/dsh
    expect(isPinnedInstallSpec('dsh-context@0.48.0')).toBe(true);
    expect(isPinnedInstallSpec('@deepseek-ai/dsh@0.4.0-rc.2')).toBe(true);
    expect(isPinnedInstallSpec('github:Alice/Repo#v1.2.0')).toBe(true);
    expect(isPinnedInstallSpec('dsh-context')).toBe(false);
    expect(isPinnedInstallSpec('@scope/plugin')).toBe(false);
    expect(isPinnedInstallSpec('dsh-context@latest')).toBe(false);
    expect(isPnpmMinimumReleaseAgeViolation('ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION')).toBe(true);
    expect(isPnpmMinimumReleaseAgeViolation('ERR_PNPM_FETCH_404')).toBe(false);

    const unpinnedRunner: CommandRunner = vi.fn(async () => ({
      stdout: '',
      stderr: 'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
      exitCode: 1,
    }));
    const unpinnedOutcome = await runPackageManagerInstall({
      invocation: { bin: 'pnpm', prefixArgs: [], kind: 'pnpm' },
      subcommandArgs: ['add', 'dsh-context'],
      spec: 'dsh-context',
      allowReleaseAgeRetry: isPinnedInstallSpec('dsh-context'),
      commandRunner: unpinnedRunner,
      timeoutMs: 30_000,
    });
    expect(unpinnedOutcome.retriedForReleaseAge).toBe(false);
    expect(unpinnedOutcome.errorCode).toBe('PNPM_MINIMUM_RELEASE_AGE_VIOLATION');
    expect(unpinnedRunner).toHaveBeenCalledTimes(1);

    let hostAttempts = 0;
    const hostRunner: CommandRunner = async (_bin, _args, opts) => {
      hostAttempts += 1;
      if (hostAttempts === 1) {
        return {
          stdout: '',
          stderr: 'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
          exitCode: 1,
        };
      }
      expect(opts?.env?.npm_config_minimum_release_age).toBe('0');
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    };
    const hostUpgradeRes = await runHostBinaryUpgrade({
      distribution: 'pnpm-global',
      targetDshVersion: '0.4.0-rc.2',
      commandRunner: hostRunner,
      platform: 'linux',
    });
    expect(hostUpgradeRes.success).toBe(true);
    expect(hostAttempts).toBe(2);
  });
});
