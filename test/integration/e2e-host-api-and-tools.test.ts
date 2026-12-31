// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../src/client/api.js';
import { PreflightToolCard } from '../../src/client/components/PreflightToolCard.js';
import { PreflightView } from '../../src/client/components/PreflightView.js';
import {
  API_ROUTES,
  type CreatePlanRequestDto,
  type DshHostContextLike,
  type DshModelToolDefinition,
  type DshWebRouteDefinition,
  MODEL_TOOL_NAMES,
} from '../../src/core/contracts.js';
import type { UpgradeExecutionState } from '../../src/core/types.js';
import { resolveProfileControlFiles, resolveSnapshotDir } from '../../src/core/paths.js';
import { CommunityCatalogClient, type FetchLike, RegistryClient } from '../../src/engine/index.js';
import {
  type PreflightToolCardPayload,
  apply,
  createDefaultHostServices,
  createHostHttpRoutes,
  dispatchHostHttpRequest,
} from '../../src/host/index.js';
import type { CommandRunner } from '../../src/tx/rollback.js';
import { verifySnapshotIntegrity } from '../../src/tx/snapshotStore.js';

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

function walkFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, acc);
    } else if (entry.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

afterEach(() => {
  cleanup();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const SECRET_TOKEN = 'sk-deepseek-super-secret-e2e-99887766';
const JS_GUARD_LINE = `disabled: !!js "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && (e.options.name === 'dsh-update-helper' || e.options.name === '@fangwenky/dsh-update-helper') && !e.disabled)"`;

function createRealisticSandbox() {
  const rootTmp = createTempDir('dsh-e2e-host-');
  const dshHomeDir = path.join(rootTmp, 'dsh-home');
  const profileDir = path.join(dshHomeDir, 'profiles', 'web');
  const installDir = path.join(rootTmp, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');

  // Fake npm-global DSH host installation anchor
  writeFile(
    installDir,
    'package.json',
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.2' }, null, 2),
  );

  // Profile control-plane files + user config + simulated .env secrets
  writeFile(
    profileDir,
    'package.json',
    JSON.stringify(
      {
        name: 'dsh-profile-web',
        private: true,
        dependencies: {
          'plugin-compatible': '2.0.0',
          'plugin-co-upgrade': '1.0.0',
          'plugin-undeclared': '1.0.0',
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
    'cordis.yml',
    [
      'plugins:',
      '  plugin-conflicting:',
      '    customUserEndpoint: https://internal.example.test/api',
      '    retentionDays: 30',
      '',
    ].join('\n'),
  );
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
    'compatibility.json',
    JSON.stringify(
      {
        exemptions: {
          'plugin-conflicting': { dshVersion: '0.3.2' },
        },
      },
      null,
      2,
    ),
  );

  // Simulated secret files that MUST NEVER enter snapshots
  writeFile(dshHomeDir, '.env', `DEEPSEEK_API_KEY=${SECRET_TOKEN}\n`);
  writeFile(profileDir, '.env', `PROFILE_SECRET=${SECRET_TOKEN}\n`);

  // 1. Compatible plugin
  writeFile(
    profileDir,
    'node_modules/plugin-compatible/package.json',
    JSON.stringify({
      name: 'plugin-compatible',
      version: '2.0.0',
      engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
    }),
  );
  writeFile(
    profileDir,
    'node_modules/plugin-compatible/lib/index.js',
    "export function apply(ctx) { ctx.on('ready', () => {}, { prepend: true }); }\n",
  );

  // 2. Co-upgradeable plugin (v1.0.0 incompatible with 0.4.0-alpha.1, v2.0.0 compatible in registry)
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
    'node_modules/plugin-co-upgrade/lib/index.js',
    'export function apply() {}\n',
  );

  // 3. Undeclared plugin -> Tier 4 unknown (never falsely blocking)
  writeFile(
    profileDir,
    'node_modules/plugin-undeclared/package.json',
    JSON.stringify({
      name: 'plugin-undeclared',
      version: '1.0.0',
    }),
  );
  writeFile(profileDir, 'node_modules/plugin-undeclared/lib/index.js', 'export const ok = true;\n');

  // 4. Conflicting plugin: peer "*" passes SemVer, but static scan catches ctx.on(..., true)!
  writeFile(
    profileDir,
    'node_modules/plugin-conflicting/package.json',
    JSON.stringify({
      name: 'plugin-conflicting',
      version: '1.0.0',
      peerDependencies: { '@deepseek-ai/dsh': '*' },
    }),
  );
  writeFile(
    profileDir,
    'node_modules/plugin-conflicting/lib/index.js',
    "export function apply(ctx) { ctx.on('ready', () => 'legacy', true); }\n",
  );

  return { rootTmp, dshHomeDir, profileDir, installDir };
}

function createStubRegistryAndCatalog() {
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
            '0.4.0-alpha.1': {
              version: '0.4.0-alpha.1',
              engines: { node: '>=20.11.0' },
            },
          },
          time: {
            '0.3.2': '2026-12-01T00:00:00.000Z',
            '0.4.0-alpha.1': '2026-12-25T00:00:00.000Z',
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
          time: {
            '2.0.0': '2026-12-25T12:00:00.000Z',
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const catalogFetch: FetchLike = async () => ({
    ok: true,
    status: 200,
    json: async () => [
      {
        packageName: 'plugin-compatible',
        stars: 128,
        downloads: 5400,
        capabilities: ['read'],
      },
    ],
  });

  return {
    registryClient: new RegistryClient({ fetchImpl: registryFetch }),
    communityCatalog: new CommunityCatalogClient({ fetchImpl: catalogFetch }),
  };
}

function createHostBridge(routes: readonly DshWebRouteDefinition[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {
      host: '127.0.0.1:3000',
      origin: 'http://127.0.0.1:3000',
      'sec-fetch-site': 'same-origin',
    };
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }

    const res = await dispatchHostHttpRequest(routes, {
      method,
      path: rawUrl,
      url: rawUrl,
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });

    const status = res.status ?? 200;
    const serialized = res.body !== undefined ? JSON.stringify(res.body) : '';
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => serialized,
      json: async () => res.body,
    } as unknown as Response;
  }) as typeof fetch;
}

describe('E2E Host API, Model Tools & Client UI Integration (Lanes A+B+C+D)', () => {
  it('runs the full HTTP API, zero-secret snapshot, upgrade plan/apply, Model Tool -> PreflightToolCard render, and write-tool approval gates', async () => {
    const { dshHomeDir, profileDir, installDir } = createRealisticSandbox();
    const { registryClient, communityCatalog } = createStubRegistryAndCatalog();

    const executedCommands: Array<{ bin: string; args: readonly string[] }> = [];
    const commandRunner: CommandRunner = vi.fn(async (bin, args) => {
      executedCommands.push({ bin, args });
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    });

    const routes: DshWebRouteDefinition[] = [];
    const tools: DshModelToolDefinition[] = [];

    const hostCtx: DshHostContextLike = {
      webserver: {
        registerRoute(route) {
          routes.push(route);
          return () => undefined;
        },
      },
      tools: {
        registerTool(tool) {
          tools.push(tool);
          return () => undefined;
        },
      },
      pluginInventory: {
        async listPlugins() {
          return [
            { id: 'plugin-compatible', packageName: 'plugin-compatible', state: 'active' },
            { id: 'plugin-co-upgrade', packageName: 'plugin-co-upgrade', state: 'active' },
            { id: 'plugin-undeclared', packageName: 'plugin-undeclared', state: 'active' },
            { id: 'plugin-conflicting', packageName: 'plugin-conflicting', state: 'disabled' },
          ];
        },
      },
      inject(deps, cb) {
        const ready = deps.every((dep) => dep in hostCtx && hostCtx[dep] !== undefined);
        return ready ? cb(hostCtx) : () => undefined;
      },
      on: vi.fn(() => () => undefined),
    };

    const services = createDefaultHostServices({
      dshHomeDir,
      hostContext: hostCtx,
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
        watchdogProbe: {
          timeoutMs: 100,
          pollIntervalMs: 10,
        },
      },
    });

    const handle = apply(hostCtx, { services, autoResumeDesktopPlan: false });
    expect(handle.degraded).toBe(false);
    expect(routes).toHaveLength(13);
    expect(tools).toHaveLength(7);

    const api = createApiClient({ fetchImpl: createHostBridge(routes) });

    // 1. GET /status via real Lane D client
    const status = await api.getStatus({ profile: 'web' });
    expect(status.env.dshVersion).toBe('0.3.2');
    expect(status.env.distribution).toBe('npm-global');
    expect(status.env.canSelfUpgradeHostBinary).toBe(true);
    expect(status.env.activeProfile).toBe('web');
    expect(status.plugins).toHaveLength(4);

    // 2. POST /preflight -> verify all 4 risk tiers, static scan hit, and host gates
    const report = await api.runPreflight({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'web',
    });
    expect(report.targetDshVersion).toBe('0.4.0-alpha.1');
    expect(report.counts).toEqual({
      total: 4,
      blocking: 1,
      coUpgradeAvailable: 1,
      unknown: 1,
      compatible: 1,
      quarantined: 0,
    });
    const conflicting = report.plugins.find((p) => p.packageName === 'plugin-conflicting');
    expect(conflicting?.risk).toBe('blocking');
    expect(
      conflicting?.staticHits.some((h) => h.ruleId === 'cordis-ctx-on-boolean-third-arg'),
    ).toBe(true);
    expect(report.hostGates.some((g) => g.code === 'EXEMPTIONS_WILL_EXPIRE')).toBe(true);

    // 3. POST /snapshots & GET /snapshots (unwrapped by real Lane D client)
    const manualSnapshot = await api.createSnapshot({
      profile: 'web',
      note: 'Pre-upgrade E2E verification snapshot',
    });
    expect(manualSnapshot.totalSizeBytes).toBeLessThan(100 * 1024);
    expect(manualSnapshot.files.length).toBeGreaterThan(0);

    const listedSnapshots = await api.listSnapshots({ profile: 'web' });
    expect(Array.isArray(listedSnapshots)).toBe(true);
    expect(listedSnapshots.some((s) => s.snapshotId === manualSnapshot.snapshotId)).toBe(true);

    // Verify zero .env / secret leakage and SHA-256 integrity
    const snapDir = resolveSnapshotDir(dshHomeDir, manualSnapshot.snapshotId);
    const snapFiles = walkFiles(snapDir);
    for (const file of snapFiles) {
      expect(path.basename(file)).not.toBe('.env');
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toContain(SECRET_TOKEN);
    }
    const integrity = await verifySnapshotIntegrity(dshHomeDir, manualSnapshot.snapshotId);
    expect(integrity.valid).toBe(true);

    // 4. Invoke REAL update_helper_preflight Model Tool & render in Lane D PreflightToolCard
    const preflightTool = tools.find((t) => t.name === MODEL_TOOL_NAMES.PREFLIGHT);
    expect(preflightTool).toBeDefined();
    const realToolPayload = await preflightTool?.execute({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'web',
    });

    render(React.createElement(PreflightToolCard, { result: realToolPayload }));
    expect(screen.getByText('安全更新体检摘要')).toBeTruthy();
    expect(screen.getAllByText(/v0\.3\.2 → v0\.4\.0-alpha\.1/).length).toBeGreaterThan(0);
    expect(screen.getByText(/plugin-conflicting/)).toBeTruthy();
    expect(screen.getByText(/plugin-co-upgrade/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /打开更新体检详情/ })).toBeTruthy();
    expect(screen.queryByText(/暂未返回结构化结果/)).toBeNull();

    // 5. POST /plan -> POST /apply -> GET /execution-state (unwrapped by real Lane D client)
    const plan = await api.createPlan({
      reportId: report.reportId,
      profile: 'web',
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
    expect(plan.track).toBe('cli-detached');

    // Verify write tool `update_helper_apply_plan` strictly enforces planId & explicit user approval
    const applyTool = tools.find((t) => t.name === MODEL_TOOL_NAMES.APPLY_PLAN);
    expect(applyTool).toBeDefined();

    const missingPlanIdRes = (await applyTool?.execute({}, { approved: true })) as {
      executed: boolean;
      code: string;
    };
    expect(missingPlanIdRes.executed).toBe(false);
    expect(missingPlanIdRes.code).toBe('PLAN_ID_REQUIRED');

    const unknownPlanRes = (await applyTool?.execute(
      { planId: 'plan-nonexistent-999' },
      { approved: true },
    )) as { executed: boolean; code: string };
    expect(unknownPlanRes.executed).toBe(false);
    expect(unknownPlanRes.code).toBe('PLAN_NOT_FOUND');

    const unapprovedRes = (await applyTool?.execute(
      { planId: plan.planId },
      { approved: false },
    )) as { executed: boolean; code: string; requiresApproval: boolean };
    expect(unapprovedRes.executed).toBe(false);
    expect(unapprovedRes.requiresApproval).toBe(true);
    expect(unapprovedRes.code).toBe('APPROVAL_REQUIRED');

    // Execute approved plan via HTTP API
    const execState = await api.applyPlan({ planId: plan.planId, autoRollback: true });
    expect(execState.phase).toBe('committed');
    expect(execState.progressPercent).toBe(100);

    const polledState = await api.getExecutionState();
    expect(polledState).not.toBeNull();
    expect(polledState?.executionId).toBe(execState.executionId);
    expect(polledState?.phase).toBe('committed');

    // Confirm user config (`cordis.yml`) and `!!js` guard survived quarantine intact
    const controlFiles = resolveProfileControlFiles(dshHomeDir, 'web');
    const cordisYmlAfter = fs.readFileSync(path.join(profileDir, 'cordis.yml'), 'utf8');
    expect(cordisYmlAfter).toContain('https://internal.example.test/api');
    const cordisPatchAfter = fs.readFileSync(controlFiles.cordisPatch, 'utf8');
    expect(cordisPatchAfter).toContain('!!js');
    expect(cordisPatchAfter).toContain('!e.disabled');

    // Confirm PM ran co-upgrade and host upgrade
    expect(
      executedCommands.some((cmd) => cmd.args.some((a) => a === 'plugin-co-upgrade@2.0.0')),
    ).toBe(true);
    expect(
      executedCommands.some((cmd) => cmd.args.some((a) => a === '@deepseek-ai/dsh@0.4.0-alpha.1')),
    ).toBe(true);

    // 6. Cross-origin request is rejected with 403 CROSS_ORIGIN_FORBIDDEN
    const crossOriginRes = await dispatchHostHttpRequest(routes, {
      method: 'POST',
      path: API_ROUTES.PREFLIGHT,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'https://evil.example.com',
        'sec-fetch-site': 'cross-site',
      },
      body: {},
    });
    expect(crossOriginRes.status).toBe(403);
    expect((crossOriginRes.body as { error: { code: string } }).error.code).toBe(
      'CROSS_ORIGIN_FORBIDDEN',
    );

    handle.dispose();
  });

  it('drives real unmocked PreflightView click -> POST /plan (201) -> POST /apply (200) without 500, and returns 409 HOST_BLOCKERS_NOT_ACKNOWLEDGED when hard host blocker is unacknowledged', async () => {
    const { dshHomeDir, installDir } = createRealisticSandbox();
    const { registryClient, communityCatalog } = createStubRegistryAndCatalog();

    const commandRunner: CommandRunner = vi.fn(async () => ({
      stdout: 'ok',
      stderr: '',
      exitCode: 0,
    }));

    const services = createDefaultHostServices({
      dshHomeDir,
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
        watchdogProbe: {
          timeoutMs: 100,
          pollIntervalMs: 10,
        },
      },
    });

    const routes = createHostHttpRoutes({
      preflight: services.preflight,
      tx: services.tx,
    });

    const observedHttp: Array<{ method: string; url: string; status: number }> = [];
    const baseBridge = createHostBridge(routes);
    const observingFetch: typeof fetch = async (input, init) => {
      const response = await baseBridge(input, init);
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      observedHttp.push({
        method: (init?.method ?? 'GET').toUpperCase(),
        url,
        status: response.status,
      });
      return response;
    };

    const api = createApiClient({ fetchImpl: observingFetch });

    // 1. Real POST /api/preflight with zero hard host blockers
    const report = await api.runPreflight({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'web',
    });
    expect(report.hasHardHostBlocker).toBe(false);

    // 2. Render real PreflightView and click primary bottom button -> real POST /plan -> real POST /apply
    let appliedState: UpgradeExecutionState | null = null;
    let applyError: unknown = null;
    let submissionPromise: Promise<void> | null = null;

    const handleSubmitUpgrade = (planInput: CreatePlanRequestDto): void => {
      submissionPromise = (async () => {
        try {
          const plan = await api.createPlan(planInput);
          appliedState = await api.applyPlan({
            planId: plan.planId,
            autoRollback: plan.autoRollback,
          });
        } catch (error) {
          applyError = error;
        }
      })();
    };

    render(
      React.createElement(
        'div',
        { className: 'du-root' },
        React.createElement(PreflightView, {
          report,
          onBack: vi.fn(),
          onSubmitUpgrade: handleSubmitUpgrade,
        }),
      ),
    );

    const primaryBtn = screen.getByRole('button', { name: /^安全升级/ });
    fireEvent.click(primaryBtn);

    expect(submissionPromise).not.toBeNull();
    await submissionPromise;
    expect(applyError).toBeNull();
    expect(appliedState).not.toBeNull();
    expect(appliedState).toMatchObject({
      profile: 'web',
      targetDshVersion: '0.4.0-alpha.1',
      phase: 'committed',
      progressPercent: 100,
    });
    expect(observedHttp).toContainEqual({
      method: 'POST',
      url: API_ROUTES.PLAN,
      status: 201,
    });
    expect(observedHttp).toContainEqual({
      method: 'POST',
      url: API_ROUTES.APPLY,
      status: 200,
    });

    // 3. Negative E2E: hard host blocker + hostBlockersAcknowledged: false -> POST /apply returns 409 HOST_BLOCKERS_NOT_ACKNOWLEDGED
    const blockedServices = createDefaultHostServices({
      dshHomeDir,
      preflightOptions: {
        registryClient,
        communityCatalog,
        hostDetectorDeps: {
          platform: process.platform,
          execPath: process.execPath,
          versions: { node: '18.20.4' },
          hostDshVersion: '0.3.2',
          installDir,
          resolveDshPackageJsonPath: () => path.join(installDir, 'package.json'),
          env: { DSH_HOME: dshHomeDir },
        },
      },
      txOptions: {
        commandRunner,
        platform: 'linux',
        watchdogProbe: {
          timeoutMs: 100,
          pollIntervalMs: 10,
        },
      },
    });
    const blockedRoutes = createHostHttpRoutes({
      preflight: blockedServices.preflight,
      tx: blockedServices.tx,
    });

    const blockedPreflightRes = await dispatchHostHttpRequest(blockedRoutes, {
      method: 'POST',
      path: API_ROUTES.PREFLIGHT,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: { targetDshVersion: '0.4.0-alpha.1', profile: 'web' },
    });
    expect(blockedPreflightRes.status).toBe(200);
    const blockedReport = blockedPreflightRes.body as {
      reportId: string;
      hasHardHostBlocker: boolean;
    };
    expect(blockedReport.hasHardHostBlocker).toBe(true);

    const blockedPlanRes = await dispatchHostHttpRequest(blockedRoutes, {
      method: 'POST',
      path: API_ROUTES.PLAN,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: {
        reportId: blockedReport.reportId,
        profile: 'web',
        targetDshVersion: '0.4.0-alpha.1',
        actions: [],
        hostBlockersAcknowledged: false,
      },
    });
    expect(blockedPlanRes.status).toBe(201);
    const blockedPlan = blockedPlanRes.body as {
      planId: string;
      hostBlockersAcknowledged?: boolean;
    };
    expect(blockedPlan.hostBlockersAcknowledged).toBe(false);

    const rejectedApplyRes = await dispatchHostHttpRequest(blockedRoutes, {
      method: 'POST',
      path: API_ROUTES.APPLY,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: { planId: blockedPlan.planId },
    });
    expect(rejectedApplyRes.status).toBe(409);
    expect((rejectedApplyRes.body as { error: { code: string } }).error.code).toBe(
      'HOST_BLOCKERS_NOT_ACKNOWLEDGED',
    );
  });

  it('keeps 1:1 consistency across PreflightReport, PreflightView, and PreflightToolCard when 1 already-quarantined blocking plugin and 1 active blocking plugin coexist', async () => {
    const { dshHomeDir, profileDir, installDir } = createRealisticSandbox();
    const { registryClient, communityCatalog } = createStubRegistryAndCatalog();

    // Add a second blocking plugin that is ALREADY quarantined in update-helper/quarantine/web.json
    const pkgPath = path.join(profileDir, 'package.json');
    const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      dependencies: Record<string, string>;
    };
    pkgJson.dependencies['plugin-already-quarantined'] = '1.0.0';
    fs.writeFileSync(pkgPath, JSON.stringify(pkgJson, null, 2), 'utf8');

    writeFile(
      profileDir,
      'node_modules/plugin-already-quarantined/package.json',
      JSON.stringify({
        name: 'plugin-already-quarantined',
        version: '1.0.0',
        engines: { dsh: '^0.3.0' },
      }),
    );
    writeFile(
      dshHomeDir,
      'update-helper/quarantine/web.json',
      JSON.stringify({
        version: 1,
        records: [
          {
            id: 'plugin-already-quarantined',
            packageName: 'plugin-already-quarantined',
            displayName: 'Already Quarantined Blocking Plugin',
            previousVersion: '1.0.0',
            previousEnabled: true,
            quarantinedAt: '2026-12-20T00:00:00.000Z',
            reason: 'Quarantined during previous upgrade',
            targetDshVersion: '0.4.0-alpha.1',
          },
        ],
      }),
    );

    const routes: DshWebRouteDefinition[] = [];
    const tools: DshModelToolDefinition[] = [];
    const hostCtx: DshHostContextLike = {
      webserver: {
        registerRoute(route) {
          routes.push(route);
          return () => undefined;
        },
      },
      tools: {
        registerTool(tool) {
          tools.push(tool);
          return () => undefined;
        },
      },
      inject(deps, cb) {
        const ready = deps.every((dep) => dep in hostCtx && hostCtx[dep] !== undefined);
        return ready ? cb(hostCtx) : () => undefined;
      },
      on: vi.fn(() => () => undefined),
    };

    const services = createDefaultHostServices({
      dshHomeDir,
      hostContext: hostCtx,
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
    });
    const handle = apply(hostCtx, { services, autoResumeDesktopPlan: false });

    const api = createApiClient({ fetchImpl: createHostBridge(routes) });
    const report = await api.runPreflight({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'web',
    });

    // 1. Report counts exclude the already-quarantined blocking plugin from blocking count
    expect(report.counts).toEqual({
      total: 5,
      blocking: 1,
      coUpgradeAvailable: 1,
      unknown: 1,
      compatible: 1,
      quarantined: 1,
    });

    // 2. PreflightView top badge, group header, and rendered cards all show exactly 1 active blocking plugin
    const { unmount } = render(
      React.createElement(
        'div',
        { className: 'du-root' },
        React.createElement(PreflightView, {
          report,
          onBack: vi.fn(),
          onSubmitUpgrade: vi.fn(),
        }),
      ),
    );
    const statStrip = screen.getByRole('region', { name: '风险分级统计' });
    const statValues = Array.from(statStrip.querySelectorAll('.du-stat-value')).map(
      (node) => node.textContent,
    );
    expect(statValues).toEqual(['1', '1', '1', '1']);
    const blockingGroup = screen.getByRole('region', { name: '明确不兼容插件' });
    expect(blockingGroup.textContent).toContain('明确不兼容（1）');
    expect(blockingGroup.querySelectorAll('article')).toHaveLength(1);
    expect(blockingGroup.textContent).toContain('plugin-conflicting');
    expect(blockingGroup.textContent).not.toContain('plugin-already-quarantined');
    unmount();

    // 3. Main-chat model tool `update_helper_preflight` excludes the quarantined plugin from blockingPlugins
    const preflightTool = tools.find((t) => t.name === MODEL_TOOL_NAMES.PREFLIGHT);
    expect(preflightTool).toBeDefined();
    const toolPayload = (await preflightTool?.execute({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'web',
    })) as PreflightToolCardPayload;

    expect(toolPayload.counts.blocking).toBe(1);
    expect(toolPayload.counts.quarantined).toBe(1);
    expect(toolPayload.blockingPlugins).toHaveLength(1);
    expect(toolPayload.blockingPlugins[0]?.packageName).toBe('plugin-conflicting');

    render(React.createElement(PreflightToolCard, { result: toolPayload }));
    expect(screen.getByText('1 个不兼容')).toBeTruthy();
    expect(screen.getByText(/plugin-conflicting/)).toBeTruthy();
    expect(screen.queryByText(/plugin-already-quarantined/)).toBeNull();

    handle.dispose();
  });
});
