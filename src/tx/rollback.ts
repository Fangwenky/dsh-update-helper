import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import {
  type DoctorIssue,
  type DoctorReport,
  type DshDistributionKind,
  type DshPluginInventoryLike,
  type RollbackInput,
  type RollbackResult,
  type SafeExecFileOptions,
  type SafeExecFileResult,
  type SnapshotManifest,
  assertPathWithinRoot,
  atomicWriteFile,
  resolveProfileControlFiles,
  resolveQuarantineFile,
  resolveUpdateHelperPaths,
  safeExecFile,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/index.js';
import { type LockfileDeps, cleanStaleLockfile, inspectLockfile, withLock } from './lockfile.js';
import {
  type SnapshotAllowlistRelativePath,
  createSnapshot,
  listSnapshots,
  readSnapshotFile,
  resolveSnapshotSourceMap,
  verifySnapshotIntegrity,
} from './snapshotStore.js';
import {
  findFatalRecoveryBakFiles,
  listCordisPatchEntries,
  mergeFatalRecoveryBackupYaml,
  parseCordisDocument,
  patchCordisPatchFile,
} from './yamlPatcher.js';

export type PackageManagerKind = 'pnpm' | 'npm';

export type CommandRunner = (
  bin: string,
  args: readonly string[],
  options?: SafeExecFileOptions,
) => Promise<SafeExecFileResult>;

export interface PackageManagerInvocation {
  readonly bin: string;
  readonly prefixArgs: readonly string[];
  readonly kind: PackageManagerKind;
}

export interface ResolvePackageManagerOptions {
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly jsEntrypointOverride?: string;
}

const WINDOWS_BATCH_RE = /\.(?:cmd|bat)$/i;

function isJsEntrypoint(candidate: string): boolean {
  return /\.(?:c|m)?js$/i.test(candidate);
}

/**
 * Resolves a shell-free, batch-free (`no .cmd/.bat`) executable + prefix args for `pnpm` or `npm`.
 * On Windows, resolves the underlying `.js`/`.cjs` CLI entrypoint and invokes it directly via `nodeExecPath`.
 */
export function resolvePackageManagerInvocation(
  kind: PackageManagerKind,
  options: ResolvePackageManagerOptions = {},
): PackageManagerInvocation {
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  if (options.jsEntrypointOverride) {
    if (WINDOWS_BATCH_RE.test(options.jsEntrypointOverride)) {
      throw new Error(
        `Refusing Windows batch shim for ${kind}: ${options.jsEntrypointOverride}. Provide a JS entrypoint instead.`,
      );
    }
    return {
      bin: nodeExec,
      prefixArgs: [options.jsEntrypointOverride],
      kind,
    };
  }

  // Honor npm_execpath if it points to a matching JS/CJS entrypoint (works across all OSes).
  const npmExecPath = env.npm_execpath;
  if (npmExecPath && isJsEntrypoint(npmExecPath) && !WINDOWS_BATCH_RE.test(npmExecPath)) {
    const base = path.basename(npmExecPath).toLowerCase();
    if ((kind === 'pnpm' && base.includes('pnpm')) || (kind === 'npm' && base.includes('npm'))) {
      if (fs.existsSync(npmExecPath)) {
        return { bin: nodeExec, prefixArgs: [npmExecPath], kind };
      }
    }
  }

  if (platform === 'win32') {
    const nodeDir = path.dirname(nodeExec);
    const candidates: string[] = [];
    if (kind === 'npm') {
      candidates.push(
        path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ...(env.APPDATA
          ? [path.join(env.APPDATA, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js')]
          : []),
      );
    } else {
      candidates.push(
        ...(env.PNPM_HOME
          ? [
              path.join(env.PNPM_HOME, 'pnpm.cjs'),
              path.join(env.PNPM_HOME, 'global', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
            ]
          : []),
        ...(env.APPDATA
          ? [path.join(env.APPDATA, 'npm', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')]
          : []),
        path.join(nodeDir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
        path.join(nodeDir, 'node_modules', 'corepack', 'dist', 'pnpm.js'),
      );
    }

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return { bin: nodeExec, prefixArgs: [candidate], kind };
      }
    }

    // Fallback to corepack JS entrypoint next to node if available for pnpm.
    const corepackJs = path.join(nodeDir, 'node_modules', 'corepack', 'dist', 'corepack.js');
    if (kind === 'pnpm' && fs.existsSync(corepackJs)) {
      return { bin: nodeExec, prefixArgs: [corepackJs, 'pnpm'], kind };
    }

    throw new Error(
      `Unable to locate a non-batch JavaScript entrypoint for "${kind}" on Windows (refusing ${kind}.cmd).`,
    );
  }

  return {
    bin: kind,
    prefixArgs: [],
    kind,
  };
}

export interface ExecuteRollbackOptions extends LockfileDeps {
  readonly dshHomeDir: string;
  readonly profile: string;
  readonly snapshotId?: string;
  readonly restoreHostBinary?: boolean;
  readonly restoreDependencies?: boolean;
  readonly commandRunner?: CommandRunner;
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
  /** Set true when caller already holds `lock.json` (e.g. auto-rollback inside upgrade). */
  readonly lockHeld?: boolean;
}

export interface EnterSafeModeOptions extends LockfileDeps {
  readonly dshHomeDir: string;
  readonly profile: string;
  readonly dshVersion?: string;
  readonly distribution?: DshDistributionKind;
  readonly nodeVersion?: string;
  readonly pluginInventory?: DshPluginInventoryLike;
  readonly lockHeld?: boolean;
}

export interface RunDoctorOptions extends LockfileDeps {
  readonly dshHomeDir: string;
  readonly profile: string;
  readonly fix?: boolean;
}

const PROTECTED_CORE_PACKAGES = new Set([
  'dsh-update-helper',
  '@fangwenky/dsh-update-helper',
  '@deepseek-ai/dsh',
  '@deepseek-ai/cordis',
]);

/**
 * Returns `true` for core DSH / Cordis packages and `dsh-update-helper` itself,
 * which must remain enabled during safe-mode rescue.
 */
export function isProtectedCorePlugin(name: string): boolean {
  if (PROTECTED_CORE_PACKAGES.has(name)) {
    return true;
  }
  return name.startsWith('@deepseek-ai/dsh-') || name.startsWith('@deepseek-ai/cordis-');
}

async function detectProfilePackageManager(
  profileDir: string,
  distribution: DshDistributionKind,
): Promise<PackageManagerKind> {
  if (distribution === 'npm-global') {
    const hasPnpmLock = fs.existsSync(path.join(profileDir, 'pnpm-lock.yaml'));
    return hasPnpmLock ? 'pnpm' : 'npm';
  }
  return 'pnpm';
}

async function performRollbackUnlocked(options: ExecuteRollbackOptions): Promise<RollbackResult> {
  const safeProfile = validateSafeIdentifier(options.profile, 'profile');
  const warnings: string[] = [];
  const restoredFiles: string[] = [];
  const restoredPlugins: string[] = [];
  const commandRunner = options.commandRunner ?? safeExecFile;

  // 1. Resolve target snapshot ID.
  let targetSnapshotId = options.snapshotId;
  if (targetSnapshotId !== undefined) {
    targetSnapshotId = validateSafeIdentifier(targetSnapshotId, 'snapshotId');
  } else {
    const snapshots = await listSnapshots(options.dshHomeDir, { profile: safeProfile });
    const latest = snapshots[0];
    if (!latest) {
      return {
        success: false,
        snapshotId: '',
        profile: safeProfile,
        restoredDshVersion: '0.0.0',
        restoredFiles: [],
        restoredPlugins: [],
        hostDowngraded: false,
        warnings: [],
        error: `No snapshots found for profile "${safeProfile}".`,
      };
    }
    targetSnapshotId = latest.snapshotId;
  }

  // 2. Mandatory SHA-256 integrity verification BEFORE writing anything.
  const integrity = await verifySnapshotIntegrity(options.dshHomeDir, targetSnapshotId);
  if (!integrity.valid || !integrity.manifest) {
    return {
      success: false,
      snapshotId: targetSnapshotId,
      profile: safeProfile,
      restoredDshVersion: '0.0.0',
      restoredFiles: [],
      restoredPlugins: [],
      hostDowngraded: false,
      warnings: [],
      error: `Snapshot integrity verification failed for "${targetSnapshotId}": ${integrity.errors.join(' | ')}`,
    };
  }

  const manifest = integrity.manifest;
  const targetProfile = manifest.profile;
  const sourceMap = resolveSnapshotSourceMap(options.dshHomeDir, targetProfile);
  const helperPaths = resolveUpdateHelperPaths(options.dshHomeDir);
  const controlFiles = resolveProfileControlFiles(options.dshHomeDir, targetProfile);
  const restoredRelativeSet = new Set<string>();

  // 3. Atomically restore allowlisted control-plane files (NEVER touch sessions/workspaces/secrets).
  for (const entry of manifest.files) {
    const rel = entry.relativePath as SnapshotAllowlistRelativePath;
    const canonicalDest = assertPathWithinRoot(helperPaths.dshHomeDir, sourceMap[rel]);
    const content = await readSnapshotFile(options.dshHomeDir, targetSnapshotId, rel);
    await atomicWriteFile(canonicalDest, content, { dirMode: 0o700, fileMode: 0o600 });
    restoredFiles.push(canonicalDest);
    restoredRelativeSet.add(rel);
  }

  // If quarantine file did NOT exist at snapshot time, clear any quarantine records added afterward.
  if (!restoredRelativeSet.has('profile-quarantine.json')) {
    const quarantinePath = resolveQuarantineFile(options.dshHomeDir, targetProfile);
    if (fs.existsSync(quarantinePath)) {
      const emptyDoc = {
        schemaVersion: 1,
        profile: targetProfile,
        updatedAt: (options.now ?? (() => new Date()))().toISOString(),
        records: [],
      };
      await atomicWriteFile(quarantinePath, `${JSON.stringify(emptyDoc, null, 2)}\n`, {
        dirMode: 0o700,
        fileMode: 0o600,
      });
      restoredFiles.push(quarantinePath);
    }
  }

  // 4. Detect official fatal-recovery.ts `cordis.patch.yml.bak-*` files and assist recovery.
  const bakFiles = await findFatalRecoveryBakFiles(options.dshHomeDir, targetProfile);
  if (bakFiles.length > 0) {
    warnings.push(
      `Detected ${bakFiles.length} official fatal-recovery backup file(s): ${bakFiles.map((b) => b.fileName).join(', ')}.`,
    );

    // If snapshot lacked profile-cordis.patch.yml, merge from the latest profile .bak-* file.
    if (!restoredRelativeSet.has('profile-cordis.patch.yml')) {
      const latestProfileBak = bakFiles.find((b) => b.scope === 'profile');
      if (latestProfileBak) {
        try {
          const bakRaw = await fs.promises.readFile(latestProfileBak.path, 'utf8');
          let currentRaw = '';
          try {
            currentRaw = await fs.promises.readFile(controlFiles.cordisPatch, 'utf8');
          } catch {
            // Current file may not exist yet.
          }
          const merged = mergeFatalRecoveryBackupYaml(currentRaw, bakRaw);
          await atomicWriteFile(controlFiles.cordisPatch, merged.yaml, {
            dirMode: 0o700,
            fileMode: 0o600,
          });
          restoredFiles.push(controlFiles.cordisPatch);
          for (const entryName of merged.restoredEntries) {
            restoredPlugins.push(entryName);
          }
          warnings.push(
            `Merged ${merged.restoredEntries.length} plugin entry/entries from ${latestProfileBak.fileName} into cordis.patch.yml.`,
          );
        } catch (bakError) {
          warnings.push(
            `Failed to merge ${latestProfileBak.fileName}: ${bakError instanceof Error ? bakError.message : String(bakError)}`,
          );
        }
      }
    }
  }

  for (const pluginName of manifest.enabledPlugins) {
    if (!restoredPlugins.includes(pluginName)) {
      restoredPlugins.push(pluginName);
    }
  }

  // 5. Restore plugin dependencies offline when package.json / pnpm-lock.yaml were restored.
  const shouldRestoreDeps =
    options.restoreDependencies !== false &&
    (restoredRelativeSet.has('profile-package.json') ||
      restoredRelativeSet.has('profile-pnpm-lock.yaml'));

  if (shouldRestoreDeps) {
    const pmKind = await detectProfilePackageManager(
      controlFiles.profileDir,
      manifest.distribution,
    );
    try {
      const invocation = resolvePackageManagerInvocation(pmKind, {
        nodeExecPath: options.nodeExecPath,
        platform: options.platform,
      });
      const installArgs =
        pmKind === 'pnpm'
          ? [...invocation.prefixArgs, 'install', '--offline', '--frozen-lockfile']
          : [...invocation.prefixArgs, 'ci', '--offline'];
      const installResult = await commandRunner(invocation.bin, installArgs, {
        cwd: controlFiles.profileDir,
        timeoutMs: 120_000,
      });
      if (installResult.exitCode !== 0) {
        warnings.push(
          `Offline dependency sync (${pmKind}) exited with code ${installResult.exitCode}; control-plane manifests were restored. Run "${pmKind} install" if plugin node_modules need re-linking.`,
        );
      }
    } catch (depError) {
      warnings.push(
        `Skipped automatic dependency sync (${depError instanceof Error ? depError.message : String(depError)}); control-plane manifests were restored.`,
      );
    }
  }

  // 6. Optional host binary downgrade (STRICTLY npm-global / pnpm-global ONLY — NEVER Desktop).
  let hostDowngraded = false;
  if (options.restoreHostBinary) {
    if (manifest.distribution === 'electron-desktop') {
      warnings.push(
        `Electron Desktop binaries are code-signed and cannot be downgraded automatically. Reinstall DeepSeek Harness Desktop v${manifest.dshVersion} using the official installer.`,
      );
    } else if (manifest.distribution === 'npm-global' || manifest.distribution === 'pnpm-global') {
      if (!semver.valid(manifest.dshVersion)) {
        warnings.push(
          `Snapshot dshVersion "${manifest.dshVersion}" is not a valid SemVer version; skipped host binary downgrade.`,
        );
      } else {
        const safeVersion = validateSemverVersion(manifest.dshVersion);
        const pmKind: PackageManagerKind = manifest.distribution === 'pnpm-global' ? 'pnpm' : 'npm';
        try {
          const invocation = resolvePackageManagerInvocation(pmKind, {
            nodeExecPath: options.nodeExecPath,
            platform: options.platform,
          });
          const hostArgs =
            pmKind === 'pnpm'
              ? [...invocation.prefixArgs, 'add', '-g', `@deepseek-ai/dsh@${safeVersion}`]
              : [...invocation.prefixArgs, 'install', '-g', `@deepseek-ai/dsh@${safeVersion}`];
          const hostResult = await commandRunner(invocation.bin, hostArgs, {
            timeoutMs: 180_000,
          });
          if (hostResult.exitCode === 0) {
            hostDowngraded = true;
          } else {
            warnings.push(
              `Host downgrade to @deepseek-ai/dsh@${safeVersion} failed with exit code ${hostResult.exitCode}: ${hostResult.stderr.trim() || hostResult.stdout.trim()}`,
            );
          }
        } catch (hostError) {
          warnings.push(
            `Host downgrade to @deepseek-ai/dsh@${safeVersion} failed: ${hostError instanceof Error ? hostError.message : String(hostError)}`,
          );
        }
      }
    } else {
      warnings.push(
        `Distribution "${manifest.distribution}" does not support automatic host binary downgrade.`,
      );
    }
  }

  return {
    success: true,
    snapshotId: targetSnapshotId,
    profile: targetProfile,
    restoredDshVersion: manifest.dshVersion,
    restoredFiles,
    restoredPlugins,
    hostDowngraded,
    warnings,
  };
}

/**
 * Verifies snapshot integrity (SHA-256) and atomically rolls back control-plane files,
 * quarantine state, and optional dependencies / global CLI host binary.
 */
export async function executeRollback(options: ExecuteRollbackOptions): Promise<RollbackResult> {
  if (options.lockHeld) {
    return performRollbackUnlocked(options);
  }
  return withLock(
    {
      dshHomeDir: options.dshHomeDir,
      operation: 'rollback',
      profile: options.profile,
      isPidAlive: options.isPidAlive,
      now: options.now,
      sleep: options.sleep,
      currentPid: options.currentPid,
      hostname: options.hostname,
    },
    () => performRollbackUnlocked(options),
  );
}

/**
 * Enters Safe Mode: first creates a `safe-mode` snapshot, then disables all non-core extensions
 * (keeping core `@deepseek-ai/dsh*`, `@deepseek-ai/cordis*`, and `dsh-update-helper` enabled).
 */
export async function enterSafeMode(
  options: EnterSafeModeOptions,
): Promise<{ readonly snapshot: SnapshotManifest; readonly disabledPlugins: readonly string[] }> {
  const safeProfile = validateSafeIdentifier(options.profile, 'profile');
  const run = async () => {
    // Step 1: Always take an atomic snapshot before disabling extensions.
    const snapshot = await createSnapshot({
      dshHomeDir: options.dshHomeDir,
      profile: safeProfile,
      trigger: 'safe-mode',
      dshVersion: options.dshVersion,
      distribution: options.distribution,
      nodeVersion: options.nodeVersion,
      note: 'Automatic snapshot taken before entering Safe Mode.',
      now: options.now,
    });

    const controlFiles = resolveProfileControlFiles(options.dshHomeDir, safeProfile);
    const candidates = new Set<string>();

    // Collect plugins from profile package.json.
    try {
      const pkgRaw = await fs.promises.readFile(controlFiles.packageJson, 'utf8');
      const pkg = JSON.parse(pkgRaw) as {
        dependencies?: Record<string, unknown>;
        optionalDependencies?: Record<string, unknown>;
      };
      for (const section of [pkg.dependencies, pkg.optionalDependencies]) {
        if (section && typeof section === 'object') {
          for (const pkgName of Object.keys(section)) {
            candidates.add(pkgName);
          }
        }
      }
    } catch {
      // Missing or unreadable package.json is tolerated.
    }

    // Collect plugins from profile cordis.patch.yml.
    try {
      const yamlRaw = await fs.promises.readFile(controlFiles.cordisPatch, 'utf8');
      for (const entry of listCordisPatchEntries(yamlRaw)) {
        const name = entry.name ?? entry.id;
        if (name) {
          candidates.add(name);
        }
      }
    } catch {
      // Missing cordis.patch.yml is tolerated.
    }

    // Collect plugins from runtime pluginInventory if provided.
    if (options.pluginInventory) {
      try {
        const entries =
          typeof options.pluginInventory.listPlugins === 'function'
            ? await options.pluginInventory.listPlugins()
            : typeof options.pluginInventory.entries === 'function'
              ? [...options.pluginInventory.entries()]
              : [];
        for (const entry of entries) {
          const name = entry.packageName ?? entry.name ?? entry.id;
          if (name) {
            candidates.add(name);
          }
        }
      } catch {
        // Ignore live inventory errors during emergency rescue.
      }
    }

    const toDisable: string[] = [];
    for (const candidate of candidates) {
      if (isProtectedCorePlugin(candidate)) {
        continue;
      }
      try {
        toDisable.push(validateNpmPackageName(candidate));
      } catch {
        // Ignore non-npm identifiers.
      }
    }
    toDisable.sort();

    if (toDisable.length > 0) {
      await patchCordisPatchFile(
        options.dshHomeDir,
        controlFiles.cordisPatch,
        toDisable.map((packageName) => ({ packageName, enabled: false })),
      );
    }

    return {
      snapshot,
      disabledPlugins: toDisable,
    };
  };

  if (options.lockHeld) {
    return run();
  }
  return withLock(
    {
      dshHomeDir: options.dshHomeDir,
      operation: 'safe-mode',
      profile: safeProfile,
      isPidAlive: options.isPidAlive,
      now: options.now,
      sleep: options.sleep,
      currentPid: options.currentPid,
      hostname: options.hostname,
    },
    run,
  );
}

/**
 * Inspects transaction control-plane health (stale locks, official `cordis.patch.yml.bak-*`
 * recovery files, pending desktop plans, YAML validity, and latest snapshot integrity),
 * optionally applying safe automatic repairs when `fix: true`.
 */
export async function runDoctor(options: RunDoctorOptions): Promise<DoctorReport> {
  const safeProfile = validateSafeIdentifier(options.profile, 'profile');
  const now = options.now ?? (() => new Date());
  const fix = options.fix === true;
  const helperPaths = resolveUpdateHelperPaths(options.dshHomeDir);
  const controlFiles = resolveProfileControlFiles(options.dshHomeDir, safeProfile);
  const issues: DoctorIssue[] = [];

  // 1. Check stale lockfile.
  const lockInspection = await inspectLockfile(options.dshHomeDir, options);
  const staleLockDetected = lockInspection.exists && lockInspection.isStale;
  if (staleLockDetected) {
    let fixed = false;
    if (fix) {
      fixed = await cleanStaleLockfile(options.dshHomeDir, options);
    }
    issues.push({
      code: 'STALE_LOCKFILE',
      severity: 'warning',
      message: lockInspection.reason ?? 'Detected stale transaction lockfile.',
      path: lockInspection.lockPath,
      fixable: true,
      ...(fix ? { fixed } : {}),
      remediation: 'Run `dsh-update-helper doctor --fix` to safely clear the zombie lockfile.',
    });
  }

  // 2. Check official fatal-recovery.ts `cordis.patch.yml.bak-*` files.
  const bakFiles = await findFatalRecoveryBakFiles(options.dshHomeDir, safeProfile);
  const detectedBakFiles = bakFiles.map((b) => b.path);
  if (bakFiles.length > 0) {
    let fixed = false;
    const latestProfileBak = bakFiles.find((b) => b.scope === 'profile');
    if (fix && latestProfileBak) {
      try {
        const bakRaw = await fs.promises.readFile(latestProfileBak.path, 'utf8');
        let curRaw = '';
        try {
          curRaw = await fs.promises.readFile(controlFiles.cordisPatch, 'utf8');
        } catch {
          // Current file may be absent.
        }
        const merged = mergeFatalRecoveryBackupYaml(curRaw, bakRaw);
        await atomicWriteFile(controlFiles.cordisPatch, merged.yaml, {
          dirMode: 0o700,
          fileMode: 0o600,
        });
        fixed = true;
      } catch {
        fixed = false;
      }
    }
    issues.push({
      code: 'FATAL_RECOVERY_BAK_DETECTED',
      severity: 'warning',
      message: `Detected ${bakFiles.length} official fatal-recovery backup file(s) (${bakFiles.map((b) => b.fileName).join(', ')}).`,
      path: bakFiles[0]?.path,
      fixable: Boolean(latestProfileBak),
      ...(fix ? { fixed } : {}),
      remediation:
        'Run `dsh-update-helper rollback` or `dsh-update-helper doctor --fix` to merge recovered plugin entries.',
    });
  }

  // 3. Check `pending-plan.json`.
  let pendingPlanPresent = false;
  try {
    const pendingRaw = await fs.promises.readFile(helperPaths.pendingPlanFile, 'utf8');
    pendingPlanPresent = true;
    try {
      const parsed = JSON.parse(pendingRaw) as { status?: string; targetDshVersion?: string };
      if (parsed.status === 'failed') {
        let fixed = false;
        if (fix) {
          await fs.promises.unlink(helperPaths.pendingPlanFile).catch(() => undefined);
          fixed = true;
          pendingPlanPresent = false;
        }
        issues.push({
          code: 'PENDING_DESKTOP_PLAN_FAILED',
          severity: 'warning',
          message: 'Found a failed Desktop pending-plan.json from a previous upgrade attempt.',
          path: helperPaths.pendingPlanFile,
          fixable: true,
          ...(fix ? { fixed } : {}),
          remediation: 'Run `dsh-update-helper doctor --fix` to clear the failed pending plan.',
        });
      } else {
        issues.push({
          code: 'PENDING_DESKTOP_PLAN_PRESENT',
          severity: 'info',
          message: `Desktop upgrade handoff pending for target v${parsed.targetDshVersion ?? 'unknown'} (status=${parsed.status ?? 'unknown'}).`,
          path: helperPaths.pendingPlanFile,
          fixable: false,
          remediation:
            'Complete the official DeepSeek Harness Desktop update and restart to resume co-upgrades.',
        });
      }
    } catch {
      let fixed = false;
      if (fix) {
        await fs.promises.unlink(helperPaths.pendingPlanFile).catch(() => undefined);
        fixed = true;
        pendingPlanPresent = false;
      }
      issues.push({
        code: 'PENDING_DESKTOP_PLAN_CORRUPT',
        severity: 'error',
        message: 'pending-plan.json contains invalid JSON.',
        path: helperPaths.pendingPlanFile,
        fixable: true,
        ...(fix ? { fixed } : {}),
        remediation: 'Run `dsh-update-helper doctor --fix` to remove the corrupted file.',
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw error;
    }
  }

  // 4. Validate profile `cordis.patch.yml` syntax (with `!!js` tag support).
  try {
    const yamlRaw = await fs.promises.readFile(controlFiles.cordisPatch, 'utf8');
    const parsed = parseCordisDocument(yamlRaw);
    if (parsed.errors.length > 0) {
      issues.push({
        code: 'CORDIS_PATCH_SYNTAX_ERROR',
        severity: 'error',
        message: `Profile cordis.patch.yml has YAML syntax error(s): ${parsed.errors.join('; ')}`,
        path: controlFiles.cordisPatch,
        fixable: false,
        remediation: 'Run `dsh-update-helper rollback` to restore a verified snapshot.',
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw error;
    }
  }

  // 5. Verify integrity of latest snapshot for this profile (if any exists).
  const snapshots = await listSnapshots(options.dshHomeDir, { profile: safeProfile });
  const latestSnap = snapshots[0];
  if (latestSnap) {
    const check = await verifySnapshotIntegrity(options.dshHomeDir, latestSnap.snapshotId);
    if (!check.valid) {
      issues.push({
        code: 'LATEST_SNAPSHOT_CORRUPT',
        severity: 'error',
        message: `Latest snapshot "${latestSnap.snapshotId}" failed SHA-256 verification: ${check.errors.join(' | ')}`,
        fixable: false,
        remediation:
          'Create a fresh manual snapshot and avoid rolling back to the corrupted snapshot.',
      });
    }
  }

  const hasUnresolvedProblems = issues.some(
    (issue) => (issue.severity === 'error' || issue.severity === 'warning') && !issue.fixed,
  );

  return {
    checkedAt: now().toISOString(),
    profile: safeProfile,
    healthy: !hasUnresolvedProblems,
    issues,
    detectedBakFiles,
    pendingPlanPresent,
    staleLockDetected,
  };
}

export type { RollbackInput };
