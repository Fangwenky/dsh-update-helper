import semver from 'semver';
import {
  API_ROUTES,
  type ApiErrorResponse,
  type ApplyPlanInput,
  type CreatePlanInput,
  type DshDisposable,
  type DshHttpRequestLike,
  type DshHttpResponseLike,
  type DshLoggerLike,
  type DshWebRouteDefinition,
  type DshWebServerLike,
  type PreflightOptions,
  type PreflightService,
  type RestoreQuarantinedInput,
  type RollbackInput,
  type StatusResponseDto,
  type TransactionService,
} from '../core/contracts.js';
import type {
  DshReleaseChannel,
  PreflightReport,
  ReleaseInfo,
  UpgradePlanPluginAction,
  UpgradePluginDecision,
  UpgradeTargetInfo,
} from '../core/types.js';
import {
  CONTROL_CHARS_RE,
  SecurityValidationError,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/validators.js';

const VALID_CHANNELS = new Set<DshReleaseChannel>(['latest', 'next', 'alpha', 'nightly', 'custom']);
const VALID_PLUGIN_DECISIONS = new Set<UpgradePluginDecision>([
  'keep',
  'co-upgrade',
  'quarantine',
  'skip-pinned',
]);
const VALID_CO_UPGRADE_SOURCES = new Set<'npm' | 'github'>(['npm', 'github']);
const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SIMPLE_CSRF_CONTENT_TYPES = new Set([
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'text/plain',
]);
const LOCK_ERROR_CODES = new Set(['LOCK_CONFLICT', 'LOCK_HELD', 'ELOCKED', 'CONCURRENT_OPERATION']);
const NOT_FOUND_ERROR_CODES = new Set([
  'NOT_FOUND',
  'PLAN_NOT_FOUND',
  'SNAPSHOT_NOT_FOUND',
  'REPORT_NOT_FOUND',
  'PLUGIN_NOT_FOUND',
  'ENOENT',
]);

const MAX_NOTE_LENGTH = 500;
const MAX_REASON_LENGTH = 500;
const MAX_BATCH_ITEMS = 200;
const MAX_PLAN_ACTIONS = 500;
const MAX_PID = 4_194_304;

const JSON_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  vary: 'Origin',
};

export interface HostRuntimeState {
  getLatestReport(profile?: string): PreflightReport | null;
  getReportById(reportId: string): PreflightReport | null;
  recordReport(report: PreflightReport): void;
  invalidateReports(profile?: string): void;
  clear(): void;
}

export function createHostRuntimeState(): HostRuntimeState {
  const reportsById = new Map<string, PreflightReport>();
  const latestByProfile = new Map<string, PreflightReport>();
  let latestOverall: PreflightReport | null = null;

  return {
    getLatestReport(profile?: string): PreflightReport | null {
      if (profile) {
        return latestByProfile.get(profile) ?? null;
      }
      return latestOverall;
    },
    getReportById(reportId: string): PreflightReport | null {
      return reportsById.get(reportId) ?? null;
    },
    recordReport(report: PreflightReport): void {
      reportsById.set(report.reportId, report);
      latestByProfile.set(report.env.activeProfile, report);
      latestOverall = report;
      if (reportsById.size > 32) {
        const oldestKey = reportsById.keys().next().value;
        if (oldestKey !== undefined) {
          reportsById.delete(oldestKey);
        }
      }
    },
    invalidateReports(profile?: string): void {
      if (profile) {
        latestByProfile.delete(profile);
        if (latestOverall?.env.activeProfile === profile) {
          latestOverall = null;
        }
        return;
      }
      latestByProfile.clear();
      latestOverall = null;
    },
    clear(): void {
      reportsById.clear();
      latestByProfile.clear();
      latestOverall = null;
    },
  };
}

export class HttpApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface HostHttpApiDependencies {
  readonly preflight?: PreflightService;
  readonly tx?: TransactionService;
  readonly state?: HostRuntimeState;
  readonly logger?: DshLoggerLike;
  readonly allowedOrigins?: readonly string[];
}

/**
 * Strips absolute POSIX/Windows filesystem paths and stack-like lines from error messages
 * so host internals are never leaked to HTTP callers.
 */
