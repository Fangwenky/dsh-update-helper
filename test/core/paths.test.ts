import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  resolveDshHomeDir,
  resolvePlanFile,
  resolveProfileControlFiles,
  resolveProfileDir,
  resolveQuarantineFile,
  resolveSnapshotDir,
  resolveUpdateHelperPaths,
} from '../../src/core/paths.js';
import { SecurityValidationError } from '../../src/core/security.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-uh-paths-'));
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

describe('src/core/paths', () => {
  it('resolves DSH_HOME with explicit override > env > default ~/.dsh precedence', () => {
    const explicit = createTempHome();
    const envHome = createTempHome();

    expect(resolveDshHomeDir(explicit, { DSH_HOME: envHome })).toBe(path.resolve(explicit));
    expect(resolveDshHomeDir(undefined, { DSH_HOME: envHome })).toBe(path.resolve(envHome));
    expect(resolveDshHomeDir(undefined, {})).toBe(path.resolve(os.homedir(), '.dsh'));
  });

  it('rejects null bytes and ASCII control characters in DSH_HOME override or environment', () => {
    const badHomes = [
      '/tmp/dsh\0evil',
      '/tmp/dsh\nevil',
      '/tmp/dsh\r\nevil',
      '/tmp/dsh\tevil',
      '/tmp/dsh\x1b[31m',
      '/tmp/dsh\x7f',
    ];
    for (const bad of badHomes) {
      expect(() => resolveDshHomeDir(bad, {})).toThrow(SecurityValidationError);
      expect(() => resolveDshHomeDir(undefined, { DSH_HOME: bad })).toThrow(
        SecurityValidationError,
      );
    }
  });

  it('resolves all managed update-helper subpaths strictly within DSH_HOME/update-helper', () => {
    const home = createTempHome();
    const paths = resolveUpdateHelperPaths(home);
    const expectedRoot = path.join(home, 'update-helper');

    expect(paths.rootDir).toBe(expectedRoot);
    expect(paths.lockFile).toBe(path.join(expectedRoot, 'lock.json'));
    expect(paths.preferencesFile).toBe(path.join(expectedRoot, 'preferences.json'));
    expect(paths.catalogCacheFile).toBe(path.join(expectedRoot, 'catalog-cache.json'));
    expect(paths.quarantineDir).toBe(path.join(expectedRoot, 'quarantine'));
    expect(paths.pendingPlanFile).toBe(path.join(expectedRoot, 'pending-plan.json'));
    expect(paths.plansDir).toBe(path.join(expectedRoot, 'plans'));
    expect(paths.executionStateFile).toBe(path.join(expectedRoot, 'execution-state.json'));
    expect(paths.snapshotsDir).toBe(path.join(expectedRoot, 'snapshots'));
    expect(paths.rescueScripts.sh).toBe(path.join(expectedRoot, 'rescue.sh'));
    expect(paths.rescueScripts.command).toBe(path.join(expectedRoot, 'rescue.command'));
    expect(paths.rescueScripts.bat).toBe(path.join(expectedRoot, 'rescue.bat'));
  });

  it('resolves dynamic profile, quarantine, plan, snapshot, and control-file paths safely', () => {
    const home = createTempHome();

    expect(resolveProfileDir(home, 'desktop')).toBe(path.join(home, 'profiles', 'desktop'));
    expect(resolveQuarantineFile(home, 'desktop')).toBe(
      path.join(home, 'update-helper', 'quarantine', 'desktop.json'),
    );
    expect(resolvePlanFile(home, 'plan-20261226-01')).toBe(
      path.join(home, 'update-helper', 'plans', 'plan-20261226-01.json'),
    );
    expect(resolveSnapshotDir(home, 'snap-20261226-0442')).toBe(
      path.join(home, 'update-helper', 'snapshots', 'snap-20261226-0442'),
    );

    const control = resolveProfileControlFiles(home, 'web');
    expect(control.globalCordisPatch).toBe(path.join(home, 'cordis.patch.yml'));
    expect(control.packageJson).toBe(path.join(home, 'profiles', 'web', 'package.json'));
    expect(control.pnpmLock).toBe(path.join(home, 'profiles', 'web', 'pnpm-lock.yaml'));
    expect(control.cordisPatch).toBe(path.join(home, 'profiles', 'web', 'cordis.patch.yml'));
    expect(control.compatibilityJson).toBe(
      path.join(home, 'profiles', 'web', 'compatibility.json'),
    );
    expect(control.desktopLock).toBe(path.join(home, 'profiles', 'web', 'lock'));
    expect(control.nodeModulesDir).toBe(path.join(home, 'profiles', 'web', 'node_modules'));
  });

  it('rejects path traversal and unsafe identifiers in all dynamic path resolvers', () => {
    const home = createTempHome();
    const malicious = ['../escape', '..\\escape', '.hidden', 'a/b', 'id;rm', ''];

    for (const bad of malicious) {
      expect(() => resolveProfileDir(home, bad)).toThrow(SecurityValidationError);
      expect(() => resolveQuarantineFile(home, bad)).toThrow(SecurityValidationError);
      expect(() => resolvePlanFile(home, bad)).toThrow(SecurityValidationError);
      expect(() => resolveSnapshotDir(home, bad)).toThrow(SecurityValidationError);
      expect(() => resolveProfileControlFiles(home, bad)).toThrow(SecurityValidationError);
    }
  });
});
