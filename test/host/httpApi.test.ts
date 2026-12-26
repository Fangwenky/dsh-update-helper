import { describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  type DshHttpRequestLike,
  type DshWebRouteDefinition,
  type PreflightService,
  type TransactionService,
} from '../../src/core/contracts.js';
import type {
  HostEnvironmentInfo,
  PreflightReport,
  ReleaseInfo,
  RollbackResult,
  SnapshotManifest,
  UpgradeExecutionState,
  UpgradePlan,
} from '../../src/core/types.js';
import {
  MAX_BODY_BYTES,
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  buildUpgradeTargetInfo,
  createHostHttpRoutes,
  createHostRuntimeState,
  dispatchHostHttpRequest,
  registerHostHttpApi,
  sanitizeErrorMessage,
} from '../../src/host/httpApi.js';

function createMockEnv(profile = 'web'): HostEnvironmentInfo {
  return {
    platform: 'linux',
    arch: 'x64',
    distribution: 'npm-global',
    dshVersion: '0.3.2',
    dshChannel: 'latest',
    installDir: '/usr/local/lib/node_modules/@deepseek-ai/dsh',
    dshHomeDir: '/tmp/dsh-home',
    activeProfile: profile,
    profileDir: `/tmp/dsh-home/profiles/${profile}`,
    availableProfiles: ['desktop', 'web'],
    nodeRuntime: {
      executablePath: '/usr/bin/node',
      version: '22.15.0',
      source: 'system-path',
    },
    canSelfUpgradeHostBinary: true,
    detectedAt: '2026-12-26T05:00:00.000Z',
  };
}

function createMockRelease(): ReleaseInfo {
  return {
    version: '0.4.0-alpha.1',
    channel: 'alpha',
    publishedAt: '2026-12-25T00:00:00.000Z',
    breakingChangesCount: 2,
    breakingHighlights: ['ctx.on boolean 3rd arg removed'],
    offlineDegraded: false,
    checkedAt: '2026-12-26T05:00:00.000Z',
  };
}

function createMockReport(profile = 'web'): PreflightReport {
  return {
    reportId: 'rep-20261226-01',
    generatedAt: '2026-12-26T05:00:00.000Z',
    durationMs: 42,
    env: createMockEnv(profile),
    targetDshVersion: '0.4.0-alpha.1',
    isDowngrade: false,
    hostGates: [],
    hasHardHostBlocker: false,
    breakingChangesSummary: ['ctx.on boolean 3rd arg removed'],
    plugins: [
      {
        id: 'sample-plugin',
        packageName: 'sample-plugin',
        displayName: 'Sample Plugin',
        source: 'npm',
        currentVersion: '1.0.0',
        enabled: true,
        pinned: false,
        quarantined: false,
        fiberState: 'active',
        risk: 'co-upgrade-available',
        reasons: ['v1.0.0 requires dsh <0.4.0'],
        evidenceBadges: ['engines.dsh'],
        declaredDshRange: '>=0.2.1 <0.4.0',
        coUpgradeCandidate: {
          version: '2.0.0',
          source: 'npm',
        },
        staticHits: [],
        warnings: {
          hasNativeAddon: false,
          hasDoubleMount: false,
          shadowsCorePackages: [],
          overridesPresetOrProjection: false,
        },
        recommendedAction: 'co-upgrade',
      },
    ],
    counts: {
      total: 1,
      blocking: 0,
      coUpgradeAvailable: 1,
      unknown: 0,
      compatible: 0,
      quarantined: 0,
    },
    catalogDegraded: false,
  };
}

function createMockSnapshot(snapshotId = 'snap-001', profile = 'web'): SnapshotManifest {
  return {
    snapshotId,
    createdAt: '2026-12-26T05:00:00.000Z',
    trigger: 'manual',
    profile,
    dshVersion: '0.3.2',
    distribution: 'npm-global',
    nodeVersion: '22.15.0',
    pluginCount: 1,
    enabledPlugins: ['sample-plugin'],
    files: [
      {
        relativePath: 'profile-package.json',
        originalPath: '/tmp/dsh-home/profiles/web/package.json',
        sha256: 'abc123',
        sizeBytes: 256,
      },
    ],
    totalSizeBytes: 256,
    note: 'before upgrade',
  };
}