export function sanitizeErrorMessage(message: string): string {
  const firstLine = message.split(/\r?\n/, 1)[0] ?? '';
  return firstLine
    .replace(/[A-Za-z]:\\(?:[^\s'",;)}\]]+)/g, '<path>')
    .replace(/(?:^|[\s(:['"])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*/g, (match) => {
      const prefix = match.startsWith('/') ? '' : match.slice(0, 1);
      return `${prefix}<path>`;
    })
    .trim();
}

/**
 * Builds an `UpgradeTargetInfo` summary from current DSH version and fetched `ReleaseInfo`.
 */
export function buildUpgradeTargetInfo(
  currentVersion: string,
  release: ReleaseInfo,
): UpgradeTargetInfo {
  const currentValid = semver.valid(currentVersion);
  const targetValid = semver.valid(release.version);
  const isUpToDate =
    currentValid && targetValid
      ? semver.eq(currentValid, targetValid)
      : currentVersion === release.version;
  const isDowngrade = currentValid && targetValid ? semver.gt(currentValid, targetValid) : false;

  return {
    currentVersion,
    targetVersion: release.version,
    channel: release.channel,
    isUpToDate,
    isDowngrade,
    publishedAt: release.publishedAt,
    releaseNotesUrl: release.releaseNotesUrl,
    breakingChangesCount: release.breakingChangesCount ?? release.breakingHighlights?.length ?? 0,
    offlineDegraded: release.offlineDegraded,
    lastCheckedAt: release.checkedAt,
  };
}

function getHeader(
  headers: Readonly<Record<string, string | string[] | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) {
      continue;
    }
    if (Array.isArray(value)) {
      return value[0];
    }
    return value;
  }
  return undefined;
}

function normalizeHostForProtocol(rawHost: string, protocol: 'http:' | 'https:'): string | null {
  const trimmed = rawHost.trim();
  if (trimmed.length === 0 || CONTROL_CHARS_RE.test(trimmed) || /[\s/@?#\\]/.test(trimmed)) {
    return null;
  }
  try {
    return new URL(`${protocol}//${trimmed}`).host.toLowerCase();
  } catch {
    return null;
  }
}

function parseHttpOrigin(
  rawUrl: string,
): { origin: string; protocol: 'http:' | 'https:'; host: string } | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'null' || CONTROL_CHARS_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  return {
    origin: parsed.origin.toLowerCase(),
    protocol: parsed.protocol,
    host: parsed.host.toLowerCase(),
  };
}

function isOriginAllowed(
  parsed: { origin: string; protocol: 'http:' | 'https:'; host: string },
  hostHeader: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  if (allowedOrigins.size > 0 && allowedOrigins.has(parsed.origin)) {
    return true;
  }
  if (!hostHeader) {
    return false;
  }
  const expectedHost = normalizeHostForProtocol(hostHeader, parsed.protocol);
  return expectedHost !== null && expectedHost === parsed.host;
}

/**
 * Enforces strict same-origin & anti-CSRF checks on every Host HTTP API request.
 */
export function assertSameOriginRequest(
  req: DshHttpRequestLike,
  allowedOrigins?: readonly string[],
): void {
  const normalizedAllowed = new Set<string>();
  if (allowedOrigins) {
    for (const candidate of allowedOrigins) {
      const parsed = parseHttpOrigin(candidate);
      if (parsed) {
        normalizedAllowed.add(parsed.origin);
      }
    }
  }

  const method = (req.method || 'GET').toUpperCase();
  const isStateChanging = method !== 'GET' && method !== 'HEAD';
  const hostHeader = getHeader(req.headers, 'host');
  const originHeader = getHeader(req.headers, 'origin');
  const refererHeader = getHeader(req.headers, 'referer');
  const secFetchSite = getHeader(req.headers, 'sec-fetch-site')?.trim().toLowerCase();
  const secFetchMode = getHeader(req.headers, 'sec-fetch-mode')?.trim().toLowerCase();
  const rawContentType = getHeader(req.headers, 'content-type')
    ?.split(';', 1)[0]
    ?.trim()
    .toLowerCase();

  if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    throw new HttpApiError(
      403,
      'CROSS_ORIGIN_FORBIDDEN',
      'Cross-site requests are forbidden on this endpoint.',
    );
  }

  if (isStateChanging && secFetchMode === 'no-cors') {
    throw new HttpApiError(
      403,
      'CROSS_ORIGIN_FORBIDDEN',
      'no-cors state-changing requests are forbidden.',
    );
  }

  let verifiedSameOrigin = secFetchSite === 'same-origin';

  if (originHeader !== undefined) {
    const parsedOrigin = parseHttpOrigin(originHeader);
    if (!parsedOrigin || !isOriginAllowed(parsedOrigin, hostHeader, normalizedAllowed)) {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'Request Origin header does not match the host origin.',
      );
    }
    verifiedSameOrigin = true;
  } else if (refererHeader !== undefined) {
    const parsedReferer = parseHttpOrigin(refererHeader);
    if (!parsedReferer || !isOriginAllowed(parsedReferer, hostHeader, normalizedAllowed)) {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'Request Referer header does not match the host origin.',
      );
    }
    verifiedSameOrigin = true;
  }

  if (isStateChanging) {
    if (!verifiedSameOrigin) {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'State-changing requests must include a same-origin Origin, Referer, or Sec-Fetch-Site header.',
      );
    }
    if (
      rawContentType !== undefined &&
      SIMPLE_CSRF_CONTENT_TYPES.has(rawContentType) &&
      secFetchSite !== 'same-origin' &&
      !getHeader(req.headers, 'x-requested-with')
    ) {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'Simple form content types are forbidden without explicit same-origin CSRF headers.',
      );
    }
  }
}

