import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import semver from 'semver';
import {
  type CancelPendingDesktopHandoffResult,
  type HostEnvironmentInfo,
  type PendingDesktopPlan,
  type UpgradeExecutionState,
  type UpgradePlan,
  type UpgradePlanPluginAction,
  type UpgradeStepState,
  assertPathWithinRoot,
  atomicWriteFile,
  resolveUpdateHelperPaths,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/index.js';
import {
  type CoUpgradeResult,
  MAX_PLAN_STATE_FILE_BYTES,
  createInitialSteps,
  loadUpgradePlan,
  readExecutionState,
  runTransactionalPluginCoUpgrades,
  updateStepInList,
  validatePlanAction,
  writeExecutionState,
} from './cliSupervisor.js';
import { type LockfileDeps, safeReadRegularFileUtf8, withLock } from './lockfile.js';
import { quarantinePlugins, restoreQuarantinedPlugins } from './quarantineStore.js';
import { type CommandRunner, TransactionServiceError, executeRollback } from './rollback.js';
import { createSnapshot } from './snapshotStore.js';
import { type WatchdogProbeOptions, runWatchdog } from './watchdog.js';

export const DEFAULT_PENDING_PLAN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const VALID_PENDING_STATUSES = new Set<PendingDesktopPlan['status']>([
  'awaiting-desktop-restart',
  'resuming',
  'completed',
  'failed',
]);

export interface ExecuteDesktopHandoffOptions extends LockfileDeps {
  readonly dshHomeDir: string;
  readonly plan: UpgradePlan;
  readonly env: HostEnvironmentInfo;
}

export interface ResumeDesktopPlanOptions extends LockfileDeps {
  readonly dshHomeDir: string;
  readonly currentDshVersion: string;
  readonly autoRollback?: boolean;
  /** Maximum age in ms before a pending plan expires (defaults to 7 days). */
  readonly maxAgeMs?: number;
  readonly commandRunner?: CommandRunner;
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly isElectronRuntime?: boolean;
  readonly watchdogProbe?: WatchdogProbeOptions;
}

function generateExecutionId(date: Date): string {
  const stamp = date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\./g, '')
    .replace(/[^a-zA-Z0-9]/g, '');
  return validateSafeIdentifier(`exec-${stamp}-${randomBytes(4).toString('hex')}`, 'executionId');
}

/**
 * [P1-8]: Strictly validates `pending-plan.json` fields with core validators.
 */