function createMockPlan(planId = 'plan-001'): UpgradePlan {
  return {
    planId,
    reportId: 'rep-20261226-01',
    createdAt: '2026-12-26T05:01:00.000Z',
    profile: 'web',
    track: 'cli-detached',
    fromDshVersion: '0.3.2',
    targetDshVersion: '0.4.0-alpha.1',
    isDowngrade: false,
    createSnapshot: true,
    autoRollback: true,
    actions: [
      {
        id: 'sample-plugin',
        packageName: 'sample-plugin',
        action: 'co-upgrade',
        currentVersion: '1.0.0',
        targetVersion: '2.0.0',
        source: 'npm',
      },
    ],
  };
}

function createMockExecutionState(planId = 'plan-001'): UpgradeExecutionState {
  return {
    executionId: 'exec-001',
    planId,
    track: 'cli-detached',
    profile: 'web',
    fromDshVersion: '0.3.2',
    targetDshVersion: '0.4.0-alpha.1',
    phase: 'committed',
    progressPercent: 100,
    snapshotId: 'snap-001',
    steps: [],
    startedAt: '2026-12-26T05:02:00.000Z',
    updatedAt: '2026-12-26T05:02:30.000Z',
    finishedAt: '2026-12-26T05:02:30.000Z',
  };
}

function createMockServices() {
  const snapshot = createMockSnapshot();
  const plan = createMockPlan();
  const executionState = createMockExecutionState();
  const rollbackResult: RollbackResult = {
    success: true,
    snapshotId: snapshot.snapshotId,
    profile: 'web',
    restoredDshVersion: '0.3.2',
    restoredFiles: ['profile-package.json'],
    restoredPlugins: ['sample-plugin'],
    hostDowngraded: true,
    warnings: [],
  };

  const preflight: PreflightService = {
    detectEnvironment: vi.fn(async (opts) => createMockEnv(opts?.profile ?? 'web')),
    getLatestReleaseInfo: vi.fn(async () => createMockRelease()),
    runPreflight: vi.fn(async (opts) => createMockReport(opts?.profile ?? 'web')),
    explainIssue: vi.fn(async () => ({
      found: true,
      title: 'Removed boolean flag',
      summary: 'ctx.on 3rd boolean argument removed',
      remediation: 'Pass { prepend: true } instead.',
    })),
    loadBreakingRules: vi.fn(async () => ({
      schemaVersion: 1 as const,
      version: '0.1.0',
      generatedAt: '2026-12-26T00:00:00.000Z',
      sourceRepo: 'deepseek-ai/dsh',
      minDshVersion: '0.2.1',
      maxDshVersion: '0.4.0-alpha.1',
      rules: [],
    })),
  };

  const tx: TransactionService = {
    createSnapshot: vi.fn(async () => snapshot),
    listSnapshots: vi.fn(async () => [snapshot]),
    getSnapshot: vi.fn(async (id) => (id === snapshot.snapshotId ? snapshot : null)),
    createPlan: vi.fn(async () => plan),
    loadPlan: vi.fn(async (id) => (id === plan.planId ? plan : null)),
    applyPlan: vi.fn(async () => executionState),
    getExecutionState: vi.fn(async () => executionState),
    rollback: vi.fn(async () => rollbackResult),
    listQuarantined: vi.fn(async () => []),
    restoreQuarantined: vi.fn(async (input) => ({
      restored: input.all ? ['legacy-plugin'] : [...(input.packageNames ?? [])],
      failed: [],
    })),
    togglePlugin: vi.fn(async (input) => ({
      packageName: input.packageName,
      enabled: input.enabled,
    })),
    setPluginPinned: vi.fn(async (input) => ({
      packageName: input.packageName,
      pinned: input.pinned,
    })),
    getPreferences: vi.fn(async () => ({ pinnedPlugins: [] })),
    enterSafeMode: vi.fn(async () => ({ snapshot, disabledPlugins: ['sample-plugin'] })),
    runDoctor: vi.fn(async () => ({
      checkedAt: '2026-12-26T05:00:00.000Z',
      profile: 'web',
      healthy: true,
      issues: [],
      detectedBakFiles: [],
      pendingPlanPresent: false,
      staleLockDetected: false,
    })),
    checkPendingDesktopPlan: vi.fn(async () => null),
    resumePendingDesktopPlan: vi.fn(async () => null),
  };

  return { preflight, tx, snapshot, plan, executionState, rollbackResult };
}