function assertNoPrototypePollution(value: unknown, depth = 0): void {
  if (depth > 16 || value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoPrototypePollution(item, depth + 1);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key.toLowerCase())) {
      throw new HttpApiError(
        400,
        'INVALID_REQUEST',
        `Request payload contains forbidden key: ${JSON.stringify(key)}`,
      );
    }
    assertNoPrototypePollution(record[key], depth + 1);
  }
}

function parseBodyObject(body: unknown, allowEmpty = false): Record<string, unknown> {
  if (body === undefined || body === null || body === '') {
    if (allowEmpty) {
      return {};
    }
    throw new HttpApiError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.');
  }

  let parsed: unknown = body;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      throw new HttpApiError(400, 'INVALID_REQUEST', 'Request body is not valid JSON.');
    }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpApiError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.');
  }

  assertNoPrototypePollution(parsed);
  return parsed as Record<string, unknown>;
}

function parseOptionalProfile(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpApiError(400, 'INVALID_IDENTIFIER', 'profile must be a string.');
  }
  return validateSafeIdentifier(value, 'profile');
}

function parseOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new HttpApiError(400, 'INVALID_REQUEST', `${field} must be a boolean.`);
  }
  return value;
}

function parseRequiredBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new HttpApiError(400, 'INVALID_REQUEST', `${field} must be a boolean.`);
  }
  return value;
}

function parseOptionalChannel(value: unknown): DshReleaseChannel | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || !VALID_CHANNELS.has(value as DshReleaseChannel)) {
    throw new HttpApiError(
      400,
      'INVALID_REQUEST',
      'channel must be one of: latest, next, alpha, nightly, custom.',
    );
  }
  return value as DshReleaseChannel;
}

function parseOptionalBoundedText(
  value: unknown,
  field: string,
  maxLength: number,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpApiError(400, 'INVALID_REQUEST', `${field} must be a string.`);
  }
  if (value.length > maxLength) {
    throw new HttpApiError(
      400,
      'INVALID_REQUEST',
      `${field} must be at most ${maxLength} characters.`,
    );
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new HttpApiError(400, 'INVALID_REQUEST', `${field} must not contain control characters.`);
  }
  return value;
}

function parseOptionalPid(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > MAX_PID) {
    throw new HttpApiError(
      400,
      'INVALID_REQUEST',
      `waitPid must be a positive integer <= ${MAX_PID}.`,
    );
  }
  return value;
}

function parsePluginEntryId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpApiError(400, 'INVALID_IDENTIFIER', 'action.id must be a non-empty string.');
  }
  try {
    return validateSafeIdentifier(value, 'action.id');
  } catch {
    return validateNpmPackageName(value);
  }
}

