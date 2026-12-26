import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyPluginSource,
  evaluateCompatibilityExemptions,
  evaluatePluginCompatibility,
  readCompatibilityExemptionsFile,
} from '../../src/engine/semverCompat.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('semverCompat (official evaluatePluginCompatibility replica)', () => {
  it('evaluates ONLY engines.dsh and completely ignores peerDependencies when engines.dsh is non-empty', () => {
    // engines.dsh passes even though peerDependencies is incompatible
    const passViaEngines = evaluatePluginCompatibility(
      {
        name: 'plugin-engines-pass',
        engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
        peerDependencies: {
          '@deepseek-ai/dsh': '^0.2.0',
          '@deepseek-ai/dsh-tools': '0.2.1',
        },
      },
      '0.4.0-alpha.1',
    );
    expect(passViaEngines.status).toBe('compatible');
    expect(passViaEngines.declarationSource).toBe('engines.dsh');
    expect(passViaEngines.declaredDshRange).toBe('>=0.2.1-rc.2 <0.5.0-0');
    expect(passViaEngines.evaluations).toHaveLength(1);

    // engines.dsh fails even though peerDependencies is "*"
    const failViaEngines = evaluatePluginCompatibility(
      {
        name: 'plugin-engines-fail',
        engines: { dsh: '^0.3.0' },
        peerDependencies: {
          '@deepseek-ai/dsh': '*',
        },
      },
      '0.4.0-alpha.1',
    );
    expect(failViaEngines.status).toBe('incompatible');
    expect(failViaEngines.declarationSource).toBe('engines.dsh');
    expect(failViaEngines.declaredDshRange).toBe('^0.3.0');
  });

  it('evaluates ALL @deepseek-ai/dsh and @deepseek-ai/dsh-* peerDependencies when engines.dsh is absent', () => {
    const result = evaluatePluginCompatibility(
      {
        name: 'plugin-peers',
        peerDependencies: {
          '@deepseek-ai/dsh': '>=0.3.0',
          '@deepseek-ai/dsh-tools': '^0.3.0',
          react: '^19.0.0', // Non-DSH peer must be ignored
        },
      },
      '0.4.0-alpha.1',
    );

    expect(result.status).toBe('incompatible');
    expect(result.declarationSource).toBe('peerDependencies');
    expect(result.evaluations).toHaveLength(2);
    expect(result.evaluations.find((e) => e.packageName === '@deepseek-ai/dsh')?.satisfied).toBe(
      true,
    );
    expect(
      result.evaluations.find((e) => e.packageName === '@deepseek-ai/dsh-tools')?.satisfied,
    ).toBe(false);
  });

  it('always applies includePrerelease: true when matching prerelease DSH targets', () => {
    const rangeCheck = evaluatePluginCompatibility(
      {
        name: 'plugin-prerelease',
        engines: { dsh: '>=0.2.1-rc.2 <0.5.0-0' },
      },
      '0.4.0-alpha.1',
    );
    expect(rangeCheck.status).toBe('compatible');

    const wildcardPeer = evaluatePluginCompatibility(
      {
        name: 'plugin-wildcard',
        peerDependencies: { '@deepseek-ai/dsh-tools': '*' },
      },
      '0.4.0-alpha.1',
    );
    expect(wildcardPeer.status).toBe('compatible');
    expect(wildcardPeer.isWildcardRange).toBe(true);
  });

  it('returns undeclared (not incompatible) when neither engines.dsh nor DSH peers are declared', () => {
    const result = evaluatePluginCompatibility(
      {
        name: 'plugin-undeclared',
        peerDependencies: {
          react: '^19.0.0',
        },
      },
      '0.4.0-alpha.1',
    );
    expect(result.status).toBe('undeclared');
    expect(result.declarationSource).toBe('none');
    expect(result.declaredDshRange).toBeNull();
  });

  it('detects expiring compatibility.json exemptions across object and array schemas', () => {
    const fromObject = evaluateCompatibilityExemptions(
      {
        exemptions: {
          'legacy-plugin': { dshVersion: '0.3.0' },
          'alpha-plugin': { dshVersion: '0.4.0-alpha.1' },
        },
      },
      '0.4.0-alpha.1',
    );
    expect(fromObject).toHaveLength(2);
    expect(fromObject.find((e) => e.pluginKey === 'legacy-plugin')?.expiresAtTarget).toBe(true);
    expect(fromObject.find((e) => e.pluginKey === 'alpha-plugin')?.expiresAtTarget).toBe(false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-compat-'));
    tempDirs.push(tmpDir);
    const compatPath = path.join(tmpDir, 'compatibility.json');
    fs.writeFileSync(
      compatPath,
      JSON.stringify({
        exemptions: [{ packageName: 'old-ext', version: '0.3.0-rc.2' }],
      }),
      'utf8',
    );
    const fromFile = readCompatibilityExemptionsFile(compatPath, '0.4.0-alpha.1');
    expect(fromFile).toHaveLength(1);
    expect(fromFile[0]?.expiresAtTarget).toBe(true);
  });

  it('classifies all 6 plugin source kinds accurately', () => {
    expect(classifyPluginSource({ packageName: 'foo', isHomeReadonly: true })).toBe(
      'home-readonly',
    );
    expect(classifyPluginSource({ packageName: 'foo', dependencySpec: 'file:../foo' })).toBe(
      'local-link',
    );
    expect(
      classifyPluginSource({ packageName: 'foo', dependencySpec: 'github:owner/repo#main' }),
    ).toBe('github');
    expect(
      classifyPluginSource({
        packageName: 'foo',
        dependencySpec: 'https://example.com/foo-1.0.0.tgz',
      }),
    ).toBe('tarball');
    expect(
      classifyPluginSource({
        packageName: '@deepseek-ai/dsh-plugin-mcp',
        dependencySpec: '^0.3.0',
      }),
    ).toBe('official-optional');
    expect(
      classifyPluginSource({ packageName: 'dsh-agent-compare', dependencySpec: '^1.0.0' }),
    ).toBe('npm');

    // [P1-8] Tarball with query/hash, uppercase extension, GitHub release download, and lookalike host
    expect(
      classifyPluginSource({
        packageName: 'pkg',
        dependencySpec: 'https://example.com/pkg-1.0.0.TGZ?token=abc#frag',
      }),
    ).toBe('tarball');
    expect(
      classifyPluginSource({
        packageName: 'pkg',
        dependencySpec: 'https://github.com/owner/repo/releases/download/v1.0.0/pkg.tar.gz',
      }),
    ).toBe('tarball');
    expect(
      classifyPluginSource({
        packageName: 'pkg',
        dependencySpec: 'https://evil-github.com/owner/repo',
      }),
    ).toBe('tarball');
    expect(
      classifyPluginSource({
        packageName: 'pkg',
        dependencySpec: 'https://github.com/owner/repo',
      }),
    ).toBe('github');
    // Non-GitHub git+ URL must NOT bypass GitHub hostname validation
    expect(
      classifyPluginSource({
        packageName: 'pkg',
        dependencySpec: 'git+https://gitlab.com/org/repo.git',
      }),
    ).not.toBe('github');
    expect(
      classifyPluginSource({
        packageName: 'pkg',
        dependencySpec: 'FILE:../local-plugin',
      }),
    ).toBe('local-link');
  });

  it('[P1-7, P2-2] validates targetDshVersion before reading file, handles top-level exemption arrays, and rejects empty OR wildcard branches', () => {
    // Invalid targetDshVersion must throw instead of being swallowed
    expect(() =>
      readCompatibilityExemptionsFile('/nonexistent/compat.json', 'not-semver'),
    ).toThrow();

    // Top-level array + prototype pollution key filtering
    const arrResult = evaluateCompatibilityExemptions(
      [
        { packageName: 'arr-plugin', dshVersion: '0.3.0' },
        { packageName: '__proto__', dshVersion: '0.3.0' },
      ],
      '0.4.0-alpha.1',
    );
    expect(arrResult).toHaveLength(1);
    expect(arrResult[0]?.pluginKey).toBe('arr-plugin');
    expect(arrResult[0]?.expiresAtTarget).toBe(true);

    // Empty OR branch must not be marked wildcard
    const emptyBranch = evaluatePluginCompatibility({ engines: { dsh: '* || ' } }, '0.4.0-alpha.1');
    expect(emptyBranch.isWildcardRange).toBe(false);
  });
});