function isValidPendingDesktopPlan(value: unknown): value is PendingDesktopPlan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.planId !== 'string' ||
    typeof obj.snapshotId !== 'string' ||
    typeof obj.createdAt !== 'string' ||
    typeof obj.updatedAt !== 'string' ||
    typeof obj.profile !== 'string' ||
    typeof obj.fromDshVersion !== 'string' ||
    typeof obj.targetDshVersion !== 'string' ||
    !Array.isArray(obj.coUpgradePlugins) ||
    !Array.isArray(obj.quarantinedPlugins) ||
    typeof obj.status !== 'string' ||
    !VALID_PENDING_STATUSES.has(obj.status as PendingDesktopPlan['status'])
  ) {
    return false;
  }
  try {
    validateSafeIdentifier(obj.planId, 'planId');
    validateSafeIdentifier(obj.snapshotId, 'snapshotId');
    validateSafeIdentifier(obj.profile, 'profile');
    validateSemverVersion(obj.targetDshVersion);
    for (const q of obj.quarantinedPlugins) {
      if (typeof q !== 'string') return false;
      validateNpmPackageName(q);
    }
    for (const action of obj.coUpgradePlugins) {
      if (!action || typeof action !== 'object' || Array.isArray(action)) return false;
      const validated = validatePlanAction(action as UpgradePlanPluginAction);
      if (validated.action !== 'co-upgrade') return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * [P1-8]: Reads and validates `~/.dsh/update-helper/pending-plan.json` via bounded regular-file read.
 */
export async function checkPendingDesktopPlan(
  dshHomeDir: string,
): Promise<PendingDesktopPlan | null> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const filePath = assertPathWithinRoot(paths.rootDir, paths.pendingPlanFile);

  const raw = await safeReadRegularFileUtf8(filePath, {
    maxBytes: MAX_PLAN_STATE_FILE_BYTES,
    allowMissing: true,
  });
  if (raw === null) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isValidPendingDesktopPlan(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function writePendingDesktopPlan(
  dshHomeDir: string,
  plan: PendingDesktopPlan,
): Promise<void> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const filePath = assertPathWithinRoot(paths.rootDir, paths.pendingPlanFile);
  await atomicWriteFile(filePath, `${JSON.stringify(plan, null, 2)}\n`, {
    dirMode: 0o700,
    fileMode: 0o600,
  });
}

async function clearPendingDesktopPlan(dshHomeDir: string): Promise<void> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const filePath = assertPathWithinRoot(paths.rootDir, paths.pendingPlanFile);
  await fs.promises.unlink(filePath).catch(() => undefined);
}

/**
 * [P1-10]: Determines whether the newly booted Desktop version reached or surpassed the target:
 * - Upgrade (`target > from`): requires `semver.gte(current, target)` (prevents intermediate patch
 *   releases like `0.3.3` from prematurely triggering a `0.4.0` resume!).
 * - Downgrade (`target < from`): requires `semver.lte(current, target)`.
 */
export function hasDesktopVersionProgressed(
  currentDshVersion: string,
  fromDshVersion: string,
  targetDshVersion: string,
): boolean {
  if (currentDshVersion === targetDshVersion) {
    return true;
  }
  if (
    !semver.valid(currentDshVersion) ||
    !semver.valid(fromDshVersion) ||
    !semver.valid(targetDshVersion)
  ) {
    return false;
  }
  if (semver.gt(targetDshVersion, fromDshVersion)) {
    return semver.gte(currentDshVersion, targetDshVersion);
  }
  if (semver.lt(targetDshVersion, fromDshVersion)) {
    return semver.lte(currentDshVersion, targetDshVersion);
  }
  return false;
}

function isPendingPlanExpired(
  pending: PendingDesktopPlan,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    return false;
  }
  const createdMs = Date.parse(pending.createdAt);
  if (Number.isNaN(createdMs)) {
    return true;
  }
  return nowMs - createdMs > maxAgeMs;
}

/**
 * Pre-upgrade Electron Desktop handoff stage.
 * STRICTLY preserves code-signing boundaries: NEVER overwrites Electron app binaries!
 */