function parsePlanActions(value: unknown): readonly UpgradePlanPluginAction[] {
  if (!Array.isArray(value)) {
    throw new HttpApiError(400, 'INVALID_REQUEST', 'actions must be an array.');
  }
  if (value.length > MAX_PLAN_ACTIONS) {
    throw new HttpApiError(
      400,
      'INVALID_REQUEST',
      `actions exceeds maximum limit of ${MAX_PLAN_ACTIONS} entries.`,
    );
  }

  return value.map((entry, idx) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new HttpApiError(400, 'INVALID_REQUEST', `actions[${idx}] must be an object.`);
    }
    const item = entry as Record<string, unknown>;
    const id = parsePluginEntryId(item.id);
    if (typeof item.packageName !== 'string') {
      throw new HttpApiError(
        400,
        'INVALID_NPM_PACKAGE_NAME',
        `actions[${idx}].packageName must be a string.`,
      );
    }
    const packageName = validateNpmPackageName(item.packageName);
    if (
      typeof item.action !== 'string' ||
      !VALID_PLUGIN_DECISIONS.has(item.action as UpgradePluginDecision)
    ) {
      throw new HttpApiError(
        400,
        'INVALID_REQUEST',
        `actions[${idx}].action must be one of: keep, co-upgrade, quarantine, skip-pinned.`,
      );
    }
    if (typeof item.currentVersion !== 'string') {
      throw new HttpApiError(
        400,
        'INVALID_SEMVER_VERSION',
        `actions[${idx}].currentVersion must be a SemVer string.`,
      );
    }
    const currentVersion = validateSemverVersion(item.currentVersion);
    let targetVersion: string | undefined;
    if (item.targetVersion !== undefined) {
      if (typeof item.targetVersion !== 'string') {
        throw new HttpApiError(
          400,
          'INVALID_SEMVER_VERSION',
          `actions[${idx}].targetVersion must be a SemVer string.`,
        );
      }
      targetVersion = validateSemverVersion(item.targetVersion);
    }
    let source: 'npm' | 'github' | undefined;
    if (item.source !== undefined) {
      if (
        typeof item.source !== 'string' ||
        !VALID_CO_UPGRADE_SOURCES.has(item.source as 'npm' | 'github')
      ) {
        throw new HttpApiError(
          400,
          'INVALID_REQUEST',
          `actions[${idx}].source must be 'npm' or 'github'.`,
        );
      }
      source = item.source as 'npm' | 'github';
    }
    const reason = parseOptionalBoundedText(
      item.reason,
      `actions[${idx}].reason`,
      MAX_REASON_LENGTH,
    );

    return {
      id,
      packageName,
      action: item.action as UpgradePluginDecision,
      currentVersion,
      ...(targetVersion !== undefined ? { targetVersion } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  });
}

function getQueryParam(req: DshHttpRequestLike, key: string): string | undefined {
  if (req.query && key in req.query) {
    const raw = req.query[key];
    if (Array.isArray(raw)) {
      throw new HttpApiError(400, 'INVALID_REQUEST', `Duplicate query parameter: ${key}`);
    }
    return raw;
  }
  const sourceUrl = req.url ?? req.path;
  const qIndex = sourceUrl.indexOf('?');
  if (qIndex === -1) {
    return undefined;
  }
  const params = new URLSearchParams(sourceUrl.slice(qIndex + 1));
  const values = params.getAll(key);
  if (values.length > 1) {
    throw new HttpApiError(400, 'INVALID_REQUEST', `Duplicate query parameter: ${key}`);
  }
  return values[0];
}

function jsonOk(status: number, body: unknown): DshHttpResponseLike {
  return {
    status,
    headers: JSON_SECURITY_HEADERS,
    body,
  };
}

function jsonError(
  status: number,
  code: string,
  message: string,
  details?: unknown,
): DshHttpResponseLike {
  const payload: ApiErrorResponse = {
    ok: false,
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  };
  return {
    status,
    headers: JSON_SECURITY_HEADERS,
    body: payload,
  };
}

function mapErrorToResponse(error: unknown, logger?: DshLoggerLike): DshHttpResponseLike {
  if (error instanceof HttpApiError) {
    return jsonError(error.status, error.code, sanitizeErrorMessage(error.message), error.details);
  }
  if (error instanceof SecurityValidationError) {
    return jsonError(400, error.code, sanitizeErrorMessage(error.message));
  }

  const errObj = error as {
    readonly code?: unknown;
    readonly status?: unknown;
    readonly statusCode?: unknown;
    readonly message?: unknown;
  } | null;

  const rawCode = typeof errObj?.code === 'string' ? errObj.code.toUpperCase() : '';
  const rawMessage = typeof errObj?.message === 'string' ? errObj.message : '';

  if (
    LOCK_ERROR_CODES.has(rawCode) ||
    errObj?.status === 409 ||
    errObj?.statusCode === 409 ||
    /\block(?:ed|file| conflict)?\b/i.test(rawMessage)
  ) {
    return jsonError(
      409,
      'LOCK_CONFLICT',
      sanitizeErrorMessage(
        rawMessage || 'Another update-helper operation is currently in progress.',
      ),
    );
  }

  if (NOT_FOUND_ERROR_CODES.has(rawCode) || errObj?.status === 404 || errObj?.statusCode === 404) {
    const code =
      rawCode === 'PLAN_NOT_FOUND' || rawCode === 'SNAPSHOT_NOT_FOUND' ? rawCode : 'NOT_FOUND';
    return jsonError(
      404,
      code,
      sanitizeErrorMessage(rawMessage || 'The requested resource was not found.'),
    );
  }

  if (errObj?.status === 403 || errObj?.statusCode === 403) {
    return jsonError(
      403,
      'FORBIDDEN',
      sanitizeErrorMessage(rawMessage || 'Access to this operation is forbidden.'),
    );
  }

  if (errObj?.status === 400 || errObj?.statusCode === 400) {
    return jsonError(
      400,
      'INVALID_REQUEST',
      sanitizeErrorMessage(rawMessage || 'Invalid request parameters.'),
    );
  }

  logger?.error('[dsh-update-helper/httpApi] Unhandled route error:', rawCode || 'INTERNAL_ERROR');
  return jsonError(500, 'INTERNAL_ERROR', 'An unexpected internal error occurred.');
}

