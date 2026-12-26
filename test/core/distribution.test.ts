import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { isDirectCliExecution } from '../../src/cli/bin.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(testDir, '..', '..');
const checkDistributionUrl = pathToFileURL(
  path.join(rootDir, 'scripts', 'check-distribution.mjs'),
).href;

interface DistributionCheckHelpers {
  stripCssVarCalls: (input: string) => string;
  scanClientSourceSafety: (raw: string, rel?: string) => string[];
  validateCordisPatchContent: (raw: string) => string[];
  validateCordisInjectContracts: (hostModule: unknown, clientModule: unknown) => string[];
}

async function loadDistributionHelpers(): Promise<DistributionCheckHelpers> {
  return (await import(checkDistributionUrl)) as DistributionCheckHelpers;
}

const tempDirs: string[] = [];

function createTempDir(prefix = 'dsh-uh-dist-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

describe('pure browser-safe validators (P1-2)', () => {
  it('contains zero node:* imports in src/core/validators.ts', () => {
    const source = fs.readFileSync(path.join(rootDir, 'src', 'core', 'validators.ts'), 'utf8');
    expect(source).not.toMatch(/['"]node:[^'"]+['"]/);
  });

  it('bundles cleanly for browser classic-script execution via wrap-client format', async () => {
    const result = await build({
      stdin: {
        contents: [
          "import { SecurityValidationError, sanitizeHttpsUrl, validateGitHubPluginSpec, validateNpmPackageName, validateSafeIdentifier, validateSemverVersion } from './src/core/validators.ts';",
          'export { SecurityValidationError, sanitizeHttpsUrl, validateGitHubPluginSpec, validateNpmPackageName, validateSafeIdentifier, validateSemverVersion };',
        ].join('\n'),
        resolveDir: rootDir,
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'browser',
      target: ['es2022'],
      legalComments: 'none',
      logLevel: 'silent',
    });

    const output = result.outputFiles?.[0]?.text;
    expect(output).toBeDefined();

    const wrapped = [
      '(() => {',
      '  window.__ModuleLoader__.load({',
      "    id: 'dsh-update-helper-validators-test',",
      '    factory: (require) => {',
      "      'use strict';",
      '      const module = { exports: {} };',
      '      const exports = module.exports;',
      output ?? '',
      '      return module.exports;',
      '    },',
      '  });',
      '})();',
    ].join('\n');

    expect(() => new vm.Script(wrapped, { filename: 'validators-browser-test.js' })).not.toThrow();

    let loadedExports: Record<string, unknown> | undefined;
    const sandbox = {
      URL,
      window: {
        __ModuleLoader__: {
          load(entry: { factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
            loadedExports = entry.factory(() => {
              throw new Error('Unexpected require() in zero-node browser validator bundle');
            });
          },
        },
      },
    };
    vm.runInNewContext(wrapped, sandbox);

    expect(loadedExports).toBeDefined();
    const sanitize = loadedExports?.sanitizeHttpsUrl as (u: string) => string;
    const validatePkg = loadedExports?.validateNpmPackageName as (n: string) => string;
    expect(sanitize('https://github.com/Fangwenky/dsh-update-helper')).toBe(
      'https://github.com/Fangwenky/dsh-update-helper',
    );
    expect(validatePkg('@deepseek-ai/dsh')).toBe('@deepseek-ai/dsh');
    expect(() => validatePkg('-evil-flag')).toThrow();
  });
});

describe('check-distribution cordis.patch.yml validation (P1-3)', () => {
  it('accepts the repository cordis.patch.yml', async () => {
    const { validateCordisPatchContent } = await loadDistributionHelpers();
    const raw = fs.readFileSync(path.join(rootDir, 'cordis.patch.yml'), 'utf8');
    expect(validateCordisPatchContent(raw)).toEqual([]);
  });

  it('rejects plain string disabled value without !!js tag', async () => {
    const { validateCordisPatchContent } = await loadDistributionHelpers();
    const plainStringPatch = [
      '- insert:',
      '    - id: dsh-update-helper',
      "      name: 'dsh-update-helper'",
      `      disabled: "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && e.options.name === 'dsh-update-helper' && !e.disabled)"`,
    ].join('\n');

    const errors = validateCordisPatchContent(plainStringPatch);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain('!!js');
  });

  it('rejects invalid JS syntax inside !!js disabled guard', async () => {
    const { validateCordisPatchContent } = await loadDistributionHelpers();
    const badSyntaxPatch = [
      '- insert:',
      '    - id: dsh-update-helper',
      "      name: 'dsh-update-helper'",
      `      disabled: !!js "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && e.options.name === 'dsh-update-helper' && !e.disabled((("`,
    ].join('\n');

    const errors = validateCordisPatchContent(badSyntaxPatch);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain('invalid JS syntax');
  });

  it('rejects !!js guard when !e.disabled is not placed last', async () => {
    const { validateCordisPatchContent } = await loadDistributionHelpers();
    const wrongOrderPatch = [
      '- insert:',
      '    - id: dsh-update-helper',
      "      name: 'dsh-update-helper'",
      `      disabled: !!js "[...ctx.loader.entries()].some((e) => !e.disabled && e.options.id !== 'dsh-update-helper' && e.options.name === 'dsh-update-helper')"`,
    ].join('\n');

    const errors = validateCordisPatchContent(wrongOrderPatch);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain('!e.disabled LAST');
  });
});

describe('check-distribution stripCssVarCalls & color scanning (P1-5)', () => {
  it('strips balanced var(--token, fallback) expressions including nested color functions', async () => {
    const { stripCssVarCalls, scanClientSourceSafety } = await loadDistributionHelpers();
    const safeCss = [
      'const style = {',
      "  color: 'var(--dsw-alias-label-primary, #111111)',",
      "  background: 'var(--dsw-alias-bg-base, rgba(0, 0, 0, 0.5))',",
      '};',
    ].join('\n');

    const stripped = stripCssVarCalls(safeCss);
    expect(stripped.split('\n')).toHaveLength(safeCss.split('\n').length);
    expect(scanClientSourceSafety(safeCss, 'safe.tsx')).toEqual([]);
  });

  it('does NOT strip unclosed var( at EOF or crossing statement/block boundaries', async () => {
    const { stripCssVarCalls, scanClientSourceSafety } = await loadDistributionHelpers();

    const eofUnclosed = 'color: var(--x, #ff0000';
    expect(stripCssVarCalls(eofUnclosed)).toBe(eofUnclosed);
    expect(scanClientSourceSafety(eofUnclosed, 'eof.css').length).toBeGreaterThan(0);

    const semicolonUnclosed = 'color: var(--x, #ff0000; background: var(--y, #00ff00);';
    const semicolonStripped = stripCssVarCalls(semicolonUnclosed);
    expect(semicolonStripped).toContain('#ff0000');
    expect(semicolonStripped).not.toContain('#00ff00');
    expect(scanClientSourceSafety(semicolonUnclosed, 'semi.css').length).toBeGreaterThan(0);

    const blockUnclosed = '.a { color: var(--x, #ff0000 } .b { color: #00ff00 }';
    const blockStripped = stripCssVarCalls(blockUnclosed);
    expect(blockStripped).toContain('#ff0000');
    expect(blockStripped).toContain('#00ff00');
    expect(scanClientSourceSafety(blockUnclosed, 'block.css').length).toBeGreaterThan(0);
  });

  it('handles adversarial repeated unclosed var( sequences in strictly linear O(N) time', async () => {
    const { stripCssVarCalls, scanClientSourceSafety } = await loadDistributionHelpers();
    const adversarial = `${'var(--x, '.repeat(20_000)}#ff0000`;
    const startedAt = Date.now();
    const stripped = stripCssVarCalls(adversarial);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(2000);
    expect(stripped).toContain('#ff0000');
    expect(scanClientSourceSafety(adversarial, 'adversarial.css').length).toBeGreaterThan(0);
  });
});

describe('check-distribution Cordis v4 inject contract validation', () => {
  it('accepts host inject = [] and client inject = ["slots"] and rejects legacy { optional: [...] } objects', async () => {
    const { validateCordisInjectContracts } = await loadDistributionHelpers();

    expect(
      validateCordisInjectContracts(
        { inject: [], default: { inject: [] } },
        { inject: ['slots'], default: { inject: ['slots'] } },
      ),
    ).toEqual([]);

    const regressed = validateCordisInjectContracts(
      { inject: { optional: ['webserver'] }, default: { inject: { optional: ['webserver'] } } },
      { inject: { optional: ['slots'] }, default: { inject: { optional: ['slots'] } } },
    );
    expect(regressed).toHaveLength(4);
    expect(regressed[0]).toContain('empty array []');
    expect(regressed[2]).toContain("containing 'slots'");

    const malformedClientInject = validateCordisInjectContracts(
      { inject: [], default: { inject: [] } },
      { inject: ['slots', ''], default: { inject: ['slots', 123] } },
    );
    expect(malformedClientInject).toHaveLength(2);
    expect(malformedClientInject[0]).toContain('non-empty string array');
    expect(malformedClientInject[1]).toContain('non-empty string array');
  });
});

describe('CLI direct execution symlink resolution (P2-4)', () => {
  it('returns true for symlinked entrypoints and false for missing or unrelated paths', () => {
    const dir = createTempDir();
    const targetFile = path.join(dir, 'bin.js');
    const otherFile = path.join(dir, 'other.js');
    fs.writeFileSync(targetFile, '// target\n', 'utf8');
    fs.writeFileSync(otherFile, '// other\n', 'utf8');

    const moduleUrl = pathToFileURL(targetFile).href;
    expect(isDirectCliExecution(targetFile, moduleUrl)).toBe(true);
    expect(isDirectCliExecution(otherFile, moduleUrl)).toBe(false);
    expect(isDirectCliExecution(undefined, moduleUrl)).toBe(false);
    expect(isDirectCliExecution('', moduleUrl)).toBe(false);
    expect(isDirectCliExecution(path.join(dir, 'nonexistent.js'), moduleUrl)).toBe(false);

    const symlinkPath = path.join(dir, 'dsh-update-helper');
    try {
      fs.symlinkSync(targetFile, symlinkPath, 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        return;
      }
      throw error;
    }

    expect(isDirectCliExecution(symlinkPath, moduleUrl)).toBe(true);
  });
});
