import semver from 'semver';
import {
  API_BASE_PATH,
  API_ROUTES,
  type ApiErrorResponse,
  type ApplyPlanInput,
  type CreatePlanInput,
  type DshConnectionLike,
  type DshConnectionRejectionLike,
  type DshDisposable,
  type DshHostContextLike,
  type DshHttpRequestLike,
  type DshHttpResponseLike,
  type DshLoggerLike,
  type DshNodeHttpRequestLike,
  type DshNodeHttpResponseLike,
  type DshWebRouteDefinition,
  type DshWebServerLike,
  type PluginUpdateItemDto,
  type PreflightOptions,
  type PreflightService,
  type QuarantineRestoreUpgradeTarget,
  type RestoreQuarantinedInput,
  type RestoreQuarantinedResult,
  type RollbackInput,
  type StatusResponseDto,
  type TransactionService,
  type UpdatePluginsInput,
  safeGetOptionalService,
} from '../core/contracts.js';
import type {
  DshReleaseChannel,
  FailedPluginOutcome,
  PreflightReport,
  ReleaseInfo,
  UpdatePluginsResult,
  UpgradePlanPluginAction,
  UpgradePluginDecision,
  UpgradeTargetInfo,
} from '../core/types.js';
import {
  CONTROL_CHARS_RE,
  SecurityValidationError,
  sanitizeErrorMessage,
  sanitizeHttpsUrl,
  validateGitHubPluginSpec,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/validators.js';

export { sanitizeErrorMessage };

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
  'PENDING_PLAN_NOT_FOUND',
  'SNAPSHOT_NOT_FOUND',
  'REPORT_NOT_FOUND',
  'PLUGIN_NOT_FOUND',
]);
const FORBIDDEN_ORIGIN_PROTOCOLS = new Set(['file:', 'javascript:', 'data:', 'blob:', 'about:']);
const ELECTRON_APP_PROTOCOLS = new Set(['dsh-app:', 'app:']);
const ELECTRON_VIRTUAL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const CUSTOM_ORIGIN_PROTOCOL_RE = /^[a-z][a-z0-9+.-]*:$/;
const CORDIS_MISSING_INJECT_RE = /cannot get property "[^"]+" without inject/i;

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_JSON_DEPTH = 16;
export const MAX_JSON_NODES = 2_000;
export const DEFAULT_BODY_READ_TIMEOUT_MS = 15_000;

const MAX_NOTE_LENGTH = 500;
const MAX_REASON_LENGTH = 500;
const MAX_BATCH_ITEMS = 200;
const MAX_PLUGIN_UPDATE_ITEMS = 50;
const MAX_PLAN_ACTIONS = 500;
const MAX_ROUTE_DISPLAY_LENGTH = 120;

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const admittedPeerRequests = new WeakSet<DshHttpRequestLike>();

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
        for (const [id, report] of reportsById.entries()) {
          if (report.env.activeProfile === profile) {
            reportsById.delete(id);
          }
        }
        if (latestOverall?.env.activeProfile === profile) {
          latestOverall = null;
        }
        return;
      }
      reportsById.clear();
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
  readonly trustedHosts?: readonly string[];
  readonly hostContext?: DshHostContextLike;
  readonly connectionContext?: DshHostContextLike | (() => DshHostContextLike | undefined);
  readonly bodyReadTimeoutMs?: number;
}

/**
 * Validates an optional external URL, keeping only safe `https://` links without credentials.
 */
export function safeOptionalHttpsUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  try {
    return sanitizeHttpsUrl(rawUrl);
  } catch {
    return undefined;
  }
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
  const safeReleaseNotesUrl = safeOptionalHttpsUrl(release.releaseNotesUrl);

  return {
    currentVersion,
    targetVersion: release.version,
    channel: release.channel,
    isUpToDate,
    isDowngrade,
    publishedAt: release.publishedAt,
    ...(safeReleaseNotesUrl !== undefined ? { releaseNotesUrl: safeReleaseNotesUrl } : {}),
    breakingChangesCount: release.breakingChangesCount ?? release.breakingHighlights?.length ?? 0,
    offlineDegraded: release.offlineDegraded,
    lastCheckedAt: release.checkedAt,
  };
}

interface ParsedOrigin {
  readonly origin: string;
  readonly protocol: string;
  readonly host: string;
  readonly isHttp: boolean;
}

function getHeaderValues(
  headers: Readonly<Record<string, string | string[] | undefined>> | undefined,
  name: string,
): { readonly present: boolean; readonly values: readonly string[] } {
  if (!headers) {
    return { present: false, values: [] };
  }
  const target = name.toLowerCase();
  let present = false;
  const values: string[] = [];

  for (const [key, rawValue] of Object.entries(headers)) {
    if (key.toLowerCase() !== target || rawValue === undefined) {
      continue;
    }
    present = true;
    if (Array.isArray(rawValue)) {
      for (const entry of rawValue) {
        values.push(entry);
      }
    } else {
      values.push(rawValue);
    }
  }
  return { present, values };
}

function getSingleSecurityHeader(
  headers: Readonly<Record<string, string | string[] | undefined>> | undefined,
  name: string,
  errorStatus: 400 | 403 = 403,
): string | undefined {
  const { present, values } = getHeaderValues(headers, name);
  if (!present) {
    return undefined;
  }
  if (values.length !== 1) {
    throw new HttpApiError(
      errorStatus,
      errorStatus === 403 ? 'CROSS_ORIGIN_FORBIDDEN' : 'INVALID_REQUEST',
      `Header '${name}' must have a single value.`,
    );
  }
  return values[0];
}

function normalizeHostForProtocol(rawHost: string, protocol: string): string | null {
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

/**
 * Strictly parses an Origin header value (or configured allowedOrigin entry).
 * Rejects `Origin: null`, `file://` and dangerous schemes, paths, trailing slashes,
 * query strings, fragments, and embedded credentials.
 */
function parseOriginHeader(
  rawUrl: string,
  options: { readonly allowCustomProtocol: boolean },
): ParsedOrigin | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'null' || CONTROL_CHARS_RE.test(trimmed)) {
    return null;
  }
  // Reject trailing slash, path segments, query, or hash in Origin values.
  if (trimmed.endsWith('/') || trimmed.includes('?') || trimmed.includes('#')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (FORBIDDEN_ORIGIN_PROTOCOLS.has(protocol)) {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    return null;
  }

  const isHttp = protocol === 'http:' || protocol === 'https:';
  if (!isHttp) {
    if (!options.allowCustomProtocol || !CUSTOM_ORIGIN_PROTOCOL_RE.test(protocol)) {
      return null;
    }
    if (!parsed.host || !trimmed.toLowerCase().startsWith(`${protocol}//`)) {
      return null;
    }
    const normalizedCustom = `${protocol}//${parsed.host.toLowerCase()}`;
    if (trimmed.toLowerCase() !== normalizedCustom) {
      return null;
    }
    return {
      origin: normalizedCustom,
      protocol,
      host: parsed.host.toLowerCase(),
      isHttp: false,
    };
  }

  // For http/https, verify there are no extra segments/trailing slashes after authority.
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd === -1) {
    return null;
  }
  const authorityPart = trimmed.slice(schemeEnd + 3);
  if (authorityPart.includes('/') || authorityPart.includes('\\')) {
    return null;
  }

  return {
    origin: parsed.origin.toLowerCase(),
    protocol,
    host: parsed.host.toLowerCase(),
    isHttp: true,
  };
}

function parseRefererOrigin(
  rawUrl: string,
  options: { readonly allowCustomProtocol: boolean },
): ParsedOrigin | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || CONTROL_CHARS_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (FORBIDDEN_ORIGIN_PROTOCOLS.has(protocol)) {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  const isHttp = protocol === 'http:' || protocol === 'https:';
  if (!isHttp) {
    if (!options.allowCustomProtocol || !CUSTOM_ORIGIN_PROTOCOL_RE.test(protocol) || !parsed.host) {
      return null;
    }
    return {
      origin: `${protocol}//${parsed.host.toLowerCase()}`,
      protocol,
      host: parsed.host.toLowerCase(),
      isHttp: false,
    };
  }
  return {
    origin: parsed.origin.toLowerCase(),
    protocol,
    host: parsed.host.toLowerCase(),
    isHttp: true,
  };
}

function isBuiltInElectronOrigin(rawValue: string): boolean {
  const lower = rawValue.trim().toLowerCase();
  return lower.startsWith('dsh-app://') || lower.startsWith('app://');
}

function isElectronVirtualHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) {
    return false;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  return trimmed.length > 0 && ELECTRON_VIRTUAL_HOST_RE.test(trimmed);
}

function matchesElectronSameOrigin(parsed: ParsedOrigin, hostHeader: string | undefined): boolean {
  if (parsed.isHttp || !ELECTRON_APP_PROTOCOLS.has(parsed.protocol) || !hostHeader) {
    return false;
  }
  const trimmedHost = hostHeader.trim().toLowerCase();
  return ELECTRON_VIRTUAL_HOST_RE.test(trimmedHost) && parsed.host === trimmedHost;
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) {
    return false;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed === '::1') {
    return true;
  }
  const normalizedHost = normalizeHostForProtocol(trimmed, 'http:');
  if (!normalizedHost) {
    return false;
  }
  try {
    const hostname = new URL(`http://${normalizedHost}`).hostname.toLowerCase();
    return LOOPBACK_HOSTNAMES.has(hostname);
  } catch {
    return false;
  }
}

function matchesHostHeader(parsed: ParsedOrigin, hostHeader: string | undefined): boolean {
  if (!parsed.isHttp || !hostHeader) {
    return false;
  }
  const expectedHost = normalizeHostForProtocol(hostHeader, parsed.protocol);
  return expectedHost !== null && expectedHost === parsed.host;
}

