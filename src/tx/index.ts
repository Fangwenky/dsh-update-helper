import {
  type ApplyPlanInput,
  type CreatePlanInput,
  type CreateSnapshotOptions,
  type DoctorReport,
  type DshPluginInventoryLike,
  type DshReleaseChannel,
  type HostEnvironmentInfo,
  type PendingDesktopPlan,
  type QuarantineRecord,
  type RestoreQuarantinedInput,
  type RestoreQuarantinedResult,
  type RollbackInput,
  type RollbackResult,
  type SetPluginPinnedInput,
  type SnapshotManifest,
  type TogglePluginInput,
  type TransactionService,
  type UpgradeExecutionState,
  type UpgradePlan,
  type UserPreferences,
  assertPathWithinRoot,
  atomicWriteFile,
  resolveDshHomeDir,
  resolveProfileControlFiles,
  resolveProfileDir,
  resolveUpdateHelperPaths,
  validateNpmPackageName,
  validateSafeIdentifier,
} from '../core/index.js';
import {
  type SpawnDetachedFn,
  createUpgradePlan,
  executeCliUpgrade,
  loadUpgradePlan,
  readExecutionState,
  runTransactionalPluginCoUpgrades,
} from './cliSupervisor.js';
import {
  checkPendingDesktopPlan,
  executeDesktopHandoff,
  resumePendingDesktopPlan,
} from './desktopHandoff.js';
import { type LockfileDeps, safeReadRegularFileUtf8, withLock } from './lockfile.js';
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
import { createSnapshot, getSnapshot, listSnapshots } from './snapshotStore.js';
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
const VALID_CHANNELS = new Set<DshReleaseChannel>(['latest', 'next', 'alpha', 'nightly', 'custom']);
const DEFAULT_PREFERENCES: UserPreferences = {
  pinnedPlugins: [],
};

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
        () =>
          restoreQuarantinedPlugins(dshHomeDir, profile, input, {
            now,
            upgradePlugin: async (record) => {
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
                    ...(record.availableUpgradeVersion
                      ? { targetVersion: record.availableUpgradeVersion }
                      : {}),
                  },
                ],
              });
              if (!upgradeResult.success) {
                throw new Error(
                  upgradeResult.error ?? `Failed to upgrade ${record.packageName} before restore.`,
                );
              }
            },
          }),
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
  };
}
