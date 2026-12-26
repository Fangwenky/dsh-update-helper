import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { resolveProfileControlFiles, resolveUpdateHelperPaths } from '../core/paths.js';
import { normalizePathForComparison } from '../core/security.js';
import type { HostEnvironmentInfo, HostGateFinding, LockfileRecord } from '../core/types.js';
import type { CompatibilityExemptionEntry } from './semverCompat.js';

export const DEFAULT_REQUIRED_NODE_RANGE = '>=20.11.0';
const MAX_LOCK_FILE_BYTES = 512 * 1024; // 512 KiB

const CRITICAL_CORE_PACKAGES = new Set([
  '@deepseek-ai/dsh-storage-domain',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-core',
  '@deepseek-ai/dsh',
]);

const KNOWN_INSTALL_RUNTIME_DIRS = new Set([
  'resources',
  'locales',
  'swiftshader',
  'node_modules',
  'bin',
  'lib',
  'dist',
  'app',
  'frameworks',
  'contents',
  'crashpad',
]);

const BASE_SUSPICIOUS_WORKSPACE_DIR_NAMES = new Set([
  'workspace',
  'workspaces',
  'projects',
  'repos',
  'repositories',
  'code',
  'work',
]);

export interface ShadowedPackageEvidence {
  readonly packageName: string;
  readonly shadowedByPlugin: string;
  readonly evidencePath?: string;
}

export interface HostSafetyGateInput {
  readonly env: HostEnvironmentInfo;
  readonly targetDshVersion: string;
  readonly requiredNodeRange?: string;
  readonly cwd?: string;
  readonly workspacePaths?: readonly string[];
  readonly installDirEntries?: readonly { readonly name: string; readonly hasGitDir?: boolean }[];
  readonly shadowedCorePackages?: readonly ShadowedPackageEvidence[];
  readonly expiringExemptions?: readonly CompatibilityExemptionEntry[];
  readonly activeLongConnectionsCount?: number;
  readonly currentPid?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly readLockFile?: (lockFilePath: string) => LockfileRecord | null;
  readonly inspectInstallDirEntries?: (
    installDir: string,
  ) => readonly { readonly name: string; readonly hasGitDir?: boolean }[];
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // EPERM means the process exists but belongs to another user/privilege level.
    return code === 'EPERM';
  }
}

function defaultReadLockFile(lockFilePath: string): LockfileRecord | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(lockFilePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_LOCK_FILE_BYTES) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.pid !== 'number' ||
      !Number.isInteger(rec.pid) ||
      rec.pid <= 0 ||
      typeof rec.startedAt !== 'string'
    ) {
      return null;
    }
    return {
      pid: rec.pid,
      startedAt: rec.startedAt,
      operation: typeof rec.operation === 'string' ? rec.operation : 'unknown',
      profile: typeof rec.profile === 'string' ? rec.profile : 'default',
      hostname: typeof rec.hostname === 'string' ? rec.hostname : undefined,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

function defaultInspectInstallDirEntries(
  installDir: string,
): readonly { readonly name: string; readonly hasGitDir?: boolean }[] {
  try {
    if (!fs.existsSync(installDir)) {
      return [];
    }
    const entries = fs.readdirSync(installDir, { withFileTypes: true });
    const dirs: Array<{ readonly name: string; readonly hasGitDir?: boolean }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const hasGitDir = fs.existsSync(path.join(installDir, entry.name, '.git'));
      dirs.push({ name: entry.name, hasGitDir });
    }
    return dirs;
  } catch {
    return [];
  }
}

function isWindowsPathInside(parentDir: string, candidatePath: string): boolean {
  const normParent = normalizePathForComparison(parentDir, 'win32');
  const normCandidate = normalizePathForComparison(candidatePath, 'win32');
  const resolvedParent = path.win32.resolve(normParent);
  const resolvedCandidate = path.win32.resolve(normCandidate);
  const rel = path.win32.relative(resolvedParent, resolvedCandidate);
  if (rel === '') {
    return true;
  }
  return rel !== '..' && !rel.startsWith('..\\') && !path.win32.isAbsolute(rel);
}

/**
 * Evaluates all 6 host safety gates for an upgrade/downgrade preflight check:
 * 1. `NODE_VERSION_TOO_LOW` (blocker — falls back to `DEFAULT_REQUIRED_NODE_RANGE` when offline)
 * 2. `WINDOWS_WORKSPACE_IN_INSTALL_DIR` (blocker — guards against #16390)
 * 3. `CORE_PACKAGE_SHADOWED` (blocker for critical core packages, warning otherwise — guards against #13385)
 * 4. `ACTIVE_PROCESS_LOCK` (warning)
 * 5. `ACTIVE_LONG_CONNECTIONS` (warning)
 * 6. `EXEMPTIONS_WILL_EXPIRE` (warning)
 */