function requirePreflight(preflight: PreflightService | undefined): PreflightService {
  if (!preflight) {
    throw new HttpApiError(
      503,
      'SERVICE_UNAVAILABLE',
      'PreflightService is not available; plugin is running in read-only degraded mode.',
    );
  }
  return preflight;
}

function requireTx(tx: TransactionService | undefined): TransactionService {
  if (!tx) {
    throw new HttpApiError(
      503,
      'SERVICE_UNAVAILABLE',
      'TransactionService is not available; plugin is running in read-only degraded mode.',
    );
  }
  return tx;
}

function wrapRouteHandler(
  deps: HostHttpApiDependencies,
  handler: (req: DshHttpRequestLike) => Promise<DshHttpResponseLike>,
): (req: DshHttpRequestLike) => Promise<DshHttpResponseLike> {
  return async (req: DshHttpRequestLike): Promise<DshHttpResponseLike> => {
    try {
      assertSameOriginRequest(req, deps.allowedOrigins);
      return await handler(req);
    } catch (error) {
      return mapErrorToResponse(error, deps.logger);
    }
  };
}

/**
 * Builds all 11 canonical Host HTTP API route definitions mounted under `/dsh-update-helper/api/*`.
 * Every route strictly declares `auth: 'required'` and enforces same-origin / CSRF protection.
 */
