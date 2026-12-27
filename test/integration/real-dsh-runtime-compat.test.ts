// @vitest-environment jsdom
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import clientPluginDefault, {
  PLUGINS_TAB_TITLE,
  SETTINGS_SECTION_TITLE,
  apply as applyClient,
  inject as clientInject,
  dispatchOpenPreflightView,
} from '../../src/client/index.js';
import {
  API_BASE_PATH,
  DSH_SLOT_IDS,
  type DshConnectionLike,
  type DshDefineToolInput,
  type DshHostContextLike,
  type DshSlotRegistrationOptions,
  type DshWebServerPrefixRouteDefinition,
  MODEL_TOOL_NAMES,
} from '../../src/core/contracts.js';
import { CommunityCatalogClient, type FetchLike, RegistryClient } from '../../src/engine/index.js';
import hostPluginDefault, {
  MAX_BODY_BYTES,
  apply as applyHost,
  createDefaultHostServices,
  inject as hostInject,
} from '../../src/host/index.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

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

afterEach(async () => {
  cleanup();
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createDshSandbox() {
  const rootTmp = createTempDir('dsh-real-runtime-');
  const dshHomeDir = path.join(rootTmp, 'dsh-home');
  const profileDir = path.join(dshHomeDir, 'profiles', 'web');
  const installDir = path.join(rootTmp, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');

  writeFile(
    installDir,
    'package.json',
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.5' }, null, 2),
  );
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
  writeFile(profileDir, 'cordis.yml', 'plugins: {}\n');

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

  writeFile(
    profileDir,
    'node_modules/plugin-undeclared/package.json',
    JSON.stringify({
      name: 'plugin-undeclared',
      version: '1.0.0',
    }),
  );
  writeFile(profileDir, 'node_modules/plugin-undeclared/lib/index.js', 'export const ok = true;\n');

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
            '0.3.5': { version: '0.3.5', engines: { node: '>=20.11.0' } },
            '0.4.0-alpha.1': { version: '0.4.0-alpha.1', engines: { node: '>=20.11.0' } },
          },
          time: {
            '0.3.5': '2026-12-01T00:00:00.000Z',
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
          time: { '2.0.0': '2026-12-25T12:00:00.000Z' },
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
    dshHomeDir,
    installDir,
    registryClient: new RegistryClient({ fetchImpl: registryFetch }),
    communityCatalog: new CommunityCatalogClient({ fetchImpl: catalogFetch }),
  };
}

function sendLoopbackHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | Buffer;
  readonly chunked?: boolean;
}): Promise<{
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly rawBody: string;
  readonly json: unknown;
}> {
  return new Promise((resolve, reject) => {
    const reqHeaders: Record<string, string> = {
      host: `127.0.0.1:${options.port}`,
      ...options.headers,
    };
    if (options.chunked) {
      reqHeaders['transfer-encoding'] = 'chunked';
    } else if (options.body !== undefined && reqHeaders['content-length'] === undefined) {
      reqHeaders['content-length'] = String(
        Buffer.isBuffer(options.body) ? options.body.byteLength : Buffer.byteLength(options.body),
      );
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: reqHeaders,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let json: unknown = null;
          try {
            json = rawBody.length > 0 ? JSON.parse(rawBody) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody,
            json,
          });
        });
      },
    );

    req.on('error', reject);
    if (options.body !== undefined) {
      if (options.chunked) {
        const buf = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body);
        const half = Math.floor(buf.byteLength / 2);
        req.write(buf.subarray(0, half));
        req.write(buf.subarray(half));
      } else {
        req.write(options.body);
      }
    }
    req.end();
  });
}

