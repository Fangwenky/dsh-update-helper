import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import {
  type DoctorIssue,
  type DoctorReport,
  type DshDistributionKind,
  type DshPluginInventoryLike,
  type QuarantineRecord,
  type RollbackInput,
  type RollbackResult,
  type SafeExecFileOptions,
  type SafeExecFileResult,
  type SnapshotManifest,
  type UpgradeExecutionPhase,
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
import {
  type LockfileDeps,
  cleanStaleLockfile,
  inspectLockfile,
  safeReadRegularFileUtf8,
  withLock,
} from './lockfile.js';
import { MAX_QUARANTINE_FILE_BYTES, listQuarantined } from './quarantineStore.js';
import {
  MAX_SNAPSHOT_FILE_BYTES,
  type SnapshotAllowlistRelativePath,
  createSnapshot,
  listSnapshots,
  resolveSnapshotSourceMap,
  verifySnapshotIntegrity,
} from './snapshotStore.js';
import {
  MAX_CORDIS_YAML_BYTES,
  applyQuarantineOverridesFile,
  findFatalRecoveryBakFiles,
  listCordisPatchEntries,
  mergeFatalRecoveryBackupYaml,
  parseCordisDocument,
  patchCordisPatchFile,
} from './yamlPatcher.js';

export type TransactionServiceErrorCode =
  | 'PLAN_NOT_FOUND'
  | 'PENDING_PLAN_NOT_FOUND'
  | 'PENDING_PLAN_NOT_CANCELLABLE'
  | 'INVALID_PLAN_ACTION'
  | 'PLUGIN_QUARANTINED'
  | 'USER_APPROVAL_REQUIRED'
  | 'HOST_BLOCKERS_NOT_ACKNOWLEDGED'
  | 'DESKTOP_HOST_BINARY_FORBIDDEN'
  | 'NON_SELF_UPGRADABLE_HOST'
  | 'PREFERENCES_CORRUPT'
  | 'INVALID_PLUGIN_UPDATE_REQUEST'
  | 'INCOMPATIBLE_PLUGIN_UPDATE'
  | 'PNPM_MINIMUM_RELEASE_AGE_VIOLATION';

export class TransactionServiceError extends Error {
  readonly code: TransactionServiceErrorCode;

  constructor(code: TransactionServiceErrorCode, message: string) {
    super(message);
    this.name = 'TransactionServiceError';
    this.code = code;
  }
}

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
  /** Extra environment variables required when invoking via Electron (`ELECTRON_RUN_AS_NODE=1`). */
  readonly envOverrides?: Readonly<Record<string, string>>;
}

export interface ResolvePackageManagerOptions {
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly jsEntrypointOverride?: string;
  /** Override Electron runtime detection (defaults to `Boolean(process.versions.electron)`). */
  readonly isElectronRuntime?: boolean;
}

const WINDOWS_BATCH_RE = /\.(?:cmd|bat)$/i;

function isJsEntrypoint(candidate: string): boolean {
  return /\.(?:c|m)?js$/i.test(candidate);
}

/**
 * Merges optional `envOverrides` (e.g. `ELECTRON_RUN_AS_NODE=1`) with base `process.env`.
 */