function matchesLoopbackHost(parsed: ParsedOrigin, hostHeader: string | undefined): boolean {
  if (!parsed.isHttp || !hostHeader) {
    return false;
  }
  const expectedHost = normalizeHostForProtocol(hostHeader, parsed.protocol);
  if (!expectedHost) {
    return false;
  }
  try {
    const originUrl = new URL(parsed.origin);
    const hostUrl = new URL(`${parsed.protocol}//${expectedHost}`);
    const originName = originUrl.hostname.toLowerCase();
    const hostName = hostUrl.hostname.toLowerCase();
    if (!LOOPBACK_HOSTNAMES.has(originName) || !LOOPBACK_HOSTNAMES.has(hostName)) {
      return false;
    }
    return originUrl.port === hostUrl.port;
  } catch {
    return false;
  }
}

function normalizeTrustedHosts(trustedHosts?: readonly string[]): ReadonlySet<string> {
  const normalized = new Set<string>();
  if (!trustedHosts) {
    return normalized;
  }
  for (const raw of trustedHosts) {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed.length === 0 || CONTROL_CHARS_RE.test(trimmed) || /[\s/@?#\\]/.test(trimmed)) {
      continue;
    }
    normalized.add(trimmed);
  }
  return normalized;
}

function matchesTrustedHosts(parsed: ParsedOrigin, trustedHosts: ReadonlySet<string>): boolean {
  if (!parsed.isHttp || trustedHosts.size === 0) {
    return false;
  }
  if (trustedHosts.has(parsed.host)) {
    return true;
  }
  try {
    const hostname = new URL(parsed.origin).hostname.toLowerCase();
    return trustedHosts.has(hostname);
  } catch {
    return false;
  }
}

export interface SameOriginOptions {
  readonly trustedHosts?: readonly string[];
  readonly admittedPeer?: boolean;
}

/**
 * Enforces strict same-origin & anti-CSRF checks on every Host HTTP API request.
 * Evaluates explicit `allowedOrigins` and Electron `dsh-app://` / `app://` origins before falling
 * back to strict `Sec-Fetch-Site` + `Host` / loopback / `trustedHosts` matching.
 */
