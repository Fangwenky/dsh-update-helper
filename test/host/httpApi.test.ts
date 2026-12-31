import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  API_BASE_PATH,
  API_ROUTES,
  type DshConnectionLike,
  type DshHostContextLike,
  type DshHttpRequestLike,
  type DshNodeHttpRequestLike,
  type DshNodeHttpResponseLike,
  type DshWebRouteDefinition,
  type DshWebServerPrefixRouteDefinition,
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
  assertSameOriginRequest,
  buildUpgradeTargetInfo,
  createHostHttpRoutes,
  createHostRuntimeState,
  dispatchHostHttpRequest,
  parseQueryRecord,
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
    cancelPendingDesktopHandoff: vi.fn(async (input) => ({
      cancelled: true,
      planId: plan.planId,
      profile: input?.profile ?? 'web',
      snapshotId: snapshot.snapshotId,
      restoredFromSnapshot: true,
      restoredPlugins: ['legacy-plugin'],
      warnings: [],
    })),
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
  it('registers all 13 canonical routes with auth: required on every route', () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    expect(routes).toHaveLength(13);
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
      `POST ${API_ROUTES.PLUGIN_UPDATE}`,
      `POST ${API_ROUTES.QUARANTINE_RESTORE}`,
      `GET ${API_ROUTES.SNAPSHOTS}`,
      `POST ${API_ROUTES.SNAPSHOTS}`,
      `POST ${API_ROUTES.ROLLBACK}`,
      `POST ${API_ROUTES.PLAN}`,
      `POST ${API_ROUTES.APPLY}`,
      `GET ${API_ROUTES.EXECUTION_STATE}`,
      `POST ${API_ROUTES.PENDING_PLAN_CANCEL}`,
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

    vi.mocked(tx.listQuarantined).mockResolvedValueOnce([
      {
        id: 'legacy-plugin',
        packageName: 'legacy-plugin',
        displayName: 'Legacy Plugin',
        previousVersion: '1.0.0',
        previousEnabled: true,
        quarantinedAt: '2026-12-26T05:00:00.000Z',
        reason: 'Incompatible',
        targetDshVersion: '0.4.0-alpha.1',
      },
    ]);
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce({
      ...createMockReport('web'),
      plugins: [
        ...createMockReport('web').plugins,
        {
          id: 'legacy-plugin',
          packageName: 'legacy-plugin',
          displayName: 'Legacy Plugin',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: false,
          pinned: false,
          quarantined: true,
          fiberState: 'disabled',
          risk: 'blocking',
          reasons: ['Incompatible'],
          evidenceBadges: ['engines.dsh'],
          declaredDshRange: '>=0.2.1 <0.4.0',
          availableUpdate: {
            latestCompatibleVersion: '2.0.0',
            latestVersion: '2.0.0',
            source: 'npm',
            compatibleWithCurrentDsh: true,
          },
          staticHits: [],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'quarantine',
        },
      ],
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
      upgradeTargets: {
        'legacy-plugin': {
          targetVersion: '2.0.0',
          source: 'npm',
        },
      },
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

    expect(registered).toHaveLength(13);
    teardown();
    teardown(); // idempotent
    expect(disposeCalls).toHaveLength(13);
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

  it('preserves `this` binding on class-based connection.requestRejection and supports connection.admit (P1-1)', async () => {
    const { preflight, tx } = createMockServices();
    let capturedHandler: DshWebServerPrefixRouteDefinition['handler'] | undefined;

    class PolicyConnection implements DshConnectionLike {
      readonly #secret: string;
      policy:
        | 'allow'
        | 'reject-via-rejection'
        | 'admit-false'
        | 'admit-ok-false'
        | 'admit-obj-false';

      constructor(
        secret: string,
        policy:
          | 'allow'
          | 'reject-via-rejection'
          | 'admit-false'
          | 'admit-ok-false'
          | 'admit-obj-false',
      ) {
        this.#secret = secret;
        this.policy = policy;
      }

      async requestRejection(req: DshNodeHttpRequestLike) {
        // Accessing private field `#secret` and `this.policy` would throw TypeError if unbound!
        if (this.#secret !== 'guard-secret') {
          throw new Error('Lost receiver binding');
        }
        if (this.policy === 'reject-via-rejection' && req.url?.includes('/status')) {
          return {
            status: 429,
            code: 'RATE_LIMITED',
            message: 'Too many requests from host policy',
          };
        }
        return null;
      }

      async admit(_req: DshNodeHttpRequestLike) {
        if (this.#secret !== 'guard-secret') {
          throw new Error('Lost receiver binding');
        }
        if (this.policy === 'admit-false') {
          return false;
        }
        if (this.policy === 'admit-ok-false') {
          return { ok: false, status: 401, code: 'TOKEN_EXPIRED', message: 'Session expired' };
        }
        if (this.policy === 'admit-obj-false') {
          return { admitted: false, statusCode: 451, reason: 'Blocked by policy' };
        }
        return { admitted: true };
      }
    }

    const connection = new PolicyConnection('guard-secret', 'reject-via-rejection');
    const hostContext: DshHostContextLike = {
      inject: vi.fn(),
      get: (name: string) => (name === 'connection' ? connection : undefined),
    };

    const teardown = registerHostHttpApi(
      {
        register(route) {
          capturedHandler = route.handler;
          return () => undefined;
        },
      },
      { preflight, tx, hostContext },
    );

    const invoke = async (url = `${API_ROUTES.STATUS}?profile=web`, peer?: unknown) => {
      let status = 0;
      let rawBody = '';
      const headers: Record<string, string> = {};
      const res: DshNodeHttpResponseLike = {
        writeHead(code, hdrs) {
          status = code;
          if (hdrs) {
            for (const [k, v] of Object.entries(hdrs)) {
              headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
            }
          }
        },
        end(chunk) {
          rawBody = chunk ? String(chunk) : '';
        },
      };
      const req: DshNodeHttpRequestLike = {
        method: 'GET',
        url,
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'sec-fetch-site': 'same-origin',
        },
      };
      await capturedHandler?.(req, res, peer);
      return {
        status,
        headers,
        body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null,
      };
    };

    // 1. Bound requestRejection rejects with 429 RATE_LIMITED (even when peer is already supplied)
    const r1 = await invoke(`${API_ROUTES.STATUS}?profile=web`, { id: 'peer-1' });
    expect(r1.status).toBe(429);
    expect((r1.body?.error as { code: string }).code).toBe('RATE_LIMITED');

    // 2. Bound admit returning false (when peer is omitted) -> 403 CONNECTION_REJECTED
    connection.policy = 'admit-false';
    const r2 = await invoke();
    expect(r2.status).toBe(403);
    expect((r2.body?.error as { code: string }).code).toBe('CONNECTION_REJECTED');

    // 2b. When webServer already admitted request and passed `peer`, admit is skipped -> 200 OK
    const r2Admitted = await invoke(`${API_ROUTES.STATUS}?profile=web`, { id: 'peer-1' });
    expect(r2Admitted.status).toBe(200);

    // 3. Bound admit returning { ok: false, status: 401, code: 'TOKEN_EXPIRED' } -> 401
    connection.policy = 'admit-ok-false';
    const r3 = await invoke();
    expect(r3.status).toBe(401);
    expect((r3.body?.error as { code: string }).code).toBe('TOKEN_EXPIRED');

    // 4. Bound admit returning { admitted: false, statusCode: 451, reason: ... } -> 451
    connection.policy = 'admit-obj-false';
    const r4 = await invoke();
    expect(r4.status).toBe(451);
    expect((r4.body?.error as { message: string }).message).toBe('Blocked by policy');

    // 5. Bound admit returning { admitted: true } -> 200 OK
    connection.policy = 'allow';
    const r5 = await invoke();
    expect(r5.status).toBe(200);

    // 6. Connection exposing ONLY `admit` (no `requestRejection`) still enforces `admit`
    class AdmitOnlyConnection implements DshConnectionLike {
      readonly #allowed = false;
      admit() {
        return this.#allowed;
      }
    }
    let admitOnlyHandler: DshWebServerPrefixRouteDefinition['handler'] | undefined;
    const teardownAdmitOnly = registerHostHttpApi(
      {
        register(route) {
          admitOnlyHandler = route.handler;
          return () => undefined;
        },
      },
      {
        preflight,
        tx,
        hostContext: {
          inject: vi.fn(),
          connection: new AdmitOnlyConnection(),
        },
      },
    );
    let admitOnlyStatus = 0;
    await admitOnlyHandler?.(
      {
        method: 'GET',
        url: API_ROUTES.STATUS,
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'sec-fetch-site': 'same-origin',
        },
      },
      {
        writeHead(code) {
          admitOnlyStatus = code;
        },
        end() {
          return undefined;
        },
      },
    );
    expect(admitOnlyStatus).toBe(403);

    teardownAdmitOnly();
    teardown();
  });

  it('handles already-ended streams immediately, pauses + closes connection on 413/408 without unhandled errors, and skips destroyed responses (P1-2)', async () => {
    const { preflight, tx } = createMockServices();
    let capturedHandler: DshWebServerPrefixRouteDefinition['handler'] | undefined;

    const teardown = registerHostHttpApi(
      {
        register(route) {
          capturedHandler = route.handler;
          return () => undefined;
        },
      },
      { preflight, tx, bodyReadTimeoutMs: 40 },
    );

    const makeRes = (overrides: Partial<DshNodeHttpResponseLike> = {}) => {
      let status = 0;
      const headers: Record<string, string> = {};
      let rawBody = '';
      const writeHead = vi.fn(
        (code: number, hdrs?: Readonly<Record<string, string | string[]>>) => {
          status = code;
          if (hdrs) {
            for (const [k, v] of Object.entries(hdrs)) {
              headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
            }
          }
        },
      );
      const end = vi.fn((chunk?: string | Uint8Array) => {
        rawBody = chunk ? String(chunk) : '';
      });
      const res: DshNodeHttpResponseLike = {
        writeHead,
        end,
        ...overrides,
      };
      return {
        res,
        writeHead,
        end,
        getStatus: () => status,
        getHeaders: () => headers,
        getJson: () => (rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null),
      };
    };

    // 1. Already-ended stream (`readableEnded: true`) returns immediately without timing out (408)
    const endedEmitter = new EventEmitter();
    const endedReq = Object.assign(endedEmitter, {
      method: 'POST',
      url: API_ROUTES.PREFLIGHT,
      readableEnded: true,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
    }) as unknown as DshNodeHttpRequestLike;
    const endedRes = makeRes();
    await capturedHandler?.(endedReq, endedRes.res);
    expect(endedRes.getStatus()).toBe(200);

    // 2. Complete stream (`complete: true`, no buffered bytes) returns immediately without timing out
    const completeEmitter = new EventEmitter();
    const completeReq = Object.assign(completeEmitter, {
      method: 'POST',
      url: API_ROUTES.PREFLIGHT,
      complete: true,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
    }) as unknown as DshNodeHttpRequestLike;
    const completeRes = makeRes();
    await capturedHandler?.(completeReq, completeRes.res);
    expect(completeRes.getStatus()).toBe(200);

    // 3. Oversized streaming body (413) calls req.pause(), swallows subsequent error event, and emits connection: close
    const oversizeEmitter = new EventEmitter();
    const pauseSpy = vi.fn();
    const oversizeReq = Object.assign(oversizeEmitter, {
      method: 'POST',
      url: API_ROUTES.PREFLIGHT,
      pause: pauseSpy,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
    }) as unknown as DshNodeHttpRequestLike;
    const oversizeRes = makeRes();
    const oversizePromise = capturedHandler?.(oversizeReq, oversizeRes.res);
    await Promise.resolve();
    oversizeEmitter.emit('data', Buffer.alloc(MAX_BODY_BYTES + 32, 0x61));
    await oversizePromise;
    expect(oversizeRes.getStatus()).toBe(413);
    expect(oversizeRes.getHeaders().connection).toBe('close');
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(() => oversizeEmitter.emit('error', new Error('late socket reset'))).not.toThrow();

    // 4. Slow body read timeout (408) calls req.pause(), swallows late error, and emits connection: close
    const timeoutEmitter = new EventEmitter();
    const timeoutPauseSpy = vi.fn();
    const timeoutReq = Object.assign(timeoutEmitter, {
      method: 'POST',
      url: API_ROUTES.PREFLIGHT,
      pause: timeoutPauseSpy,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
    }) as unknown as DshNodeHttpRequestLike;
    const timeoutRes = makeRes();
    await capturedHandler?.(timeoutReq, timeoutRes.res);
    expect(timeoutRes.getStatus()).toBe(408);
    expect(timeoutRes.getHeaders().connection).toBe('close');
    expect(timeoutPauseSpy).toHaveBeenCalledTimes(1);
    expect(() => timeoutEmitter.emit('error', new Error('late socket reset'))).not.toThrow();

    // 5. Destroyed response (`destroyed: true`) is a safe no-op
    const destroyedRes = makeRes({ destroyed: true });
    await capturedHandler?.(
      {
        method: 'GET',
        url: API_ROUTES.STATUS,
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'sec-fetch-site': 'same-origin',
        },
      },
      destroyedRes.res,
    );
    expect(destroyedRes.writeHead).not.toHaveBeenCalled();
    expect(destroyedRes.end).not.toHaveBeenCalled();

    teardown();
  });

  it('auto-trusts dsh-app:// and app:// origins ONLY on loopback hosts unless explicitly listed in allowedOrigins (P1-3)', async () => {
    const { preflight, tx } = createMockServices();
    const defaultRoutes = createHostHttpRoutes({ preflight, tx });

    // 1. Loopback hosts -> auto-trusted (including real Desktop Origin: dsh-app://app)
    for (const host of ['127.0.0.1:3000', 'localhost:3000', '[::1]:3000', '::1']) {
      for (const origin of ['dsh-app://desktop', 'dsh-app://app']) {
        const allowedRes = await dispatchHostHttpRequest(defaultRoutes, {
          method: 'POST',
          path: API_ROUTES.PREFLIGHT,
          headers: {
            host,
            origin,
            'sec-fetch-site': 'cross-site',
            'content-type': 'application/json',
          },
          body: {},
        });
        expect(allowedRes.status).toBe(200);
      }
    }

    // 1b. Same-origin Electron virtual host (`Origin: dsh-app://app` -> `Host: app`) -> allowed
    for (const headers of [
      {
        host: 'app',
        origin: 'dsh-app://app',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      {
        host: 'app',
        origin: 'dsh-app://app',
        'content-type': 'application/json',
      },
      {
        host: 'app',
        referer: 'dsh-app://app/settings',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
    ]) {
      const sameOriginElectronRes = await dispatchHostHttpRequest(defaultRoutes, {
        method: 'POST',
        path: API_ROUTES.PREFLIGHT,
        headers,
        body: {},
      });
      expect(sameOriginElectronRes.status).toBe(200);
    }

    // 1c. Mismatched Electron virtual host (`Origin: dsh-app://evil` -> `Host: app`) -> 403
    const mismatchedVirtualHostRes = await dispatchHostHttpRequest(defaultRoutes, {
      method: 'POST',
      path: API_ROUTES.PREFLIGHT,
      headers: {
        host: 'app',
        origin: 'dsh-app://evil',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: {},
    });
    expect(mismatchedVirtualHostRes.status).toBe(403);
    expect((mismatchedVirtualHostRes.body as { error: { code: string } }).error.code).toBe(
      'CROSS_ORIGIN_FORBIDDEN',
    );

    // 2. Non-loopback host without allowedOrigins -> 403 CROSS_ORIGIN_FORBIDDEN
    for (const headers of [
      {
        host: 'dsh.corp.example',
        origin: 'dsh-app://desktop',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      {
        host: 'dsh.corp.example',
        origin: 'dsh-app://app',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      {
        host: 'dsh.corp.example',
        origin: 'dsh-app://dsh.corp.example',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      {
        host: 'dsh.corp.example:8080',
        origin: 'app://dsh-client',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      {
        host: 'dsh.corp.example',
        referer: 'dsh-app://desktop/settings',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
    ]) {
      const rejectedRes = await dispatchHostHttpRequest(defaultRoutes, {
        method: 'POST',
        path: API_ROUTES.PREFLIGHT,
        headers,
        body: {},
      });
      expect(rejectedRes.status).toBe(403);
      expect((rejectedRes.body as { error: { code: string } }).error.code).toBe(
        'CROSS_ORIGIN_FORBIDDEN',
      );
    }

    // 3. Non-loopback host WITH explicit allowedOrigins: ['dsh-app://desktop'] -> allowed
    const explicitRoutes = createHostHttpRoutes({
      preflight,
      tx,
      allowedOrigins: ['dsh-app://desktop'],
    });
    const explicitAllowedRes = await dispatchHostHttpRequest(explicitRoutes, {
      method: 'POST',
      path: API_ROUTES.PREFLIGHT,
      headers: {
        host: 'dsh.corp.example',
        origin: 'dsh-app://desktop',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      body: {},
    });
    expect(explicitAllowedRes.status).toBe(200);
  });

  it('uses null-prototype query records, filters prototype pollution keys, and rejects api-evil, traversal, and HEAD/OPTIONS cleanly (P1-4, P2-1)', async () => {
    // P1-4: Direct parseQueryRecord assertions
    const parsed = parseQueryRecord(
      '__proto__=polluted&constructor=evil&prototype=bad&toString=override&profile=web',
    );
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect('__proto__' in parsed).toBe(false);
    expect('constructor' in parsed).toBe(false);
    expect('prototype' in parsed).toBe(false);
    expect(parsed.toString).toBe('override');
    expect(parsed.profile).toBe('web');
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

    // End-to-end prefix handler checks for P1-4 & P2-1
    const { preflight, tx } = createMockServices();
    let capturedHandler: DshWebServerPrefixRouteDefinition['handler'] | undefined;
    const teardown = registerHostHttpApi(
      {
        register(route) {
          capturedHandler = route.handler;
          return () => undefined;
        },
      },
      { preflight, tx },
    );

    const callPrefix = async (
      method: string,
      url: string,
      extraHeaders: Record<string, string> = {},
    ) => {
      let status = 0;
      let rawBody = '';
      await capturedHandler?.(
        {
          method,
          url,
          readableEnded: true,
          headers: {
            host: '127.0.0.1:3000',
            origin: 'http://127.0.0.1:3000',
            'sec-fetch-site': 'same-origin',
            ...extraHeaders,
          },
        },
        {
          writeHead(code) {
            status = code;
          },
          end(chunk) {
            rawBody = chunk ? String(chunk) : '';
          },
        },
      );
      return { status, body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null };
    };

    // P1-4: Poisoned query params do not pollute or fail valid profile=web status request
    const poisonedStatus = await callPrefix(
      'GET',
      `${API_ROUTES.STATUS}?__proto__=polluted&constructor=evil&toString=override&profile=web`,
    );
    expect(poisonedStatus.status).toBe(200);
    expect((poisonedStatus.body?.env as { activeProfile: string }).activeProfile).toBe('web');

    // P2-1: /dsh-update-helper/api-evil returns 404 WITHOUT double-prefixing API_BASE_PATH
    const apiEvil = await callPrefix('GET', `${API_BASE_PATH}-evil`);
    expect(apiEvil.status).toBe(404);
    expect((apiEvil.body?.error as { code: string; message: string }).code).toBe('ROUTE_NOT_FOUND');
    expect((apiEvil.body?.error as { message: string }).message).toBe(
      `Unknown endpoint: GET ${API_BASE_PATH}-evil`,
    );

    // P2-1: /dsh-update-helper/api/../etc/passwd returns 404 ROUTE_NOT_FOUND
    const traversal = await callPrefix('GET', `${API_BASE_PATH}/../etc/passwd`);
    expect(traversal.status).toBe(404);
    expect((traversal.body?.error as { code: string }).code).toBe('ROUTE_NOT_FOUND');

    // P2-1: HEAD and same-origin OPTIONS return 404 cleanly without hanging; cross-origin OPTIONS returns 403
    const headRes = await callPrefix('HEAD', API_ROUTES.STATUS);
    expect(headRes.status).toBe(404);
    expect((headRes.body?.error as { code: string }).code).toBe('ROUTE_NOT_FOUND');

    const sameOriginOptions = await callPrefix('OPTIONS', API_ROUTES.STATUS);
    expect(sameOriginOptions.status).toBe(404);
    expect((sameOriginOptions.body?.error as { code: string }).code).toBe('ROUTE_NOT_FOUND');

    const crossOriginOptions = await callPrefix('OPTIONS', API_ROUTES.STATUS, {
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    });
    expect(crossOriginOptions.status).toBe(403);
    expect((crossOriginOptions.body?.error as { code: string }).code).toBe(
      'CROSS_ORIGIN_FORBIDDEN',
    );

    teardown();
  });

  it('skips connection.admit when peer is supplied and safely catches Cordis v4 missing-inject errors without HTTP 500', async () => {
    const { preflight, tx } = createMockServices();
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    const admitSpy = vi.fn(() => {
      throw new Error('cannot get property "connection.authentication" without inject');
    });
    const requestRejectionSpy = vi.fn(() => {
      throw new Error('cannot get property "connection.authentication" without inject');
    });

    const crashingConnection: DshConnectionLike = {
      admit: admitSpy,
    };

    let capturedHandler: DshWebServerPrefixRouteDefinition['handler'] | undefined;
    const teardown = registerHostHttpApi(
      {
        register(route) {
          capturedHandler = route.handler;
          return () => undefined;
        },
      },
      {
        preflight,
        tx,
        logger,
        hostContext: {
          inject: vi.fn(),
          get: (key: string) => (key === 'connection' ? crashingConnection : undefined),
        },
      },
    );

    const callEndpoint = async (
      method: 'GET' | 'POST',
      url: string,
      peer?: unknown,
      body?: string,
    ) => {
      let status = 0;
      let rawBody = '';
      const emitter = new EventEmitter();
      const req = Object.assign(emitter, {
        method,
        url,
        readableEnded: body === undefined,
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
      }) as unknown as DshNodeHttpRequestLike;

      const promise = capturedHandler?.(
        req,
        {
          writeHead(code) {
            status = code;
          },
          end(chunk) {
            rawBody = chunk ? String(chunk) : '';
          },
        },
        peer,
      );

      if (body !== undefined) {
        await Promise.resolve();
        emitter.emit('data', Buffer.from(body, 'utf8'));
        emitter.emit('end');
      }
      await promise;
      return { status, body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null };
    };

    // 1. With peer provided (real DSH `auth: 'required'` webServer callback): admit() is NOT called
    const getWithPeer = await callEndpoint('GET', `${API_ROUTES.STATUS}?profile=web`, {
      remoteAddress: '127.0.0.1',
    });
    expect(getWithPeer.status).toBe(200);
    expect(admitSpy).not.toHaveBeenCalled();

    const postWithPeer = await callEndpoint(
      'POST',
      API_ROUTES.PREFLIGHT,
      { remoteAddress: '127.0.0.1' },
      JSON.stringify({ targetDshVersion: '0.4.0-alpha.1', profile: 'web' }),
    );
    expect(postWithPeer.status).toBe(200);
    expect(admitSpy).not.toHaveBeenCalled();

    // 2. Without peer provided: Cordis missing-inject error is safely caught/warned (never 500)
    const getWithoutPeer = await callEndpoint('GET', `${API_ROUTES.STATUS}?profile=web`, undefined);
    expect(getWithoutPeer.status).toBe(200);
    expect(admitSpy).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('missing Cordis inject'),
      expect.stringContaining('connection.authentication'),
    );

    // 3. Cordis missing-inject error inside requestRejection is also safely caught/warned
    let rejectionHandler: DshWebServerPrefixRouteDefinition['handler'] | undefined;
    const teardownRej = registerHostHttpApi(
      {
        register(route) {
          rejectionHandler = route.handler;
          return () => undefined;
        },
      },
      {
        preflight,
        tx,
        logger,
        hostContext: {
          inject: vi.fn(),
          get: (key: string) =>
            key === 'connection' ? { requestRejection: requestRejectionSpy } : undefined,
        },
      },
    );
    let rejStatus = 0;
    await rejectionHandler?.(
      {
        method: 'GET',
        url: API_ROUTES.STATUS,
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'sec-fetch-site': 'same-origin',
        },
      },
      {
        writeHead(code) {
          rejStatus = code;
        },
        end() {
          return undefined;
        },
      },
      { remoteAddress: '127.0.0.1' },
    );
    expect(rejStatus).toBe(200);
    expect(requestRejectionSpy).toHaveBeenCalledTimes(1);

    // 4. With peer === undefined and admit() returning false or { admitted: false }: still strictly 403
    for (const rejectValue of [false, { admitted: false, reason: 'Unauthenticated peer' }]) {
      let strictHandler: DshWebServerPrefixRouteDefinition['handler'] | undefined;
      const teardownStrict = registerHostHttpApi(
        {
          register(route) {
            strictHandler = route.handler;
            return () => undefined;
          },
        },
        {
          preflight,
          tx,
          hostContext: {
            inject: vi.fn(),
            get: (key: string) => (key === 'connection' ? { admit: () => rejectValue } : undefined),
          },
        },
      );
      let strictStatus = 0;
      await strictHandler?.(
        {
          method: 'GET',
          url: API_ROUTES.STATUS,
          headers: {
            host: '127.0.0.1:3000',
            origin: 'http://127.0.0.1:3000',
            'sec-fetch-site': 'same-origin',
          },
        },
        {
          writeHead(code) {
            strictStatus = code;
          },
          end() {
            return undefined;
          },
        },
        undefined,
      );
      expect(strictStatus).toBe(403);
      teardownStrict();
    }

    teardownRej();
    teardown();
  });

  it('allows Electron forwardWebRequest loopback mutations ONLY when admittedPeer is true and all anti-CSRF gates pass', async () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    // 1. Positive unit checks for POST / PUT / PATCH / DELETE across loopback hosts and valid content-types
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const host of ['127.0.0.1:41234', 'localhost:41234', '[::1]:41234', '::1']) {
        for (const extraHeaders of [
          { 'content-type': 'application/json' },
          { 'content-type': 'application/json; charset=utf-8' },
          {},
          { 'sec-fetch-site': 'none', 'content-type': 'application/json' },
          { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
        ]) {
          expect(() =>
            assertSameOriginRequest(
              {
                method,
                path: API_ROUTES.PREFLIGHT,
                headers: { host, ...extraHeaders },
              },
              undefined,
              { admittedPeer: true },
            ),
          ).not.toThrow();
        }
      }
    }

    // 2. End-to-end prefix webServer.register handler: stripped Origin/Referer/Sec-Fetch-Site POST with peer -> 200
    let capturedHandler: DshWebServerPrefixRouteDefinition['handler'] | undefined;
    const teardown = registerHostHttpApi(
      {
        register(route) {
          capturedHandler = route.handler;
          return () => undefined;
        },
      },
      { preflight, tx },
    );

    const invokePost = async (
      headers: Record<string, string>,
      peer?: unknown,
      body = JSON.stringify({ targetDshVersion: '0.4.0-alpha.1', profile: 'web' }),
    ) => {
      let status = 0;
      let rawBody = '';
      const emitter = new EventEmitter();
      const req = Object.assign(emitter, {
        method: 'POST',
        url: API_ROUTES.PREFLIGHT,
        headers,
      }) as unknown as DshNodeHttpRequestLike;

      const p = capturedHandler?.(
        req,
        {
          writeHead(code) {
            status = code;
          },
          end(chunk) {
            rawBody = chunk ? String(chunk) : '';
          },
        },
        peer,
      );
      await Promise.resolve();
      emitter.emit('data', Buffer.from(body, 'utf8'));
      emitter.emit('end');
      await p;
      return { status, body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null };
    };

    const allowedElectronProxy = await invokePost(
      { host: '127.0.0.1:41234', 'content-type': 'application/json' },
      { remoteAddress: '127.0.0.1' },
    );
    expect(allowedElectronProxy.status).toBe(200);

    // 3. Negative checks: ALL MUST return 403 CROSS_ORIGIN_FORBIDDEN
    const rejectedWithoutPeer = await invokePost(
      { host: '127.0.0.1:41234', 'content-type': 'application/json' },
      undefined,
    );
    expect(rejectedWithoutPeer.status).toBe(403);
    expect((rejectedWithoutPeer.body?.error as { code: string }).code).toBe(
      'CROSS_ORIGIN_FORBIDDEN',
    );

    const rejectedNullPeer = await invokePost(
      { host: '127.0.0.1:41234', 'content-type': 'application/json' },
      null,
    );
    expect(rejectedNullPeer.status).toBe(403);

    const negativeCases: Array<{
      readonly name: string;
      readonly headers: Record<string, string>;
      readonly admittedPeer?: boolean;
    }> = [
      {
        name: 'admittedPeer false',
        headers: { host: '127.0.0.1:41234', 'content-type': 'application/json' },
        admittedPeer: false,
      },
      {
        name: 'admittedPeer undefined',
        headers: { host: '127.0.0.1:41234', 'content-type': 'application/json' },
        admittedPeer: undefined,
      },
      {
        name: 'non-loopback Host',
        headers: { host: 'dsh.corp.example', 'content-type': 'application/json' },
        admittedPeer: true,
      },
      {
        name: 'missing Host header',
        headers: { 'content-type': 'application/json' },
        admittedPeer: true,
      },
      {
        name: 'cross-site Origin',
        headers: {
          host: '127.0.0.1:41234',
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        admittedPeer: true,
      },
      {
        name: 'null Origin',
        headers: {
          host: '127.0.0.1:41234',
          origin: 'null',
          'content-type': 'application/json',
        },
        admittedPeer: true,
      },
      {
        name: 'cross-site Referer',
        headers: {
          host: '127.0.0.1:41234',
          referer: 'https://evil.example/form.html',
          'content-type': 'application/json',
        },
        admittedPeer: true,
      },
      {
        name: 'Sec-Fetch-Site cross-site',
        headers: {
          host: '127.0.0.1:41234',
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/json',
        },
        admittedPeer: true,
      },
      {
        name: 'Sec-Fetch-Site same-site',
        headers: {
          host: '127.0.0.1:41234',
          'sec-fetch-site': 'same-site',
          'content-type': 'application/json',
        },
        admittedPeer: true,
      },
      {
        name: 'Sec-Fetch-Mode no-cors',
        headers: {
          host: '127.0.0.1:41234',
          'sec-fetch-mode': 'no-cors',
          'content-type': 'application/json',
        },
        admittedPeer: true,
      },
      {
        name: 'simple CSRF form application/x-www-form-urlencoded',
        headers: {
          host: '127.0.0.1:41234',
          'content-type': 'application/x-www-form-urlencoded',
        },
        admittedPeer: true,
      },
      {
        name: 'simple CSRF multipart/form-data',
        headers: {
          host: '127.0.0.1:41234',
          'content-type': 'multipart/form-data; boundary=----abc',
        },
        admittedPeer: true,
      },
      {
        name: 'simple CSRF text/plain',
        headers: {
          host: '127.0.0.1:41234',
          'content-type': 'text/plain; charset=utf-8',
        },
        admittedPeer: true,
      },
    ];

    for (const testCase of negativeCases) {
      const res = await dispatchHostHttpRequest(
        routes,
        {
          method: 'POST',
          path: API_ROUTES.PREFLIGHT,
          headers: testCase.headers,
          body: {},
        },
        { admittedPeer: testCase.admittedPeer },
      );
      expect(res.status, `Expected 403 for ${testCase.name}`).toBe(403);
      expect((res.body as { error: { code: string } }).error.code, testCase.name).toBe(
        'CROSS_ORIGIN_FORBIDDEN',
      );
    }

    teardown();
  });

  it('POST /dsh-update-helper/api/plugins/update enforces auth/validation, 409 INCOMPATIBLE_PLUGIN_UPDATE, auto-fills targetVersion, and invalidates cached reports', async () => {
    const { preflight, tx } = createMockServices();
    const updatePluginsSpy = vi.fn(async (input) => ({
      success: true,
      profile: input.profile ?? 'web',
      snapshotId: 'snap-plugin-upd-1',
      updated: input.plugins.map((p: { packageName: string; targetVersion?: string }) => ({
        packageName: p.packageName,
        fromVersion: '1.0.0',
        toVersion: p.targetVersion ?? '1.2.0',
        source: 'npm' as const,
      })),
      skipped: [],
      failed: [],
      rolledBack: false,
      restartRecommended: true,
    }));
    tx.updatePlugins = updatePluginsSpy;

    const state = createHostRuntimeState();
    const baseReport = createMockReport('web');
    const reportWithDailyUpdates: PreflightReport = {
      ...baseReport,
      targetDshVersion: '0.3.2',
      plugins: [
        {
          id: 'pkg-compat',
          packageName: 'pkg-compat',
          displayName: 'Compat Plugin',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '1.2.0',
            latestVersion: '2.0.0',
            source: 'npm',
            compatibleWithCurrentDsh: true,
            incompatibilityReason: 'v2.0.0 requires DSH >=0.5.0 (current DSH: 0.3.2).',
          },
          staticHits: [],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'keep',
        },
        {
          id: 'pkg-future',
          packageName: 'pkg-future',
          displayName: 'Future Plugin',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0 <0.4.0',
          availableUpdate: {
            latestVersion: '3.0.0',
            source: 'npm',
            compatibleWithCurrentDsh: false,
            incompatibilityReason: 'v3.0.0 requires DSH >=0.5.0 (current DSH: 0.3.2).',
          },
          staticHits: [],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'keep',
        },
      ],
    };
    state.recordReport(reportWithDailyUpdates);

    const routes = createHostHttpRoutes({ preflight, tx, state });

    // 1. Cross-origin rejected with 403
    const crossOrigin = await dispatchHostHttpRequest(routes, {
      method: 'POST',
      path: API_ROUTES.PLUGIN_UPDATE,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: { plugins: [{ packageName: 'pkg-compat' }] },
    });
    expect(crossOrigin.status).toBe(403);

    // 2. Empty plugins / invalid semver rejected with 400
    const emptyRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, { plugins: [] }),
    );
    expect(emptyRes.status).toBe(400);

    const badVerRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        plugins: [{ packageName: 'pkg-compat', targetVersion: 'not-semver' }],
      }),
    );
    expect(badVerRes.status).toBe(400);

    // 3. Incompatible-only plugin -> 409 INCOMPATIBLE_PLUGIN_UPDATE
    const incompatOnlyRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'web',
        plugins: [{ packageName: 'pkg-future' }],
      }),
    );
    expect(incompatOnlyRes.status).toBe(409);
    expect((incompatOnlyRes.body as { error: { code: string } }).error.code).toBe(
      'INCOMPATIBLE_PLUGIN_UPDATE',
    );

    // 4. Explicitly requesting incompatible latestVersion (2.0.0 != latestCompatibleVersion 1.2.0) -> 409
    const incompatExplicitRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'web',
        plugins: [{ packageName: 'pkg-compat', targetVersion: '2.0.0' }],
      }),
    );
    expect(incompatExplicitRes.status).toBe(409);
    expect((incompatExplicitRes.body as { error: { code: string } }).error.code).toBe(
      'INCOMPATIBLE_PLUGIN_UPDATE',
    );
    expect(updatePluginsSpy).not.toHaveBeenCalled();

    // 5. Omitting targetVersion auto-fills from availableUpdate.latestCompatibleVersion (1.2.0) & invalidates cache
    const okRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'web',
        plugins: [{ packageName: 'pkg-compat' }],
        createSnapshot: true,
        autoRollback: true,
        respectPinned: true,
      }),
    );
    expect(okRes.status).toBe(200);
    expect(updatePluginsSpy).toHaveBeenCalledWith({
      profile: 'web',
      plugins: [{ packageName: 'pkg-compat', targetVersion: '1.2.0', source: 'npm' }],
      createSnapshot: true,
      autoRollback: true,
      respectPinned: true,
      approvedByUser: true,
    });
    expect(state.getLatestReport('web')).toBeNull();
  });

  it('[P0-2] POST /dsh-update-helper/api/plugins/update enforces strict allowlist, rejects intermediate incompatible versions, fails closed on offline/failed preflight, isolates profiles, and backfills currentVersion when no update exists', async () => {
    const { preflight, tx } = createMockServices();
    const updatePluginsSpy = vi.fn(async (input) => ({
      success: true,
      profile: input.profile ?? 'web',
      snapshotId: 'snap-strict-1',
      updated: [],
      skipped: input.plugins.map((p: { packageName: string }) => ({
        packageName: p.packageName,
        reason: 'already up-to-date',
      })),
      failed: [],
      rolledBack: false,
      restartRecommended: false,
    }));
    tx.updatePlugins = updatePluginsSpy;

    const baseReport = createMockReport('web');
    const strictReport: PreflightReport = {
      ...baseReport,
      targetDshVersion: '0.3.2',
      offlineDegraded: false,
      plugins: [
        {
          id: 'pkg-compat',
          packageName: 'pkg-compat',
          displayName: 'Compat Plugin',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0 <0.4.0',
          availableUpdate: {
            latestCompatibleVersion: '1.2.0',
            latestVersion: '2.0.0',
            source: 'npm',
            compatibleWithCurrentDsh: true,
            incompatibilityReason: 'v2.0.0 requires DSH >=0.5.0 (current DSH: 0.3.2).',
          },
          staticHits: [],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'keep',
        },
        {
          id: 'pkg-uptodate',
          packageName: 'pkg-uptodate',
          displayName: 'Up-To-Date Plugin',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0 <0.5.0',
          staticHits: [],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'keep',
        },
      ],
    };

    const state = createHostRuntimeState();
    state.recordReport(strictReport);
    const routes = createHostHttpRoutes({ preflight, tx, state });

    // Bypass test 1: Intermediate incompatible targetVersion (1.5.0 when current=1.0.0, latestCompatible=1.2.0, latest=2.0.0) -> 409
    const intermediateRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'web',
        plugins: [{ packageName: 'pkg-compat', targetVersion: '1.5.0' }],
      }),
    );
    expect(intermediateRes.status).toBe(409);
    expect((intermediateRes.body as { error: { code: string } }).error.code).toBe(
      'INCOMPATIBLE_PLUGIN_UPDATE',
    );

    // Also reject unapproved arbitrary targetVersion when no availableUpdate exists
    const arbitraryNoUpdateRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'web',
        plugins: [{ packageName: 'pkg-uptodate', targetVersion: '1.9.0' }],
      }),
    );
    expect(arbitraryNoUpdateRes.status).toBe(409);
    expect((arbitraryNoUpdateRes.body as { error: { code: string } }).error.code).toBe(
      'INCOMPATIBLE_PLUGIN_UPDATE',
    );
    expect(updatePluginsSpy).not.toHaveBeenCalled();

    // Bypass test 2a: Offline-degraded cached report triggers online preflight; if online preflight throws -> fail closed (503)
    const offlineState = createHostRuntimeState();
    offlineState.recordReport({ ...strictReport, offlineDegraded: true });
    vi.mocked(preflight.runPreflight).mockRejectedValueOnce(new Error('registry unreachable'));
    const offlineRoutes = createHostHttpRoutes({ preflight, tx, state: offlineState });

    const throwPreflightRes = await dispatchHostHttpRequest(
      offlineRoutes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'web',
        plugins: [{ packageName: 'pkg-compat', targetVersion: '1.2.0' }],
      }),
    );
    expect(throwPreflightRes.status).toBe(503);
    expect((throwPreflightRes.body as { error: { code: string } }).error.code).toBe(
      'COMPATIBILITY_CHECK_UNAVAILABLE',
    );
    expect(preflight.runPreflight).toHaveBeenCalledWith({ profile: 'web', offline: false });
    expect(updatePluginsSpy).not.toHaveBeenCalled();

    // Bypass test 2b: If forced online preflight still returns offlineDegraded: true -> fail closed (503)
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce({
      ...strictReport,
      offlineDegraded: true,
    });
    const stillOfflineRes = await dispatchHostHttpRequest(
      offlineRoutes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'web',
        plugins: [{ packageName: 'pkg-compat', targetVersion: '1.2.0' }],
      }),
    );
    expect(stillOfflineRes.status).toBe(503);
    expect((stillOfflineRes.body as { error: { code: string } }).error.code).toBe(
      'COMPATIBILITY_CHECK_UNAVAILABLE',
    );
    expect(updatePluginsSpy).not.toHaveBeenCalled();

    // Cross-profile isolation: cached 'desktop' report MUST NOT be reused when profile is omitted & activeProfile is 'web'
    const crossProfileState = createHostRuntimeState();
    crossProfileState.recordReport(createMockReport('desktop'));
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce(strictReport);
    const crossProfileRoutes = createHostHttpRoutes({ preflight, tx, state: crossProfileState });

    // Bypass test 3: Omitting targetVersion on plugin with NO availableUpdate explicitly backfills currentVersion (NEVER undefined!)
    const backfillRes = await dispatchHostHttpRequest(
      crossProfileRoutes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        plugins: [{ packageName: 'pkg-uptodate' }],
      }),
    );
    expect(backfillRes.status).toBe(200);
    expect(preflight.runPreflight).toHaveBeenLastCalledWith({ profile: 'web', offline: false });
    expect(updatePluginsSpy).toHaveBeenCalledTimes(1);
    expect(updatePluginsSpy).toHaveBeenCalledWith({
      profile: 'web',
      plugins: [{ packageName: 'pkg-uptodate', targetVersion: '1.0.0' }],
      approvedByUser: true,
    });
  });

  it('maps domain and filesystem errors cleanly without falling back to HTTP 500 and logs stacks via console.error when logger is absent', async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly error: unknown;
      readonly expectedStatus: number;
      readonly expectedCode: string;
    }> = [
      {
        label: 'INVALID_PLAN_ACTION',
        error: Object.assign(new Error('GitHub co-upgrade invalid for /Users/secret/pkg'), {
          code: 'INVALID_PLAN_ACTION',
        }),
        expectedStatus: 400,
        expectedCode: 'INVALID_PLAN_ACTION',
      },
      {
        label: 'NON_SELF_UPGRADABLE_HOST',
        error: Object.assign(new Error('git-source cannot self-upgrade'), {
          code: 'NON_SELF_UPGRADABLE_HOST',
        }),
        expectedStatus: 409,
        expectedCode: 'NON_SELF_UPGRADABLE_HOST',
      },
      {
        label: 'PLUGIN_QUARANTINED',
        error: Object.assign(new Error('plugin is quarantined'), { code: 'PLUGIN_QUARANTINED' }),
        expectedStatus: 409,
        expectedCode: 'PLUGIN_QUARANTINED',
      },
      {
        label: 'PREFERENCES_CORRUPT',
        error: Object.assign(new Error('bad json /Users/alice/.dsh/prefs'), {
          code: 'PREFERENCES_CORRUPT',
        }),
        expectedStatus: 422,
        expectedCode: 'PREFERENCES_CORRUPT',
      },
      {
        label: 'QUARANTINE_STORE_CORRUPT',
        error: Object.assign(new Error('bad quarantine json'), {
          code: 'QUARANTINE_STORE_CORRUPT',
        }),
        expectedStatus: 422,
        expectedCode: 'QUARANTINE_STORE_CORRUPT',
      },
      {
        label: 'SNAPSHOT_FILE_TOO_LARGE',
        error: Object.assign(new Error('file too large'), { code: 'SNAPSHOT_FILE_TOO_LARGE' }),
        expectedStatus: 422,
        expectedCode: 'SNAPSHOT_FILE_TOO_LARGE',
      },
      {
        label: 'SNAPSHOT_TOTAL_TOO_LARGE',
        error: Object.assign(new Error('total too large'), { code: 'SNAPSHOT_TOTAL_TOO_LARGE' }),
        expectedStatus: 422,
        expectedCode: 'SNAPSHOT_TOTAL_TOO_LARGE',
      },
      {
        label: 'SNAPSHOT_UNSAFE_SOURCE',
        error: Object.assign(new Error('symlink'), { code: 'SNAPSHOT_UNSAFE_SOURCE' }),
        expectedStatus: 400,
        expectedCode: 'SNAPSHOT_UNSAFE_SOURCE',
      },
      {
        label: 'SNAPSHOT_INTEGRITY_FAILED',
        error: Object.assign(new Error('sha mismatch'), { code: 'SNAPSHOT_INTEGRITY_FAILED' }),
        expectedStatus: 422,
        expectedCode: 'SNAPSHOT_INTEGRITY_FAILED',
      },
      {
        label: 'INVALID_YAML_SYNTAX',
        error: Object.assign(new Error('bad yaml'), { code: 'INVALID_YAML_SYNTAX' }),
        expectedStatus: 422,
        expectedCode: 'INVALID_YAML_SYNTAX',
      },
      {
        label: 'UNSUPPORTED_YAML_ROOT',
        error: Object.assign(new Error('bad root'), { code: 'UNSUPPORTED_YAML_ROOT' }),
        expectedStatus: 422,
        expectedCode: 'UNSUPPORTED_YAML_ROOT',
      },
      {
        label: 'SYMLINK_REJECTED',
        error: Object.assign(new Error('symlink rejected'), { code: 'SYMLINK_REJECTED' }),
        expectedStatus: 400,
        expectedCode: 'SYMLINK_REJECTED',
      },
      {
        label: 'NOT_REGULAR_FILE',
        error: Object.assign(new Error('dir not file'), { code: 'NOT_REGULAR_FILE' }),
        expectedStatus: 400,
        expectedCode: 'NOT_REGULAR_FILE',
      },
      {
        label: 'FILE_TOO_LARGE',
        error: Object.assign(new Error('control file huge'), { code: 'FILE_TOO_LARGE' }),
        expectedStatus: 422,
        expectedCode: 'FILE_TOO_LARGE',
      },
      {
        label: 'WAIT_PID_TIMEOUT',
        error: Object.assign(new Error('pid timeout'), { code: 'WAIT_PID_TIMEOUT' }),
        expectedStatus: 503,
        expectedCode: 'WAIT_PID_TIMEOUT',
      },
      {
        label: 'EACCES',
        error: Object.assign(new Error('EACCES /Users/alice/.dsh'), { code: 'EACCES' }),
        expectedStatus: 403,
        expectedCode: 'FS_PERMISSION_DENIED',
      },
      {
        label: 'EROFS',
        error: Object.assign(new Error('EROFS /Volumes/ro'), { code: 'EROFS' }),
        expectedStatus: 403,
        expectedCode: 'FS_READ_ONLY',
      },
      {
        label: 'ENOSPC',
        error: Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }),
        expectedStatus: 507,
        expectedCode: 'FS_NO_SPACE',
      },
      {
        label: 'ELOOP',
        error: Object.assign(new Error('ELOOP'), { code: 'ELOOP' }),
        expectedStatus: 400,
        expectedCode: 'SYMLINK_REJECTED',
      },
    ];

    for (const testCase of cases) {
      const { preflight, tx } = createMockServices();
      vi.mocked(tx.createSnapshot).mockRejectedValueOnce(testCase.error);
      const routes = createHostHttpRoutes({ preflight, tx });
      const res = await dispatchHostHttpRequest(
        routes,
        sameOriginReq('POST', API_ROUTES.SNAPSHOTS, { profile: 'web' }),
      );
      expect(res.status, testCase.label).toBe(testCase.expectedStatus);
      const body = res.body as { ok: boolean; error: { code: string; message: string } };
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe(testCase.expectedCode);
      expect(body.error.message).not.toContain('/Users/');
      expect(body.error.message).not.toContain('/Volumes/');
    }

    // Verify unrecognized 500 error falls back to console.error with route + stack when logger is absent
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { preflight, tx } = createMockServices();
      vi.mocked(tx.createSnapshot).mockRejectedValueOnce(new TypeError('Unexpected null deref'));
      const routesNoLogger = createHostHttpRoutes({ preflight, tx });
      const res500 = await dispatchHostHttpRequest(
        routesNoLogger,
        sameOriginReq('POST', API_ROUTES.SNAPSHOTS, { profile: 'web' }),
      );
      expect(res500.status).toBe(500);
      expect(consoleSpy).toHaveBeenCalledTimes(1);
      const logged = consoleSpy.mock.calls[0]?.map(String).join(' ') ?? '';
      expect(logged).toContain('POST /dsh-update-helper/api/snapshots');
      expect(logged).toContain('TypeError');
      expect(logged).toContain('Unexpected null deref');
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('POST /api/plan accepts both SemVer and github:owner/repo#ref for source: github and rejects github: spec for source: npm', async () => {
    const { preflight, tx } = createMockServices();
    const state = createHostRuntimeState();
    const cached = createMockReport('desktop');
    const basePlugin = cached.plugins[0];
    if (!basePlugin) {
      throw new Error('Expected mock plugin in report');
    }
    state.recordReport({
      ...cached,
      reportId: 'rep-gh-plan',
      plugins: [
        {
          ...basePlugin,
          packageName: '@anionex/dsh-vision-toolkit',
          source: 'github',
          coUpgradeCandidate: {
            version: '0.1.56',
            source: 'github',
            githubRef: 'v0.1.56',
            githubSpec: 'github:Anionex/dsh-vision-toolkit#v0.1.56',
          },
        },
      ],
    });
    const routes = createHostHttpRoutes({ preflight, tx, state });

    // 1. Explicit github:owner/repo#ref accepted for source: 'github'
    const explicitRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLAN, {
        reportId: 'rep-gh-plan',
        profile: 'desktop',
        targetDshVersion: '0.4.0-rc.2',
        actions: [
          {
            id: '@anionex/dsh-vision-toolkit',
            packageName: '@anionex/dsh-vision-toolkit',
            action: 'co-upgrade',
            currentVersion: '0.1.50',
            targetVersion: 'github:Anionex/dsh-vision-toolkit#v0.1.56',
            source: 'github',
          },
        ],
      }),
    );
    expect(explicitRes.status).toBe(201);
    expect(vi.mocked(tx.createPlan).mock.calls[0]?.[0]?.actions[0]?.targetVersion).toBe(
      'github:Anionex/dsh-vision-toolkit#v0.1.56',
    );

    // 2. Pure SemVer accepted for source: 'github' and enriched from cachedReport's exact githubSpec
    const semverRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLAN, {
        reportId: 'rep-gh-plan',
        profile: 'desktop',
        targetDshVersion: '0.4.0-rc.2',
        actions: [
          {
            id: '@anionex/dsh-vision-toolkit',
            packageName: '@anionex/dsh-vision-toolkit',
            action: 'co-upgrade',
            currentVersion: '0.1.50',
            targetVersion: '0.1.56',
            source: 'github',
          },
        ],
      }),
    );
    expect(semverRes.status).toBe(201);
    expect(vi.mocked(tx.createPlan).mock.calls[1]?.[0]?.actions[0]?.targetVersion).toBe(
      'github:Anionex/dsh-vision-toolkit#v0.1.56',
    );

    // 3. github: spec rejected with 400 when source is 'npm'
    const badNpmRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLAN, {
        reportId: 'rep-gh-plan',
        profile: 'desktop',
        targetDshVersion: '0.4.0-rc.2',
        actions: [
          {
            id: 'npm-pkg',
            packageName: 'npm-pkg',
            action: 'co-upgrade',
            currentVersion: '1.0.0',
            targetVersion: 'github:owner/repo#v2.0.0',
            source: 'npm',
          },
        ],
      }),
    );
    expect(badNpmRes.status).toBe(400);
  });

  it('[v0.2.2] promotes stale UI targetVersion (1.89.2 -> 1.89.3), preserves P0-2 ceiling/incompatibility rejection, and isolates per-plugin validation failures in batch updates', async () => {
    const { preflight, tx } = createMockServices();
    const updatePluginsSpy = vi.fn(async (input) => ({
      success: true,
      profile: input.profile ?? 'desktop',
      snapshotId: 'snap-v022-1',
      updated: input.plugins.map(
        (p: { packageName: string; targetVersion?: string; source?: 'npm' | 'github' }) => ({
          packageName: p.packageName,
          fromVersion: p.packageName === 'dshmarket' ? '1.89.1' : '1.0.0',
          toVersion: p.targetVersion ?? '1.0.0',
          source: p.source ?? ('npm' as const),
        }),
      ),
      skipped: [],
      failed: [],
      rolledBack: false,
      restartRecommended: input.plugins.length > 0,
    }));
    tx.updatePlugins = updatePluginsSpy;

    const baseReport = createMockReport('desktop');
    const report: PreflightReport = {
      ...baseReport,
      targetDshVersion: '0.3.0-rc.5',
      offlineDegraded: false,
      plugins: [
        {
          id: 'dshmarket',
          packageName: 'dshmarket',
          displayName: 'DSH Market',
          source: 'npm',
          currentVersion: '1.89.1',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0-rc.1 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '1.89.3',
            latestVersion: '1.89.3',
            source: 'npm',
            compatibleWithCurrentDsh: true,
          },
          staticHits: [],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'keep',
        },
        {
          id: 'pkg-ok',
          packageName: 'pkg-ok',
          displayName: 'OK Plugin',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0-rc.1 <0.5.0',
          availableUpdate: {
            latestCompatibleVersion: '1.2.0',
            latestVersion: '1.2.0',
            source: 'npm',
            compatibleWithCurrentDsh: true,
          },
          staticHits: [],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'keep',
        },
        {
          id: 'pkg-future',
          packageName: 'pkg-future',
          displayName: 'Future Plugin',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          risk: 'compatible',
          reasons: ['compatible'],
          evidenceBadges: [],
          declaredDshRange: '>=0.3.0-rc.1 <0.4.0',
          availableUpdate: {
            latestVersion: '3.0.0',
            source: 'npm',
            compatibleWithCurrentDsh: false,
            incompatibilityReason: 'v3.0.0 requires DSH >=0.5.0.',
          },
          staticHits: [],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'keep',
        },
      ],
    };

    const state = createHostRuntimeState();
    state.recordReport(report);
    const routes = createHostHttpRoutes({ preflight, tx, state });

    // 1. Exact reproduction: stale UI sends dshmarket@1.89.2 when live latestCompatibleVersion is 1.89.3 -> promoted smoothly!
    const promotedRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'desktop',
        plugins: [{ packageName: 'dshmarket', targetVersion: '1.89.2', source: 'npm' }],
      }),
    );
    expect(promotedRes.status).toBe(200);
    expect(updatePluginsSpy).toHaveBeenLastCalledWith({
      profile: 'desktop',
      plugins: [{ packageName: 'dshmarket', targetVersion: '1.89.3', source: 'npm' }],
      approvedByUser: true,
    });

    // Re-seed cached report for subsequent checks
    state.recordReport(report);

    // 2. P0-2 red-lines: higher-than-compatible (2.0.0), downgrade (1.89.0), or incompatible plugin STILL return 409!
    const tooHighRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'desktop',
        plugins: [{ packageName: 'dshmarket', targetVersion: '2.0.0', source: 'npm' }],
      }),
    );
    expect(tooHighRes.status).toBe(409);
    expect((tooHighRes.body as { error: { code: string } }).error.code).toBe(
      'INCOMPATIBLE_PLUGIN_UPDATE',
    );

    const downgradeRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'desktop',
        plugins: [{ packageName: 'dshmarket', targetVersion: '1.89.0', source: 'npm' }],
      }),
    );
    expect(downgradeRes.status).toBe(409);

    const incompatSingleRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'desktop',
        plugins: [{ packageName: 'pkg-future', targetVersion: '3.0.0', source: 'npm' }],
      }),
    );
    expect(incompatSingleRes.status).toBe(409);
    expect(updatePluginsSpy).toHaveBeenCalledTimes(1);

    // 3. Batch validation isolation: [dshmarket@1.89.2 (stale->1.89.3), pkg-ok@1.2.0, pkg-future@3.0.0 (incompatible)]
    const batchRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'desktop',
        plugins: [
          { packageName: 'dshmarket', targetVersion: '1.89.2', source: 'npm' },
          { packageName: 'pkg-ok', targetVersion: '1.2.0', source: 'npm' },
          { packageName: 'pkg-future', targetVersion: '3.0.0', source: 'npm' },
        ],
      }),
    );
    expect(batchRes.status).toBe(200);
    expect(updatePluginsSpy).toHaveBeenCalledTimes(2);
    expect(updatePluginsSpy).toHaveBeenLastCalledWith({
      profile: 'desktop',
      plugins: [
        { packageName: 'dshmarket', targetVersion: '1.89.3', source: 'npm' },
        { packageName: 'pkg-ok', targetVersion: '1.2.0', source: 'npm' },
      ],
      approvedByUser: true,
    });
    const batchBody = batchRes.body as {
      success: boolean;
      updated: Array<{ packageName: string; toVersion: string }>;
      failed: Array<{ packageName: string; error: string }>;
      restartRecommended: boolean;
    };
    expect(batchBody.success).toBe(true);
    expect(batchBody.restartRecommended).toBe(true);
    expect(batchBody.updated).toEqual([
      expect.objectContaining({ packageName: 'dshmarket', toVersion: '1.89.3' }),
      expect.objectContaining({ packageName: 'pkg-ok', toVersion: '1.2.0' }),
    ]);
    expect(batchBody.failed).toEqual([
      { packageName: 'pkg-future', error: 'v3.0.0 requires DSH >=0.5.0.' },
    ]);

    // 4. All-rejected batch still returns 409 INCOMPATIBLE_PLUGIN_UPDATE without invoking tx.updatePlugins
    state.recordReport(report);
    const allRejectedBatch = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'desktop',
        plugins: [
          { packageName: 'pkg-future', targetVersion: '3.0.0', source: 'npm' },
          { packageName: 'dshmarket', targetVersion: '2.0.0', source: 'npm' },
        ],
      }),
    );
    expect(allRejectedBatch.status).toBe(409);
    expect((allRejectedBatch.body as { error: { code: string } }).error.code).toBe(
      'INCOMPATIBLE_PLUGIN_UPDATE',
    );
    expect(updatePluginsSpy).toHaveBeenCalledTimes(2);
  });

  it('[v0.2.4] refuses to promote prerelease targets when installed version is stable, while allowing stale prerelease promotion on prerelease installs', async () => {
    const { preflight, tx } = createMockServices();
    const state = createHostRuntimeState();
    const baseReport = createMockReport('desktop');
    const basePlugin = baseReport.plugins[0];
    if (!basePlugin) {
      throw new Error('Expected mock plugin');
    }

    const report: PreflightReport = {
      ...baseReport,
      reportId: 'rep-v024-prerelease-guard',
      plugins: [
        {
          ...basePlugin,
          id: 'stable-plugin',
          packageName: 'stable-plugin',
          currentVersion: '1.89.0',
          source: 'npm',
          availableUpdate: {
            latestVersion: '1.90.0',
            latestCompatibleVersion: '1.90.0',
            compatibleWithCurrentDsh: true,
            source: 'npm',
          },
        },
        {
          ...basePlugin,
          id: 'stable-to-rc-plugin',
          packageName: 'stable-to-rc-plugin',
          currentVersion: '1.89.0',
          source: 'npm',
          availableUpdate: {
            latestVersion: '1.90.0-rc.2',
            latestCompatibleVersion: '1.90.0-rc.2',
            compatibleWithCurrentDsh: true,
            source: 'npm',
          },
        },
        {
          ...basePlugin,
          id: 'rc-plugin',
          packageName: 'rc-plugin',
          currentVersion: '1.90.0-rc.1',
          source: 'npm',
          availableUpdate: {
            latestVersion: '1.90.0-rc.3',
            latestCompatibleVersion: '1.90.0-rc.3',
            compatibleWithCurrentDsh: true,
            source: 'npm',
          },
        },
      ],
    };
    state.recordReport(report);

    const updatePluginsSpy = vi.fn(async (input) => ({
      success: true,
      profile: input.profile ?? 'desktop',
      updated: input.plugins.map(
        (p: { packageName: string; targetVersion?: string; source?: 'npm' | 'github' }) => ({
          packageName: p.packageName,
          fromVersion: '1.90.0-rc.1',
          toVersion: p.targetVersion ?? '1.90.0-rc.3',
          source: p.source ?? ('npm' as const),
        }),
      ),
      skipped: [],
      failed: [],
      rolledBack: false,
      restartRecommended: true,
    }));
    const routes = createHostHttpRoutes({
      preflight,
      tx: { ...tx, updatePlugins: updatePluginsSpy },
      state,
    });

    // 1. Installed is stable (1.89.0), latest is stable (1.90.0), request asks for prerelease 1.90.0-rc.1 -> MUST reject (409)!
    const prereleaseReqRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'desktop',
        plugins: [{ packageName: 'stable-plugin', targetVersion: '1.90.0-rc.1', source: 'npm' }],
      }),
    );
    expect(prereleaseReqRes.status).toBe(409);
    expect((prereleaseReqRes.body as { error: { code: string } }).error.code).toBe(
      'INCOMPATIBLE_PLUGIN_UPDATE',
    );

    // 2. Installed is stable (1.89.0), latestCompatibleVersion is prerelease (1.90.0-rc.2), request asks for 1.89.2 -> MUST NOT promote stable user to prerelease (409)!
    const stableToPrereleaseRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'desktop',
        plugins: [{ packageName: 'stable-to-rc-plugin', targetVersion: '1.89.2', source: 'npm' }],
      }),
    );
    expect(stableToPrereleaseRes.status).toBe(409);
    expect(updatePluginsSpy).not.toHaveBeenCalled();

    // 3. Installed is already prerelease (1.90.0-rc.1), stale UI sends 1.90.0-rc.2 while latest is 1.90.0-rc.3 -> promotes smoothly (200)!
    const rcPromoteRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PLUGIN_UPDATE, {
        profile: 'desktop',
        plugins: [{ packageName: 'rc-plugin', targetVersion: '1.90.0-rc.2', source: 'npm' }],
      }),
    );
    expect(rcPromoteRes.status).toBe(200);
    expect(updatePluginsSpy).toHaveBeenCalledTimes(1);
    expect(updatePluginsSpy).toHaveBeenCalledWith({
      profile: 'desktop',
      plugins: [{ packageName: 'rc-plugin', targetVersion: '1.90.0-rc.3', source: 'npm' }],
      approvedByUser: true,
    });
  });

  it('[P0-4] quarantine-restore with upgradeBeforeRestore verifies online compatibility, forwards GitHub spec, and blocks incompatible/offline restores', async () => {
    const { preflight, tx } = createMockServices();
    const state = createHostRuntimeState();
    const routes = createHostHttpRoutes({ preflight, tx, state });
    vi.mocked(tx.listQuarantined).mockResolvedValue([
      {
        id: 'broken-plugin',
        packageName: 'broken-plugin',
        displayName: 'Broken Plugin',
        previousVersion: '1.0.0',
        previousEnabled: true,
        quarantinedAt: '2026-12-26T05:00:00.000Z',
        reason: 'Incompatible',
        targetDshVersion: '0.4.0-rc.2',
      },
      {
        id: 'gh-plugin',
        packageName: 'gh-plugin',
        displayName: 'GH Plugin',
        previousVersion: '1.0.0',
        previousEnabled: true,
        quarantinedAt: '2026-12-26T05:00:00.000Z',
        reason: 'Incompatible',
        targetDshVersion: '0.4.0-rc.2',
      },
    ]);

    // 1. No compatible update for quarantined plugin -> 409 INCOMPATIBLE_PLUGIN_UPDATE (refuses blind latest)
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce({
      ...createMockReport('desktop'),
      env: { ...createMockEnv('desktop'), dshVersion: '0.4.0-rc.2' },
      targetDshVersion: '0.4.0-rc.2',
      plugins: [
        {
          id: 'broken-plugin',
          packageName: 'broken-plugin',
          displayName: 'Broken Plugin',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: false,
          pinned: false,
          quarantined: true,
          fiberState: 'disabled',
          risk: 'blocking',
          reasons: ['Requires dsh <0.4.0'],
          evidenceBadges: ['engines.dsh'],
          declaredDshRange: '<0.4.0',
          availableUpdate: {
            latestVersion: '1.5.0',
            source: 'npm',
            compatibleWithCurrentDsh: false,
            incompatibilityReason: 'Latest 1.5.0 still requires dsh <0.4.0.',
          },
          staticHits: [],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'quarantine',
        },
      ],
    });

    const rejectedRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.QUARANTINE_RESTORE, {
        profile: 'desktop',
        packageName: 'broken-plugin',
        upgradeBeforeRestore: true,
      }),
    );
    expect(rejectedRes.status).toBe(409);
    expect((rejectedRes.body as { error: { code: string } }).error.code).toBe(
      'INCOMPATIBLE_PLUGIN_UPDATE',
    );
    expect(tx.restoreQuarantined).not.toHaveBeenCalled();

    // 2. Offline degraded preflight -> 503 COMPATIBILITY_CHECK_UNAVAILABLE
    state.invalidateReports('desktop');
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce({
      ...createMockReport('desktop'),
      offlineDegraded: true,
    });
    const offlineRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.QUARANTINE_RESTORE, {
        profile: 'desktop',
        packageName: 'gh-plugin',
        upgradeBeforeRestore: true,
      }),
    );
    expect(offlineRes.status).toBe(503);
    expect((offlineRes.body as { error: { code: string } }).error.code).toBe(
      'COMPATIBILITY_CHECK_UNAVAILABLE',
    );

    // 3. Verified compatible GitHub candidate -> forwards source: 'github' and githubSpec to tx.restoreQuarantined
    state.invalidateReports('desktop');
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce({
      ...createMockReport('desktop'),
      env: { ...createMockEnv('desktop'), dshVersion: '0.4.0-rc.2' },
      targetDshVersion: '0.4.0-rc.2',
      plugins: [
        {
          id: 'gh-plugin',
          packageName: 'gh-plugin',
          displayName: 'GH Plugin',
          source: 'github',
          currentVersion: '1.0.0',
          enabled: false,
          pinned: false,
          quarantined: true,
          fiberState: 'disabled',
          risk: 'co-upgrade-available',
          reasons: ['Requires dsh <0.4.0'],
          evidenceBadges: ['engines.dsh'],
          declaredDshRange: '<0.4.0',
          coUpgradeCandidate: {
            version: '2.0.0',
            source: 'github',
            githubRef: 'v2.0.0',
            githubSpec: 'github:Alice/GH-Plugin#v2.0.0',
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
    });

    const ghRestoreRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.QUARANTINE_RESTORE, {
        profile: 'desktop',
        packageName: 'gh-plugin',
        upgradeBeforeRestore: true,
      }),
    );
    expect(ghRestoreRes.status).toBe(200);
    expect(tx.restoreQuarantined).toHaveBeenCalledWith({
      profile: 'desktop',
      packageNames: ['gh-plugin'],
      upgradeBeforeRestore: true,
      upgradeTargets: {
        'gh-plugin': {
          targetVersion: '2.0.0',
          source: 'github',
          githubSpec: 'github:Alice/GH-Plugin#v2.0.0',
        },
      },
    });
  });

  it('[P0-6] POST /api/pending-plan/cancel cancels active Desktop handoff and maps 404/409 domain errors cleanly', async () => {
    const { preflight, tx } = createMockServices();
    const routes = createHostHttpRoutes({ preflight, tx });

    const okRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PENDING_PLAN_CANCEL, { profile: 'desktop' }),
    );
    expect(okRes.status).toBe(200);
    expect(tx.cancelPendingDesktopHandoff).toHaveBeenCalledWith({
      profile: 'desktop',
      approvedByUser: true,
    });

    const cancelSpy = tx.cancelPendingDesktopHandoff;
    if (!cancelSpy) {
      throw new Error('Expected cancelPendingDesktopHandoff mock');
    }

    vi.mocked(cancelSpy).mockRejectedValueOnce(
      Object.assign(new Error('No pending plan'), { code: 'PENDING_PLAN_NOT_FOUND' }),
    );
    const notFoundRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PENDING_PLAN_CANCEL, { profile: 'desktop' }),
    );
    expect(notFoundRes.status).toBe(404);
    expect((notFoundRes.body as { error: { code: string } }).error.code).toBe(
      'PENDING_PLAN_NOT_FOUND',
    );

    vi.mocked(cancelSpy).mockRejectedValueOnce(
      Object.assign(new Error('Plan already resuming'), { code: 'PENDING_PLAN_NOT_CANCELLABLE' }),
    );
    const conflictRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.PENDING_PLAN_CANCEL, { profile: 'desktop' }),
    );
    expect(conflictRes.status).toBe(409);
    expect((conflictRes.body as { error: { code: string } }).error.code).toBe(
      'PENDING_PLAN_NOT_CANCELLABLE',
    );
  });

  it('[Round2 P0-1, P1-3, P2-4] quarantine-restore fails closed without preflight, refreshes stale cache online, and reports non-quarantined packages cleanly', async () => {
    // 1. [P0-1]: !deps.preflight + upgradeBeforeRestore: true MUST fail closed with 503
    const { tx: txWithoutPreflight } = createMockServices();
    const routesNoPreflight = createHostHttpRoutes({ tx: txWithoutPreflight });
    const noPreflightRes = await dispatchHostHttpRequest(
      routesNoPreflight,
      sameOriginReq('POST', API_ROUTES.QUARANTINE_RESTORE, {
        profile: 'desktop',
        packageName: 'legacy-plugin',
        upgradeBeforeRestore: true,
      }),
    );
    expect(noPreflightRes.status).toBe(503);
    expect((noPreflightRes.body as { error: { code: string } }).error.code).toBe(
      'COMPATIBILITY_CHECK_UNAVAILABLE',
    );
    expect(txWithoutPreflight.restoreQuarantined).not.toHaveBeenCalled();

    // 2. [P2-4]: Non-quarantined package returns 200 with clear failure (not 409 INCOMPATIBLE_PLUGIN_UPDATE)
    const { preflight, tx } = createMockServices();
    const state = createHostRuntimeState();
    const routes = createHostHttpRoutes({ preflight, tx, state });
    vi.mocked(tx.listQuarantined).mockResolvedValueOnce([]);

    const nonQuarRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.QUARANTINE_RESTORE, {
        profile: 'desktop',
        packageName: 'not-quarantined-plugin',
        upgradeBeforeRestore: true,
      }),
    );
    expect(nonQuarRes.status).toBe(200);
    expect(nonQuarRes.body).toEqual({
      restored: [],
      failed: [
        {
          packageName: 'not-quarantined-plugin',
          error:
            'Plugin "not-quarantined-plugin" is not currently quarantined in profile "desktop".',
        },
      ],
    });
    expect(preflight.runPreflight).not.toHaveBeenCalled();
    expect(tx.restoreQuarantined).not.toHaveBeenCalled();

    // 3. [P1-3]: Stale cached report in state MUST NOT be trusted; always calls fresh online preflight
    state.recordReport({
      ...createMockReport('desktop'),
      env: { ...createMockEnv('desktop'), dshVersion: '0.3.2' },
      targetDshVersion: '0.4.0-rc.2',
      plugins: [
        {
          id: 'stale-plugin',
          packageName: 'stale-plugin',
          displayName: 'Stale Plugin',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: false,
          pinned: false,
          quarantined: true,
          fiberState: 'disabled',
          risk: 'blocking',
          reasons: ['Stale cached report says no update'],
          evidenceBadges: ['engines.dsh'],
          declaredDshRange: '<0.4.0-0',
          staticHits: [],
          warnings: {
            hasNativeAddon: false,
            hasDoubleMount: false,
            shadowsCorePackages: [],
            overridesPresetOrProjection: false,
          },
          recommendedAction: 'quarantine',
        },
      ],
    });
    vi.mocked(tx.listQuarantined).mockResolvedValueOnce([
      {
        id: 'stale-plugin',
        packageName: 'stale-plugin',
        displayName: 'Stale Plugin',
        previousVersion: '1.0.0',
        previousEnabled: true,
        quarantinedAt: '2026-12-26T05:00:00.000Z',
        reason: 'Incompatible',
        targetDshVersion: '0.4.0-rc.2',
      },
    ]);
    vi.mocked(preflight.runPreflight).mockResolvedValueOnce({
      ...createMockReport('desktop'),
      env: { ...createMockEnv('desktop'), dshVersion: '0.4.0-rc.2' },
      targetDshVersion: '0.4.0-rc.2',
      plugins: [
        {
          id: 'stale-plugin',
          packageName: 'stale-plugin',
          displayName: 'Stale Plugin',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: false,
          pinned: false,
          quarantined: true,
          fiberState: 'disabled',
          risk: 'co-upgrade-available',
          reasons: ['Requires dsh <0.4.0-0'],
          evidenceBadges: ['engines.dsh'],
          declaredDshRange: '<0.4.0-0',
          availableUpdate: {
            latestCompatibleVersion: '2.2.0',
            latestVersion: '2.2.0',
            source: 'npm',
            compatibleWithCurrentDsh: true,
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
    });

    const freshRes = await dispatchHostHttpRequest(
      routes,
      sameOriginReq('POST', API_ROUTES.QUARANTINE_RESTORE, {
        profile: 'desktop',
        packageName: 'stale-plugin',
        upgradeBeforeRestore: true,
      }),
    );
    expect(freshRes.status).toBe(200);
    expect(preflight.runPreflight).toHaveBeenCalledWith({
      profile: 'desktop',
      offline: false,
      forceRefresh: true,
    });
    expect(tx.restoreQuarantined).toHaveBeenCalledWith({
      profile: 'desktop',
      packageNames: ['stale-plugin'],
      upgradeBeforeRestore: true,
      upgradeTargets: {
        'stale-plugin': {
          targetVersion: '2.2.0',
          source: 'npm',
        },
      },
    });
  });
});