export function buildCommandEnv(
  envOverrides?: Readonly<Record<string, string>>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv | undefined {
  if (!envOverrides || Object.keys(envOverrides).length === 0) {
    return undefined;
  }
  return { ...baseEnv, ...envOverrides };
}

/**
 * Resolves a shell-free, batch-free (`no .cmd/.bat`) executable + prefix args for `pnpm` or `npm`.
 * - [P0-6]: Strictly avoids matching `pnpm.cjs` as `npm`.
 * - [P0-10]: Injects `ELECTRON_RUN_AS_NODE=1` when running JS entrypoints via Electron's `process.execPath`,
 *   and recognizes native Windows `pnpm.exe` + pnpm v9+ `global/5/node_modules/pnpm/bin/pnpm.cjs`.
 */
export function resolvePackageManagerInvocation(
  kind: PackageManagerKind,
  options: ResolvePackageManagerOptions = {},
): PackageManagerInvocation {
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const isElectron =
    options.isElectronRuntime ??
    Boolean((process.versions as Record<string, string | undefined>).electron);
  const electronEnvOverrides: Readonly<Record<string, string>> | undefined =
    isElectron && nodeExec === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : undefined;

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
      ...(electronEnvOverrides ? { envOverrides: electronEnvOverrides } : {}),
    };
  }

  // [P0-6]: Honor `npm_execpath` ONLY when its basename accurately matches the requested PM!
  const npmExecPath = env.npm_execpath;
  if (npmExecPath && isJsEntrypoint(npmExecPath) && !WINDOWS_BATCH_RE.test(npmExecPath)) {
    const base = path.basename(npmExecPath).toLowerCase();
    const matchesPnpm = kind === 'pnpm' && base.includes('pnpm');
    const matchesNpm = kind === 'npm' && !base.includes('pnpm') && /^npm(?:[-.]|$)/i.test(base);
    if ((matchesPnpm || matchesNpm) && fs.existsSync(npmExecPath)) {
      return {
        bin: nodeExec,
        prefixArgs: [npmExecPath],
        kind,
        ...(electronEnvOverrides ? { envOverrides: electronEnvOverrides } : {}),
      };
    }
  }

  if (platform === 'win32') {
    const nodeDir = path.dirname(nodeExec);

    if (kind === 'pnpm') {
      // [P0-10][P2-1]: Prefer official standalone native Windows PE `pnpm.exe` (works with shell: false!),
      // including Winget/Scoop/Chocolatey directories in PATH/Path.
      const pathEntries = (env.PATH ?? env.Path ?? '')
        .split(';')
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);
      const exeCandidates: string[] = [
        ...(env.PNPM_HOME ? [path.join(env.PNPM_HOME, 'pnpm.exe')] : []),
        ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'pnpm', 'pnpm.exe')] : []),
        ...(env.USERPROFILE
          ? [path.join(env.USERPROFILE, 'AppData', 'Local', 'pnpm', 'pnpm.exe')]
          : []),
        ...pathEntries.map((dir) => path.join(dir, 'pnpm.exe')),
      ];
      for (const exe of exeCandidates) {
        if (fs.existsSync(exe)) {
          return { bin: exe, prefixArgs: [], kind };
        }
      }
    }

    const jsCandidates: string[] = [];
    if (kind === 'npm') {
      jsCandidates.push(
        path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ...(env.APPDATA
          ? [path.join(env.APPDATA, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js')]
          : []),
      );
    } else {
      jsCandidates.push(
        ...(env.PNPM_HOME
          ? [
              path.join(env.PNPM_HOME, 'pnpm.cjs'),
              path.join(env.PNPM_HOME, 'global', '5', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
              path.join(env.PNPM_HOME, 'global', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
            ]
          : []),
        ...(env.LOCALAPPDATA
          ? [
              path.join(
                env.LOCALAPPDATA,
                'pnpm',
                'global',
                '5',
                'node_modules',
                'pnpm',
                'bin',
                'pnpm.cjs',
              ),
              path.join(env.LOCALAPPDATA, 'pnpm', 'pnpm.cjs'),
            ]
          : []),
        ...(env.APPDATA
          ? [path.join(env.APPDATA, 'npm', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')]
          : []),
        path.join(nodeDir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
        path.join(nodeDir, 'node_modules', 'corepack', 'dist', 'pnpm.js'),
      );
    }

    for (const candidate of jsCandidates) {
      if (fs.existsSync(candidate)) {
        return {
          bin: nodeExec,
          prefixArgs: [candidate],
          kind,
          ...(electronEnvOverrides ? { envOverrides: electronEnvOverrides } : {}),
        };
      }
    }

    const corepackJs = path.join(nodeDir, 'node_modules', 'corepack', 'dist', 'corepack.js');
    if (kind === 'pnpm' && fs.existsSync(corepackJs)) {
      return {
        bin: nodeExec,
        prefixArgs: [corepackJs, 'pnpm'],
        kind,
        ...(electronEnvOverrides ? { envOverrides: electronEnvOverrides } : {}),
      };
    }

    throw new Error(
      `Unable to locate a non-batch executable or JavaScript entrypoint for "${kind}" on Windows (refusing ${kind}.cmd).`,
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
  /** [P0-5]: Live host distribution for enforcing Desktop binary immutability. */
  readonly currentDistribution?: DshDistributionKind;
  /** [P0-5]: Live host capability flag for enforcing binary immutability. */
  readonly canSelfUpgradeHostBinary?: boolean;
  /** Skip creating the automatic `pre-rollback` safety snapshot (default false). */
  readonly skipPreRollbackSnapshot?: boolean;
  /**
   * When true, keep existing `quarantine/<profile>.json` records and re-apply their
   * `cordis.patch.yml` quarantine overrides after rolling back snapshot files.
   * Used by Electron Desktop first-boot resume failure rollback so incompatible plugins
   * stay safely isolated on the already-upgraded Desktop host.
   */
  readonly preserveQuarantine?: boolean;
  /**
   * Optional fallback list of quarantined package names (e.g., `pending.quarantinedPlugins`)
   * used alongside `preserveQuarantine: true` if `quarantine/<profile>.json` is missing or unreadable.
   */
  readonly preservedQuarantinePackageNames?: readonly string[];
  readonly commandRunner?: CommandRunner;
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly isElectronRuntime?: boolean;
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

function detectProfilePackageManager(
  profileDir: string,
  distribution: DshDistributionKind,
): PackageManagerKind {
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

  // [P0-5]: Pre-check live host Desktop / non-self-upgradable restriction before any disk reads/writes.
  if (
    options.restoreHostBinary === true &&
    (options.currentDistribution === 'electron-desktop' ||
      options.canSelfUpgradeHostBinary === false)
  ) {
    throw new TransactionServiceError(
      'DESKTOP_HOST_BINARY_FORBIDDEN',
      `Refusing to modify signed/non-self-upgradable host binary (distribution="${options.currentDistribution ?? 'unknown'}"). Use the official installer to change versions.`,
    );
  }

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

  // 2. [P1-3]: Mandatory SHA-256 verification buffering ALL verified bytes into memory (zero TOCTOU).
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

  // [P1-14]: Prevent cross-profile rollback overwrite!
  if (manifest.profile !== safeProfile) {
    return {
      success: false,
      snapshotId: targetSnapshotId,
      profile: safeProfile,
      restoredDshVersion: manifest.dshVersion,
      restoredFiles: [],
      restoredPlugins: [],
      hostDowngraded: false,
      warnings: [],
      error: `Cross-profile rollback denied: snapshot "${targetSnapshotId}" belongs to profile "${manifest.profile}", not "${safeProfile}".`,
    };
  }

  // [P0-5]: Also hard-forbid when target snapshot itself belongs to Electron Desktop!
  if (options.restoreHostBinary === true && manifest.distribution === 'electron-desktop') {
    throw new TransactionServiceError(
      'DESKTOP_HOST_BINARY_FORBIDDEN',
      `Electron Desktop binaries are code-signed and cannot be downgraded automatically. Reinstall DeepSeek Harness Desktop v${manifest.dshVersion} using the official installer.`,
    );
  }

  // 3. [P0-4]: Create automatic `pre-rollback` safety snapshot BEFORE overwriting live files,
  // protecting `targetSnapshotId` from rotation pruning!
  if (!options.skipPreRollbackSnapshot) {
    try {
      await createSnapshot({
        dshHomeDir: options.dshHomeDir,
        profile: safeProfile,
        trigger: 'pre-rollback',
        dshVersion: manifest.dshVersion,
        distribution: options.currentDistribution ?? manifest.distribution,
        note: `Automatic pre-rollback backup before restoring snapshot ${targetSnapshotId}`,
        now: options.now,
        protectedSnapshotIds: [targetSnapshotId],
      });
    } catch (preSnapError) {
      warnings.push(
        `Unable to create pre-rollback backup snapshot (${preSnapError instanceof Error ? preSnapError.message : String(preSnapError)}); proceeding with verified rollback.`,
      );
    }
  }

  const sourceMap = resolveSnapshotSourceMap(options.dshHomeDir, safeProfile);
  const helperPaths = resolveUpdateHelperPaths(options.dshHomeDir);
  const controlFiles = resolveProfileControlFiles(options.dshHomeDir, safeProfile);
  const restoredRelativeSet = new Set<string>();
  const preserveQuarantine = options.preserveQuarantine === true;
  let preservedQuarantineRecords: readonly QuarantineRecord[] = [];
  if (preserveQuarantine) {
    try {
      preservedQuarantineRecords = await listQuarantined(options.dshHomeDir, safeProfile);
    } catch {
      preservedQuarantineRecords = [];
    }
  }

  // 4. Atomically restore allowlisted control-plane files straight from memory-verified buffers.
  for (const entry of manifest.files) {
    const rel = entry.relativePath as SnapshotAllowlistRelativePath;
    if (preserveQuarantine && rel === 'profile-quarantine.json') {
      continue;
    }
    const verifiedBuf = integrity.verifiedContents.get(rel);
    if (!verifiedBuf) {
      return {
        success: false,
        snapshotId: targetSnapshotId,
        profile: safeProfile,
        restoredDshVersion: manifest.dshVersion,
        restoredFiles,
        restoredPlugins,
        hostDowngraded: false,
        warnings,
        error: `Verified content buffer missing for "${rel}".`,
      };
    }
    const canonicalDest = assertPathWithinRoot(helperPaths.dshHomeDir, sourceMap[rel]);
    await atomicWriteFile(canonicalDest, verifiedBuf, { dirMode: 0o700, fileMode: 0o600 });
    restoredFiles.push(canonicalDest);
    restoredRelativeSet.add(rel);
  }

  // If quarantine file did NOT exist at snapshot time, clear any quarantine records added afterward
  // unless `preserveQuarantine` was explicitly requested (e.g., Desktop resume failure rollback).
  if (!preserveQuarantine && !restoredRelativeSet.has('profile-quarantine.json')) {
    const quarantinePath = resolveQuarantineFile(options.dshHomeDir, safeProfile);
    if (fs.existsSync(quarantinePath)) {
      const emptyDoc = {
        schemaVersion: 1,
        profile: safeProfile,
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

  // 5. Detect official fatal-recovery.ts `cordis.patch.yml.bak-*` files and assist recovery.
  const bakFiles = await findFatalRecoveryBakFiles(options.dshHomeDir, safeProfile);
  let mergedProfileBak = false;
  if (bakFiles.length > 0) {
    warnings.push(
      `Detected ${bakFiles.length} official fatal-recovery backup file(s): ${bakFiles.map((b) => b.fileName).join(', ')}.`,
    );

    if (!restoredRelativeSet.has('profile-cordis.patch.yml')) {
      const latestProfileBak = bakFiles.find((b) => b.scope === 'profile');
      if (latestProfileBak) {
        try {
          const bakRaw = await safeReadRegularFileUtf8(latestProfileBak.path, {
            maxBytes: MAX_CORDIS_YAML_BYTES,
            allowMissing: false,
          });
          const currentRaw =
            (await safeReadRegularFileUtf8(controlFiles.cordisPatch, {
              maxBytes: MAX_CORDIS_YAML_BYTES,
              allowMissing: true,
            })) ?? '';
          const merged = mergeFatalRecoveryBackupYaml(currentRaw, bakRaw as string);
          await atomicWriteFile(controlFiles.cordisPatch, merged.yaml, {
            dirMode: 0o700,
            fileMode: 0o600,
          });
          restoredFiles.push(controlFiles.cordisPatch);
          mergedProfileBak = true;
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

  // [P1-14]: If `profile-cordis.patch.yml` did not exist at snapshot time (and no .bak-* was merged),
  // remove any newly created `cordis.patch.yml` (e.g., quarantine overrides created during failed upgrade).
  if (!restoredRelativeSet.has('profile-cordis.patch.yml') && !mergedProfileBak) {
    try {
      const st = await fs.promises.lstat(controlFiles.cordisPatch);
      if (st.isFile() && !st.isSymbolicLink()) {
        await fs.promises.unlink(controlFiles.cordisPatch);
        restoredFiles.push(controlFiles.cordisPatch);
      }
    } catch (unlinkErr) {
      if ((unlinkErr as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        warnings.push(
          `Unable to remove post-snapshot cordis.patch.yml: ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`,
        );
      }
    }
  }

  // [P0-3, P2-1]: Re-apply preserved quarantine overrides after cordis.patch.yml rollback so
  // incompatible plugins remain isolated on an already-upgraded Desktop host even if
  // `quarantine/<profile>.json` could not be read.
  const preservedQuarantineSet = new Set<string>();
  if (preserveQuarantine) {
    const overridesByPackage = new Map<
      string,
      { readonly packageName: string; readonly id: string }
    >();
    for (const record of preservedQuarantineRecords) {
      overridesByPackage.set(record.packageName, {
        packageName: record.packageName,
        id: record.id,
      });
    }
    const fallbackApplied: string[] = [];
    for (const rawName of options.preservedQuarantinePackageNames ?? []) {
      try {
        const safePkg = validateNpmPackageName(rawName);
        if (!overridesByPackage.has(safePkg)) {
          overridesByPackage.set(safePkg, { packageName: safePkg, id: safePkg });
          fallbackApplied.push(safePkg);
        }
      } catch {
        // Ignore invalid fallback package names defensively.
      }
    }
    const overridesToApply = [...overridesByPackage.values()];
    if (overridesToApply.length > 0) {
      await applyQuarantineOverridesFile(
        options.dshHomeDir,
        controlFiles.cordisPatch,
        overridesToApply,
      );
      for (const entry of overridesToApply) {
        preservedQuarantineSet.add(entry.packageName);
      }
      const fallbackSuffix =
        fallbackApplied.length > 0
          ? ` (including ${fallbackApplied.length} fallback package(s) from pending plan: ${fallbackApplied.join(', ')})`
          : '';
      warnings.push(
        `Preserved quarantine for ${overridesToApply.length} incompatible plugin(s): ${overridesToApply.map((r) => r.packageName).join(', ')}${fallbackSuffix}.`,
      );
    }
  }

  for (const pluginName of manifest.enabledPlugins) {
    if (!preservedQuarantineSet.has(pluginName) && !restoredPlugins.includes(pluginName)) {
      restoredPlugins.push(pluginName);
    }
  }

  // 6. Restore plugin dependencies offline when package.json / pnpm-lock.yaml were restored.
  const shouldRestoreDeps =
    options.restoreDependencies !== false &&
    (restoredRelativeSet.has('profile-package.json') ||
      restoredRelativeSet.has('profile-pnpm-lock.yaml'));

  if (shouldRestoreDeps) {
    const pmKind = detectProfilePackageManager(controlFiles.profileDir, manifest.distribution);
    try {
      const invocation = resolvePackageManagerInvocation(pmKind, {
        nodeExecPath: options.nodeExecPath,
        platform: options.platform,
        isElectronRuntime: options.isElectronRuntime,
      });
      const hasPnpmLock = fs.existsSync(controlFiles.pnpmLock);
      const hasNpmLock = fs.existsSync(path.join(controlFiles.profileDir, 'package-lock.json'));
      const installArgs =
        pmKind === 'pnpm'
          ? [
              ...invocation.prefixArgs,
              'install',
              '--offline',
              ...(hasPnpmLock ? ['--frozen-lockfile'] : []),
            ]
          : hasNpmLock
            ? [...invocation.prefixArgs, 'ci', '--offline']
            : [...invocation.prefixArgs, 'install', '--offline'];
      const installResult = await commandRunner(invocation.bin, installArgs, {
        cwd: controlFiles.profileDir,
        env: buildCommandEnv(invocation.envOverrides),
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

  // 7. [P1-12]: Optional host binary downgrade (STRICTLY npm-global / pnpm-global ONLY).
  // If `restoreHostBinary: true` was requested and fails, return `success: false` to prevent split-brain!
  let hostDowngraded = false;
  let hostDowngradeError: string | undefined;
  if (options.restoreHostBinary) {
    const effectiveDist =
      options.currentDistribution && options.currentDistribution !== 'unknown'
        ? options.currentDistribution
        : manifest.distribution;

    if (effectiveDist !== 'npm-global' && effectiveDist !== 'pnpm-global') {
      hostDowngradeError = `Distribution "${effectiveDist}" does not support automatic host binary downgrade.`;
    } else {
      let safeVersion: string | null = null;
      try {
        if (semver.valid(manifest.dshVersion)) {
          safeVersion = validateSemverVersion(manifest.dshVersion);
        }
      } catch {
        safeVersion = null;
      }

      if (!safeVersion) {
        hostDowngradeError = `Snapshot dshVersion "${manifest.dshVersion}" is not a valid strict SemVer version; cannot downgrade host binary.`;
      } else {
        const pmKind: PackageManagerKind = effectiveDist === 'pnpm-global' ? 'pnpm' : 'npm';
        try {
          const invocation = resolvePackageManagerInvocation(pmKind, {
            nodeExecPath: options.nodeExecPath,
            platform: options.platform,
            isElectronRuntime: options.isElectronRuntime,
          });
          const hostArgs =
            pmKind === 'pnpm'
              ? [...invocation.prefixArgs, 'add', '-g', `@deepseek-ai/dsh@${safeVersion}`]
              : [...invocation.prefixArgs, 'install', '-g', `@deepseek-ai/dsh@${safeVersion}`];
          const hostResult = await commandRunner(invocation.bin, hostArgs, {
            env: buildCommandEnv(invocation.envOverrides),
            timeoutMs: 180_000,
          });
          if (hostResult.exitCode === 0) {
            hostDowngraded = true;
          } else {
            hostDowngradeError = `Host downgrade to @deepseek-ai/dsh@${safeVersion} failed with exit code ${hostResult.exitCode}: ${hostResult.stderr.trim() || hostResult.stdout.trim()}`;
          }
        } catch (hostError) {
          hostDowngradeError = `Host downgrade to @deepseek-ai/dsh@${safeVersion} failed: ${hostError instanceof Error ? hostError.message : String(hostError)}`;
        }
      }
    }
  }

  if (hostDowngradeError) {
    warnings.push(hostDowngradeError);
    return {
      success: false,
      snapshotId: targetSnapshotId,
      profile: safeProfile,
      restoredDshVersion: manifest.dshVersion,
      restoredFiles,
      restoredPlugins,
      hostDowngraded: false,
      warnings,
      error: hostDowngradeError,
    };
  }

  // 8. [P0-6]: Clean up stale same-profile Desktop handoff pending plan and converge active
  // execution-state.json on standalone rollbacks so Dashboard banners and future startups stay clean.
  const nowIso = (options.now ?? (() => new Date()))().toISOString();
  try {
    const pendingPlanPath = assertPathWithinRoot(helperPaths.rootDir, helperPaths.pendingPlanFile);
    const pendingRaw = await safeReadRegularFileUtf8(pendingPlanPath, {
      maxBytes: 256 * 1024,
      allowMissing: true,
    });
    if (pendingRaw !== null) {
      const parsedPending = JSON.parse(pendingRaw) as { readonly profile?: unknown } | null;
      if (
        parsedPending &&
        typeof parsedPending === 'object' &&
        parsedPending.profile === safeProfile
      ) {
        await fs.promises.unlink(pendingPlanPath).catch(() => undefined);
      }
    }
  } catch {
    // Ignore malformed or missing pending-plan.json during rollback cleanup.
  }

  if (!options.lockHeld) {
    const activePhases = new Set<UpgradeExecutionPhase>([
      'awaiting-desktop-restart',
      'prepared',
      'running',
    ]);
    try {
      const execStatePath = assertPathWithinRoot(
        helperPaths.rootDir,
        helperPaths.executionStateFile,
      );
      const execRaw = await safeReadRegularFileUtf8(execStatePath, {
        maxBytes: 256 * 1024,
        allowMissing: true,
      });
      if (execRaw !== null) {
        const parsedExec = JSON.parse(execRaw) as Record<string, unknown> | null;
        if (
          parsedExec &&
          typeof parsedExec === 'object' &&
          !Array.isArray(parsedExec) &&
          parsedExec.profile === safeProfile &&
          typeof parsedExec.phase === 'string' &&
          activePhases.has(parsedExec.phase as UpgradeExecutionPhase)
        ) {
          const converged = {
            ...parsedExec,
            phase: 'rolled-back',
            progressPercent: 100,
            updatedAt: nowIso,
            finishedAt: nowIso,
            currentLogLine: `Rolled back control plane to snapshot ${targetSnapshotId}; cleared active upgrade state.`,
          };
          await atomicWriteFile(execStatePath, `${JSON.stringify(converged, null, 2)}\n`, {
            dirMode: 0o700,
            fileMode: 0o600,
          });
        }
      }
    } catch {
      // Ignore malformed or missing execution-state.json during rollback cleanup.
    }
  }

  return {
    success: true,
    snapshotId: targetSnapshotId,
    profile: safeProfile,
    restoredDshVersion: manifest.dshVersion,
    restoredFiles,
    restoredPlugins,
    hostDowngraded,
    warnings,
  };
}

/**
 * Verifies snapshot integrity (SHA-256), creates a `pre-rollback` backup snapshot, and atomically
 * rolls back control-plane files, quarantine state, and optional dependencies / global CLI binary.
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
 * (both npm packages and safe non-npm Cordis plugin IDs per [P2-8]), keeping core packages and
 * `dsh-update-helper` enabled.
 */
export async function enterSafeMode(
  options: EnterSafeModeOptions,
): Promise<{ readonly snapshot: SnapshotManifest; readonly disabledPlugins: readonly string[] }> {
  const safeProfile = validateSafeIdentifier(options.profile, 'profile');
  const run = async () => {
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

    // Collect plugins from profile package.json (bounded regular-file read).
    try {
      const pkgRaw = await safeReadRegularFileUtf8(controlFiles.packageJson, {
        maxBytes: MAX_SNAPSHOT_FILE_BYTES,
        allowMissing: true,
      });
      if (pkgRaw !== null) {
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
      }
    } catch {
      // Missing or unreadable package.json is tolerated during emergency rescue.
    }

    // Collect plugins from profile cordis.patch.yml (bounded regular-file read).
    try {
      const yamlRaw = await safeReadRegularFileUtf8(controlFiles.cordisPatch, {
        maxBytes: MAX_CORDIS_YAML_BYTES,
        allowMissing: true,
      });
      if (yamlRaw !== null) {
        for (const entry of listCordisPatchEntries(yamlRaw)) {
          const name = entry.name ?? entry.id;
          if (name) {
            candidates.add(name);
          }
        }
      }
    } catch {
      // Missing or invalid cordis.patch.yml is tolerated.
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
      // [P2-8]: Accept both valid npm package names AND safe non-npm Cordis plugin IDs.
      try {
        toDisable.push(validateNpmPackageName(candidate));
      } catch {
        try {
          toDisable.push(validateSafeIdentifier(candidate, 'pluginId'));
        } catch {
          // Ignore unsafe/malformed identifiers.
        }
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

async function safeUnlinkVerified(filePath: string): Promise<boolean> {
  try {
    await fs.promises.unlink(filePath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
  }
}

async function archiveProcessedBakFile(dshHomeDir: string, bakPath: string): Promise<boolean> {
  const helperPaths = resolveUpdateHelperPaths(dshHomeDir);
  const archiveDir = assertPathWithinRoot(
    helperPaths.rootDir,
    path.join(helperPaths.rootDir, 'archived-baks'),
  );
  await fs.promises.mkdir(archiveDir, { recursive: true, mode: 0o700 });
  const baseName = path.basename(bakPath);
  const destPath = assertPathWithinRoot(archiveDir, path.join(archiveDir, baseName));
  try {
    await fs.promises.rename(bakPath, destPath);
    return true;
  } catch {
    try {
      const raw = await safeReadRegularFileUtf8(bakPath, {
        maxBytes: MAX_CORDIS_YAML_BYTES,
        allowMissing: true,
      });
      if (raw !== null) {
        await atomicWriteFile(destPath, raw, { dirMode: 0o700, fileMode: 0o600 });
      }
      return await safeUnlinkVerified(bakPath);
    } catch {
      return false;
    }
  }
}

async function runDoctorBody(
  options: RunDoctorOptions,
  preCleanedStaleLock: {
    readonly detected: boolean;
    readonly fixed: boolean;
    readonly reason?: string;
    readonly lockPath?: string;
  },
): Promise<DoctorReport> {
  const safeProfile = validateSafeIdentifier(options.profile, 'profile');
  const now = options.now ?? (() => new Date());
  const fix = options.fix === true;
  const helperPaths = resolveUpdateHelperPaths(options.dshHomeDir);
  const controlFiles = resolveProfileControlFiles(options.dshHomeDir, safeProfile);
  const issues: DoctorIssue[] = [];

  // 1. Report stale lockfile status (already inspected/cleaned before lock when fix=true).
  const staleLockDetected = preCleanedStaleLock.detected;
  if (staleLockDetected) {
    issues.push({
      code: 'STALE_LOCKFILE',
      severity: 'warning',
      message: preCleanedStaleLock.reason ?? 'Detected stale transaction lockfile.',
      ...(preCleanedStaleLock.lockPath ? { path: preCleanedStaleLock.lockPath } : {}),
      fixable: true,
      ...(fix ? { fixed: preCleanedStaleLock.fixed } : {}),
      remediation: 'Run `dsh-update-helper doctor --fix` to safely clear the zombie lockfile.',
    });
  }

  // Load quarantined packages (best-effort) so `.bak-*` recovery never re-enables quarantined plugins.
  const quarantinedPkgSet = new Set<string>();
  try {
    const qRecs = await listQuarantined(options.dshHomeDir, safeProfile);
    for (const rec of qRecs) {
      quarantinedPkgSet.add(rec.packageName);
      quarantinedPkgSet.add(rec.id);
    }
  } catch (qErr) {
    issues.push({
      code: 'QUARANTINE_STORE_CORRUPT',
      severity: 'error',
      message: qErr instanceof Error ? qErr.message : String(qErr),
      path: resolveQuarantineFile(options.dshHomeDir, safeProfile),
      fixable: false,
      remediation: 'Inspect or restore quarantine/<profile>.json from a verified snapshot.',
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
        const bakRaw = await safeReadRegularFileUtf8(latestProfileBak.path, {
          maxBytes: MAX_CORDIS_YAML_BYTES,
          allowMissing: false,
        });
        const curRaw =
          (await safeReadRegularFileUtf8(controlFiles.cordisPatch, {
            maxBytes: MAX_CORDIS_YAML_BYTES,
            allowMissing: true,
          })) ?? '';
        // [P1-14]: Exclude currently quarantined plugins when merging `.bak-*`!
        const merged = mergeFatalRecoveryBackupYaml(curRaw, bakRaw as string, {
          excludePackages: quarantinedPkgSet,
        });
        await atomicWriteFile(controlFiles.cordisPatch, merged.yaml, {
          dirMode: 0o700,
          fileMode: 0o600,
        });
        // [P1-14]: Archive processed `.bak-*` files so subsequent doctor runs report healthy!
        let allArchived = true;
        for (const bak of bakFiles.filter((b) => b.scope === 'profile')) {
          const archived = await archiveProcessedBakFile(options.dshHomeDir, bak.path);
          if (!archived) {
            allArchived = false;
          }
        }
        fixed = allArchived;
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

  // 3. Check `pending-plan.json` (bounded regular-file read + verified unlink per [P2-8]).
  let pendingPlanPresent = false;
  try {
    const pendingRaw = await safeReadRegularFileUtf8(helperPaths.pendingPlanFile, {
      maxBytes: MAX_SNAPSHOT_FILE_BYTES,
      allowMissing: true,
    });
    if (pendingRaw !== null) {
      pendingPlanPresent = true;
      try {
        const parsed = JSON.parse(pendingRaw) as { status?: string; targetDshVersion?: string };
        if (parsed.status === 'failed') {
          let fixed = false;
          if (fix) {
            fixed = await safeUnlinkVerified(helperPaths.pendingPlanFile);
            if (fixed) {
              pendingPlanPresent = false;
            }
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
          fixed = await safeUnlinkVerified(helperPaths.pendingPlanFile);
          if (fixed) {
            pendingPlanPresent = false;
          }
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
    }
  } catch (pendingReadErr) {
    issues.push({
      code: 'PENDING_DESKTOP_PLAN_UNSAFE',
      severity: 'error',
      message: `Unable to safely read pending-plan.json: ${pendingReadErr instanceof Error ? pendingReadErr.message : String(pendingReadErr)}`,
      path: helperPaths.pendingPlanFile,
      fixable: false,
      remediation: 'Inspect ~/.dsh/update-helper/pending-plan.json manually.',
    });
  }

  // 4. Validate profile `cordis.patch.yml` syntax (bounded regular-file read + `!!js` tag support).
  try {
    const yamlRaw = await safeReadRegularFileUtf8(controlFiles.cordisPatch, {
      maxBytes: MAX_CORDIS_YAML_BYTES,
      allowMissing: true,
    });
    if (yamlRaw !== null) {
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
    }
  } catch (yamlReadErr) {
    issues.push({
      code: 'CORDIS_PATCH_UNSAFE',
      severity: 'error',
      message: `Unable to safely read profile cordis.patch.yml: ${yamlReadErr instanceof Error ? yamlReadErr.message : String(yamlReadErr)}`,
      path: controlFiles.cordisPatch,
      fixable: false,
      remediation: 'Run `dsh-update-helper rollback` to restore a verified snapshot.',
    });
  }

  // 5. [P2-8]: Validate JSON syntax of remaining control-plane files (`package.json`, `compatibility.json`).
  const jsonControlChecks: readonly { filePath: string; code: string; label: string }[] = [
    {
      filePath: controlFiles.packageJson,
      code: 'PACKAGE_JSON_CORRUPT',
      label: 'profile package.json',
    },
    {
      filePath: controlFiles.compatibilityJson,
      code: 'COMPATIBILITY_JSON_CORRUPT',
      label: 'profile compatibility.json',
    },
  ];
  for (const check of jsonControlChecks) {
    try {
      const raw = await safeReadRegularFileUtf8(check.filePath, {
        maxBytes: MAX_QUARANTINE_FILE_BYTES,
        allowMissing: true,
      });
      if (raw !== null) {
        JSON.parse(raw);
      }
    } catch (jsonErr) {
      issues.push({
        code: check.code,
        severity: 'error',
        message: `Invalid or unreadable ${check.label}: ${jsonErr instanceof Error ? jsonErr.message : String(jsonErr)}`,
        path: check.filePath,
        fixable: false,
        remediation: 'Run `dsh-update-helper rollback` to restore verified control-plane files.',
      });
    }
  }

  // 6. Verify integrity of latest snapshot for this profile (if any exists).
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

/**
 * Inspects transaction control-plane health and, when `fix: true`, performs locked safe repairs
 * (cleaning stale locks, merging & archiving `.bak-*` files while respecting quarantine, and
 * clearing failed/corrupt pending plans).
 */
export async function runDoctor(options: RunDoctorOptions): Promise<DoctorReport> {
  const safeProfile = validateSafeIdentifier(options.profile, 'profile');
  const fix = options.fix === true;

  const lockInspection = await inspectLockfile(options.dshHomeDir, options);
  const staleDetected = lockInspection.exists && lockInspection.isStale;

  if (!fix) {
    return runDoctorBody(options, {
      detected: staleDetected,
      fixed: false,
      reason: lockInspection.reason,
      lockPath: lockInspection.lockPath,
    });
  }

  // Clean stale lock BEFORE acquiring doctor-fix lock so zombie locks never deadlock `doctor --fix`.
  let staleFixed = false;
  if (staleDetected) {
    staleFixed = await cleanStaleLockfile(options.dshHomeDir, options);
  }

  // [P1-14]: Acquire cross-process lock while mutating control-plane files during `doctor --fix`.
  return withLock(
    {
      dshHomeDir: options.dshHomeDir,
      operation: 'doctor-fix',
      profile: safeProfile,
      isPidAlive: options.isPidAlive,
      now: options.now,
      sleep: options.sleep,
      currentPid: options.currentPid,
      hostname: options.hostname,
    },
    () =>
      runDoctorBody(options, {
        detected: staleDetected,
        fixed: staleFixed,
        reason: lockInspection.reason,
        lockPath: lockInspection.lockPath,
      }),
  );
}

export type { RollbackInput };