export function createHostHttpRoutes(
  deps: HostHttpApiDependencies,
): readonly DshWebRouteDefinition[] {
  const state = deps.state ?? createHostRuntimeState();

  return [
    // 1. GET /dsh-update-helper/api/status
    {
      method: 'GET',
      path: API_ROUTES.STATUS,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const preflight = requirePreflight(deps.preflight);
        const tx = requireTx(deps.tx);
        const profile = parseOptionalProfile(getQueryParam(req, 'profile'));

        const [env, preferences, quarantined, snapshots, executionState, pendingDesktopPlan] =
          await Promise.all([
            preflight.detectEnvironment(profile ? { profile } : undefined),
            tx.getPreferences(),
            tx.listQuarantined(profile ? { profile } : undefined),
            tx.listSnapshots(profile ? { profile } : undefined),
            tx.getExecutionState(),
            tx.checkPendingDesktopPlan(),
          ]);

        const releaseInfo = await preflight.getLatestReleaseInfo({
          channel: preferences.preferredChannel ?? env.dshChannel,
        });

        let latestReport = state.getLatestReport(env.activeProfile);
        if (!latestReport) {
          try {
            latestReport = await preflight.runPreflight({
              profile: env.activeProfile,
              targetDshVersion: releaseInfo.version,
              offline: true,
            });
            state.recordReport(latestReport);
          } catch {
            latestReport = null;
          }
        }

        const payload: StatusResponseDto = {
          env,
          target: buildUpgradeTargetInfo(env.dshVersion, releaseInfo),
          plugins: latestReport?.plugins ?? [],
          quarantined,
          snapshots,
          preferences,
          executionState,
          pendingDesktopPlan,
        };
        return jsonOk(200, payload);
      }),
    },

    // 2. POST /dsh-update-helper/api/preflight
    {
      method: 'POST',
      path: API_ROUTES.PREFLIGHT,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const preflight = requirePreflight(deps.preflight);
        const body = parseBodyObject(req.body, true);

        let targetDshVersion: string | undefined;
        if (body.targetDshVersion !== undefined) {
          if (typeof body.targetDshVersion !== 'string') {
            throw new HttpApiError(
              400,
              'INVALID_SEMVER_VERSION',
              'targetDshVersion must be a SemVer string.',
            );
          }
          targetDshVersion = validateSemverVersion(body.targetDshVersion);
        }

        const channel = parseOptionalChannel(body.channel);
        const profile = parseOptionalProfile(body.profile);
        const forceRefresh = parseOptionalBoolean(body.forceRefresh, 'forceRefresh');
        const offline = parseOptionalBoolean(body.offline, 'offline');

        const options: PreflightOptions = {
          ...(targetDshVersion !== undefined ? { targetDshVersion } : {}),
          ...(channel !== undefined ? { channel } : {}),
          ...(profile !== undefined ? { profile } : {}),
          ...(forceRefresh !== undefined ? { forceRefresh } : {}),
          ...(offline !== undefined ? { offline } : {}),
        };

        const report = await preflight.runPreflight(options);
        state.recordReport(report);
        return jsonOk(200, report);
      }),
    },

    // 3. POST /dsh-update-helper/api/plugins/toggle
    {
      method: 'POST',
      path: API_ROUTES.PLUGIN_TOGGLE,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const tx = requireTx(deps.tx);
        const body = parseBodyObject(req.body, false);

        if (typeof body.packageName !== 'string') {
          throw new HttpApiError(400, 'INVALID_NPM_PACKAGE_NAME', 'packageName must be a string.');
        }
        const packageName = validateNpmPackageName(body.packageName);
        const enabled = parseRequiredBoolean(body.enabled, 'enabled');
        const profile = parseOptionalProfile(body.profile);
        const forceEnableQuarantined = parseOptionalBoolean(
          body.forceEnableQuarantined,
          'forceEnableQuarantined',
        );

        const result = await tx.togglePlugin({
          packageName,
          enabled,
          ...(profile !== undefined ? { profile } : {}),
          ...(forceEnableQuarantined !== undefined ? { forceEnableQuarantined } : {}),
        });
        state.invalidateReports(profile);
        return jsonOk(200, result);
      }),
    },

    // 4. POST /dsh-update-helper/api/plugins/pin
    {
      method: 'POST',
      path: API_ROUTES.PLUGIN_PIN,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const tx = requireTx(deps.tx);
        const body = parseBodyObject(req.body, false);

        if (typeof body.packageName !== 'string') {
          throw new HttpApiError(400, 'INVALID_NPM_PACKAGE_NAME', 'packageName must be a string.');
        }
        const packageName = validateNpmPackageName(body.packageName);
        const pinned = parseRequiredBoolean(body.pinned, 'pinned');
        const profile = parseOptionalProfile(body.profile);

        const result = await tx.setPluginPinned({ packageName, pinned });
        state.invalidateReports(profile);
        return jsonOk(200, result);
      }),
    },

    // 5. POST /dsh-update-helper/api/plugins/quarantine-restore
    {
      method: 'POST',
      path: API_ROUTES.QUARANTINE_RESTORE,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const tx = requireTx(deps.tx);
        const body = parseBodyObject(req.body, false);

        const profile = parseOptionalProfile(body.profile);
        const all = parseOptionalBoolean(body.all, 'all');
        const upgradeBeforeRestore = parseOptionalBoolean(
          body.upgradeBeforeRestore,
          'upgradeBeforeRestore',
        );
        const upgradeFirst = parseOptionalBoolean(body.upgradeFirst, 'upgradeFirst');

        const collectedNames: string[] = [];
        if (body.packageName !== undefined) {
          if (typeof body.packageName !== 'string') {
            throw new HttpApiError(
              400,
              'INVALID_NPM_PACKAGE_NAME',
              'packageName must be a string.',
            );
          }
          collectedNames.push(validateNpmPackageName(body.packageName));
        }
        if (body.packageNames !== undefined) {
          if (!Array.isArray(body.packageNames)) {
            throw new HttpApiError(400, 'INVALID_REQUEST', 'packageNames must be an array.');
          }
          if (body.packageNames.length > MAX_BATCH_ITEMS) {
            throw new HttpApiError(
              400,
              'INVALID_REQUEST',
              `packageNames exceeds maximum batch size of ${MAX_BATCH_ITEMS}.`,
            );
          }
          for (const item of body.packageNames) {
            if (typeof item !== 'string') {
              throw new HttpApiError(
                400,
                'INVALID_NPM_PACKAGE_NAME',
                'Every entry in packageNames must be a string.',
              );
            }
            collectedNames.push(validateNpmPackageName(item));
          }
        }

        if (!all && collectedNames.length === 0) {
          throw new HttpApiError(
            400,
            'INVALID_REQUEST',
            'Specify packageName, packageNames, or all: true to restore quarantined plugins.',
          );
        }

        const uniqueNames = collectedNames.length > 0 ? [...new Set(collectedNames)] : undefined;
        const resolvedUpgrade = upgradeBeforeRestore ?? upgradeFirst;

        const input: RestoreQuarantinedInput = {
          ...(profile !== undefined ? { profile } : {}),
          ...(uniqueNames !== undefined ? { packageNames: uniqueNames } : {}),
          ...(all !== undefined ? { all } : {}),
          ...(resolvedUpgrade !== undefined ? { upgradeBeforeRestore: resolvedUpgrade } : {}),
        };

        const result = await tx.restoreQuarantined(input);
        state.invalidateReports(profile);
        return jsonOk(200, result);
      }),
    },

    // 6. GET /dsh-update-helper/api/snapshots
    {
      method: 'GET',
      path: API_ROUTES.SNAPSHOTS,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const tx = requireTx(deps.tx);
        const profile = parseOptionalProfile(getQueryParam(req, 'profile'));
        const snapshots = await tx.listSnapshots(profile ? { profile } : undefined);
        return jsonOk(200, { snapshots });
      }),
    },

    // 7. POST /dsh-update-helper/api/snapshots
    {
      method: 'POST',
      path: API_ROUTES.SNAPSHOTS,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const tx = requireTx(deps.tx);
        const body = parseBodyObject(req.body, true);

        const profile = parseOptionalProfile(body.profile);
        const note = parseOptionalBoundedText(body.note, 'note', MAX_NOTE_LENGTH);

        const snapshot = await tx.createSnapshot({
          trigger: 'manual',
          ...(profile !== undefined ? { profile } : {}),
          ...(note !== undefined ? { note } : {}),
        });
        return jsonOk(201, snapshot);
      }),
    },

    // 8. POST /dsh-update-helper/api/rollback
    {
      method: 'POST',
      path: API_ROUTES.ROLLBACK,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const tx = requireTx(deps.tx);
        const body = parseBodyObject(req.body, true);

        const profile = parseOptionalProfile(body.profile);
        const restoreHostBinary = parseOptionalBoolean(body.restoreHostBinary, 'restoreHostBinary');

        let snapshotId: string | undefined;
        if (body.snapshotId !== undefined) {
          if (typeof body.snapshotId !== 'string') {
            throw new HttpApiError(400, 'INVALID_IDENTIFIER', 'snapshotId must be a string.');
          }
          snapshotId = validateSafeIdentifier(body.snapshotId, 'snapshotId');
          const existing = await tx.getSnapshot(snapshotId);
          if (!existing) {
            throw new HttpApiError(404, 'SNAPSHOT_NOT_FOUND', `Snapshot not found: ${snapshotId}`);
          }
        } else {
          const snapshots = await tx.listSnapshots(profile ? { profile } : undefined);
          if (snapshots.length === 0) {
            throw new HttpApiError(
              404,
              'SNAPSHOT_NOT_FOUND',
              'No snapshots are available for rollback.',
            );
          }
        }

        const input: RollbackInput = {
          ...(snapshotId !== undefined ? { snapshotId } : {}),
          ...(profile !== undefined ? { profile } : {}),
          ...(restoreHostBinary !== undefined ? { restoreHostBinary } : {}),
          approvedByUser: true,
        };

        const result = await tx.rollback(input);
        state.invalidateReports(profile);
        return jsonOk(200, result);
      }),
    },

    // 9. POST /dsh-update-helper/api/plan
    {
      method: 'POST',
      path: API_ROUTES.PLAN,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const tx = requireTx(deps.tx);
        const body = parseBodyObject(req.body, false);

        if (typeof body.reportId !== 'string') {
          throw new HttpApiError(400, 'INVALID_IDENTIFIER', 'reportId must be a string.');
        }
        const reportId = validateSafeIdentifier(body.reportId, 'reportId');
        const profile = parseOptionalProfile(body.profile);

        let targetDshVersion: string;
        if (body.targetDshVersion !== undefined) {
          if (typeof body.targetDshVersion !== 'string') {
            throw new HttpApiError(
              400,
              'INVALID_SEMVER_VERSION',
              'targetDshVersion must be a SemVer string.',
            );
          }
          targetDshVersion = validateSemverVersion(body.targetDshVersion);
        } else {
          const cachedReport = state.getReportById(reportId);
          if (!cachedReport) {
            throw new HttpApiError(
              400,
              'INVALID_SEMVER_VERSION',
              'targetDshVersion is required when reportId is not cached.',
            );
          }
          targetDshVersion = validateSemverVersion(cachedReport.targetDshVersion);
        }

        const actions = parsePlanActions(body.actions);
        const createSnapshot = parseOptionalBoolean(body.createSnapshot, 'createSnapshot');
        const autoRollback = parseOptionalBoolean(body.autoRollback, 'autoRollback');
        const hostBlockersAcknowledged = parseOptionalBoolean(
          body.hostBlockersAcknowledged,
          'hostBlockersAcknowledged',
        );

        const input: CreatePlanInput = {
          reportId,
          targetDshVersion,
          actions,
          ...(profile !== undefined ? { profile } : {}),
          ...(createSnapshot !== undefined ? { createSnapshot } : {}),
          ...(autoRollback !== undefined ? { autoRollback } : {}),
          ...(hostBlockersAcknowledged !== undefined ? { hostBlockersAcknowledged } : {}),
        };

        const plan = await tx.createPlan(input);
        return jsonOk(201, plan);
      }),
    },

    // 10. POST /dsh-update-helper/api/apply
    {
      method: 'POST',
      path: API_ROUTES.APPLY,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const tx = requireTx(deps.tx);
        const body = parseBodyObject(req.body, false);

        if (typeof body.planId !== 'string') {
          throw new HttpApiError(400, 'INVALID_IDENTIFIER', 'planId must be a string.');
        }
        const planId = validateSafeIdentifier(body.planId, 'planId');
        const autoRollback = parseOptionalBoolean(body.autoRollback, 'autoRollback');
        const waitPid = parseOptionalPid(body.waitPid);

        const plan = await tx.loadPlan(planId);
        if (!plan) {
          throw new HttpApiError(404, 'PLAN_NOT_FOUND', `Upgrade plan not found: ${planId}`);
        }

        const input: ApplyPlanInput = {
          planId,
          ...(autoRollback !== undefined ? { autoRollback } : {}),
          ...(waitPid !== undefined ? { waitPid } : {}),
          approvedByUser: true,
        };

        const executionState = await tx.applyPlan(input);
        state.invalidateReports(plan.profile);
        return jsonOk(200, executionState);
      }),
    },

    // 11. GET /dsh-update-helper/api/execution-state
    {
      method: 'GET',
      path: API_ROUTES.EXECUTION_STATE,
      auth: 'required',
      handler: wrapRouteHandler(deps, async () => {
        const tx = requireTx(deps.tx);
        const executionState = await tx.getExecutionState();
        return jsonOk(200, { executionState });
      }),
    },
  ];
}

