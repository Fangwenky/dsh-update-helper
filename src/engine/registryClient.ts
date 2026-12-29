import semver from 'semver';
import type {
  DshReleaseChannel,
  PluginCoUpgradeCandidate,
  PluginSourceKind,
  PluginUpdateInfo,
  ReleaseInfo,
} from '../core/types.js';
import {
  CONTROL_CHARS_RE,
  SecurityValidationError,
  sanitizeHttpsUrl,
  validateGitHubPluginSpec,
  validateNpmPackageName,
  validateSemverVersion,
} from '../core/validators.js';
import {
  type PluginPackageManifestLike,
  type SemverCompatibilityResult,
  evaluatePluginCompatibility,
} from './semverCompat.js';

export const DEFAULT_NPM_REGISTRY_URL = 'https://registry.npmjs.org';
export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com';
export const DEFAULT_GITHUB_RAW_BASE_URL = 'https://raw.githubusercontent.com';
export const DSH_HOST_PACKAGE_NAME = '@deepseek-ai/dsh';
export const MAX_REGISTRY_CONCURRENCY = 6;
export const MAX_NPM_PACKUMENT_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_SMALL_JSON_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_REDIRECT_HOPS = 3;
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_PACKUMENT_CACHE_ENTRIES = 256;

const GITHUB_REF_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CORE_SHADOW_PACKAGES_RE =
  /^@deepseek-ai\/(?:dsh|dsh-storage-domain|dsh-agent|dsh-core|cordis|dsh-host-.+|dsh-client-.+)$/;

export interface FetchHeadersLike {
  get(name: string): string | null;
}

export interface FetchBodyReaderLike {
  read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }>;
  cancel?(reason?: unknown): Promise<unknown>;
}

export interface FetchBodyLike {
  getReader?(): FetchBodyReaderLike;
  cancel?(reason?: unknown): Promise<unknown>;
}

export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: FetchHeadersLike;
  readonly body?: FetchBodyLike | null;
  readonly text?: () => Promise<string>;
  readonly json: () => Promise<unknown>;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<FetchResponseLike>;

export interface RegistryClientOptions {
  readonly registryUrl?: string;
  readonly githubApiBaseUrl?: string;
  readonly githubRawBaseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly maxConcurrency?: number;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

interface NpmPackumentVersion extends PluginPackageManifestLike {
  readonly version?: string;
  readonly dist?: { readonly tarball?: string };
}

interface NpmPackument {
  readonly name?: string;
  readonly 'dist-tags'?: Readonly<Record<string, unknown>>;
  readonly versions?: Readonly<Record<string, unknown>>;
  readonly time?: Readonly<Record<string, unknown>>;
}

export interface DshRegistryMetadata {
  readonly releaseInfo: ReleaseInfo;
  readonly distTags: Readonly<Record<string, string>>;
  readonly availableVersions: readonly string[];
  readonly versionNodeEngines: Readonly<Record<string, string>>;
  readonly versionPublishedAt: Readonly<Record<string, string>>;
}

export interface PluginCandidateQuery {
  readonly packageName: string;
  readonly currentVersion: string;
  readonly source: PluginSourceKind;
  readonly githubSpec?: string;
}

interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isForbiddenRecordKey(key: string): boolean {
  return FORBIDDEN_RECORD_KEYS.has(key.toLowerCase());
}

function createNullRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function assertPositiveFiniteOption(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new SecurityValidationError(
      'INVALID_EXEC_OPTION',
      `${name} must be a finite positive number, received: ${String(value)}`,
    );
  }
  return value;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!lower) {
    return true;
  }
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }

  // Block all bracketed IPv6 literals (loopback ::1, ULA fc00::/7, link-local fe80::/10, IPv4-mapped ::ffff:*)
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return true;
  }

  // Numeric/hex/octal obfuscated IPv4 hostnames (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(lower)) {
    return true;
  }

  // Standard dotted-quad IPv4 check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) {
      return true;
    }
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates that a URL is strictly `https://`, targets a public non-private host,
 * optionally belongs to an allowlisted hostname set, and optionally disallows query/hash.
 */
export function assertSafePublicHttpsUrl(
  rawUrl: string,
  options: {
    readonly allowedHosts?: ReadonlySet<string>;
    readonly rejectQueryOrHash?: boolean;
  } = {},
): string {
  const sanitized = sanitizeHttpsUrl(rawUrl);
  const parsed = new URL(sanitized);

  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new SecurityValidationError(
      'INVALID_HTTPS_URL',
      `Refusing non-public/private host in URL: ${parsed.hostname}`,
    );
  }
  if (options.rejectQueryOrHash && (parsed.search !== '' || parsed.hash !== '')) {
    throw new SecurityValidationError(
      'INVALID_HTTPS_URL',
      `Base URL must not contain query parameters or hash fragments: ${sanitized}`,
    );
  }
  if (options.allowedHosts && !options.allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw new SecurityValidationError(
      'INVALID_HTTPS_URL',
      `Host ${parsed.hostname} is not in the allowed host list.`,
    );
  }
  return sanitized;
}

