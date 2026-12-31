import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import {
  type ApplyPlanInput,
  type CancelPendingDesktopHandoffInput,
  type CancelPendingDesktopHandoffResult,
  type CreatePlanInput,
  type CreateSnapshotOptions,
  type DoctorReport,
  type DshPluginInventoryLike,
  type DshReleaseChannel,
  type FailedPluginOutcome,
  type HostEnvironmentInfo,
  type PendingDesktopPlan,
  type QuarantineRecord,
  type RestoreQuarantinedInput,
  type RestoreQuarantinedResult,
  type RollbackInput,
  type RollbackResult,
  type SetPluginPinnedInput,
  type SkippedPluginOutcome,
  type SnapshotManifest,
  type TogglePluginInput,
  type TransactionService,
  type UpdatePluginsInput,
  type UpdatePluginsResult,
  type UpdatedPluginOutcome,
  type UpgradeExecutionState,
  type UpgradePlan,
  type UpgradePlanPluginAction,
  type UserPreferences,
  assertPathWithinRoot,
  atomicWriteFile,
  deriveGitHubUpdateSpec,
  extractValidatedGitHubOwnerRepo,
  resolveDshHomeDir,
  resolveProfileControlFiles,
  resolveProfileDir,
  resolveUpdateHelperPaths,
  sanitizeErrorMessage,
  validateGitHubPluginSpec,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/index.js';
import {
  type CoUpgradeResult,
  type SpawnDetachedFn,
  createUpgradePlan,
  executeCliUpgrade,
  loadUpgradePlan,
  readExecutionState,
  runTransactionalPluginCoUpgrades,
} from './cliSupervisor.js';
import {
  cancelPendingDesktopHandoff,
  checkPendingDesktopPlan,
  executeDesktopHandoff,
  resumePendingDesktopPlan,
} from './desktopHandoff.js';
import {
  type LockfileDeps,
  safeReadRegularFile,
  safeReadRegularFileUtf8,
  withLock,
} from './lockfile.js';
import {
  listQuarantined,
  removeQuarantineRecord,
  restoreQuarantinedPlugins,
} from './quarantineStore.js';
import {
  type CommandRunner,
  TransactionServiceError,
  enterSafeMode,
  executeRollback,
  runDoctor,
} from './rollback.js';
import {
  MAX_SNAPSHOT_FILE_BYTES,
  MAX_SNAPSHOT_LOCKFILE_BYTES,
  createSnapshot,
  getSnapshot,
  listSnapshots,
} from './snapshotStore.js';
import type { WatchdogProbeOptions } from './watchdog.js';
import { patchCordisPatchFile, removeQuarantineOverridesFile } from './yamlPatcher.js';

export * from './cliSupervisor.js';
export * from './desktopHandoff.js';
export * from './lockfile.js';
export * from './quarantineStore.js';
export * from './rollback.js';
export * from './snapshotStore.js';
export * from './watchdog.js';
export * from './yamlPatcher.js';

export interface TransactionServiceOptions extends LockfileDeps {
  /** Override DSH home directory (defaults to `resolveDshHomeDir()`). */
  readonly dshHomeDir?: string;
  /** Default profile name when omitted by callers (defaults to `'default'`). */
  readonly defaultProfile?: string;
  /** Environment resolver injected by Host/CLI bootstrap or tests. */
  readonly getEnvironment?: (
    profile?: string,
  ) => Promise<HostEnvironmentInfo> | HostEnvironmentInfo;
  /** Command runner injected for deterministic tests (defaults to `safeExecFile`). */
  readonly commandRunner?: CommandRunner;
  /** Optional detached process spawner override for tests. */
  readonly spawnProcess?: SpawnDetachedFn;
  /** Optional Node executable path override. */
  readonly nodeExecPath?: string;
  /** Optional target OS platform override for cross-platform testing. */
  readonly platform?: NodeJS.Platform;
  /** Optional override for Electron runtime detection in tests. */
  readonly isElectronRuntime?: boolean;
  /** Optional callback to restart the upgraded CLI/Web host before watchdog probing. */
  readonly restartHost?: (plan: UpgradePlan) => Promise<{ readonly pid?: number } | undefined>;
  /** Optional watchdog probe options (HTTP probe, pluginInventory, timing overrides). */
  readonly watchdogProbe?: WatchdogProbeOptions;
  /** Optional live Cordis pluginInventory for watchdog & safe-mode inspection. */
  readonly pluginInventory?: DshPluginInventoryLike;
  /** Optional override for wait-pid timeout & settle buffer in CLI upgrades. */
  readonly waitPidTimeoutMs?: number;
  readonly waitPidSettleDelayMs?: number;
}

const MAX_PREFERENCES_BYTES = 128 * 1024;
const MAX_STANDALONE_UPDATE_PLUGINS = 50;
const VALID_CHANNELS = new Set<DshReleaseChannel>(['latest', 'next', 'alpha', 'nightly', 'custom']);
const DEFAULT_PREFERENCES: UserPreferences = {
  pinnedPlugins: [],
};

type ProfileDepSourceClass = 'npm' | 'github' | 'local-link' | 'tarball';

function stripQueryAndHash(raw: string): string {
  const idx = raw.search(/[?#]/);
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

function isTarballDepSpec(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  const lowerNoQuery = stripQueryAndHash(trimmed).toLowerCase();
  if (lowerNoQuery.endsWith('.tgz') || lowerNoQuery.endsWith('.tar.gz')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host === 'github.com' && pathname.includes('/releases/download/')) {
      return true;
    }
  } catch {
    // Not a URL
  }
  return false;
}

function isGitHubDepSpec(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('github:') || lower.startsWith('git@github.com:')) {
    return true;
  }
  const candidateUrl = lower.startsWith('git+') ? trimmed.slice(4) : trimmed;
  try {
    const parsed = new URL(candidateUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    return (
      (host === 'github.com' || host === 'codeload.github.com') &&
      !pathname.includes('/releases/download/')
    );
  } catch {
    return false;
  }
}

function isSymlinkOutsideNodeModules(nodeModulesDir: string, packageName: string): boolean {
  const candidateDir = path.join(nodeModulesDir, ...packageName.split('/'));
  try {
    const lstat = fs.lstatSync(candidateDir);
    if (!lstat.isSymbolicLink()) {
      return false;
    }
    assertPathWithinRoot(nodeModulesDir, candidateDir);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return false;
    }
    return true;
  }
}

function classifyProfileDepSpec(
  depSpec: string,
  nodeModulesDir: string,
  packageName: string,
): ProfileDepSourceClass {
  const trimmed = depSpec.trim();
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('file:') ||
    lower.startsWith('link:') ||
    lower.startsWith('workspace:') ||
    isSymlinkOutsideNodeModules(nodeModulesDir, packageName)
  ) {
    return 'local-link';
  }
  if (isTarballDepSpec(trimmed)) {
    return 'tarball';
  }
  if (isGitHubDepSpec(trimmed)) {
    return 'github';
  }
  if (lower.startsWith('https://') || lower.startsWith('http://')) {
    return 'tarball';
  }
  return 'npm';
}

async function readInstalledPluginVersion(
  nodeModulesDir: string,
  packageName: string,
  depSpec: string,
  fallbackVersion?: string,
): Promise<string> {
  try {
    const pkgJsonPath = assertPathWithinRoot(
      nodeModulesDir,
      path.join(nodeModulesDir, ...packageName.split('/'), 'package.json'),
    );
    const raw = await safeReadRegularFileUtf8(pkgJsonPath, {
      maxBytes: MAX_SNAPSHOT_FILE_BYTES,
      allowMissing: true,
    });
    if (raw !== null) {
      const parsed = JSON.parse(raw) as { readonly version?: unknown };
      if (typeof parsed.version === 'string' && semver.valid(parsed.version)) {
        return parsed.version;
      }
    }
  } catch {
    // Fallback to requested target version or dependency spec coercion below.
  }
  return fallbackVersion ?? semver.coerce(depSpec)?.version ?? '0.0.0';
}

interface StepControlFileBackup {
  readonly packageJson: Buffer | null;
  readonly pnpmLock: Buffer | null;
  readonly packageLock: Buffer | null;
  readonly cordisPatch: Buffer | null;
}

async function captureStepControlFiles(
  controlFiles: ReturnType<typeof resolveProfileControlFiles>,
  packageLockPath: string,
): Promise<StepControlFileBackup> {
  const [packageJson, pnpmLock, packageLock, cordisPatch] = await Promise.all([
    safeReadRegularFile(controlFiles.packageJson, {
      maxBytes: MAX_SNAPSHOT_FILE_BYTES,
      allowMissing: true,
    }),
    safeReadRegularFile(controlFiles.pnpmLock, {
      maxBytes: MAX_SNAPSHOT_LOCKFILE_BYTES,
      allowMissing: true,
    }),
    safeReadRegularFile(packageLockPath, {
      maxBytes: MAX_SNAPSHOT_LOCKFILE_BYTES,
      allowMissing: true,
    }),
    safeReadRegularFile(controlFiles.cordisPatch, {
      maxBytes: MAX_SNAPSHOT_FILE_BYTES,
      allowMissing: true,
    }),
  ]);
  return { packageJson, pnpmLock, packageLock, cordisPatch };
}

async function restoreControlFileFromBackup(
  filePath: string,
  backup: Buffer | null,
): Promise<void> {
  if (backup !== null) {
    await atomicWriteFile(filePath, backup, {
      dirMode: 0o700,
      fileMode: 0o600,
    });
    return;
  }
  const entryExists = await fs.promises
    .lstat(filePath)
    .then(() => true)
    .catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return false;
      }
      throw error;
    });
  if (entryExists) {
    await fs.promises.unlink(filePath).catch(() => undefined);
  }
}