export function evaluateHostSafetyGates(input: HostSafetyGateInput): readonly HostGateFinding[] {
  const findings: HostGateFinding[] = [];
  const { env, targetDshVersion } = input;

  // 1. NODE_VERSION_TOO_LOW (offline-safe minimum baseline >=20.11.0)
  const effectiveNodeRange = input.requiredNodeRange?.trim() || DEFAULT_REQUIRED_NODE_RANGE;
  const currentNode = semver.valid(env.nodeRuntime.version);
  const validRange = semver.validRange(effectiveNodeRange, { includePrerelease: true });
  if (
    validRange !== null &&
    (!currentNode ||
      currentNode === '0.0.0' ||
      !semver.satisfies(currentNode, effectiveNodeRange, { includePrerelease: true }))
  ) {
    findings.push({
      code: 'NODE_VERSION_TOO_LOW',
      severity: 'blocker',
      title: 'Node.js runtime version does not meet target DSH requirement',
      detail: `Current Node.js is v${env.nodeRuntime.version}, but DSH ${targetDshVersion} requires Node.js ${effectiveNodeRange}.`,
      remediation: `Upgrade Node.js to a version satisfying "${effectiveNodeRange}" before upgrading DSH to ${targetDshVersion}.`,
      evidencePaths: env.nodeRuntime.executablePath ? [env.nodeRuntime.executablePath] : undefined,
    });
  }

  // 2. WINDOWS_WORKSPACE_IN_INSTALL_DIR (#16390)
  if (env.platform === 'win32' && env.installDir) {
    const endangeredPaths: string[] = [];
    const candidateWorkspaces: string[] = [];
    if (typeof input.cwd === 'string' && input.cwd.trim().length > 0) {
      candidateWorkspaces.push(input.cwd.trim());
    }
    if (input.workspacePaths) {
      for (const ws of input.workspacePaths) {
        if (typeof ws === 'string' && ws.trim().length > 0) {
          candidateWorkspaces.push(ws.trim());
        }
      }
    }

    for (const wsPath of candidateWorkspaces) {
      if (isWindowsPathInside(env.installDir, wsPath)) {
        endangeredPaths.push(wsPath);
      }
    }

    const dirEntries =
      input.installDirEntries ??
      (input.inspectInstallDirEntries ?? defaultInspectInstallDirEntries)(env.installDir);
    const isDesktop = env.distribution === 'electron-desktop';
    for (const entry of dirEntries) {
      const lower = entry.name.toLowerCase();
      if (KNOWN_INSTALL_RUNTIME_DIRS.has(lower)) {
        continue;
      }
      // Only flag `src` heuristic for Electron Desktop install dirs (avoid false positives on git-source/npm-global)
      const isSuspiciousName =
        BASE_SUSPICIOUS_WORKSPACE_DIR_NAMES.has(lower) || (isDesktop && lower === 'src');
      if (entry.hasGitDir || isSuspiciousName) {
        endangeredPaths.push(path.win32.join(env.installDir, entry.name));
      }
    }

    if (endangeredPaths.length > 0) {
      const uniqueEvidence = [...new Set(endangeredPaths)];
      findings.push({
        code: 'WINDOWS_WORKSPACE_IN_INSTALL_DIR',
        severity: 'blocker',
        title: 'User workspace detected inside Windows DSH installation directory (#16390)',
        detail:
          'Windows DSH installers clean the installation directory during upgrades. One or more workspace directories or the active working directory reside inside the DSH installation directory and risk permanent data loss.',
        remediation:
          'Move all user workspaces outside the DSH installation directory (e.g. to %USERPROFILE%\\Projects) and change working directory before upgrading.',
        evidencePaths: uniqueEvidence,
      });
    }
  }

  // 3. CORE_PACKAGE_SHADOWED (#13385)
  const shadowed = input.shadowedCorePackages ?? [];
  if (shadowed.length > 0) {
    const shadowedPkgNames = [...new Set(shadowed.map((item) => item.packageName))].sort();
    const offendingPlugins = [...new Set(shadowed.map((item) => item.shadowedByPlugin))].sort();
    const isCritical = shadowedPkgNames.some((pkg) => CRITICAL_CORE_PACKAGES.has(pkg));
    const evidencePaths = [
      ...new Set(
        shadowed
          .map((item) => item.evidencePath)
          .filter((p): p is string => typeof p === 'string' && p.length > 0),
      ),
    ];

    findings.push({
      code: 'CORE_PACKAGE_SHADOWED',
      severity: isCritical ? 'blocker' : 'warning',
      title: 'Plugin directly installs or shadows core DSH runtime package (#13385)',
      detail: `Core package(s) ${shadowedPkgNames.join(', ')} are directly declared/bundled by plugin(s): ${offendingPlugins.join(', ')}. Duplicate instances can corrupt DSH storage or Cordis runtime state.`,
      remediation:
        'Quarantine or update the offending plugin(s) so core @deepseek-ai/dsh-* packages are declared only as optional peerDependencies.',
      evidencePaths: evidencePaths.length > 0 ? evidencePaths : undefined,
    });
  }

  // 4. ACTIVE_PROCESS_LOCK
  const isAlive = input.isProcessAlive ?? defaultIsProcessAlive;
  const readLock = input.readLockFile ?? defaultReadLockFile;
  const currentPid = input.currentPid ?? process.pid;
  let lockFilePath: string | null = null;
  try {
    lockFilePath = resolveUpdateHelperPaths(env.dshHomeDir).lockFile;
  } catch {
    lockFilePath = null;
  }

  if (lockFilePath) {
    const lockRecord = readLock(lockFilePath);
    if (
      lockRecord &&
      Number.isInteger(lockRecord.pid) &&
      lockRecord.pid > 0 &&
      lockRecord.pid !== currentPid &&
      isAlive(lockRecord.pid)
    ) {
      findings.push({
        code: 'ACTIVE_PROCESS_LOCK',
        severity: 'warning',
        title: 'Another upgrade or maintenance process holds the update-helper lock',
        detail: `Process PID ${lockRecord.pid} has held lock.json since ${lockRecord.startedAt} for operation "${lockRecord.operation}" (profile "${lockRecord.profile}").`,
        remediation:
          'Wait for the active operation to complete, or run `dsh-update-helper doctor --fix` if the lock belongs to a hung process.',
        evidencePaths: [lockFilePath],
      });
    }
  }

  // 5. ACTIVE_LONG_CONNECTIONS
  const activeConns = input.activeLongConnectionsCount;
  if (
    env.distribution === 'electron-desktop' ||
    (typeof activeConns === 'number' && activeConns > 0)
  ) {
    const detail =
      typeof activeConns === 'number' && activeConns > 0
        ? `Detected ${activeConns} active long-lived connection(s) (WebSocket/SSE/terminal/agent) that may block a clean Desktop restart.`
        : 'DSH Desktop upgrades require restarting the signed Electron application. Active long-lived connections (agent runs, terminals, or SSE/WebSocket streams) can delay or block restart.';
    findings.push({
      code: 'ACTIVE_LONG_CONNECTIONS',
      severity: 'warning',
      title: 'Close active long-lived connections before restarting DSH Desktop',
      detail,
      remediation:
        'Finish or pause active agent sessions, terminal processes, and remote streams before invoking the official Desktop updater.',
    });
  }

  // 6. EXEMPTIONS_WILL_EXPIRE
  const expiring = (input.expiringExemptions ?? []).filter((item) => item.expiresAtTarget);
  if (expiring.length > 0) {
    let compatPath: string | undefined;
    try {
      compatPath = resolveProfileControlFiles(env.dshHomeDir, env.activeProfile).compatibilityJson;
    } catch {
      compatPath = undefined;
    }
    const pluginSummary = expiring
      .map((item) => `${item.pluginKey} (exempted for ${item.exemptedDshVersion})`)
      .join(', ');

    findings.push({
      code: 'EXEMPTIONS_WILL_EXPIRE',
      severity: 'warning',
      title: 'Existing compatibility.json exemptions will expire at target DSH version',
      detail: `${expiring.length} exact-version compatibility exemption(s) will no longer apply on DSH ${targetDshVersion}: ${pluginSummary}.`,
      remediation:
        'Review affected plugins below: co-upgrade to a compatible version or quarantine them before upgrading.',
      evidencePaths: compatPath ? [compatPath] : undefined,
    });
  }

  return findings;
}

/**
 * Returns true if any host gate finding is a hard blocker (e.g. `NODE_VERSION_TOO_LOW`,
 * `WINDOWS_WORKSPACE_IN_INSTALL_DIR`, or critical `CORE_PACKAGE_SHADOWED`).
 */
export function hasHardHostBlocker(findings: readonly HostGateFinding[]): boolean {
  return findings.some((finding) => finding.severity === 'blocker');
}
