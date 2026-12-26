import fs from 'node:fs';
import { resolveUpdateHelperPaths } from '../core/paths.js';
import { atomicWriteFile } from '../core/security.js';
import type { PluginCommunityMeta } from '../core/types.js';
import { sanitizeHttpsUrl, validateNpmPackageName } from '../core/validators.js';
import type { FetchLike } from './registryClient.js';

export const COMMUNITY_CATALOG_URL = 'https://awesome-dsh-plugin.com/plugins.json';
export const DSH_PLUGIN_APP_BASE_URL = 'https://dshplugin.app';
export const CATALOG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CATALOG_TIMEOUT_MS = 5000;

export interface CommunityCatalogEntry {
  readonly packageName: string;
  readonly stars?: number;
  readonly downloads?: number;
  readonly capabilities?: readonly string[];
  readonly capabilityRedLines?: readonly string[];
  readonly dshPluginAppUrl: string;
}

interface CatalogCachePayload {
  readonly schemaVersion: 1;
  readonly fetchedAt: string;
  readonly sourceUrl: string;
  readonly entries: readonly CommunityCatalogEntry[];
}

export interface CommunityCatalogResult {
  readonly entriesByPackage: ReadonlyMap<string, CommunityCatalogEntry>;
  readonly catalogDegraded: boolean;
  readonly fromCache: boolean;
  readonly fetchedAt?: string;
}

export interface CommunityCatalogOptions {
  readonly catalogUrl?: string;
  readonly cacheTtlMs?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
}

/**
 * Generates a validated `https://dshplugin.app/...` external link for a plugin package.
 * Rejects non-https or non-dshplugin.app URLs and never scrapes HTML.
 */
export function buildDshPluginAppUrl(packageName: string, rawOverrideUrl?: string): string {
  if (typeof rawOverrideUrl === 'string' && rawOverrideUrl.trim().length > 0) {
    try {
      const sanitized = sanitizeHttpsUrl(rawOverrideUrl.trim());
      const parsed = new URL(sanitized);
      if (parsed.hostname === 'dshplugin.app' || parsed.hostname === 'www.dshplugin.app') {
        return sanitized;
      }
    } catch {
      // Fall through to canonical generated URL
    }
  }
  const safeName = validateNpmPackageName(packageName);
  const encodedPath = safeName
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return sanitizeHttpsUrl(`${DSH_PLUGIN_APP_BASE_URL}/plugins/${encodedPath}`);
}

function toStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
  return items.length > 0 ? items : undefined;
}

function toFiniteNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeRawCatalogItem(item: unknown): CommunityCatalogEntry | null {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const rec = item as Record<string, unknown>;
  const rawPkg =
    (typeof rec.packageName === 'string' && rec.packageName.trim()) ||
    (typeof rec.npm === 'string' && rec.npm.trim()) ||
    (typeof rec.package === 'string' && rec.package.trim()) ||
    (typeof rec.name === 'string' && rec.name.trim()) ||
    '';

  if (!rawPkg) {
    return null;
  }

  let safePkg: string;
  try {
    safePkg = validateNpmPackageName(rawPkg);
  } catch {
    return null;
  }

  const rawUrl =
    typeof rec.dshPluginAppUrl === 'string'
      ? rec.dshPluginAppUrl
      : typeof rec.url === 'string'
        ? rec.url
        : undefined;

  return {
    packageName: safePkg,
    stars: toFiniteNonNegativeNumber(rec.stars),
    downloads: toFiniteNonNegativeNumber(rec.downloads),
    capabilities: toStringArray(rec.capabilities),
    capabilityRedLines: toStringArray(rec.capabilityRedLines ?? rec.redLines),
    dshPluginAppUrl: buildDshPluginAppUrl(safePkg, rawUrl),
  };
}

function parseCatalogResponse(raw: unknown): readonly CommunityCatalogEntry[] | null {
  let rawItems: unknown[] | null = null;
  if (Array.isArray(raw)) {
    rawItems = raw;
  } else if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.plugins)) {
      rawItems = rec.plugins;
    } else if (Array.isArray(rec.items)) {
      rawItems = rec.items;
    } else if (Array.isArray(rec.entries)) {
      rawItems = rec.entries;
    }
  }

  if (!rawItems) {
    return null;
  }

  const normalized: CommunityCatalogEntry[] = [];
  for (const item of rawItems) {
    const entry = normalizeRawCatalogItem(item);
    if (entry) {
      normalized.push(entry);
    }
  }
  return normalized;
}

