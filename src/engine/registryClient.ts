import semver from 'semver';
import type {
  DshReleaseChannel,
  PluginCoUpgradeCandidate,
  PluginSourceKind,
  ReleaseInfo,
} from '../core/types.js';
import {
  sanitizeHttpsUrl,
  validateGitHubPluginSpec,
  validateNpmPackageName,
  validateSemverVersion,
} from '../core/validators.js';
import { type PluginPackageManifestLike, evaluatePluginCompatibility } from './semverCompat.js';

export const DEFAULT_NPM_REGISTRY_URL = 'https://registry.npmjs.org';
export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com';
export const DEFAULT_GITHUB_RAW_BASE_URL = 'https://raw.githubusercontent.com';
export const DSH_HOST_PACKAGE_NAME = '@deepseek-ai/dsh';
export const MAX_REGISTRY_CONCURRENCY = 6;
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

const CORE_SHADOW_PACKAGES_RE =
  /^@deepseek-ai\/(?:dsh|dsh-storage-domain|dsh-agent|dsh-core|cordis|dsh-host-.+|dsh-client-.+)$/;

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;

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
  readonly 'dist-tags'?: Readonly<Record<string, string>>;
  readonly versions?: Readonly<Record<string, NpmPackumentVersion>>;
  readonly time?: Readonly<Record<string, string>>;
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

function encodeNpmPackageNameForUrl(packageName: string): string {
  const safeName = validateNpmPackageName(packageName);
  return safeName.startsWith('@')
    ? `@${encodeURIComponent(safeName.slice(1))}`
    : encodeURIComponent(safeName);
}