export async function executeDesktopHandoff(
  options: ExecuteDesktopHandoffOptions,
): Promise<UpgradeExecutionState> {
  const { dshHomeDir, plan, env } = options;
  const now = options.now ?? (() => new Date());
  const executionId = generateExecutionId(now());

  return withLock(
    {
      dshHomeDir,
      operation: 'desktop-handoff',
      profile: plan.profile,
      isPidAlive: options.isPidAlive,
      now,
      sleep: options.sleep,
      currentPid: options.currentPid,
      hostname: options.hostname,
    },
    async () => {
      let steps: UpgradeStepState[] = createInitialSteps();
      const startedAt = now().toISOString();

      let state: UpgradeExecutionState = {
        executionId,
        planId: plan.planId,
        track: 'electron-desktop',
        profile: plan.profile,
        fromDshVersion: plan.fromDshVersion,
        targetDshVersion: plan.targetDshVersion,
        phase: 'running',
        progressPercent: 10,
        steps,
        currentLogLine: `Preparing Electron Desktop handoff for v${plan.targetDshVersion} (signed binary will NOT be modified).`,
        startedAt,
        updatedAt: startedAt,
      };

      const persist = async (patch: Partial<UpgradeExecutionState>) => {
        state = {
          ...state,
          ...patch,
          steps,
          updatedAt: now().toISOString(),
        };
        await writeExecutionState(dshHomeDir, state);
      };

      await persist({});

      // Step 1: Atomic snapshot (mandatory safety net for Desktop handoff).
      const snapStart = now();
      steps = updateStepInList(steps, 'snapshot', {
        status: 'running',
        startedAt: snapStart.toISOString(),
      });
      await persist({
        currentStepId: 'snapshot',
        progressPercent: 20,
        currentLogLine: 'Step 1/5: Creating atomic control-plane snapshot before Desktop update...',
      });

      let snapshotId: string;
      try {
        const manifest = await createSnapshot({
          dshHomeDir,
          profile: plan.profile,
          trigger: 'auto-upgrade',
          dshVersion: plan.fromDshVersion,
          targetDshVersion: plan.targetDshVersion,
          distribution: 'electron-desktop',
          nodeVersion: env.nodeRuntime.version,
          note: `Pre-handoff Desktop snapshot for plan ${plan.planId}`,
          now,
        });
        snapshotId = manifest.snapshotId;
        const snapEnd = now();
        steps = updateStepInList(steps, 'snapshot', {
          status: 'completed',
          finishedAt: snapEnd.toISOString(),
          durationMs: Math.max(0, snapEnd.getTime() - snapStart.getTime()),
          summary: `Created snapshot ${manifest.snapshotId} (${manifest.files.length} files, ${manifest.totalSizeBytes} bytes).`,
        });
        await persist({
          snapshotId,
          progressPercent: 35,
          currentLogLine: `Step 1/5 completed: snapshot ${manifest.snapshotId}.`,
        });
      } catch (snapError) {
        const msg = snapError instanceof Error ? snapError.message : String(snapError);
        steps = updateStepInList(steps, 'snapshot', {
          status: 'failed',
          finishedAt: now().toISOString(),
          error: msg,
        });
        await persist({
          phase: 'failed',
          finishedAt: now().toISOString(),
          currentLogLine: `Desktop handoff aborted: snapshot failed (${msg}).`,
          error: msg,
        });
        return state;
      }

      // Step 2: Pre-quarantine incompatible plugins.
      const quarantineActions = plan.actions.filter((a) => a.action === 'quarantine');
      const quarantinedPlugins: string[] = [];
      const qStart = now();
      if (quarantineActions.length > 0) {
        steps = updateStepInList(steps, 'quarantine', {
          status: 'running',
          startedAt: qStart.toISOString(),
        });
        await persist({
          currentStepId: 'quarantine',
          progressPercent: 45,
          currentLogLine: `Step 2/5: Pre-quarantining ${quarantineActions.length} incompatible plugin(s)...`,
        });

        try {
          const records = await quarantinePlugins(
            dshHomeDir,
            plan.profile,
            quarantineActions.map((a) => ({
              id: a.id,
              packageName: a.packageName,
              previousVersion: a.currentVersion,
              previousEnabled: true,
              reason:
                a.reason ?? `Pre-quarantined before Desktop upgrade to v${plan.targetDshVersion}`,
              targetDshVersion: plan.targetDshVersion,
              snapshotId,
            })),
            { now },
          );
          for (const rec of records) {
            quarantinedPlugins.push(rec.packageName);
          }
          const qEnd = now();
          steps = updateStepInList(steps, 'quarantine', {
            status: 'completed',
            finishedAt: qEnd.toISOString(),
            durationMs: Math.max(0, qEnd.getTime() - qStart.getTime()),
            summary: `Pre-quarantined ${quarantinedPlugins.length} plugin(s).`,
          });
        } catch (qError) {
          const msg = qError instanceof Error ? qError.message : String(qError);
          steps = updateStepInList(steps, 'quarantine', {
            status: 'failed',
            finishedAt: now().toISOString(),
            error: msg,
          });
          // Roll back any partial quarantine edits cleanly to snapshotId.
          await executeRollback({
            dshHomeDir,
            profile: plan.profile,
            snapshotId,
            restoreHostBinary: false,
            restoreDependencies: false,
            skipPreRollbackSnapshot: true,
            currentDistribution: 'electron-desktop',
            canSelfUpgradeHostBinary: false,
            now,
            lockHeld: true,
          }).catch(() => undefined);
          await persist({
            phase: 'failed',
            finishedAt: now().toISOString(),
            currentLogLine: `Pre-quarantine failed: ${msg}`,
            error: msg,
          });
          return state;
        }
      } else {
        steps = updateStepInList(steps, 'quarantine', {
          status: 'skipped',
          summary: 'No plugins required pre-quarantine.',
        });
      }

      // Step 3: [P2-6]: Wrap `writePendingDesktopPlan` so failure rolls back pre-quarantine cleanly.
      const coUpgradePlugins = plan.actions.filter((a) => a.action === 'co-upgrade');
      const handoffTimestamp = now().toISOString();
      const pendingPlan: PendingDesktopPlan = {
        planId: plan.planId,
        snapshotId,
        createdAt: handoffTimestamp,
        updatedAt: handoffTimestamp,
        profile: plan.profile,
        fromDshVersion: plan.fromDshVersion,
        targetDshVersion: plan.targetDshVersion,
        coUpgradePlugins,
        quarantinedPlugins,
        status: 'awaiting-desktop-restart',
      };

      try {
        await writePendingDesktopPlan(dshHomeDir, pendingPlan);
      } catch (writeErr) {
        const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
        await executeRollback({
          dshHomeDir,
          profile: plan.profile,
          snapshotId,
          restoreHostBinary: false,
          restoreDependencies: false,
          skipPreRollbackSnapshot: true,
          currentDistribution: 'electron-desktop',
          canSelfUpgradeHostBinary: false,
          now,
          lockHeld: true,
        }).catch(() => undefined);
        await persist({
          phase: 'failed',
          finishedAt: now().toISOString(),
          currentLogLine: `Failed to persist pending-plan.json (${msg}); rolled back pre-quarantine.`,
          error: msg,
        });
        return state;
      }

      const handoffGuidance = `Handoff ready for DeepSeek Harness Desktop v${plan.targetDshVersion}. Close active long connections (MCP/SSE/terminal sessions), then trigger the official Desktop updater to restart. Co-upgrades will resume automatically on first boot.`;

      steps = updateStepInList(steps, 'co-upgrade', {
        status: coUpgradePlugins.length > 0 ? 'pending' : 'skipped',
        summary:
          coUpgradePlugins.length > 0
            ? `Queued ${coUpgradePlugins.length} plugin co-upgrade(s) for automatic first-boot resume (no manual action needed).`
            : 'No plugin co-upgrades queued.',
      });
      steps = updateStepInList(steps, 'host-upgrade', {
        status: 'waiting-user',
        summary: handoffGuidance,
      });

      await persist({
        phase: 'awaiting-desktop-restart',
        currentStepId: 'host-upgrade',
        progressPercent: 55,
        currentLogLine: handoffGuidance,
      });

      return state;
    },
  );
}

