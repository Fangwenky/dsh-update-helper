import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SecurityValidationError,
  assertPathWithinRoot,
  atomicWriteFile,
  safeExecFile,
  sanitizeHttpsUrl,
  sha256Hex,
  validateGitHubPluginSpec,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../../src/core/security.js';

const tempDirs: string[] = [];

function createTempDir(prefix = 'dsh-uh-sec-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const INJECTION_PAYLOADS = [
  'pkg; rm -rf /',
  'pkg$(whoami)',
  'pkg`id`',
  'pkg|cat /etc/passwd',
  'pkg&&echo pwned',
  'pkg\nmalicious',
  'pkg\r\nmalicious',
  'pkg\0null',
];

describe('validateNpmPackageName', () => {
  it('accepts valid unscoped and scoped npm package names', () => {
    expect(validateNpmPackageName('dsh-update-helper')).toBe('dsh-update-helper');
    expect(validateNpmPackageName('@deepseek-ai/dsh')).toBe('@deepseek-ai/dsh');
    expect(validateNpmPackageName('@fangwenky/dsh-update.helper_1')).toBe(
      '@fangwenky/dsh-update.helper_1',
    );
  });

  it('rejects command injection payloads, traversal, uppercase, and whitespace', () => {
    const badNames = [
      '',
      ' dsh-update-helper',
      'dsh-update-helper ',
      'UpperCasePkg',
      '../evil',
      '@scope/../evil',
      'a..b',
      'a'.repeat(215),
      ...INJECTION_PAYLOADS,
    ];
    for (const bad of badNames) {
      expect(() => validateNpmPackageName(bad)).toThrow(SecurityValidationError);
    }
  });
});

describe('validateSemverVersion', () => {
  it('accepts strict exact SemVer strings including prereleases', () => {
    expect(validateSemverVersion('0.1.0')).toBe('0.1.0');
    expect(validateSemverVersion('0.4.0-alpha.1')).toBe('0.4.0-alpha.1');
    expect(validateSemverVersion('0.2.1-rc.2')).toBe('0.2.1-rc.2');
  });

  it('rejects loose versions, leading v, whitespace, and injection payloads', () => {
    const badVersions = [
      '',
      'v0.4.0',
      ' 0.4.0 ',
      '=0.4.0',
      '^0.4.0',
      '0.4',
      '0.4.0; rm -rf /',
      '0.4.0$(whoami)',
      '0.4.0`id`',
      '0.4.0\n0.5.0',
      '0.4.0\0',
    ];
    for (const bad of badVersions) {
      expect(() => validateSemverVersion(bad)).toThrow(SecurityValidationError);
    }
  });
});

describe('validateGitHubPluginSpec', () => {
  it('accepts valid github:owner/repo and github:owner/repo#ref specs', () => {
    expect(validateGitHubPluginSpec('github:Fangwenky/dsh-update-helper')).toBe(
      'github:Fangwenky/dsh-update-helper',
    );
    expect(validateGitHubPluginSpec('github:Fangwenky/dsh-update-helper#v0.1.0')).toBe(
      'github:Fangwenky/dsh-update-helper#v0.1.0',
    );
    expect(validateGitHubPluginSpec('github:org-1/repo.name#release/v1.2')).toBe(
      'github:org-1/repo.name#release/v1.2',
    );
  });

  it('rejects traversal, git option injection, shell metacharacters, and malformed specs', () => {
    const badSpecs = [
      '',
      'https://github.com/Fangwenky/dsh-update-helper',
      'github:owner/repo#--upload-pack=evil',
      'github:owner/repo#v1..v2',
      'github:owner/../evil',
      'github:owner/repo;rm -rf /',
      'github:owner/repo#$(whoami)',
      'github:owner/repo#`id`',
      'github:user:pass@owner/repo',
      'github:owner/repo?foo=bar',
      'github:owner/repo#/leading-slash',
      'github:owner/repo#trailing-slash/',
      'github:owner/repo#a//b',
    ];
    for (const bad of badSpecs) {
      expect(() => validateGitHubPluginSpec(bad)).toThrow(SecurityValidationError);
    }
  });
});

describe('validateSafeIdentifier', () => {
  it('accepts safe profile, snapshot, and plan identifiers', () => {
    expect(validateSafeIdentifier('desktop', 'profile')).toBe('desktop');
    expect(validateSafeIdentifier('snap-20261226-0442', 'snapshotId')).toBe('snap-20261226-0442');
    expect(validateSafeIdentifier('plan_01.v1', 'planId')).toBe('plan_01.v1');
  });

  it('rejects traversal, slashes, hidden names, long strings, and injection payloads', () => {
    const badIds = [
      '',
      '.',
      '..',
      '.hidden',
      'a..b',
      'a/b',
      'a\\b',
      'a'.repeat(81),
      ...INJECTION_PAYLOADS,
    ];
    for (const bad of badIds) {
      expect(() => validateSafeIdentifier(bad, 'profile')).toThrow(SecurityValidationError);
    }
  });
});

