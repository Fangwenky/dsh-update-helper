import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DSH_DESKTOP_BUNDLED_NODE_VERSION,
  buildLinuxRescueScript,
  buildMacOsRescueScript,
  buildWindowsRescueScript,
  generateRescueScripts,
} from '../../src/cli/rescueScripts.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-uh-rescue-'));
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

describe('cross-platform out-of-band rescue scripts (rescue.{sh,command,bat})', () => {
  it('builds Linux rescue.sh preferring system Node >= 20 before DSH Desktop bundled Node 24.22.3', () => {
    const content = buildLinuxRescueScript({
      cliBinPath: '/opt/dsh-update-helper/lib/cli/bin.js',
      defaultProfile: 'desktop',
    });

    expect(content.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(content).not.toContain('\r\n');
    expect(content).toContain('>= 20');
    expect(content).toContain(DSH_DESKTOP_BUNDLED_NODE_VERSION);
    expect(content).toContain('rollback');
    expect(content).toContain('safe-mode');
    expect(content).toContain('doctor');

    // System node discovery MUST precede Desktop bundled Node fallback
    const systemIdx = content.indexOf('command -v node');
    const bundledIdx = content.indexOf('DeepSeek Harness/resources');
    expect(systemIdx).toBeGreaterThan(-1);
    expect(bundledIdx).toBeGreaterThan(systemIdx);
  });

  it('builds macOS rescue.command preferring system Node >= 20 before DeepSeek Harness.app bundled Node 24.22.3', () => {
    const content = buildMacOsRescueScript({
      cliBinPath: '/Users/dev/.dsh/profiles/desktop/node_modules/dsh-update-helper/lib/cli/bin.js',
    });

    expect(content.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(content).not.toContain('\r\n');
    expect(content).toContain('DeepSeek Harness.app/Contents/Resources');
    expect(content).toContain(DSH_DESKTOP_BUNDLED_NODE_VERSION);
    expect(content).toContain('rollback');
    expect(content).toContain('safe-mode');
    expect(content).toContain('doctor');

    const systemIdx = content.indexOf('command -v node');
    const bundledIdx = content.indexOf('DeepSeek Harness.app/Contents/Resources');
    expect(systemIdx).toBeGreaterThan(-1);
    expect(bundledIdx).toBeGreaterThan(systemIdx);
  });

  it('builds Windows rescue.bat with CRLF endings, system Node >= 20 first, and Desktop bundled Node fallback', () => {
    const content = buildWindowsRescueScript({
      cliBinPath:
        'C:\\Users\\dev\\.dsh\\profiles\\desktop\\node_modules\\dsh-update-helper\\lib\\cli\\bin.js',
    });

    expect(content.startsWith('@echo off\r\n')).toBe(true);
    // Every newline must be CRLF
    expect(content.replace(/\r\n/g, '')).not.toContain('\n');
    expect(content).toContain('where node.exe 2^>nul');
    expect(content).not.toContain('enabledelayedexpansion');
    expect(content).toContain('set "RESCUE_CMD="');
    expect(content).toContain(':check_node');
    expect(content).toContain('if exist "%~1\\*" goto :eof');
    expect(content).toContain(
      '%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\node\\node.exe',
    );
    expect(content).toContain(DSH_DESKTOP_BUNDLED_NODE_VERSION);
    expect(content).toContain('rollback');
    expect(content).toContain('safe-mode');
    expect(content).toContain('doctor');
    expect(content).toContain('pause');

    const systemIdx = content.indexOf('where node.exe');
    const bundledIdx = content.indexOf('%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources');
    expect(systemIdx).toBeGreaterThan(-1);
    expect(bundledIdx).toBeGreaterThan(systemIdx);
  });

  it('hardens rescue scripts against batch injection, unescaped %, invalid defaultProfile, directories, and double-click exit (P0-1, P1-14, P2-7)', () => {
    // Rejects invalid defaultProfile via validateSafeIdentifier
    expect(() => buildWindowsRescueScript({ defaultProfile: 'web & calc.exe' })).toThrow();
    expect(() => buildLinuxRescueScript({ defaultProfile: '../evil' })).toThrow();
    expect(() => buildMacOsRescueScript({ defaultProfile: 'CON' })).toThrow();

    // Rejects double quotes in cliBinPath (never silently strips)
    expect(() => buildWindowsRescueScript({ cliBinPath: 'C:\\evil"&calc.exe\\bin.js' })).toThrow();
    expect(() => buildLinuxRescueScript({ cliBinPath: '/tmp/"evil"/bin.js' })).toThrow();

    // Escapes literal `%` -> `%%` in Windows .bat and preserves valid `!` without delayed expansion
    const bat = buildWindowsRescueScript({
      cliBinPath: 'C:\\Users\\alice!100%\\dsh\\bin.js',
      dshHomeDir: 'C:\\Custom%Home!\\.dsh',
      defaultProfile: 'desktop',
    });
    expect(bat).toContain('set "EMBEDDED_CLI_BIN=C:\\Users\\alice!100%%\\dsh\\bin.js"');
    expect(bat).toContain('set "EMBEDDED_DSH_HOME=C:\\Custom%%Home!\\.dsh"');
    expect(bat).not.toContain('enabledelayedexpansion');

    // Linux & macOS check `[ -f "$bin" ] && [ -x "$bin" ]` and macOS uses `${PATH:-}` + interactive pause
    const linux = buildLinuxRescueScript({ dshHomeDir: '/opt/custom-dsh' });
    expect(linux).toContain('[ -f "$bin" ] && [ -x "$bin" ]');
    expect(linux).toContain("EMBEDDED_DSH_HOME='/opt/custom-dsh'");

    const macos = buildMacOsRescueScript({ dshHomeDir: '/opt/custom-dsh' });
    expect(macos).toContain('[ -f "$bin" ] && [ -x "$bin" ]');
    expect(macos).toContain('${PATH:-}');
    expect(macos).toContain('Press Enter to close...');
  });

  it('atomically generates rescue.sh, rescue.command, and rescue.bat under <dshHomeDir>/update-helper/', async () => {
    const dshHomeDir = createTempDir();
    const generated = await generateRescueScripts({
      dshHomeDir,
      cliBinPath: path.join(dshHomeDir, 'bin.js'),
      defaultProfile: 'desktop',
    });

    expect(fs.existsSync(generated.paths.sh)).toBe(true);
    expect(fs.existsSync(generated.paths.command)).toBe(true);
    expect(fs.existsSync(generated.paths.bat)).toBe(true);

    if (process.platform !== 'win32') {
      const shMode = fs.statSync(generated.paths.sh).mode & 0o777;
      const cmdMode = fs.statSync(generated.paths.command).mode & 0o777;
      expect(shMode & 0o100).toBe(0o100);
      expect(cmdMode & 0o100).toBe(0o100);
    }

    expect(fs.readFileSync(generated.paths.sh, 'utf8')).toContain('#!/usr/bin/env bash');
    expect(fs.readFileSync(generated.paths.command, 'utf8')).toContain('DeepSeek Harness.app');
    expect(fs.readFileSync(generated.paths.bat, 'utf8')).toContain('@echo off\r\n');
  });

  it('rejects control characters in cliBinPath', () => {
    expect(() => buildLinuxRescueScript({ cliBinPath: '/tmp/bad\nrm -rf /' })).toThrow();
    expect(() => buildWindowsRescueScript({ cliBinPath: 'C:\\bad\u0000path' })).toThrow();
  });
});