describe('Real DSH Runtime Compatibility Suite (Cordis v4 inject, webServer, tools, slots)', () => {
  it('1. exports Cordis v4 array inject contracts (host = [], client = ["slots"]) so plugins never stall on Waiting for Dependencies', () => {
    expect(Array.isArray(hostInject)).toBe(true);
    expect(hostInject).toHaveLength(0);
    expect(Array.isArray(hostPluginDefault.inject)).toBe(true);
    expect(hostPluginDefault.inject).toHaveLength(0);

    expect(Array.isArray(clientInject)).toBe(true);
    expect(clientInject).toEqual(['slots']);
    expect(Array.isArray(clientPluginDefault.inject)).toBe(true);
    expect(clientPluginDefault.inject).toEqual(['slots']);
  });

  it('2. serves real loopback Node HTTP traffic via ctx.inject(["webServer"]) + webServer.register({ kind: "prefix" }), enforcing same-origin, 413 body limits, 400 INVALID_JSON, and connection.requestRejection', async () => {
    const { dshHomeDir, installDir, registryClient, communityCatalog } = createDshSandbox();
    const registeredRoutes: DshWebServerPrefixRouteDefinition[] = [];
    let routeDisposed = false;
    let stripPrefixBeforeHandler = false;
    let activeConnection: DshConnectionLike | undefined;

    const webServer = {
      register(route: DshWebServerPrefixRouteDefinition): () => void {
        registeredRoutes.push(route);
        return () => {
          routeDisposed = true;
          const idx = registeredRoutes.indexOf(route);
          if (idx !== -1) {
            registeredRoutes.splice(idx, 1);
          }
        };
      },
    };

    const server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      const matched = registeredRoutes.find(
        (r) =>
          (r.kind === 'prefix' &&
            (url === r.path || url.startsWith(`${r.path}/`) || url.startsWith(`${r.path}?`))) ||
          (r.kind === 'exact' && url.split('?', 1)[0] === r.path),
      );
      if (!matched) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
        return;
      }
      if (
        stripPrefixBeforeHandler &&
        matched.kind === 'prefix' &&
        req.url?.startsWith(matched.path)
      ) {
        req.url = req.url.slice(matched.path.length) || '/';
      }
      void matched.handler(req, res, { remoteAddress: req.socket.remoteAddress });
    });
    openServers.push(server);

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = server.address() as AddressInfo;

    const effectCleanups: Array<() => void> = [];
    const scopedCtx: DshHostContextLike = {
      webServer,
      inject: vi.fn(),
      get: (serviceName: string) => {
        if (serviceName === 'webServer') return webServer;
        if (serviceName === 'connection') return activeConnection;
        return undefined;
      },
      effect(cb) {
        const cleanupFn = cb();
        if (typeof cleanupFn === 'function') {
          effectCleanups.push(cleanupFn);
        }
        return () => undefined;
      },
    };

    const rootCtx: DshHostContextLike = {
      inject(deps, cb) {
        if (deps.includes('webServer')) {
          return cb(scopedCtx);
        }
        return () => undefined;
      },
      get: (serviceName: string) => (serviceName === 'connection' ? activeConnection : undefined),
      on: vi.fn(() => () => undefined),
    };

    const services = createDefaultHostServices({
      dshHomeDir,
      hostContext: rootCtx,
      preflightOptions: {
        registryClient,
        communityCatalog,
        hostDetectorDeps: {
          platform: process.platform,
          execPath: process.execPath,
          versions: { node: '22.15.0' },
          hostDshVersion: '0.3.5',
          installDir,
          resolveDshPackageJsonPath: () => path.join(installDir, 'package.json'),
          env: { DSH_HOME: dshHomeDir },
        },
      },
    });

    const handle = applyHost(rootCtx, { services, autoResumeDesktopPlan: false });

    // Exactly ONE prefix route registered with auth: 'required'
    expect(registeredRoutes).toHaveLength(1);
    expect(registeredRoutes[0]).toMatchObject({
      kind: 'prefix',
      path: API_BASE_PATH,
      auth: 'required',
    });

    // 2a. GET /dsh-update-helper/api/status -> 200
    const statusRes = await sendLoopbackHttpRequest({
      port,
      method: 'GET',
      path: '/dsh-update-helper/api/status?profile=web',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers['content-type']).toContain('application/json');
    expect(statusRes.headers['cache-control']).toBe('no-store');
    const statusBody = statusRes.json as {
      env: { dshVersion: string; activeProfile: string };
      plugins: unknown[];
    };
    expect(statusBody.env.dshVersion).toBe('0.3.5');
    expect(statusBody.env.activeProfile).toBe('web');
    expect(statusBody.plugins).toHaveLength(4);

    // 2b. Stripped relative URL path (prefix router strips '/dsh-update-helper/api') -> still 200!
    stripPrefixBeforeHandler = true;
    const strippedStatusRes = await sendLoopbackHttpRequest({
      port,
      method: 'GET',
      path: '/dsh-update-helper/api/status?profile=web',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(strippedStatusRes.status).toBe(200);
    stripPrefixBeforeHandler = false;

    // 2c. POST /dsh-update-helper/api/preflight -> 200 with real 4-tier preflight report
    const preflightRes = await sendLoopbackHttpRequest({
      port,
      method: 'POST',
      path: '/dsh-update-helper/api/preflight',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ targetDshVersion: '0.4.0-alpha.1', profile: 'web' }),
    });
    expect(preflightRes.status).toBe(200);
    const reportBody = preflightRes.json as {
      targetDshVersion: string;
      counts: {
        total: number;
        blocking: number;
        coUpgradeAvailable: number;
        unknown: number;
        compatible: number;
        quarantined: number;
      };
    };
    expect(reportBody.targetDshVersion).toBe('0.4.0-alpha.1');
    expect(reportBody.counts).toEqual({
      total: 4,
      blocking: 1,
      coUpgradeAvailable: 1,
      unknown: 1,
      compatible: 1,
      quarantined: 0,
    });

    // 2d. Electron Desktop Origin (`dsh-app://desktop`) is accepted cleanly
    const electronRes = await sendLoopbackHttpRequest({
      port,
      method: 'POST',
      path: '/dsh-update-helper/api/preflight',
      headers: {
        origin: 'dsh-app://desktop',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ targetDshVersion: '0.4.0-alpha.1', profile: 'web' }),
    });
    expect(electronRes.status).toBe(200);

    // 2d-bis. Real Electron `forwardWebRequest` loopback POST with stripped `origin`, `referer`, and `sec-fetch-site` + admitted `peer` -> 200
    const electronStrippedProxyRes = await sendLoopbackHttpRequest({
      port,
      method: 'POST',
      path: '/dsh-update-helper/api/preflight',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({ targetDshVersion: '0.4.0-alpha.1', profile: 'web' }),
    });
    expect(electronStrippedProxyRes.status).toBe(200);

    // Stripped POST with simple CSRF `text/plain` content-type MUST STILL be rejected with 403!
    const electronSimpleCsrfRes = await sendLoopbackHttpRequest({
      port,
      method: 'POST',
      path: '/dsh-update-helper/api/preflight',
      headers: {
        'content-type': 'text/plain',
      },
      body: JSON.stringify({ targetDshVersion: '0.4.0-alpha.1', profile: 'web' }),
    });
    expect(electronSimpleCsrfRes.status).toBe(403);
    expect((electronSimpleCsrfRes.json as { error: { code: string } }).error.code).toBe(
      'CROSS_ORIGIN_FORBIDDEN',
    );

    // 2e. Cross-origin Origin: https://evil.example -> 403 CROSS_ORIGIN_FORBIDDEN
    const crossOriginRes = await sendLoopbackHttpRequest({
      port,
      method: 'POST',
      path: '/dsh-update-helper/api/preflight',
      headers: {
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(crossOriginRes.status).toBe(403);
    expect((crossOriginRes.json as { error: { code: string } }).error.code).toBe(
      'CROSS_ORIGIN_FORBIDDEN',
    );

    // 2f. Malformed JSON -> 400 INVALID_JSON
    const badJsonRes = await sendLoopbackHttpRequest({
      port,
      method: 'POST',
      path: '/dsh-update-helper/api/preflight',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: '{invalid-json',
    });
    expect(badJsonRes.status).toBe(400);
    expect((badJsonRes.json as { error: { code: string } }).error.code).toBe('INVALID_JSON');

    // 2g. Oversized body (> 256 KiB) via Content-Length AND chunked streaming -> 413 PAYLOAD_TOO_LARGE
    const hugePayload = JSON.stringify({ padding: 'x'.repeat(MAX_BODY_BYTES + 1024) });
    const oversizedClRes = await sendLoopbackHttpRequest({
      port,
      method: 'POST',
      path: '/dsh-update-helper/api/preflight',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: hugePayload,
    });
    expect(oversizedClRes.status).toBe(413);
    expect((oversizedClRes.json as { error: { code: string } }).error.code).toBe(
      'PAYLOAD_TOO_LARGE',
    );

    const oversizedChunkedRes = await sendLoopbackHttpRequest({
      port,
      method: 'POST',
      path: '/dsh-update-helper/api/preflight',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: hugePayload,
      chunked: true,
    });
    expect(oversizedChunkedRes.status).toBe(413);
    expect((oversizedChunkedRes.json as { error: { code: string } }).error.code).toBe(
      'PAYLOAD_TOO_LARGE',
    );

    // 2h. Host connection.requestRejection is honored when present
    activeConnection = {
      requestRejection: {
        status: 429,
        code: 'HOST_POLICY_BLOCKED',
        message: 'Host connection policy rejected request.',
      },
    };
    const rejectedByHostRes = await sendLoopbackHttpRequest({
      port,
      method: 'GET',
      path: '/dsh-update-helper/api/status',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(rejectedByHostRes.status).toBe(429);
    expect((rejectedByHostRes.json as { error: { code: string } }).error.code).toBe(
      'HOST_POLICY_BLOCKED',
    );
    activeConnection = undefined;

    handle.dispose();
    expect(routeDisposed).toBe(true);
    expect(registeredRoutes).toHaveLength(0);
  }, 30_000);

  it('3 & 4. registers real DSH ctx.tools.register (with defineTool shape & write guards) and real DSH ctx.slots.inject(name, () => ctx.slots.register(...)) rendering SettingsPanel and PreflightToolCard via ToolCallOwnerProps', async () => {
    const { dshHomeDir, installDir, registryClient, communityCatalog } = createDshSandbox();

    // --- Part A: Real DSH ctx.tools.register + defineTool ---
    const wrappedTag = Symbol('dsh-defined-tool');
    type DefinedToolRecord = DshDefineToolInput & { readonly [wrappedTag]: true };
    const registeredTools: DefinedToolRecord[] = [];
    const disposedTools: string[] = [];

    const mockDefineTool = vi.fn(
      (def: DshDefineToolInput): DefinedToolRecord => ({
        ...def,
        [wrappedTag]: true,
      }),
    );

    const toolsService = {
      register(tool: unknown) {
        const typed = tool as DefinedToolRecord;
        registeredTools.push(typed);
        return () => disposedTools.push(typed.name);
      },
    };

    const hostCtx: DshHostContextLike = {
      tools: toolsService,
      inject(deps, cb) {
        if (deps.includes('tools')) {
          return cb(hostCtx);
        }
        return () => undefined;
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
          hostDshVersion: '0.3.5',
          installDir,
          resolveDshPackageJsonPath: () => path.join(installDir, 'package.json'),
          env: { DSH_HOME: dshHomeDir },
        },
      },
    });

    const hostHandle = applyHost(hostCtx, {
      services,
      autoResumeDesktopPlan: false,
      defineTool: mockDefineTool,
    });

    expect(mockDefineTool).toHaveBeenCalledTimes(7);
    expect(registeredTools).toHaveLength(7);
    expect(registeredTools.map((t) => t.name)).toEqual([
      MODEL_TOOL_NAMES.STATUS,
      MODEL_TOOL_NAMES.PREFLIGHT,
      MODEL_TOOL_NAMES.EXPLAIN_ISSUE,
      MODEL_TOOL_NAMES.SNAPSHOT,
      MODEL_TOOL_NAMES.APPLY_PLAN,
      MODEL_TOOL_NAMES.ROLLBACK,
      MODEL_TOOL_NAMES.UPDATE_PLUGINS,
    ]);

    for (const tool of registeredTools) {
      expect(tool[wrappedTag]).toBe(true);
      expect(tool.output.schema).toEqual({ type: 'json' });
      expect(typeof tool.output.render).toBe('function');
      expect(typeof tool.execute).toBe('function');
    }

    const applyTool = registeredTools.find((t) => t.name === MODEL_TOOL_NAMES.APPLY_PLAN);
    expect(applyTool?.parameters.planId?.required).toBe(true);
    const missingPlanRes = (await applyTool?.execute({}, { approved: true })) as {
      executed: boolean;
      code: string;
    };
    expect(missingPlanRes.executed).toBe(false);
    expect(missingPlanRes.code).toBe('PLAN_ID_REQUIRED');

    const snapshotTool = registeredTools.find((t) => t.name === MODEL_TOOL_NAMES.SNAPSHOT);
    const unapprovedSnap = (await snapshotTool?.execute({ note: 'test' }, {})) as {
      executed: boolean;
      requiresApproval: boolean;
      code: string;
    };
    expect(unapprovedSnap.executed).toBe(false);
    expect(unapprovedSnap.requiresApproval).toBe(true);
    expect(unapprovedSnap.code).toBe('APPROVAL_REQUIRED');

    const approvedViaHostConfirm = (await snapshotTool?.execute(
      { note: 'host-confirmed' },
      { confirm: async () => true },
    )) as { executed: boolean };
    expect(approvedViaHostConfirm.executed).toBe(true);

    const preflightTool = registeredTools.find((t) => t.name === MODEL_TOOL_NAMES.PREFLIGHT);
    expect(preflightTool).toBeDefined();
    const realToolPayload = await preflightTool?.execute({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'web',
    });
    const renderedBlocks = preflightTool?.output.render({}, realToolPayload);
    expect(Array.isArray(renderedBlocks)).toBe(true);
    expect(renderedBlocks?.[0]?.type).toBe('text');

    // --- Part B: Real DSH client ctx.slots.inject(name, () => ctx.slots.register(opts, render)) ---
    const slotRegistry: Array<{
      readonly slotName: string;
      readonly options: DshSlotRegistrationOptions;
      readonly render: (props: unknown) => unknown;
    }> = [];
    const disposedSlots: string[] = [];

    const clientCtx: DshHostContextLike = {
      inject: vi.fn(),
      slots: {
        register(options, renderFn) {
          const entry = {
            slotName: options.name,
            options,
            render: renderFn as (props: unknown) => unknown,
          };
          slotRegistry.push(entry);
          return () => {
            disposedSlots.push(options.name);
            const idx = slotRegistry.indexOf(entry);
            if (idx !== -1) {
              slotRegistry.splice(idx, 1);
            }
          };
        },
        inject(slotName, factoryOrObj) {
          expect(typeof factoryOrObj).toBe('function');
          const disposer = (factoryOrObj as () => unknown)();
          expect(slotRegistry.some((entry) => entry.slotName === slotName)).toBe(true);
          return disposer;
        },
      },
    };

    const disposeClient = applyClient(clientCtx);
    expect(slotRegistry).toHaveLength(4);

    const settingsEntry = slotRegistry.find((s) => s.slotName === 'settings.section');
    expect(settingsEntry?.options).toMatchObject({
      name: 'settings.section',
      id: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
      order: 120,
    });
    expect('group' in (settingsEntry?.options ?? {})).toBe(false);
    expect(typeof settingsEntry?.options.label).toBe('function');
    expect((settingsEntry?.options.label as () => string)()).toBe('DSH 更新助手');
    expect(SETTINGS_SECTION_TITLE).toBe('DSH 更新助手');

    const iconEntry = slotRegistry.find((s) => s.slotName === 'settings.section.icon');
    expect(iconEntry?.options).toMatchObject({
      name: 'settings.section.icon',
      id: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
    });
    const iconElement = iconEntry?.render(undefined) as React.ReactElement<Record<string, unknown>>;
    expect(React.isValidElement(iconElement)).toBe(true);
    expect(iconElement.type).toBe('svg');
    expect(iconElement.props.stroke).toBe('currentColor');
    expect(iconElement.props.fill).toBe('none');

    const pluginsTabEntry = slotRegistry.find((s) => s.slotName === 'plugins.tab');
    expect(pluginsTabEntry?.options).toMatchObject({
      name: 'plugins.tab',
      id: DSH_SLOT_IDS.PLUGINS_TAB_ID,
      order: 5,
    });
    expect(typeof pluginsTabEntry?.options.label).toBe('function');
    expect((pluginsTabEntry?.options.label as () => string)()).toBe('更新助手');
    expect(PLUGINS_TAB_TITLE).toBe('更新助手');

    // Render SettingsPanel via registered slot render callback (stubbing fetch cleanly)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          error: { code: 'SERVICE_UNAVAILABLE', message: 'mocked' },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      ),
    );
    const settingsElement = settingsEntry?.render(undefined) as React.ReactElement;
    expect(React.isValidElement(settingsElement)).toBe(true);
    const { unmount: unmountSettings } = render(settingsElement);
    unmountSettings();
    fetchSpy.mockRestore();

    const toolviewEntry = slotRegistry.find((s) => s.slotName === 'tool.call.toolview');
    expect(toolviewEntry?.options).toMatchObject({
      name: 'tool.call.toolview',
      key: DSH_SLOT_IDS.TOOLVIEW_KEY,
      registrant: DSH_SLOT_IDS.REGISTRANT,
    });

    // 4a. Invoke toolviewEntry.render(props) directly as a plain function (real DSH runtime contract,
    // NOT JSX <Comp />) to prove React.createElement wrapping prevents React Hooks violation crashes.
    const preparingElement = toolviewEntry?.render({
      phase: 'preparing',
      toolName: MODEL_TOOL_NAMES.PREFLIGHT,
      callId: 'call-real-01',
      block: {},
    });
    expect(React.isValidElement(preparingElement)).toBe(true);
    const { rerender } = render(preparingElement as React.ReactElement);
    expect(screen.getByText('正在运行安全体检')).toBeTruthy();
    expect(screen.queryByText(/暂未返回结构化结果/)).toBeNull();

    // 4b. Real DSH ToolCallOwnerProps with phase: 'result' & block.content from output.render
    const resultElement = toolviewEntry?.render({
      phase: 'result',
      toolName: MODEL_TOOL_NAMES.PREFLIGHT,
      callId: 'call-real-01',
      block: {
        content: renderedBlocks,
      },
    });
    expect(React.isValidElement(resultElement)).toBe(true);
    rerender(resultElement as React.ReactElement);
    expect(screen.getByText('安全更新体检摘要')).toBeTruthy();
    expect(screen.getAllByText(/v0\.3\.5 → v0\.4\.0-alpha\.1/).length).toBeGreaterThan(0);
    expect(screen.getByText(/plugin-conflicting/)).toBeTruthy();
    expect(screen.getByText(/plugin-co-upgrade/)).toBeTruthy();
    expect(screen.queryByText(/暂未返回结构化结果/)).toBeNull();

    // Dispose client & host cleanly
    disposeClient();
    expect(disposedSlots).toEqual([
      'settings.section',
      'settings.section.icon',
      'plugins.tab',
      'tool.call.toolview',
    ]);
    expect(slotRegistry).toHaveLength(0);

    hostHandle.dispose();
    expect(disposedTools).toHaveLength(7);
  }, 30_000);
});