function sameOriginReq(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string | undefined> = {},
): DshHttpRequestLike {
  return {
    method,
    path,
    headers: {
      host: '127.0.0.1:3000',
      origin: 'http://127.0.0.1:3000',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body,
  };
}

describe('Host HTTP API routes & auth contract', () => {
  it('registers all 11 canonical routes with auth: required on every route', () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    expect(routes).toHaveLength(11);
    for (const route of routes) {
      expect(route.auth).toBe('required');
      expect(route.path.startsWith('/dsh-update-helper/api/')).toBe(true);
    }

    const signatures = routes.map((r) => `${r.method} ${r.path}`);
    expect(signatures).toEqual([
      `GET ${API_ROUTES.STATUS}`,
      `POST ${API_ROUTES.PREFLIGHT}`,
      `POST ${API_ROUTES.PLUGIN_TOGGLE}`,
      `POST ${API_ROUTES.PLUGIN_PIN}`,
      `POST ${API_ROUTES.QUARANTINE_RESTORE}`,
      `GET ${API_ROUTES.SNAPSHOTS}`,
      `POST ${API_ROUTES.SNAPSHOTS}`,
      `POST ${API_ROUTES.ROLLBACK}`,
      `POST ${API_ROUTES.PLAN}`,
      `POST ${API_ROUTES.APPLY}`,
      `GET ${API_ROUTES.EXECUTION_STATE}`,
    ]);
  });

  it('rejects cross-origin, null origin, cross-site Sec-Fetch-Site, and unverified CSRF POST requests with 403', async () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    const cases: DshHttpRequestLike[] = [
      // Mismatched Origin on GET
      {
        method: 'GET',
        path: API_ROUTES.STATUS,
        headers: { host: '127.0.0.1:3000', origin: 'https://evil.example' },
      },
      // Origin: null
      {
        method: 'POST',
        path: API_ROUTES.PREFLIGHT,
        headers: { host: '127.0.0.1:3000', origin: 'null', 'content-type': 'application/json' },
        body: {},
      },
      // Cross-site Sec-Fetch-Site
      {
        method: 'POST',
        path: API_ROUTES.SNAPSHOTS,
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'sec-fetch-site': 'cross-site',
        },
        body: {},
      },
      // Mismatched Referer without Origin
      {
        method: 'POST',
        path: API_ROUTES.PREFLIGHT,
        headers: {
          host: '127.0.0.1:3000',
          referer: 'https://attacker.invalid/csrf.html',
        },
        body: {},
      },
      // State-changing POST with no Origin, no Referer, and no Sec-Fetch-Site
      {
        method: 'POST',
        path: API_ROUTES.SNAPSHOTS,
        headers: {
          host: '127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: {},
      },
      // Simple form POST without Sec-Fetch-Site: same-origin or X-Requested-With
      {
        method: 'POST',
        path: API_ROUTES.PLUGIN_PIN,
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: { packageName: 'sample-plugin', pinned: true },
      },
    ];

    for (const req of cases) {
      const res = await dispatchHostHttpRequest(routes, req);
      expect(res.status).toBe(403);
      expect((res.body as { error: { code: string } }).error.code).toBe('CROSS_ORIGIN_FORBIDDEN');
    }
  });

  it('serves all 11 routes for valid same-origin requests', async () => {
    const { preflight, tx } = createMockServices();
    const state = createHostRuntimeState();
    const routes = createHostHttpRoutes({ preflight, tx, state });

    const statusRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('GET', `${API_ROUTES.STATUS}?profile=web`),
    );
    expect(statusRes.status).toBe(200);
    expect((statusRes.body as { env: HostEnvironmentInfo }).env.activeProfile).toBe('web');

    const preflightRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PREFLIGHT, {
        targetDshVersion: '0.4.0-alpha.1',
        profile: 'web',
        forceRefresh: true,
      }),
    );
    expect(preflightRes.status).toBe(200);
    expect((preflightRes.body as PreflightReport).reportId).toBe('rep-20261226-01');

    const toggleRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_TOGGLE, {
        packageName: '@deepseek-ai/sample-plugin',
        enabled: false,
        profile: 'web',
      }),
    );
    expect(toggleRes.status).toBe(200);
    expect(tx.togglePlugin).toHaveBeenCalledWith({
      packageName: '@deepseek-ai/sample-plugin',
      enabled: false,
      profile: 'web',
    });

    const pinRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_PIN, {
        packageName: 'sample-plugin',
        pinned: true,
        profile: 'web',
      }),
    );
    expect(pinRes.status).toBe(200);
    expect(tx.setPluginPinned).toHaveBeenCalledWith({
      packageName: 'sample-plugin',
      pinned: true,
    });

    const restoreRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.QUARANTINE_RESTORE, {
        packageName: 'legacy-plugin',
        profile: 'web',
        upgradeFirst: true,
      }),
    );
    expect(restoreRes.status).toBe(200);
    expect(tx.restoreQuarantined).toHaveBeenCalledWith({
      profile: 'web',
      packageNames: ['legacy-plugin'],
      upgradeBeforeRestore: true,
    });

    const listSnapRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('GET', `${API_ROUTES.SNAPSHOTS}?profile=web`),
    );
    expect(listSnapRes.status).toBe(200);
    expect((listSnapRes.body as { snapshots: SnapshotManifest[] }).snapshots).toHaveLength(1);

    const createSnapRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.SNAPSHOTS, {
        profile: 'web',
        note: 'manual checkpoint',
      }),
    );
    expect(createSnapRes.status).toBe(201);
    expect(tx.createSnapshot).toHaveBeenCalledWith({
      trigger: 'manual',
      profile: 'web',
      note: 'manual checkpoint',
    });

    const planRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLAN, {
        reportId: 'rep-20261226-01',
        profile: 'web',
        targetDshVersion: '0.4.0-alpha.1',
        actions: [
          {
            id: 'sample-plugin',
            packageName: 'sample-plugin',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: '2.0.0',
            source: 'npm',
          },
        ],
      }),
    );
    expect(planRes.status).toBe(201);

    const applyRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.APPLY, {
        planId: 'plan-001',
        autoRollback: true,
      }),
    );
    expect(applyRes.status).toBe(200);
    expect(tx.applyPlan).toHaveBeenCalledWith({
      planId: 'plan-001',
      autoRollback: true,
      approvedByUser: true,
    });

    const rollbackRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.ROLLBACK, {
        snapshotId: 'snap-001',
        profile: 'web',
      }),
    );
    expect(rollbackRes.status).toBe(200);

    const execStateRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('GET', API_ROUTES.EXECUTION_STATE),
    );
    expect(execStateRes.status).toBe(200);
    expect(
      (execStateRes.body as { executionState: UpgradeExecutionState }).executionState.phase,
    ).toBe('committed');
  });

  it('rejects parameter injection, path traversal, invalid SemVer, and prototype pollution with 400', async () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    const invalidRequests: DshHttpRequestLike[] = [
      sameOriginReq('POST', API_ROUTES.PLUGIN_TOGGLE, {
        packageName: '-evil; rm -rf /',
        enabled: true,
      }),
      sameOriginReq('POST', API_ROUTES.PREFLIGHT, {
        targetDshVersion: 'v0.4.0',
      }),
      sameOriginReq('POST', API_ROUTES.PREFLIGHT, {
        profile: '../etc/passwd',
      }),
      sameOriginReq('POST', API_ROUTES.ROLLBACK, {
        snapshotId: 'CON',
      }),
      sameOriginReq('POST', API_ROUTES.APPLY, {
        planId: '../../escape',
      }),
      sameOriginReq('POST', API_ROUTES.SNAPSHOTS, {
        note: 'bad\u0000note',
      }),
      sameOriginReq(
        'POST',
        API_ROUTES.PLUGIN_PIN,
        '{"__proto__":{"polluted":true},"packageName":"a","pinned":true}',
      ),
      sameOriginReq('POST', API_ROUTES.QUARANTINE_RESTORE, {
        profile: 'web',
      }),
    ];

    for (const req of invalidRequests) {
      const res = await dispatchHostHttpRequest(routes, req);
      expect(res.status).toBe(400);
      expect((res.body as { ok: boolean }).ok).toBe(false);
    }
  });

  it('returns structured 404, 409, 500, and 503 errors without leaking stacks or host paths', async () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    // Unknown route -> 404
    const unknownRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('GET', '/dsh-update-helper/api/does-not-exist'),
    );
    expect(unknownRes.status).toBe(404);
    expect((unknownRes.body as { error: { code: string } }).error.code).toBe('ROUTE_NOT_FOUND');

    // Missing planId -> 404
    const missingPlanRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.APPLY, { planId: 'plan-missing' }),
    );
    expect(missingPlanRes.status).toBe(404);
    expect((missingPlanRes.body as { error: { code: string } }).error.code).toBe('PLAN_NOT_FOUND');

    // Missing snapshotId -> 404
    const missingSnapRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.ROLLBACK, { snapshotId: 'snap-missing' }),
    );
    expect(missingSnapRes.status).toBe(404);
    expect((missingSnapRes.body as { error: { code: string } }).error.code).toBe(
      'SNAPSHOT_NOT_FOUND',
    );

    // Lock conflict -> 409
    vi.mocked(tx.createSnapshot).mockRejectedValueOnce(
      Object.assign(
        new Error('Lock held by pid 1234 at /home/alice/.dsh/update-helper/lock.json'),
        {
          code: 'LOCK_CONFLICT',
        },
      ),
    );
    const lockRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.SNAPSHOTS, {}),
    );
    expect(lockRes.status).toBe(409);
    const lockBody = lockRes.body as { error: { code: string; message: string } };
    expect(lockBody.error.code).toBe('LOCK_CONFLICT');
    expect(lockBody.error.message).not.toContain('/home/alice');

    // Unexpected internal error -> 500 without stack trace or path leak
    vi.mocked(preflight.runPreflight).mockRejectedValueOnce(
      new Error('Fatal crash reading C:\\Users\\secret\\token.key\n    at secretFn (file.ts:1:1)'),
    );
    const internalRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PREFLIGHT, {}),
    );
    expect(internalRes.status).toBe(500);
    const internalStr = JSON.stringify(internalRes.body);
    expect(internalStr).toContain('INTERNAL_ERROR');
    expect(internalStr).not.toContain('secret');
    expect(internalStr).not.toContain('secretFn');

    // Uninjected services -> 503
    const degradedRoutes = createHostHttpRoutes({});
    const degradedRes = await dispatchHostHttpRequest(
      degradedRoutes,
      sameOriginReq('GET', API_ROUTES.STATUS),
    );
    expect(degradedRes.status).toBe(503);
    expect((degradedRes.body as { error: { code: string } }).error.code).toBe(
      'SERVICE_UNAVAILABLE',
    );
  });

  it('registers on webserver and disposes every route handle on teardown', () => {
    const { preflight, tx } = createMockServices();
    const registered: DshWebRouteDefinition[] = [];
    const disposeCalls: number[] = [];

    const teardown = registerHostHttpApi(
      {
        addRoute(route) {
          const idx = registered.push(route);
          return () => disposeCalls.push(idx);
        },
      },
      { preflight, tx },
    );

    expect(registered).toHaveLength(11);
    teardown();
    teardown(); // idempotent
    expect(disposeCalls).toHaveLength(11);
  });

  it('supports explicit allowedOrigins (including Electron custom protocols) over Sec-Fetch-Site while rejecting file://, trailing slashes, and no-cors (P1-1, P2-2)', async () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({
      preflight,
      tx,
      allowedOrigins: ['app://dsh-desktop', 'https://panel.local:8443'],
    });

    // Electron custom protocol Origin in allowedOrigins succeeds even with Sec-Fetch-Site: cross-site
    const customProtoRes = await dispatchHostHttpRequest(routes, {
      method: 'POST',
      path: API_ROUTES.PREFLIGHT,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'app://dsh-desktop',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      body: {},
    });
    expect(customProtoRes.status).toBe(200);

    // Still blocks Sec-Fetch-Mode: no-cors on write requests even for allowedOrigins
    const noCorsRes = await dispatchHostHttpRequest(routes, {
      method: 'POST',
      path: API_ROUTES.PREFLIGHT,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'app://dsh-desktop',
        'sec-fetch-mode': 'no-cors',
        'content-type': 'application/json',
      },
      body: {},
    });
    expect(noCorsRes.status).toBe(403);

    // Rejects file:// even if passed in allowedOrigins
    const fileRoutes = createHostHttpRoutes({
      preflight,
      tx,
      allowedOrigins: ['file://localhost'],
    });
    const fileOriginRes = await dispatchHostHttpRequest(fileRoutes, {
      method: 'POST',
      path: API_ROUTES.PREFLIGHT,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'file://localhost',
      },
      body: {},
    });
    expect(fileOriginRes.status).toBe(403);

    // Rejects Origin with trailing slash or path
    for (const badOrigin of ['http://127.0.0.1:3000/', 'http://127.0.0.1:3000/app']) {
      const res = await dispatchHostHttpRequest(routes, {
        method: 'POST',
        path: API_ROUTES.PREFLIGHT,
        headers: {
          host: '127.0.0.1:3000',
          origin: badOrigin,
          'sec-fetch-site': 'same-origin',
        },
        body: {},
      });
      expect(res.status).toBe(403);
    }
  });

  it('rejects duplicate case-variant or empty-array security headers (P1-2)', async () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    const duplicateOrigin = await dispatchHostHttpRequest(routes, {
      method: 'POST',
      path: API_ROUTES.PREFLIGHT,
      headers: {
        host: '127.0.0.1:3000',
        Origin: 'http://127.0.0.1:3000',
        origin: 'https://evil.example',
      },
      body: {},
    });
    expect(duplicateOrigin.status).toBe(403);

    const emptyArraySecFetch = await dispatchHostHttpRequest(routes, {
      method: 'GET',
      path: API_ROUTES.STATUS,
      headers: {
        host: '127.0.0.1:3000',
        'sec-fetch-site': [],
      },
    });
    expect(emptyArraySecFetch.status).toBe(403);

    const multiHost = await dispatchHostHttpRequest(routes, {
      method: 'GET',
      path: API_ROUTES.STATUS,
      headers: {
        host: ['127.0.0.1:3000', 'evil.example'],
      },
    });
    expect(multiHost.status).toBe(400);
  });

  it('parses Buffer/Uint8Array JSON bodies, rejects invalid UTF-8, oversized payloads (413), deep nesting, and excessive nodes (P1-3, P1-4, P1-5)', async () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    // Valid Buffer JSON body
    const bufRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq(
        'POST',
        API_ROUTES.PLUGIN_PIN,
        Buffer.from(JSON.stringify({ packageName: 'sample-plugin', pinned: true }), 'utf8'),
      ),
    );
    expect(bufRes.status).toBe(200);

    // Invalid UTF-8 bytes in Uint8Array -> 400
    const badUtf8Res = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_PIN, new Uint8Array([0xff, 0xfe, 0xfd])),
    );
    expect(badUtf8Res.status).toBe(400);

    // Oversized Buffer -> 413 PAYLOAD_TOO_LARGE
    const hugeBuf = Buffer.alloc(MAX_BODY_BYTES + 16, 0x20);
    const tooLargeRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PREFLIGHT, hugeBuf),
    );
    expect(tooLargeRes.status).toBe(413);
    expect((tooLargeRes.body as { error: { code: string } }).error.code).toBe('PAYLOAD_TOO_LARGE');

    // Deeply nested object beyond MAX_JSON_DEPTH -> 400 (never silently skipped!)
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i <= MAX_JSON_DEPTH + 2; i += 1) {
      deep = { nested: deep };
    }
    const deepRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PREFLIGHT, deep),
    );
    expect(deepRes.status).toBe(400);

    // Excessive JSON nodes beyond MAX_JSON_NODES -> 413
    const manyNodes = { items: Array.from({ length: MAX_JSON_NODES + 5 }, (_, idx) => idx) };
    const nodesRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PREFLIGHT, manyNodes),
    );
    expect(nodesRes.status).toBe(413);

    // Oversized Content-Length header -> 413 PAYLOAD_TOO_LARGE immediately
    const oversizedHeaderRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq(
        'POST',
        API_ROUTES.PREFLIGHT,
        {},
        {
          'content-length': String(MAX_BODY_BYTES + 1),
        },
      ),
    );
    expect(oversizedHeaderRes.status).toBe(413);
    expect((oversizedHeaderRes.body as { error: { code: string } }).error.code).toBe(
      'PAYLOAD_TOO_LARGE',
    );

    // Non-numeric / negative / duplicate / empty-array Content-Length headers -> 400 INVALID_REQUEST
    for (const badHeaders of [
      { 'content-length': 'abc' },
      { 'content-length': '-10' },
      { 'content-length': '12.5' },
      { 'content-length': '' },
      { 'Content-Length': '10', 'content-length': '10' },
      { 'content-length': [] as unknown as string },
    ]) {
      const badClRes = await dispatchHostHttpRequest(routes, {
        method: 'POST',
        path: API_ROUTES.PREFLIGHT,
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          ...badHeaders,
        },
        body: {},
      });
      expect(badClRes.status).toBe(400);
      expect((badClRes.body as { error: { code: string } }).error.code).toBe('INVALID_REQUEST');
    }
  });

  it('does not misclassify pnpm-lock.yaml or ENOENT as 409/404 and returns static safe messages (P1-6)', async () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    // Error mentioning pnpm-lock.yaml must NOT be misclassified as 409 LOCK_CONFLICT
    vi.mocked(tx.createSnapshot).mockRejectedValueOnce(
      new Error('Failed to read /Users/alice/My Docs/pnpm-lock.yaml'),
    );
    const pnpmRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.SNAPSHOTS, {}),
    );
    expect(pnpmRes.status).toBe(500);
    expect((pnpmRes.body as { error: { code: string } }).error.code).toBe('INTERNAL_ERROR');

    // Raw ENOENT must NOT be misclassified as 404
    vi.mocked(tx.createSnapshot).mockRejectedValueOnce(
      Object.assign(new Error('ENOENT: no such file /secret/internal.bin'), { code: 'ENOENT' }),
    );
    const enoentRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.SNAPSHOTS, {}),
    );
    expect(enoentRes.status).toBe(500);
    expect(JSON.stringify(enoentRes.body)).not.toContain('/secret');
  });

  it('enforces P2 HTTP hardening: ignores waitPid on /apply, redacts complex paths, preserves 404 route path, caps merged quarantine batch, invalidates reportsById, sanitizes releaseNotesUrl, and rolls back partial registration', async () => {
    const { preflight, tx } = createMockServices();
    const state = createHostRuntimeState();
    const routes = createHostHttpRoutes({ preflight, tx, state });

    // POST /apply ignores waitPid (CLI-only field)
    await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.APPLY, {
        planId: 'plan-001',
        waitPid: 9999,
      }),
    );
    expect(tx.applyPlan).toHaveBeenCalledWith({
      planId: 'plan-001',
      approvedByUser: true,
    });

    // 404 ROUTE_NOT_FOUND preserves route path instead of turning it into <path>
    const notFoundRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('GET', '/dsh-update-helper/api/unknown-route'),
    );
    expect(notFoundRes.status).toBe(404);
    expect((notFoundRes.body as { error: { message: string } }).error.message).toContain(
      '/dsh-update-helper/api/unknown-route',
    );

    // sanitizeErrorMessage redacts spaces, @scope, ~/, UNC, and Windows forward-slash paths
    expect(sanitizeErrorMessage('Failed reading "/Users/alice/My Docs/secret.json"')).not.toContain(
      'alice',
    );
    expect(
      sanitizeErrorMessage('Missing /opt/dsh/node_modules/@deepseek-ai/dsh/index.js'),
    ).not.toContain('@deepseek-ai');
    expect(sanitizeErrorMessage('Bad file ~/.dsh/profiles/web/package.json')).not.toContain('.dsh');
    expect(sanitizeErrorMessage('UNC \\\\fileserver\\share\\secret\\file.txt')).not.toContain(
      'fileserver',
    );
    expect(sanitizeErrorMessage('Win C:/Users/alice/AppData/secret.json')).not.toContain('alice');

    // quarantine-restore merged batch > 200 -> 400
    const batch200 = Array.from({ length: 200 }, (_, i) => `pkg-${i}`);
    const overBatchRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.QUARANTINE_RESTORE, {
        packageName: 'extra-pkg-201',
        packageNames: batch200,
      }),
    );
    expect(overBatchRes.status).toBe(400);

    // invalidateReports clears reportsById too
    const report = createMockReport('web');
    state.recordReport(report);
    expect(state.getReportById(report.reportId)).not.toBeNull();
    state.invalidateReports('web');
    expect(state.getReportById(report.reportId)).toBeNull();

    // buildUpgradeTargetInfo strips unsafe releaseNotesUrl
    const safeTarget = buildUpgradeTargetInfo('0.3.2', {
      ...createMockRelease(),
      releaseNotesUrl: 'javascript:alert(1)',
    });
    expect(safeTarget.releaseNotesUrl).toBeUndefined();

    // registerHostHttpApi rolls back already-registered routes if a later registration throws
    const rolledBack: number[] = [];
    let count = 0;
    expect(() =>
      registerHostHttpApi(
        {
          registerRoute() {
            count += 1;
            if (count === 4) {
              throw new Error('Route registration boom');
            }
            const id = count;
            return () => rolledBack.push(id);
          },
        },
        { preflight, tx },
      ),
    ).toThrow('Route registration boom');
    expect(rolledBack).toEqual([3, 2, 1]);
  });

  it('maps HOST_BLOCKERS_NOT_ACKNOWLEDGED (409), USER_APPROVAL_REQUIRED (403), and DESKTOP_HOST_BINARY_FORBIDDEN (409) without leaking host paths', async () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    vi.mocked(tx.applyPlan).mockRejectedValueOnce(
      Object.assign(
        new Error('Upgrade plan has unacknowledged blockers at /Users/secret/.dsh/plans/p.json'),
        { code: 'HOST_BLOCKERS_NOT_ACKNOWLEDGED' },
      ),
    );
    const blockerRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.APPLY, { planId: 'plan-001' }),
    );
    expect(blockerRes.status).toBe(409);
    expect((blockerRes.body as { error: { code: string } }).error.code).toBe(
      'HOST_BLOCKERS_NOT_ACKNOWLEDGED',
    );
    expect(JSON.stringify(blockerRes.body)).not.toContain('/Users/secret');

    vi.mocked(tx.applyPlan).mockRejectedValueOnce(
      Object.assign(new Error('Explicit approval missing at /Users/secret/tx.ts'), {
        code: 'USER_APPROVAL_REQUIRED',
      }),
    );
    const approvalRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.APPLY, { planId: 'plan-001' }),
    );
    expect(approvalRes.status).toBe(403);
    expect((approvalRes.body as { error: { code: string } }).error.code).toBe(
      'USER_APPROVAL_REQUIRED',
    );
    expect(JSON.stringify(approvalRes.body)).not.toContain('/Users/secret');

    vi.mocked(tx.rollback).mockRejectedValueOnce(
      Object.assign(new Error('Refusing to mutate /Applications/DeepSeek Harness.app'), {
        code: 'DESKTOP_HOST_BINARY_FORBIDDEN',
      }),
    );
    const desktopRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.ROLLBACK, {
        snapshotId: 'snap-001',
        restoreHostBinary: true,
      }),
    );
    expect(desktopRes.status).toBe(409);
    expect((desktopRes.body as { error: { code: string } }).error.code).toBe(
      'DESKTOP_HOST_BINARY_FORBIDDEN',
    );
    expect(JSON.stringify(desktopRes.body)).not.toContain('/Applications/');
  });

  it('omits hostBlockersAcknowledged: false on blocker-free cached reports while enforcing it on hard-blocker reports', async () => {
    const { preflight, tx } = createMockServices();
    const state = createHostRuntimeState();
    const routes = createHostHttpRoutes({ preflight, tx, state });

    // 1. Blocker-free report cached in state -> even if caller sends hostBlockersAcknowledged: false, omit it
    const cleanReport = createMockReport('web');
    state.recordReport(cleanReport);
    const cleanPlanRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLAN, {
        reportId: cleanReport.reportId,
        profile: 'web',
        targetDshVersion: '0.4.0-alpha.1',
        actions: [],
        hostBlockersAcknowledged: false,
      }),
    );
    expect(cleanPlanRes.status).toBe(201);
    const cleanCall = vi.mocked(tx.createPlan).mock.calls[0]?.[0];
    expect(cleanCall).toBeDefined();
    expect(cleanCall).not.toHaveProperty('hostBlockersAcknowledged');

    // 2. Hard-blocker report cached in state -> omitting acknowledgement still records hostBlockersAcknowledged: false
    const blockedReport: PreflightReport = {
      ...cleanReport,
      reportId: 'rep-blocked-01',
      hasHardHostBlocker: true,
      hostGates: [
        {
          code: 'NODE_VERSION_TOO_LOW',
          severity: 'blocker',
          title: 'Node too low',
          detail: 'Node 18 < 20',
          remediation: 'Upgrade Node',
        },
      ],
    };
    state.recordReport(blockedReport);

    const unackPlanRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLAN, {
        reportId: blockedReport.reportId,
        profile: 'web',
        targetDshVersion: '0.4.0-alpha.1',
        actions: [],
      }),
    );
    expect(unackPlanRes.status).toBe(201);
    expect(vi.mocked(tx.createPlan).mock.calls[1]?.[0]).toMatchObject({
      reportId: 'rep-blocked-01',
      hostBlockersAcknowledged: false,
    });

    // 3. Hard-blocker report with explicit hostBlockersAcknowledged: true preserves true
    const ackPlanRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLAN, {
        reportId: blockedReport.reportId,
        profile: 'web',
        targetDshVersion: '0.4.0-alpha.1',
        actions: [],
        hostBlockersAcknowledged: true,
      }),
    );
    expect(ackPlanRes.status).toBe(201);
    expect(vi.mocked(tx.createPlan).mock.calls[2]?.[0]).toMatchObject({
      reportId: 'rep-blocked-01',
      hostBlockersAcknowledged: true,
    });
  });
});
