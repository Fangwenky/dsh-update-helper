import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveUpdateHelperPaths } from '../../src/core/paths.js';
import {
  CATALOG_CACHE_TTL_MS,
  CommunityCatalogClient,
  buildDshPluginAppUrl,
  toPluginCommunityMeta,
} from '../../src/engine/communityCatalog.js';

const tempDirs: string[] = [];

function createTempDshHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-catalog-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('CommunityCatalogClient', () => {
  it('fetches catalog, writes 24h atomic cache, serves fresh cache without network, and expires after 24h', async () => {
    const dshHome = createTempDshHome();
    let nowMs = Date.parse('2026-12-26T00:00:00.000Z');
    let fetchCalls = 0;

    const client = new CommunityCatalogClient({
      now: () => nowMs,
      fetchImpl: async () => {
        fetchCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            plugins: [
              {
                packageName: 'dsh-agent-compare',
                stars: 128,
                downloads: 4200,
                capabilities: ['compare', 'benchmark'],
                url: 'https://dshplugin.app/plugins/dsh-agent-compare',
              },
            ],
          }),
        };
      },
    });

    // 1. First load fetches from network and persists cache
    const first = await client.loadCatalog(dshHome);
    expect(fetchCalls).toBe(1);
    expect(first.catalogDegraded).toBe(false);
    expect(first.fromCache).toBe(false);
    const meta = toPluginCommunityMeta(first.entriesByPackage.get('dsh-agent-compare'));
    expect(meta?.catalogSource).toBe('awesome-dsh-plugin');
    expect(meta?.stars).toBe(128);
    expect(meta?.dshPluginAppUrl).toBe('https://dshplugin.app/plugins/dsh-agent-compare');

    const { catalogCacheFile } = resolveUpdateHelperPaths(dshHome);
    expect(fs.existsSync(catalogCacheFile)).toBe(true);

    // 2. Within 24h TTL: serves from local cache without network
    nowMs += 60 * 60 * 1000;
    const second = await client.loadCatalog(dshHome);
    expect(fetchCalls).toBe(1);
    expect(second.fromCache).toBe(true);
    expect(second.catalogDegraded).toBe(false);

    // 3. After 24h TTL: refreshes from network
    nowMs += CATALOG_CACHE_TTL_MS;
    const third = await client.loadCatalog(dshHome);
    expect(fetchCalls).toBe(2);
    expect(third.fromCache).toBe(false);
    expect(third.catalogDegraded).toBe(false);
  });

  it('gracefully degrades with catalogDegraded: true on offline mode, network error, or malformed JSON', async () => {
    const dshHome = createTempDshHome();
    let nowMs = Date.parse('2026-12-26T00:00:00.000Z');

    // Seed cache first
    const seedClient = new CommunityCatalogClient({
      now: () => nowMs,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => [{ packageName: 'cached-plugin', stars: 42 }],
      }),
    });
    await seedClient.loadCatalog(dshHome);

    // Advance past 24h so cache is stale
    nowMs += CATALOG_CACHE_TTL_MS + 1000;

    // Network failure falls back to stale cache with catalogDegraded: true
    const errorClient = new CommunityCatalogClient({
      now: () => nowMs,
      fetchImpl: async () => {
        throw new Error('ETIMEDOUT');
      },
    });
    const degradedFromStale = await errorClient.loadCatalog(dshHome);
    expect(degradedFromStale.catalogDegraded).toBe(true);
    expect(degradedFromStale.fromCache).toBe(true);
    expect(degradedFromStale.entriesByPackage.get('cached-plugin')?.stars).toBe(42);

    // Malformed JSON without cache degrades to empty map without throwing
    const emptyHome = createTempDshHome();
    const malformedClient = new CommunityCatalogClient({
      now: () => nowMs,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ unexpected: 'shape' }),
      }),
    });
    const degradedEmpty = await malformedClient.loadCatalog(emptyHome);
    expect(degradedEmpty.catalogDegraded).toBe(true);
    expect(degradedEmpty.entriesByPackage.size).toBe(0);

    // Explicit offline flag never hits network
    let called = false;
    const offlineClient = new CommunityCatalogClient({
      now: () => nowMs,
      fetchImpl: async () => {
        called = true;
        throw new Error('Should not be called');
      },
    });
    const offlineResult = await offlineClient.loadCatalog(emptyHome, { offline: true });
    expect(called).toBe(false);
    expect(offlineResult.catalogDegraded).toBe(true);
  });

  it('generates only valid https://dshplugin.app/... external links and ignores foreign URLs', () => {
    expect(buildDshPluginAppUrl('@fangwenky/dsh-agent-compare')).toBe(
      'https://dshplugin.app/plugins/%40fangwenky/dsh-agent-compare',
    );
    // Foreign or non-https override URL must be ignored in favor of canonical dshplugin.app URL
    expect(buildDshPluginAppUrl('my-plugin', 'javascript:alert(1)')).toBe(
      'https://dshplugin.app/plugins/my-plugin',
    );
    expect(buildDshPluginAppUrl('my-plugin', 'https://evil.example/phish')).toBe(
      'https://dshplugin.app/plugins/my-plugin',
    );
    expect(buildDshPluginAppUrl('my-plugin', 'https://dshplugin.app/p/my-plugin')).toBe(
      'https://dshplugin.app/p/my-plugin',
    );
    // Non-default port override must be rejected
    expect(buildDshPluginAppUrl('my-plugin', 'https://dshplugin.app:8443/p/my-plugin')).toBe(
      'https://dshplugin.app/plugins/my-plugin',
    );
    // Invalid packageName must throw even when a valid override URL is supplied
    expect(() =>
      buildDshPluginAppUrl('../bad-pkg', 'https://dshplugin.app/plugins/safe'),
    ).toThrow();
  });

  it('[P0-1, P0-2, P1-2, P2-1] enforces manual redirects, bounded reads, cache size/sourceUrl checks, and option validation', async () => {
    const dshHome = createTempDshHome();
    let cancelled = false;

    const ssrfClient = new CommunityCatalogClient({
      fetchImpl: async (_url, init) => {
        expect(init?.redirect).toBe('manual');
        return {
          ok: false,
          status: 302,
          headers: {
            get: (n) => (n.toLowerCase() === 'location' ? 'http://127.0.0.1/evil' : null),
          },
          body: {
            cancel: async () => {
              cancelled = true;
            },
          },
          json: async () => ({}),
        };
      },
    });
    const res = await ssrfClient.loadCatalog(dshHome);
    expect(res.catalogDegraded).toBe(true);
    expect(cancelled).toBe(true);

    // Oversized Content-Length degrades cleanly
    const oversizeClient = new CommunityCatalogClient({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: {
          get: (n) => (n.toLowerCase() === 'content-length' ? String(10 * 1024 * 1024) : null),
        },
        json: async () => [],
      }),
    });
    expect((await oversizeClient.loadCatalog(dshHome)).catalogDegraded).toBe(true);

    // Cache with mismatched sourceUrl or invalid fetchedAt is ignored
    const { catalogCacheFile } = resolveUpdateHelperPaths(dshHome);
    fs.mkdirSync(path.dirname(catalogCacheFile), { recursive: true });
    fs.writeFileSync(
      catalogCacheFile,
      JSON.stringify({
        schemaVersion: 1,
        fetchedAt: 'not-a-date',
        sourceUrl: 'https://awesome-dsh-plugin.com/plugins.json',
        entries: [
          { packageName: 'stale-pkg', dshPluginAppUrl: 'https://dshplugin.app/plugins/stale-pkg' },
        ],
      }),
      'utf8',
    );
    const offlineMismatch = await ssrfClient.loadCatalog(dshHome, { offline: true });
    expect(offlineMismatch.entriesByPackage.size).toBe(0);

    // Invalid catalogUrl query/hash or non-positive timeoutMs throws
    expect(
      () =>
        new CommunityCatalogClient({
          catalogUrl: 'https://awesome-dsh-plugin.com/plugins.json?a=1',
        }),
    ).toThrow();
    expect(() => new CommunityCatalogClient({ timeoutMs: -1 })).toThrow();
  });
});
