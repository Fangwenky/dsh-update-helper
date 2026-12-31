import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SecurityValidationError,
  assertPathWithinRoot,
  atomicWriteFile,
  extractValidatedGitHubOwnerRepo,
  normalizePathForComparison,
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

function tryCreateSymlink(
  target: string,
  linkPath: string,
  type: 'file' | 'dir' | 'junction',
): boolean {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      return false;
    }
    throw error;
  }
}

function expectSecurityErrorCode(fn: () => unknown, expectedCode: string): void {
  try {
    fn();
    expect.unreachable(`Expected SecurityValidationError(${expectedCode}) to be thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(SecurityValidationError);
    expect((error as SecurityValidationError).code).toBe(expectedCode);
  }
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

  it('rejects command injection, flag injection, prototype pollution keys, traversal, uppercase, and whitespace', () => {
    const badNames = [
      '',
      ' dsh-update-helper',
      'dsh-update-helper ',
      'UpperCasePkg',
      '../evil',
      '@scope/../evil',
      'a..b',
      'a'.repeat(215),
      '-foo',
      '--exec=evil',
      '.hidden',
      '_priv',
      '~tilde',
      '@-scope/pkg',
      '@.scope/pkg',
      '@_scope/pkg',
      '@~scope/pkg',
      '@scope/-pkg',
      '@scope/.pkg',
      '@scope/_pkg',
      '@scope/~pkg',
      '__proto__',
      'constructor',
      'prototype',
      '@scope/__proto__',
      '@scope/constructor',
      '@scope/prototype',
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

  it('rejects traversal, git option injection, leading/trailing dots, shell metacharacters, and malformed specs', () => {
    const badSpecs = [
      '',
      'https://github.com/Fangwenky/dsh-update-helper',
      'github:-owner/repo',
      'github:owner/-repo',
      'github:owner/.repo',
      'github:owner/repo.',
      'github:owner/repo#--upload-pack=evil',
      'github:owner/repo#.hidden-ref',
      'github:owner/repo#trailing-dot.',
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

  it('rejects traversal, CLI flags, leading/trailing dots, prototype keys, Windows device names, and injection payloads', () => {
    const badIds = [
      '',
      '.',
      '..',
      '.hidden',
      '_priv',
      '-foo',
      '--exec=evil',
      '~tilde',
      'foo.',
      'a..b',
      'a/b',
      'a\\b',
      'a'.repeat(81),
      '__proto__',
      'constructor',
      'prototype',
      'Constructor',
      'PROTOTYPE',
      'CON',
      'con',
      'PRN',
      'AUX',
      'NUL',
      'nul.txt',
      'COM1',
      'COM9',
      'com3.json',
      'LPT1',
      'LPT9.json',
      ...INJECTION_PAYLOADS,
    ];
    for (const bad of badIds) {
      expect(() => validateSafeIdentifier(bad, 'profile')).toThrow(SecurityValidationError);
    }
  });
});

describe('normalizePathForComparison', () => {
  it('strips Windows extended-length prefixes and lowercases paths on win32', () => {
    expect(normalizePathForComparison('\\\\?\\C:\\Users\\Test\\Dir', 'win32')).toBe(
      'c:\\users\\test\\dir',
    );
    expect(normalizePathForComparison('\\\\?\\UNC\\Server\\Share\\Sub', 'win32')).toBe(
      '\\\\server\\share\\sub',
    );
    expect(normalizePathForComparison('\\\\?\\unc\\Server\\Share\\Sub', 'win32')).toBe(
      '\\\\server\\share\\sub',
    );
    expect(normalizePathForComparison('C:\\Users\\MixedCase', 'win32')).toBe(
      'c:\\users\\mixedcase',
    );
  });

  it('preserves path casing on POSIX platforms', () => {
    expect(normalizePathForComparison('/Users/Test/Dir', 'darwin')).toBe('/Users/Test/Dir');
    expect(normalizePathForComparison('/home/User/Dir', 'linux')).toBe('/home/User/Dir');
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
    if (!tryCreateSymlink(outside, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir')) {
      return;
    }

    expectSecurityErrorCode(
      () => assertPathWithinRoot(root, path.join(symlinkDir, 'secret.txt')),
      'SYMLINK_OUTSIDE_ROOT',
    );
    expectSecurityErrorCode(
      () => assertPathWithinRoot(root, path.join(symlinkDir, 'new-subdir', 'not-created-yet.json')),
      'SYMLINK_OUTSIDE_ROOT',
    );
  });

  it('blocks dangling file symlinks pointing outside root', () => {
    const parent = createTempDir();
    const root = path.join(parent, 'root');
    fs.mkdirSync(root, { recursive: true });

    const outsideMissingFile = path.join(parent, 'outside-does-not-exist.txt');
    const danglingFileLink = path.join(root, 'dangling-file.txt');
    if (!tryCreateSymlink(outsideMissingFile, danglingFileLink, 'file')) {
      return;
    }

    expectSecurityErrorCode(
      () => assertPathWithinRoot(root, danglingFileLink),
      'SYMLINK_OUTSIDE_ROOT',
    );
  });

  it('blocks dangling directory symlinks with nested missing tail segments pointing outside root', () => {
    const parent = createTempDir();
    const root = path.join(parent, 'root');
    fs.mkdirSync(root, { recursive: true });

    const outsideMissingDir = path.join(parent, 'outside-missing-dir');
    const danglingDirLink = path.join(root, 'linkDir');
    if (
      !tryCreateSymlink(
        outsideMissingDir,
        danglingDirLink,
        process.platform === 'win32' ? 'junction' : 'dir',
      )
    ) {
      return;
    }

    expectSecurityErrorCode(
      () => assertPathWithinRoot(root, path.join(danglingDirLink, 'sub', 'file.txt')),
      'SYMLINK_OUTSIDE_ROOT',
    );
  });

  it('blocks multi-hop dangling symlink chains escaping root', () => {
    const parent = createTempDir();
    const root = path.join(parent, 'root');
    fs.mkdirSync(root, { recursive: true });

    const outsideMissing = path.join(parent, 'outside-chain-target');
    const hop2 = path.join(root, 'hop2');
    const hop1 = path.join(root, 'hop1');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    if (!tryCreateSymlink(outsideMissing, hop2, linkType)) {
      return;
    }
    if (!tryCreateSymlink(hop2, hop1, linkType)) {
      return;
    }

    expectSecurityErrorCode(
      () => assertPathWithinRoot(root, path.join(hop1, 'nested', 'payload.json')),
      'SYMLINK_OUTSIDE_ROOT',
    );
  });

  it('fails closed on circular symlinks (ELOOP)', () => {
    const parent = createTempDir();
    const root = path.join(parent, 'root');
    fs.mkdirSync(root, { recursive: true });

    const linkA = path.join(root, 'loop-a');
    const linkB = path.join(root, 'loop-b');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    if (!tryCreateSymlink(linkB, linkA, linkType)) {
      return;
    }
    if (!tryCreateSymlink(linkA, linkB, linkType)) {
      return;
    }

    expectSecurityErrorCode(() => assertPathWithinRoot(root, linkA), 'SYMLINK_OUTSIDE_ROOT');
    expectSecurityErrorCode(
      () => assertPathWithinRoot(root, path.join(linkA, 'sub', 'file.txt')),
      'SYMLINK_OUTSIDE_ROOT',
    );
  });

  it('allows safe dangling symlinks whose resolved target stays strictly inside root', () => {
    const parent = createTempDir();
    const root = path.join(parent, 'root');
    fs.mkdirSync(root, { recursive: true });

    const internalFutureDir = path.join(root, 'future-dir');
    const safeLink = path.join(root, 'safe-link');
    if (
      !tryCreateSymlink(
        internalFutureDir,
        safeLink,
        process.platform === 'win32' ? 'junction' : 'dir',
      )
    ) {
      return;
    }

    const candidate = path.join(safeLink, 'config.json');
    expect(assertPathWithinRoot(root, candidate)).toBe(path.resolve(candidate));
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

  it('rejects .cmd and .bat shims case-insensitively', async () => {
    const batchShims = ['npm.cmd', 'NPM.CMD', '  pnpm.cmd  ', 'C:\\tools\\run.bat', 'RUN.BAT'];
    for (const shim of batchShims) {
      await expect(safeExecFile(shim, ['--version'])).rejects.toMatchObject({
        name: 'SecurityValidationError',
        code: 'INVALID_EXECUTABLE',
      });
    }
  });

  it('rejects invalid timeoutMs and maxBufferBytes values', async () => {
    for (const badValue of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      await expect(
        safeExecFile(process.execPath, ['-v'], { timeoutMs: badValue }),
      ).rejects.toMatchObject({
        name: 'SecurityValidationError',
        code: 'INVALID_EXEC_OPTION',
      });
      await expect(
        safeExecFile(process.execPath, ['-v'], { maxBufferBytes: badValue }),
      ).rejects.toMatchObject({
        name: 'SecurityValidationError',
        code: 'INVALID_EXEC_OPTION',
      });
    }
  });

  it('rejects when child process exceeds timeoutMs instead of resolving as normal exit', async () => {
    await expect(
      safeExecFile(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 100 }),
    ).rejects.toThrow();
  });

  it('rejects when AbortSignal is pre-aborted or aborted in-flight', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      safeExecFile(process.execPath, ['-e', 'process.exit(0)'], { signal: preAborted.signal }),
    ).rejects.toThrow();

    const inFlight = new AbortController();
    const timer = setTimeout(() => inFlight.abort(), 80);
    try {
      await expect(
        safeExecFile(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
          signal: inFlight.signal,
        }),
      ).rejects.toThrow();
    } finally {
      clearTimeout(timer);
    }
  });

  it('rejects when child output exceeds maxBufferBytes', async () => {
    await expect(
      safeExecFile(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096))'], {
        maxBufferBytes: 128,
      }),
    ).rejects.toThrow();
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

  it('enforces file permissions via FileHandle.chmod without path-based temp chmod on POSIX', async () => {
    const root = createTempDir();
    const target = path.join(root, 'fd-chmod.json');
    const pathChmodSpy = vi.spyOn(fs.promises, 'chmod');

    await atomicWriteFile(target, '{"secure":true}\n', { fileMode: 0o600 });

    if (process.platform !== 'win32') {
      expect(pathChmodSpy).not.toHaveBeenCalled();
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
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

describe('extractValidatedGitHubOwnerRepo [P0-5]', () => {
  it('extracts validated owner/repo from legacy #semver: and +build GitHub specs', () => {
    expect(extractValidatedGitHubOwnerRepo('github:Owner/My-Plugin#semver:^1.0.0')).toBe(
      'Owner/My-Plugin',
    );
    expect(extractValidatedGitHubOwnerRepo('github:Owner/My-Plugin#v1.2.3+build.4')).toBe(
      'Owner/My-Plugin',
    );
    expect(
      extractValidatedGitHubOwnerRepo('git+https://github.com/Owner/My-Plugin.git#semver:^1.0.0'),
    ).toBe('Owner/My-Plugin');
    expect(
      extractValidatedGitHubOwnerRepo('git@github.com:Owner/My-Plugin.git#v1.0.0+meta.1'),
    ).toBe('Owner/My-Plugin');
    expect(
      extractValidatedGitHubOwnerRepo('https://github.com/Owner/My-Plugin#semver:>=1.0.0'),
    ).toBe('Owner/My-Plugin');
  });

  it('rejects non-GitHub, traversal, and malformed specs', () => {
    expect(extractValidatedGitHubOwnerRepo('^1.2.3')).toBeNull();
    expect(extractValidatedGitHubOwnerRepo('https://evil.example/owner/repo')).toBeNull();
    expect(extractValidatedGitHubOwnerRepo('github:../evil/repo#v1.0.0')).toBeNull();
    expect(extractValidatedGitHubOwnerRepo('github:-bad/repo')).toBeNull();
    expect(extractValidatedGitHubOwnerRepo('file:../local-plugin')).toBeNull();
  });
});
