import fs from 'node:fs';
import {
  type ApplyPlanInput,
  type CreatePlanInput,
  type CreateSnapshotOptions,
  type DoctorReport,
  type DshPluginInventoryLike,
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
import { type LockfileDeps, withLock } from './lockfile.js';
import {
  listQuarantined,
  removeQuarantineRecord,
  restoreQuarantinedPlugins,
} from './quarantineStore.js';
import { type CommandRunner, enterSafeMode, executeRollback, runDoctor } from './rollback.js';
import { createSnapshot, getSnapshot, listSnapshots } from './snapshotStore.js';
import type { WatchdogProbeOptions } from './watchdog.js';
import { patchCordisPatchFile } from './yamlPatcher.js';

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

async function readPreferencesFile(dshHomeDir: string): Promise<UserPreferences> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const prefPath = assertPathWithinRoot(paths.rootDir, paths.preferencesFile);

  let raw: string;
  try {
    raw = await fs.promises.readFile(prefPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return DEFAULT_PREFERENCES;
    }
    throw error;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    const pinnedPlugins = Array.isArray(parsed.pinnedPlugins)
      ? parsed.pinnedPlugins.filter((item): item is string => typeof item === 'string')
      : [];
    return {
      pinnedPlugins,
      ...(Array.isArray(parsed.trackedPlugins)
        ? {
            trackedPlugins: parsed.trackedPlugins.filter(
              (item): item is string => typeof item === 'string',
            ),
          }
        : {}),
      ...(parsed.preferredChannel ? { preferredChannel: parsed.preferredChannel } : {}),
      ...(typeof parsed.lastCheckedAt === 'string' ? { lastCheckedAt: parsed.lastCheckedAt } : {}),
      ...(typeof parsed.lastKnownLatestVersion === 'string'
        ? { lastKnownLatestVersion: parsed.lastKnownLatestVersion }
        : {}),
    };
  } catch {
    return DEFAULT_PREFERENCES;
  }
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
    const targetProfile =
      profile !== undefined ? validateSafeIdentifier(profile, 'profile') : defaultProfile;
    if (options.getEnvironment) {
      return await options.getEnvironment(targetProfile);
    }
    return buildFallbackEnvironment(
      dshHomeDir,
      targetProfile,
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
      const plan = await loadUpgradePlan(dshHomeDir, input.planId);
      if (!plan) {
        throw new Error(`Upgrade plan "${input.planId}" not found.`);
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
        restartHost: options.restartHost,
        watchdogProbe: resolveWatchdogProbe(),
        ...lockDeps,
      });
    },

    async getExecutionState(): Promise<UpgradeExecutionState | null> {
      return readExecutionState(dshHomeDir);
    },

    async rollback(input: RollbackInput): Promise<RollbackResult> {
      const env = await resolveEnv(input.profile);
      const profile = validateSafeIdentifier(input.profile ?? env.activeProfile, 'profile');
      return executeRollback({
        dshHomeDir,
        profile,
        snapshotId: input.snapshotId,
        restoreHostBinary: input.restoreHostBinary,
        commandRunner: options.commandRunner,
        nodeExecPath: options.nodeExecPath,
        platform: options.platform,
        ...lockDeps,
      });
    },

    async listQuarantined(listOptions?: {
      readonly profile?: string;
    }): Promise<readonly QuarantineRecord[]> {
      const profile = validateSafeIdentifier(listOptions?.profile ?? defaultProfile, 'profile');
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
                nodeExecPath: options.nodeExecPath,
                platform: options.platform,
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
      const profile = validateSafeIdentifier(input.profile ?? defaultProfile, 'profile');

      return withLock(
        {
          dshHomeDir,
          operation: 'toggle-plugin',
          profile,
          ...lockDeps,
        },
        async () => {
          const quarantined = await listQuarantined(dshHomeDir, profile);
          const isQuarantined = quarantined.some((rec) => rec.packageName === safePkg);

          if (input.enabled && isQuarantined) {
            if (!input.forceEnableQuarantined) {
              throw new Error(
                `Plugin "${safePkg}" is currently quarantined in profile "${profile}". Pass forceEnableQuarantined: true or use restoreQuarantined().`,
              );
            }
            await removeQuarantineRecord(dshHomeDir, profile, safePkg, { now });
          }

          const controlFiles = resolveProfileControlFiles(dshHomeDir, profile);
          await patchCordisPatchFile(dshHomeDir, controlFiles.cordisPatch, [
            { packageName: safePkg, enabled: input.enabled },
          ]);
          return { packageName: safePkg, enabled: input.enabled };
        },
      );
    },

    async setPluginPinned(
      input: SetPluginPinnedInput,
    ): Promise<{ readonly packageName: string; readonly pinned: boolean }> {
      const safePkg = validateNpmPackageName(input.packageName);
      return withLock(
        {
          dshHomeDir,
          operation: 'set-pin',
          profile: defaultProfile,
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
      const profile = validateSafeIdentifier(doctorOptions?.profile ?? defaultProfile, 'profile');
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
      if (!pending) {
        return null;
      }
      const env = await resolveEnv(pending.profile);
      return resumePendingDesktopPlan({
        dshHomeDir,
        currentDshVersion: env.dshVersion,
        autoRollback: true,
        commandRunner: options.commandRunner,
        nodeExecPath: options.nodeExecPath,
        platform: options.platform,
        watchdogProbe: resolveWatchdogProbe(),
        ...lockDeps,
      });
    },
  };
}