function buildFallbackEnvironment(
  dshHomeDir: string,
  profile: string,
  now: () => Date,
  nodeExecPath?: string,
  platform?: NodeJS.Platform,
): HostEnvironmentInfo {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  return {
    platform: platform ?? process.platform,
    arch: process.arch,
    distribution: 'unknown',
    dshVersion: '0.0.0',
    dshChannel: 'latest',
    installDir: null,
    dshHomeDir,
    activeProfile: safeProfile,
    profileDir: resolveProfileDir(dshHomeDir, safeProfile),
    availableProfiles: [safeProfile],
    nodeRuntime: {
      executablePath: nodeExecPath ?? process.execPath,
      version: process.versions.node,
      source: 'current-process',
    },
    canSelfUpgradeHostBinary: false,
    detectedAt: now().toISOString(),
  };
}

/**
 * [P2-9]: Bounded regular-file read, validates `preferredChannel` enum, and throws
 * `TransactionServiceError('PREFERENCES_CORRUPT')` instead of silently clobbering corrupt files.
 */
async function readPreferencesFile(dshHomeDir: string): Promise<UserPreferences> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const prefPath = assertPathWithinRoot(paths.rootDir, paths.preferencesFile);

  const raw = await safeReadRegularFileUtf8(prefPath, {
    maxBytes: MAX_PREFERENCES_BYTES,
    allowMissing: true,
  });
  if (raw === null) {
    return DEFAULT_PREFERENCES;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TransactionServiceError(
      'PREFERENCES_CORRUPT',
      `User preferences file "${prefPath}" contains invalid JSON; refusing to overwrite.`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TransactionServiceError(
      'PREFERENCES_CORRUPT',
      `User preferences file "${prefPath}" must be a JSON object.`,
    );
  }

  const obj = parsed as Partial<UserPreferences>;
  const pinnedPlugins = Array.isArray(obj.pinnedPlugins)
    ? obj.pinnedPlugins.filter((item): item is string => typeof item === 'string')
    : [];
  const preferredChannel =
    typeof obj.preferredChannel === 'string' &&
    VALID_CHANNELS.has(obj.preferredChannel as DshReleaseChannel)
      ? (obj.preferredChannel as DshReleaseChannel)
      : undefined;

  return {
    pinnedPlugins,
    ...(Array.isArray(obj.trackedPlugins)
      ? {
          trackedPlugins: obj.trackedPlugins.filter(
            (item): item is string => typeof item === 'string',
          ),
        }
      : {}),
    ...(preferredChannel !== undefined ? { preferredChannel } : {}),
    ...(typeof obj.lastCheckedAt === 'string' ? { lastCheckedAt: obj.lastCheckedAt } : {}),
    ...(typeof obj.lastKnownLatestVersion === 'string'
      ? { lastKnownLatestVersion: obj.lastKnownLatestVersion }
      : {}),
  };
}