/**
 * First-boot continuation after an Electron Desktop update.
 * - [P0-8]: Stops infinite crash loops (`completed`/`failed` => `null`; stranded `resuming` => mark `failed`).
 * - [P0-9]: Wraps all external steps & rollback in `try/catch` to guarantee terminal state persistence.
 * - [P1-9]: Re-reads `pending-plan.json` INSIDE `withLock` to prevent concurrent replay.
 * - [P1-10]: Enforces `semver.gte`/`lte` against `targetDshVersion` and 7-day TTL.
 * - [P2-6]: Honors the original `UpgradePlan.autoRollback` when `options.autoRollback` is omitted.
 */
export async function resumePendingDesktopPlan(
  options: ResumeDesktopPlanOptions,
): Promise<UpgradeExecutionState | null> {
  const { dshHomeDir, currentDshVersion } = options;
  const now = options.now ?? (() => new Date());
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_PENDING_PLAN_TTL_MS;

  // Quick unlocked pre-check to avoid taking the lock on normal startups without a pending plan.
  const prePending = await checkPendingDesktopPlan(dshHomeDir);
  if (!prePending || prePending.status === 'completed' || prePending.status === 'failed') {
    return null;
  }

  return withLock(
    {
      dshHomeDir,
      operation: 'desktop-resume',
      profile: prePending.profile,
      isPidAlive: options.isPidAlive,
      now,
      sleep: options.sleep,
      currentPid: options.currentPid,
      hostname: options.hostname,
    },
    async () => {
      // [P1-9]: Re-read pending-plan.json AFTER acquiring the lock!
      const pending = await checkPendingDesktopPlan(dshHomeDir);
      if (!pending || pending.status === 'completed' || pending.status === 'failed') {
        return null;
      }

      // [P1-10]: Expire stale pending plans older than TTL (default 7 days).
      if (isPendingPlanExpired(pending, now().getTime(), maxAgeMs)) {
        const expiredMsg = `Pending Desktop plan "${pending.planId}" expired (createdAt=${pending.createdAt}, ttl=${maxAgeMs}ms); marked failed.`;
        await writePendingDesktopPlan(dshHomeDir, {
          ...pending,
          status: 'failed',
          updatedAt: now().toISOString(),
        });
        const expiredState: UpgradeExecutionState = {
          executionId: generateExecutionId(now()),
          planId: pending.planId,
          track: 'electron-desktop',
          profile: pending.profile,
          fromDshVersion: pending.fromDshVersion,
          targetDshVersion: pending.targetDshVersion,
          phase: 'failed',
          progressPercent: 100,
          snapshotId: pending.snapshotId,
          steps: createInitialSteps(),
          currentLogLine: expiredMsg,
          startedAt: now().toISOString(),
          updatedAt: now().toISOString(),
          finishedAt: now().toISOString(),
          error: expiredMsg,
        };
        await writeExecutionState(dshHomeDir, expiredState);
        return expiredState;
      }

      // [P0-8]: Detect stranded `'resuming'` from a prior mid-resume crash; mark `failed` instead of looping forever!
      if (pending.status === 'resuming') {
        const strandedMsg = `Previous Desktop resume attempt for plan "${pending.planId}" crashed while resuming; refusing to loop automatically. Run \`dsh-update-helper rollback ${pending.snapshotId}\` or \`dsh-update-helper doctor --fix\`.`;
        await writePendingDesktopPlan(dshHomeDir, {
          ...pending,
          status: 'failed',
          updatedAt: now().toISOString(),
        });
        const strandedState: UpgradeExecutionState = {
          executionId: generateExecutionId(now()),
          planId: pending.planId,
          track: 'electron-desktop',
          profile: pending.profile,
          fromDshVersion: pending.fromDshVersion,
          targetDshVersion: pending.targetDshVersion,
          phase: 'failed',
          progressPercent: 100,
          snapshotId: pending.snapshotId,
          steps: createInitialSteps(),
          currentLogLine: strandedMsg,
          startedAt: now().toISOString(),
          updatedAt: now().toISOString(),
          finishedAt: now().toISOString(),
          error: strandedMsg,
        };
        await writeExecutionState(dshHomeDir, strandedState);
        return strandedState;
      }

      if (
        !hasDesktopVersionProgressed(
          currentDshVersion,
          pending.fromDshVersion,
          pending.targetDshVersion,
        )
      ) {
        return null;
      }

      // [P2-6]: Honor original UpgradePlan's `autoRollback` setting when not explicitly overridden.
      let autoRollback = options.autoRollback;
      if (autoRollback === undefined) {
        const originalPlan = await loadUpgradePlan(dshHomeDir, pending.planId).catch(() => null);
        autoRollback = originalPlan?.autoRollback ?? true;
      }

      const executionId = generateExecutionId(now());

      await writePendingDesktopPlan(dshHomeDir, {
        ...pending,
        status: 'resuming',
        updatedAt: now().toISOString(),
      });

      let steps: UpgradeStepState[] = [
        {
          id: 'snapshot',
          title: 'Create atomic control-plane snapshot',
          status: 'completed',
          summary: `Verified pre-handoff snapshot ${pending.snapshotId}.`,
        },
        {
          id: 'quarantine',
          title: 'Quarantine incompatible plugins',
          status: pending.quarantinedPlugins.length > 0 ? 'completed' : 'skipped',
          summary:
            pending.quarantinedPlugins.length > 0
              ? `Pre-quarantined ${pending.quarantinedPlugins.length} plugin(s).`
              : 'No plugins required quarantine.',
        },
        {
          id: 'co-upgrade',
          title: 'Co-upgrade compatible plugin updates',
          status: pending.coUpgradePlugins.length > 0 ? 'pending' : 'skipped',
        },
        {
          id: 'host-upgrade',
          title: 'Upgrade DeepSeek Harness host',
          status: 'completed',
          summary: `Official Desktop updated to v${currentDshVersion}.`,
        },
        {
          id: 'watchdog',
          title: 'Post-upgrade health verification',
          status: 'pending',
        },
      ];

      const startedAt = now().toISOString();
      let state: UpgradeExecutionState = {
        executionId,
        planId: pending.planId,
        track: 'electron-desktop',
        profile: pending.profile,
        fromDshVersion: pending.fromDshVersion,
        targetDshVersion: pending.targetDshVersion,
        phase: 'running',
        progressPercent: 65,
        snapshotId: pending.snapshotId,
        currentStepId: 'co-upgrade',
        steps,
        currentLogLine: `Detected Desktop v${currentDshVersion}; resuming pending plan ${pending.planId}...`,
        startedAt,
        updatedAt: startedAt,
      };

      const persist = async (patch: Partial<UpgradeExecutionState>) => {
        state = {
          ...state,
          ...patch,
          steps,
          updatedAt: now().toISOString(),
        };
        await writeExecutionState(dshHomeDir, state);
      };

      await persist({});

      const handleResumeFailure = async (
        failedStep: 'co-upgrade' | 'watchdog',
        errorMessage: string,
        failedPlugins?: readonly string[],
      ): Promise<UpgradeExecutionState> => {
        steps = updateStepInList(steps, failedStep, {
          status: 'failed',
          finishedAt: now().toISOString(),
          error: errorMessage,
        });

        if (autoRollback) {
          try {
            const rb = await executeRollback({
              dshHomeDir,
              profile: pending.profile,
              snapshotId: pending.snapshotId,
              restoreHostBinary: false, // NEVER touch signed Desktop binary!
              preserveQuarantine: true, // [P0-3]: Keep incompatible plugins quarantined on upgraded Desktop!
              preservedQuarantinePackageNames: pending.quarantinedPlugins, // [P2-1]: Fallback isolation list
              currentDistribution: 'electron-desktop',
              canSelfUpgradeHostBinary: false,
              commandRunner: options.commandRunner,
              nodeExecPath: options.nodeExecPath,
              platform: options.platform,
              isElectronRuntime: options.isElectronRuntime,
              now,
              lockHeld: true,
            });
            if (rb.success) {
              await clearPendingDesktopPlan(dshHomeDir);
              const quarantineNote =
                pending.quarantinedPlugins.length > 0
                  ? ` Preserved quarantine for ${pending.quarantinedPlugins.length} incompatible plugin(s): ${pending.quarantinedPlugins.join(', ')}.`
                  : '';
              await persist({
                phase: 'rolled-back',
                finishedAt: now().toISOString(),
                currentLogLine: `Desktop resume failed (${errorMessage}); rolled back failed co-upgrade changes to snapshot ${pending.snapshotId}.${quarantineNote}`,
                ...(failedPlugins ? { failedPlugins } : {}),
                error: errorMessage,
              });
              return state;
            }
            const combined = `${errorMessage} | Rollback failed: ${rb.error ?? 'unknown error'}`;
            await writePendingDesktopPlan(dshHomeDir, {
              ...pending,
              status: 'failed',
              updatedAt: now().toISOString(),
            });
            await persist({
              phase: 'failed',
              finishedAt: now().toISOString(),
              currentLogLine: combined,
              ...(failedPlugins ? { failedPlugins } : {}),
              error: combined,
            });
            return state;
          } catch (rbErr) {
            const combined = `${errorMessage} | Rollback threw: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`;
            await writePendingDesktopPlan(dshHomeDir, {
              ...pending,
              status: 'failed',
              updatedAt: now().toISOString(),
            });
            await persist({
              phase: 'failed',
              finishedAt: now().toISOString(),
              currentLogLine: combined,
              ...(failedPlugins ? { failedPlugins } : {}),
              error: combined,
            });
            return state;
          }
        }

        await writePendingDesktopPlan(dshHomeDir, {
          ...pending,
          status: 'failed',
          updatedAt: now().toISOString(),
        });
        await persist({
          phase: 'failed',
          finishedAt: now().toISOString(),
          currentLogLine: errorMessage,
          ...(failedPlugins ? { failedPlugins } : {}),
          error: errorMessage,
        });
        return state;
      };

      // Step 3: Execute queued co-upgrades with anti-#15803 manifest restoration.
      if (pending.coUpgradePlugins.length > 0) {
        const coStart = now();
        steps = updateStepInList(steps, 'co-upgrade', {
          status: 'running',
          startedAt: coStart.toISOString(),
        });
        await persist({
          currentStepId: 'co-upgrade',
          progressPercent: 75,
          currentLogLine: `Resuming ${pending.coUpgradePlugins.length} queued plugin co-upgrade(s)...`,
        });

        let coResult: CoUpgradeResult;
        try {
          coResult = await runTransactionalPluginCoUpgrades({
            dshHomeDir,
            profile: pending.profile,
            actions: pending.coUpgradePlugins,
            distribution: 'electron-desktop',
            commandRunner: options.commandRunner,
            nodeExecPath: options.nodeExecPath,
            platform: options.platform,
            isElectronRuntime: options.isElectronRuntime,
            onLog: (line) => {
              state = { ...state, currentLogLine: line, updatedAt: now().toISOString() };
            },
          });
        } catch (coErr) {
          return handleResumeFailure(
            'co-upgrade',
            `Desktop plugin co-upgrade threw: ${coErr instanceof Error ? coErr.message : String(coErr)}`,
            pending.coUpgradePlugins.map((a) => a.packageName),
          );
        }

        if (!coResult.success) {
          return handleResumeFailure(
            'co-upgrade',
            coResult.error ?? 'Desktop plugin co-upgrade failed.',
            coResult.failedPlugins,
          );
        }

        const coEnd = now();
        steps = updateStepInList(steps, 'co-upgrade', {
          status: 'completed',
          finishedAt: coEnd.toISOString(),
          durationMs: Math.max(0, coEnd.getTime() - coStart.getTime()),
          summary: `Co-upgraded ${coResult.updatedPlugins.length} plugin(s).`,
        });
      }

      // Step 5: Watchdog health probe (wrapped in try/catch per [P0-9]).
      const wdStart = now();
      steps = updateStepInList(steps, 'watchdog', {
        status: 'running',
        startedAt: wdStart.toISOString(),
      });
      await persist({
        currentStepId: 'watchdog',
        progressPercent: 90,
        currentLogLine: 'Running post-boot Desktop health verification...',
      });

      const ignoredPluginIds = [
        ...(options.watchdogProbe?.ignoredPluginIds ?? []),
        ...pending.quarantinedPlugins,
      ];

      let wdResult: Awaited<ReturnType<typeof runWatchdog>>;
      try {
        wdResult = await runWatchdog({
          ...options.watchdogProbe,
          ignoredPluginIds,
          ...(options.isPidAlive && !options.watchdogProbe?.isPidAlive
            ? { isPidAlive: options.isPidAlive }
            : {}),
          ...(options.sleep && !options.watchdogProbe?.sleep ? { sleep: options.sleep } : {}),
          onLog: (line) => {
            state = { ...state, currentLogLine: line, updatedAt: now().toISOString() };
          },
        });
      } catch (wdErr) {
        return handleResumeFailure(
          'watchdog',
          `Post-boot watchdog threw: ${wdErr instanceof Error ? wdErr.message : String(wdErr)}`,
        );
      }

      if (!wdResult.healthy) {
        return handleResumeFailure(
          'watchdog',
          wdResult.detail,
          wdResult.failedPlugins.length > 0 ? wdResult.failedPlugins : undefined,
        );
      }

      const wdEnd = now();
      steps = updateStepInList(steps, 'watchdog', {
        status: 'completed',
        finishedAt: wdEnd.toISOString(),
        durationMs: Math.max(0, wdEnd.getTime() - wdStart.getTime()),
        summary: wdResult.detail,
      });

      await clearPendingDesktopPlan(dshHomeDir);
      await persist({
        phase: 'committed',
        progressPercent: 100,
        finishedAt: wdEnd.toISOString(),
        currentLogLine: `Desktop upgrade to v${currentDshVersion} completed and verified.`,
      });

      return state;
    },
  );
}

