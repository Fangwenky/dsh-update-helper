import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultCliDependencies, runCli } from '../../src/cli/bin.js';
import { resolveProfileControlFiles, resolveUpdateHelperPaths } from '../../src/core/paths.js';
import { CLI_EXIT_CODES } from '../../src/core/types.js';
import { CommunityCatalogClient, type FetchLike, RegistryClient } from '../../src/engine/index.js';
import { listQuarantined, quarantinePlugins } from '../../src/tx/quarantineStore.js';
import type { CommandRunner } from '../../src/tx/rollback.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(baseDir: string, relPath: string, content: string): void {
  const fullPath = path.join(baseDir, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const JS_GUARD_LINE = `disabled: !!js "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && (e.options.name === 'dsh-update-helper' || e.options.name === '@fangwenky/dsh-update-helper') && !e.disabled)"`;

function createCliSandbox() {
  const rootTmp = createTempDir('dsh-e2e-cli-');
  const dshHomeDir = path.join(rootTmp, 'dsh-home');
  const profileDir = path.join(dshHomeDir, 'profiles', 'web');
  const installDir = path.join(rootTmp, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');

  writeFile(
    installDir,
    'package.json',
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.2' }, null, 2),
  );

  const initialPackageJson = JSON.stringify(
    {
      name: 'dsh-profile-web',
      private: true,
      dependencies: {
        'dsh-update-helper': '0.1.0',
        '@deepseek-ai/dsh-tools': '0.3.2',
        'plugin-compatible': '2.0.0',
        'plugin-co-upgrade': '1.0.0',
        'plugin-conflicting': '1.0.0',
      },
    },
    null,
    2,
  );
  const initialPnpmLock = "lockfileVersion: '9.0'\nimporters:\n  .:\n";
  const initialCordisYml = [
    'plugins:',
    '  plugin-conflicting:',
    '    userPreference: keep-forever',
    '',
  ].join('\n');
  const initialCordisPatch = [
    '- insert:',
    '    - id: dsh-update-helper',
    "      name: 'dsh-update-helper'",
    `      ${JS_GUARD_LINE}`,
    '    - id: plugin-conflicting',
    "      name: 'plugin-conflicting'",
    '',
  ].join('\n');

  writeFile(profileDir, 'package.json', initialPackageJson);
  writeFile(profileDir, 'pnpm-lock.yaml', initialPnpmLock);
  writeFile(profileDir, 'cordis.yml', initialCordisYml);
  writeFile(profileDir, 'cordis.patch.yml', initialCordisPatch);

  // Core / helper packages
  writeFile(
    profileDir,
    'node_modules/dsh-update-helper/package.json',
    JSON.stringify({
      name: 'dsh-update-helper',
      version: '0.1.0',
      engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
    }),
  );
  writeFile(
    profileDir,
    'node_modules/@deepseek-ai/dsh-tools/package.json',
    JSON.stringify({
      name: '@deepseek-ai/dsh-tools',
      version: '0.3.2',
      engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
    }),
  );

  // Compatible plugin
  writeFile(
    profileDir,
    'node_modules/plugin-compatible/package.json',
    JSON.stringify({
      name: 'plugin-compatible',
      version: '2.0.0',
      engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
    }),
  );

  // Co-upgradeable plugin
  writeFile(
    profileDir,
    'node_modules/plugin-co-upgrade/package.json',
    JSON.stringify({
      name: 'plugin-co-upgrade',
      version: '1.0.0',
      engines: { dsh: '^0.3.0' },
    }),
  );

  // Conflicting plugin (compatible on 0.3.x, incompatible on 0.4.0-alpha.1 via engines + ctx.on(..., true))
  writeFile(
    profileDir,
    'node_modules/plugin-conflicting/package.json',
    JSON.stringify({
      name: 'plugin-conflicting',
      version: '1.0.0',
      engines: { dsh: '^0.3.0' },
    }),
  );
  writeFile(
    profileDir,
    'node_modules/plugin-conflicting/lib/index.js',
    "export function apply(ctx) { ctx.on('boot', () => {}, true); }\n",
  );

  return {
    rootTmp,
    dshHomeDir,
    profileDir,
    installDir,
    initialPackageJson,
    initialPnpmLock,
    initialCordisYml,
    initialCordisPatch,
  };
}

function createStubClients() {
  const registryFetch: FetchLike = async (url) => {
    const href = String(url);
    if (href.includes('@deepseek-ai%2Fdsh')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: '@deepseek-ai/dsh',
          'dist-tags': { latest: '0.3.5', alpha: '0.4.0-alpha.1' },
          versions: {
            '0.3.2': { version: '0.3.2', engines: { node: '>=20.11.0' } },
            '0.3.5': { version: '0.3.5', engines: { node: '>=20.11.0' } },
            '0.4.0-alpha.1': { version: '0.4.0-alpha.1', engines: { node: '>=20.11.0' } },
          },
        }),
      };
    }
    if (href.endsWith('/plugin-co-upgrade')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          versions: {
            '1.0.0': { version: '1.0.0', engines: { dsh: '^0.3.0' } },
            '2.0.0': { version: '2.0.0', engines: { dsh: '>=0.3.0 <0.5.0-0' } },
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const catalogFetch: FetchLike = async () => ({
    ok: true,
    status: 200,
    json: async () => [],
  });

  return {
    registryClient: new RegistryClient({ fetchImpl: registryFetch }),
    communityCatalog: new CommunityCatalogClient({ fetchImpl: catalogFetch }),
  };
}

describe('E2E 7-Command CLI Lifecycle (Real Lane A + Lane B + Lane C)', () => {
  it('executes check, plan, apply with watchdog auto-rollback (exit 4), rollback, safe-mode, restore-quarantined, and doctor --fix', async () => {
    const sandbox = createCliSandbox();
    const { dshHomeDir, profileDir, installDir } = sandbox;
    const { registryClient, communityCatalog } = createStubClients();
    const controlFiles = resolveProfileControlFiles(dshHomeDir, 'web');

    let observedCordisPatchMidUpgrade = '';
    let observedCordisYmlMidUpgrade = '';
    let observedQuarantinedMidUpgrade: string[] = [];

    const pmCalls: string[][] = [];
    const commandRunner: CommandRunner = vi.fn(async (bin, args) => {
      pmCalls.push([bin, ...args]);
      // Inspect live profile files right after Step 2 (quarantine) when Step 3/4 runs
      if (args.includes('plugin-co-upgrade@2.0.0')) {
        observedCordisPatchMidUpgrade = fs.readFileSync(controlFiles.cordisPatch, 'utf8');
        observedCordisYmlMidUpgrade = fs.readFileSync(path.join(profileDir, 'cordis.yml'), 'utf8');
        observedQuarantinedMidUpgrade = (await listQuarantined(dshHomeDir, 'web')).map(
          (q) => q.packageName,
        );
        // Simulate co-upgrade mutating package.json
        const pkg = JSON.parse(fs.readFileSync(controlFiles.packageJson, 'utf8')) as {
          dependencies: Record<string, string>;
        };
        pkg.dependencies['plugin-co-upgrade'] = '2.0.0';
        fs.writeFileSync(controlFiles.packageJson, JSON.stringify(pkg, null, 2), 'utf8');
      }
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    });

    const makeDeps = (
      streams: ReturnType<typeof createCaptureStreams>['streams'],
      overrides: {
        watchdogFails?: boolean;
        isPidAlive?: (pid: number) => boolean;
      } = {},
    ) =>
      createDefaultCliDependencies({
        dshHomeDir,
        streams,
        preflightOptions: {
          registryClient,
          communityCatalog,
          hostDetectorDeps: {
            platform: process.platform,
            execPath: process.execPath,
            versions: { node: '22.15.0' },
            hostDshVersion: '0.3.2',
            installDir,
            resolveDshPackageJsonPath: () => path.join(installDir, 'package.json'),
            env: { DSH_HOME: dshHomeDir },
          },
        },
        txOptions: {
          commandRunner,
          platform: 'linux',
          ...(overrides.isPidAlive ? { isPidAlive: overrides.isPidAlive } : {}),
          watchdogProbe: overrides.watchdogFails
            ? {
                httpProbe: async () => ({ ok: false, status: 503, detail: 'Host crashed on boot' }),
                timeoutMs: 25,
                pollIntervalMs: 5,
              }
            : {
                httpProbe: async () => ({ ok: true, status: 200 }),
                timeoutMs: 100,
                pollIntervalMs: 10,
              },
        },
      });

    // 1a. check --json on compatible target 0.3.5 -> exit 0
    const capCheckOk = createCaptureStreams();
    const checkOkCode = await runCli(
      ['check', '--target', '0.3.5', '--profile', 'web', '--json'],
      makeDeps(capCheckOk.streams),
    );
    expect(checkOkCode).toBe(CLI_EXIT_CODES.OK);
    const checkOkJson = JSON.parse(capCheckOk.getStdout()) as {
      counts: { blocking: number; compatible: number };
    };
    expect(checkOkJson.counts.blocking).toBe(0);

    // 1b. check --json on 0.4.0-alpha.1 (has blocking plugin) -> exit 2
    const capCheckBlocked = createCaptureStreams();
    const checkBlockedCode = await runCli(
      ['check', '--target', '0.4.0-alpha.1', '--profile', 'web', '--json'],
      makeDeps(capCheckBlocked.streams),
    );
    expect(checkBlockedCode).toBe(CLI_EXIT_CODES.PREFLIGHT_BLOCKED);
    const checkBlockedJson = JSON.parse(capCheckBlocked.getStdout()) as {
      counts: { blocking: number; coUpgradeAvailable: number };
    };
    expect(checkBlockedJson.counts.blocking).toBe(1);
    expect(checkBlockedJson.counts.coUpgradeAvailable).toBe(1);

    // 2. plan --target 0.4.0-alpha.1 --out <file>
    const planFile = path.join(sandbox.rootTmp, 'upgrade-plan.json');
    const capPlan = createCaptureStreams();
    const planCode = await runCli(
      ['plan', '--target', '0.4.0-alpha.1', '--profile', 'web', '--out', planFile, '--json'],
      makeDeps(capPlan.streams),
    );
    expect(planCode).toBe(CLI_EXIT_CODES.OK);
    expect(fs.existsSync(planFile)).toBe(true);

    // 3. apply --plan <file> --auto-rollback with failing watchdog -> exit 4 + auto-rollback
    const capApply = createCaptureStreams();
    const applyCode = await runCli(
      ['apply', '--plan', planFile, '--auto-rollback', '--json'],
      makeDeps(capApply.streams, { watchdogFails: true }),
    );
    expect(applyCode).toBe(CLI_EXIT_CODES.UPGRADE_FAILED_ROLLED_BACK);
    const applyState = JSON.parse(capApply.getStdout()) as {
      phase: string;
      snapshotId?: string;
    };
    expect(applyState.phase).toBe('rolled-back');
    expect(applyState.snapshotId).toBeTruthy();

    // Verify mid-upgrade quarantine preserved user cordis.yml and !!js guard
    expect(observedQuarantinedMidUpgrade).toEqual(['plugin-conflicting']);
    expect(observedCordisYmlMidUpgrade).toContain('userPreference: keep-forever');
    expect(observedCordisPatchMidUpgrade).toContain('!!js');
    expect(observedCordisPatchMidUpgrade).toContain('!e.disabled');

    // Verify co-upgrade, host upgrade, AND host downgrade ran
    expect(pmCalls.some((c) => c.includes('plugin-co-upgrade@2.0.0'))).toBe(true);
    expect(pmCalls.some((c) => c.includes('@deepseek-ai/dsh@0.4.0-alpha.1'))).toBe(true);
    expect(pmCalls.some((c) => c.includes('@deepseek-ai/dsh@0.3.2'))).toBe(true);

    // Verify automatic rollback restored exact original control files
    expect(fs.readFileSync(controlFiles.packageJson, 'utf8')).toBe(sandbox.initialPackageJson);
    expect(fs.readFileSync(controlFiles.pnpmLock, 'utf8')).toBe(sandbox.initialPnpmLock);
    expect(fs.readFileSync(controlFiles.cordisPatch, 'utf8')).toBe(sandbox.initialCordisPatch);
    expect(fs.readFileSync(path.join(profileDir, 'cordis.yml'), 'utf8')).toBe(
      sandbox.initialCordisYml,
    );
    expect(await listQuarantined(dshHomeDir, 'web')).toEqual([]);

    // 4. rollback command restores mutated control-plane files from saved snapshot
    const snapshotId = applyState.snapshotId as string;
    fs.writeFileSync(
      controlFiles.packageJson,
      JSON.stringify({ name: 'corrupted-by-user', dependencies: {} }),
      'utf8',
    );
    const capRollback = createCaptureStreams();
    const rollbackCode = await runCli(
      ['rollback', snapshotId, '--profile', 'web', '--json'],
      makeDeps(capRollback.streams),
    );
    expect(rollbackCode).toBe(CLI_EXIT_CODES.OK);
    expect(fs.readFileSync(controlFiles.packageJson, 'utf8')).toBe(sandbox.initialPackageJson);

    // 5. safe-mode protects dsh-update-helper and @deepseek-ai/* core packages
    const capSafeMode = createCaptureStreams();
    const safeModeCode = await runCli(
      ['safe-mode', '--profile', 'web', '--json'],
      makeDeps(capSafeMode.streams),
    );
    expect(safeModeCode).toBe(CLI_EXIT_CODES.OK);
    const safeModeResult = JSON.parse(capSafeMode.getStdout()) as {
      snapshot: { trigger: string };
      disabledPlugins: string[];
    };
    expect(safeModeResult.snapshot.trigger).toBe('safe-mode');
    expect(safeModeResult.disabledPlugins).toContain('plugin-compatible');
    expect(safeModeResult.disabledPlugins).toContain('plugin-conflicting');
    expect(safeModeResult.disabledPlugins).not.toContain('dsh-update-helper');
    expect(safeModeResult.disabledPlugins).not.toContain('@deepseek-ai/dsh-tools');

    // Restore original control files before quarantine & doctor checks
    await runCli(
      ['rollback', snapshotId, '--profile', 'web', '--json'],
      makeDeps(createCaptureStreams().streams),
    );

    // 6. restore-quarantined restores quarantined plugin cleanly
    await quarantinePlugins(dshHomeDir, 'web', [
      {
        id: 'plugin-conflicting',
        packageName: 'plugin-conflicting',
        previousVersion: '1.0.0',
        previousEnabled: true,
        reason: 'Test quarantine for CLI restore',
        targetDshVersion: '0.4.0-alpha.1',
      },
    ]);
    expect((await listQuarantined(dshHomeDir, 'web')).length).toBe(1);

    const capRestore = createCaptureStreams();
    const restoreCode = await runCli(
      ['restore-quarantined', '--profile', 'web', '--all', '--json'],
      makeDeps(capRestore.streams),
    );
    expect(restoreCode).toBe(CLI_EXIT_CODES.OK);
    const restoreJson = JSON.parse(capRestore.getStdout()) as {
      restored: string[];
      failed: unknown[];
    };
    expect(restoreJson.restored).toEqual(['plugin-conflicting']);
    expect(restoreJson.failed).toEqual([]);
    expect(await listQuarantined(dshHomeDir, 'web')).toEqual([]);

    // 7. doctor & doctor --fix (stale lock cleanup + fatal-recovery .bak-* archival + rescue scripts)
    const helperPaths = resolveUpdateHelperPaths(dshHomeDir);
    fs.mkdirSync(helperPaths.rootDir, { recursive: true });
    fs.writeFileSync(
      helperPaths.lockFile,
      JSON.stringify({
        pid: 999_999,
        startedAt: '2026-12-20T00:00:00.000Z',
        operation: 'cli-upgrade',
        profile: 'web',
      }),
      'utf8',
    );
    const bakPath = path.join(profileDir, 'cordis.patch.yml.bak-20261226-0700');
    fs.writeFileSync(
      bakPath,
      ['- insert:', '    - id: plugin-compatible', "      name: 'plugin-compatible'", ''].join(
        '\n',
      ),
      'utf8',
    );

    const deadPidCheck = (pid: number) => pid === process.pid;

    const capDocBefore = createCaptureStreams();
    const docBeforeCode = await runCli(
      ['doctor', '--profile', 'web', '--json'],
      makeDeps(capDocBefore.streams, { isPidAlive: deadPidCheck }),
    );
    expect(docBeforeCode).toBe(CLI_EXIT_CODES.RUNTIME_ERROR);
    const docBefore = JSON.parse(capDocBefore.getStdout()) as {
      healthy: boolean;
      staleLockDetected: boolean;
      detectedBakFiles: string[];
    };
    expect(docBefore.healthy).toBe(false);
    expect(docBefore.staleLockDetected).toBe(true);
    expect(docBefore.detectedBakFiles).toHaveLength(1);

    const capDocFix = createCaptureStreams();
    const docFixCode = await runCli(
      ['doctor', '--profile', 'web', '--fix', '--json'],
      makeDeps(capDocFix.streams, { isPidAlive: deadPidCheck }),
    );
    expect(docFixCode).toBe(CLI_EXIT_CODES.OK);
    const docFix = JSON.parse(capDocFix.getStdout()) as {
      healthy: boolean;
      rescueScripts?: { sh: string; command: string; bat: string };
    };
    expect(docFix.healthy).toBe(true);
    expect(fs.existsSync(bakPath)).toBe(false);
    expect(
      fs.existsSync(path.join(helperPaths.rootDir, 'archived-baks', path.basename(bakPath))),
    ).toBe(true);
    expect(fs.existsSync(helperPaths.rescueScripts.sh)).toBe(true);
    expect(fs.existsSync(helperPaths.rescueScripts.command)).toBe(true);
    expect(fs.existsSync(helperPaths.rescueScripts.bat)).toBe(true);

    // Subsequent doctor run confirms clean healthy state
    const capDocAfter = createCaptureStreams();
    const docAfterCode = await runCli(
      ['doctor', '--profile', 'web', '--json'],
      makeDeps(capDocAfter.streams, { isPidAlive: deadPidCheck }),
    );
    expect(docAfterCode).toBe(CLI_EXIT_CODES.OK);
    const docAfter = JSON.parse(capDocAfter.getStdout()) as {
      healthy: boolean;
      staleLockDetected: boolean;
      detectedBakFiles: string[];
    };
    expect(docAfter.healthy).toBe(true);
    expect(docAfter.staleLockDetected).toBe(false);
    expect(docAfter.detectedBakFiles).toEqual([]);
  }, 30_000);
});