function invokeDisposable(disposable: unknown): void {
  if (typeof disposable === 'function') {
    (disposable as () => void)();
  } else if (
    disposable &&
    typeof disposable === 'object' &&
    'dispose' in disposable &&
    typeof (disposable as { dispose?: unknown }).dispose === 'function'
  ) {
    (disposable as { dispose: () => void }).dispose();
  }
}

/**
 * Registers all 11 Host HTTP API routes on a DSH webserver service and returns a teardown handle.
 */
export function registerHostHttpApi(
  webserver: DshWebServerLike,
  deps: HostHttpApiDependencies,
): () => void {
  const registerFn =
    typeof webserver.registerRoute === 'function'
      ? webserver.registerRoute.bind(webserver)
      : typeof webserver.addRoute === 'function'
        ? webserver.addRoute.bind(webserver)
        : null;

  if (!registerFn) {
    deps.logger?.warn(
      '[dsh-update-helper/httpApi] Webserver service exposes neither registerRoute nor addRoute.',
    );
    return () => undefined;
  }

  const routes = createHostHttpRoutes(deps);
  const disposables: unknown[] = [];

  for (const route of routes) {
    const handle: unknown = registerFn(route);
    if (handle !== undefined && handle !== null) {
      disposables.push(handle as DshDisposable);
    }
  }

  let disposed = false;
  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    while (disposables.length > 0) {
      const handle = disposables.pop();
      try {
        invokeDisposable(handle);
      } catch {
        // Ignore teardown errors during unload.
      }
    }
  };
}

/**
 * Dispatches an incoming HTTP request against the registered route table, returning a structured
 * `404 ROUTE_NOT_FOUND` (after same-origin check) when no route matches.
 */
export async function dispatchHostHttpRequest(
  routes: readonly DshWebRouteDefinition[],
  req: DshHttpRequestLike,
  options?: { readonly allowedOrigins?: readonly string[] },
): Promise<DshHttpResponseLike> {
  const normalizedMethod = (req.method || 'GET').toUpperCase();
  const rawPath = req.path.split('?', 1)[0] ?? req.path;

  const matched = routes.find(
    (route) => route.method === normalizedMethod && route.path === rawPath,
  );
  if (matched) {
    return await matched.handler(req);
  }

  try {
    assertSameOriginRequest(req, options?.allowedOrigins);
  } catch (error) {
    return mapErrorToResponse(error);
  }

  return jsonError(
    404,
    'ROUTE_NOT_FOUND',
    `Unknown endpoint: ${normalizedMethod} ${sanitizeErrorMessage(rawPath)}`,
  );
}