export interface CancelPendingDesktopHandoffOptions extends LockfileDeps {
  readonly dshHomeDir: string;
  readonly profile?: string;
}

/**
 * [P0-6]: Cancels an active `awaiting-desktop-restart` Desktop handoff plan, rolls back its
 * pre-handoff control-plane snapshot (restoring pre-quarantined plugins), clears
 * `pending-plan.json`, and converges active `execution-state.json` to terminal `rolled-back`.
 */
export async function cancelPendingDesktopHandoff(
  options: CancelPendingDesktopHandoffOptions,
): Promise<CancelPendingDesktopHandoffResult> {
  const { dshHomeDir } = options;
  const now = options.now ?? (() => new Date());
  const requestedProfile =
    options.profile !== undefined ? validateSafeIdentifier(options.profile, 'profile') : undefined;

  const prePending = await checkPendingDesktopPlan(dshHomeDir);
  if (!prePending || (requestedProfile !== undefined && prePending.profile !== requestedProfile)) {
    throw new TransactionServiceError(
      'PENDING_PLAN_NOT_FOUND',
      requestedProfile
        ? `No pending Desktop handoff plan found for profile "${requestedProfile}".`
        : 'No pending Desktop handoff plan found.',
    );
  }

  return withLock(
    {
      dshHomeDir,
      operation: 'cancel-desktop-handoff',
      profile: prePending.profile,
      isPidAlive: options.isPidAlive,
      now,
      sleep: options.sleep,
      currentPid: options.currentPid,
      hostname: options.hostname,
    },
    async () => {
      const pending = await checkPendingDesktopPlan(dshHomeDir);
      if (!pending || (requestedProfile !== undefined && pending.profile !== requestedProfile)) {
        throw new TransactionServiceError(
          'PENDING_PLAN_NOT_FOUND',
          requestedProfile
            ? `No pending Desktop handoff plan found for profile "${requestedProfile}".`
            : 'No pending Desktop handoff plan found.',
        );
      }

      if (pending.status !== 'awaiting-desktop-restart') {
        throw new TransactionServiceError(
          'PENDING_PLAN_NOT_CANCELLABLE',
          `Pending Desktop plan "${pending.planId}" is in status "${pending.status}" and cannot be cancelled.`,
        );
      }

      const warnings: string[] = [];
      let restoredFromSnapshot = false;
      const restoredPlugins: string[] = [];

      const rb = await executeRollback({
        dshHomeDir,
        profile: pending.profile,
        snapshotId: pending.snapshotId,
        restoreHostBinary: false,
        restoreDependencies: false,
        skipPreRollbackSnapshot: true,
        currentDistribution: 'electron-desktop',
        canSelfUpgradeHostBinary: false,
        now,
        lockHeld: true,
      });

      if (rb.success) {
        restoredFromSnapshot = true;
        restoredPlugins.push(...rb.restoredPlugins);
        warnings.push(...rb.warnings);
      } else {
        warnings.push(
          rb.error ?? `Unable to restore pre-handoff snapshot "${pending.snapshotId}".`,
        );
        if (pending.quarantinedPlugins.length > 0) {
          const fallbackRestore = await restoreQuarantinedPlugins(
            dshHomeDir,
            pending.profile,
            { packageNames: pending.quarantinedPlugins },
            { now },
          );
          restoredPlugins.push(...fallbackRestore.restored);
          for (const fail of fallbackRestore.failed) {
            warnings.push(`Failed to unquarantine ${fail.packageName}: ${fail.error}`);
          }
        }
      }

      await clearPendingDesktopPlan(dshHomeDir);

      const nowIso = now().toISOString();
      const currentExec = await readExecutionState(dshHomeDir);
      if (
        currentExec &&
        currentExec.profile === pending.profile &&
        (currentExec.planId === pending.planId || currentExec.phase === 'awaiting-desktop-restart')
      ) {
        await writeExecutionState(dshHomeDir, {
          ...currentExec,
          phase: 'rolled-back',
          progressPercent: 100,
          updatedAt: nowIso,
          finishedAt: nowIso,
          currentLogLine: `Cancelled pending Desktop handoff plan "${pending.planId}" and restored pre-handoff control plane.`,
        });
      }

      return {
        cancelled: true,
        planId: pending.planId,
        profile: pending.profile,
        snapshotId: pending.snapshotId,
        restoredFromSnapshot,
        restoredPlugins,
        warnings,
      };
    },
  );
}