function manifestShadowsCorePackages(manifest: PluginPackageManifestLike): boolean {
  const sections: readonly (keyof PluginPackageManifestLike)[] = [
    'dependencies',
    'optionalDependencies',
  ];
  for (const section of sections) {
    const deps = manifest[section];
    if (deps && typeof deps === 'object' && !Array.isArray(deps)) {
      for (const depName of Object.keys(deps)) {
        if (CORE_SHADOW_PACKAGES_RE.test(depName)) {
          return true;
        }
      }
    }
  }
  const bundled = manifest.bundledDependencies ?? manifest.bundleDependencies;
  if (Array.isArray(bundled)) {
    for (const depName of bundled) {
      if (typeof depName === 'string' && CORE_SHADOW_PACKAGES_RE.test(depName)) {
        return true;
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
  if (!scripts || typeof scripts !== 'object') {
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
  private readonly registryUrl: string;
  private readonly githubApiBaseUrl: string;
  private readonly githubRawBaseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly packumentCache = new Map<string, CacheEntry<NpmPackument>>();

  constructor(options: RegistryClientOptions = {}) {
    this.registryUrl = sanitizeHttpsUrl(options.registryUrl ?? DEFAULT_NPM_REGISTRY_URL).replace(
      /\/+$/,
      '',
    );
    this.githubApiBaseUrl = sanitizeHttpsUrl(
      options.githubApiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL,
    ).replace(/\/+$/, '');
    this.githubRawBaseUrl = sanitizeHttpsUrl(
      options.githubRawBaseUrl ?? DEFAULT_GITHUB_RAW_BASE_URL,
    ).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxConcurrency = Math.max(
      1,
      Math.min(MAX_REGISTRY_CONCURRENCY, options.maxConcurrency ?? MAX_REGISTRY_CONCURRENCY),
    );
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private async fetchJsonSafe(rawUrl: string): Promise<unknown | null> {
    const safeUrl = sanitizeHttpsUrl(rawUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(safeUrl, {
        headers: {
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      return await response.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchPackument(
    packageName: string,
    forceRefresh = false,
  ): Promise<NpmPackument | null> {
    const safeName = validateNpmPackageName(packageName);
    const currentMs = this.now();
    if (!forceRefresh) {
      const cached = this.packumentCache.get(safeName);
      if (cached && cached.expiresAt > currentMs) {
        return cached.value;
      }
    }

    const encoded = encodeNpmPackageNameForUrl(safeName);
    const raw = await this.fetchJsonSafe(`${this.registryUrl}/${encoded}`);
    if (!raw || typeof raw !== 'object') {
      return null;
    }

    const packument = raw as NpmPackument;
    this.packumentCache.set(safeName, {
      value: packument,
      expiresAt: currentMs + this.cacheTtlMs,
    });
    return packument;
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
    } = {},
  ): Promise<DshRegistryMetadata> {
    const channel: DshReleaseChannel = options.channel ?? 'latest';
    const checkedAt = new Date(this.now()).toISOString();
    const fallbackVersion =
      options.targetVersion && semver.valid(options.targetVersion)
        ? options.targetVersion
        : options.fallbackVersion && semver.valid(options.fallbackVersion)
          ? options.fallbackVersion
          : '0.0.0';

    if (options.offline) {
      return {
        releaseInfo: {
          version: fallbackVersion,
          channel,
          offlineDegraded: true,
          checkedAt,
        },
        distTags: {},
        availableVersions: fallbackVersion !== '0.0.0' ? [fallbackVersion] : [],
        versionNodeEngines: {},
        versionPublishedAt: {},
      };
    }

    const packument = await this.fetchPackument(DSH_HOST_PACKAGE_NAME, options.forceRefresh);
    if (!packument) {
      return {
        releaseInfo: {
          version: fallbackVersion,
          channel,
          offlineDegraded: true,
          checkedAt,
        },
        distTags: {},
        availableVersions: fallbackVersion !== '0.0.0' ? [fallbackVersion] : [],
        versionNodeEngines: {},
        versionPublishedAt: {},
      };
    }

    const distTags: Record<string, string> = {};
    if (packument['dist-tags'] && typeof packument['dist-tags'] === 'object') {
      for (const [tag, ver] of Object.entries(packument['dist-tags'])) {
        if (typeof ver === 'string' && semver.valid(ver)) {
          distTags[tag] = ver;
        }
      }
    }

    const availableVersions: string[] = [];
    const versionNodeEngines: Record<string, string> = {};
    const versionPublishedAt: Record<string, string> = {};

    if (packument.versions && typeof packument.versions === 'object') {
      for (const [ver, meta] of Object.entries(packument.versions)) {
        if (!semver.valid(ver)) {
          continue;
        }
        availableVersions.push(ver);
        const nodeRange = meta?.engines?.node;
        if (typeof nodeRange === 'string' && nodeRange.trim().length > 0) {
          versionNodeEngines[ver] = nodeRange.trim();
        }
      }
    }
    availableVersions.sort((a, b) => semver.rcompare(a, b));

    if (packument.time && typeof packument.time === 'object') {
      for (const [ver, ts] of Object.entries(packument.time)) {
        if (typeof ts === 'string') {
          versionPublishedAt[ver] = ts;
        }
      }
    }

    const resolvedVersion =
      (options.targetVersion && semver.valid(options.targetVersion)
        ? options.targetVersion
        : undefined) ??
      distTags[channel] ??
      distTags.latest ??
      availableVersions[0] ??
      fallbackVersion;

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
        publishedAt: versionPublishedAt[resolvedVersion],
        requiredNodeRange: versionNodeEngines[resolvedVersion],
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
  ): Promise<PluginCoUpgradeCandidate | null> {
    const safeTarget = validateSemverVersion(targetDshVersion);
    const safeName = validateNpmPackageName(packageName);

    const packument = await this.fetchPackument(safeName, forceRefresh);
    if (!packument?.versions || typeof packument.versions !== 'object') {
      return null;
    }

    const currentValid = semver.valid(currentVersion);
    const candidateVersions = Object.keys(packument.versions)
      .filter((ver) => semver.valid(ver) !== null)
      .sort((a, b) => semver.rcompare(a, b));

    for (const ver of candidateVersions) {
      if (currentValid && ver === currentValid) {
        continue;
      }
      // Prefer newer versions when upgrading, unless no newer version exists
      if (currentValid && semver.lt(ver, currentValid)) {
        continue;
      }

      const manifest = packument.versions[ver];
      if (!manifest || typeof manifest !== 'object') {
        continue;
      }

      const compat = evaluatePluginCompatibility(manifest, safeTarget);
      if (compat.status !== 'compatible') {
        continue;
      }

      if (manifestShadowsCorePackages(manifest)) {
        continue;
      }

      const publishedAt =
        packument.time && typeof packument.time[ver] === 'string' ? packument.time[ver] : undefined;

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
  ): Promise<PluginCoUpgradeCandidate | null> {
    const safeTarget = validateSemverVersion(targetDshVersion);
    const parsed = parseGitHubOwnerRepoRef(githubSpec);
    if (!parsed) {
      return null;
    }

    const releaseRaw = await this.fetchJsonSafe(
      `${this.githubApiBaseUrl}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/latest`,
    );

    let refToCheck = parsed.ref ?? 'main';
    let publishedAt: string | undefined;
    let changelogSummary: string | undefined;

    if (releaseRaw && typeof releaseRaw === 'object') {
      const rel = releaseRaw as Record<string, unknown>;
      if (typeof rel.tag_name === 'string' && rel.tag_name.trim().length > 0) {
        refToCheck = rel.tag_name.trim();
      }
      if (typeof rel.published_at === 'string') {
        publishedAt = rel.published_at;
      }
      if (typeof rel.name === 'string' && rel.name.trim().length > 0) {
        changelogSummary = rel.name.trim().slice(0, 140);
      }
    }

    const pkgRaw = await this.fetchJsonSafe(
      `${this.githubRawBaseUrl}/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/${encodeURIComponent(refToCheck)}/package.json`,
    );
    if (!pkgRaw || typeof pkgRaw !== 'object') {
      return null;
    }

    const manifest = pkgRaw as PluginPackageManifestLike;
    const candidateVersion =
      typeof manifest.version === 'string' && semver.valid(manifest.version)
        ? manifest.version
        : refToCheck.replace(/^v/, '');
    if (!semver.valid(candidateVersion)) {
      return null;
    }
    if (semver.valid(currentVersion) && semver.lte(candidateVersion, currentVersion)) {
      return null;
    }

    const compat = evaluatePluginCompatibility(manifest, safeTarget);
    if (compat.status !== 'compatible' || manifestShadowsCorePackages(manifest)) {
      return null;
    }

    return {
      version: candidateVersion,
      source: 'github',
      publishedAt,
      changelogSummary,
      requiresBuildScript: manifestRequiresBuildScript(manifest),
    };
  }

  /**
   * Concurrently resolves co-upgrade candidates for a batch of plugins with
   * bounded concurrency (<= 6) and graceful offline degradation.
   */
  async findCoUpgradeCandidates(
    queries: readonly PluginCandidateQuery[],
    targetDshVersion: string,
    options: { readonly offline?: boolean; readonly forceRefresh?: boolean } = {},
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
            );
            return [query.packageName, candidate];
          }
          if (query.source === 'npm' || query.source === 'official-optional') {
            const candidate = await this.findNpmCoUpgradeCandidate(
              query.packageName,
              query.currentVersion,
              safeTarget,
              options.forceRefresh ?? false,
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
