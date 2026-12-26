import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import semver from 'semver';
import {
  type HostEnvironmentInfo,
  type PendingDesktopPlan,
  type UpgradeExecutionState,
  type UpgradePlan,
  type UpgradeStepState,
  assertPathWithinRoot,
  atomicWriteFile,
  resolveUpdateHelperPaths,
  validateSafeIdentifier,
} from '../core/index.js';
import {
  createInitialSteps,
  runTransactionalPluginCoUpgrades,
  updateStepInList,
  writeExecutionState,
} from './cliSupervisor.js';
import { type LockfileDeps, withLock } from './lockfile.js';
import { quarantinePlugins } from './quarantineStore.js';
import { type CommandRunner, executeRollback } from './rollback.js';
import { createSnapshot } from './snapshotStore.js';
import { type WatchdogProbeOptions, runWatchdog } from './watchdog.js';

export interface ExecuteDesktopHandoffOptions extends LockfileDeps {
  readonly dshHomeDir: string;
  readonly plan: UpgradePlan;
  readonly env: HostEnvironmentInfo;
}

export interface ResumeDesktopPlanOptions extends LockfileDeps {
  readonly dshHomeDir: string;
  readonly currentDshVersion: string;
  readonly autoRollback?: boolean;
  readonly commandRunner?: CommandRunner;
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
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

function isValidPendingDesktopPlan(value: unknown): value is PendingDesktopPlan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.planId === 'string' &&
    typeof obj.snapshotId === 'string' &&
    typeof obj.createdAt === 'string' &&
    typeof obj.updatedAt === 'string' &&
    typeof obj.profile === 'string' &&
    typeof obj.fromDshVersion === 'string' &&
    typeof obj.targetDshVersion === 'string' &&
    Array.isArray(obj.coUpgradePlugins) &&
    Array.isArray(obj.quarantinedPlugins) &&
    typeof obj.status === 'string'
  );
}

/**
 * Reads `~/.dsh/update-helper/pending-plan.json` if present and valid.
 */
export async function checkPendingDesktopPlan(
  dshHomeDir: string,
): Promise<PendingDesktopPlan | null> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const filePath = assertPathWithinRoot(paths.rootDir, paths.pendingPlanFile);

  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return null;
    }
    throw error;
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
 * Determines whether the newly booted Desktop version satisfies the pending handoff plan:
 * - matches `targetDshVersion` exactly, OR
 * - has progressed past `fromDshVersion` in the intended direction (upgrade vs downgrade).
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
    return semver.gt(currentDshVersion, fromDshVersion);
  }
  if (semver.lt(targetDshVersion, fromDshVersion)) {
    return semver.lt(currentDshVersion, fromDshVersion);
  }
  return false;
}

/**
 * Pre-upgrade Electron Desktop handoff stage.
 * STRICTLY preserves code-signing boundaries: NEVER overwrites Electron app binaries!
 *
 * Step 1: Create `<100 KB` atomic control-plane snapshot.
 * Step 2: Pre-quarantine selected incompatible plugins (preserving all user config).
 * Step 3: Atomically write `~/.dsh/update-helper/pending-plan.json` and transition execution state
 *         to `awaiting-desktop-restart`, reminding the user to close active long connections and
 *         trigger the official DeepSeek Harness Desktop updater.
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

      // Step 3: Persist pending-plan.json for automatic first-boot continuation.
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
      await writePendingDesktopPlan(dshHomeDir, pendingPlan);

      const handoffGuidance = `Handoff ready for DeepSeek Harness Desktop v${plan.targetDshVersion}. Close active long connections (MCP/SSE/terminal sessions), then trigger the official Desktop updater to restart. Co-upgrades will resume automatically on first boot.`;

      steps = updateStepInList(steps, 'co-upgrade', {
        status: coUpgradePlugins.length > 0 ? 'waiting-user' : 'skipped',
        summary:
          coUpgradePlugins.length > 0
            ? `Queued ${coUpgradePlugins.length} plugin co-upgrade(s) for automatic first-boot resume.`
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
 * Inspects `pending-plan.json`; if the current Desktop version matches `targetDshVersion` (or has
 * progressed beyond `fromDshVersion`), executes queued `coUpgradePlugins` with the anti-`#15803`
 * guardrail, runs the post-upgrade watchdog, and cleans up `pending-plan.json`.
 */
export async function resumePendingDesktopPlan(
  options: ResumeDesktopPlanOptions,
): Promise<UpgradeExecutionState | null> {
  const { dshHomeDir, currentDshVersion } = options;
  const pending = await checkPendingDesktopPlan(dshHomeDir);
  if (!pending || pending.status === 'completed') {
    return null;
  }

  if (
    !hasDesktopVersionProgressed(
      currentDshVersion,
      pending.fromDshVersion,
      pending.targetDshVersion,
    )
  ) {
    // User restarted on the old Desktop version before installing the official update; keep pending plan.
    return null;
  }

  const now = options.now ?? (() => new Date());
  const autoRollback = options.autoRollback ?? true;
  const executionId = generateExecutionId(now());

  return withLock(
    {
      dshHomeDir,
      operation: 'desktop-resume',
      profile: pending.profile,
      isPidAlive: options.isPidAlive,
      now,
      sleep: options.sleep,
      currentPid: options.currentPid,
      hostname: options.hostname,
    },
    async () => {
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
          const rb = await executeRollback({
            dshHomeDir,
            profile: pending.profile,
            snapshotId: pending.snapshotId,
            restoreHostBinary: false, // NEVER touch signed Desktop binary!
            commandRunner: options.commandRunner,
            nodeExecPath: options.nodeExecPath,
            platform: options.platform,
            now,
            lockHeld: true,
          });
          if (rb.success) {
            await clearPendingDesktopPlan(dshHomeDir);
            await persist({
              phase: 'rolled-back',
              finishedAt: now().toISOString(),
              currentLogLine: `Desktop resume failed (${errorMessage}); rolled back control plane to snapshot ${pending.snapshotId}.`,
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

        const coResult = await runTransactionalPluginCoUpgrades({
          dshHomeDir,
          profile: pending.profile,
          actions: pending.coUpgradePlugins,
          distribution: 'electron-desktop',
          commandRunner: options.commandRunner,
          nodeExecPath: options.nodeExecPath,
          platform: options.platform,
          onLog: (line) => {
            state = { ...state, currentLogLine: line, updatedAt: now().toISOString() };
          },
        });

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

      // Step 5: Watchdog health probe.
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

      const wdResult = await runWatchdog({
        ...options.watchdogProbe,
        ...(options.isPidAlive && !options.watchdogProbe?.isPidAlive
          ? { isPidAlive: options.isPidAlive }
          : {}),
        ...(options.sleep && !options.watchdogProbe?.sleep ? { sleep: options.sleep } : {}),
        onLog: (line) => {
          state = { ...state, currentLogLine: line, updatedAt: now().toISOString() };
        },
      });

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

      // All green: remove pending-plan.json so future startups don't re-run.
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
