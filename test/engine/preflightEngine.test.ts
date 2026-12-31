import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PreflightService } from '../../src/core/contracts.js';
import { CommunityCatalogClient } from '../../src/engine/communityCatalog.js';
import { PreflightEngine, createPreflightEngine } from '../../src/engine/preflightEngine.js';
import { type FetchLike, RegistryClient } from '../../src/engine/registryClient.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(base: string, rel: string, content: string): void {
  const full = path.join(base, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function buildFixtureDshHome(): string {
  const dshHome = createTempDir('dsh-preflight-home-');
  const profileDir = path.join(dshHome, 'profiles', 'web');

  // Profile package.json with 5 plugins representing all 4 risk tiers + pinned state
  writeFile(
    profileDir,
    'package.json',
    JSON.stringify(
      {
        name: 'dsh-profile-web',
        dependencies: {
          'plugin-wildcard-broken': '1.0.0',
          'plugin-co-upgrade': '1.0.0',
          'plugin-pinned-co-upgrade': '1.0.0',
          'plugin-undeclared': '1.0.0',
          'plugin-compatible': '2.0.0',
        },
      },
      null,
      2,
    ),
  );

  // Profile compatibility.json with an exemption that will expire on 0.4.0-alpha.1
  writeFile(
    profileDir,
    'compatibility.json',
    JSON.stringify({
      exemptions: {
        'plugin-wildcard-broken': { dshVersion: '0.3.0' },
      },
    }),
  );

  // Preferences pinning `plugin-pinned-co-upgrade`
  writeFile(
    dshHome,
    'update-helper/preferences.json',
    JSON.stringify({
      pinnedPlugins: ['plugin-pinned-co-upgrade'],
    }),
  );

  // 1. plugin-wildcard-broken: declares peer: "*" (bypasses official SemVer gate)
  //    but uses ctx.on(..., true) + agentCarrier -> Tier 2 escalates to blocking!
  writeFile(
    profileDir,
    'node_modules/plugin-wildcard-broken/package.json',
    JSON.stringify({
      name: 'plugin-wildcard-broken',
      version: '1.0.0',
      peerDependencies: { '@deepseek-ai/dsh': '*' },
    }),
  );
  writeFile(
    profileDir,
    'node_modules/plugin-wildcard-broken/lib/index.js',
    [
      "import { agentCarrier } from '@deepseek-ai/dsh-agent';",
      "export function apply(ctx) { ctx.on('ready', () => agentCarrier, true); }",
    ].join('\n'),
  );

  // 2. plugin-co-upgrade: engines.dsh ^0.3.0 fails 0.4.0-alpha.1, registry has 2.0.0
  writeFile(
    profileDir,
    'node_modules/plugin-co-upgrade/package.json',
    JSON.stringify({
      name: 'plugin-co-upgrade',
      version: '1.0.0',
      engines: { dsh: '^0.3.0' },
    }),
  );
  writeFile(
    profileDir,
    'node_modules/plugin-co-upgrade/lib/index.js',
    'export function apply() {}\n',
  );

  // 3. plugin-pinned-co-upgrade: engines.dsh ^0.3.0 fails 0.4.0-alpha.1, registry has 1.2.0, pinned!
  writeFile(
    profileDir,
    'node_modules/plugin-pinned-co-upgrade/package.json',
    JSON.stringify({
      name: 'plugin-pinned-co-upgrade',
      version: '1.0.0',
      engines: { dsh: '^0.3.0' },
    }),
  );

  // 4. plugin-undeclared: no engines.dsh, no DSH peers, clean code -> MUST be 'unknown', NEVER 'blocking'
  writeFile(
    profileDir,
    'node_modules/plugin-undeclared/package.json',
    JSON.stringify({
      name: 'plugin-undeclared',
      version: '1.0.0',
    }),
  );
  writeFile(
    profileDir,
    'node_modules/plugin-undeclared/lib/index.js',
    'export const hello = "world";\n',
  );

  // 5. plugin-compatible: wide engines.dsh + clean code -> 'compatible'
  writeFile(
    profileDir,
    'node_modules/plugin-compatible/package.json',
    JSON.stringify({
      name: 'plugin-compatible',
      version: '2.0.0',
      engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
    }),
  );
  writeFile(
    profileDir,
    'node_modules/plugin-compatible/lib/index.js',
    "export function apply(ctx) { ctx.on('ready', () => {}, { prepend: true }); }\n",
  );

  return dshHome;
}

describe('PreflightEngine (PreflightService)', () => {
  it('enforces all 4 risk verdict levels, pinned preservation, expiring exemptions, and explainIssue', async () => {
    const dshHome = buildFixtureDshHome();

    const registryFetch: FetchLike = async (url) => {
      const href = String(url);
      if (href.includes('@deepseek-ai%2Fdsh')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            name: '@deepseek-ai/dsh',
            'dist-tags': { latest: '0.3.0', alpha: '0.4.0-alpha.1' },
            versions: {
              '0.3.0': { version: '0.3.0', engines: { node: '>=20.11.0' } },
              '0.4.0-alpha.1': {
                version: '0.4.0-alpha.1',
                engines: { node: '^24.22.3 || >=26.13.1' },
              },
            },
          }),
        };
      }
      if (href.endsWith('/plugin-co-upgrade')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            versions: {
              '1.0.0': { version: '1.0.0', engines: { dsh: '^0.3.0' } },
              '2.0.0': { version: '2.0.0', engines: { dsh: '>=0.3.0 <0.5.0-0' } },
            },
          }),
        };
      }
      if (href.endsWith('/plugin-pinned-co-upgrade')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            versions: {
              '1.0.0': { version: '1.0.0', engines: { dsh: '^0.3.0' } },
              '1.2.0': { version: '1.2.0', engines: { dsh: '>=0.3.0 <0.5.0-0' } },
            },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const catalogClient = new CommunityCatalogClient({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => [{ packageName: 'plugin-compatible', stars: 99 }],
      }),
    });

    const fakeInstallDir = path.join(dshHome, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');
    const engine: PreflightService & PreflightEngine = createPreflightEngine({
      dshHomeDir: dshHome,
      hostDetectorDeps: {
        platform: process.platform,
        execPath: process.execPath,
        versions: { node: '24.22.3' },
        hostDshVersion: '0.3.0',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
      },
      registryClient: new RegistryClient({ fetchImpl: registryFetch }),
      communityCatalog: catalogClient,
    });

    const report = await engine.runPreflight({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'web',
    });

    expect(report.targetDshVersion).toBe('0.4.0-alpha.1');
    expect(report.isDowngrade).toBe(false);
    expect(report.hasHardHostBlocker).toBe(false);
    expect(report.catalogDegraded).toBe(false);
    expect(report.counts).toEqual({
      total: 5,
      blocking: 1,
      coUpgradeAvailable: 2,
      unknown: 1,
      compatible: 1,
      quarantined: 0,
    });

    // Verify risk verdicts & recommended actions
    const byPkg = new Map(report.plugins.map((p) => [p.packageName, p]));

    const wildcardBroken = byPkg.get('plugin-wildcard-broken');
    expect(wildcardBroken?.risk).toBe('blocking');
    expect(wildcardBroken?.recommendedAction).toBe('quarantine');
    expect(
      wildcardBroken?.staticHits.some((h) => h.ruleId === 'cordis-ctx-on-boolean-third-arg'),
    ).toBe(true);
    expect(wildcardBroken?.staticHits.some((h) => h.ruleId === 'dsh-agent-carrier-removed')).toBe(
      true,
    );

    const coUpgrade = byPkg.get('plugin-co-upgrade');
    expect(coUpgrade?.risk).toBe('co-upgrade-available');
    expect(coUpgrade?.coUpgradeCandidate?.version).toBe('2.0.0');
    expect(coUpgrade?.recommendedAction).toBe('co-upgrade');

    const pinnedCoUpgrade = byPkg.get('plugin-pinned-co-upgrade');
    expect(pinnedCoUpgrade?.risk).toBe('co-upgrade-available');
    expect(pinnedCoUpgrade?.pinned).toBe(true);
    expect(pinnedCoUpgrade?.coUpgradeCandidate?.version).toBe('1.2.0');
    expect(pinnedCoUpgrade?.recommendedAction).toBe('skip-pinned');

    const undeclared = byPkg.get('plugin-undeclared');
    expect(undeclared?.risk).toBe('unknown');
    expect(undeclared?.recommendedAction).toBe('keep');

    const compatible = byPkg.get('plugin-compatible');
    expect(compatible?.risk).toBe('compatible');
    expect(compatible?.recommendedAction).toBe('keep');
    expect(compatible?.communityMeta?.stars).toBe(99);
    expect(compatible?.communityMeta?.dshPluginAppUrl).toBe(
      'https://dshplugin.app/plugins/plugin-compatible',
    );

    // Expiring exemption warning must appear in hostGates
    expect(report.hostGates.some((g) => g.code === 'EXEMPTIONS_WILL_EXPIRE')).toBe(true);

    // explainIssue by ruleId
    const ruleExplanation = await engine.explainIssue({
      ruleId: 'cordis-ctx-on-boolean-third-arg',
    });
    expect(ruleExplanation.found).toBe(true);
    expect(ruleExplanation.introducedInDsh).toBe('0.4.0-alpha.1');
    expect(ruleExplanation.upgradeGuideUrl).toMatch(/^https:\/\//);

    // explainPluginIssue by packageName (static hit)
    const pluginExplanation = await engine.explainPluginIssue({
      packageName: 'plugin-wildcard-broken',
    });
    expect(pluginExplanation.found).toBe(true);
    expect(pluginExplanation.ruleId).toBeDefined();
    expect(pluginExplanation.summary).toContain('lib/index.js');

    // explainIssue for pinned co-upgrade plugin
    const pinnedExplanation = await engine.explainIssue({
      packageName: 'plugin-pinned-co-upgrade',
    });
    expect(pinnedExplanation.found).toBe(true);
    expect(pinnedExplanation.remediation).toContain('pinned');

    // explainIssue for missing plugin
    const missing = await engine.explainIssue({ packageName: 'does-not-exist' });
    expect(missing.found).toBe(false);

    // getLatestReleaseInfo & getStatus
    const latest = await engine.getLatestReleaseInfo({ channel: 'alpha' });
    expect(latest.version).toBe('0.4.0-alpha.1');
    expect(latest.breakingChangesCount).toBeGreaterThan(0);

    const status = await engine.getStatus({ targetDshVersion: '0.4.0-alpha.1', profile: 'web' });
    expect(status.target.targetVersion).toBe('0.4.0-alpha.1');
    expect(status.target.isUpToDate).toBe(false);
  });

  it('supports offline mode with graceful degradation and detects downgrades', async () => {
    const dshHome = buildFixtureDshHome();
    const fakeInstallDir = path.join(dshHome, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');

    const engine = new PreflightEngine({
      dshHomeDir: dshHome,
      hostDetectorDeps: {
        platform: process.platform,
        execPath: process.execPath,
        versions: { node: '20.11.0' },
        hostDshVersion: '0.4.0-alpha.1',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
      },
      registryClient: new RegistryClient({
        fetchImpl: async () => {
          throw new Error('Network unreachable');
        },
      }),
      communityCatalog: new CommunityCatalogClient({
        fetchImpl: async () => {
          throw new Error('Network unreachable');
        },
      }),
    });

    const report = await engine.runPreflight({
      targetDshVersion: '0.3.0',
      profile: 'web',
      offline: true,
    });

    expect(report.isDowngrade).toBe(true);
    expect(report.catalogDegraded).toBe(true);
    expect(report.plugins.length).toBe(5);
  });

  it('surfaces hard host blockers (NODE_VERSION_TOO_LOW and CORE_PACKAGE_SHADOWED) through PreflightEngine', async () => {
    const dshHome = createTempDir('dsh-preflight-blocker-');
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const fakeInstallDir = path.join(dshHome, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');

    writeFile(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'dsh-profile-web',
        dependencies: { 'shadowing-plugin': '1.0.0' },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/shadowing-plugin/package.json',
      JSON.stringify({
        name: 'shadowing-plugin',
        version: '1.0.0',
        engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
        dependencies: { '@deepseek-ai/dsh-storage-domain': '^0.3.0' },
      }),
    );

    const engine = new PreflightEngine({
      dshHomeDir: dshHome,
      hostDetectorDeps: {
        platform: process.platform,
        execPath: process.execPath,
        versions: { node: '22.14.0' },
        hostDshVersion: '0.3.0',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
      },
      registryClient: new RegistryClient({
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            name: '@deepseek-ai/dsh',
            'dist-tags': { alpha: '0.4.0-alpha.1' },
            versions: {
              '0.4.0-alpha.1': {
                version: '0.4.0-alpha.1',
                engines: { node: '^24.22.3 || >=26.13.1' },
              },
            },
          }),
        }),
      }),
      communityCatalog: new CommunityCatalogClient({
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }),
      }),
    });

    const report = await engine.runPreflight({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'web',
    });

    expect(report.hasHardHostBlocker).toBe(true);
    expect(report.hostGates.some((g) => g.code === 'NODE_VERSION_TOO_LOW')).toBe(true);
    expect(report.hostGates.some((g) => g.code === 'CORE_PACKAGE_SHADOWED')).toBe(true);
    expect(report.plugins[0]?.risk).toBe('blocking');
    expect(report.plugins[0]?.warnings.shadowsCorePackages).toEqual([
      '@deepseek-ai/dsh-storage-domain',
    ]);
  });

  it('[P1-11, P1-12, P1-13, P2-6] enforces offline Node floor, profile/manifest shadowing, getStatus metadata, and non-mutating explainIssue', async () => {
    const dshHome = createTempDir('dsh-preflight-r2-');
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const fakeInstallDir = path.join(dshHome, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');

    // Profile directly installs @deepseek-ai/dsh-storage-domain in node_modules (#13385)
    writeFile(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'dsh-profile-web',
        dependencies: {
          'disabled-by-id-plugin': '1.0.0',
          'manifest-only-shadow': '1.0.0',
        },
      }),
    );
    writeFile(
      profileDir,
      'cordis.patch.yml',
      [
        '- insert:',
        '    - id: custom-disabled-id',
        '      name: disabled-by-id-plugin',
        '      disabled: true',
      ].join('\n'),
    );
    writeFile(
      profileDir,
      'node_modules/disabled-by-id-plugin/package.json',
      JSON.stringify({
        name: 'disabled-by-id-plugin',
        version: '1.0.0',
        engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/@deepseek-ai/dsh-storage-domain/package.json',
      JSON.stringify({ name: '@deepseek-ai/dsh-storage-domain', version: '0.3.0' }),
    );

    const engine = new PreflightEngine({
      dshHomeDir: dshHome,
      hostDetectorDeps: {
        platform: process.platform,
        env: { PATH: '' },
        execPath: process.execPath,
        versions: { node: '18.20.4' },
        hostDshVersion: '0.3.0',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
      },
      registryClient: new RegistryClient({
        fetchImpl: async () => {
          throw new Error('offline');
        },
      }),
      communityCatalog: new CommunityCatalogClient({
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }),
      }),
    });

    // getStatus must report offlineDegraded: true when registry fails even if catalog succeeds
    const status = await engine.getStatus({ targetDshVersion: '0.4.0-alpha.1', profile: 'web' });
    expect(status.target.offlineDegraded).toBe(true);
    expect(status.report.hasHardHostBlocker).toBe(true);
    expect(status.report.hostGates.some((g) => g.code === 'NODE_VERSION_TOO_LOW')).toBe(true);
    expect(status.report.hostGates.some((g) => g.code === 'CORE_PACKAGE_SHADOWED')).toBe(true);

    // disabled-by-id-plugin must be detected as disabled
    const disabledPlugin = status.report.plugins.find(
      (p) => p.packageName === 'disabled-by-id-plugin',
    );
    expect(disabledPlugin?.enabled).toBe(false);

    // explainIssue with invalid targetDshVersion returns found: false without throwing
    const badVer = await engine.explainIssue({
      packageName: 'disabled-by-id-plugin',
      targetDshVersion: 'not-a-semver',
    });
    expect(badVer.found).toBe(false);

    // Fallback manifest shadowing when installPath is absent
    const manifestOnlyEngine = new PreflightEngine({
      dshHomeDir: dshHome,
      hostDetectorDeps: {
        platform: process.platform,
        execPath: process.execPath,
        versions: { node: '24.22.3' },
        hostDshVersion: '0.3.0',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
      },
      registryClient: new RegistryClient({
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            'dist-tags': { alpha: '0.4.0-alpha.1' },
            time: { '0.4.0-alpha.1': '2026-12-20T00:00:00.000Z' },
            versions: {
              '0.4.0-alpha.1': { version: '0.4.0-alpha.1', engines: { node: '>=20.11.0' } },
            },
          }),
        }),
      }),
      communityCatalog: new CommunityCatalogClient({
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }),
      }),
      discoverPlugins: async () => [
        {
          id: 'virtual-shadow',
          packageName: 'virtual-shadow',
          displayName: 'virtual-shadow',
          source: 'npm',
          currentVersion: '1.0.0',
          enabled: true,
          pinned: false,
          quarantined: false,
          fiberState: 'active',
          manifest: {
            name: 'virtual-shadow',
            version: '1.0.0',
            engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
            dependencies: { '@deepseek-ai/dsh-storage-domain': '^0.3.0' },
          },
        },
      ],
    });

    const onlineStatus = await manifestOnlyEngine.getStatus({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'web',
    });
    expect(onlineStatus.target.publishedAt).toBe('2026-12-20T00:00:00.000Z');
    expect(onlineStatus.target.releaseNotesUrl).toBe(
      'https://github.com/deepseek-ai/deepseek-harness/releases/tag/v0.4.0-alpha.1',
    );
    expect(onlineStatus.report.plugins[0]?.risk).toBe('blocking');
    expect(onlineStatus.report.plugins[0]?.warnings.shadowsCorePackages).toEqual([
      '@deepseek-ai/dsh-storage-domain',
    ]);
  });

  it('excludes already-quarantined plugins from active risk counts while tracking them in counts.quarantined', async () => {
    const dshHome = createTempDir('dsh-preflight-quarantined-');
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const fakeInstallDir = path.join(dshHome, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');

    writeFile(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'dsh-profile-web',
        dependencies: {
          'plugin-active-blocking': '1.0.0',
          'plugin-quarantined-blocking': '1.0.0',
          'plugin-compatible': '2.0.0',
        },
      }),
    );
    writeFile(
      dshHome,
      'update-helper/quarantine/web.json',
      JSON.stringify({
        version: 1,
        records: [
          {
            id: 'plugin-quarantined-blocking',
            packageName: 'plugin-quarantined-blocking',
            displayName: 'Quarantined Blocking',
            previousVersion: '1.0.0',
            previousEnabled: true,
            quarantinedAt: '2026-12-20T00:00:00.000Z',
            reason: 'Previously quarantined on earlier upgrade',
            targetDshVersion: '0.4.0-alpha.1',
          },
        ],
      }),
    );

    writeFile(
      profileDir,
      'node_modules/plugin-active-blocking/package.json',
      JSON.stringify({
        name: 'plugin-active-blocking',
        version: '1.0.0',
        engines: { dsh: '^0.3.0' },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/plugin-quarantined-blocking/package.json',
      JSON.stringify({
        name: 'plugin-quarantined-blocking',
        version: '1.0.0',
        engines: { dsh: '^0.3.0' },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/plugin-compatible/package.json',
      JSON.stringify({
        name: 'plugin-compatible',
        version: '2.0.0',
        engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
      }),
    );

    const engine = createPreflightEngine({
      dshHomeDir: dshHome,
      hostDetectorDeps: {
        platform: process.platform,
        execPath: process.execPath,
        versions: { node: '24.22.3' },
        hostDshVersion: '0.3.0',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
      },
      registryClient: new RegistryClient({
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      }),
      communityCatalog: new CommunityCatalogClient({
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }),
      }),
    });

    const report = await engine.runPreflight({
      targetDshVersion: '0.4.0-alpha.1',
      profile: 'web',
      offline: true,
    });

    expect(report.counts).toEqual({
      total: 3,
      blocking: 1,
      coUpgradeAvailable: 0,
      unknown: 0,
      compatible: 1,
      quarantined: 1,
    });
    expect(
      report.plugins.find((p) => p.packageName === 'plugin-quarantined-blocking')?.quarantined,
    ).toBe(true);
    expect(
      report.plugins.find((p) => p.packageName === 'plugin-active-blocking')?.quarantined,
    ).toBe(false);
  });

  it('eliminates source-code static-scan self false positives for dsh-update-helper while preserving SemVer & manifest checks', async () => {
    const dshHome = createTempDir('dsh-preflight-self-scan-');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    const fakeInstallDir = path.join(dshHome, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');

    writeFile(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'dsh-profile-desktop',
        dependencies: {
          'dsh-update-helper': '0.1.4',
          '@fangwenky/dsh-update-helper': '0.1.4',
        },
      }),
    );

    const probeCode = [
      "export function probe(ctx) { ctx.inject(['connection', 'connection.authentication'], () => {}); }",
      "export const LEGACY_KEY = 'remote.webServer';",
      'export const REGEX = /\\boverridePreset\\b/;',
    ].join('\n');

    writeFile(
      profileDir,
      'node_modules/dsh-update-helper/package.json',
      JSON.stringify({
        name: 'dsh-update-helper',
        version: '0.1.4',
        engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    );
    writeFile(profileDir, 'node_modules/dsh-update-helper/lib/host/plugin.js', probeCode);

    writeFile(
      profileDir,
      'node_modules/@fangwenky/dsh-update-helper/package.json',
      JSON.stringify({
        name: '@fangwenky/dsh-update-helper',
        version: '0.1.4',
        engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/@fangwenky/dsh-update-helper/lib/host/plugin.js',
      probeCode,
    );

    const engine = createPreflightEngine({
      dshHomeDir: dshHome,
      hostDetectorDeps: {
        platform: process.platform,
        execPath: process.execPath,
        versions: { node: '24.22.3' },
        hostDshVersion: '0.3.0-rc.5',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
      },
      registryClient: new RegistryClient({
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      }),
      communityCatalog: new CommunityCatalogClient({
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }),
      }),
    });

    // 0.3.0-rc.5 -> 0.4.0-rc.1: both self packages must classify as compatible with 0 blocking hits
    const report = await engine.runPreflight({
      targetDshVersion: '0.4.0-rc.1',
      profile: 'desktop',
      offline: true,
    });

    expect(report.counts.blocking).toBe(0);
    expect(report.counts.compatible).toBe(2);

    for (const pkgName of ['dsh-update-helper', '@fangwenky/dsh-update-helper']) {
      const item = report.plugins.find((p) => p.packageName === pkgName);
      expect(item?.risk).toBe('compatible');
      expect(item?.recommendedAction).toBe('keep');
      expect(item?.staticHits).toHaveLength(0);
      expect(item?.warnings.overridesPresetOrProjection).toBe(false);
      expect(
        item?.reasons.some((r) => r.includes('Built-in cross-version compatibility layer')),
      ).toBe(true);
    }

    // SemVer incompatibility (0.5.0 outside >=0.2.1-rc.2 <0.5.0-0) must STILL be flagged honestly
    const outOfRangeReport = await engine.runPreflight({
      targetDshVersion: '0.5.0',
      profile: 'desktop',
      offline: true,
    });
    expect(outOfRangeReport.counts.blocking).toBe(2);
    expect(
      outOfRangeReport.plugins.every(
        (p) => p.risk === 'blocking' && p.recommendedAction === 'quarantine',
      ),
    ).toBe(true);

    // Manifest / file-tree hazards (e.g. core shadowing & native .node addon) must STILL be caught on self package
    writeFile(
      profileDir,
      'node_modules/dsh-update-helper/package.json',
      JSON.stringify({
        name: 'dsh-update-helper',
        version: '0.1.4',
        engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
        dependencies: { '@deepseek-ai/dsh-storage-domain': '^0.3.0' },
      }),
    );
    writeFile(profileDir, 'node_modules/dsh-update-helper/native/addon.node', 'ELF');

    const hazardReport = await engine.runPreflight({
      targetDshVersion: '0.4.0-rc.1',
      profile: 'desktop',
      offline: true,
    });
    const selfWithHazard = hazardReport.plugins.find((p) => p.packageName === 'dsh-update-helper');
    expect(selfWithHazard?.risk).toBe('blocking');
    expect(selfWithHazard?.staticHits.some((h) => h.ruleId === 'core-package-shadowing-risk')).toBe(
      true,
    );
    expect(selfWithHazard?.staticHits.some((h) => h.ruleId === 'native-node-addon-detected')).toBe(
      true,
    );
  });

  it('syncs enabled/disabled plugin state from dsh.profile.bundles, cordis.patch.yml inserts, and hostInventory', async () => {
    const dshHome = createTempDir('dsh-preflight-bundles-');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    const fakeInstallDir = path.join(dshHome, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh');

    // Case 1: Profile WITH dsh.profile.bundles
    writeFile(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'dsh-profile-desktop',
        dependencies: {
          'bundle-in-list': '1.0.0',
          'bundle-disabled-by-ui': '1.0.0',
          'bundle-explicit-patch-insert': '1.0.0',
          'bundle-host-inv-disabled': '1.0.0',
          'non-bundle-library': '1.0.0',
        },
        dsh: {
          profile: {
            bundles: ['bundle-in-list', 'bundle-host-inv-disabled'],
          },
        },
      }),
    );

    writeFile(
      profileDir,
      'cordis.patch.yml',
      ['- insert:', '    - id: explicit-patch-id', '      name: bundle-explicit-patch-insert'].join(
        '\n',
      ),
    );

    for (const bundleName of [
      'bundle-in-list',
      'bundle-disabled-by-ui',
      'bundle-explicit-patch-insert',
      'bundle-host-inv-disabled',
    ]) {
      writeFile(
        profileDir,
        `node_modules/${bundleName}/package.json`,
        JSON.stringify({
          name: bundleName,
          version: '1.0.0',
          engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        }),
      );
    }

    writeFile(
      profileDir,
      'node_modules/non-bundle-library/package.json',
      JSON.stringify({
        name: 'non-bundle-library',
        version: '1.0.0',
        engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
      }),
    );

    const engineWithBundles = createPreflightEngine({
      dshHomeDir: dshHome,
      hostContext: {
        inject: () => undefined,
        pluginInventory: {
          listPlugins: () => [
            {
              id: 'bundle-host-inv-disabled',
              packageName: 'bundle-host-inv-disabled',
              state: 'disabled',
            },
          ],
        },
      },
      hostDetectorDeps: {
        platform: process.platform,
        execPath: process.execPath,
        versions: { node: '24.22.3' },
        hostDshVersion: '0.3.0-rc.5',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
      },
      registryClient: new RegistryClient({
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      }),
      communityCatalog: new CommunityCatalogClient({
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }),
      }),
    });

    const reportWithBundles = await engineWithBundles.runPreflight({
      targetDshVersion: '0.4.0-rc.1',
      profile: 'desktop',
      offline: true,
    });

    const byPkg = new Map(reportWithBundles.plugins.map((p) => [p.packageName, p]));
    expect(byPkg.get('bundle-in-list')?.enabled).toBe(true);
    expect(byPkg.get('bundle-disabled-by-ui')?.enabled).toBe(false);
    expect(byPkg.get('bundle-disabled-by-ui')?.fiberState).toBe('disabled');
    expect(byPkg.get('bundle-explicit-patch-insert')?.enabled).toBe(true);
    expect(byPkg.get('bundle-host-inv-disabled')?.enabled).toBe(false);
    expect(byPkg.get('bundle-host-inv-disabled')?.fiberState).toBe('disabled');
    expect(byPkg.get('non-bundle-library')?.enabled).toBe(true);

    // Case 2: Profile WITHOUT dsh.profile.bundles preserves backward-compatible enabled: true default
    const legacyProfileDir = path.join(dshHome, 'profiles', 'legacy');
    writeFile(
      legacyProfileDir,
      'package.json',
      JSON.stringify({
        name: 'dsh-profile-legacy',
        dependencies: {
          'legacy-bundle-plugin': '1.0.0',
        },
      }),
    );
    writeFile(
      legacyProfileDir,
      'node_modules/legacy-bundle-plugin/package.json',
      JSON.stringify({
        name: 'legacy-bundle-plugin',
        version: '1.0.0',
        engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    );

    const legacyReport = await engineWithBundles.runPreflight({
      targetDshVersion: '0.4.0-rc.1',
      profile: 'legacy',
      offline: true,
    });
    expect(
      legacyReport.plugins.find((p) => p.packageName === 'legacy-bundle-plugin')?.enabled,
    ).toBe(true);
  });

  it('populates availableUpdate for standalone daily plugin updates even when DSH is already up-to-date while keeping 4-tier risk untouched', async () => {
    const tmp = createTempDir('dsh-preflight-daily-updates-');
    const dshHome = path.join(tmp, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    const makeJsonResponse = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });

    writeFile(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'dsh-profile-desktop',
        dependencies: {
          'daily-compat-plugin': '^1.0.0',
          'daily-future-plugin': '^1.0.0',
          'daily-local-plugin': 'file:../local-dev',
        },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/daily-compat-plugin/package.json',
      JSON.stringify({
        name: 'daily-compat-plugin',
        version: '1.0.0',
        engines: { dsh: '>=0.3.0 <0.5.0' },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/daily-future-plugin/package.json',
      JSON.stringify({
        name: 'daily-future-plugin',
        version: '1.0.0',
        engines: { dsh: '>=0.3.0 <0.5.0' },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/daily-local-plugin/package.json',
      JSON.stringify({
        name: 'daily-local-plugin',
        version: '1.0.0',
      }),
    );

    const registryClient = new RegistryClient({
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.includes('@deepseek-ai%2Fdsh')) {
          return makeJsonResponse({
            'dist-tags': { latest: '0.3.2' },
            versions: { '0.3.2': { version: '0.3.2', engines: { node: '>=20.11.0' } } },
            time: { '0.3.2': '2026-06-01T00:00:00.000Z' },
          });
        }
        if (href.endsWith('/daily-compat-plugin')) {
          return makeJsonResponse({
            time: { '1.2.0': '2026-06-10T00:00:00.000Z' },
            versions: {
              '1.0.0': { version: '1.0.0', engines: { dsh: '>=0.3.0 <0.5.0' } },
              '1.2.0': { version: '1.2.0', engines: { dsh: '>=0.3.0 <0.5.0' } },
            },
          });
        }
        if (href.endsWith('/daily-future-plugin')) {
          return makeJsonResponse({
            time: { '2.0.0': '2026-06-12T00:00:00.000Z' },
            versions: {
              '1.0.0': { version: '1.0.0', engines: { dsh: '>=0.3.0 <0.5.0' } },
              '2.0.0': { version: '2.0.0', engines: { dsh: '>=0.5.0' } },
            },
          });
        }
        return makeJsonResponse({}, 404);
      },
    });

    const fakeInstallDir = path.join(tmp, 'install');
    writeFile(
      fakeInstallDir,
      'package.json',
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.2' }),
    );

    const engine = createPreflightEngine({
      dshHomeDir: dshHome,
      registryClient,
      communityCatalog: new CommunityCatalogClient({
        fetchImpl: async () => makeJsonResponse({}, 404),
      }),
      hostDetectorDeps: {
        platform: process.platform,
        execPath: process.execPath,
        versions: { node: '22.15.0' },
        hostDshVersion: '0.3.2',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
        env: { DSH_HOME: dshHome },
      },
    });

    const summary = await engine.getStatus({ profile: 'desktop' });
    expect(summary.target.isUpToDate).toBe(true);
    expect(summary.report.targetDshVersion).toBe('0.3.2');

    const compat = summary.report.plugins.find((p) => p.packageName === 'daily-compat-plugin');
    expect(compat?.risk).toBe('compatible');
    expect(compat?.coUpgradeCandidate).toBeUndefined();
    expect(compat?.availableUpdate).toMatchObject({
      latestCompatibleVersion: '1.2.0',
      latestVersion: '1.2.0',
      source: 'npm',
      compatibleWithCurrentDsh: true,
    });

    const future = summary.report.plugins.find((p) => p.packageName === 'daily-future-plugin');
    expect(future?.risk).toBe('compatible');
    expect(future?.coUpgradeCandidate).toBeUndefined();
    expect(future?.availableUpdate).toMatchObject({
      latestVersion: '2.0.0',
      source: 'npm',
      compatibleWithCurrentDsh: false,
    });
    expect(future?.availableUpdate?.latestCompatibleVersion).toBeUndefined();

    const local = summary.report.plugins.find((p) => p.packageName === 'daily-local-plugin');
    expect(local?.availableUpdate).toBeUndefined();
  });

  it('[P0-1] puts blocking high-severity static scan reason first even when SemVer peerDependencies satisfy target DSH', async () => {
    const tmp = createTempDir('dsh-preflight-p0-1-');
    const dshHome = path.join(tmp, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    const fakeInstallDir = path.join(tmp, 'install');

    writeFile(
      fakeInstallDir,
      'package.json',
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.2' }),
    );
    writeFile(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'dsh-profile-desktop',
        dependencies: { 'dsh-context': '^0.47.0' },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/dsh-context/package.json',
      JSON.stringify({
        name: 'dsh-context',
        version: '0.47.0',
        peerDependencies: {
          '@deepseek-ai/dsh': '>=0.3.0 <0.5.0',
          '@deepseek-ai/dsh-agent': '>=0.3.0 <0.5.0',
          '@deepseek-ai/dsh-core': '>=0.3.0 <0.5.0',
        },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/dsh-context/index.js',
      "export function apply(ctx) { ctx.on('ready', () => {}, true); }\n",
    );

    const engine = createPreflightEngine({
      dshHomeDir: dshHome,
      hostDetectorDeps: {
        platform: process.platform,
        execPath: process.execPath,
        versions: { node: '22.15.0' },
        hostDshVersion: '0.3.2',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
      },
      registryClient: new RegistryClient({
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      }),
      communityCatalog: new CommunityCatalogClient({
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }),
      }),
    });

    const report = await engine.runPreflight({
      targetDshVersion: '0.4.0-rc.2',
      profile: 'desktop',
      offline: true,
    });

    const ctxPlugin = report.plugins.find((p) => p.packageName === 'dsh-context');
    expect(ctxPlugin).toBeDefined();
    expect(ctxPlugin?.risk).toBe('blocking');
    expect(ctxPlugin?.reasons[0]).toMatch(/^Static scan \[cordis-ctx-on-boolean-third-arg\]/);
    expect(ctxPlugin?.reasons[0]).not.toContain('satisfy target DSH');
    expect(ctxPlugin?.reasons.some((r) => r.includes('satisfy target DSH'))).toBe(true);
  });

  it('[P0-5] detects upstream updates for GitHub plugins with legacy #semver: or +build specs', async () => {
    const tmp = createTempDir('dsh-preflight-p0-5-');
    const dshHome = path.join(tmp, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    const fakeInstallDir = path.join(tmp, 'install');
    const makeJsonResponse = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });

    writeFile(
      fakeInstallDir,
      'package.json',
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.2' }),
    );
    writeFile(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'dsh-profile-desktop',
        dependencies: {
          'gh-semver-plugin': 'github:Alice/Semver-Plugin#semver:^1.0.0',
          'gh-build-plugin': 'github:Bob/Build-Plugin#v1.0.0+build.1',
        },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/gh-semver-plugin/package.json',
      JSON.stringify({
        name: 'gh-semver-plugin',
        version: '1.0.0',
        engines: { dsh: '>=0.3.0 <0.4.0-0' },
      }),
    );
    writeFile(
      profileDir,
      'node_modules/gh-build-plugin/package.json',
      JSON.stringify({
        name: 'gh-build-plugin',
        version: '1.0.0',
        engines: { dsh: '>=0.3.0 <0.4.0-0' },
      }),
    );

    const registryClient = new RegistryClient({
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.includes('repos/Alice/Semver-Plugin/releases/latest')) {
          return makeJsonResponse({
            tag_name: 'v2.0.0',
            published_at: '2026-07-01T00:00:00.000Z',
          });
        }
        if (href.includes('raw.githubusercontent.com/Alice/Semver-Plugin/v2.0.0/package.json')) {
          return makeJsonResponse({
            name: 'gh-semver-plugin',
            version: '2.0.0',
            engines: { dsh: '>=0.4.0-rc.1 <0.5.0' },
          });
        }
        if (href.includes('repos/Bob/Build-Plugin/releases/latest')) {
          return makeJsonResponse({
            tag_name: 'v2.1.0',
            published_at: '2026-07-01T00:00:00.000Z',
          });
        }
        if (href.includes('raw.githubusercontent.com/Bob/Build-Plugin/v2.1.0/package.json')) {
          return makeJsonResponse({
            name: 'gh-build-plugin',
            version: '2.1.0',
            engines: { dsh: '>=0.4.0-rc.1 <0.5.0' },
          });
        }
        return makeJsonResponse({}, 404);
      },
    });

    const engine = createPreflightEngine({
      dshHomeDir: dshHome,
      registryClient,
      communityCatalog: new CommunityCatalogClient({
        fetchImpl: async () => makeJsonResponse([], 200),
      }),
      hostDetectorDeps: {
        platform: process.platform,
        execPath: process.execPath,
        versions: { node: '22.15.0' },
        hostDshVersion: '0.3.2',
        installDir: fakeInstallDir,
        resolveDshPackageJsonPath: () => path.join(fakeInstallDir, 'package.json'),
      },
    });

    const report = await engine.runPreflight({
      targetDshVersion: '0.4.0-rc.2',
      profile: 'desktop',
      offline: false,
    });

    const semverPlugin = report.plugins.find((p) => p.packageName === 'gh-semver-plugin');
    expect(semverPlugin?.risk).toBe('co-upgrade-available');
    expect(semverPlugin?.coUpgradeCandidate?.version).toBe('2.0.0');
    expect(semverPlugin?.coUpgradeCandidate?.githubSpec).toBe('github:Alice/Semver-Plugin#v2.0.0');

    const buildPlugin = report.plugins.find((p) => p.packageName === 'gh-build-plugin');
    expect(buildPlugin?.risk).toBe('co-upgrade-available');
    expect(buildPlugin?.coUpgradeCandidate?.version).toBe('2.1.0');
    expect(buildPlugin?.coUpgradeCandidate?.githubSpec).toBe('github:Bob/Build-Plugin#v2.1.0');
  });
});
