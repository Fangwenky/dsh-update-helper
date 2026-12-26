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
  });
});