async function writePreferencesFile(dshHomeDir: string, prefs: UserPreferences): Promise<void> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const prefPath = assertPathWithinRoot(paths.rootDir, paths.preferencesFile);
  await atomicWriteFile(prefPath, `${JSON.stringify(prefs, null, 2)}\n`, {
    dirMode: 0o700,
    fileMode: 0o600,
  });
}

/**
 * Factory creating a complete `TransactionService` implementation with full dependency injection
 * for cross-platform deterministic unit and integration testing.
 */
export function createTransactionService(
  options: TransactionServiceOptions = {},
): TransactionService {
  const dshHomeDir = resolveDshHomeDir(options.dshHomeDir);
  const defaultProfile = validateSafeIdentifier(options.defaultProfile ?? 'default', 'profile');
  const now = options.now ?? (() => new Date());

  const resolveEnv = async (profile?: string): Promise<HostEnvironmentInfo> => {
    const requestedProfile =
      profile !== undefined ? validateSafeIdentifier(profile, 'profile') : undefined;
    if (options.getEnvironment) {
      return await options.getEnvironment(requestedProfile);
    }
    return buildFallbackEnvironment(
      dshHomeDir,
      requestedProfile ?? defaultProfile,
      now,
      options.nodeExecPath,
      options.platform,
    );
  };

  const lockDeps: LockfileDeps = {
    isPidAlive: options.isPidAlive,
    now,
    sleep: options.sleep,
    currentPid: options.currentPid,
    hostname: options.hostname,
  };

  const resolveWatchdogProbe = (): WatchdogProbeOptions => ({
    ...(options.pluginInventory ? { pluginInventory: options.pluginInventory } : {}),
    ...options.watchdogProbe,
  });

  return {
    async createSnapshot(snapOptions: CreateSnapshotOptions = {}): Promise<SnapshotManifest> {
      const env = await resolveEnv(snapOptions.profile);
      const profile = validateSafeIdentifier(snapOptions.profile ?? env.activeProfile, 'profile');
      return withLock(
        {
          dshHomeDir,
          operation: 'snapshot',
          profile,
          ...lockDeps,
        },
        () =>
          createSnapshot({
            dshHomeDir,
            profile,
            trigger: snapOptions.trigger ?? 'manual',
            dshVersion: env.dshVersion,
            targetDshVersion: snapOptions.targetDshVersion,
            distribution: env.distribution,
            nodeVersion: env.nodeRuntime.version,
            note: snapOptions.note,
            now,
          }),
      );
    },

    async listSnapshots(listOptions?: {
      readonly profile?: string;
    }): Promise<readonly SnapshotManifest[]> {
      return listSnapshots(dshHomeDir, listOptions);
    },

    async getSnapshot(snapshotId: string): Promise<SnapshotManifest | null> {
      return getSnapshot(dshHomeDir, snapshotId);
    },

    async createPlan(input: CreatePlanInput): Promise<UpgradePlan> {
      const env = await resolveEnv(input.profile);
      return createUpgradePlan(dshHomeDir, input, env, { now });
    },

    async loadPlan(planId: string): Promise<UpgradePlan | null> {
      return loadUpgradePlan(dshHomeDir, planId);
    },

    async applyPlan(input: ApplyPlanInput): Promise<UpgradeExecutionState> {
      // [P0-7]: Enforce explicit user approval gate.
      if (input.approvedByUser === false) {
        throw new TransactionServiceError(
          'USER_APPROVAL_REQUIRED',
          `Upgrade plan "${input.planId}" cannot be applied without explicit user approval.`,
        );
      }

      const plan = await loadUpgradePlan(dshHomeDir, input.planId);
      if (!plan) {
        throw new TransactionServiceError(
          'PLAN_NOT_FOUND',
          `Upgrade plan "${input.planId}" not found.`,
        );
      }

      // [P0-7]: Enforce host blocker acknowledgement gate.
      if (plan.hostBlockersAcknowledged === false) {
        throw new TransactionServiceError(
          'HOST_BLOCKERS_NOT_ACKNOWLEDGED',
          `Upgrade plan "${plan.planId}" has unacknowledged host safety blockers and cannot be applied.`,
        );
      }

      const env = await resolveEnv(plan.profile);

      if (plan.track === 'electron-desktop' || env.distribution === 'electron-desktop') {
        return executeDesktopHandoff({
          dshHomeDir,
          plan,
          env,
          ...lockDeps,
        });
      }

      return executeCliUpgrade({
        dshHomeDir,
        plan,
        env,
        waitPid: input.waitPid,
        waitPidTimeoutMs: options.waitPidTimeoutMs,
        waitPidSettleDelayMs: options.waitPidSettleDelayMs,
        autoRollback: input.autoRollback ?? plan.autoRollback,
        commandRunner: options.commandRunner,
        nodeExecPath: options.nodeExecPath,
        platform: options.platform,
        isElectronRuntime: options.isElectronRuntime,
        restartHost: options.restartHost,
        watchdogProbe: resolveWatchdogProbe(),
        ...lockDeps,
      });
    },

    async getExecutionState(): Promise<UpgradeExecutionState | null> {
      return readExecutionState(dshHomeDir);
    },

    async rollback(input: RollbackInput): Promise<RollbackResult> {
      // [P0-7]: Enforce explicit user approval gate on rollback.
      if (input.approvedByUser === false) {
        throw new TransactionServiceError(
          'USER_APPROVAL_REQUIRED',
          'Rollback cannot be executed without explicit user approval.',
        );
      }

      const env = await resolveEnv(input.profile);
      const profile = validateSafeIdentifier(input.profile ?? env.activeProfile, 'profile');
      return executeRollback({
        dshHomeDir,
        profile,
        snapshotId: input.snapshotId,
        restoreHostBinary: input.restoreHostBinary,
        // [P0-5]: Propagate live host distribution & binary capability to enforce Desktop immutability!
        currentDistribution: env.distribution,
        canSelfUpgradeHostBinary: env.canSelfUpgradeHostBinary,
        commandRunner: options.commandRunner,
        nodeExecPath: options.nodeExecPath ?? env.nodeRuntime.executablePath,
        platform: options.platform,
        isElectronRuntime: options.isElectronRuntime,
        ...lockDeps,
      });
    },

    async listQuarantined(listOptions?: {
      readonly profile?: string;
    }): Promise<readonly QuarantineRecord[]> {
      // [P1-15]: Consistently resolve default profile via `resolveEnv().activeProfile`.
      const env = await resolveEnv(listOptions?.profile);
      const profile = validateSafeIdentifier(listOptions?.profile ?? env.activeProfile, 'profile');
      return listQuarantined(dshHomeDir, profile);
    },

    async restoreQuarantined(input: RestoreQuarantinedInput): Promise<RestoreQuarantinedResult> {
      const env = await resolveEnv(input.profile);
      const profile = validateSafeIdentifier(input.profile ?? env.activeProfile, 'profile');
      return withLock(
        {
          dshHomeDir,
          operation: 'restore-quarantined',
          profile,
          ...lockDeps,
        },
        async () => {
          const controlFiles = resolveProfileControlFiles(dshHomeDir, profile);
          const profileDeps = new Map<string, string>();
          if (input.upgradeBeforeRestore) {
            const profilePkgRaw = await safeReadRegularFileUtf8(controlFiles.packageJson, {
              maxBytes: MAX_SNAPSHOT_FILE_BYTES,
              allowMissing: true,
            });
            if (profilePkgRaw !== null) {
              try {
                const parsed = JSON.parse(profilePkgRaw) as {
                  readonly dependencies?: Record<string, unknown>;
                  readonly optionalDependencies?: Record<string, unknown>;
                };
                for (const section of [parsed.dependencies, parsed.optionalDependencies]) {
                  if (section && typeof section === 'object' && !Array.isArray(section)) {
                    for (const [depName, depSpec] of Object.entries(section)) {
                      if (typeof depSpec === 'string') {
                        profileDeps.set(depName, depSpec);
                      }
                    }
                  }
                }
              } catch {
                // Treat malformed package.json as empty dependencies map.
              }
            }
          }

          let preUpgradeSnapshotCreated = false;

          return restoreQuarantinedPlugins(dshHomeDir, profile, input, {
            now,
            upgradePlugin: async (record) => {
              const explicitTarget = input.upgradeTargets?.[record.packageName];
              const depSpec = profileDeps.get(record.packageName);
              const depSource = depSpec
                ? classifyProfileDepSpec(depSpec, controlFiles.nodeModulesDir, record.packageName)
                : undefined;
              const effectiveSource: 'npm' | 'github' =
                explicitTarget?.source ?? (depSource === 'github' ? 'github' : 'npm');

              let resolvedTargetVersion: string;
              if (effectiveSource === 'github') {
                if (explicitTarget?.githubSpec !== undefined) {
                  const validatedSpec = validateGitHubPluginSpec(explicitTarget.githubSpec);
                  if (!validatedSpec.includes('#')) {
                    throw new TransactionServiceError(
                      'INCOMPATIBLE_PLUGIN_UPDATE',
                      `Refusing unpinned GitHub upgrade for quarantined plugin "${record.packageName}" without an explicit #ref.`,
                    );
                  }
                  if (depSpec !== undefined) {
                    const installedRepo = extractValidatedGitHubOwnerRepo(depSpec)?.toLowerCase();
                    const targetRepo =
                      extractValidatedGitHubOwnerRepo(validatedSpec)?.toLowerCase();
                    if (!installedRepo || !targetRepo || installedRepo !== targetRepo) {
                      throw new TransactionServiceError(
                        'INCOMPATIBLE_PLUGIN_UPDATE',
                        `GitHub upgrade target for "${record.packageName}" does not match installed repository.`,
                      );
                    }
                  }
                  resolvedTargetVersion = validatedSpec;
                } else if (depSpec !== undefined) {
                  const desiredVersion =
                    explicitTarget?.targetVersion ?? record.availableUpgradeVersion;
                  if (desiredVersion === undefined) {
                    throw new TransactionServiceError(
                      'INCOMPATIBLE_PLUGIN_UPDATE',
                      `Refusing unpinned GitHub upgrade for quarantined plugin "${record.packageName}" without a verified target version.`,
                    );
                  }
                  const derivedSpec = deriveGitHubUpdateSpec(depSpec, desiredVersion);
                  if (!derivedSpec || !derivedSpec.includes('#')) {
                    throw new TransactionServiceError(
                      'INCOMPATIBLE_PLUGIN_UPDATE',
                      `Unable to derive a valid pinned GitHub upgrade specifier for quarantined plugin "${record.packageName}".`,
                    );
                  }
                  resolvedTargetVersion = derivedSpec;
                } else {
                  throw new TransactionServiceError(
                    'INCOMPATIBLE_PLUGIN_UPDATE',
                    `GitHub quarantined plugin "${record.packageName}" is missing a valid GitHub upgrade target.`,
                  );
                }
              } else {
                const candidateVersion =
                  explicitTarget?.targetVersion ?? record.availableUpgradeVersion;
                if (candidateVersion === undefined) {
                  throw new TransactionServiceError(
                    'INCOMPATIBLE_PLUGIN_UPDATE',
                    `Refusing unverified npm @latest upgrade for quarantined plugin "${record.packageName}" without a verified target version.`,
                  );
                }
                resolvedTargetVersion = validateSemverVersion(candidateVersion);
              }

              if (!preUpgradeSnapshotCreated) {
                await createSnapshot({
                  dshHomeDir,
                  profile,
                  trigger: 'auto-upgrade',
                  dshVersion: env.dshVersion,
                  distribution: env.distribution,
                  nodeVersion: env.nodeRuntime.version,
                  note: `升级并解除隔离插件前自动快照: ${record.packageName}`.slice(0, 240),
                  now,
                });
                preUpgradeSnapshotCreated = true;
              }

              const upgradeResult = await runTransactionalPluginCoUpgrades({
                dshHomeDir,
                profile,
                distribution: env.distribution,
                commandRunner: options.commandRunner,
                nodeExecPath: options.nodeExecPath ?? env.nodeRuntime.executablePath,
                platform: options.platform,
                isElectronRuntime: options.isElectronRuntime,
                actions: [
                  {
                    id: record.id,
                    packageName: record.packageName,
                    action: 'co-upgrade',
                    currentVersion: record.previousVersion,
                    source: effectiveSource,
                    targetVersion: resolvedTargetVersion,
                  },
                ],
              });
              if (!upgradeResult.success) {
                if (upgradeResult.errorCode) {
                  throw new TransactionServiceError(
                    upgradeResult.errorCode,
                    upgradeResult.error ??
                      `Failed to upgrade ${record.packageName} before restore.`,
                  );
                }
                throw new Error(
                  upgradeResult.error ?? `Failed to upgrade ${record.packageName} before restore.`,
                );
              }
            },
          });
        },
      );
    },

    async togglePlugin(
      input: TogglePluginInput,
    ): Promise<{ readonly packageName: string; readonly enabled: boolean }> {
      const safePkg = validateNpmPackageName(input.packageName);
      const env = await resolveEnv(input.profile);
      const profile = validateSafeIdentifier(input.profile ?? env.activeProfile, 'profile');

      return withLock(
        {
          dshHomeDir,
          operation: 'toggle-plugin',
          profile,
          ...lockDeps,
        },
        async () => {
          const quarantined = await listQuarantined(dshHomeDir, profile);
          const quarantinedRec = quarantined.find((rec) => rec.packageName === safePkg);

          if (input.enabled && quarantinedRec && !input.forceEnableQuarantined) {
            throw new TransactionServiceError(
              'PLUGIN_QUARANTINED',
              `Plugin "${safePkg}" is currently quarantined in profile "${profile}". Pass forceEnableQuarantined: true or use restoreQuarantined().`,
            );
          }

          const controlFiles = resolveProfileControlFiles(dshHomeDir, profile);
          // [P1-15]: Mutate cordis.patch.yml FIRST; ONLY delete quarantine record AFTER YAML write succeeds!
          if (input.enabled && quarantinedRec) {
            await removeQuarantineOverridesFile(dshHomeDir, controlFiles.cordisPatch, [
              { packageName: safePkg, id: quarantinedRec.id, previousEnabled: true },
            ]);
            // [P2-2]: If the plugin was originally disabled before quarantine, explicitly flip it enabled now.
            if (!quarantinedRec.previousEnabled) {
              await patchCordisPatchFile(dshHomeDir, controlFiles.cordisPatch, [
                { packageName: safePkg, id: quarantinedRec.id, enabled: true },
              ]);
            }
            await removeQuarantineRecord(dshHomeDir, profile, safePkg, { now });
          } else {
            await patchCordisPatchFile(dshHomeDir, controlFiles.cordisPatch, [
              { packageName: safePkg, enabled: input.enabled },
            ]);
          }
          return { packageName: safePkg, enabled: input.enabled };
        },
      );
    },

    async setPluginPinned(
      input: SetPluginPinnedInput,
    ): Promise<{ readonly packageName: string; readonly pinned: boolean }> {
      const safePkg = validateNpmPackageName(input.packageName);
      const env = await resolveEnv();
      return withLock(
        {
          dshHomeDir,
          operation: 'set-pin',
          profile: env.activeProfile,
          ...lockDeps,
        },
        async () => {
          const prefs = await readPreferencesFile(dshHomeDir);
          const set = new Set(prefs.pinnedPlugins);
          if (input.pinned) {
            set.add(safePkg);
          } else {
            set.delete(safePkg);
          }
          await writePreferencesFile(dshHomeDir, {
            ...prefs,
            pinnedPlugins: [...set].sort(),
          });
          return { packageName: safePkg, pinned: input.pinned };
        },
      );
    },

    async updatePlugins(input: UpdatePluginsInput): Promise<UpdatePluginsResult> {
      if (input.approvedByUser === false) {
        throw new TransactionServiceError(
          'USER_APPROVAL_REQUIRED',
          'Standalone plugin updates cannot be executed without explicit user approval.',
        );
      }

      if (
        !Array.isArray(input.plugins) ||
        input.plugins.length === 0 ||
        input.plugins.length > MAX_STANDALONE_UPDATE_PLUGINS
      ) {
        throw new TransactionServiceError(
          'INVALID_PLUGIN_UPDATE_REQUEST',
          `plugins must be a non-empty array with 1 to ${MAX_STANDALONE_UPDATE_PLUGINS} entries.`,
        );
      }

      const env = await resolveEnv(input.profile);
      const profile = validateSafeIdentifier(input.profile ?? env.activeProfile, 'profile');

      const seen = new Set<string>();
      const normalizedItems: Array<{
        readonly packageName: string;
        readonly targetVersion?: string;
        readonly source?: 'npm' | 'github';
      }> = [];

      for (const rawItem of input.plugins) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          throw new TransactionServiceError(
            'INVALID_PLUGIN_UPDATE_REQUEST',
            'Each plugin update entry must be an object.',
          );
        }
        const safePkg = validateNpmPackageName(rawItem.packageName);
        const safeTargetVersion =
          rawItem.targetVersion !== undefined
            ? validateSemverVersion(rawItem.targetVersion)
            : undefined;
        if (
          rawItem.source !== undefined &&
          rawItem.source !== 'npm' &&
          rawItem.source !== 'github'
        ) {
          throw new TransactionServiceError(
            'INVALID_PLUGIN_UPDATE_REQUEST',
            `Invalid plugin source "${String(rawItem.source)}" for ${safePkg}.`,
          );
        }
        if (seen.has(safePkg)) {
          continue;
        }
        seen.add(safePkg);
        normalizedItems.push({
          packageName: safePkg,
          ...(safeTargetVersion !== undefined ? { targetVersion: safeTargetVersion } : {}),
          ...(rawItem.source !== undefined ? { source: rawItem.source } : {}),
        });
      }

      const respectPinned = input.respectPinned === true;
      const shouldCreateSnapshot = input.createSnapshot !== false;
      const shouldAutoRollback = input.autoRollback !== false;

      return withLock(
        {
          dshHomeDir,
          operation: 'plugin-update',
          profile,
          ...lockDeps,
        },
        async () => {
          const controlFiles = resolveProfileControlFiles(dshHomeDir, profile);
          const profilePkgRaw = await safeReadRegularFileUtf8(controlFiles.packageJson, {
            maxBytes: MAX_SNAPSHOT_FILE_BYTES,
            allowMissing: true,
          });
          const profileDeps = new Map<string, string>();
          if (profilePkgRaw !== null) {
            try {
              const parsed = JSON.parse(profilePkgRaw) as {
                readonly dependencies?: Record<string, unknown>;
                readonly optionalDependencies?: Record<string, unknown>;
              };
              for (const section of [parsed.dependencies, parsed.optionalDependencies]) {
                if (section && typeof section === 'object' && !Array.isArray(section)) {
                  for (const [depName, depSpec] of Object.entries(section)) {
                    if (typeof depSpec === 'string') {
                      profileDeps.set(depName, depSpec);
                    }
                  }
                }
              }
            } catch {
              // Treat malformed package.json as empty dependencies map.
            }
          }

          const [prefs, quarantined] = await Promise.all([
            readPreferencesFile(dshHomeDir),
            listQuarantined(dshHomeDir, profile),
          ]);
          const pinnedSet = new Set(prefs.pinnedPlugins);
          const quarantinedSet = new Set(quarantined.map((record) => record.packageName));

          const skipped: SkippedPluginOutcome[] = [];
          const actionable: Array<{
            readonly packageName: string;
            readonly fromVersion: string;
            readonly requestedTargetVersion?: string;
            readonly outcomeSource: 'npm' | 'github';
            readonly action: UpgradePlanPluginAction;
          }> = [];

          for (const item of normalizedItems) {
            const depSpec = profileDeps.get(item.packageName);
            if (depSpec === undefined) {
              skipped.push({
                packageName: item.packageName,
                reason: '该插件未安装在当前 profile 中，已跳过',
              });
              continue;
            }

            const depSource = classifyProfileDepSpec(
              depSpec,
              controlFiles.nodeModulesDir,
              item.packageName,
            );
            if (depSource === 'local-link') {
              skipped.push({
                packageName: item.packageName,
                reason: '本地链接插件（file:/link:）不支持自动更新，已跳过',
              });
              continue;
            }
            if (depSource === 'tarball') {
              skipped.push({
                packageName: item.packageName,
                reason: 'Tarball 来源插件不支持自动更新，已跳过',
              });
              continue;
            }

            if (quarantinedSet.has(item.packageName)) {
              skipped.push({
                packageName: item.packageName,
                reason: '该插件当前处于隔离状态，请先在快照与隔离抽屉中恢复',
              });
              continue;
            }

            if (respectPinned && pinnedSet.has(item.packageName)) {
              skipped.push({
                packageName: item.packageName,
                reason: '该插件已锁定版本（Pin），已按策略跳过',
              });
              continue;
            }

            const fromVersion = await readInstalledPluginVersion(
              controlFiles.nodeModulesDir,
              item.packageName,
              depSpec,
            );

            if (
              item.targetVersion !== undefined &&
              semver.valid(fromVersion) &&
              semver.eq(item.targetVersion, fromVersion)
            ) {
              skipped.push({
                packageName: item.packageName,
                reason: `插件已处于目标版本 v${item.targetVersion}，无需更新`,
              });
              continue;
            }

            const effectiveSource: 'npm' | 'github' =
              depSource === 'github' || item.source === 'github' ? 'github' : 'npm';

            if (effectiveSource === 'github') {
              const githubSpec = deriveGitHubUpdateSpec(depSpec, item.targetVersion);
              if (!githubSpec) {
                skipped.push({
                  packageName: item.packageName,
                  reason: '无法解析该 GitHub 插件的有效更新目标，已跳过',
                });
                continue;
              }
              actionable.push({
                packageName: item.packageName,
                fromVersion,
                requestedTargetVersion: item.targetVersion,
                outcomeSource: 'github',
                action: {
                  id: item.packageName,
                  packageName: item.packageName,
                  action: 'co-upgrade',
                  currentVersion: fromVersion,
                  targetVersion: githubSpec,
                  source: 'github',
                },
              });
            } else {
              actionable.push({
                packageName: item.packageName,
                fromVersion,
                requestedTargetVersion: item.targetVersion,
                outcomeSource: 'npm',
                action: {
                  id: item.packageName,
                  packageName: item.packageName,
                  action: 'co-upgrade',
                  currentVersion: fromVersion,
                  ...(item.targetVersion !== undefined
                    ? { targetVersion: item.targetVersion }
                    : {}),
                  source: 'npm',
                },
              });
            }
          }

          if (actionable.length === 0) {
            return {
              success: true,
              profile,
              updated: [],
              skipped,
              failed: [],
              rolledBack: false,
              restartRecommended: false,
            };
          }

          let snapshotId: string | undefined;
          if (shouldCreateSnapshot) {
            try {
              const pkgList = actionable.map((entry) => entry.packageName).join(', ');
              const note = `安全更新插件前自动快照: ${pkgList}`.slice(0, 240);
              const snapshot = await createSnapshot({
                dshHomeDir,
                profile,
                trigger: 'auto-upgrade',
                dshVersion: env.dshVersion,
                distribution: env.distribution,
                nodeVersion: env.nodeRuntime.version,
                note,
                now,
              });
              snapshotId = snapshot.snapshotId;
            } catch (snapError) {
              const message = snapError instanceof Error ? snapError.message : String(snapError);
              return {
                success: false,
                profile,
                updated: [],
                skipped,
                failed: actionable.map((entry) => ({
                  packageName: entry.packageName,
                  error: `更新前快照创建失败，已中止更新: ${message}`,
                })),
                rolledBack: false,
                restartRecommended: false,
                error: `Pre-update snapshot failed; aborted without modifying profile files: ${message}`,
              };
            }
          }

          const packageLockPath = assertPathWithinRoot(
            controlFiles.profileDir,
            path.join(controlFiles.profileDir, 'package-lock.json'),
          );
          const updated: UpdatedPluginOutcome[] = [];
          const failed: FailedPluginOutcome[] = [];

          for (const entry of actionable) {
            let preStepBackup: StepControlFileBackup | null = null;
            try {
              preStepBackup = await captureStepControlFiles(controlFiles, packageLockPath);
            } catch (captureErr) {
              const rawMsg = captureErr instanceof Error ? captureErr.message : String(captureErr);
              failed.push({
                packageName: entry.packageName,
                error:
                  sanitizeErrorMessage(rawMsg) ||
                  'Failed to capture pre-step control-plane files before plugin update.',
              });
              continue;
            }

            let stepResult: CoUpgradeResult | null = null;
            let stepError: string | undefined;
            try {
              stepResult = await runTransactionalPluginCoUpgrades({
                dshHomeDir,
                profile,
                distribution: env.distribution,
                actions: [entry.action],
                commandRunner: options.commandRunner,
                nodeExecPath: options.nodeExecPath ?? env.nodeRuntime.executablePath,
                platform: options.platform,
                isElectronRuntime: options.isElectronRuntime,
                restoreOnFailure: shouldAutoRollback,
              });
              if (!stepResult.success || !stepResult.updatedPlugins.includes(entry.packageName)) {
                stepError =
                  stepResult.error ??
                  `Standalone plugin update failed for ${entry.packageName} during package installation.`;
              }
            } catch (execErr) {
              stepError = execErr instanceof Error ? execErr.message : String(execErr);
            }

            if (stepError === undefined) {
              const installedAfter = await readInstalledPluginVersion(
                controlFiles.nodeModulesDir,
                entry.packageName,
                profileDeps.get(entry.packageName) ?? '',
                entry.requestedTargetVersion,
              );
              updated.push({
                packageName: entry.packageName,
                fromVersion: entry.fromVersion,
                toVersion: installedAfter,
                source: entry.outcomeSource,
              });
              continue;
            }

            const sanitizedErr =
              sanitizeErrorMessage(stepError) ||
              'Standalone plugin update failed during package installation.';
            failed.push({
              packageName: entry.packageName,
              error: sanitizedErr,
            });

            if (shouldAutoRollback && preStepBackup !== null) {
              try {
                // Always restore cordis.patch.yml back to the pre-step state so a failing plugin
                // never leaves half-mutated patch overrides behind while keeping earlier successes.
                await restoreControlFileFromBackup(
                  controlFiles.cordisPatch,
                  preStepBackup.cordisPatch,
                );
                // If runTransactionalPluginCoUpgrades threw or returned before restoring manifests,
                // restore package.json / lockfiles to the pre-step state here.
                if (!stepResult?.restoredManifests) {
                  await restoreControlFileFromBackup(
                    controlFiles.packageJson,
                    preStepBackup.packageJson,
                  );
                  await restoreControlFileFromBackup(controlFiles.pnpmLock, preStepBackup.pnpmLock);
                  await restoreControlFileFromBackup(packageLockPath, preStepBackup.packageLock);
                }
              } catch {
                // Best-effort single-step restore; preserve already-updated plugins and continue batch.
              }
            }
          }

          if (updated.length === 0 && failed.length > 0) {
            const failureSummary = failed
              .map((item) => `${item.packageName}: ${item.error}`)
              .join('; ');
            let rolledBack = false;
            let finalError = failureSummary;

            if (shouldAutoRollback && snapshotId) {
              try {
                const rb = await executeRollback({
                  dshHomeDir,
                  profile,
                  snapshotId,
                  restoreHostBinary: false,
                  skipPreRollbackSnapshot: true,
                  currentDistribution: env.distribution,
                  canSelfUpgradeHostBinary: env.canSelfUpgradeHostBinary,
                  commandRunner: options.commandRunner,
                  nodeExecPath: options.nodeExecPath ?? env.nodeRuntime.executablePath,
                  platform: options.platform,
                  isElectronRuntime: options.isElectronRuntime,
                  now,
                  lockHeld: true,
                });
                if (rb.success) {
                  rolledBack = true;
                } else {
                  finalError = `${failureSummary} | Automatic rollback failed: ${rb.error ?? 'unknown error'}`;
                }
              } catch (rbError) {
                finalError = `${failureSummary} | Automatic rollback threw: ${rbError instanceof Error ? rbError.message : String(rbError)}`;
              }
            }

            return {
              success: false,
              profile,
              ...(snapshotId !== undefined ? { snapshotId } : {}),
              updated: [],
              skipped,
              failed,
              rolledBack,
              restartRecommended: false,
              error: finalError,
            };
          }

          if (failed.length > 0) {
            const partialError = failed
              .map((item) => `${item.packageName}: ${item.error}`)
              .join('; ');
            return {
              success: true,
              profile,
              ...(snapshotId !== undefined ? { snapshotId } : {}),
              updated,
              skipped,
              failed,
              rolledBack: false,
              restartRecommended: updated.length > 0,
              error: partialError,
            };
          }

          return {
            success: true,
            profile,
            ...(snapshotId !== undefined ? { snapshotId } : {}),
            updated,
            skipped,
            failed: [],
            rolledBack: false,
            restartRecommended: updated.length > 0,
          };
        },
      );
    },

    async getPreferences(): Promise<UserPreferences> {
      return readPreferencesFile(dshHomeDir);
    },

    async enterSafeMode(safeOptions?: { readonly profile?: string }): Promise<{
      readonly snapshot: SnapshotManifest;
      readonly disabledPlugins: readonly string[];
    }> {
      const env = await resolveEnv(safeOptions?.profile);
      const profile = validateSafeIdentifier(safeOptions?.profile ?? env.activeProfile, 'profile');
      return enterSafeMode({
        dshHomeDir,
        profile,
        dshVersion: env.dshVersion,
        distribution: env.distribution,
        nodeVersion: env.nodeRuntime.version,
        pluginInventory: options.pluginInventory,
        ...lockDeps,
      });
    },

    async runDoctor(doctorOptions?: {
      readonly profile?: string;
      readonly fix?: boolean;
    }): Promise<DoctorReport> {
      // [P1-15]: Consistently resolve default profile via `resolveEnv().activeProfile`.
      const env = await resolveEnv(doctorOptions?.profile);
      const profile = validateSafeIdentifier(
        doctorOptions?.profile ?? env.activeProfile,
        'profile',
      );
      return runDoctor({
        dshHomeDir,
        profile,
        fix: doctorOptions?.fix,
        ...lockDeps,
      });
    },

    async checkPendingDesktopPlan(): Promise<PendingDesktopPlan | null> {
      return checkPendingDesktopPlan(dshHomeDir);
    },

    async resumePendingDesktopPlan(): Promise<UpgradeExecutionState | null> {
      const pending = await checkPendingDesktopPlan(dshHomeDir);
      if (!pending || pending.status === 'completed' || pending.status === 'failed') {
        return null;
      }
      const env = await resolveEnv(pending.profile);
      return resumePendingDesktopPlan({
        dshHomeDir,
        currentDshVersion: env.dshVersion,
        commandRunner: options.commandRunner,
        nodeExecPath: options.nodeExecPath ?? env.nodeRuntime.executablePath,
        platform: options.platform,
        isElectronRuntime: options.isElectronRuntime,
        watchdogProbe: resolveWatchdogProbe(),
        ...lockDeps,
      });
    },

    async cancelPendingDesktopHandoff(
      input: CancelPendingDesktopHandoffInput = {},
    ): Promise<CancelPendingDesktopHandoffResult> {
      if (input.approvedByUser === false) {
        throw new TransactionServiceError(
          'USER_APPROVAL_REQUIRED',
          'Cancelling a pending Desktop handoff plan requires explicit user approval.',
        );
      }
      const env = await resolveEnv(input.profile);
      const profile =
        input.profile !== undefined
          ? validateSafeIdentifier(input.profile, 'profile')
          : env.activeProfile;
      return cancelPendingDesktopHandoff({
        dshHomeDir,
        profile,
        ...lockDeps,
      });
    },
  };
}