function readCatalogCache(cacheFile: string): CatalogCachePayload | null {
  try {
    if (!fs.existsSync(cacheFile)) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      rec.schemaVersion !== 1 ||
      typeof rec.fetchedAt !== 'string' ||
      !Array.isArray(rec.entries)
    ) {
      return null;
    }
    const entries = parseCatalogResponse(rec.entries);
    if (!entries) {
      return null;
    }
    return {
      schemaVersion: 1,
      fetchedAt: rec.fetchedAt,
      sourceUrl: typeof rec.sourceUrl === 'string' ? rec.sourceUrl : COMMUNITY_CATALOG_URL,
      entries,
    };
  } catch {
    return null;
  }
}

function toEntryMap(
  entries: readonly CommunityCatalogEntry[],
): ReadonlyMap<string, CommunityCatalogEntry> {
  const map = new Map<string, CommunityCatalogEntry>();
  for (const entry of entries) {
    map.set(entry.packageName, entry);
  }
  return map;
}

export class CommunityCatalogClient {
  private readonly catalogUrl: string;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;

  constructor(options: CommunityCatalogOptions = {}) {
    this.catalogUrl = sanitizeHttpsUrl(options.catalogUrl ?? COMMUNITY_CATALOG_URL);
    this.cacheTtlMs = options.cacheTtlMs ?? CATALOG_CACHE_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Loads the community plugin catalog with a 24h atomic local cache at
   * `~/.dsh/update-helper/catalog-cache.json`.
   * On offline mode, network failure, timeout, or malformed JSON, gracefully degrades
   * (`catalogDegraded: true`) and NEVER throws or blocks preflight.
   */
  async loadCatalog(
    dshHomeDir: string,
    options: { readonly forceRefresh?: boolean; readonly offline?: boolean } = {},
  ): Promise<CommunityCatalogResult> {
    const { catalogCacheFile } = resolveUpdateHelperPaths(dshHomeDir);
    const cached = readCatalogCache(catalogCacheFile);
    const nowMs = this.now();

    if (cached && !options.forceRefresh) {
      const fetchedMs = Date.parse(cached.fetchedAt);
      if (
        Number.isFinite(fetchedMs) &&
        nowMs - fetchedMs >= 0 &&
        nowMs - fetchedMs < this.cacheTtlMs
      ) {
        return {
          entriesByPackage: toEntryMap(cached.entries),
          catalogDegraded: false,
          fromCache: true,
          fetchedAt: cached.fetchedAt,
        };
      }
    }

    if (options.offline) {
      return {
        entriesByPackage: cached ? toEntryMap(cached.entries) : new Map(),
        catalogDegraded: true,
        fromCache: cached !== null,
        fetchedAt: cached?.fetchedAt,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.catalogUrl, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        return {
          entriesByPackage: cached ? toEntryMap(cached.entries) : new Map(),
          catalogDegraded: true,
          fromCache: cached !== null,
          fetchedAt: cached?.fetchedAt,
        };
      }

      const raw = await response.json();
      const entries = parseCatalogResponse(raw);
      if (!entries) {
        return {
          entriesByPackage: cached ? toEntryMap(cached.entries) : new Map(),
          catalogDegraded: true,
          fromCache: cached !== null,
          fetchedAt: cached?.fetchedAt,
        };
      }

      const fetchedAt = new Date(nowMs).toISOString();
      const payload: CatalogCachePayload = {
        schemaVersion: 1,
        fetchedAt,
        sourceUrl: this.catalogUrl,
        entries,
      };

      // Best-effort atomic cache write; never fail preflight if disk is read-only.
      await atomicWriteFile(catalogCacheFile, `${JSON.stringify(payload, null, 2)}\n`, {
        dirMode: 0o700,
        fileMode: 0o600,
      }).catch(() => undefined);

      return {
        entriesByPackage: toEntryMap(entries),
        catalogDegraded: false,
        fromCache: false,
        fetchedAt,
      };
    } catch {
      return {
        entriesByPackage: cached ? toEntryMap(cached.entries) : new Map(),
        catalogDegraded: true,
        fromCache: cached !== null,
        fetchedAt: cached?.fetchedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Converts a community catalog entry into `PluginCommunityMeta`.
 */
export function toPluginCommunityMeta(
  entry: CommunityCatalogEntry | undefined,
): PluginCommunityMeta | undefined {
  if (!entry) {
    return undefined;
  }
  return {
    catalogSource: 'awesome-dsh-plugin',
    stars: entry.stars,
    downloads: entry.downloads,
    capabilities: entry.capabilities,
    capabilityRedLines: entry.capabilityRedLines,
    dshPluginAppUrl: entry.dshPluginAppUrl,
  };
}
