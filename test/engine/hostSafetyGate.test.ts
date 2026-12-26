import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HostEnvironmentInfo } from '../../src/core/types.js';
import { evaluateHostSafetyGates, hasHardHostBlocker } from '../../src/engine/hostSafetyGate.js';

const FAKE_DSH_HOME = path.join(os.tmpdir(), 'dsh-host-safety-gate-test', '.dsh');
const FAKE_PROFILE_DIR = path.join(FAKE_DSH_HOME, 'profiles', 'web');

function makeBaseEnv(overrides: Partial<HostEnvironmentInfo> = {}): HostEnvironmentInfo {
  return {
    platform: 'linux',
    arch: 'x64',
    distribution: 'npm-global',
    dshVersion: '0.3.0',
    dshChannel: 'latest',
    installDir: '/usr/local/lib/node_modules/@deepseek-ai/dsh',
    dshHomeDir: FAKE_DSH_HOME,
    activeProfile: 'web',
    profileDir: FAKE_PROFILE_DIR,
    availableProfiles: ['web'],
    nodeRuntime: {
      executablePath: '/usr/bin/node',
      version: '24.22.3',
      source: 'current-process',
    },
    canSelfUpgradeHostBinary: true,
    detectedAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

describe('hostSafetyGate', () => {
  it('flags NODE_VERSION_TOO_LOW as a hard blocker when Node does not satisfy target engines.node', () => {
    const findings = evaluateHostSafetyGates({
      env: makeBaseEnv({
        nodeRuntime: {
          executablePath: '/usr/bin/node',
          version: '22.14.0',
          source: 'current-process',
        },
      }),
      targetDshVersion: '0.4.0-alpha.1',
      requiredNodeRange: '^24.22.3 || >=26.13.1',
      readLockFile: () => null,
    });

    const nodeFinding = findings.find((f) => f.code === 'NODE_VERSION_TOO_LOW');
    expect(nodeFinding).toBeDefined();
    expect(nodeFinding?.severity).toBe('blocker');
    expect(hasHardHostBlocker(findings)).toBe(true);

    // Satisfied Node version passes cleanly
    const okFindings = evaluateHostSafetyGates({
      env: makeBaseEnv(),
      targetDshVersion: '0.4.0-alpha.1',
      requiredNodeRange: '^24.22.3 || >=26.13.1',
      readLockFile: () => null,
    });
    expect(okFindings.find((f) => f.code === 'NODE_VERSION_TOO_LOW')).toBeUndefined();
    expect(hasHardHostBlocker(okFindings)).toBe(false);
  });

  it('triggers WINDOWS_WORKSPACE_IN_INSTALL_DIR (#16390 red card) for cwd or user workspace inside Windows installDir', () => {
    const winEnv = makeBaseEnv({
      platform: 'win32',
      distribution: 'electron-desktop',
      installDir: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\DeepSeek Harness',
      dshHomeDir: 'C:\\Users\\Alice\\.dsh',
      activeProfile: 'desktop',
      profileDir: 'C:\\Users\\Alice\\.dsh\\profiles\\desktop',
      canSelfUpgradeHostBinary: false,
    });

    const findings = evaluateHostSafetyGates({
      env: winEnv,
      targetDshVersion: '0.4.0-alpha.1',
      cwd: '\\\\?\\c:\\users\\alice\\appdata\\local\\programs\\deepseek harness\\my-app',
      installDirEntries: [
        { name: 'resources', hasGitDir: false },
        { name: 'locales', hasGitDir: false },
        { name: 'workspace', hasGitDir: true },
      ],
      readLockFile: () => null,
    });

    const winBlocker = findings.find((f) => f.code === 'WINDOWS_WORKSPACE_IN_INSTALL_DIR');
    expect(winBlocker).toBeDefined();
    expect(winBlocker?.severity).toBe('blocker');
    expect(winBlocker?.evidencePaths?.length).toBeGreaterThanOrEqual(2);
    expect(hasHardHostBlocker(findings)).toBe(true);

    // Non-Windows platforms do not fire WINDOWS_WORKSPACE_IN_INSTALL_DIR
    const linuxFindings = evaluateHostSafetyGates({
      env: makeBaseEnv(),
      targetDshVersion: '0.4.0-alpha.1',
      cwd: '/usr/local/lib/node_modules/@deepseek-ai/dsh/workspace',
      installDirEntries: [{ name: 'workspace', hasGitDir: true }],
      readLockFile: () => null,
    });
    expect(
      linuxFindings.find((f) => f.code === 'WINDOWS_WORKSPACE_IN_INSTALL_DIR'),
    ).toBeUndefined();
  });

  it('classifies CORE_PACKAGE_SHADOWED (#13385) as blocker for critical storage/core packages and warning otherwise', () => {
    const criticalFindings = evaluateHostSafetyGates({
      env: makeBaseEnv(),
      targetDshVersion: '0.4.0-alpha.1',
      shadowedCorePackages: [
        {
          packageName: '@deepseek-ai/dsh-storage-domain',
          shadowedByPlugin: 'bad-storage-plugin',
          evidencePath: '/home/dev/.dsh/profiles/web/node_modules/bad-storage-plugin/package.json',
        },
      ],
      readLockFile: () => null,
    });
    const critical = criticalFindings.find((f) => f.code === 'CORE_PACKAGE_SHADOWED');
    expect(critical?.severity).toBe('blocker');
    expect(hasHardHostBlocker(criticalFindings)).toBe(true);

    const minorFindings = evaluateHostSafetyGates({
      env: makeBaseEnv(),
      targetDshVersion: '0.4.0-alpha.1',
      shadowedCorePackages: [
        {
          packageName: '@deepseek-ai/dsh-client-ui-extra',
          shadowedByPlugin: 'minor-shadow-plugin',
        },
      ],
      readLockFile: () => null,
    });
    const minor = minorFindings.find((f) => f.code === 'CORE_PACKAGE_SHADOWED');
    expect(minor?.severity).toBe('warning');
    expect(hasHardHostBlocker(minorFindings)).toBe(false);
  });

  it('reports ACTIVE_PROCESS_LOCK, ACTIVE_LONG_CONNECTIONS, and EXEMPTIONS_WILL_EXPIRE warnings', () => {
    const findings = evaluateHostSafetyGates({
      env: makeBaseEnv({ distribution: 'electron-desktop', canSelfUpgradeHostBinary: false }),
      targetDshVersion: '0.4.0-alpha.1',
      currentPid: 1000,
      isProcessAlive: (pid) => pid === 4242,
      readLockFile: () => ({
        pid: 4242,
        startedAt: '2026-12-26T00:00:00.000Z',
        operation: 'apply-plan',
        profile: 'desktop',
      }),
      expiringExemptions: [
        {
          pluginKey: 'legacy-plugin',
          exemptedDshVersion: '0.3.0',
          expiresAtTarget: true,
          reason: 'expires',
        },
      ],
    });

    expect(findings.find((f) => f.code === 'ACTIVE_PROCESS_LOCK')?.severity).toBe('warning');
    expect(findings.find((f) => f.code === 'ACTIVE_LONG_CONNECTIONS')?.severity).toBe('warning');
    expect(findings.find((f) => f.code === 'EXEMPTIONS_WILL_EXPIRE')?.severity).toBe('warning');
    expect(hasHardHostBlocker(findings)).toBe(false);

    // Dead PID lock must not trigger ACTIVE_PROCESS_LOCK
    const staleLockFindings = evaluateHostSafetyGates({
      env: makeBaseEnv(),
      targetDshVersion: '0.4.0-alpha.1',
      currentPid: 1000,
      isProcessAlive: () => false,
      readLockFile: () => ({
        pid: 9999,
        startedAt: '2026-12-25T00:00:00.000Z',
        operation: 'apply-plan',
        profile: 'web',
      }),
    });
    expect(staleLockFindings.find((f) => f.code === 'ACTIVE_PROCESS_LOCK')).toBeUndefined();
  });

  it('[P1-11, P2-4] enforces offline DEFAULT_REQUIRED_NODE_RANGE floor, rejects invalid PIDs, and avoids non-Desktop src/ false positives', () => {
    // Offline/omitted requiredNodeRange still blocks Node 18
    const node18Findings = evaluateHostSafetyGates({
      env: makeBaseEnv({
        nodeRuntime: {
          executablePath: '/usr/bin/node',
          version: '18.20.4',
          source: 'current-process',
        },
      }),
      targetDshVersion: '0.4.0-alpha.1',
      readLockFile: () => null,
    });
    expect(node18Findings.find((f) => f.code === 'NODE_VERSION_TOO_LOW')?.severity).toBe('blocker');
    expect(hasHardHostBlocker(node18Findings)).toBe(true);

    // Non-Desktop git-source installDir with `src/` and empty workspacePaths must NOT false-positive
    const gitWinFindings = evaluateHostSafetyGates({
      env: makeBaseEnv({
        platform: 'win32',
        distribution: 'git-source',
        installDir: 'C:\\repos\\deepseek-harness',
      }),
      targetDshVersion: '0.4.0-alpha.1',
      workspacePaths: ['', '   '],
      installDirEntries: [{ name: 'src', hasGitDir: false }],
      readLockFile: () => ({
        pid: -1,
        startedAt: '2026-12-26T00:00:00.000Z',
        operation: 'invalid',
        profile: 'web',
      }),
      isProcessAlive: () => true,
    });
    expect(
      gitWinFindings.find((f) => f.code === 'WINDOWS_WORKSPACE_IN_INSTALL_DIR'),
    ).toBeUndefined();
    expect(gitWinFindings.find((f) => f.code === 'ACTIVE_PROCESS_LOCK')).toBeUndefined();
  });
});
