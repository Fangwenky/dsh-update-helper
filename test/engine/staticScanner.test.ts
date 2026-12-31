import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_SCAN_FILE_BYTES,
  MAX_SNIPPET_LENGTH,
  loadBreakingRuleset,
  sanitizeScanSnippet,
  scanCordisPatchFile,
  scanPluginDirectory,
  selectActiveBreakingRules,
} from '../../src/engine/staticScanner.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixture(rootDir: string, relPath: string, content: string | Uint8Array): string {
  const full = path.join(rootDir, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('staticScanner', () => {
  it('activates only rules in (currentDsh, targetDsh] plus crossVersion hazards', () => {
    const ruleset = loadBreakingRuleset();

    const rules030To040 = selectActiveBreakingRules(ruleset, '0.3.0', '0.4.0-alpha.1');
    const ids030To040 = new Set(rules030To040.map((r) => r.id));

    // v0.4.0-alpha.1 rules are active
    expect(ids030To040.has('cordis-ctx-on-boolean-third-arg')).toBe(true);
    expect(ids030To040.has('dsh-agent-carrier-removed')).toBe(true);
    expect(ids030To040.has('associated-service-dot-to-colon-separator')).toBe(true);
    // crossVersion rules are always active
    expect(ids030To040.has('core-package-shadowing-risk')).toBe(true);
    expect(ids030To040.has('native-node-addon-detected')).toBe(true);
    // Earlier rules already passed at 0.3.0 must NOT be active
    expect(ids030To040.has('dsh-client-ui-rewind-removed')).toBe(false);
    expect(ids030To040.has('bundle-info-updatable-changed')).toBe(false);

    // Downgrade 0.4.0-alpha.1 -> 0.3.0 activates only crossVersion rules
    const downgradeRules = selectActiveBreakingRules(ruleset, '0.4.0-alpha.1', '0.3.0');
    expect(downgradeRules.every((r) => r.crossVersion)).toBe(true);
    expect(downgradeRules.length).toBeGreaterThanOrEqual(2);
  });

  it('strictly honors rule.manifestSections: #13385 core shadowing flags dependencies/optional/bundled but NEVER peerDependencies', () => {
    const ruleset = loadBreakingRuleset();
    const activeRules = selectActiveBreakingRules(ruleset, '0.3.0', '0.4.0-alpha.1');

    // Safe plugin declaring @deepseek-ai/dsh-storage-domain ONLY in peerDependencies
    const safePluginDir = createTempDir('dsh-scan-safe-peer-');
    writeFixture(
      safePluginDir,
      'package.json',
      JSON.stringify(
        {
          name: 'safe-peer-plugin',
          version: '1.0.0',
          peerDependencies: {
            '@deepseek-ai/dsh-storage-domain': '*',
            '@deepseek-ai/cordis': '*',
          },
          devDependencies: {
            '@deepseek-ai/dsh-agent': '^0.3.0',
          },
        },
        null,
        2,
      ),
    );
    const safeResult = scanPluginDirectory(safePluginDir, activeRules);
    expect(safeResult.hits.filter((h) => h.ruleId === 'core-package-shadowing-risk')).toHaveLength(
      0,
    );
    expect(safeResult.warnings.shadowsCorePackages).toEqual([]);

    // Unsafe plugin declaring core packages in dependencies, optionalDependencies, and bundledDependencies
    const badPluginDir = createTempDir('dsh-scan-bad-shadow-');
    writeFixture(
      badPluginDir,
      'package.json',
      JSON.stringify(
        {
          name: 'bad-shadow-plugin',
          version: '1.0.0',
          dependencies: {
            '@deepseek-ai/dsh-storage-domain': '^0.3.0',
          },
          optionalDependencies: {
            '@deepseek-ai/cordis': '^0.3.0',
          },
          bundledDependencies: ['@deepseek-ai/dsh-agent'],
          peerDependencies: {
            '@deepseek-ai/dsh-core': '*',
          },
        },
        null,
        2,
      ),
    );
    const badResult = scanPluginDirectory(badPluginDir, activeRules);
    const shadowHits = badResult.hits.filter((h) => h.ruleId === 'core-package-shadowing-risk');
    expect(shadowHits).toHaveLength(3);
    expect(badResult.warnings.shadowsCorePackages).toEqual([
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-agent',
      '@deepseek-ai/dsh-storage-domain',
    ]);
    // peerDependencies.@deepseek-ai/dsh-core must NOT be flagged
    expect(badResult.warnings.shadowsCorePackages).not.toContain('@deepseek-ai/dsh-core');
  });

  it('catches peer:"*" bypass patterns (ctx.on boolean, agentCarrier, rewind, native .node, double-mount, Preset/Projection) with exact file/line/snippet', () => {
    const ruleset = loadBreakingRuleset();
    const activeRules = selectActiveBreakingRules(ruleset, '0.2.1-rc.2', '0.4.0-alpha.1');
    const pluginDir = createTempDir('dsh-scan-bypass-');

    writeFixture(
      pluginDir,
      'package.json',
      JSON.stringify({
        name: 'wildcard-bypass-plugin',
        version: '1.0.0',
        peerDependencies: { '@deepseek-ai/dsh': '*' },
      }),
    );
    writeFixture(
      pluginDir,
      'lib/index.js',
      [
        "import { agentCarrier } from '@deepseek-ai/dsh-agent';",
        "import '@deepseek-ai/dsh-client-ui-rewind';",
        'export function apply(ctx) {',
        "  ctx.on('ready', () => console.log(agentCarrier), true);",
        "  ctx.preset.override('default', { model: 'x' });",
        '}',
      ].join('\n'),
    );
    // Fake native addon binary (must NOT be read as UTF-8)
    writeFixture(pluginDir, 'build/Release/binding.node', new Uint8Array([0x00, 0x01, 0x02, 0xff]));
    // Unsafe cordis.patch.yml without !!js anti-double-mount guard
    writeFixture(
      pluginDir,
      'cordis.patch.yml',
      ['- insert:', '    - id: wildcard-bypass-plugin', '      name: wildcard-bypass-plugin'].join(
        '\n',
      ),
    );
    // Nested node_modules must be skipped completely
    writeFixture(
      pluginDir,
      'node_modules/nested-dep/index.js',
      "ctx.on('ignored', () => {}, true);\n",
    );

    const result = scanPluginDirectory(pluginDir, activeRules);

    const ctxOnHit = result.hits.find((h) => h.ruleId === 'cordis-ctx-on-boolean-third-arg');
    expect(ctxOnHit).toBeDefined();
    expect(ctxOnHit?.file).toBe('lib/index.js');
    expect(ctxOnHit?.line).toBe(4);
    expect(ctxOnHit?.snippet.length).toBeLessThanOrEqual(MAX_SNIPPET_LENGTH);

    const carrierHit = result.hits.find((h) => h.ruleId === 'dsh-agent-carrier-removed');
    expect(carrierHit).toBeDefined();
    expect(carrierHit?.file).toBe('lib/index.js');
    expect(carrierHit?.line).toBe(1);

    const rewindHit = result.hits.find((h) => h.ruleId === 'dsh-client-ui-rewind-removed');
    expect(rewindHit).toBeDefined();
    expect(rewindHit?.line).toBe(2);

    const nativeHit = result.hits.find((h) => h.ruleId === 'native-node-addon-detected');
    expect(nativeHit).toBeDefined();
    expect(nativeHit?.file).toBe('build/Release/binding.node');

    // Nested node_modules file must never appear in hits
    expect(result.hits.some((h) => h.file.includes('node_modules'))).toBe(false);

    expect(result.warnings.hasNativeAddon).toBe(true);
    expect(result.warnings.hasDoubleMount).toBe(true);
    expect(result.warnings.overridesPresetOrProjection).toBe(true);
  });

  it('scans profile cordis.patch.yml for removed config keys (agents, workflow, Ralph)', () => {
    const ruleset = loadBreakingRuleset();
    const activeRules = selectActiveBreakingRules(ruleset, '0.2.1-rc.2', '0.4.0-alpha.1');
    const profileDir = createTempDir('dsh-profile-patch-');
    const patchPath = writeFixture(
      profileDir,
      'cordis.patch.yml',
      ['agents:', '  default: foo', 'workflow:', '  enabled: true'].join('\n'),
    );

    const hits = scanCordisPatchFile(patchPath, profileDir, activeRules);
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits.every((h) => h.ruleId === 'removed-profile-config-keys')).toBe(true);
  });

  it('enforces file size cap (512 KiB), symlink root containment, and snippet redaction <= 160 chars', () => {
    const ruleset = loadBreakingRuleset();
    const activeRules = selectActiveBreakingRules(ruleset, '0.3.0', '0.4.0-alpha.1');
    const pluginDir = createTempDir('dsh-scan-limits-');

    // Oversized file (> 512 KiB) must be skipped
    const hugeContent = `${'a'.repeat(MAX_SCAN_FILE_BYTES + 1024)}\nctx.on('x', fn, true);\n`;
    writeFixture(pluginDir, 'lib/huge.js', hugeContent);

    // Outside file linked via symlink must be skipped
    const outsideDir = createTempDir('dsh-scan-outside-');
    const outsideFile = writeFixture(outsideDir, 'secret.js', "ctx.on('x', fn, true);\n");
    try {
      fs.symlinkSync(outsideFile, path.join(pluginDir, 'lib', 'escaped.js'));
    } catch {
      // Symlink creation may require elevation on Windows; skip link assertion if EPERM
    }

    const result = scanPluginDirectory(pluginDir, activeRules);
    expect(result.hits).toHaveLength(0);

    // Snippet redaction & truncation
    const longSecretLine = `const apiKey = "sk_live_supersecret1234567890"; ${'x'.repeat(220)}`;
    const sanitized = sanitizeScanSnippet(longSecretLine);
    expect(sanitized.length).toBeLessThanOrEqual(MAX_SNIPPET_LENGTH);
    expect(sanitized).not.toContain('sk_live_supersecret1234567890');
    expect(sanitized).toContain('[REDACTED]');
  });

  it('[P1-9] prevents ReDoS and memory amplification on 60 KiB minified single-line JS bundle', () => {
    const ruleset = loadBreakingRuleset();
    const activeRules = selectActiveBreakingRules(ruleset, '0.3.0', '0.4.0-alpha.1');
    const pluginDir = createTempDir('dsh-scan-redos-');

    // Adversarial >60 KiB single line with repeated `ctx.on(` prefixes designed to trigger backtracking
    const adversarialLine = `${'ctx.on("evt",fn,'.repeat(4000)}x);`;
    expect(adversarialLine.length).toBeGreaterThan(60 * 1024);
    writeFixture(pluginDir, 'dist/bundle.min.js', adversarialLine);

    const start = Date.now();
    const result = scanPluginDirectory(pluginDir, activeRules);
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(1000);
    for (const hit of result.hits) {
      expect(hit.snippet.length).toBeLessThanOrEqual(MAX_SNIPPET_LENGTH);
    }
  });

  it('[P1-10, P1-12, P2-5] skips in-root symlink loops, detects nested node_modules core shadowing, and scopes cordis-patch rules', () => {
    const ruleset = loadBreakingRuleset();
    const activeRules = selectActiveBreakingRules(ruleset, '0.2.1-rc.2', '0.4.0-alpha.1');
    const pluginDir = createTempDir('dsh-scan-hardening-');

    writeFixture(
      pluginDir,
      'package.json',
      JSON.stringify({ name: 'hardened-test', version: '1.0.0' }),
    );
    writeFixture(pluginDir, 'sub/index.js', 'export const ok = 1;\n');
    // Non-cordis YAML file (e.g. GitHub workflow) must NOT trigger removed-profile-config-keys
    writeFixture(pluginDir, '.github/workflows/ci.yml', 'workflow:\n  enabled: true\n');
    // Nested core package inside plugin's own node_modules (#13385)
    writeFixture(
      pluginDir,
      'node_modules/@deepseek-ai/dsh-storage-domain/package.json',
      JSON.stringify({ name: '@deepseek-ai/dsh-storage-domain', version: '0.3.0' }),
    );
    // In-root directory symlink loop (sub/loop -> sub) must be skipped safely
    try {
      fs.symlinkSync(path.join(pluginDir, 'sub'), path.join(pluginDir, 'sub', 'loop'), 'dir');
    } catch {
      // Symlink creation may require elevation on Windows
    }

    const result = scanPluginDirectory(pluginDir, activeRules);
    expect(result.warnings.shadowsCorePackages).toEqual(['@deepseek-ai/dsh-storage-domain']);
    expect(result.hits.some((h) => h.ruleId === 'core-package-shadowing-risk')).toBe(true);
    // .github/workflows/ci.yml must NOT trigger removed-profile-config-keys
    expect(result.hits.some((h) => h.ruleId === 'removed-profile-config-keys')).toBe(false);
  });

  it('[P0-2] eliminates false positives for 2-arg ctx.on callbacks, official dot-separated services, comments, tests, .d.ts, and package.json description', () => {
    const ruleset = loadBreakingRuleset();
    const activeRules = selectActiveBreakingRules(ruleset, '0.3.0', '0.4.0-rc.2');
    const pluginDir = createTempDir('dsh-scan-fp-');

    writeFixture(
      pluginDir,
      'package.json',
      JSON.stringify(
        {
          name: 'clean-modern-plugin',
          version: '1.2.0',
          description: 'Pure JS plugin, no node-gyp or native .node binary addon required',
          peerDependencies: { '@deepseek-ai/dsh': '^0.4.0-rc.2' },
        },
        null,
        2,
      ),
    );
    writeFixture(
      pluginDir,
      'lib/index.js',
      [
        "// ctx.on('ready', legacyFn, true);",
        '/* agentCarrier and ctx.theme.injectStyle("bad") */',
        'export function apply(ctx) {',
        "  ctx.inject(['connection.authentication', 'settings.section', 'storage.kv'], (c) => {",
        "    c.on('ready', () => init(opts, true));",
        "    c.once('loaded', () => { finish(a, false); });",
        "    c.on('updated', handler, { prepend: true });",
        '  });',
        "  const url = 'https://example.com//not-a-comment';",
        '  return url;',
        '}',
      ].join('\n'),
    );
    // Declaration and test files must NOT trigger source-code breaking hits
    writeFixture(
      pluginDir,
      'lib/index.d.ts',
      "export declare const old: typeof agentCarrier; ctx.on('x', fn, true);\n",
    );
    writeFixture(
      pluginDir,
      'lib/index.test.ts',
      "ctx.on('ready', fn, true); console.log(agentCarrier);\n",
    );
    writeFixture(
      pluginDir,
      'lib/helper.spec.js',
      "ctx.inject(['remote.pluginManager'], () => {});\n",
    );
    writeFixture(pluginDir, 'test/fixture.js', "ctx.on('ready', fn, true);\n");
    writeFixture(pluginDir, '__tests__/compat.js', 'console.log(agentCarrier);\n');

    const result = scanPluginDirectory(pluginDir, activeRules);
    expect(result.hits).toHaveLength(0);
    expect(result.warnings.hasNativeAddon).toBe(false);
  });

  it('[P0-2] accurately catches real 3rd-arg boolean ctx.on/once, remote.<svc>, structured native addon manifest, and minified bundles beyond 4 KiB', () => {
    const ruleset = loadBreakingRuleset();
    const activeRules = selectActiveBreakingRules(ruleset, '0.3.0', '0.4.0-rc.2');
    const pluginDir = createTempDir('dsh-scan-tp-');

    writeFixture(
      pluginDir,
      'package.json',
      JSON.stringify(
        {
          name: 'real-breaking-plugin',
          version: '1.0.0',
          scripts: {
            install: 'node-gyp rebuild',
          },
        },
        null,
        2,
      ),
    );
    writeFixture(
      pluginDir,
      'lib/multi.js',
      [
        '/*',
        ' * multi-line block comment',
        ' * keeps exact line numbers',
        ' */',
        'export function apply(ctx) {',
        "  ctx.on('ready', () => init(opts, true));",
        '  ctx.once(',
        "    'ready',",
        '    () => run(a, b),',
        '    false,',
        '  );',
        "  ctx.inject(['remote.pluginManager'], () => {});",
        '}',
      ].join('\n'),
    );
    // Single-line minified bundle: put a match straddling byte 4096 AND another match at byte ~7000
    const padBeforeBoundary = 'const a=1;'.repeat(409); // 4090 bytes
    const straddlingMatch = 'ctx.theme.injectStyle(".x{}");'; // straddles 4096
    const padMiddle = 'const b=2;'.repeat(300); // 3000 bytes
    const deepMatch = 'console.log(agentCarrier);';
    writeFixture(
      pluginDir,
      'dist/bundle.min.js',
      `${padBeforeBoundary}${straddlingMatch}${padMiddle}${deepMatch}`,
    );

    const start = Date.now();
    const result = scanPluginDirectory(pluginDir, activeRules);
    expect(Date.now() - start).toBeLessThan(1000);

    // Real multi-line ctx.once(..., false) caught at exact line 7 (line 6 2-arg callback NOT flagged!)
    const ctxOnHits = result.hits.filter((h) => h.ruleId === 'cordis-ctx-on-boolean-third-arg');
    expect(ctxOnHits).toHaveLength(1);
    expect(ctxOnHits[0]?.file).toBe('lib/multi.js');
    expect(ctxOnHits[0]?.line).toBe(7);

    // remote.pluginManager caught at line 12
    const remoteHits = result.hits.filter(
      (h) => h.ruleId === 'associated-service-dot-to-colon-separator',
    );
    expect(remoteHits).toHaveLength(1);
    expect(remoteHits[0]?.line).toBe(12);

    // Structured scripts.install: node-gyp rebuild caught
    const nativeHits = result.hits.filter((h) => h.ruleId === 'native-node-addon-detected');
    expect(nativeHits).toHaveLength(1);
    expect(nativeHits[0]?.symbolOrPattern).toBe('scripts.install');
    expect(result.warnings.hasNativeAddon).toBe(true);

    // Both straddling-boundary and deep matches in single-line minified bundle caught!
    expect(
      result.hits.some(
        (h) => h.file === 'dist/bundle.min.js' && h.ruleId === 'client-theme-inject-style-removed',
      ),
    ).toBe(true);
    expect(
      result.hits.some(
        (h) => h.file === 'dist/bundle.min.js' && h.ruleId === 'dsh-agent-carrier-removed',
      ),
    ).toBe(true);
  });

  it('[Round2 P1-2, P2-2, P2-3] handles regex literals, nested template ${...}, string-literal non-matches, and cmake-js/napi scripts', () => {
    const ruleset = loadBreakingRuleset();
    const activeRules = selectActiveBreakingRules(ruleset, '0.3.0', '0.4.0-rc.2');
    const pluginDir = createTempDir('dsh-scan-round2-');

    writeFixture(
      pluginDir,
      'package.json',
      JSON.stringify(
        {
          name: 'round2-scanner-plugin',
          version: '1.0.0',
          scripts: {
            buildNative: 'cmake-js compile',
            buildNapi: 'napi build --release',
          },
        },
        null,
        2,
      ),
    );
    writeFixture(
      pluginDir,
      'lib/regex-and-strings.js',
      [
        'export function apply(ctx) {',
        '  const help = "Replace ctx.on(\'x\', fn, true) with EventOptions";',
        "  const tplHelp = `Legacy syntax: ctx.once('x', fn, false)`;",
        "  const r1 = /[/*]/; ctx.on('after-charclass', fn, true);",
        "  ctx.on('msg', (s) => s.replace(/['\"]/g, ''), true);",
        "  const r2 = /https?:\\/\\//; ctx.on('after-url-regex', fn, true);",
        "  ctx.on('tpl', () => `${{ a: 1 }}`, false);",
        '  return [help, tplHelp, r1, r2];',
        '}',
      ].join('\n'),
    );

    const result = scanPluginDirectory(pluginDir, activeRules);

    const ctxOnHits = result.hits.filter((h) => h.ruleId === 'cordis-ctx-on-boolean-third-arg');
    expect(ctxOnHits.map((h) => h.line)).toEqual([4, 5, 6, 7]);
    // Lines 2 and 3 (inside double-quoted string and template raw text) MUST NOT trigger!
    expect(ctxOnHits.some((h) => h.line === 2 || h.line === 3)).toBe(false);

    const nativeHits = result.hits.filter((h) => h.ruleId === 'native-node-addon-detected');
    expect(nativeHits.map((h) => h.symbolOrPattern).sort()).toEqual([
      'scripts.buildNapi',
      'scripts.buildNative',
    ]);
    expect(result.warnings.hasNativeAddon).toBe(true);
  });
});
