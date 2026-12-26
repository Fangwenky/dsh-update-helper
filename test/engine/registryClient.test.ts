import { describe, expect, it } from 'vitest';
import { SecurityValidationError } from '../../src/core/validators.js';
import {
  type FetchLike,
  MAX_REGISTRY_CONCURRENCY,
  RegistryClient,
} from '../../src/engine/registryClient.js';

function jsonResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

describe('RegistryClient', () => {
  it('queries @deepseek-ai/dsh dist-tags, versions, and engines.node from npm registry', async () => {
    const fetchMock: FetchLike = async (url) => {
      expect(String(url)).toBe('https://registry.npmjs.org/@deepseek-ai%2Fdsh');
      return jsonResponse({
        name: '@deepseek-ai/dsh',
        'dist-tags': {
          latest: '0.3.0',
          alpha: '0.4.0-alpha.1',
        },
        time: {
          '0.3.0': '2026-11-01T00:00:00.000Z',
          '0.4.0-alpha.1': '2026-12-20T00:00:00.000Z',
        },
        versions: {
          '0.3.0': { version: '0.3.0', engines: { node: '>=20.11.0' } },
          '0.4.0-alpha.1': {
            version: '0.4.0-alpha.1',
            engines: { node: '^24.22.3 || >=26.13.1' },
          },
        },
      });
    };

    const client = new RegistryClient({ fetchImpl: fetchMock });
    const meta = await client.getDshReleaseMetadata({ channel: 'alpha' });

    expect(meta.releaseInfo.offlineDegraded).toBe(false);
    expect(meta.releaseInfo.version).toBe('0.4.0-alpha.1');
    expect(meta.releaseInfo.requiredNodeRange).toBe('^24.22.3 || >=26.13.1');
    expect(meta.releaseInfo.publishedAt).toBe('2026-12-20T00:00:00.000Z');
    expect(meta.availableVersions).toEqual(['0.4.0-alpha.1', '0.3.0']);
  });

  it('gracefully degrades when offline or when network throws', async () => {
    const failingFetch: FetchLike = async () => {
      throw new Error('ECONNREFUSED');
    };
    const client = new RegistryClient({ fetchImpl: failingFetch });

    const meta = await client.getDshReleaseMetadata({
      channel: 'latest',
      fallbackVersion: '0.3.0',
    });
    expect(meta.releaseInfo.offlineDegraded).toBe(true);
    expect(meta.releaseInfo.version).toBe('0.3.0');

    const candidates = await client.findCoUpgradeCandidates(
      [{ packageName: 'some-plugin', currentVersion: '1.0.0', source: 'npm' }],
      '0.4.0-alpha.1',
    );
    expect(candidates.size).toBe(0);
  });

  it('finds compatible npm & GitHub co-upgrade candidates while skipping core-shadowing versions and capping concurrency <= 6', async () => {
    let inFlight = 0;
    let peakInFlight = 0;

    const fetchMock: FetchLike = async (url) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      try {
        const href = String(url);
        if (href.includes('registry.npmjs.org/plugin-shadow-latest')) {
          return jsonResponse({
            name: 'plugin-shadow-latest',
            versions: {
              '1.0.0': { version: '1.0.0', engines: { dsh: '^0.3.0' } },
              '2.0.0': {
                version: '2.0.0',
                engines: { dsh: '>=0.3.0 <0.5.0-0' },
                scripts: { postinstall: 'node setup.js' },
              },
              '2.1.0': {
                version: '2.1.0',
                engines: { dsh: '>=0.3.0 <0.5.0-0' },
                dependencies: { '@deepseek-ai/dsh-storage-domain': '^0.4.0-alpha.1' },
              },
            },
            time: { '2.0.0': '2026-12-22T00:00:00.000Z' },
          });
        }
        if (href.includes('api.github.com/repos/alice/dsh-gh-plugin/releases/latest')) {
          return jsonResponse({
            tag_name: 'v1.5.0',
            name: 'Support DSH v0.4.0-alpha.1',
            published_at: '2026-12-24T00:00:00.000Z',
          });
        }
        if (href.includes('raw.githubusercontent.com/alice/dsh-gh-plugin/v1.5.0/package.json')) {
          return jsonResponse({
            name: 'dsh-gh-plugin',
            version: '1.5.0',
            engines: { dsh: '>=0.4.0-alpha.1' },
          });
        }
        // Generic concurrent npm plugin
        return jsonResponse({
          versions: {
            '2.0.0': { version: '2.0.0', engines: { dsh: '>=0.4.0-alpha.1' } },
          },
        });
      } finally {
        inFlight -= 1;
      }
    };

    const client = new RegistryClient({ fetchImpl: fetchMock, maxConcurrency: 12 });
    const queries = [
      { packageName: 'plugin-shadow-latest', currentVersion: '1.0.0', source: 'npm' as const },
      {
        packageName: 'dsh-gh-plugin',
        currentVersion: '1.0.0',
        source: 'github' as const,
        githubSpec: 'github:alice/dsh-gh-plugin#v1.0.0',
      },
      ...Array.from({ length: 10 }, (_, idx) => ({
        packageName: `batch-plugin-${idx}`,
        currentVersion: '1.0.0',
        source: 'npm' as const,
      })),
    ];

    const candidates = await client.findCoUpgradeCandidates(queries, '0.4.0-alpha.1');

    expect(peakInFlight).toBeLessThanOrEqual(MAX_REGISTRY_CONCURRENCY);
    // Must skip 2.1.0 (shadows core package) and pick 2.0.0
    const shadowCandidate = candidates.get('plugin-shadow-latest');
    expect(shadowCandidate?.version).toBe('2.0.0');
    expect(shadowCandidate?.requiresBuildScript).toBe(true);

    // GitHub candidate resolved
    const ghCandidate = candidates.get('dsh-gh-plugin');
    expect(ghCandidate?.version).toBe('1.5.0');
    expect(ghCandidate?.source).toBe('github');
    expect(ghCandidate?.changelogSummary).toBe('Support DSH v0.4.0-alpha.1');
  });

  it('rejects non-https registry URLs and invalid npm package names', async () => {
    expect(() => new RegistryClient({ registryUrl: 'http://registry.npmjs.org' })).toThrow(
      SecurityValidationError,
    );

    const client = new RegistryClient({ fetchImpl: async () => jsonResponse({}) });
    await expect(
      client.findNpmCoUpgradeCandidate('../evil;rm -rf', '1.0.0', '0.4.0-alpha.1'),
    ).rejects.toThrow(SecurityValidationError);

    // Reject private IPs, query/hash in base URLs, and invalid numeric options
    expect(() => new RegistryClient({ registryUrl: 'https://127.0.0.1/npm' })).toThrow(
      SecurityValidationError,
    );
    expect(() => new RegistryClient({ registryUrl: 'https://registry.npmjs.org/?q=1' })).toThrow(
      SecurityValidationError,
    );
    expect(() => new RegistryClient({ timeoutMs: 0 })).toThrow(SecurityValidationError);
    expect(() => new RegistryClient({ maxConcurrency: Number.NaN })).toThrow(
      SecurityValidationError,
    );
    expect(() => new RegistryClient({ cacheTtlMs: -5 })).toThrow(SecurityValidationError);
  });

  it('[P0-1] enforces bounded JSON reads via Content-Length and ReadableStream, and cancels non-2xx bodies', async () => {
    let non2xxCancelled = false;
    let oversizeHeaderCancelled = false;
    let streamReaderCancelled = false;

    const client = new RegistryClient({
      fetchImpl: async (url, init) => {
        expect(init?.redirect).toBe('manual');
        const href = String(url);
        if (href.endsWith('/pkg-404')) {
          return {
            ok: false,
            status: 404,
            body: {
              cancel: async () => {
                non2xxCancelled = true;
              },
            },
            json: async () => ({}),
          };
        }
        if (href.endsWith('/pkg-huge-header')) {
          return {
            ok: true,
            status: 200,
            headers: {
              get: (name: string) =>
                name.toLowerCase() === 'content-length' ? String(20 * 1024 * 1024) : null,
            },
            body: {
              cancel: async () => {
                oversizeHeaderCancelled = true;
              },
            },
            json: async () => ({}),
          };
        }
        // Stream that exceeds 16 MiB across chunks
        let chunkCount = 0;
        const bigChunk = new Uint8Array(6 * 1024 * 1024);
        return {
          ok: true,
          status: 200,
          body: {
            getReader: () => ({
              read: async () => {
                chunkCount += 1;
                if (chunkCount <= 4) {
                  return { done: false, value: bigChunk };
                }
                return { done: true, value: undefined };
              },
              cancel: async () => {
                streamReaderCancelled = true;
              },
            }),
          },
          json: async () => ({}),
        };
      },
    });

    expect(await client.findNpmCoUpgradeCandidate('pkg-404', '1.0.0', '0.4.0-alpha.1')).toBeNull();
    expect(non2xxCancelled).toBe(true);

    expect(
      await client.findNpmCoUpgradeCandidate('pkg-huge-header', '1.0.0', '0.4.0-alpha.1'),
    ).toBeNull();
    expect(oversizeHeaderCancelled).toBe(true);

    expect(
      await client.findNpmCoUpgradeCandidate('pkg-huge-stream', '1.0.0', '0.4.0-alpha.1'),
    ).toBeNull();
    expect(streamReaderCancelled).toBe(true);
  });

  it('[P0-2] blocks SSRF/HTTP-downgrade redirects and allows <= 3 same-host HTTPS hops', async () => {
    let redirectBodyCancelled = 0;
    const client = new RegistryClient({
      fetchImpl: async (url, init) => {
        expect(init?.redirect).toBe('manual');
        const href = String(url);
        const mkRedirect = (location: string) => ({
          ok: false,
          status: 302,
          headers: { get: (n: string) => (n.toLowerCase() === 'location' ? location : null) },
          body: {
            cancel: async () => {
              redirectBodyCancelled += 1;
            },
          },
          json: async () => ({}),
        });

        if (href.endsWith('/pkg-http-downgrade')) {
          return mkRedirect('http://registry.npmjs.org/pkg-http-downgrade');
        }
        if (href.endsWith('/pkg-ssrf-private')) {
          return mkRedirect('https://169.254.169.254/latest/meta-data');
        }
        if (href.endsWith('/pkg-ssrf-foreign')) {
          return mkRedirect('https://evil.example/pkg');
        }
        if (href.endsWith('/pkg-valid-hop')) {
          return mkRedirect('/pkg-valid-target');
        }
        if (href.endsWith('/pkg-valid-target')) {
          return jsonResponse({
            versions: {
              '2.0.0': { version: '2.0.0', engines: { dsh: '>=0.4.0-alpha.1' } },
            },
          });
        }
        return jsonResponse({}, 404);
      },
    });

    expect(
      await client.findNpmCoUpgradeCandidate('pkg-http-downgrade', '1.0.0', '0.4.0-alpha.1'),
    ).toBeNull();
    expect(
      await client.findNpmCoUpgradeCandidate('pkg-ssrf-private', '1.0.0', '0.4.0-alpha.1'),
    ).toBeNull();
    expect(
      await client.findNpmCoUpgradeCandidate('pkg-ssrf-foreign', '1.0.0', '0.4.0-alpha.1'),
    ).toBeNull();
    const valid = await client.findNpmCoUpgradeCandidate('pkg-valid-hop', '1.0.0', '0.4.0-alpha.1');
    expect(valid?.version).toBe('2.0.0');
    expect(redirectBodyCancelled).toBe(4);
  });

  it('[P1-1, P1-3, P1-4, P2-1] validates GitHub refs, blocks prototype pollution & loose semver, and checks bundleDependencies', async () => {
    const client = new RegistryClient({
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.includes('/repos/alice/bad-ref/releases/latest')) {
          return jsonResponse({ tag_name: '../../etc/passwd', name: 'bad\u0007ref' });
        }
        if (href.includes('/repos/alice/nested-ref/releases/latest')) {
          return jsonResponse({ tag_name: 'release/v1.5.0', name: 'Clean\u0000Title' });
        }
        if (href.includes('/alice/nested-ref/release/v1.5.0/package.json')) {
          return jsonResponse({
            name: 'nested-ref',
            version: '1.5.0',
            engines: { dsh: '>=0.4.0-alpha.1' },
          });
        }
        if (href.includes('@deepseek-ai%2Fdsh')) {
          return jsonResponse({
            'dist-tags': JSON.parse(
              '{"latest":"0.3.0","__proto__":"9.9.9","constructor":"9.9.9","alpha":"v0.4.0-alpha.1"}',
            ),
            versions: {
              '0.3.0': { version: '0.3.0', engines: { node: '>=20.11.0' } },
              'v0.4.0-alpha.1': { version: 'v0.4.0-alpha.1' },
            },
          });
        }
        if (href.endsWith('/pkg-bundle-mask')) {
          return jsonResponse({
            versions: {
              '2.0.0': {
                version: '2.0.0',
                engines: { dsh: '>=0.4.0-alpha.1' },
                bundledDependencies: [],
                bundleDependencies: ['@deepseek-ai/dsh-storage-domain'],
              },
            },
          });
        }
        return jsonResponse({}, 404);
      },
    });

    // Traversal tag_name rejected cleanly
    expect(
      await client.findGitHubCoUpgradeCandidate('github:alice/bad-ref', '1.0.0', '0.4.0-alpha.1'),
    ).toBeNull();

    // Multi-segment ref encoded per segment + control chars stripped from changelogSummary
    const nested = await client.findGitHubCoUpgradeCandidate(
      'github:alice/nested-ref',
      '1.0.0',
      '0.4.0-alpha.1',
    );
    expect(nested?.version).toBe('1.5.0');
    expect(nested?.changelogSummary).toBe('Clean Title');

    // Prototype pollution keys ignored & loose 'v0.4.0-alpha.1' rejected
    const meta = await client.getDshReleaseMetadata({ channel: 'latest' });
    expect(Object.getPrototypeOf(meta.distTags)).toBeNull();
    expect(meta.availableVersions).toEqual(['0.3.0']);

    // Empty bundledDependencies: [] must NOT mask bundleDependencies shadowing core package
    expect(
      await client.findNpmCoUpgradeCandidate('pkg-bundle-mask', '1.0.0', '0.4.0-alpha.1'),
    ).toBeNull();
  });

  it('[P1-2] normalizes loose currentVersion (v1.0.0 / 1.0.0+build.1) for comparison so same/older versions are never recommended', async () => {
    const client = new RegistryClient({
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.endsWith('/pkg-same-or-older')) {
          return jsonResponse({
            versions: {
              '0.9.0': { version: '0.9.0', engines: { dsh: '>=0.4.0-alpha.1' } },
              '1.0.0': { version: '1.0.0', engines: { dsh: '>=0.4.0-alpha.1' } },
            },
          });
        }
        if (href.includes('/repos/alice/same-ver/releases/latest')) {
          return jsonResponse({ tag_name: 'v1.0.0' });
        }
        if (href.includes('/alice/same-ver/v1.0.0/package.json')) {
          return jsonResponse({
            name: 'same-ver',
            version: '1.0.0',
            engines: { dsh: '>=0.4.0-alpha.1' },
          });
        }
        return jsonResponse({}, 404);
      },
    });

    expect(
      await client.findNpmCoUpgradeCandidate('pkg-same-or-older', 'v1.0.0', '0.4.0-alpha.1'),
    ).toBeNull();
    expect(
      await client.findNpmCoUpgradeCandidate('pkg-same-or-older', '1.0.0+build.1', '0.4.0-alpha.1'),
    ).toBeNull();
    expect(
      await client.findGitHubCoUpgradeCandidate('github:alice/same-ver', 'v1.0.0', '0.4.0-alpha.1'),
    ).toBeNull();
  });
});