const STRICT_CORDIS_KNOWN_SERVICES = new Set([
  'pluginManager',
  'pluginInventory',
  'connection',
  'settings',
  'navigation',
  'router',
  'webServer',
  'webserver',
  'tools',
  'slots',
  'loader',
]);

/**
 * Replicates real DSH 0.3.0-rc.5 `@deepseek-ai/cordis` v4 strict Proxy behavior:
 * - Direct property access `ctx[prop]` on any registered or well-known service NOT listed in
 *   `injectedServices` synchronously throws `cannot get property "<prop>" without inject`.
 * - `ctx.get(prop)` safely returns the registered service or `undefined` without throwing.
 * - `ctx.inject(deps, cb)` creates a child strict Proxy with `deps` added to `injectedServices`.
 */
function createStrictCordisV4Context(options: {
  readonly injectedServices: readonly string[];
  readonly availableServices: Readonly<Record<string, unknown>>;
}): {
  readonly ctx: DshHostContextLike;
  readonly triggerEffectsCleanup: () => void;
} {
  const injectedSet = new Set(options.injectedServices);
  const effectCleanups: Array<() => void> = [];

  const isGuardedServiceProp = (prop: string): boolean =>
    STRICT_CORDIS_KNOWN_SERVICES.has(prop) ||
    Object.prototype.hasOwnProperty.call(options.availableServices, prop) ||
    prop.startsWith('remote:') ||
    prop.startsWith('remote.');

  const baseTarget: Record<string, unknown> = {
    get(serviceName: string): unknown {
      return Object.prototype.hasOwnProperty.call(options.availableServices, serviceName)
        ? options.availableServices[serviceName]
        : undefined;
    },
    inject(deps: readonly string[], callback: (childCtx: DshHostContextLike) => unknown): unknown {
      const allReady = deps.every(
        (dep) =>
          Object.prototype.hasOwnProperty.call(options.availableServices, dep) &&
          options.availableServices[dep] !== undefined,
      );
      if (!allReady) {
        return () => undefined;
      }
      const child = createStrictCordisV4Context({
        injectedServices: [...injectedSet, ...deps],
        availableServices: options.availableServices,
      });
      const result = callback(child.ctx);
      return () => {
        child.triggerEffectsCleanup();
        if (typeof result === 'function') {
          (result as () => void)();
        }
      };
    },
    effect(callback: () => (() => void) | undefined): () => void {
      const cleanupFn = callback();
      if (typeof cleanupFn === 'function') {
        effectCleanups.push(cleanupFn);
      }
      return () => {
        if (typeof cleanupFn === 'function') {
          cleanupFn();
        }
      };
    },
  };

  const proxy = new Proxy(baseTarget, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && isGuardedServiceProp(prop)) {
        if (!injectedSet.has(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`);
        }
        return options.availableServices[prop];
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as DshHostContextLike;

  return {
    ctx: proxy,
    triggerEffectsCleanup: () => {
      while (effectCleanups.length > 0) {
        const fn = effectCleanups.pop();
        fn?.();
      }
    },
  };
}

describe('Cordis v4 Strict Proxy Regression Suite (DSH 0.3.0-rc.5 parity)', () => {
  it('1. Host runs end-to-end under strict Cordis v4 Proxy (inject = []) when pluginManager, pluginInventory, connection throw on direct access', async () => {
    const { dshHomeDir, installDir, registryClient, communityCatalog } = createDshSandbox();
    const registeredRoutes: DshWebServerPrefixRouteDefinition[] = [];
    const registeredTools: DshDefineToolInput[] = [];
    const disposedTools: string[] = [];
    let routeDisposed = false;

    const webServer = {
      register(route: DshWebServerPrefixRouteDefinition): () => void {
        registeredRoutes.push(route);
        return () => {
          routeDisposed = true;
          const idx = registeredRoutes.indexOf(route);
          if (idx !== -1) {
            registeredRoutes.splice(idx, 1);
          }
        };
      },
    };

    const toolsService = {
      register(tool: unknown): () => void {
        const typed = tool as DshDefineToolInput;
        registeredTools.push(typed);
        return () => disposedTools.push(typed.name);
      },
    };

    const pluginManager = {
      listBundles: vi.fn(async () => []),
    };
    const pluginInventory = {
      listPlugins: vi.fn(async () => [
        {
          id: 'plugin-compatible',
          packageName: 'plugin-compatible',
          state: 'active' as const,
        },
      ]),
    };
    const admitSpy = vi.fn(() => {
      throw new Error('cannot get property "connection.authentication" without inject');
    });
    let activeConnection: DshConnectionLike | undefined = {
      requestRejection: null,
      admit: admitSpy,
    };

    const availableServices: Record<string, unknown> = {
      webServer,
      tools: toolsService,
      pluginManager,
      pluginInventory,
      get connection() {
        return activeConnection;
      },
    };

    const { ctx: strictHostCtx } = createStrictCordisV4Context({
      injectedServices: [...hostInject],
      availableServices,
    });

    // Sanity check: direct uninjected access MUST throw identically to real DSH 0.3.0-rc.5
    expect(() => strictHostCtx.pluginManager).toThrow(
      'cannot get property "pluginManager" without inject',
    );
    expect(() => strictHostCtx.pluginInventory).toThrow(
      'cannot get property "pluginInventory" without inject',
    );
    expect(() => strictHostCtx.connection).toThrow(
      'cannot get property "connection" without inject',
    );

    const server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      const matched = registeredRoutes.find(
        (r) =>
          r.kind === 'prefix' &&
          (url === r.path || url.startsWith(`${r.path}/`) || url.startsWith(`${r.path}?`)),
      );
      if (!matched) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
        return;
      }
      void matched.handler(req, res, { remoteAddress: req.socket.remoteAddress });
    });
    openServers.push(server);

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = server.address() as AddressInfo;

    const services = createDefaultHostServices({
      dshHomeDir,
      hostContext: strictHostCtx,
      preflightOptions: {
        registryClient,
        communityCatalog,
        hostDetectorDeps: {
          platform: process.platform,
          execPath: process.execPath,
          versions: { node: '22.15.0' },
          hostDshVersion: '0.3.5',
          installDir,
          resolveDshPackageJsonPath: () => path.join(installDir, 'package.json'),
          env: { DSH_HOME: dshHomeDir },
        },
      },
    });

    const handle = applyHost(strictHostCtx, {
      services,
      autoResumeDesktopPlan: false,
      defineTool: (def) => def,
    });

    expect(registeredRoutes).toHaveLength(1);
    expect(registeredTools).toHaveLength(7);

    // 1a. Verify without-peer invocation when `connection.admit` throws Cordis missing-inject error -> 200 (never 500)
    let noPeerStatus = 0;
    await registeredRoutes[0]?.handler(
      {
        method: 'GET',
        url: '/dsh-update-helper/api/status?profile=web',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          'sec-fetch-site': 'same-origin',
        },
      },
      {
        writeHead(code) {
          noPeerStatus = code;
        },
        end() {
          return undefined;
        },
      },
      undefined,
    );
    expect(noPeerStatus).toBe(200);
    expect(admitSpy).toHaveBeenCalledTimes(1);
    admitSpy.mockClear();

    const statusRes = await sendLoopbackHttpRequest({
      port,
      method: 'GET',
      path: '/dsh-update-helper/api/status?profile=web',
      headers: {
        origin: 'dsh-app://app',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(statusRes.status).toBe(200);
    expect(pluginInventory.listPlugins).toHaveBeenCalled();
    // Real webServer passes `peer` after authenticating -> connection.admit MUST NOT be re-called!
    expect(admitSpy).not.toHaveBeenCalled();

    // Even when `connection.admit()` would throw Cordis v4 missing-inject error, POST /preflight -> 200
    const preflightWithCrashingAdmitRes = await sendLoopbackHttpRequest({
      port,
      method: 'POST',
      path: '/dsh-update-helper/api/preflight',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ targetDshVersion: '0.4.0-alpha.1', profile: 'web' }),
    });
    expect(preflightWithCrashingAdmitRes.status).toBe(200);
    expect(admitSpy).not.toHaveBeenCalled();

    // Even when optional `connection` is absent (ctx.get('connection') === undefined),
    // resolveHostConnection must NEVER fall through to direct hostContext['connection']!
    activeConnection = undefined;
    const statusWithoutConnectionRes = await sendLoopbackHttpRequest({
      port,
      method: 'GET',
      path: '/dsh-update-helper/api/status?profile=web',
      headers: {
        host: 'app',
        origin: 'dsh-app://app',
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(statusWithoutConnectionRes.status).toBe(200);

    const preflightRes = await sendLoopbackHttpRequest({
      port,
      method: 'POST',
      path: '/dsh-update-helper/api/preflight',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ targetDshVersion: '0.4.0-alpha.1', profile: 'web' }),
    });
    expect(preflightRes.status).toBe(200);
    const reportBody = preflightRes.json as {
      counts: { total: number; blocking: number; coUpgradeAvailable: number };
    };
    expect(reportBody.counts.total).toBe(4);
    expect(reportBody.counts.blocking).toBe(1);
    expect(reportBody.counts.coUpgradeAvailable).toBe(1);

    handle.dispose();
    expect(routeDisposed).toBe(true);
    expect(disposedTools).toHaveLength(7);
  }, 30_000);

  it('2. Client runs cleanly under strict Cordis v4 Proxy (inject = ["slots"]) when settings/navigation/router throw on direct access, registering all 4 slots including bottom-left "DSH 更新助手"', () => {
    const slotRegistry: Array<{
      readonly slotName: string;
      readonly options: DshSlotRegistrationOptions;
      readonly render: (props: unknown) => unknown;
    }> = [];
    const disposedSlots: string[] = [];
    const openSectionSpy = vi.fn();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const slots = {
      register(options: DshSlotRegistrationOptions, renderFn: (props: never) => unknown) {
        const entry = {
          slotName: options.name,
          options,
          render: renderFn as (props: unknown) => unknown,
        };
        slotRegistry.push(entry);
        return () => {
          disposedSlots.push(options.name);
          const idx = slotRegistry.indexOf(entry);
          if (idx !== -1) {
            slotRegistry.splice(idx, 1);
          }
        };
      },
      inject(slotName: string, factoryOrObj: (() => unknown) | Readonly<Record<string, unknown>>) {
        expect(typeof factoryOrObj).toBe('function');
        const disposer = (factoryOrObj as () => unknown)();
        expect(slotRegistry.some((entry) => entry.slotName === slotName)).toBe(true);
        return disposer;
      },
    };

    const { ctx: strictClientCtx } = createStrictCordisV4Context({
      injectedServices: [...clientInject],
      availableServices: {
        slots,
        settings: { openSection: openSectionSpy },
        navigation: { openSettings: vi.fn() },
        router: { push: vi.fn() },
      },
    });

    // Sanity check: uninjected optional services MUST throw on direct property read
    expect(() => (strictClientCtx as Record<string, unknown>).settings).toThrow(
      'cannot get property "settings" without inject',
    );
    expect(() => (strictClientCtx as Record<string, unknown>).navigation).toThrow(
      'cannot get property "navigation" without inject',
    );
    expect(() => (strictClientCtx as Record<string, unknown>).router).toThrow(
      'cannot get property "router" without inject',
    );

    const disposeClient = applyClient(strictClientCtx);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(slotRegistry).toHaveLength(4);

    // 1. settings.section (order: 120, label: 'DSH 更新助手', no unknown group field)
    const settingsEntry = slotRegistry.find((s) => s.slotName === 'settings.section');
    expect(settingsEntry?.options).toMatchObject({
      name: 'settings.section',
      id: 'dsh-update-helper',
      order: 120,
    });
    expect('group' in (settingsEntry?.options ?? {})).toBe(false);
    expect((settingsEntry?.options.label as () => string)()).toBe('DSH 更新助手');

    // 2. settings.section.icon (native SVG shield with currentColor & zero hardcoded colors)
    const iconEntry = slotRegistry.find((s) => s.slotName === 'settings.section.icon');
    expect(iconEntry?.options).toMatchObject({
      name: 'settings.section.icon',
      id: 'dsh-update-helper',
    });
    const iconEl = iconEntry?.render(undefined) as React.ReactElement<Record<string, unknown>>;
    expect(React.isValidElement(iconEl)).toBe(true);
    expect(iconEl.type).toBe('svg');
    expect(iconEl.props.stroke).toBe('currentColor');
    expect(iconEl.props.fill).toBe('none');
    const { container: iconContainer, unmount: unmountIcon } = render(iconEl);
    expect(iconContainer.innerHTML).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(iconContainer.innerHTML).not.toMatch(/\b(?:rgba?|hsla?)\s*\(/i);
    unmountIcon();

    // 3. plugins.tab (order: 5, label: '更新助手')
    const pluginsTabEntry = slotRegistry.find((s) => s.slotName === 'plugins.tab');
    expect(pluginsTabEntry?.options).toMatchObject({
      name: 'plugins.tab',
      id: 'dsh-update-helper',
      order: 5,
    });
    expect((pluginsTabEntry?.options.label as () => string)()).toBe('更新助手');

    // 4. tool.call.toolview (update_helper_preflight)
    const toolviewEntry = slotRegistry.find((s) => s.slotName === 'tool.call.toolview');
    expect(toolviewEntry?.options).toMatchObject({
      name: 'tool.call.toolview',
      key: MODEL_TOOL_NAMES.PREFLIGHT,
    });

    // Host settings opener resolved safely via ctx.get('settings') works end-to-end
    dispatchOpenPreflightView();
    expect(openSectionSpy).toHaveBeenCalledWith('dsh-update-helper');

    // Render SettingsPanel (via settings.section) and PreflightToolCard (via tool.call.toolview)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          error: { code: 'SERVICE_UNAVAILABLE', message: 'mocked' },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      ),
    );
    const settingsEl = settingsEntry?.render(undefined) as React.ReactElement;
    expect(React.isValidElement(settingsEl)).toBe(true);
    const { unmount: unmountSettings } = render(settingsEl);
    unmountSettings();

    const pluginsTabEl = pluginsTabEntry?.render(undefined) as React.ReactElement;
    expect(React.isValidElement(pluginsTabEl)).toBe(true);
    const { unmount: unmountPluginsTab } = render(pluginsTabEl);
    unmountPluginsTab();
    fetchSpy.mockRestore();

    const toolCardEl = toolviewEntry?.render({
      phase: 'preparing',
      toolName: MODEL_TOOL_NAMES.PREFLIGHT,
      callId: 'call-strict-proxy-01',
      block: {},
    }) as React.ReactElement;
    expect(React.isValidElement(toolCardEl)).toBe(true);
    const { unmount: unmountToolCard } = render(toolCardEl);
    expect(screen.getByText('正在运行安全体检')).toBeTruthy();
    unmountToolCard();

    disposeClient();
    expect(disposedSlots).toEqual([
      'settings.section',
      'settings.section.icon',
      'plugins.tab',
      'tool.call.toolview',
    ]);
    expect(slotRegistry).toHaveLength(0);
    errorSpy.mockRestore();
  });
});