export function assertSameOriginRequest(
  req: DshHttpRequestLike,
  allowedOrigins?: readonly string[],
  options?: SameOriginOptions,
): void {
  const normalizedAllowed = new Set<string>();
  if (allowedOrigins) {
    for (const candidate of allowedOrigins) {
      const parsed = parseOriginHeader(candidate, { allowCustomProtocol: true });
      if (parsed) {
        normalizedAllowed.add(parsed.origin);
      }
    }
  }
  const hasAllowedOrigins = normalizedAllowed.size > 0;
  const normalizedTrustedHosts = normalizeTrustedHosts(options?.trustedHosts);

  const method = (req.method || 'GET').toUpperCase();
  const isStateChanging = method !== 'GET' && method !== 'HEAD';

  const hostHeader = getSingleSecurityHeader(req.headers, 'host', 400);
  const originHeader = getSingleSecurityHeader(req.headers, 'origin', 403);
  const refererHeader = getSingleSecurityHeader(req.headers, 'referer', 403);
  const secFetchSite = getSingleSecurityHeader(req.headers, 'sec-fetch-site', 403)
    ?.trim()
    .toLowerCase();
  const secFetchMode = getSingleSecurityHeader(req.headers, 'sec-fetch-mode', 403)
    ?.trim()
    .toLowerCase();
  const rawContentTypeHeader = getSingleSecurityHeader(req.headers, 'content-type', 400);
  const rawContentType = rawContentTypeHeader?.split(';', 1)[0]?.trim().toLowerCase();

  if (isStateChanging && secFetchMode === 'no-cors') {
    throw new HttpApiError(
      403,
      'CROSS_ORIGIN_FORBIDDEN',
      'no-cors state-changing requests are forbidden.',
    );
  }

  const isLoopbackDeployment = isLoopbackHostHeader(hostHeader);
  const isElectronVirtualHost = isElectronVirtualHostHeader(hostHeader);

  let matchedExplicitAllowedOrigin = false;
  let verifiedOriginOrReferer = false;

  if (originHeader !== undefined) {
    const parsedOrigin = parseOriginHeader(originHeader, {
      allowCustomProtocol:
        hasAllowedOrigins ||
        ((isLoopbackDeployment || isElectronVirtualHost) && isBuiltInElectronOrigin(originHeader)),
    });
    if (!parsedOrigin) {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'Request Origin header is invalid or forbidden.',
      );
    }
    if (
      normalizedAllowed.has(parsedOrigin.origin) ||
      (isLoopbackDeployment && ELECTRON_APP_PROTOCOLS.has(parsedOrigin.protocol))
    ) {
      matchedExplicitAllowedOrigin = true;
      verifiedOriginOrReferer = true;
    } else if (
      matchesHostHeader(parsedOrigin, hostHeader) ||
      matchesLoopbackHost(parsedOrigin, hostHeader) ||
      matchesElectronSameOrigin(parsedOrigin, hostHeader) ||
      matchesTrustedHosts(parsedOrigin, normalizedTrustedHosts)
    ) {
      verifiedOriginOrReferer = true;
    } else {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'Request Origin header does not match the host origin.',
      );
    }
  } else if (refererHeader !== undefined) {
    const parsedReferer = parseRefererOrigin(refererHeader, {
      allowCustomProtocol:
        hasAllowedOrigins ||
        ((isLoopbackDeployment || isElectronVirtualHost) && isBuiltInElectronOrigin(refererHeader)),
    });
    if (!parsedReferer) {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'Request Referer header is invalid or forbidden.',
      );
    }
    if (
      normalizedAllowed.has(parsedReferer.origin) ||
      (isLoopbackDeployment && ELECTRON_APP_PROTOCOLS.has(parsedReferer.protocol))
    ) {
      matchedExplicitAllowedOrigin = true;
      verifiedOriginOrReferer = true;
    } else if (
      matchesHostHeader(parsedReferer, hostHeader) ||
      matchesLoopbackHost(parsedReferer, hostHeader) ||
      matchesElectronSameOrigin(parsedReferer, hostHeader) ||
      matchesTrustedHosts(parsedReferer, normalizedTrustedHosts)
    ) {
      verifiedOriginOrReferer = true;
    } else {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'Request Referer header does not match the host origin.',
      );
    }
  }

  // Only bypass strict Sec-Fetch-Site when Origin/Referer explicitly matched `allowedOrigins`.
  if (!matchedExplicitAllowedOrigin) {
    if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'Cross-site requests are forbidden on this endpoint.',
      );
    }
  }

  // Real Electron Desktop `forwardWebRequest` strips `origin` and `sec-fetch-site` when forwarding
  // `dsh-app://app/*` requests to local `127.0.0.1:<port>`. Allow header-stripped mutations ONLY
  // when already admitted by `webServer` (`auth: 'required'`), bound to a loopback Host, free of
  // cross-site fetch metadata, and NOT using a simple-CSRF form media type.
  const isAdmittedLoopbackProxyMutation =
    isStateChanging &&
    options?.admittedPeer === true &&
    isLoopbackDeployment &&
    originHeader === undefined &&
    refererHeader === undefined &&
    (secFetchSite === undefined || secFetchSite === 'same-origin' || secFetchSite === 'none') &&
    (rawContentType === undefined || !SIMPLE_CSRF_CONTENT_TYPES.has(rawContentType));

  const verifiedSameOrigin =
    verifiedOriginOrReferer || secFetchSite === 'same-origin' || isAdmittedLoopbackProxyMutation;

  if (isStateChanging) {
    if (!verifiedSameOrigin) {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'State-changing requests must include a same-origin Origin, Referer, or Sec-Fetch-Site header.',
      );
    }
    const { values: xrwValues } = getHeaderValues(req.headers, 'x-requested-with');
    if (
      rawContentType !== undefined &&
      SIMPLE_CSRF_CONTENT_TYPES.has(rawContentType) &&
      secFetchSite !== 'same-origin' &&
      !matchedExplicitAllowedOrigin &&
      xrwValues.length === 0
    ) {
      throw new HttpApiError(
        403,
        'CROSS_ORIGIN_FORBIDDEN',
        'Simple form content types are forbidden without explicit same-origin CSRF headers.',
      );
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateJsonStructure(
  value: unknown,
  depth: number,
  budget: { nodes: number; approxBytes: number },
): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new HttpApiError(
      400,
      'INVALID_REQUEST',
      `Request payload exceeds maximum nesting depth of ${MAX_JSON_DEPTH}.`,
    );
  }
  budget.nodes += 1;
  if (budget.nodes > MAX_JSON_NODES) {
    throw new HttpApiError(
      413,
      'PAYLOAD_TOO_LARGE',
      `Request payload exceeds maximum JSON node limit of ${MAX_JSON_NODES}.`,
    );
  }

  if (typeof value === 'string') {
    budget.approxBytes += Buffer.byteLength(value, 'utf8');
    if (budget.approxBytes > MAX_BODY_BYTES) {
      throw new HttpApiError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request payload exceeds maximum size of ${MAX_BODY_BYTES} bytes.`,
      );
    }
    return;
  }

  if (value === null || typeof value !== 'object') {
    budget.approxBytes += 8;
    if (budget.approxBytes > MAX_BODY_BYTES) {
      throw new HttpApiError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request payload exceeds maximum size of ${MAX_BODY_BYTES} bytes.`,
      );
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      validateJsonStructure(item, depth + 1, budget);
    }
    return;
  }

  if (!isPlainObject(value)) {
    throw new HttpApiError(
      400,
      'INVALID_REQUEST',
      'Request payload must contain plain JSON values.',
    );
  }

  for (const key of Object.keys(value)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key.toLowerCase())) {
      throw new HttpApiError(
        400,
        'INVALID_REQUEST',
        `Request payload contains forbidden key: ${JSON.stringify(key)}`,
      );
    }
    budget.approxBytes += Buffer.byteLength(key, 'utf8') + 4;
    if (budget.approxBytes > MAX_BODY_BYTES) {
      throw new HttpApiError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request payload exceeds maximum size of ${MAX_BODY_BYTES} bytes.`,
      );
    }
    validateJsonStructure(value[key], depth + 1, budget);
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

  if (Buffer.isBuffer(parsed) || parsed instanceof Uint8Array) {
    if (parsed.byteLength === 0) {
      if (allowEmpty) {
        return {};
      }
      throw new HttpApiError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.');
    }
    if (parsed.byteLength > MAX_BODY_BYTES) {
      throw new HttpApiError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes.`,
      );
    }
    let decoded: string;
    try {
      decoded = UTF8_FATAL_DECODER.decode(parsed);
    } catch {
      throw new HttpApiError(400, 'INVALID_REQUEST', 'Request body is not valid UTF-8.');
    }
    if (decoded.trim().length === 0) {
      if (allowEmpty) {
        return {};
      }
      throw new HttpApiError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.');
    }
    try {
      parsed = JSON.parse(decoded) as unknown;
    } catch {
      throw new HttpApiError(400, 'INVALID_JSON', 'Request body is not valid JSON.');
    }
  } else if (typeof parsed === 'string') {
    if (Buffer.byteLength(parsed, 'utf8') > MAX_BODY_BYTES) {
      throw new HttpApiError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes.`,
      );
    }
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      throw new HttpApiError(400, 'INVALID_JSON', 'Request body is not valid JSON.');
    }
  }

  if (!isPlainObject(parsed)) {
    throw new HttpApiError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.');
  }

  validateJsonStructure(parsed, 0, { nodes: 0, approxBytes: 0 });
  return parsed;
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
    if (!isPlainObject(entry)) {
      throw new HttpApiError(400, 'INVALID_REQUEST', `actions[${idx}] must be an object.`);
    }
    const id = parsePluginEntryId(entry.id);
    if (typeof entry.packageName !== 'string') {
      throw new HttpApiError(
        400,
        'INVALID_NPM_PACKAGE_NAME',
        `actions[${idx}].packageName must be a string.`,
      );
    }
    const packageName = validateNpmPackageName(entry.packageName);
    if (
      typeof entry.action !== 'string' ||
      !VALID_PLUGIN_DECISIONS.has(entry.action as UpgradePluginDecision)
    ) {
      throw new HttpApiError(
        400,
        'INVALID_REQUEST',
        `actions[${idx}].action must be one of: keep, co-upgrade, quarantine, skip-pinned.`,
      );
    }
    if (typeof entry.currentVersion !== 'string') {
      throw new HttpApiError(
        400,
        'INVALID_SEMVER_VERSION',
        `actions[${idx}].currentVersion must be a SemVer string.`,
      );
    }
    const currentVersion = validateSemverVersion(entry.currentVersion);
    let source: 'npm' | 'github' | undefined;
    if (entry.source !== undefined) {
      if (
        typeof entry.source !== 'string' ||
        !VALID_CO_UPGRADE_SOURCES.has(entry.source as 'npm' | 'github')
      ) {
        throw new HttpApiError(
          400,
          'INVALID_REQUEST',
          `actions[${idx}].source must be 'npm' or 'github'.`,
        );
      }
      source = entry.source as 'npm' | 'github';
    }
    let targetVersion: string | undefined;
    if (entry.targetVersion !== undefined) {
      if (typeof entry.targetVersion !== 'string') {
        throw new HttpApiError(
          400,
          'INVALID_SEMVER_VERSION',
          `actions[${idx}].targetVersion must be a SemVer string${source === 'github' ? ' or github:owner/repo#ref spec' : ''}.`,
        );
      }
      targetVersion =
        source === 'github' && entry.targetVersion.startsWith('github:')
          ? validateGitHubPluginSpec(entry.targetVersion)
          : validateSemverVersion(entry.targetVersion);
    }
    const reason = parseOptionalBoundedText(
      entry.reason,
      `actions[${idx}].reason`,
      MAX_REASON_LENGTH,
    );

    return {
      id,
      packageName,
      action: entry.action as UpgradePluginDecision,
      currentVersion,
      ...(targetVersion !== undefined ? { targetVersion } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  });
}

function getQueryParam(req: DshHttpRequestLike, key: string): string | undefined {
  if (req.query && Object.prototype.hasOwnProperty.call(req.query, key)) {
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

interface ErrorLogContext {
  readonly method?: string;
  readonly path?: string;
}

/**
 * Strictly maps errors using structured error types and explicit domain error codes.
 * Downstream error messages are logged server-side only; clients receive static safe messages.
 */
function mapErrorToResponse(
  error: unknown,
  logger?: DshLoggerLike,
  context?: ErrorLogContext,
): DshHttpResponseLike {
  if (error instanceof HttpApiError) {
    return jsonError(error.status, error.code, sanitizeErrorMessage(error.message), error.details);
  }
  if (error instanceof SecurityValidationError) {
    return jsonError(400, error.code, sanitizeErrorMessage(error.message));
  }

  const errObj = error as {
    readonly name?: unknown;
    readonly code?: unknown;
    readonly status?: unknown;
    readonly statusCode?: unknown;
    readonly message?: unknown;
    readonly stack?: unknown;
  } | null;

  const rawName =
    typeof errObj?.name === 'string' && errObj.name.length > 0 ? errObj.name : 'Error';
  const rawCode = typeof errObj?.code === 'string' ? errObj.code.toUpperCase() : '';
  const rawMessage = typeof errObj?.message === 'string' ? errObj.message : '';
  const rawStack = typeof errObj?.stack === 'string' ? errObj.stack : undefined;
  const routeLabel =
    context?.method || context?.path
      ? `${(context.method || 'UNKNOWN').toUpperCase()} ${sanitizeRouteDisplay(context.path || '/')}`
      : 'unknown-route';
  const numericStatus =
    typeof errObj?.status === 'number'
      ? errObj.status
      : typeof errObj?.statusCode === 'number'
        ? errObj.statusCode
        : undefined;

  if (rawCode === 'PAYLOAD_TOO_LARGE' || numericStatus === 413) {
    logger?.warn('[dsh-update-helper/httpApi] Payload too large:', routeLabel, rawMessage);
    return jsonError(413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds the allowed size limit.');
  }

  if (rawCode === 'INVALID_PLAN_ACTION') {
    logger?.warn('[dsh-update-helper/httpApi] Invalid plan action:', routeLabel, rawMessage);
    return jsonError(
      400,
      'INVALID_PLAN_ACTION',
      sanitizeErrorMessage(rawMessage) || 'Invalid upgrade plan action.',
    );
  }

  if (rawCode === 'HOST_BLOCKERS_NOT_ACKNOWLEDGED') {
    logger?.warn(
      '[dsh-update-helper/httpApi] Host blockers not acknowledged:',
      routeLabel,
      rawMessage,
    );
    return jsonError(
      409,
      'HOST_BLOCKERS_NOT_ACKNOWLEDGED',
      'Upgrade plan has unacknowledged host safety blockers and cannot be applied.',
    );
  }

  if (rawCode === 'USER_APPROVAL_REQUIRED') {
    logger?.warn('[dsh-update-helper/httpApi] User approval required:', routeLabel, rawMessage);
    return jsonError(
      403,
      'USER_APPROVAL_REQUIRED',
      'Explicit user approval is required to execute this operation.',
    );
  }

  if (rawCode === 'DESKTOP_HOST_BINARY_FORBIDDEN') {
    logger?.warn(
      '[dsh-update-helper/httpApi] Desktop host binary forbidden:',
      routeLabel,
      rawMessage,
    );
    return jsonError(
      409,
      'DESKTOP_HOST_BINARY_FORBIDDEN',
      'Modifying or rolling back the signed Electron Desktop host binary is forbidden.',
    );
  }

  if (rawCode === 'NON_SELF_UPGRADABLE_HOST') {
    logger?.warn('[dsh-update-helper/httpApi] Non-self-upgradable host:', routeLabel, rawMessage);
    return jsonError(
      409,
      'NON_SELF_UPGRADABLE_HOST',
      'Current DeepSeek Harness installation does not support automatic host binary self-upgrade.',
    );
  }

  if (rawCode === 'PLUGIN_QUARANTINED') {
    logger?.warn('[dsh-update-helper/httpApi] Plugin quarantined:', routeLabel, rawMessage);
    return jsonError(
      409,
      'PLUGIN_QUARANTINED',
      'Plugin is currently quarantined and cannot be enabled directly; restore it from quarantine or force-enable explicitly.',
    );
  }

  if (rawCode === 'INCOMPATIBLE_PLUGIN_UPDATE') {
    logger?.warn('[dsh-update-helper/httpApi] Incompatible plugin update:', routeLabel, rawMessage);
    return jsonError(
      409,
      'INCOMPATIBLE_PLUGIN_UPDATE',
      'Requested plugin update is incompatible with the current DeepSeek Harness version.',
    );
  }

  if (rawCode === 'PNPM_MINIMUM_RELEASE_AGE_VIOLATION') {
    logger?.warn(
      '[dsh-update-helper/httpApi] pnpm minimum-release-age policy blocked install:',
      routeLabel,
      rawMessage,
    );
    return jsonError(
      409,
      'PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
      sanitizeErrorMessage(rawMessage) ||
        'pnpm minimum-release-age policy blocked installation even after targeted retry.',
    );
  }

  if (rawCode === 'PENDING_PLAN_NOT_FOUND') {
    logger?.warn(
      '[dsh-update-helper/httpApi] Pending desktop plan not found:',
      routeLabel,
      rawMessage,
    );
    return jsonError(
      404,
      'PENDING_PLAN_NOT_FOUND',
      sanitizeErrorMessage(rawMessage) || 'No pending Desktop handoff plan found.',
    );
  }

  if (rawCode === 'PENDING_PLAN_NOT_CANCELLABLE') {
    logger?.warn(
      '[dsh-update-helper/httpApi] Pending desktop plan not cancellable:',
      routeLabel,
      rawMessage,
    );
    return jsonError(
      409,
      'PENDING_PLAN_NOT_CANCELLABLE',
      sanitizeErrorMessage(rawMessage) || 'Pending Desktop handoff plan cannot be cancelled.',
    );
  }

  if (rawCode === 'INVALID_PLUGIN_UPDATE_REQUEST') {
    logger?.warn(
      '[dsh-update-helper/httpApi] Invalid plugin update request:',
      routeLabel,
      rawMessage,
    );
    return jsonError(400, 'INVALID_REQUEST', 'Invalid plugin update request parameters.');
  }

  if (rawCode === 'PREFERENCES_CORRUPT') {
    logger?.warn('[dsh-update-helper/httpApi] Corrupt preferences file:', routeLabel, rawMessage);
    return jsonError(
      422,
      'PREFERENCES_CORRUPT',
      'User preferences file is corrupted and cannot be parsed safely.',
    );
  }

  if (rawCode === 'QUARANTINE_STORE_CORRUPT') {
    logger?.warn('[dsh-update-helper/httpApi] Corrupt quarantine store:', routeLabel, rawMessage);
    return jsonError(
      422,
      'QUARANTINE_STORE_CORRUPT',
      'Quarantine metadata file is corrupted and cannot be parsed safely.',
    );
  }

  if (rawCode === 'SNAPSHOT_FILE_TOO_LARGE') {
    logger?.warn('[dsh-update-helper/httpApi] Snapshot file too large:', routeLabel, rawMessage);
    return jsonError(
      422,
      'SNAPSHOT_FILE_TOO_LARGE',
      'A control-plane file exceeds the allowed snapshot file size limit.',
    );
  }

  if (rawCode === 'SNAPSHOT_TOTAL_TOO_LARGE') {
    logger?.warn('[dsh-update-helper/httpApi] Snapshot total too large:', routeLabel, rawMessage);
    return jsonError(
      422,
      'SNAPSHOT_TOTAL_TOO_LARGE',
      'Total snapshot payload exceeds the allowed size limit.',
    );
  }

  if (rawCode === 'SNAPSHOT_UNSAFE_SOURCE') {
    logger?.warn('[dsh-update-helper/httpApi] Unsafe snapshot source:', routeLabel, rawMessage);
    return jsonError(
      400,
      'SNAPSHOT_UNSAFE_SOURCE',
      'Snapshot source file was rejected because it is a symbolic link or non-regular file.',
    );
  }

  if (rawCode === 'SNAPSHOT_INTEGRITY_FAILED') {
    logger?.warn('[dsh-update-helper/httpApi] Snapshot integrity failed:', routeLabel, rawMessage);
    return jsonError(422, 'SNAPSHOT_INTEGRITY_FAILED', 'Snapshot integrity verification failed.');
  }

  if (rawCode === 'INVALID_YAML_SYNTAX') {
    logger?.warn(
      '[dsh-update-helper/httpApi] Invalid cordis.patch.yml syntax:',
      routeLabel,
      rawMessage,
    );
    return jsonError(
      422,
      'INVALID_YAML_SYNTAX',
      'cordis.patch.yml contains invalid YAML syntax and cannot be patched safely.',
    );
  }

  if (rawCode === 'UNSUPPORTED_YAML_ROOT') {
    logger?.warn(
      '[dsh-update-helper/httpApi] Unsupported cordis.patch.yml root:',
      routeLabel,
      rawMessage,
    );
    return jsonError(
      422,
      'UNSUPPORTED_YAML_ROOT',
      'cordis.patch.yml has an unsupported YAML root structure.',
    );
  }

  if (rawCode === 'SYMLINK_REJECTED' || rawCode === 'ELOOP') {
    logger?.warn('[dsh-update-helper/httpApi] Symlink rejected:', routeLabel, rawCode, rawMessage);
    return jsonError(
      400,
      'SYMLINK_REJECTED',
      'Refused to read a symbolic link where a regular control-plane file is required.',
    );
  }

  if (rawCode === 'NOT_REGULAR_FILE') {
    logger?.warn('[dsh-update-helper/httpApi] Non-regular file rejected:', routeLabel, rawMessage);
    return jsonError(
      400,
      'NOT_REGULAR_FILE',
      'Refused to read a non-regular file where a regular control-plane file is required.',
    );
  }

  if (rawCode === 'FILE_TOO_LARGE') {
    logger?.warn(
      '[dsh-update-helper/httpApi] Control-plane file too large:',
      routeLabel,
      rawMessage,
    );
    return jsonError(
      422,
      'FILE_TOO_LARGE',
      'A required control-plane file exceeds the safe size limit.',
    );
  }

  if (rawCode === 'WAIT_PID_TIMEOUT') {
    logger?.warn('[dsh-update-helper/httpApi] Host exit wait timed out:', routeLabel, rawMessage);
    return jsonError(
      503,
      'WAIT_PID_TIMEOUT',
      'Timed out waiting for the previous host process to exit.',
    );
  }

  if (rawCode === 'EACCES' || rawCode === 'EPERM') {
    logger?.error(
      '[dsh-update-helper/httpApi] Filesystem permission denied:',
      routeLabel,
      rawCode,
      rawMessage,
    );
    return jsonError(
      403,
      'FS_PERMISSION_DENIED',
      'Insufficient filesystem permissions to access the DeepSeek Harness data directory.',
    );
  }

  if (rawCode === 'EROFS') {
    logger?.error('[dsh-update-helper/httpApi] Read-only filesystem:', routeLabel, rawMessage);
    return jsonError(
      403,
      'FS_READ_ONLY',
      'The DeepSeek Harness data directory resides on a read-only filesystem.',
    );
  }

  if (rawCode === 'ENOSPC') {
    logger?.error('[dsh-update-helper/httpApi] No disk space left:', routeLabel, rawMessage);
    return jsonError(
      507,
      'FS_NO_SPACE',
      'Insufficient disk space available to complete the operation.',
    );
  }

  if (LOCK_ERROR_CODES.has(rawCode) || numericStatus === 409) {
    logger?.warn(
      '[dsh-update-helper/httpApi] Lock conflict:',
      routeLabel,
      rawCode || '409',
      rawMessage,
    );
    return jsonError(
      409,
      'LOCK_CONFLICT',
      'Another update-helper operation is currently in progress.',
    );
  }

  if (NOT_FOUND_ERROR_CODES.has(rawCode) || numericStatus === 404) {
    const code =
      rawCode === 'PLAN_NOT_FOUND' || rawCode === 'SNAPSHOT_NOT_FOUND' ? rawCode : 'NOT_FOUND';
    logger?.warn('[dsh-update-helper/httpApi] Resource not found:', routeLabel, code, rawMessage);
    return jsonError(404, code, 'The requested resource was not found.');
  }

  if (numericStatus === 403) {
    logger?.warn('[dsh-update-helper/httpApi] Forbidden:', routeLabel, rawMessage);
    return jsonError(403, 'FORBIDDEN', 'Access to this operation is forbidden.');
  }

  if (numericStatus === 400) {
    logger?.warn('[dsh-update-helper/httpApi] Bad request:', routeLabel, rawMessage);
    return jsonError(400, 'INVALID_REQUEST', 'Invalid request parameters.');
  }

  const logArgs: unknown[] = [
    '[dsh-update-helper/httpApi] Unhandled route error:',
    routeLabel,
    rawName,
    rawCode || 'INTERNAL_ERROR',
    rawMessage || String(error),
    ...(rawStack ? [rawStack] : []),
  ];
  if (logger) {
    logger.error(...logArgs);
  } else {
    console.error(...logArgs);
  }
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

function assertValidContentLength(req: DshHttpRequestLike): void {
  const raw = getSingleSecurityHeader(req.headers, 'content-length', 400);
  if (raw === undefined) {
    return;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new HttpApiError(
      400,
      'INVALID_REQUEST',
      'Content-Length header must be a non-negative integer.',
    );
  }
  const declaredBytes = Number(trimmed);
  if (!Number.isSafeInteger(declaredBytes) || declaredBytes > MAX_BODY_BYTES) {
    throw new HttpApiError(
      413,
      'PAYLOAD_TOO_LARGE',
      `Declared Content-Length exceeds maximum size of ${MAX_BODY_BYTES} bytes.`,
    );
  }
}

function wrapRouteHandler(
  deps: HostHttpApiDependencies,
  handler: (req: DshHttpRequestLike) => Promise<DshHttpResponseLike>,
): (req: DshHttpRequestLike) => Promise<DshHttpResponseLike> {
  return async (req: DshHttpRequestLike): Promise<DshHttpResponseLike> => {
    try {
      assertSameOriginRequest(req, deps.allowedOrigins, {
        trustedHosts: deps.trustedHosts,
        admittedPeer: admittedPeerRequests.has(req),
      });
      assertValidContentLength(req);
      return await handler(req);
    } catch (error) {
      return mapErrorToResponse(error, deps.logger, { method: req.method, path: req.path });
    }
  };
}

/**
 * Builds all 12 canonical Host HTTP API route definitions mounted under `/dsh-update-helper/api/*`.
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
        const forceRefreshParam = getQueryParam(req, 'forceRefresh');
        const forceRefresh = forceRefreshParam === 'true' || forceRefreshParam === '1';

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
          ...(forceRefresh ? { forceRefresh: true } : {}),
        });

        let latestReport = forceRefresh ? null : state.getLatestReport(env.activeProfile);
        if (!latestReport) {
          try {
            latestReport = await preflight.runPreflight({
              profile: env.activeProfile,
              targetDshVersion: releaseInfo.version,
              offline: releaseInfo.offlineDegraded,
              ...(forceRefresh ? { forceRefresh: true } : {}),
            });
            if (releaseInfo.offlineDegraded && latestReport.offlineDegraded === undefined) {
              latestReport = { ...latestReport, offlineDegraded: true };
            }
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

        let report = await preflight.runPreflight(options);
        if (options.offline === true && report.offlineDegraded === undefined) {
          report = { ...report, offlineDegraded: true };
        }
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

    // 5. POST /dsh-update-helper/api/plugins/update
    {
      method: 'POST',
      path: API_ROUTES.PLUGIN_UPDATE,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const tx = requireTx(deps.tx);
        if (typeof tx.updatePlugins !== 'function') {
          throw new HttpApiError(
            503,
            'SERVICE_UNAVAILABLE',
            'Standalone plugin updates are not available on the current TransactionService.',
          );
        }

        const body = parseBodyObject(req.body, false);
        const profile = parseOptionalProfile(body.profile);
        const createSnapshot = parseOptionalBoolean(body.createSnapshot, 'createSnapshot');
        const autoRollback = parseOptionalBoolean(body.autoRollback, 'autoRollback');
        const respectPinned = parseOptionalBoolean(body.respectPinned, 'respectPinned');

        if (!Array.isArray(body.plugins) || body.plugins.length === 0) {
          throw new HttpApiError(
            400,
            'INVALID_REQUEST',
            'plugins must be a non-empty array of plugin update descriptors.',
          );
        }
        if (body.plugins.length > MAX_PLUGIN_UPDATE_ITEMS) {
          throw new HttpApiError(
            400,
            'INVALID_REQUEST',
            `plugins exceeds maximum batch size of ${MAX_PLUGIN_UPDATE_ITEMS}.`,
          );
        }

        const seen = new Set<string>();
        const parsedPlugins: PluginUpdateItemDto[] = [];
        for (let idx = 0; idx < body.plugins.length; idx += 1) {
          const entry = body.plugins[idx];
          if (!isPlainObject(entry)) {
            throw new HttpApiError(400, 'INVALID_REQUEST', `plugins[${idx}] must be an object.`);
          }
          if (typeof entry.packageName !== 'string') {
            throw new HttpApiError(
              400,
              'INVALID_NPM_PACKAGE_NAME',
              `plugins[${idx}].packageName must be a string.`,
            );
          }
          const packageName = validateNpmPackageName(entry.packageName);
          let targetVersion: string | undefined;
          if (entry.targetVersion !== undefined) {
            if (typeof entry.targetVersion !== 'string') {
              throw new HttpApiError(
                400,
                'INVALID_SEMVER_VERSION',
                `plugins[${idx}].targetVersion must be a SemVer string.`,
              );
            }
            targetVersion = validateSemverVersion(entry.targetVersion);
          }
          let source: 'npm' | 'github' | undefined;
          if (entry.source !== undefined) {
            if (
              typeof entry.source !== 'string' ||
              !VALID_CO_UPGRADE_SOURCES.has(entry.source as 'npm' | 'github')
            ) {
              throw new HttpApiError(
                400,
                'INVALID_REQUEST',
                `plugins[${idx}].source must be 'npm' or 'github'.`,
              );
            }
            source = entry.source as 'npm' | 'github';
          }
          if (seen.has(packageName)) {
            continue;
          }
          seen.add(packageName);
          parsedPlugins.push({
            packageName,
            ...(targetVersion !== undefined ? { targetVersion } : {}),
            ...(source !== undefined ? { source } : {}),
          });
        }

        let resolvedProfile = profile;
        let resolvedPlugins: PluginUpdateItemDto[] = parsedPlugins;
        const preRejectedFailures: FailedPluginOutcome[] = [];
        const isBatchRequest = parsedPlugins.length > 1;

        if (deps.preflight) {
          const preflight = deps.preflight;
          resolvedProfile = profile ?? (await preflight.detectEnvironment()).activeProfile;

          let report = state.getLatestReport(resolvedProfile);
          let refreshedOnline = false;

          const runOnlineCompatibilityPreflight = async (
            targetProfile: string,
          ): Promise<PreflightReport> => {
            let freshReport: PreflightReport;
            try {
              freshReport = await preflight.runPreflight({
                profile: targetProfile,
                offline: false,
              });
              state.recordReport(freshReport);
            } catch (error) {
              deps.logger?.warn(
                '[dsh-update-helper/httpApi] Online compatibility verification failed for plugin update:',
                error instanceof Error ? error.message : String(error),
              );
              throw new HttpApiError(
                503,
                'COMPATIBILITY_CHECK_UNAVAILABLE',
                'Unable to verify upstream plugin compatibility online; refusing unverified plugin update.',
              );
            }
            if (freshReport.offlineDegraded === true) {
              throw new HttpApiError(
                503,
                'COMPATIBILITY_CHECK_UNAVAILABLE',
                'Upstream plugin compatibility could not be verified online (offline degraded); refusing unverified plugin update.',
              );
            }
            refreshedOnline = true;
            return freshReport;
          };

          if (!report || report.offlineDegraded === true) {
            report = await runOnlineCompatibilityPreflight(resolvedProfile);
          }

          let pluginByName = new Map(
            report.plugins.map((assessment) => [assessment.packageName, assessment]),
          );

          // If any requested plugin is missing from a cached report, refresh online once to
          // prevent stale-cache bypasses for newly installed plugins.
          if (
            !refreshedOnline &&
            parsedPlugins.some((item) => !pluginByName.has(item.packageName))
          ) {
            report = await runOnlineCompatibilityPreflight(resolvedProfile);
            pluginByName = new Map(
              report.plugins.map((assessment) => [assessment.packageName, assessment]),
            );
          }

          const approvedPlugins: PluginUpdateItemDto[] = [];
          const rejectOrRecord = (packageName: string, reason: string): void => {
            if (!isBatchRequest) {
              throw new HttpApiError(409, 'INCOMPATIBLE_PLUGIN_UPDATE', reason);
            }
            preRejectedFailures.push({
              packageName,
              error: sanitizeErrorMessage(reason) || reason,
            });
          };

          for (const item of parsedPlugins) {
            const assessment = pluginByName.get(item.packageName);
            if (!assessment) {
              // Unknown/uninstalled plugin after verified preflight: NEVER allow an unpinned update.
              // When targetVersion is supplied, tx.updatePlugins strictly checks profile package.json
              // membership and safely skips uninstalled packages.
              if (item.targetVersion === undefined) {
                rejectOrRecord(
                  item.packageName,
                  `Plugin ${item.packageName} is not installed in profile '${resolvedProfile}' and cannot be updated without an approved version.`,
                );
                continue;
              }
              approvedPlugins.push(item);
              continue;
            }

            const currentVersion =
              semver.valid(assessment.currentVersion) ?? assessment.currentVersion;
            const available = assessment.availableUpdate;

            if (available) {
              if (!available.compatibleWithCurrentDsh || !available.latestCompatibleVersion) {
                rejectOrRecord(
                  item.packageName,
                  available.incompatibilityReason ??
                    `Plugin ${item.packageName} has no update compatible with the current DSH version.`,
                );
                continue;
              }
              if (item.targetVersion !== undefined) {
                const isExactAllowedTarget =
                  item.targetVersion === available.latestCompatibleVersion ||
                  item.targetVersion === currentVersion;
                if (isExactAllowedTarget) {
                  approvedPlugins.push({
                    packageName: item.packageName,
                    targetVersion: item.targetVersion,
                    source: item.source ?? available.source,
                  });
                  continue;
                }

                // Smoothly promote stale UI targetVersion when strictly between currentVersion
                // and the verified latestCompatibleVersion (e.g. UI showed 1.89.2 while upstream
                // published compatible 1.89.3). Versions above latestCompatibleVersion or below
                // currentVersion remain strictly rejected. When the installed version is stable,
                // never promote prerelease targets or promote onto a prerelease candidate.
                const isCurrentStable =
                  semver.valid(currentVersion) !== null &&
                  semver.prerelease(currentVersion) === null;
                const isTargetPrerelease = semver.prerelease(item.targetVersion) !== null;
                const isLatestPrerelease =
                  semver.prerelease(available.latestCompatibleVersion) !== null;
                const canPromoteStaleUiVersion =
                  semver.valid(currentVersion) !== null &&
                  semver.valid(item.targetVersion) !== null &&
                  semver.valid(available.latestCompatibleVersion) !== null &&
                  !(isCurrentStable && (isTargetPrerelease || isLatestPrerelease)) &&
                  semver.gt(item.targetVersion, currentVersion) &&
                  semver.lt(item.targetVersion, available.latestCompatibleVersion);

                if (canPromoteStaleUiVersion) {
                  deps.logger?.info(
                    `[dsh-update-helper/httpApi] Promoting stale UI targetVersion for ${item.packageName}: ${item.targetVersion} -> ${available.latestCompatibleVersion}`,
                  );
                  approvedPlugins.push({
                    packageName: item.packageName,
                    targetVersion: available.latestCompatibleVersion,
                    source: item.source ?? available.source,
                  });
                  continue;
                }

                rejectOrRecord(
                  item.packageName,
                  `Version ${item.targetVersion} of ${item.packageName} is not an approved compatible update (allowed: ${available.latestCompatibleVersion}).`,
                );
                continue;
              }
              approvedPlugins.push({
                packageName: item.packageName,
                targetVersion: available.latestCompatibleVersion,
                source: item.source ?? available.source,
              });
              continue;
            }

            // No availableUpdate for this installed plugin: strict allowlist allows only currentVersion
            // (which tx.updatePlugins safely skips as already up-to-date); NEVER forward targetVersion: undefined.
            if (item.targetVersion !== undefined) {
              if (item.targetVersion !== currentVersion) {
                rejectOrRecord(
                  item.packageName,
                  `Version ${item.targetVersion} of ${item.packageName} is not an approved compatible update (no compatible update available above ${currentVersion}).`,
                );
                continue;
              }
              approvedPlugins.push(item);
              continue;
            }

            approvedPlugins.push({
              packageName: item.packageName,
              targetVersion: currentVersion,
              ...(item.source !== undefined ? { source: item.source } : {}),
            });
          }

          if (approvedPlugins.length === 0) {
            throw new HttpApiError(
              409,
              'INCOMPATIBLE_PLUGIN_UPDATE',
              preRejectedFailures.map((f) => `${f.packageName}: ${f.error}`).join('; ') ||
                'No approved compatible plugin updates are available.',
            );
          }

          resolvedPlugins = approvedPlugins;
        }

        const input: UpdatePluginsInput = {
          ...(resolvedProfile !== undefined ? { profile: resolvedProfile } : {}),
          plugins: resolvedPlugins,
          ...(createSnapshot !== undefined ? { createSnapshot } : {}),
          ...(autoRollback !== undefined ? { autoRollback } : {}),
          ...(respectPinned !== undefined ? { respectPinned } : {}),
          approvedByUser: true,
        };

        const rawResult = await tx.updatePlugins(input);
        let finalResult: UpdatePluginsResult = rawResult;
        if (preRejectedFailures.length > 0) {
          const mergedFailed: FailedPluginOutcome[] = [...rawResult.failed, ...preRejectedFailures];
          const preRejectSummary = preRejectedFailures
            .map((item) => `${item.packageName}: ${item.error}`)
            .join('; ');
          const mergedError = rawResult.error
            ? `${rawResult.error}; ${preRejectSummary}`
            : preRejectSummary;
          finalResult = {
            ...rawResult,
            success: rawResult.updated.length > 0,
            failed: mergedFailed,
            error: mergedError,
          };
        }

        state.invalidateReports(finalResult.profile || resolvedProfile);
        return jsonOk(200, finalResult);
      }),
    },

    // 6. POST /dsh-update-helper/api/plugins/quarantine-restore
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

        const uniqueNames = collectedNames.length > 0 ? [...new Set(collectedNames)] : undefined;
        if (uniqueNames && uniqueNames.length > MAX_BATCH_ITEMS) {
          throw new HttpApiError(
            400,
            'INVALID_REQUEST',
            `Combined package list exceeds maximum batch size of ${MAX_BATCH_ITEMS}.`,
          );
        }

        if (!all && (!uniqueNames || uniqueNames.length === 0)) {
          throw new HttpApiError(
            400,
            'INVALID_REQUEST',
            'Specify packageName, packageNames, or all: true to restore quarantined plugins.',
          );
        }

        const resolvedUpgrade = upgradeBeforeRestore ?? upgradeFirst;
        let resolvedProfile = profile;
        let resolvedPackageNames = uniqueNames;
        let resolvedAll = all;
        let upgradeTargets: Record<string, QuarantineRestoreUpgradeTarget> | undefined;
        const preRejectedFailures: Array<{ readonly packageName: string; readonly error: string }> =
          [];
        const notQuarantinedFailures: Array<{
          readonly packageName: string;
          readonly error: string;
        }> = [];

        if (resolvedUpgrade === true) {
          // [P0-1]: Fail closed whenever online compatibility verification cannot run.
          if (!deps.preflight) {
            throw new HttpApiError(
              503,
              'COMPATIBILITY_CHECK_UNAVAILABLE',
              'Preflight service is unavailable; refusing unverified upgrade before quarantine restore.',
            );
          }

          const preflight = deps.preflight;
          resolvedProfile = profile ?? (await preflight.detectEnvironment()).activeProfile;

          // [P2-4]: Check actual quarantine membership first so non-quarantined packages do not
          // falsely fail with 409 INCOMPATIBLE_PLUGIN_UPDATE.
          const quarantinedRecords = await tx.listQuarantined({ profile: resolvedProfile });
          const quarantinedSet = new Set(quarantinedRecords.map((rec) => rec.packageName));

          let targetNames: string[];
          if (all === true) {
            targetNames = quarantinedRecords.map((rec) => rec.packageName);
          } else {
            targetNames = [];
            for (const pkg of uniqueNames ?? []) {
              if (quarantinedSet.has(pkg)) {
                targetNames.push(pkg);
              } else {
                notQuarantinedFailures.push({
                  packageName: pkg,
                  error: `Plugin "${pkg}" is not currently quarantined in profile "${resolvedProfile}".`,
                });
              }
            }
          }

          if (targetNames.length === 0) {
            if (notQuarantinedFailures.length > 0) {
              return jsonOk(200, {
                restored: [],
                failed: notQuarantinedFailures,
              });
            }
          } else {
            // [P1-3]: Always verify compatibility online with a fresh preflight report before
            // upgrading and restoring quarantined plugins (never trust potentially stale cache).
            let report: PreflightReport;
            try {
              report = await preflight.runPreflight({
                profile: resolvedProfile,
                offline: false,
                forceRefresh: true,
              });
              state.recordReport(report);
            } catch (error) {
              deps.logger?.warn(
                '[dsh-update-helper/httpApi] Online compatibility verification failed for quarantine restore:',
                error instanceof Error ? error.message : String(error),
              );
              throw new HttpApiError(
                503,
                'COMPATIBILITY_CHECK_UNAVAILABLE',
                'Unable to verify upstream plugin compatibility online; refusing unverified upgrade before quarantine restore.',
              );
            }
            if (report.offlineDegraded === true) {
              throw new HttpApiError(
                503,
                'COMPATIBILITY_CHECK_UNAVAILABLE',
                'Upstream plugin compatibility could not be verified online (offline degraded); refusing unverified upgrade before quarantine restore.',
              );
            }

            const pluginByName = new Map(
              report.plugins.map((assessment) => [assessment.packageName, assessment]),
            );

            const isBatchRequest = all === true || (uniqueNames?.length ?? 0) > 1;
            const approvedNames: string[] = [];
            const resolvedTargets: Record<string, QuarantineRestoreUpgradeTarget> = {};

            for (const pkg of targetNames) {
              const assessment = pluginByName.get(pkg);
              const coCandidateForCurrentDsh =
                assessment?.coUpgradeCandidate && report.targetDshVersion === report.env.dshVersion
                  ? assessment.coUpgradeCandidate
                  : undefined;
              const available = assessment?.availableUpdate;

              if (coCandidateForCurrentDsh) {
                approvedNames.push(pkg);
                resolvedTargets[pkg] = {
                  targetVersion: validateSemverVersion(coCandidateForCurrentDsh.version),
                  source: coCandidateForCurrentDsh.source,
                  ...(coCandidateForCurrentDsh.githubSpec
                    ? { githubSpec: validateGitHubPluginSpec(coCandidateForCurrentDsh.githubSpec) }
                    : {}),
                };
                continue;
              }

              if (
                available?.compatibleWithCurrentDsh === true &&
                available.latestCompatibleVersion
              ) {
                const matchingGithubSpec =
                  available.source === 'github' &&
                  assessment?.coUpgradeCandidate?.source === 'github' &&
                  assessment.coUpgradeCandidate.version === available.latestCompatibleVersion &&
                  assessment.coUpgradeCandidate.githubSpec
                    ? validateGitHubPluginSpec(assessment.coUpgradeCandidate.githubSpec)
                    : undefined;
                approvedNames.push(pkg);
                resolvedTargets[pkg] = {
                  targetVersion: validateSemverVersion(available.latestCompatibleVersion),
                  source: available.source,
                  ...(matchingGithubSpec ? { githubSpec: matchingGithubSpec } : {}),
                };
                continue;
              }

              const reason =
                available?.incompatibilityReason ??
                `Plugin ${pkg} has no compatible update available for DSH ${report.env.dshVersion}.`;
              if (!isBatchRequest) {
                throw new HttpApiError(409, 'INCOMPATIBLE_PLUGIN_UPDATE', reason);
              }
              preRejectedFailures.push({
                packageName: pkg,
                error: sanitizeErrorMessage(reason) || reason,
              });
            }

            if (approvedNames.length === 0) {
              throw new HttpApiError(
                409,
                'INCOMPATIBLE_PLUGIN_UPDATE',
                preRejectedFailures.map((f) => `${f.packageName}: ${f.error}`).join('; ') ||
                  'No quarantined plugins have compatible updates available for the current DSH version.',
              );
            }

            resolvedPackageNames = approvedNames;
            resolvedAll = undefined;
            upgradeTargets = resolvedTargets;
          }
        }

        const input: RestoreQuarantinedInput = {
          ...(resolvedProfile !== undefined ? { profile: resolvedProfile } : {}),
          ...(resolvedPackageNames !== undefined ? { packageNames: resolvedPackageNames } : {}),
          ...(resolvedAll !== undefined ? { all: resolvedAll } : {}),
          ...(resolvedUpgrade !== undefined ? { upgradeBeforeRestore: resolvedUpgrade } : {}),
          ...(upgradeTargets !== undefined ? { upgradeTargets } : {}),
        };

        const rawResult = await tx.restoreQuarantined(input);
        const combinedFailures = [
          ...rawResult.failed,
          ...notQuarantinedFailures,
          ...preRejectedFailures,
        ];
        const finalResult: RestoreQuarantinedResult =
          combinedFailures.length > rawResult.failed.length
            ? {
                restored: rawResult.restored,
                failed: combinedFailures,
              }
            : rawResult;
        state.invalidateReports(resolvedProfile);
        return jsonOk(200, finalResult);
      }),
    },

    // 7. GET /dsh-update-helper/api/snapshots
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

    // 8. POST /dsh-update-helper/api/snapshots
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

    // 9. POST /dsh-update-helper/api/rollback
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

    // 10. POST /dsh-update-helper/api/plan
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
        const cachedReport = state.getReportById(reportId);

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
          if (!cachedReport) {
            throw new HttpApiError(
              400,
              'INVALID_SEMVER_VERSION',
              'targetDshVersion is required when reportId is not cached.',
            );
          }
          targetDshVersion = validateSemverVersion(cachedReport.targetDshVersion);
        }

        const parsedActions = parsePlanActions(body.actions);
        const cachedPluginByName = cachedReport
          ? new Map(cachedReport.plugins.map((plugin) => [plugin.packageName, plugin]))
          : null;
        const actions = parsedActions.map((action) => {
          if (
            action.action === 'co-upgrade' &&
            action.source === 'github' &&
            action.targetVersion !== undefined &&
            !action.targetVersion.startsWith('github:')
          ) {
            const candidate = cachedPluginByName?.get(action.packageName)?.coUpgradeCandidate;
            if (
              candidate?.source === 'github' &&
              candidate.version === action.targetVersion &&
              candidate.githubSpec
            ) {
              return {
                ...action,
                targetVersion: validateGitHubPluginSpec(candidate.githubSpec),
              };
            }
          }
          return action;
        });
        const createSnapshot = parseOptionalBoolean(body.createSnapshot, 'createSnapshot');
        const autoRollback = parseOptionalBoolean(body.autoRollback, 'autoRollback');
        const requestedHostBlockersAcknowledged = parseOptionalBoolean(
          body.hostBlockersAcknowledged,
          'hostBlockersAcknowledged',
        );

        const reportHasHardBlocker = cachedReport
          ? cachedReport.hasHardHostBlocker ||
            cachedReport.hostGates.some((gate) => gate.severity === 'blocker')
          : null;

        let hostBlockersAcknowledged: boolean | undefined;
        if (reportHasHardBlocker === true) {
          hostBlockersAcknowledged = requestedHostBlockersAcknowledged === true;
        } else if (reportHasHardBlocker === false) {
          hostBlockersAcknowledged = requestedHostBlockersAcknowledged === true ? true : undefined;
        } else {
          hostBlockersAcknowledged = requestedHostBlockersAcknowledged;
        }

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

    // 11. POST /dsh-update-helper/api/apply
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

        const plan = await tx.loadPlan(planId);
        if (!plan) {
          throw new HttpApiError(404, 'PLAN_NOT_FOUND', `Upgrade plan not found: ${planId}`);
        }

        const input: ApplyPlanInput = {
          planId,
          ...(autoRollback !== undefined ? { autoRollback } : {}),
          approvedByUser: true,
        };

        const executionState = await tx.applyPlan(input);
        state.invalidateReports(plan.profile);
        return jsonOk(200, executionState);
      }),
    },

    // 12. GET /dsh-update-helper/api/execution-state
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

    // 13. POST /dsh-update-helper/api/pending-plan/cancel
    {
      method: 'POST',
      path: API_ROUTES.PENDING_PLAN_CANCEL,
      auth: 'required',
      handler: wrapRouteHandler(deps, async (req) => {
        const tx = requireTx(deps.tx);
        if (typeof tx.cancelPendingDesktopHandoff !== 'function') {
          throw new HttpApiError(
            503,
            'SERVICE_UNAVAILABLE',
            'Cancelling pending Desktop handoff plans is not available on the current TransactionService.',
          );
        }
        const body = parseBodyObject(req.body, true);
        const profile = parseOptionalProfile(body.profile);
        const result = await tx.cancelPendingDesktopHandoff({
          ...(profile !== undefined ? { profile } : {}),
          approvedByUser: true,
        });
        state.invalidateReports(result.profile || profile);
        return jsonOk(200, result);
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

function disposeAll(disposables: unknown[]): void {
  while (disposables.length > 0) {
    const handle = disposables.pop();
    try {
      invokeDisposable(handle);
    } catch {
      // Ignore teardown errors during unload.
    }
  }
}

function isCordisMissingInjectError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof (error as { readonly message?: unknown }).message === 'string' &&
    CORDIS_MISSING_INJECT_RE.test((error as { readonly message: string }).message)
  );
}

function resolveHostConnection(
  hostContext: DshHostContextLike | undefined,
  connectionContext?: DshHostContextLike | (() => DshHostContextLike | undefined),
): DshConnectionLike | null {
  const scopedConnCtx =
    typeof connectionContext === 'function' ? connectionContext() : connectionContext;
  if (scopedConnCtx) {
    try {
      const directScoped = scopedConnCtx.connection;
      if (directScoped && typeof directScoped === 'object') {
        return directScoped;
      }
    } catch {
      // Fall back to safe optional lookup on scopedConnCtx.
    }
    const preferred = safeGetOptionalService<DshConnectionLike>(scopedConnCtx, 'connection', true);
    if (preferred && typeof preferred === 'object') {
      return preferred;
    }
  }
  const candidate = safeGetOptionalService<DshConnectionLike>(hostContext, 'connection', true);
  if (candidate && typeof candidate === 'object') {
    return candidate;
  }
  return null;
}

function formatConnectionRejection(rejection: unknown): DshHttpResponseLike {
  if (typeof rejection === 'string') {
    return jsonError(
      403,
      'CONNECTION_REJECTED',
      sanitizeErrorMessage(rejection) || 'Request rejected by host connection policy.',
    );
  }

  if (typeof rejection === 'object' && rejection !== null) {
    const detail = rejection as DshConnectionRejectionLike;
    const rawStatus =
      typeof detail.status === 'number'
        ? detail.status
        : typeof detail.statusCode === 'number'
          ? detail.statusCode
          : 403;
    const status =
      Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 403;
    const code =
      typeof detail.code === 'string' && detail.code.trim().length > 0
        ? detail.code.trim()
        : 'CONNECTION_REJECTED';
    const rawMsg =
      typeof detail.message === 'string' && detail.message.trim().length > 0
        ? detail.message
        : typeof detail.reason === 'string' && detail.reason.trim().length > 0
          ? detail.reason
          : 'Request rejected by host connection policy.';
    return jsonError(
      status,
      code,
      sanitizeErrorMessage(rawMsg) || 'Request rejected by host connection policy.',
    );
  }

  return jsonError(403, 'CONNECTION_REJECTED', 'Request rejected by host connection policy.');
}

async function evaluateConnectionRejection(
  hostContext: DshHostContextLike | undefined,
  nodeReq: DshNodeHttpRequestLike,
  peer: unknown,
  logger?: DshLoggerLike,
  connectionContext?: DshHostContextLike | (() => DshHostContextLike | undefined),
): Promise<DshHttpResponseLike | null> {
  const connection = resolveHostConnection(hostContext, connectionContext);
  if (!connection) {
    return null;
  }

  let rawRequestRejection: unknown;
  try {
    rawRequestRejection = connection.requestRejection;
  } catch (error) {
    if (isCordisMissingInjectError(error)) {
      logger?.warn(
        '[dsh-update-helper/httpApi] Skipping connection.requestRejection due to missing Cordis inject:',
        (error as { readonly message: string }).message,
      );
      rawRequestRejection = undefined;
    } else {
      throw error;
    }
  }

  if (rawRequestRejection !== undefined && rawRequestRejection !== null) {
    let rejection: unknown = rawRequestRejection;
    if (typeof rejection === 'function') {
      try {
        rejection = await (
          rejection as (
            this: DshConnectionLike,
            req: DshNodeHttpRequestLike,
            peer?: unknown,
          ) => unknown | Promise<unknown>
        ).call(connection, nodeReq, peer);
      } catch (error) {
        if (isCordisMissingInjectError(error)) {
          logger?.warn(
            '[dsh-update-helper/httpApi] Skipping connection.requestRejection due to missing Cordis inject:',
            (error as { readonly message: string }).message,
          );
          rejection = null;
        } else {
          throw error;
        }
      }
    }

    if (rejection !== null && rejection !== undefined && rejection !== false) {
      return formatConnectionRejection(rejection);
    }
  }

  // Real DSH `webServer` ALREADY runs authentication/admission for `auth: 'required'` routes and
  // passes `peer`. Skip re-invoking `connection.admit` to avoid redundant admission and Cordis v4
  // `cannot get property "connection.authentication" without inject` HTTP 500 errors.
  if (peer !== undefined && peer !== null) {
    return null;
  }

  let admitFn: unknown;
  try {
    admitFn = connection.admit;
  } catch (error) {
    if (isCordisMissingInjectError(error)) {
      logger?.warn(
        '[dsh-update-helper/httpApi] Skipping connection.admit due to missing Cordis inject:',
        (error as { readonly message: string }).message,
      );
      return null;
    }
    throw error;
  }

  if (typeof admitFn === 'function') {
    let admitResult: unknown;
    try {
      admitResult = await (
        admitFn as (
          this: DshConnectionLike,
          req: DshNodeHttpRequestLike,
          peer?: unknown,
        ) => unknown | Promise<unknown>
      ).call(connection, nodeReq, peer);
    } catch (error) {
      if (isCordisMissingInjectError(error)) {
        logger?.warn(
          '[dsh-update-helper/httpApi] Skipping connection.admit due to missing Cordis inject:',
          (error as { readonly message: string }).message,
        );
        return null;
      }
      throw error;
    }

    if (admitResult === false) {
      return jsonError(403, 'CONNECTION_REJECTED', 'Request rejected by host connection policy.');
    }
    if (typeof admitResult === 'object' && admitResult !== null) {
      const outcome = admitResult as { readonly ok?: unknown; readonly admitted?: unknown };
      if (outcome.ok === false || outcome.admitted === false) {
        return formatConnectionRejection(admitResult);
      }
    }
  }

  return null;
}

export function parseQueryRecord(rawSearch: string): Record<string, string | string[]> {
  const query = Object.create(null) as Record<string, string | string[]>;
  if (!rawSearch) {
    return query;
  }
  const params = new URLSearchParams(rawSearch);
  for (const [key, value] of params.entries()) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
      continue;
    }
    const existing = query[key];
    if (existing === undefined) {
      query[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      query[key] = [existing, value];
    }
  }
  return query;
}

function normalizeIncomingPathname(rawUrl: string | undefined): {
  readonly path: string;
  readonly url: string;
  readonly query: Record<string, string | string[]>;
} {
  const safeRaw = typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/';
  let pathnamePart: string;
  let searchPart = '';

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(safeRaw)) {
    try {
      const parsed = new URL(safeRaw);
      pathnamePart = parsed.pathname || '/';
      searchPart = parsed.search.startsWith('?') ? parsed.search.slice(1) : parsed.search;
    } catch {
      const qIdx = safeRaw.indexOf('?');
      pathnamePart = qIdx === -1 ? safeRaw : safeRaw.slice(0, qIdx);
      searchPart = qIdx === -1 ? '' : safeRaw.slice(qIdx + 1);
    }
  } else {
    const qIdx = safeRaw.indexOf('?');
    pathnamePart = qIdx === -1 ? safeRaw : safeRaw.slice(0, qIdx);
    searchPart = qIdx === -1 ? '' : safeRaw.slice(qIdx + 1);
  }

  let normalizedPath: string;
  if (pathnamePart === API_BASE_PATH || pathnamePart.startsWith(`${API_BASE_PATH}/`)) {
    normalizedPath = pathnamePart;
  } else if (pathnamePart.startsWith(API_BASE_PATH)) {
    normalizedPath = pathnamePart;
  } else if (pathnamePart === '' || pathnamePart === '/') {
    normalizedPath = API_BASE_PATH;
  } else if (pathnamePart.startsWith('/')) {
    normalizedPath = `${API_BASE_PATH}${pathnamePart}`;
  } else {
    normalizedPath = `${API_BASE_PATH}/${pathnamePart}`;
  }

  if (normalizedPath.length > API_BASE_PATH.length && normalizedPath.endsWith('/')) {
    normalizedPath = normalizedPath.slice(0, -1);
  }

  return {
    path: normalizedPath,
    url: searchPart ? `${normalizedPath}?${searchPart}` : normalizedPath,
    query: parseQueryRecord(searchPart),
  };
}

function detachStreamListener(
  req: DshNodeHttpRequestLike,
  event: string,
  listener: (...args: unknown[]) => void,
): void {
  if (typeof req.off === 'function') {
    req.off(event, listener);
  } else if (typeof req.removeListener === 'function') {
    req.removeListener(event, listener);
  }
}

const noopStreamErrorListener = (): void => undefined;

function readNodeHttpBody(
  req: DshNodeHttpRequestLike,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer | undefined> {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || typeof req.on !== 'function') {
    return Promise.resolve(undefined);
  }
  const hasBufferedReadableData = typeof req.readableLength === 'number' && req.readableLength > 0;
  if (req.readableEnded || (req.complete && !hasBufferedReadableData)) {
    return Promise.resolve(undefined);
  }

  return new Promise<Buffer | undefined>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      detachStreamListener(req, 'data', onData);
      detachStreamListener(req, 'end', onEnd);
      detachStreamListener(req, 'error', onError);
      detachStreamListener(req, 'aborted', onAborted);
      detachStreamListener(req, 'close', onClose);
    };

    const fail = (error: HttpApiError): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (error.status === 413 || error.status === 408) {
        try {
          req.pause?.();
        } catch {
          // Ignore pause errors on closed or half-closed request streams.
        }
        if (typeof req.once === 'function') {
          req.once('error', noopStreamErrorListener);
        } else if (typeof req.on === 'function') {
          const silentOnce = (): void => {
            detachStreamListener(req, 'error', silentOnce);
          };
          req.on('error', silentOnce);
        }
      }
      reject(error);
    };

    const onData = (chunk: unknown): void => {
      if (settled) {
        return;
      }
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : Buffer.from(String(chunk), 'utf8');

      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        fail(
          new HttpApiError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Request body exceeds maximum size of ${maxBytes} bytes.`,
          ),
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(chunks.length === 0 ? undefined : Buffer.concat(chunks, totalBytes));
    };

    const onError = (): void => {
      fail(new HttpApiError(400, 'INVALID_REQUEST', 'Failed to read request body stream.'));
    };

    const onAborted = (): void => {
      fail(new HttpApiError(400, 'INVALID_REQUEST', 'Request body stream was aborted.'));
    };

    const onClose = (): void => {
      if (!settled) {
        fail(new HttpApiError(400, 'INVALID_REQUEST', 'Request connection closed prematurely.'));
      }
    };

    const timer = setTimeout(() => {
      fail(new HttpApiError(408, 'REQUEST_TIMEOUT', 'Request body read timed out.'));
    }, timeoutMs);
    timer.unref?.();

    req.on?.('data', onData);
    req.on?.('end', onEnd);
    req.on?.('error', onError);
    req.on?.('aborted', onAborted);
    req.on?.('close', onClose);
  });
}

function writeNodeHttpJsonResponse(
  res: DshNodeHttpResponseLike,
  response: DshHttpResponseLike,
): void {
  if (res.writableEnded || res.headersSent || res.destroyed) {
    return;
  }
  const status = response.status ?? 200;
  const headers: Record<string, string> = {
    ...JSON_SECURITY_HEADERS,
    ...(response.headers ?? {}),
    ...(status === 413 || status === 408 ? { connection: 'close' } : {}),
  };
  const serialized = response.body !== undefined ? JSON.stringify(response.body) : '';

  if (typeof res.writeHead === 'function') {
    res.writeHead(status, headers);
  } else {
    res.statusCode = status;
    if (typeof res.setHeader === 'function') {
      for (const [key, value] of Object.entries(headers)) {
        res.setHeader(key, value);
      }
    }
  }
  res.end(serialized);
}

/**
 * Registers the Host HTTP API on a DSH `webServer` service and returns an idempotent teardown handle.
 * - Prefers real DSH `webServer.register({ kind: 'prefix', path: '/dsh-update-helper/api', auth: 'required', handler })`
 *   using standard Node HTTP `IncomingMessage`/`ServerResponse` streaming with strict size/timeout bounds.
 * - Falls back to `registerRoute` / `addRoute` / `route` for legacy/test webserver stubs, rolling back
 *   already-registered routes if any registration throws.
 */
export function registerHostHttpApi(
  webserver: DshWebServerLike,
  deps: HostHttpApiDependencies,
): () => void {
  const routes = createHostHttpRoutes(deps);

  if (typeof webserver.register === 'function') {
    const bodyTimeoutMs = deps.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS;
    const handle: unknown = webserver.register({
      kind: 'prefix',
      path: API_BASE_PATH,
      auth: 'required',
      handler: async (nodeReq, nodeRes, peer) => {
        try {
          const connectionRejection = await evaluateConnectionRejection(
            deps.hostContext,
            nodeReq,
            peer,
            deps.logger,
            deps.connectionContext,
          );
          if (connectionRejection) {
            writeNodeHttpJsonResponse(nodeRes, connectionRejection);
            return;
          }

          const method = (nodeReq.method || 'GET').toUpperCase();
          const normalized = normalizeIncomingPathname(nodeReq.url);
          const baseReq: DshHttpRequestLike = {
            method,
            path: normalized.path,
            url: normalized.url,
            headers: nodeReq.headers ?? {},
            query: normalized.query,
          };

          const admittedPeer = peer !== undefined && peer !== null;
          assertSameOriginRequest(baseReq, deps.allowedOrigins, {
            trustedHosts: deps.trustedHosts,
            admittedPeer,
          });
          assertValidContentLength(baseReq);

          const body = await readNodeHttpBody(nodeReq, MAX_BODY_BYTES, bodyTimeoutMs);
          const response = await dispatchHostHttpRequest(
            routes,
            body !== undefined ? { ...baseReq, body } : baseReq,
            {
              allowedOrigins: deps.allowedOrigins,
              trustedHosts: deps.trustedHosts,
              admittedPeer,
            },
          );
          writeNodeHttpJsonResponse(nodeRes, response);
        } catch (error) {
          writeNodeHttpJsonResponse(
            nodeRes,
            mapErrorToResponse(error, deps.logger, {
              method: nodeReq.method,
              path: nodeReq.url,
            }),
          );
        }
      },
    });

    const disposables: unknown[] = handle !== undefined && handle !== null ? [handle] : [];
    let disposed = false;
    return () => {
      if (disposed) {
        return;
      }
      disposed = true;
      disposeAll(disposables);
    };
  }

  const registerFn =
    typeof webserver.registerRoute === 'function'
      ? webserver.registerRoute.bind(webserver)
      : typeof webserver.addRoute === 'function'
        ? webserver.addRoute.bind(webserver)
        : typeof webserver.route === 'function'
          ? webserver.route.bind(webserver)
          : null;

  if (!registerFn) {
    deps.logger?.warn(
      '[dsh-update-helper/httpApi] Webserver service exposes none of register, registerRoute, addRoute, or route.',
    );
    return () => undefined;
  }

  const disposables: unknown[] = [];

  try {
    for (const route of routes) {
      const handle: unknown = registerFn(route);
      if (handle !== undefined && handle !== null) {
        disposables.push(handle as DshDisposable);
      }
    }
  } catch (error) {
    disposeAll(disposables);
    throw error;
  }

  let disposed = false;
  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    disposeAll(disposables);
  };
}

function sanitizeRouteDisplay(rawPath: string): string {
  const cleaned = rawPath
    .split(/\r?\n/, 1)[0]
    ?.replace(new RegExp(CONTROL_CHARS_RE.source, 'g'), '')
    .slice(0, MAX_ROUTE_DISPLAY_LENGTH);
  return cleaned || '/';
}

/**
 * Dispatches an incoming HTTP request against the registered route table, returning a structured
 * `404 ROUTE_NOT_FOUND` (after same-origin check) when no route matches.
 */
export async function dispatchHostHttpRequest(
  routes: readonly DshWebRouteDefinition[],
  req: DshHttpRequestLike,
  options?: {
    readonly allowedOrigins?: readonly string[];
    readonly trustedHosts?: readonly string[];
    readonly admittedPeer?: boolean;
  },
): Promise<DshHttpResponseLike> {
  const normalizedMethod = (req.method || 'GET').toUpperCase();
  let rawPath = req.path.split('?', 1)[0] ?? req.path;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath)) {
    try {
      rawPath = new URL(rawPath).pathname;
    } catch {
      // Keep rawPath for 404 reporting.
    }
  }

  const matched = routes.find(
    (route) => route.method === normalizedMethod && route.path === rawPath,
  );
  if (matched) {
    if (options?.admittedPeer === true) {
      admittedPeerRequests.add(req);
      try {
        return await matched.handler(req);
      } finally {
        admittedPeerRequests.delete(req);
      }
    }
    return await matched.handler(req);
  }

  try {
    assertSameOriginRequest(req, options?.allowedOrigins, {
      trustedHosts: options?.trustedHosts,
      admittedPeer: options?.admittedPeer,
    });
  } catch (error) {
    return mapErrorToResponse(error, undefined, { method: normalizedMethod, path: rawPath });
  }

  return jsonError(
    404,
    'ROUTE_NOT_FOUND',
    `Unknown endpoint: ${normalizedMethod} ${sanitizeRouteDisplay(rawPath)}`,
  );
}
