import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  type DshHostContextLike,
  type DshHttpRequestLike,
} from '../../src/core/contracts.js';
import { resolveProfileControlFiles, resolveUpdateHelperPaths } from '../../src/core/paths.js';
import type { PreflightReport, UpgradeExecutionState, UpgradePlan } from '../../src/core/types.js';
import { CommunityCatalogClient, type FetchLike, RegistryClient } from '../../src/engine/index.js';
import {
  apply,
  createDefaultHostServices,
  createHostHttpRoutes,
  createHostRuntimeState,
  dispatchHostHttpRequest,
} from '../../src/host/index.js';
import { type CommandRunner, TransactionServiceError } from '../../src/tx/rollback.js';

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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const JS_GUARD_LINE = `disabled: !!js "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && (e.options.name === 'dsh-update-helper' || e.options.name === '@fangwenky/dsh-update-helper') && !e.disabled)"`;

function createDesktopSandbox() {
  const rootTmp = createTempDir('dsh-e2e-desktop-');
  const dshHomeDir = path.join(rootTmp, 'dsh-home');
  const profileDir = path.join(dshHomeDir, 'profiles', 'desktop');

  writeFile(
    profileDir,
    'package.json',
    JSON.stringify(
      {
        name: 'dsh-profile-desktop',
        private: true,
        dependencies: {
          'plugin-co-upgrade': '1.0.0',
          'plugin-conflicting': '1.0.0',
        },
      },
      null,
      2,
    ),
  );
  writeFile(profileDir, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .:\n");
  writeFile(
    profileDir,
    'cordis.patch.yml',
    [
      '- insert:',
      '    - id: dsh-update-helper',
      "      name: 'dsh-update-helper'",
      `      ${JS_GUARD_LINE}`,
      '    - id: plugin-conflicting',
      "      name: 'plugin-conflicting'",
      '',
    ].join('\n'),
  );

  writeFile(
    profileDir,
    'node_modules/plugin-co-upgrade/package.json',
    JSON.stringify({
      name: 'plugin-co-upgrade',
      version: '1.0.0',
      engines: { dsh: '^0.3.0' },
    }),
  );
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

  return { rootTmp, dshHomeDir, profileDir };
}

function createDesktopClients() {
  const registryFetch: FetchLike = async (url) => {
    const href = String(url);
    if (href.includes('@deepseek-ai%2Fdsh')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: '@deepseek-ai/dsh',
          'dist-tags': { latest: '0.3.2', alpha: '0.4.0-alpha.1' },
          versions: {
            '0.3.2': { version: '0.3.2', engines: { node: '>=20.11.0' } },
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

  return {
    registryClient: new RegistryClient({ fetchImpl: registryFetch }),
    communityCatalog: new CommunityCatalogClient({
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }),
    }),
  };
}

function createDesktopHostContext(): DshHostContextLike {
  const ctx: DshHostContextLike = {
    pluginInventory: {
      async listPlugins() {
        return [
          { id: 'plugin-co-upgrade', packageName: 'plugin-co-upgrade', state: 'active' },
          { id: 'plugin-conflicting', packageName: 'plugin-conflicting', state: 'disabled' },
        ];
      },
    },
    inject: vi.fn(() => () => undefined),
    on: vi.fn(() => () => undefined),
  };
  return ctx;
}

describe('E2E Electron Desktop Dual-Track Handoff & Post-Boot Resume', () => {
  it('completes pre-handoff quarantine + pending-plan.json without modifying signed binaries, rejects host-binary rollback, and auto-resumes exactly once after Desktop upgrades', async () => {
    const { dshHomeDir } = createDesktopSandbox();
    const { registryClient, communityCatalog } = createDesktopClients();
    const helperPaths = resolveUpdateHelperPaths(dshHomeDir);

    // Mutable simulated Electron Desktop version across restarts
    let simulatedDesktopVersion = '0.3.2';

    const pmCalls: string[][] = [];
    const commandRunner: CommandRunner = vi.fn(async (bin, args) => {
      pmCalls.push([bin, ...args]);
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    });

    const hostCtx = createDesktopHostContext();
    const services = createDefaultHostServices({
      dshHomeDir,
      hostContext: hostCtx,
      preflightOptions: {
        registryClient,
        communityCatalog,
        hostDetectorDeps: {
          platform: process.platform,
          execPath:
            process.platform === 'win32'
              ? 'C:\\Users\\test\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe'
              : '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
          versions: { node: '24.22.3', electron: '35.0.0' },
          get hostDshVersion() {
            return simulatedDesktopVersion;
          },
          installDir:
            process.platform === 'win32'
              ? 'C:\\Users\\test\\AppData\\Local\\Programs\\DeepSeek Harness'
              : '/Applications/DeepSeek Harness.app',
          env: { DSH_HOME: dshHomeDir, PATH: path.dirname(process.execPath) },
          probeNodeVersion: async () => '24.22.3',
        },
      },
      txOptions: {
        commandRunner,
        platform: 'darwin',
        nodeExecPath: process.execPath,
        isElectronRuntime: false,
        watchdogProbe: {
          timeoutMs: 100,
          pollIntervalMs: 10,
        },
      },
    });

    // 1. Detect Electron Desktop environment
    const env = await services.preflight.detectEnvironment({ profile: 'desktop' });
    expect(env.distribution).toBe('electron-desktop');
    expect(env.canSelfUpgradeHostBinary).toBe(false);
    expect(env.activeProfile).toBe('desktop');

    // 2. Run preflight + create Desktop plan + execute handoff
    const report = await services.preflight.runPreflight({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'desktop',
    });
    expect(report.counts.blocking).toBe(1);
    expect(report.counts.coUpgradeAvailable).toBe(1);

    const plan = await services.tx.createPlan({
      reportId: report.reportId,
      profile: 'desktop',
      targetDshVersion: '0.4.0-alpha.1',
      createSnapshot: true,
      autoRollback: true,
      actions: report.plugins.map((p) => ({
        id: p.id,
        packageName: p.packageName,
        action: p.recommendedAction,
        currentVersion: p.currentVersion,
        ...(p.recommendedAction === 'co-upgrade' && p.coUpgradeCandidate
          ? {
              targetVersion: p.coUpgradeCandidate.version,
              source: p.coUpgradeCandidate.source,
            }
          : {}),
      })),
    });
    expect(plan.track).toBe('electron-desktop');

    const handoffState = await services.tx.applyPlan({
      planId: plan.planId,
      approvedByUser: true,
    });
    expect(handoffState.phase).toBe('awaiting-desktop-restart');
    expect(handoffState.snapshotId).toBeTruthy();

    // Verify zero package-manager calls during handoff (Electron binary is NEVER touched)
    expect(pmCalls).toHaveLength(0);

    // Verify pre-quarantine and pending-plan.json persistence
    const quarantined = await services.tx.listQuarantined({ profile: 'desktop' });
    expect(quarantined.map((q) => q.packageName)).toEqual(['plugin-conflicting']);
    expect(fs.existsSync(helperPaths.pendingPlanFile)).toBe(true);
    const pendingBeforeRestart = await services.tx.checkPendingDesktopPlan();
    expect(pendingBeforeRestart?.status).toBe('awaiting-desktop-restart');

    // Verify cordis.patch.yml still preserves the !!js guard
    const controlFiles = resolveProfileControlFiles(dshHomeDir, 'desktop');
    expect(fs.readFileSync(controlFiles.cordisPatch, 'utf8')).toContain('!!js');

    // 3. Hard-reject rollback with restoreHostBinary: true on Electron Desktop
    await expect(
      services.tx.rollback({
        snapshotId: handoffState.snapshotId,
        profile: 'desktop',
        restoreHostBinary: true,
        approvedByUser: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof TransactionServiceError && err.code === 'DESKTOP_HOST_BINARY_FORBIDDEN',
    );
    expect(pmCalls).toHaveLength(0);

    // 4. Premature restart still on v0.3.2 must NOT consume pending-plan.json
    const prematureResumed = vi.fn();
    const prematureHandle = apply(hostCtx, {
      services,
      onDesktopPlanResumed: prematureResumed,
    });
    await prematureHandle.waitForStartupTasks();
    expect(prematureResumed).toHaveBeenCalledWith(null);
    expect(pmCalls).toHaveLength(0);
    expect(fs.existsSync(helperPaths.pendingPlanFile)).toBe(true);
    prematureHandle.dispose();

    // 5. Simulate Desktop restarting on upgraded v0.4.0-alpha.1 -> real plugin.ts startup auto-resumes
    simulatedDesktopVersion = '0.4.0-alpha.1';
    let resumedState: UpgradeExecutionState | null = null;
    const onFirstUpgradedBoot = vi.fn((state: UpgradeExecutionState | null) => {
      resumedState = state;
    });

    const upgradedHandle = apply(hostCtx, {
      services,
      onDesktopPlanResumed: onFirstUpgradedBoot,
    });
    await upgradedHandle.waitForStartupTasks();

    expect(onFirstUpgradedBoot).toHaveBeenCalledTimes(1);
    expect(resumedState).not.toBeNull();
    expect((resumedState as UpgradeExecutionState | null)?.phase).toBe('committed');
    expect((resumedState as UpgradeExecutionState | null)?.progressPercent).toBe(100);

    // Confirm ONLY the queued plugin co-upgrade ran, NEVER @deepseek-ai/dsh host binary
    expect(pmCalls).toHaveLength(1);
    expect(pmCalls[0]).toContain('plugin-co-upgrade@2.0.0');
    expect(pmCalls.some((cmd) => cmd.some((arg) => arg.includes('@deepseek-ai/dsh')))).toBe(false);

    // pending-plan.json is cleared and execution state is committed
    expect(await services.tx.checkPendingDesktopPlan()).toBeNull();
    expect(fs.existsSync(helperPaths.pendingPlanFile)).toBe(false);
    expect((await services.tx.getExecutionState())?.phase).toBe('committed');
    upgradedHandle.dispose();

    // 6. Subsequent restart on v0.4.0-alpha.1 must NOT re-trigger resume
    const onSubsequentBoot = vi.fn();
    const secondBootHandle = apply(hostCtx, {
      services,
      onDesktopPlanResumed: onSubsequentBoot,
    });
    await secondBootHandle.waitForStartupTasks();
    expect(onSubsequentBoot).not.toHaveBeenCalled();
    expect(pmCalls).toHaveLength(1);
    secondBootHandle.dispose();
  });

  it('end-to-end GitHub co-upgrade (no #ref and commit-SHA #ref) flows through Preflight -> POST /api/plan (pure SemVer) -> POST /api/apply -> pending-plan.json -> Desktop resume with zero 500s', async () => {
    const rootTmp = createTempDir('dsh-e2e-gh-desktop-');
    const dshHomeDir = path.join(rootTmp, 'dsh-home');
    const profileDir = path.join(dshHomeDir, 'profiles', 'desktop');

    writeFile(
      profileDir,
      'package.json',
      JSON.stringify(
        {
          name: 'dsh-profile-desktop',
          private: true,
          dependencies: {
            '@anionex/dsh-vision-toolkit': 'github:Anionex/dsh-vision-toolkit',
            '@nanmicoder/dsh-agent-teams':
              'github:NanmiCoder/dsh-agent-teams#3331b90123456789abcdef0123456789abcdef01',
            'plugin-incompatible': '1.0.0',
          },
        },
        null,
        2,
      ),
    );
    writeFile(profileDir, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .:\n");
    writeFile(
      profileDir,
      'cordis.patch.yml',
      '- insert:\n    - id: plugin-incompatible\n      name: plugin-incompatible\n',
    );
    writeFile(
      profileDir,
      'node_modules/@anionex/dsh-vision-toolkit/package.json',
      JSON.stringify({
        name: '@anionex/dsh-vision-toolkit',
        version: '0.1.50',
        engines: { dsh: '^0.3.0' },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/@nanmicoder/dsh-agent-teams/package.json',
      JSON.stringify({
        name: '@nanmicoder/dsh-agent-teams',
        version: '0.2.0',
        engines: { dsh: '^0.3.0' },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/plugin-incompatible/package.json',
      JSON.stringify({
        name: 'plugin-incompatible',
        version: '1.0.0',
        engines: { dsh: '^0.3.0' },
      }),
    );

    const registryFetch: FetchLike = async (url) => {
      const href = String(url);
      if (href.includes('@deepseek-ai%2Fdsh')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            name: '@deepseek-ai/dsh',
            'dist-tags': { latest: '0.3.0-rc.5', next: '0.4.0-rc.2' },
            versions: {
              '0.3.0-rc.5': { version: '0.3.0-rc.5', engines: { node: '>=20.11.0' } },
              '0.4.0-rc.2': { version: '0.4.0-rc.2', engines: { node: '>=20.11.0' } },
            },
          }),
        };
      }
      if (href.includes('/repos/Anionex/dsh-vision-toolkit/releases/latest')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: 'v0.1.56',
            published_at: '2026-12-28T00:00:00.000Z',
            name: 'v0.1.56',
          }),
        };
      }
      if (href.includes('/Anionex/dsh-vision-toolkit/v0.1.56/package.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            name: '@anionex/dsh-vision-toolkit',
            version: '0.1.56',
            engines: { dsh: '>=0.3.0 <0.5.0' },
          }),
        };
      }
      if (href.includes('/repos/NanmiCoder/dsh-agent-teams/releases/latest')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: '0.2.3',
            published_at: '2026-12-28T00:00:00.000Z',
            name: '0.2.3',
          }),
        };
      }
      if (href.includes('/NanmiCoder/dsh-agent-teams/0.2.3/package.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            name: '@nanmicoder/dsh-agent-teams',
            version: '0.2.3',
            engines: { dsh: '>=0.3.0 <0.5.0' },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const pmCalls: string[][] = [];
    const commandRunner: CommandRunner = vi.fn(async (bin, args) => {
      pmCalls.push([bin, ...args]);
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    });

    let simulatedDesktopVersion = '0.3.0-rc.5';
    const services = createDefaultHostServices({
      dshHomeDir,
      defaultProfile: 'desktop',
      preflightOptions: {
        registryClient: new RegistryClient({ fetchImpl: registryFetch }),
        communityCatalog: new CommunityCatalogClient({
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ plugins: [] }) }),
        }),
        hostDetectorDeps: {
          platform: process.platform,
          arch: process.arch,
          versions: { node: '22.15.0', electron: '35.0.0' },
          execPath:
            process.platform === 'win32'
              ? 'C:\\Users\\test\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe'
              : '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
          installDir:
            process.platform === 'win32'
              ? 'C:\\Users\\test\\AppData\\Local\\Programs\\DeepSeek Harness'
              : '/Applications/DeepSeek Harness.app',
          env: { DSH_HOME: dshHomeDir, PATH: path.dirname(process.execPath) },
          probeNodeVersion: async () => '22.15.0',
          get hostDshVersion() {
            return simulatedDesktopVersion;
          },
        },
      },
      detectEnv: async (profile) => {
        const base = await services.preflight.detectEnvironment(profile ? { profile } : undefined);
        return { ...base, dshVersion: simulatedDesktopVersion };
      },
      txOptions: {
        commandRunner,
        platform: 'darwin',
        watchdogProbe: { timeoutMs: 300, pollIntervalMs: 25 },
      },
    });

    const state = createHostRuntimeState();
    const routes = createHostHttpRoutes({
      preflight: services.preflight,
      tx: services.tx,
      state,
    });

    const makeReq = (pathStr: string, body: unknown): DshHttpRequestLike => ({
      method: 'POST',
      path: pathStr,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body,
    });

    // 1. Run preflight via HTTP API
    const preflightRes = await dispatchHostHttpRequest(
      routes,
      makeReq(API_ROUTES.PREFLIGHT, { profile: 'desktop', targetDshVersion: '0.4.0-rc.2' }),
    );
    expect(preflightRes.status).toBe(200);
    const report = preflightRes.body as PreflightReport;
    const vision = report.plugins.find((p) => p.packageName === '@anionex/dsh-vision-toolkit');
    const teams = report.plugins.find((p) => p.packageName === '@nanmicoder/dsh-agent-teams');
    expect(vision?.coUpgradeCandidate?.githubSpec).toBe(
      'github:Anionex/dsh-vision-toolkit#v0.1.56',
    );
    expect(teams?.coUpgradeCandidate?.githubSpec).toBe('github:NanmiCoder/dsh-agent-teams#0.2.3');

    // 2. Submit POST /api/plan with PURE SemVer targetVersion (legacy/older UI payload!)
    const planRes = await dispatchHostHttpRequest(
      routes,
      makeReq(API_ROUTES.PLAN, {
        reportId: report.reportId,
        profile: 'desktop',
        targetDshVersion: '0.4.0-rc.2',
        createSnapshot: true,
        autoRollback: true,
        actions: report.plugins.map((plugin) => ({
          id: plugin.id,
          packageName: plugin.packageName,
          action: plugin.recommendedAction,
          currentVersion: plugin.currentVersion,
          ...(plugin.recommendedAction === 'co-upgrade' && plugin.coUpgradeCandidate
            ? {
                targetVersion: plugin.coUpgradeCandidate.version,
                source: plugin.coUpgradeCandidate.source,
              }
            : {}),
        })),
      }),
    );
    expect(planRes.status).toBe(201);
    const plan = planRes.body as UpgradePlan;
    expect(
      plan.actions.find((a) => a.packageName === '@anionex/dsh-vision-toolkit')?.targetVersion,
    ).toBe('github:Anionex/dsh-vision-toolkit#v0.1.56');
    expect(
      plan.actions.find((a) => a.packageName === '@nanmicoder/dsh-agent-teams')?.targetVersion,
    ).toBe('github:NanmiCoder/dsh-agent-teams#0.2.3');

    // 2b. Verify uncached pure-SemVer fallback (when state cache is empty, e.g. after restart)
    // still derives valid github:owner/repo#v<semver> for both no-#ref and commit-SHA #ref!
    state.clear();
    const uncachedPlanRes = await dispatchHostHttpRequest(
      routes,
      makeReq(API_ROUTES.PLAN, {
        reportId: 'rep-uncached-gh',
        profile: 'desktop',
        targetDshVersion: '0.4.0-rc.2',
        createSnapshot: true,
        autoRollback: true,
        actions: [
          {
            id: '@anionex/dsh-vision-toolkit',
            packageName: '@anionex/dsh-vision-toolkit',
            action: 'co-upgrade',
            currentVersion: '0.1.50',
            targetVersion: '0.1.56',
            source: 'github',
          },
          {
            id: '@nanmicoder/dsh-agent-teams',
            packageName: '@nanmicoder/dsh-agent-teams',
            action: 'co-upgrade',
            currentVersion: '0.2.0',
            targetVersion: '0.2.3',
            source: 'github',
          },
        ],
      }),
    );
    expect(uncachedPlanRes.status).toBe(201);
    const uncachedPlan = uncachedPlanRes.body as UpgradePlan;
    expect(
      uncachedPlan.actions.find((a) => a.packageName === '@anionex/dsh-vision-toolkit')
        ?.targetVersion,
    ).toBe('github:Anionex/dsh-vision-toolkit#v0.1.56');
    expect(
      uncachedPlan.actions.find((a) => a.packageName === '@nanmicoder/dsh-agent-teams')
        ?.targetVersion,
    ).toBe('github:NanmiCoder/dsh-agent-teams#v0.2.3');

    // 3. Apply original plan via POST /api/apply -> Desktop handoff succeeds with HTTP 200
    const applyRes = await dispatchHostHttpRequest(
      routes,
      makeReq(API_ROUTES.APPLY, { planId: plan.planId, autoRollback: true }),
    );
    expect(applyRes.status).toBe(200);
    const execState = applyRes.body as UpgradeExecutionState;
    expect(execState.phase).toBe('awaiting-desktop-restart');
    expect(execState.track).toBe('electron-desktop');

    const pending = await services.tx.checkPendingDesktopPlan();
    expect(pending?.status).toBe('awaiting-desktop-restart');
    expect(pending?.coUpgradePlugins.map((a) => a.targetVersion)).toEqual([
      'github:Anionex/dsh-vision-toolkit#v0.1.56',
      'github:NanmiCoder/dsh-agent-teams#0.2.3',
    ]);
    expect(pending?.quarantinedPlugins).toEqual(['plugin-incompatible']);

    // 4. Simulate Desktop upgraded to 0.4.0-rc.2 and auto-resume pending plan
    simulatedDesktopVersion = '0.4.0-rc.2';
    const resumed = await services.tx.resumePendingDesktopPlan();
    expect(resumed?.phase).toBe('committed');
    expect(pmCalls).toEqual([
      ['pnpm', 'add', 'github:Anionex/dsh-vision-toolkit#v0.1.56'],
      ['pnpm', 'add', 'github:NanmiCoder/dsh-agent-teams#0.2.3'],
    ]);
  });
});