function normalizeBaseUrl(rawUrl: string): string {
  const safe = assertSafePublicHttpsUrl(rawUrl, { rejectQueryOrHash: true });
  return safe.endsWith('/') ? safe : `${safe}/`;
}

async function cancelResponseBodyQuietly(response: FetchResponseLike): Promise<void> {
  try {
    await response.body?.cancel?.();
  } catch {
    // Ignore body cancellation errors on teardown
  }
}

/**
 * Reads and parses a JSON response with strict byte-size bounds via `Content-Length` pre-check
 * and streaming `ReadableStream` chunk accumulation (`getReader()`), cancelling immediately on overflow.
 */
export async function readBoundedJson(
  response: FetchResponseLike,
  maxBytes: number,
): Promise<unknown> {
  assertPositiveFiniteOption(maxBytes, 'maxBytes');

  const rawContentLength = response.headers?.get('content-length');
  if (rawContentLength !== null && rawContentLength !== undefined) {
    const trimmed = rawContentLength.trim();
    if (/^\d+$/.test(trimmed)) {
      const declaredBytes = Number(trimmed);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        await cancelResponseBodyQuietly(response);
        throw new Error(`Response Content-Length (${declaredBytes}) exceeds limit (${maxBytes}).`);
      }
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const step = await reader.read();
        if (step.done) {
          break;
        }
        const chunk = step.value;
        if (!chunk || chunk.byteLength === 0) {
          continue;
        }
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel?.('Response byte limit exceeded').catch(() => undefined);
          throw new Error(`Streaming response exceeded maximum allowed size (${maxBytes} bytes).`);
        }
        chunks.push(chunk);
      }
    } catch (error) {
      await reader.cancel?.().catch(() => undefined);
      throw error;
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder('utf-8', { fatal: false }).decode(merged);
    return JSON.parse(text) as unknown;
  }

  if (typeof response.text === 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Text response exceeded maximum allowed size (${maxBytes} bytes).`);
    }
    return JSON.parse(text) as unknown;
  }

  const parsed = await response.json();
  const serialized = JSON.stringify(parsed);
  if (typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw new Error(`JSON response exceeded maximum allowed size (${maxBytes} bytes).`);
  }
  return parsed;
}

export interface SafeFetchBoundedJsonOptions {
  readonly fetchImpl: FetchLike;
  readonly url: string;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly allowedHosts?: ReadonlySet<string>;
  readonly maxRedirects?: number;
  readonly signal?: AbortSignal;
}

/**
 * Fetches JSON with `redirect: 'manual'`, optional validated redirect hopping (<= 3 hops,
 * enforcing HTTPS + non-private IP + host allowlist on every hop), bounded response streaming,
 * and explicit body cancellation on non-2xx / 3xx responses.
 */
export async function safeFetchBoundedJson(
  options: SafeFetchBoundedJsonOptions,
): Promise<unknown | null> {
  const maxRedirects = Math.max(
    0,
    Math.min(MAX_REDIRECT_HOPS, options.maxRedirects ?? MAX_REDIRECT_HOPS),
  );
  let currentUrl: string;
  try {
    currentUrl = assertSafePublicHttpsUrl(options.url, {
      allowedHosts: options.allowedHosts,
    });
  } catch {
    return null;
  }

  const controller = new AbortController();
  const onExternalAbort = (): void => {
    controller.abort();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      return null;
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const response = await options.fetchImpl(currentUrl, {
        headers: {
          Accept: 'application/json',
        },
        redirect: 'manual',
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBodyQuietly(response);
        if (hop >= maxRedirects) {
          return null;
        }
        const location = response.headers?.get('location')?.trim();
        if (!location) {
          return null;
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
          currentUrl = assertSafePublicHttpsUrl(nextUrl, {
            allowedHosts: options.allowedHosts,
          });
        } catch {
          return null;
        }
        continue;
      }

      if (!response.ok) {
        await cancelResponseBodyQuietly(response);
        return null;
      }

      return await readBoundedJson(response, options.maxBytes);
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Strictly validates a GitHub ref/tag name against path traversal, control characters,
 * lone surrogates, and leading CLI/dot flags.
 */
export function validateGitHubRef(rawRef: string): string | null {
  if (
    typeof rawRef !== 'string' ||
    rawRef.length === 0 ||
    rawRef.length > 120 ||
    rawRef !== rawRef.trim() ||
    CONTROL_CHARS_RE.test(rawRef) ||
    !GITHUB_REF_RE.test(rawRef)
  ) {
    return null;
  }
  if (
    rawRef === '.' ||
    rawRef === '..' ||
    rawRef.startsWith('-') ||
    rawRef.startsWith('.') ||
    rawRef.endsWith('.') ||
    rawRef.startsWith('/') ||
    rawRef.endsWith('/') ||
    rawRef.includes('//') ||
    rawRef.includes('..')
  ) {
    return null;
  }
  for (const segment of rawRef.split('/')) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      segment.startsWith('.') ||
      segment.endsWith('.')
    ) {
      return null;
    }
  }
  return rawRef;
}

function encodeGitHubRefPath(safeRef: string): string {
  return safeRef
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function normalizeStrictSemver(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 128) {
    return null;
  }
  if (raw !== raw.trim() || CONTROL_CHARS_RE.test(raw)) {
    return null;
  }
  const normalized = semver.valid(raw);
  return normalized && normalized === raw ? normalized : null;
}

function normalizeVersionForComparison(raw: string): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > 128 ||
    CONTROL_CHARS_RE.test(raw)
  ) {
    return null;
  }
  return semver.valid(raw.trim());
}

function sanitizeDisplayText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const cleaned = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  return cleaned.slice(0, maxLen);
}

function encodeNpmPackageNameForUrl(packageName: string): string {
  const safeName = validateNpmPackageName(packageName);
  return safeName.startsWith('@')
    ? `@${encodeURIComponent(safeName.slice(1))}`
    : encodeURIComponent(safeName);
}

function manifestShadowsCorePackages(manifest: PluginPackageManifestLike): boolean {
  const objectSections: readonly (keyof PluginPackageManifestLike)[] = [
    'dependencies',
    'optionalDependencies',
  ];
  for (const section of objectSections) {
    const deps = manifest[section];
    if (isPlainRecord(deps)) {
      for (const depName of Object.keys(deps)) {
        if (CORE_SHADOW_PACKAGES_RE.test(depName)) {
          return true;
        }
      }
    }
  }
  // Check both bundledDependencies and bundleDependencies independently (empty [] must not mask the other)
  for (const bundled of [manifest.bundledDependencies, manifest.bundleDependencies]) {
    if (Array.isArray(bundled)) {
      for (const depName of bundled) {
        if (typeof depName === 'string' && CORE_SHADOW_PACKAGES_RE.test(depName)) {
          return true;
        }
      }
    } else if (isPlainRecord(bundled)) {
      for (const depName of Object.keys(bundled)) {
        if (CORE_SHADOW_PACKAGES_RE.test(depName)) {
          return true;
        }
      }
    }
  }
  return false;
}

function manifestRequiresBuildScript(manifest: PluginPackageManifestLike): boolean {
  if (manifest.gypfile === true) {
    return true;
  }
  const scripts = manifest.scripts;
  if (!isPlainRecord(scripts)) {
    return false;
  }
  for (const hook of ['preinstall', 'install', 'postinstall']) {
    const val = scripts[hook];
    if (typeof val === 'string' && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

async function runWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(MAX_REGISTRY_CONCURRENCY, Math.floor(concurrency)));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runLane(): Promise<void> {
    while (true) {
      const idx = nextIndex;
      if (idx >= items.length) {
        return;
      }
      nextIndex += 1;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await worker(item);
      }
    }
  }

  const lanes = Array.from({ length: Math.min(limit, items.length) }, () => runLane());
  await Promise.all(lanes);
  return results;
}

function formatIncompatibilityReason(
  version: string,
  compat: SemverCompatibilityResult,
  currentDshVersion: string,
): string {
  if (compat.declaredDshRange) {
    return `v${version} requires DSH ${compat.declaredDshRange} (current DSH: ${currentDshVersion}).`;
  }
  return compat.reasons[0] ?? `v${version} is incompatible with current DSH ${currentDshVersion}.`;
}

function parseGitHubOwnerRepoRef(
  spec: string,
): { readonly owner: string; readonly repo: string; readonly ref?: string } | null {
  try {
    const safe = validateGitHubPluginSpec(spec);
    const body = safe.slice('github:'.length);
    const hashIdx = body.indexOf('#');
    const ownerRepo = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
    const ref = hashIdx >= 0 ? body.slice(hashIdx + 1) : undefined;
    const slashIdx = ownerRepo.indexOf('/');
    if (slashIdx <= 0) {
      return null;
    }
    return {
      owner: ownerRepo.slice(0, slashIdx),
      repo: ownerRepo.slice(slashIdx + 1),
      ref,
    };
  } catch {
    return null;
  }
}

export class RegistryClient {
  private readonly registryBaseUrl: string;
  private readonly githubApiBaseUrl: string;
  private readonly githubRawBaseUrl: string;
  private readonly registryAllowedHosts: ReadonlySet<string>;
  private readonly githubAllowedHosts: ReadonlySet<string>;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly packumentCache = new Map<string, CacheEntry<NpmPackument>>();
  private readonly inFlightPackuments = new Map<string, Promise<NpmPackument | null>>();

  constructor(options: RegistryClientOptions = {}) {
    this.registryBaseUrl = normalizeBaseUrl(options.registryUrl ?? DEFAULT_NPM_REGISTRY_URL);
    this.githubApiBaseUrl = normalizeBaseUrl(
      options.githubApiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL,
    );
    this.githubRawBaseUrl = normalizeBaseUrl(
      options.githubRawBaseUrl ?? DEFAULT_GITHUB_RAW_BASE_URL,
    );

    this.registryAllowedHosts = new Set([new URL(this.registryBaseUrl).hostname.toLowerCase()]);
    this.githubAllowedHosts = new Set([
      new URL(this.githubApiBaseUrl).hostname.toLowerCase(),
      new URL(this.githubRawBaseUrl).hostname.toLowerCase(),
    ]);

    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.timeoutMs = assertPositiveFiniteOption(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      'timeoutMs',
    );
    const validatedConcurrency = assertPositiveFiniteOption(
      options.maxConcurrency ?? MAX_REGISTRY_CONCURRENCY,
      'maxConcurrency',
    );
    this.maxConcurrency = Math.max(
      1,
      Math.min(MAX_REGISTRY_CONCURRENCY, Math.floor(validatedConcurrency)),
    );
    this.cacheTtlMs = assertPositiveFiniteOption(
      options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
      'cacheTtlMs',
    );
    this.now = options.now ?? (() => Date.now());
  }

  private setCacheEntry(key: string, value: NpmPackument, expiresAt: number): void {
    if (this.packumentCache.has(key)) {
      this.packumentCache.delete(key);
    } else if (this.packumentCache.size >= MAX_PACKUMENT_CACHE_ENTRIES) {
      const oldestKey = this.packumentCache.keys().next().value;
      if (typeof oldestKey === 'string') {
        this.packumentCache.delete(oldestKey);
      }
    }
    this.packumentCache.set(key, { value, expiresAt });
  }

  private async fetchPackument(
    packageName: string,
    forceRefresh = false,
    signal?: AbortSignal,
  ): Promise<NpmPackument | null> {
    const safeName = validateNpmPackageName(packageName);
    const currentMs = this.now();
    if (!forceRefresh) {
      const cached = this.packumentCache.get(safeName);
      if (cached && cached.expiresAt > currentMs) {
        return cached.value;
      }
    }

    const inFlight = !signal ? this.inFlightPackuments.get(safeName) : undefined;
    if (inFlight) {
      return inFlight;
    }

    const fetchPromise = (async (): Promise<NpmPackument | null> => {
      const encoded = encodeNpmPackageNameForUrl(safeName);
      const targetUrl = new URL(encoded, this.registryBaseUrl).toString();
      const raw = await safeFetchBoundedJson({
        fetchImpl: this.fetchImpl,
        url: targetUrl,
        maxBytes: MAX_NPM_PACKUMENT_BYTES,
        timeoutMs: this.timeoutMs,
        allowedHosts: this.registryAllowedHosts,
        maxRedirects: MAX_REDIRECT_HOPS,
        signal,
      });
      if (!isPlainRecord(raw)) {
        return null;
      }

      const packument = raw as NpmPackument;
      this.setCacheEntry(safeName, packument, this.now() + this.cacheTtlMs);
      return packument;
    })();

    if (!signal) {
      this.inFlightPackuments.set(safeName, fetchPromise);
    }
    try {
      return await fetchPromise;
    } finally {
      if (!signal && this.inFlightPackuments.get(safeName) === fetchPromise) {
        this.inFlightPackuments.delete(safeName);
      }
    }
  }

  private async fetchLatestGitHubReleaseManifest(
    githubSpec: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly candidateVersion: string;
    readonly manifest: PluginPackageManifestLike;
    readonly resolvedRef: string;
    readonly githubSpec?: string;
    readonly publishedAt?: string;
    readonly changelogSummary?: string;
  } | null> {
    const parsed = parseGitHubOwnerRepoRef(githubSpec);
    if (!parsed) {
      return null;
    }

    const releaseUrl = new URL(
      `repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/latest`,
      this.githubApiBaseUrl,
    ).toString();
    const releaseRaw = await safeFetchBoundedJson({
      fetchImpl: this.fetchImpl,
      url: releaseUrl,
      maxBytes: MAX_SMALL_JSON_BYTES,
      timeoutMs: this.timeoutMs,
      allowedHosts: this.githubAllowedHosts,
      maxRedirects: MAX_REDIRECT_HOPS,
      signal,
    });

    let refToCheck: string | null = parsed.ref ? validateGitHubRef(parsed.ref) : 'main';
    let publishedAt: string | undefined;
    let changelogSummary: string | undefined;

    if (isPlainRecord(releaseRaw)) {
      if (typeof releaseRaw.tag_name === 'string') {
        const validatedTag = validateGitHubRef(releaseRaw.tag_name);
        if (!validatedTag) {
          return null;
        }
        refToCheck = validatedTag;
      }
      if (
        typeof releaseRaw.published_at === 'string' &&
        Number.isFinite(Date.parse(releaseRaw.published_at))
      ) {
        publishedAt = releaseRaw.published_at;
      }
      changelogSummary = sanitizeDisplayText(releaseRaw.name, 140);
    }

    if (!refToCheck) {
      return null;
    }

    const encodedRefPath = encodeGitHubRefPath(refToCheck);
    const pkgUrl = new URL(
      `${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/${encodedRefPath}/package.json`,
      this.githubRawBaseUrl,
    ).toString();
    const pkgRaw = await safeFetchBoundedJson({
      fetchImpl: this.fetchImpl,
      url: pkgUrl,
      maxBytes: MAX_SMALL_JSON_BYTES,
      timeoutMs: this.timeoutMs,
      allowedHosts: this.githubAllowedHosts,
      maxRedirects: MAX_REDIRECT_HOPS,
      signal,
    });
    if (!isPlainRecord(pkgRaw)) {
      return null;
    }

    const manifest = pkgRaw as PluginPackageManifestLike;
    const strippedRef = refToCheck.startsWith('v') ? refToCheck.slice(1) : refToCheck;
    const candidateVersion =
      normalizeStrictSemver(manifest.version) ?? normalizeStrictSemver(strippedRef);
    if (!candidateVersion) {
      return null;
    }

    let resolvedGithubSpec: string | undefined;
    try {
      resolvedGithubSpec = validateGitHubPluginSpec(
        `github:${parsed.owner}/${parsed.repo}#${refToCheck}`,
      );
    } catch {
      resolvedGithubSpec = undefined;
    }

    return {
      candidateVersion,
      manifest,
      resolvedRef: refToCheck,
      ...(resolvedGithubSpec !== undefined ? { githubSpec: resolvedGithubSpec } : {}),
      publishedAt,
      changelogSummary,
    };
  }

  /**
   * Queries npm registry for `@deepseek-ai/dsh` dist-tags, available versions,
   * release timestamps, and required `engines.node` ranges. Gracefully degrades offline.
   */
  async getDshReleaseMetadata(
    options: {
      readonly channel?: DshReleaseChannel;
      readonly targetVersion?: string;
      readonly fallbackVersion?: string;
      readonly forceRefresh?: boolean;
      readonly offline?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<DshRegistryMetadata> {
    const channel: DshReleaseChannel = options.channel ?? 'latest';
    const checkedAt = new Date(this.now()).toISOString();
    const normalizedTarget = normalizeStrictSemver(options.targetVersion);
    const normalizedFallback = normalizeStrictSemver(options.fallbackVersion);
    const fallbackVersion = normalizedTarget ?? normalizedFallback ?? '0.0.0';

    const emptyResult = (): DshRegistryMetadata => ({
      releaseInfo: {
        version: fallbackVersion,
        channel,
        offlineDegraded: true,
        checkedAt,
      },
      distTags: createNullRecord<string>(),
      availableVersions: fallbackVersion !== '0.0.0' ? [fallbackVersion] : [],
      versionNodeEngines: createNullRecord<string>(),
      versionPublishedAt: createNullRecord<string>(),
    });

    if (options.offline) {
      return emptyResult();
    }

    const packument = await this.fetchPackument(
      DSH_HOST_PACKAGE_NAME,
      options.forceRefresh,
      options.signal,
    );
    if (!packument) {
      return emptyResult();
    }

    const distTags = createNullRecord<string>();
    if (isPlainRecord(packument['dist-tags'])) {
      for (const [tag, ver] of Object.entries(packument['dist-tags'])) {
        if (isForbiddenRecordKey(tag)) {
          continue;
        }
        const safeVer = normalizeStrictSemver(ver);
        if (safeVer) {
          distTags[tag] = safeVer;
        }
      }
    }

    const availableVersions: string[] = [];
    const versionNodeEngines = createNullRecord<string>();
    const versionPublishedAt = createNullRecord<string>();

    if (isPlainRecord(packument.versions)) {
      for (const [verKey, meta] of Object.entries(packument.versions)) {
        if (isForbiddenRecordKey(verKey)) {
          continue;
        }
        const safeVer = normalizeStrictSemver(verKey);
        if (!safeVer || !isPlainRecord(meta)) {
          continue;
        }
        availableVersions.push(safeVer);
        const engines = meta.engines;
        if (isPlainRecord(engines) && typeof engines.node === 'string') {
          const nodeRange = engines.node.trim();
          if (nodeRange.length > 0 && !CONTROL_CHARS_RE.test(nodeRange)) {
            versionNodeEngines[safeVer] = nodeRange;
          }
        }
      }
    }
    availableVersions.sort((a, b) => semver.rcompare(a, b));

    if (isPlainRecord(packument.time)) {
      for (const [verKey, ts] of Object.entries(packument.time)) {
        if (isForbiddenRecordKey(verKey)) {
          continue;
        }
        const safeVer = normalizeStrictSemver(verKey);
        if (safeVer && typeof ts === 'string' && Number.isFinite(Date.parse(ts))) {
          versionPublishedAt[safeVer] = ts;
        }
      }
    }

    const tagForChannel = Object.hasOwn(distTags, channel) ? distTags[channel] : undefined;
    const latestTag = Object.hasOwn(distTags, 'latest') ? distTags.latest : undefined;
    const resolvedVersion =
      normalizedTarget ?? tagForChannel ?? latestTag ?? availableVersions[0] ?? fallbackVersion;

    const releaseNotesUrl =
      resolvedVersion !== '0.0.0'
        ? sanitizeHttpsUrl(
            `https://github.com/deepseek-ai/deepseek-harness/releases/tag/v${encodeURIComponent(resolvedVersion)}`,
          )
        : undefined;

    return {
      releaseInfo: {
        version: resolvedVersion,
        channel,
        publishedAt: Object.hasOwn(versionPublishedAt, resolvedVersion)
          ? versionPublishedAt[resolvedVersion]
          : undefined,
        requiredNodeRange: Object.hasOwn(versionNodeEngines, resolvedVersion)
          ? versionNodeEngines[resolvedVersion]
          : undefined,
        releaseNotesUrl,
        offlineDegraded: false,
        checkedAt,
      },
      distTags,
      availableVersions,
      versionNodeEngines,
      versionPublishedAt,
    };
  }

  /**
   * Finds the newest npm version of a plugin that satisfies `targetDshVersion`
   * without shadowing core DSH packages.
   */
  async findNpmCoUpgradeCandidate(
    packageName: string,
    currentVersion: string,
    targetDshVersion: string,
    forceRefresh = false,
    signal?: AbortSignal,
  ): Promise<PluginCoUpgradeCandidate | null> {
    const safeTarget = validateSemverVersion(targetDshVersion);
    const safeName = validateNpmPackageName(packageName);

    const packument = await this.fetchPackument(safeName, forceRefresh, signal);
    if (!packument || !isPlainRecord(packument.versions)) {
      return null;
    }

    const currentValid = normalizeVersionForComparison(currentVersion);
    const versionEntries: Array<readonly [string, NpmPackumentVersion]> = [];
    for (const [verKey, meta] of Object.entries(packument.versions)) {
      if (isForbiddenRecordKey(verKey)) {
        continue;
      }
      const safeVer = normalizeStrictSemver(verKey);
      if (safeVer && isPlainRecord(meta)) {
        versionEntries.push([safeVer, meta as NpmPackumentVersion]);
      }
    }
    versionEntries.sort((a, b) => semver.rcompare(a[0], b[0]));

    for (const [ver, manifest] of versionEntries) {
      if (currentValid && semver.lte(ver, currentValid)) {
        continue;
      }

      const compat = evaluatePluginCompatibility(manifest, safeTarget);
      if (compat.status !== 'compatible') {
        continue;
      }

      if (manifestShadowsCorePackages(manifest)) {
        continue;
      }

      let publishedAt: string | undefined;
      if (isPlainRecord(packument.time) && Object.hasOwn(packument.time, ver)) {
        const rawTime = packument.time[ver];
        if (typeof rawTime === 'string' && Number.isFinite(Date.parse(rawTime))) {
          publishedAt = rawTime;
        }
      }

      return {
        version: ver,
        source: 'npm',
        publishedAt,
        requiresBuildScript: manifestRequiresBuildScript(manifest),
      };
    }

    return null;
  }

  /**
   * Queries GitHub for a newer release/ref of a GitHub-installed plugin that satisfies `targetDshVersion`.
   */
  async findGitHubCoUpgradeCandidate(
    githubSpec: string,
    currentVersion: string,
    targetDshVersion: string,
    signal?: AbortSignal,
  ): Promise<PluginCoUpgradeCandidate | null> {
    const safeTarget = validateSemverVersion(targetDshVersion);
    const fetched = await this.fetchLatestGitHubReleaseManifest(githubSpec, signal);
    if (!fetched) {
      return null;
    }

    const currentValid = normalizeVersionForComparison(currentVersion);
    if (currentValid && semver.lte(fetched.candidateVersion, currentValid)) {
      return null;
    }

    const compat = evaluatePluginCompatibility(fetched.manifest, safeTarget);
    if (compat.status !== 'compatible' || manifestShadowsCorePackages(fetched.manifest)) {
      return null;
    }

    return {
      version: fetched.candidateVersion,
      source: 'github',
      ...(fetched.resolvedRef ? { githubRef: fetched.resolvedRef } : {}),
      ...(fetched.githubSpec ? { githubSpec: fetched.githubSpec } : {}),
      publishedAt: fetched.publishedAt,
      changelogSummary: fetched.changelogSummary,
      requiresBuildScript: manifestRequiresBuildScript(fetched.manifest),
    };
  }

  private async findNpmCurrentDshUpdate(
    packageName: string,
    currentVersion: string,
    currentDshVersion: string,
    forceRefresh = false,
    signal?: AbortSignal,
  ): Promise<PluginUpdateInfo | null> {
    const safeCurrentDsh = validateSemverVersion(currentDshVersion);
    if (safeCurrentDsh === '0.0.0') {
      return null;
    }
    const safeName = validateNpmPackageName(packageName);

    const packument = await this.fetchPackument(safeName, forceRefresh, signal);
    if (!packument || !isPlainRecord(packument.versions)) {
      return null;
    }

    const currentValid = normalizeVersionForComparison(currentVersion);
    const safeNewer: Array<readonly [string, NpmPackumentVersion]> = [];
    for (const [verKey, meta] of Object.entries(packument.versions)) {
      if (isForbiddenRecordKey(verKey)) {
        continue;
      }
      const safeVer = normalizeStrictSemver(verKey);
      if (!safeVer || !isPlainRecord(meta)) {
        continue;
      }
      if (currentValid && !semver.gt(safeVer, currentValid)) {
        continue;
      }
      const manifest = meta as NpmPackumentVersion;
      if (manifestShadowsCorePackages(manifest)) {
        continue;
      }
      safeNewer.push([safeVer, manifest]);
    }

    if (safeNewer.length === 0) {
      return null;
    }
    safeNewer.sort((a, b) => semver.rcompare(a[0], b[0]));

    const currentIsPrerelease = currentValid !== null && semver.prerelease(currentValid) !== null;
    const stableCandidates = safeNewer.filter(([ver]) => semver.prerelease(ver) === null);
    const pool = currentIsPrerelease ? safeNewer : stableCandidates;

    const latestEntry = pool[0];
    if (!latestEntry) {
      return null;
    }
    const [latestVersion, latestManifest] = latestEntry;
    const latestCompat = evaluatePluginCompatibility(latestManifest, safeCurrentDsh);

    let latestCompatibleEntry: readonly [string, NpmPackumentVersion] | undefined;
    for (const entry of pool) {
      const compat = evaluatePluginCompatibility(entry[1], safeCurrentDsh);
      if (compat.status !== 'incompatible') {
        latestCompatibleEntry = entry;
        break;
      }
    }

    const latestCompatibleVersion = latestCompatibleEntry?.[0];
    const selectedVersion = latestCompatibleVersion ?? latestVersion;
    const selectedManifest = latestCompatibleEntry?.[1] ?? latestManifest;

    let publishedAt: string | undefined;
    if (isPlainRecord(packument.time) && Object.hasOwn(packument.time, selectedVersion)) {
      const rawTime = packument.time[selectedVersion];
      if (typeof rawTime === 'string' && Number.isFinite(Date.parse(rawTime))) {
        publishedAt = rawTime;
      }
    }

    const compatibleWithCurrentDsh = Boolean(latestCompatibleVersion);
    const incompatibilityReason =
      !compatibleWithCurrentDsh || latestVersion !== latestCompatibleVersion
        ? formatIncompatibilityReason(latestVersion, latestCompat, safeCurrentDsh)
        : undefined;

    return {
      ...(latestCompatibleVersion !== undefined ? { latestCompatibleVersion } : {}),
      latestVersion,
      source: 'npm',
      compatibleWithCurrentDsh,
      ...(incompatibilityReason !== undefined ? { incompatibilityReason } : {}),
      ...(publishedAt !== undefined ? { publishedAt } : {}),
      requiresBuildScript: manifestRequiresBuildScript(selectedManifest),
    };
  }

  private async findGitHubCurrentDshUpdate(
    githubSpec: string,
    currentVersion: string,
    currentDshVersion: string,
    signal?: AbortSignal,
  ): Promise<PluginUpdateInfo | null> {
    const safeCurrentDsh = validateSemverVersion(currentDshVersion);
    if (safeCurrentDsh === '0.0.0') {
      return null;
    }

    const fetched = await this.fetchLatestGitHubReleaseManifest(githubSpec, signal);
    if (!fetched) {
      return null;
    }

    const currentValid = normalizeVersionForComparison(currentVersion);
    if (currentValid && !semver.gt(fetched.candidateVersion, currentValid)) {
      return null;
    }
    if (manifestShadowsCorePackages(fetched.manifest)) {
      return null;
    }

    const compat = evaluatePluginCompatibility(fetched.manifest, safeCurrentDsh);
    const compatibleWithCurrentDsh = compat.status !== 'incompatible';

    return {
      ...(compatibleWithCurrentDsh ? { latestCompatibleVersion: fetched.candidateVersion } : {}),
      latestVersion: fetched.candidateVersion,
      source: 'github',
      compatibleWithCurrentDsh,
      ...(!compatibleWithCurrentDsh
        ? {
            incompatibilityReason: formatIncompatibilityReason(
              fetched.candidateVersion,
              compat,
              safeCurrentDsh,
            ),
          }
        : {}),
      ...(fetched.publishedAt !== undefined ? { publishedAt: fetched.publishedAt } : {}),
      ...(fetched.changelogSummary !== undefined
        ? { changelogSummary: fetched.changelogSummary }
        : {}),
      requiresBuildScript: manifestRequiresBuildScript(fetched.manifest),
    };
  }

  /**
   * Concurrently checks standalone daily plugin updates compatible with `currentDshVersion`
   * across npm, official-optional, and GitHub plugins (automatically ignoring local-link,
   * tarball, and home-readonly plugins). Gracefully degrades offline without throwing.
   */
  async findCurrentDshPluginUpdates(
    queries: readonly PluginCandidateQuery[],
    currentDshVersion: string,
    options: {
      readonly offline?: boolean;
      readonly forceRefresh?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<ReadonlyMap<string, PluginUpdateInfo>> {
    const result = new Map<string, PluginUpdateInfo>();
    if (options.offline || queries.length === 0) {
      return result;
    }

    const safeCurrentDsh = normalizeStrictSemver(currentDshVersion);
    if (!safeCurrentDsh || safeCurrentDsh === '0.0.0') {
      return result;
    }

    const entries = await runWithBoundedConcurrency(
      queries,
      this.maxConcurrency,
      async (query): Promise<readonly [string, PluginUpdateInfo | null]> => {
        try {
          if (query.source === 'github' && query.githubSpec) {
            const update = await this.findGitHubCurrentDshUpdate(
              query.githubSpec,
              query.currentVersion,
              safeCurrentDsh,
              options.signal,
            );
            return [query.packageName, update];
          }
          if (query.source === 'npm' || query.source === 'official-optional') {
            const update = await this.findNpmCurrentDshUpdate(
              query.packageName,
              query.currentVersion,
              safeCurrentDsh,
              options.forceRefresh ?? false,
              options.signal,
            );
            return [query.packageName, update];
          }
          return [query.packageName, null];
        } catch {
          return [query.packageName, null];
        }
      },
    );

    for (const [pkgName, info] of entries) {
      if (info) {
        result.set(pkgName, info);
      }
    }

    return result;
  }

  /**
   * Concurrently resolves co-upgrade candidates for a batch of plugins with
   * bounded concurrency (<= 6) and graceful offline degradation.
   */
  async findCoUpgradeCandidates(
    queries: readonly PluginCandidateQuery[],
    targetDshVersion: string,
    options: {
      readonly offline?: boolean;
      readonly forceRefresh?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<ReadonlyMap<string, PluginCoUpgradeCandidate>> {
    const result = new Map<string, PluginCoUpgradeCandidate>();
    if (options.offline || queries.length === 0) {
      return result;
    }

    const safeTarget = validateSemverVersion(targetDshVersion);
    const entries = await runWithBoundedConcurrency(
      queries,
      this.maxConcurrency,
      async (query): Promise<readonly [string, PluginCoUpgradeCandidate | null]> => {
        try {
          if (query.source === 'github' && query.githubSpec) {
            const candidate = await this.findGitHubCoUpgradeCandidate(
              query.githubSpec,
              query.currentVersion,
              safeTarget,
              options.signal,
            );
            return [query.packageName, candidate];
          }
          if (query.source === 'npm' || query.source === 'official-optional') {
            const candidate = await this.findNpmCoUpgradeCandidate(
              query.packageName,
              query.currentVersion,
              safeTarget,
              options.forceRefresh ?? false,
              options.signal,
            );
            return [query.packageName, candidate];
          }
          return [query.packageName, null];
        } catch {
          return [query.packageName, null];
        }
      },
    );

    for (const [pkgName, candidate] of entries) {
      if (candidate) {
        result.set(pkgName, candidate);
      }
    }

    return result;
  }
}