describe('assertPathWithinRoot', () => {
  it('accepts existing and non-existing paths strictly inside root', () => {
    const root = createTempDir();
    const nested = assertPathWithinRoot(root, path.join('profiles', 'desktop', 'package.json'));
    expect(nested).toBe(path.resolve(root, 'profiles', 'desktop', 'package.json'));

    const sameRoot = assertPathWithinRoot(root, root);
    expect(sameRoot).toBe(path.resolve(root));
  });

  it('rejects relative traversal, absolute escape, sibling prefix collision, and null bytes', () => {
    const parent = createTempDir();
    const root = path.join(parent, 'root');
    const siblingEvil = path.join(parent, 'root-evil');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(siblingEvil, { recursive: true });

    expect(() => assertPathWithinRoot(root, '../secret.txt')).toThrow(SecurityValidationError);
    expect(() => assertPathWithinRoot(root, '..\\secret.txt')).toThrow(SecurityValidationError);
    expect(() => assertPathWithinRoot(root, path.join(siblingEvil, 'pwn.json'))).toThrow(
      SecurityValidationError,
    );
    expect(() => assertPathWithinRoot(root, path.resolve(parent, 'outside.json'))).toThrow(
      SecurityValidationError,
    );
    expect(() => assertPathWithinRoot(root, 'safe\0evil')).toThrow(SecurityValidationError);
  });

  it('blocks symlink escapes for both existing targets and not-yet-created nested files', () => {
    const parent = createTempDir();
    const root = path.join(parent, 'root');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret', 'utf8');

    const symlinkDir = path.join(root, 'escape-link');
    try {
      fs.symlinkSync(outside, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        return;
      }
      throw error;
    }

    expect(() => assertPathWithinRoot(root, path.join(symlinkDir, 'secret.txt'))).toThrow(
      SecurityValidationError,
    );
    expect(() =>
      assertPathWithinRoot(root, path.join(symlinkDir, 'new-subdir', 'not-created-yet.json')),
    ).toThrow(SecurityValidationError);
  });
});

describe('sanitizeHttpsUrl', () => {
  it('accepts clean https:// URLs', () => {
    expect(sanitizeHttpsUrl('https://github.com/deepseek-ai/deepseek-harness')).toBe(
      'https://github.com/deepseek-ai/deepseek-harness',
    );
    expect(sanitizeHttpsUrl('https://dshplugin.app/plugins/dsh-update-helper?ref=1')).toBe(
      'https://dshplugin.app/plugins/dsh-update-helper?ref=1',
    );
  });

  it('rejects non-https schemes, credentials, control characters, and malformed URLs', () => {
    const badUrls = [
      '',
      'javascript:alert(1)',
      'http://example.com',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'https://user:pass@example.com/path',
      'https://user@example.com/path',
      'https://example.com/\nheader',
      'https://example.com/\0null',
      ' https://example.com',
      'not-a-url',
    ];
    for (const bad of badUrls) {
      expect(() => sanitizeHttpsUrl(bad)).toThrow(SecurityValidationError);
    }
  });
});

describe('safeExecFile', () => {
  it('passes arguments literally without shell interpolation', async () => {
    const literalPayload = '$(whoami); echo pwned | `id` && exit 99';
    const result = await safeExecFile(process.execPath, [
      '-e',
      'process.stdout.write(process.argv[1] ?? "")',
      literalPayload,
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(literalPayload);
  });

  it('returns non-zero exit codes without throwing', async () => {
    const result = await safeExecFile(process.execPath, ['-e', 'process.exit(7)']);
    expect(result.exitCode).toBe(7);
  });

  it('rejects null bytes in executable or arguments', async () => {
    await expect(safeExecFile('node\0bad', [])).rejects.toThrow(SecurityValidationError);
    await expect(safeExecFile(process.execPath, ['ok', 'bad\0arg'])).rejects.toThrow(
      SecurityValidationError,
    );
  });
});

describe('atomicWriteFile', () => {
  it('writes and overwrites files atomically without leaving temporary files', async () => {
    const root = createTempDir();
    const target = path.join(root, 'nested', 'state.json');

    await atomicWriteFile(target, '{"step":1}\n', { dirMode: 0o700, fileMode: 0o600 });
    expect(fs.readFileSync(target, 'utf8')).toBe('{"step":1}\n');

    if (process.platform !== 'win32') {
      const dirMode = fs.statSync(path.dirname(target)).mode & 0o777;
      const fileMode = fs.statSync(target).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);
    }

    await atomicWriteFile(target, '{"step":2}\n');
    expect(fs.readFileSync(target, 'utf8')).toBe('{"step":2}\n');

    const entries = fs.readdirSync(path.dirname(target));
    expect(entries).toEqual(['state.json']);
  });

  it('cleans up temporary file if rename fails', async () => {
    const root = createTempDir();
    const targetDir = path.join(root, 'existing-dir');
    fs.mkdirSync(targetDir, { recursive: true });

    await expect(atomicWriteFile(targetDir, 'cannot-overwrite-dir')).rejects.toThrow();

    const entries = fs.readdirSync(root);
    expect(entries.filter((name) => name.startsWith('.tmp-'))).toEqual([]);
  });

  it('retries transient EBUSY/EPERM rename errors and succeeds', async () => {
    const root = createTempDir();
    const target = path.join(root, 'retry-target.json');

    const originalRename = fs.promises.rename.bind(fs.promises);
    let calls = 0;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (oldPath, newPath) => {
      calls += 1;
      if (calls < 3) {
        const err = new Error('transient lock') as NodeJS.ErrnoException;
        err.code = calls === 1 ? 'EBUSY' : 'EPERM';
        throw err;
      }
      return originalRename(oldPath, newPath);
    });

    await atomicWriteFile(target, '{"ok":true}');
    expect(calls).toBe(3);
    expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":true}');
  });
});

describe('sha256Hex', () => {
  it('computes deterministic SHA-256 hex digests for strings and binary buffers', () => {
    const expected = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
    expect(sha256Hex('hello')).toBe(expected);
    expect(sha256Hex(new TextEncoder().encode('hello'))).toBe(expected);
  });
});
