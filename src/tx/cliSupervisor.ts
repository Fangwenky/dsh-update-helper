import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import {
  CLI_EXIT_CODES,
  type CliExitCode,
  type CreatePlanInput,
  type DshDistributionKind,
  type HostEnvironmentInfo,
  type SafeExecFileResult,
  type UpgradeExecutionPhase,
  type UpgradeExecutionState,
  type UpgradePlan,
  type UpgradePlanPluginAction,
  type UpgradePluginDecision,
  type UpgradeStepId,
  type UpgradeStepState,
  type UpgradeTrack,
  assertPathWithinRoot,
  atomicWriteFile,
  deriveGitHubUpdateSpec,
  extractValidatedGitHubOwnerRepo,
  resolvePlanFile,
  resolveProfileControlFiles,
  resolveUpdateHelperPaths,
  safeExecFile,
  validateGitHubPluginSpec,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/index.js';
import {
  type LockfileDeps,
  type PidAliveChecker,
  defaultIsPidAlive,
  safeReadRegularFile,
  safeReadRegularFileUtf8,
  withLock,
} from './lockfile.js';
import { quarantinePlugins } from './quarantineStore.js';
import {
  type CommandRunner,
  type PackageManagerInvocation,
  type PackageManagerKind,
  TransactionServiceError,
  type TransactionServiceErrorCode,
  buildCommandEnv,
  executeRollback,
  resolvePackageManagerInvocation,
} from './rollback.js';
import {
  MAX_SNAPSHOT_FILE_BYTES,
  MAX_SNAPSHOT_LOCKFILE_BYTES,
  createSnapshot,
} from './snapshotStore.js';
import { type WatchdogProbeOptions, runWatchdog } from './watchdog.js';

export const DEFAULT_WAIT_PID_TIMEOUT_MS = 15_000;
export const DEFAULT_WAIT_PID_POLL_INTERVAL_MS = 100;
export const WINDOWS_HANDLE_SETTLE_DELAY_MS = 500;
export const MAX_PLAN_STATE_FILE_BYTES = 512 * 1024;

const WINDOWS_BATCH_RE = /\.(?:cmd|bat)$/i;
const VALID_TRACKS = new Set<UpgradeTrack>(['cli-detached', 'electron-desktop']);
const VALID_DECISIONS = new Set<UpgradePluginDecision>([
  'keep',
  'co-upgrade',
  'quarantine',
  'skip-pinned',
]);
const VALID_PHASES = new Set<UpgradeExecutionPhase>([
  'idle',
  'prepared',
  'running',
  'awaiting-desktop-restart',
  'committed',
  'rolled-back',
  'failed',
]);

export class WaitPidTimeoutError extends Error {
  readonly code = 'WAIT_PID_TIMEOUT' as const;
  readonly exitCode: CliExitCode = CLI_EXIT_CODES.LOCK_OR_TIMEOUT;
  readonly pid: number;
  readonly timeoutMs: number;

  constructor(pid: number, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for host process (pid=${pid}) to exit.`);
    this.name = 'WaitPidTimeoutError';
    this.pid = pid;
    this.timeoutMs = timeoutMs;
  }
}

export type SpawnDetachedFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => Pick<ChildProcess, 'pid' | 'unref'>;

export interface WaitForPidExitOptions {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly settleDelayMs?: number;
  readonly isPidAlive?: PidAliveChecker;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface SpawnDetachedWorkerOptions {
  readonly dshHomeDir: string;
  readonly planId: string;
  readonly nodeExecPath?: string;
  readonly cliBinPath: string;
  readonly waitPid?: number;
  readonly autoRollback?: boolean;
  readonly extraArgs?: readonly string[];
  readonly spawnProcess?: SpawnDetachedFn;
}

export interface SpawnDetachedWorkerResult {
  readonly pid?: number;
  readonly command: string;
  readonly args: readonly string[];
  readonly planPath: string;
}

export interface CoUpgradeResult {
  readonly success: boolean;
  readonly updatedPlugins: readonly string[];
  readonly failedPlugins: readonly string[];
  readonly restoredManifests: boolean;
  readonly errorCode?: TransactionServiceErrorCode;
  readonly error?: string;
}

export interface PackageManagerInstallOptions {
  readonly invocation: PackageManagerInvocation;
  readonly subcommandArgs: readonly string[];
  readonly spec: string;
  readonly allowReleaseAgeRetry: boolean;
  readonly commandRunner: CommandRunner;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly onLog?: (line: string) => void;
}

export interface PackageManagerInstallResult {
  readonly result: SafeExecFileResult;
  readonly retriedForReleaseAge: boolean;
  readonly releaseAgeViolationBlocked: boolean;
  readonly errorCode?: TransactionServiceErrorCode;
}

export interface TransactionalCoUpgradeOptions {
  readonly dshHomeDir: string;
  readonly profile: string;
  readonly actions: readonly UpgradePlanPluginAction[];
  readonly distribution: DshDistributionKind;
  readonly commandRunner?: CommandRunner;
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly isElectronRuntime?: boolean;
  readonly restoreOnFailure?: boolean;
  readonly onLog?: (line: string) => void;
}

export interface HostBinaryUpgradeOptions {
  readonly distribution: DshDistributionKind;
  readonly targetDshVersion: string;
  readonly commandRunner?: CommandRunner;
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly isElectronRuntime?: boolean;
  readonly onLog?: (line: string) => void;
}

export interface ExecuteCliUpgradeOptions extends LockfileDeps {
  readonly dshHomeDir: string;
  readonly plan: UpgradePlan;
  readonly env: HostEnvironmentInfo;
  readonly waitPid?: number;
  readonly waitPidTimeoutMs?: number;
  readonly waitPidSettleDelayMs?: number;
  readonly autoRollback?: boolean;
  readonly commandRunner?: CommandRunner;
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly isElectronRuntime?: boolean;
  readonly restartHost?: (plan: UpgradePlan) => Promise<{ readonly pid?: number } | undefined>;
  readonly watchdogProbe?: WatchdogProbeOptions;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateId(prefix: string, date: Date): string {
  const stamp = date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\./g, '')
    .replace(/[^a-zA-Z0-9]/g, '');
  const suffix = randomBytes(4).toString('hex');
  return validateSafeIdentifier(`${prefix}-${stamp}-${suffix}`, `${prefix}Id`);
}

/**
 * Waits until `pid` exits (up to `timeoutMs`, default 15_000 ms), then waits an additional
 * `settleDelayMs` (default 500 ms) to ensure the Windows kernel finishes releasing `.node` file handles.
 */
export async function waitForPidExit(
  pid: number,
  options: WaitForPidExitOptions = {},
): Promise<{ readonly waitedMs: number; readonly settledMs: number }> {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid PID to wait for: ${String(pid)}`);
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_PID_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_WAIT_PID_POLL_INTERVAL_MS;
  const settleDelayMs = options.settleDelayMs ?? WINDOWS_HANDLE_SETTLE_DELAY_MS;
  const checkAlive = options.isPidAlive ?? defaultIsPidAlive;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;

  // [P2-5]: Validate numeric timing bounds upfront.
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `waitForPidExit timeoutMs must be a positive finite number, got: ${String(timeoutMs)}`,
    );
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new Error(
      `waitForPidExit pollIntervalMs must be a positive finite number, got: ${String(pollIntervalMs)}`,
    );
  }
  if (!Number.isFinite(settleDelayMs) || settleDelayMs < 0) {
    throw new Error(
      `waitForPidExit settleDelayMs must be a non-negative finite number, got: ${String(settleDelayMs)}`,
    );
  }

  const startedAt = now();

  while (checkAlive(pid)) {
    const elapsed = Math.max(0, now() - startedAt);
    if (elapsed >= timeoutMs) {
      throw new WaitPidTimeoutError(pid, timeoutMs);
    }
    const remaining = Math.max(0, timeoutMs - elapsed);
    await sleep(Math.min(pollIntervalMs, remaining));
  }

  const waitedMs = Math.max(0, now() - startedAt);
  if (settleDelayMs > 0) {
    await sleep(settleDelayMs);
  }
  return { waitedMs, settledMs: settleDelayMs };
}

export function validatePlanAction(action: UpgradePlanPluginAction): UpgradePlanPluginAction {
  const pkg = validateNpmPackageName(action.packageName);
  if (typeof action.id !== 'string' || action.id.length === 0) {
    throw new TransactionServiceError(
      'INVALID_PLAN_ACTION',
      `Invalid plugin plan action id for ${pkg}.`,
    );
  }
  if (typeof action.currentVersion !== 'string' || action.currentVersion.length === 0) {
    throw new TransactionServiceError(
      'INVALID_PLAN_ACTION',
      `Invalid plugin plan currentVersion for ${pkg}.`,
    );
  }
  if (!VALID_DECISIONS.has(action.action)) {
    throw new TransactionServiceError(
      'INVALID_PLAN_ACTION',
      `Invalid plugin plan action "${String(action.action)}" for ${pkg}.`,
    );
  }
  if (action.source !== undefined && action.source !== 'npm' && action.source !== 'github') {
    throw new TransactionServiceError(
      'INVALID_PLAN_ACTION',
      `Invalid plugin plan source "${String(action.source)}" for ${pkg}.`,
    );
  }
  let targetVersion = action.targetVersion;
  if (action.action === 'co-upgrade') {
    if (action.source === 'github') {
      // [P2-5]: Require explicit `github:` prefix for github-sourced co-upgrades to prevent dependency confusion.
      if (!targetVersion || !targetVersion.startsWith('github:')) {
        throw new TransactionServiceError(
          'INVALID_PLAN_ACTION',
          `GitHub co-upgrade for "${pkg}" must specify a validated "github:owner/repo#ref" targetVersion.`,
        );
      }
      targetVersion = validateGitHubPluginSpec(targetVersion);
    } else if (targetVersion !== undefined) {
      targetVersion = validateSemverVersion(targetVersion);
    }
  }
  return {
    ...action,
    packageName: pkg,
    ...(targetVersion !== undefined ? { targetVersion } : {}),
  };
}

function parseDependencySpecsFromPackageJson(raw: string): ReadonlyMap<string, string> {
  const deps = new Map<string, string>();
  const parsed = JSON.parse(raw) as {
    readonly dependencies?: Record<string, unknown>;
    readonly optionalDependencies?: Record<string, unknown>;
  };
  for (const section of [parsed.dependencies, parsed.optionalDependencies]) {
    if (section && typeof section === 'object' && !Array.isArray(section)) {
      for (const [depName, depSpec] of Object.entries(section)) {
        if (typeof depSpec === 'string') {
          deps.set(depName, depSpec);
        }
      }
    }
  }
  return deps;
}

function extractNormalizedGitHubOwnerRepo(spec: string): string | null {
  const ownerRepo = extractValidatedGitHubOwnerRepo(spec);
  return ownerRepo ? ownerRepo.toLowerCase() : null;
}

function assertGitHubSpecMatchesInstalledDep(
  pkg: string,
  validatedGitHubSpec: string,
  installedDepSpec: string | undefined,
): void {
  if (installedDepSpec === undefined) {
    return;
  }
  const installedOwnerRepo = extractNormalizedGitHubOwnerRepo(installedDepSpec);
  const targetOwnerRepo = extractNormalizedGitHubOwnerRepo(validatedGitHubSpec);
  if (
    installedOwnerRepo === null ||
    targetOwnerRepo === null ||
    installedOwnerRepo !== targetOwnerRepo
  ) {
    throw new TransactionServiceError(
      'INVALID_PLAN_ACTION',
      `GitHub co-upgrade for "${pkg}" targets "${targetOwnerRepo ?? validatedGitHubSpec}", which does not match installed dependency repository "${installedOwnerRepo ?? 'non-github'}".`,
    );
  }
}

async function readProfileDependencySpecs(
  dshHomeDir: string,
  profile: string,
): Promise<ReadonlyMap<string, string>> {
  try {
    const controlFiles = resolveProfileControlFiles(dshHomeDir, profile);
    const raw = await safeReadRegularFileUtf8(controlFiles.packageJson, {
      maxBytes: MAX_SNAPSHOT_FILE_BYTES,
      allowMissing: true,
    });
    if (raw === null) {
      return new Map<string, string>();
    }
    return parseDependencySpecsFromPackageJson(raw);
  } catch {
    // Missing or unreadable profile package.json falls back to strict explicit github: spec validation.
    return new Map<string, string>();
  }
}

/**
 * Creates, validates, and atomically persists a Dry-Run `UpgradePlan` under
 * `~/.dsh/update-helper/plans/<planId>.json`.
 */
export async function createUpgradePlan(
  dshHomeDir: string,
  input: CreatePlanInput,
  env: HostEnvironmentInfo,
  deps: { readonly now?: () => Date } = {},
): Promise<UpgradePlan> {
  const now = deps.now ?? (() => new Date());
  const createdDate = now();
  const safeReportId = validateSafeIdentifier(input.reportId, 'reportId');
  const safeProfile = validateSafeIdentifier(input.profile ?? env.activeProfile, 'profile');
  const safeTargetVersion = validateSemverVersion(input.targetDshVersion);
  const safeFromVersion = semver.valid(env.dshVersion)
    ? validateSemverVersion(env.dshVersion)
    : env.dshVersion;

  const hasGitHubCoUpgrade = input.actions.some(
    (action) => action.action === 'co-upgrade' && action.source === 'github',
  );
  const profileDeps = hasGitHubCoUpgrade
    ? await readProfileDependencySpecs(dshHomeDir, safeProfile)
    : null;

  const normalizedActions = input.actions.map((action) => {
    if (action.action === 'co-upgrade' && action.source === 'github') {
      const pkg = validateNpmPackageName(action.packageName);
      const depSpec = profileDeps?.get(pkg);
      if (action.targetVersion?.startsWith('github:')) {
        const validatedSpec = validateGitHubPluginSpec(action.targetVersion);
        assertGitHubSpecMatchesInstalledDep(pkg, validatedSpec, depSpec);
        return {
          ...action,
          packageName: pkg,
          targetVersion: validatedSpec,
        };
      }
      if (depSpec !== undefined) {
        const semverTarget =
          action.targetVersion !== undefined
            ? validateSemverVersion(action.targetVersion)
            : undefined;
        const derivedSpec = deriveGitHubUpdateSpec(depSpec, semverTarget);
        if (derivedSpec !== null) {
          return {
            ...action,
            packageName: pkg,
            targetVersion: derivedSpec,
          };
        }
      }
    }
    return action;
  });

  const validatedActions = normalizedActions.map(validatePlanAction);

  const track: UpgradeTrack =
    env.distribution === 'electron-desktop' ? 'electron-desktop' : 'cli-detached';
  const isDowngrade =
    Boolean(semver.valid(safeFromVersion)) && semver.lt(safeTargetVersion, safeFromVersion);

  const planId = generateId('plan', createdDate);
  const plan: UpgradePlan = {
    planId,
    reportId: safeReportId,
    createdAt: createdDate.toISOString(),
    profile: safeProfile,
    track,
    fromDshVersion: safeFromVersion,
    targetDshVersion: safeTargetVersion,
    isDowngrade,
    createSnapshot: input.createSnapshot ?? true,
    autoRollback: input.autoRollback ?? true,
    actions: validatedActions,
    ...(input.hostBlockersAcknowledged !== undefined
      ? { hostBlockersAcknowledged: input.hostBlockersAcknowledged }
      : {}),
  };

  const planFile = resolvePlanFile(dshHomeDir, planId);
  await atomicWriteFile(planFile, `${JSON.stringify(plan, null, 2)}\n`, {
    dirMode: 0o700,
    fileMode: 0o600,
  });
  return plan;
}

function isValidUpgradePlan(value: unknown, expectedPlanId: string): value is UpgradePlan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (
    obj.planId !== expectedPlanId ||
    typeof obj.reportId !== 'string' ||
    typeof obj.createdAt !== 'string' ||
    typeof obj.profile !== 'string' ||
    typeof obj.track !== 'string' ||
    !VALID_TRACKS.has(obj.track as UpgradeTrack) ||
    typeof obj.fromDshVersion !== 'string' ||
    typeof obj.targetDshVersion !== 'string' ||
    typeof obj.isDowngrade !== 'boolean' ||
    typeof obj.createSnapshot !== 'boolean' ||
    typeof obj.autoRollback !== 'boolean' ||
    !Array.isArray(obj.actions)
  ) {
    return false;
  }
  try {
    validateSafeIdentifier(obj.reportId, 'reportId');
    validateSafeIdentifier(obj.profile, 'profile');
    validateSemverVersion(obj.targetDshVersion);
    for (const action of obj.actions) {
      if (!action || typeof action !== 'object' || Array.isArray(action)) {
        return false;
      }
      validatePlanAction(action as UpgradePlanPluginAction);
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * [P1-8]: Loads and validates a saved `UpgradePlan` using bounded regular-file reading.
 */
export async function loadUpgradePlan(
  dshHomeDir: string,
  planId: string,
): Promise<UpgradePlan | null> {
  const safePlanId = validateSafeIdentifier(planId, 'planId');
  const planFile = resolvePlanFile(dshHomeDir, safePlanId);

  const raw = await safeReadRegularFileUtf8(planFile, {
    maxBytes: MAX_PLAN_STATE_FILE_BYTES,
    allowMissing: true,
  });
  if (raw === null) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isValidUpgradePlan(parsed, safePlanId)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

const VALID_STEP_IDS = new Set<UpgradeStepId>([
  'snapshot',
  'quarantine',
  'co-upgrade',
  'host-upgrade',
  'watchdog',
]);
const VALID_STEP_STATUSES = new Set<UpgradeStepState['status']>([
  'pending',
  'running',
  'completed',
  'failed',
  'skipped',
  'waiting-user',
]);

function isValidStepState(value: unknown): value is UpgradeStepState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const step = value as Record<string, unknown>;
  return (
    typeof step.id === 'string' &&
    VALID_STEP_IDS.has(step.id as UpgradeStepId) &&
    typeof step.title === 'string' &&
    typeof step.status === 'string' &&
    VALID_STEP_STATUSES.has(step.status as UpgradeStepState['status'])
  );
}

function isValidExecutionState(value: unknown): value is UpgradeExecutionState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.executionId !== 'string' ||
    typeof obj.planId !== 'string' ||
    typeof obj.track !== 'string' ||
    !VALID_TRACKS.has(obj.track as UpgradeTrack) ||
    typeof obj.profile !== 'string' ||
    typeof obj.fromDshVersion !== 'string' ||
    typeof obj.targetDshVersion !== 'string' ||
    typeof obj.phase !== 'string' ||
    !VALID_PHASES.has(obj.phase as UpgradeExecutionPhase) ||
    typeof obj.progressPercent !== 'number' ||
    !Number.isFinite(obj.progressPercent) ||
    !Array.isArray(obj.steps) ||
    !obj.steps.every(isValidStepState) ||
    typeof obj.startedAt !== 'string' ||
    typeof obj.updatedAt !== 'string'
  ) {
    return false;
  }
  if (obj.snapshotId !== undefined && typeof obj.snapshotId !== 'string') {
    return false;
  }
  try {
    validateSafeIdentifier(obj.executionId, 'executionId');
    validateSafeIdentifier(obj.planId, 'planId');
    validateSafeIdentifier(obj.profile, 'profile');
    validateSemverVersion(obj.targetDshVersion);
    if (obj.snapshotId !== undefined) {
      validateSafeIdentifier(obj.snapshotId, 'snapshotId');
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * [P1-8]: Reads and validates `~/.dsh/update-helper/execution-state.json` via bounded regular-file read.
 */
export async function readExecutionState(
  dshHomeDir: string,
): Promise<UpgradeExecutionState | null> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const statePath = assertPathWithinRoot(paths.rootDir, paths.executionStateFile);
  const raw = await safeReadRegularFileUtf8(statePath, {
    maxBytes: MAX_PLAN_STATE_FILE_BYTES,
    allowMissing: true,
  });
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isValidExecutionState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Atomically persists `~/.dsh/update-helper/execution-state.json`.
 */
export async function writeExecutionState(
  dshHomeDir: string,
  state: UpgradeExecutionState,
): Promise<void> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const statePath = assertPathWithinRoot(paths.rootDir, paths.executionStateFile);
  await atomicWriteFile(statePath, `${JSON.stringify(state, null, 2)}\n`, {
    dirMode: 0o700,
    fileMode: 0o600,
  });
}

/**
 * Spawns a detached CLI upgrade worker process (`detached: true, stdio: 'ignore', windowsHide: true,
 * shell: false`) and immediately `.unref()`s it.
 */
export function spawnDetachedUpgradeWorker(
  options: SpawnDetachedWorkerOptions,
): SpawnDetachedWorkerResult {
  const safePlanId = validateSafeIdentifier(options.planId, 'planId');
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const cliBin = options.cliBinPath;

  if (!nodeExec || nodeExec.includes('\0') || WINDOWS_BATCH_RE.test(nodeExec)) {
    throw new Error(`Invalid Node executable for detached worker: ${JSON.stringify(nodeExec)}`);
  }
  if (!cliBin || cliBin.includes('\0') || WINDOWS_BATCH_RE.test(cliBin)) {
    throw new Error(`Invalid CLI entrypoint for detached worker: ${JSON.stringify(cliBin)}`);
  }

  const waitPid = options.waitPid ?? process.pid;
  // [P2-5]: Validate waitPid boundary.
  if (!Number.isInteger(waitPid) || waitPid <= 0) {
    throw new Error(`Invalid waitPid for detached worker: ${String(waitPid)}`);
  }

  const helperPaths = resolveUpdateHelperPaths(options.dshHomeDir);
  const planPath = assertPathWithinRoot(
    helperPaths.plansDir,
    resolvePlanFile(options.dshHomeDir, safePlanId),
  );

  const args: string[] = [cliBin, 'apply', '--plan', planPath, '--wait-pid', String(waitPid)];
  if (options.autoRollback === true) {
    args.push('--auto-rollback');
  }
  if (options.extraArgs) {
    for (const extra of options.extraArgs) {
      if (extra.includes('\0')) {
        throw new Error('Detached worker arguments must not contain null bytes.');
      }
      args.push(extra);
    }
  }

  const spawnFn: SpawnDetachedFn =
    options.spawnProcess ?? ((cmd, spawnArgs, spawnOpts) => spawn(cmd, [...spawnArgs], spawnOpts));

  const child = spawnFn(nodeExec, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: false,
  });
  child.unref();

  return {
    pid: child.pid,
    command: nodeExec,
    args,
    planPath,
  };
}

const PNPM_MINIMUM_RELEASE_AGE_RE =
  /ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION|minimum[-_\s]?release[-_\s]?age\b|minimumReleaseAge\b/i;

/**
 * Detects whether pnpm failed due to a `minimum-release-age` supply-chain cooldown policy.
 */
export function isPnpmMinimumReleaseAgeViolation(output: string): boolean {
  return PNPM_MINIMUM_RELEASE_AGE_RE.test(output);
}

/**
 * Returns `true` ONLY for explicitly version-pinned install specifiers (`pkg@<semver>` or
 * `github:owner/repo#<ref>`), ensuring unpinned installs never bypass `minimum-release-age`.
 */
export function isPinnedInstallSpec(spec: string): boolean {
  if (spec.startsWith('github:')) {
    const hashIdx = spec.indexOf('#');
    return hashIdx > 'github:'.length && hashIdx < spec.length - 1;
  }
  const atIdx = spec.lastIndexOf('@');
  if (atIdx <= 0 || atIdx >= spec.length - 1) {
    return false;
  }
  return semver.valid(spec.slice(atIdx + 1)) !== null;
}

/**
 * Builds a child-process environment that overrides pnpm's `minimum-release-age` cooldown for a
 * single targeted retry across pnpm v9/v10/v11/v12, clearing any case-insensitive inherited vars.
 */
function buildPnpmReleaseAgeRetryEnv(baseEnv: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const sourceEnv = baseEnv ?? process.env;
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    const lower = key.toLowerCase();
    if (lower === 'npm_config_minimum_release_age' || lower === 'pnpm_config_minimum_release_age') {
      continue;
    }
    merged[key] = value;
  }
  merged.npm_config_minimum_release_age = '0';
  merged.pnpm_config_minimum_release_age = '0';
  return merged;
}

/**
 * Executes a shell-free package manager install/add command.
 * When `pnpm` fails on an explicitly user-approved, version-pinned install because of
 * `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` (or `minimum-release-age` cooldown), performs ONE
 * targeted retry with `npm_config_minimum_release_age=0`, `pnpm_config_minimum_release_age=0`,
 * and `--config.minimum-release-age=0` (compatible with pnpm v9/v10/v11/v12).
 */
export async function runPackageManagerInstall(
  options: PackageManagerInstallOptions,
): Promise<PackageManagerInstallResult> {
  const { invocation, subcommandArgs, spec, allowReleaseAgeRetry, commandRunner } = options;
  const initialArgs = [...invocation.prefixArgs, ...subcommandArgs];

  const firstResult = await commandRunner(invocation.bin, initialArgs, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env: options.env,
    timeoutMs: options.timeoutMs,
  });

  if (firstResult.exitCode === 0) {
    return {
      result: firstResult,
      retriedForReleaseAge: false,
      releaseAgeViolationBlocked: false,
    };
  }

  const firstCombinedOutput = `${firstResult.stderr}\n${firstResult.stdout}`;
  const hitReleaseAge =
    invocation.kind === 'pnpm' && isPnpmMinimumReleaseAgeViolation(firstCombinedOutput);

  if (!hitReleaseAge || !allowReleaseAgeRetry) {
    return {
      result: firstResult,
      retriedForReleaseAge: false,
      releaseAgeViolationBlocked: hitReleaseAge,
      ...(hitReleaseAge ? { errorCode: 'PNPM_MINIMUM_RELEASE_AGE_VIOLATION' as const } : {}),
    };
  }

  options.onLog?.(
    `检测到 pnpm minimum-release-age 冷却拦截（${spec}），已针对本次用户批准的锁定版本更新自动放行重试...`,
  );

  const retryArgs = [...invocation.prefixArgs, '--config.minimum-release-age=0', ...subcommandArgs];
  const retryEnv = buildPnpmReleaseAgeRetryEnv(options.env);

  const retryResult = await commandRunner(invocation.bin, retryArgs, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env: retryEnv,
    timeoutMs: options.timeoutMs,
  });

  if (retryResult.exitCode === 0) {
    options.onLog?.(`已通过 pnpm minimum-release-age 定向放行完成 ${spec} 安装。`);
    return {
      result: retryResult,
      retriedForReleaseAge: true,
      releaseAgeViolationBlocked: false,
    };
  }

  const retryCombinedOutput = `${retryResult.stderr}\n${retryResult.stdout}`;
  const stillReleaseAgeBlocked = isPnpmMinimumReleaseAgeViolation(retryCombinedOutput);

  return {
    result: retryResult,
    retriedForReleaseAge: true,
    releaseAgeViolationBlocked: stillReleaseAgeBlocked,
    ...(stillReleaseAgeBlocked ? { errorCode: 'PNPM_MINIMUM_RELEASE_AGE_VIOLATION' as const } : {}),
  };
}

function buildPluginInstallSpec(action: UpgradePlanPluginAction): string {
  const pkg = validateNpmPackageName(action.packageName);
  if (action.source === 'github') {
    // [P2-5]: Enforce `github:` prefix to prevent dependency confusion.
    if (!action.targetVersion || !action.targetVersion.startsWith('github:')) {
      throw new Error(
        `GitHub plugin co-upgrade for "${pkg}" requires a "github:owner/repo#ref" targetVersion.`,
      );
    }
    return validateGitHubPluginSpec(action.targetVersion);
  }
  if (action.targetVersion !== undefined) {
    const safeVersion = validateSemverVersion(action.targetVersion);
    return `${pkg}@${safeVersion}`;
  }
  return pkg;
}

/**
 * Executes plugin co-upgrades transactionally with full anti-`#15803` manifest guardrail:
 * - [P0-9]: Pre-validates ALL actions & package manager resolution before mutating any files.
 * - [P1-11]: Only treats `ENOENT` as missing (never swallows EACCES/symlink/oversized errors),
 *   backs up `package.json` + `pnpm-lock.yaml` + `package-lock.json`, and avoids `--frozen-lockfile`
 *   / `npm ci` when no lockfile existed prior to the upgrade.
 */
export async function runTransactionalPluginCoUpgrades(
  options: TransactionalCoUpgradeOptions,
): Promise<CoUpgradeResult> {
  const safeProfile = validateSafeIdentifier(options.profile, 'profile');
  const coUpgradeActions = options.actions.filter((a) => a.action === 'co-upgrade');
  if (coUpgradeActions.length === 0) {
    return {
      success: true,
      updatedPlugins: [],
      failedPlugins: [],
      restoredManifests: false,
    };
  }

  // [P0-9]: Pre-validate EVERY co-upgrade spec before touching disk or invoking PM!
  const specs: { action: UpgradePlanPluginAction; spec: string }[] = [];
  for (const action of coUpgradeActions) {
    try {
      specs.push({ action, spec: buildPluginInstallSpec(action) });
    } catch (specError) {
      return {
        success: false,
        updatedPlugins: [],
        failedPlugins: [action.packageName],
        restoredManifests: false,
        error: `Invalid plugin co-upgrade specification for "${action.packageName}": ${specError instanceof Error ? specError.message : String(specError)}`,
      };
    }
  }

  const controlFiles = resolveProfileControlFiles(options.dshHomeDir, safeProfile);
  const packageLockPath = assertPathWithinRoot(
    controlFiles.profileDir,
    path.join(controlFiles.profileDir, 'package-lock.json'),
  );
  const commandRunner = options.commandRunner ?? safeExecFile;

  // [P1-11]: Capture exact pre-upgrade bytes via bounded regular-file read; only ENOENT => null!
  let prePackageJson: Buffer | null;
  let prePnpmLock: Buffer | null;
  let prePackageLock: Buffer | null;
  try {
    prePackageJson = await safeReadRegularFile(controlFiles.packageJson, {
      maxBytes: MAX_SNAPSHOT_FILE_BYTES,
      allowMissing: true,
    });
    prePnpmLock = await safeReadRegularFile(controlFiles.pnpmLock, {
      maxBytes: MAX_SNAPSHOT_LOCKFILE_BYTES,
      allowMissing: true,
    });
    prePackageLock = await safeReadRegularFile(packageLockPath, {
      maxBytes: MAX_SNAPSHOT_LOCKFILE_BYTES,
      allowMissing: true,
    });
  } catch (readErr) {
    return {
      success: false,
      updatedPlugins: [],
      failedPlugins: coUpgradeActions.map((a) => a.packageName),
      restoredManifests: false,
      error: `Failed to read pre-upgrade manifests safely: ${readErr instanceof Error ? readErr.message : String(readErr)}`,
    };
  }

  let preProfileDeps: ReadonlyMap<string, string> | null = null;
  if (prePackageJson !== null && specs.some((entry) => entry.action.source === 'github')) {
    try {
      preProfileDeps = parseDependencySpecsFromPackageJson(prePackageJson.toString('utf8'));
    } catch {
      preProfileDeps = null;
    }
  }
  if (preProfileDeps !== null) {
    for (const entry of specs) {
      if (entry.action.source !== 'github') {
        continue;
      }
      try {
        assertGitHubSpecMatchesInstalledDep(
          entry.action.packageName,
          entry.spec,
          preProfileDeps.get(entry.action.packageName),
        );
      } catch (specError) {
        return {
          success: false,
          updatedPlugins: [],
          failedPlugins: [entry.action.packageName],
          restoredManifests: false,
          error: `Invalid plugin co-upgrade specification for "${entry.action.packageName}": ${specError instanceof Error ? specError.message : String(specError)}`,
        };
      }
    }
  }

  const pmKind: PackageManagerKind =
    prePnpmLock !== null || options.distribution !== 'npm-global' ? 'pnpm' : 'npm';

  let invocation: ReturnType<typeof resolvePackageManagerInvocation>;
  try {
    invocation = resolvePackageManagerInvocation(pmKind, {
      nodeExecPath: options.nodeExecPath,
      platform: options.platform,
      isElectronRuntime: options.isElectronRuntime,
    });
  } catch (invErr) {
    return {
      success: false,
      updatedPlugins: [],
      failedPlugins: coUpgradeActions.map((a) => a.packageName),
      restoredManifests: false,
      error: invErr instanceof Error ? invErr.message : String(invErr),
    };
  }

  const runnerEnv = buildCommandEnv(invocation.envOverrides);

  const restoreManifests = async (): Promise<boolean> => {
    let restored = false;
    if (prePackageJson !== null) {
      await atomicWriteFile(controlFiles.packageJson, prePackageJson, {
        dirMode: 0o700,
        fileMode: 0o600,
      });
      restored = true;
    }
    if (prePnpmLock !== null) {
      await atomicWriteFile(controlFiles.pnpmLock, prePnpmLock, {
        dirMode: 0o700,
        fileMode: 0o600,
      });
      restored = true;
    } else if (fs.existsSync(controlFiles.pnpmLock)) {
      await fs.promises.unlink(controlFiles.pnpmLock).catch(() => undefined);
    }

    if (prePackageLock !== null) {
      await atomicWriteFile(packageLockPath, prePackageLock, {
        dirMode: 0o700,
        fileMode: 0o600,
      });
      restored = true;
    } else if (fs.existsSync(packageLockPath)) {
      await fs.promises.unlink(packageLockPath).catch(() => undefined);
    }

    // [P1-11]: Only use `--frozen-lockfile` / `ci` if the corresponding lockfile existed beforehand!
    if (restored) {
      const syncArgs =
        pmKind === 'pnpm'
          ? [
              ...invocation.prefixArgs,
              'install',
              '--offline',
              ...(prePnpmLock !== null ? ['--frozen-lockfile'] : []),
            ]
          : prePackageLock !== null
            ? [...invocation.prefixArgs, 'ci', '--offline']
            : [...invocation.prefixArgs, 'install', '--offline'];
      await commandRunner(invocation.bin, syncArgs, {
        cwd: controlFiles.profileDir,
        env: runnerEnv,
        timeoutMs: 120_000,
      }).catch(() => undefined);
    }
    return restored;
  };

  const updatedPlugins: string[] = [];
  const failedPlugins: string[] = [];
  const shouldRestoreOnFailure = options.restoreOnFailure !== false;

  for (const { action, spec } of specs) {
    options.onLog?.(`Co-upgrading plugin ${spec} via ${pmKind}...`);
    const subcommandArgs = pmKind === 'pnpm' ? ['add', spec] : ['install', spec];

    try {
      const installOutcome = await runPackageManagerInstall({
        invocation,
        subcommandArgs,
        spec,
        allowReleaseAgeRetry: isPinnedInstallSpec(spec),
        commandRunner,
        cwd: controlFiles.profileDir,
        env: runnerEnv,
        timeoutMs: 180_000,
        onLog: options.onLog,
      });
      const result = installOutcome.result;
      if (result.exitCode !== 0) {
        failedPlugins.push(action.packageName);
        const detail =
          result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
        const formattedError = installOutcome.releaseAgeViolationBlocked
          ? `[PNPM_MINIMUM_RELEASE_AGE_VIOLATION] pnpm minimum-release-age 冷却策略仍拦截 ${spec} 安装（自动定向放行重试后仍失败），请检查本机 pnpm/npmrc 冷却策略或稍后重试：${detail}`
          : `Co-upgrade failed for ${spec}: ${detail}`;
        options.onLog?.(`Plugin co-upgrade failed for ${spec} (${detail}); restoring manifests...`);
        const restored = shouldRestoreOnFailure ? await restoreManifests() : false;
        return {
          success: false,
          updatedPlugins,
          failedPlugins,
          restoredManifests: restored,
          ...(installOutcome.errorCode ? { errorCode: installOutcome.errorCode } : {}),
          error: formattedError,
        };
      }
      updatedPlugins.push(action.packageName);
    } catch (error) {
      failedPlugins.push(action.packageName);
      const message = error instanceof Error ? error.message : String(error);
      options.onLog?.(`Plugin co-upgrade threw for ${spec} (${message}); restoring manifests...`);
      const restored = shouldRestoreOnFailure ? await restoreManifests() : false;
      return {
        success: false,
        updatedPlugins,
        failedPlugins,
        restoredManifests: restored,
        error: `Co-upgrade threw for ${spec}: ${message}`,
      };
    }
  }

  return {
    success: true,
    updatedPlugins,
    failedPlugins: [],
    restoredManifests: false,
  };
}

/**
 * Upgrades `@deepseek-ai/dsh@<target>` globally.
 * STRICTLY restricted to `npm-global` and `pnpm-global` distributions.
 * [P0-9]: Catches all resolution & execution exceptions into `{ success: false, error }`.
 */
export async function runHostBinaryUpgrade(options: HostBinaryUpgradeOptions): Promise<{
  readonly success: boolean;
  readonly errorCode?: TransactionServiceErrorCode;
  readonly error?: string;
}> {
  if (options.distribution !== 'npm-global' && options.distribution !== 'pnpm-global') {
    return {
      success: false,
      error: `Automatic host binary upgrade is only permitted for npm-global or pnpm-global distributions (current: "${options.distribution}").`,
    };
  }

  try {
    const safeTarget = validateSemverVersion(options.targetDshVersion);
    const pmKind: PackageManagerKind = options.distribution === 'pnpm-global' ? 'pnpm' : 'npm';
    const invocation = resolvePackageManagerInvocation(pmKind, {
      nodeExecPath: options.nodeExecPath,
      platform: options.platform,
      isElectronRuntime: options.isElectronRuntime,
    });
    const commandRunner = options.commandRunner ?? safeExecFile;
    const spec = `@deepseek-ai/dsh@${safeTarget}`;
    const subcommandArgs = pmKind === 'pnpm' ? ['add', '-g', spec] : ['install', '-g', spec];

    options.onLog?.(`Upgrading host package ${spec} via ${pmKind}...`);
    const installOutcome = await runPackageManagerInstall({
      invocation,
      subcommandArgs,
      spec,
      allowReleaseAgeRetry: isPinnedInstallSpec(spec),
      commandRunner,
      env: buildCommandEnv(invocation.envOverrides),
      timeoutMs: 240_000,
      onLog: options.onLog,
    });
    const result = installOutcome.result;

    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
      const errorMessage = installOutcome.releaseAgeViolationBlocked
        ? `[PNPM_MINIMUM_RELEASE_AGE_VIOLATION] pnpm minimum-release-age 冷却策略仍拦截 ${spec} 全局安装（自动定向放行重试后仍失败），请检查本机 pnpm/npmrc 冷却策略或稍后重试：${detail}`
        : `Host upgrade to ${spec} failed: ${detail}`;
      return {
        success: false,
        ...(installOutcome.errorCode ? { errorCode: installOutcome.errorCode } : {}),
        error: errorMessage,
      };
    }

    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: `Host upgrade threw: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function createInitialSteps(): UpgradeStepState[] {
  return [
    { id: 'snapshot', title: 'Create atomic control-plane snapshot', status: 'pending' },
    { id: 'quarantine', title: 'Quarantine incompatible plugins', status: 'pending' },
    { id: 'co-upgrade', title: 'Co-upgrade compatible plugin updates', status: 'pending' },
    { id: 'host-upgrade', title: 'Upgrade DeepSeek Harness host', status: 'pending' },
    { id: 'watchdog', title: 'Post-upgrade health verification', status: 'pending' },
  ];
}

export function updateStepInList(
  steps: readonly UpgradeStepState[],
  stepId: UpgradeStepId,
  patch: Partial<UpgradeStepState>,
): UpgradeStepState[] {
  return steps.map((step) => (step.id === stepId ? { ...step, ...patch } : step));
}

/**
 * Executes the Web/CLI track 5-step transactional upgrade state machine with live
 * `execution-state.json` persistence, `--wait-pid` draining, anti-`#15803` co-upgrade guard,
 * host package upgrade, watchdog verification, and guaranteed terminal state persistence.
 */
export async function executeCliUpgrade(
  options: ExecuteCliUpgradeOptions,
): Promise<UpgradeExecutionState> {
  const { dshHomeDir, plan, env } = options;
  const now = options.now ?? (() => new Date());
  const autoRollback = options.autoRollback ?? plan.autoRollback;
  // [P0-10]: Respect env.nodeRuntime.executablePath fallback.
  const effectiveNodeExec = options.nodeExecPath ?? env.nodeRuntime.executablePath;
  const executionId = generateId('exec', now());

  // [P2-5]: Pre-reject non-self-upgradable distributions BEFORE acquiring mutations / snapshot / quarantine!
  if (
    env.canSelfUpgradeHostBinary === false ||
    (env.distribution !== 'npm-global' && env.distribution !== 'pnpm-global')
  ) {
    throw new TransactionServiceError(
      'NON_SELF_UPGRADABLE_HOST',
      `CLI upgrade cannot self-upgrade host binary for distribution "${env.distribution}" (canSelfUpgradeHostBinary=${String(env.canSelfUpgradeHostBinary)}).`,
    );
  }

  return withLock(
    {
      dshHomeDir,
      operation: 'cli-upgrade',
      profile: plan.profile,
      isPidAlive: options.isPidAlive,
      now,
      sleep: options.sleep,
      currentPid: options.currentPid,
      hostname: options.hostname,
    },
    async () => {
      let steps: UpgradeStepState[] = createInitialSteps();
      let snapshotId: string | undefined;
      const startedAt = now().toISOString();

      let state: UpgradeExecutionState = {
        executionId,
        planId: plan.planId,
        track: 'cli-detached',
        profile: plan.profile,
        fromDshVersion: plan.fromDshVersion,
        targetDshVersion: plan.targetDshVersion,
        phase: 'running',
        progressPercent: 5,
        steps,
        currentLogLine: `Initialized CLI upgrade plan ${plan.planId} (${plan.fromDshVersion} -> ${plan.targetDshVersion}).`,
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

      // Optional: wait for parent host process PID to exit + Windows 500ms handle settle buffer.
      if (options.waitPid !== undefined) {
        await persist({
          currentLogLine: `Waiting for host PID ${options.waitPid} to exit before mutating files...`,
        });
        try {
          const waited = await waitForPidExit(options.waitPid, {
            timeoutMs: options.waitPidTimeoutMs,
            settleDelayMs: options.waitPidSettleDelayMs,
            isPidAlive: options.isPidAlive,
            now: () => now().getTime(),
            sleep: options.sleep,
          });
          await persist({
            currentLogLine: `Host PID ${options.waitPid} exited (${waited.waitedMs}ms + ${waited.settledMs}ms settle buffer).`,
          });
        } catch (waitError) {
          const message = waitError instanceof Error ? waitError.message : String(waitError);
          await persist({
            phase: 'failed',
            finishedAt: now().toISOString(),
            currentLogLine: message,
            error: message,
          });
          throw waitError;
        }
      }

      const handleFailureWithRollback = async (
        failedStep: UpgradeStepId,
        errorMessage: string,
        failedPlugins?: readonly string[],
        restoreHostBinary = false,
      ): Promise<UpgradeExecutionState> => {
        steps = updateStepInList(steps, failedStep, {
          status: 'failed',
          finishedAt: now().toISOString(),
          error: errorMessage,
        });

        if (autoRollback && snapshotId) {
          await persist({
            currentStepId: failedStep,
            currentLogLine: `${errorMessage} Initiating automatic rollback to snapshot ${snapshotId}...`,
            ...(failedPlugins ? { failedPlugins } : {}),
            error: errorMessage,
          });

          try {
            const rb = await executeRollback({
              dshHomeDir,
              profile: plan.profile,
              snapshotId,
              restoreHostBinary,
              currentDistribution: env.distribution,
              canSelfUpgradeHostBinary: env.canSelfUpgradeHostBinary,
              commandRunner: options.commandRunner,
              nodeExecPath: effectiveNodeExec,
              platform: options.platform,
              isElectronRuntime: options.isElectronRuntime,
              now,
              lockHeld: true,
            });

            if (rb.success) {
              await persist({
                phase: 'rolled-back',
                finishedAt: now().toISOString(),
                currentLogLine: `Automatic rollback to snapshot ${snapshotId} succeeded.`,
                ...(failedPlugins ? { failedPlugins } : {}),
                error: errorMessage,
              });
              return state;
            }

            const combinedError = `${errorMessage} | Automatic rollback also failed: ${rb.error ?? 'unknown error'}`;
            await persist({
              phase: 'failed',
              finishedAt: now().toISOString(),
              currentLogLine: combinedError,
              ...(failedPlugins ? { failedPlugins } : {}),
              error: combinedError,
            });
            return state;
          } catch (rbErr) {
            // [P0-9]: Catch rollback exceptions so execution-state.json NEVER stalls in `running`.
            const combinedError = `${errorMessage} | Automatic rollback threw: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`;
            await persist({
              phase: 'failed',
              finishedAt: now().toISOString(),
              currentLogLine: combinedError,
              ...(failedPlugins ? { failedPlugins } : {}),
              error: combinedError,
            });
            return state;
          }
        }

        await persist({
          phase: 'failed',
          finishedAt: now().toISOString(),
          currentLogLine: errorMessage,
          ...(failedPlugins ? { failedPlugins } : {}),
          error: errorMessage,
        });
        return state;
      };

      // Step 1: Atomic <100 KB snapshot.
      const snapStart = now();
      if (plan.createSnapshot) {
        steps = updateStepInList(steps, 'snapshot', {
          status: 'running',
          startedAt: snapStart.toISOString(),
        });
        await persist({
          currentStepId: 'snapshot',
          progressPercent: 15,
          currentLogLine: 'Step 1/5: Creating atomic control-plane snapshot...',
        });

        try {
          const manifest = await createSnapshot({
            dshHomeDir,
            profile: plan.profile,
            trigger: 'auto-upgrade',
            dshVersion: plan.fromDshVersion,
            targetDshVersion: plan.targetDshVersion,
            distribution: env.distribution,
            nodeVersion: env.nodeRuntime.version,
            note: `Pre-upgrade snapshot for plan ${plan.planId}`,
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
            progressPercent: 25,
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
            currentLogLine: `Snapshot failed (upgrade aborted safely): ${msg}`,
            error: msg,
          });
          return state;
        }
      } else {
        steps = updateStepInList(steps, 'snapshot', {
          status: 'skipped',
          summary: 'Snapshot creation skipped by plan.',
        });
      }

      // Step 2: Quarantine blocking plugins.
      const quarantineActions = plan.actions.filter((a) => a.action === 'quarantine');
      const quarantinedIds = quarantineActions.flatMap((a) => [a.id, a.packageName]);
      const qStart = now();
      if (quarantineActions.length > 0) {
        steps = updateStepInList(steps, 'quarantine', {
          status: 'running',
          startedAt: qStart.toISOString(),
        });
        await persist({
          currentStepId: 'quarantine',
          progressPercent: 35,
          currentLogLine: `Step 2/5: Quarantining ${quarantineActions.length} incompatible plugin(s)...`,
        });

        try {
          await quarantinePlugins(
            dshHomeDir,
            plan.profile,
            quarantineActions.map((a) => ({
              id: a.id,
              packageName: a.packageName,
              previousVersion: a.currentVersion,
              previousEnabled: true,
              reason: a.reason ?? `Incompatible with DSH ${plan.targetDshVersion}`,
              targetDshVersion: plan.targetDshVersion,
              ...(snapshotId ? { snapshotId } : {}),
            })),
            { now },
          );
          const qEnd = now();
          steps = updateStepInList(steps, 'quarantine', {
            status: 'completed',
            finishedAt: qEnd.toISOString(),
            durationMs: Math.max(0, qEnd.getTime() - qStart.getTime()),
            summary: `Quarantined ${quarantineActions.length} plugin(s).`,
          });
          await persist({
            progressPercent: 45,
            currentLogLine: `Step 2/5 completed: quarantined ${quarantineActions.map((a) => a.packageName).join(', ')}.`,
          });
        } catch (qError) {
          const msg = qError instanceof Error ? qError.message : String(qError);
          return handleFailureWithRollback('quarantine', `Quarantine failed: ${msg}`);
        }
      } else {
        steps = updateStepInList(steps, 'quarantine', {
          status: 'skipped',
          summary: 'No plugins selected for quarantine.',
        });
      }

      // Step 3: Co-upgrade compatible plugins (anti-#15803 guardrail).
      const coUpgradeActions = plan.actions.filter((a) => a.action === 'co-upgrade');
      const coStart = now();
      if (coUpgradeActions.length > 0) {
        steps = updateStepInList(steps, 'co-upgrade', {
          status: 'running',
          startedAt: coStart.toISOString(),
        });
        await persist({
          currentStepId: 'co-upgrade',
          progressPercent: 55,
          currentLogLine: `Step 3/5: Co-upgrading ${coUpgradeActions.length} plugin(s)...`,
        });

        let coResult: CoUpgradeResult;
        try {
          coResult = await runTransactionalPluginCoUpgrades({
            dshHomeDir,
            profile: plan.profile,
            actions: coUpgradeActions,
            distribution: env.distribution,
            commandRunner: options.commandRunner,
            nodeExecPath: effectiveNodeExec,
            platform: options.platform,
            isElectronRuntime: options.isElectronRuntime,
            onLog: (line) => {
              state = { ...state, currentLogLine: line, updatedAt: now().toISOString() };
            },
          });
        } catch (coErr) {
          return handleFailureWithRollback(
            'co-upgrade',
            `Plugin co-upgrade threw: ${coErr instanceof Error ? coErr.message : String(coErr)}`,
            coUpgradeActions.map((a) => a.packageName),
          );
        }

        if (!coResult.success) {
          return handleFailureWithRollback(
            'co-upgrade',
            coResult.error ?? 'Plugin co-upgrade failed.',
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
        await persist({
          progressPercent: 65,
          currentLogLine: `Step 3/5 completed: updated ${coResult.updatedPlugins.join(', ')}.`,
        });
      } else {
        steps = updateStepInList(steps, 'co-upgrade', {
          status: 'skipped',
          summary: 'No plugins selected for co-upgrade.',
        });
      }

      // Step 4: Upgrade @deepseek-ai/dsh@target (npm-global / pnpm-global ONLY).
      const hostStart = now();
      steps = updateStepInList(steps, 'host-upgrade', {
        status: 'running',
        startedAt: hostStart.toISOString(),
      });
      await persist({
        currentStepId: 'host-upgrade',
        progressPercent: 75,
        currentLogLine: `Step 4/5: Upgrading @deepseek-ai/dsh to v${plan.targetDshVersion}...`,
      });

      const hostResult = await runHostBinaryUpgrade({
        distribution: env.distribution,
        targetDshVersion: plan.targetDshVersion,
        commandRunner: options.commandRunner,
        nodeExecPath: effectiveNodeExec,
        platform: options.platform,
        isElectronRuntime: options.isElectronRuntime,
        onLog: (line) => {
          state = { ...state, currentLogLine: line, updatedAt: now().toISOString() };
        },
      });

      if (!hostResult.success) {
        return handleFailureWithRollback(
          'host-upgrade',
          hostResult.error ?? 'Host binary upgrade failed.',
          undefined,
          false,
        );
      }

      let restartedHostPid: number | undefined;
      if (options.restartHost) {
        try {
          const restarted = await options.restartHost(plan);
          restartedHostPid = restarted?.pid;
        } catch (restartError) {
          const msg = restartError instanceof Error ? restartError.message : String(restartError);
          return handleFailureWithRollback(
            'host-upgrade',
            `Failed to start upgraded host: ${msg}`,
            undefined,
            true,
          );
        }
      }

      const hostEnd = now();
      steps = updateStepInList(steps, 'host-upgrade', {
        status: 'completed',
        finishedAt: hostEnd.toISOString(),
        durationMs: Math.max(0, hostEnd.getTime() - hostStart.getTime()),
        summary: `Upgraded @deepseek-ai/dsh to v${plan.targetDshVersion}.`,
      });
      await persist({
        progressPercent: 85,
        currentLogLine: `Step 4/5 completed: @deepseek-ai/dsh@${plan.targetDshVersion} installed.`,
      });

      // Step 5: 15–30s health watchdog (wrapped in try/catch per [P0-9]).
      const wdStart = now();
      steps = updateStepInList(steps, 'watchdog', {
        status: 'running',
        startedAt: wdStart.toISOString(),
      });
      await persist({
        currentStepId: 'watchdog',
        progressPercent: 92,
        currentLogLine: 'Step 5/5: Running post-upgrade health watchdog...',
      });

      const ignoredPluginIds = [
        ...(options.watchdogProbe?.ignoredPluginIds ?? []),
        ...quarantinedIds,
      ];

      let wdResult: Awaited<ReturnType<typeof runWatchdog>>;
      try {
        wdResult = await runWatchdog({
          ...options.watchdogProbe,
          ignoredPluginIds,
          ...(restartedHostPid !== undefined && options.watchdogProbe?.hostPid === undefined
            ? { hostPid: restartedHostPid }
            : {}),
          ...(options.isPidAlive && !options.watchdogProbe?.isPidAlive
            ? { isPidAlive: options.isPidAlive }
            : {}),
          ...(options.sleep && !options.watchdogProbe?.sleep ? { sleep: options.sleep } : {}),
          onLog: (line) => {
            state = { ...state, currentLogLine: line, updatedAt: now().toISOString() };
          },
        });
      } catch (wdErr) {
        return handleFailureWithRollback(
          'watchdog',
          `Watchdog threw unexpectedly: ${wdErr instanceof Error ? wdErr.message : String(wdErr)}`,
          undefined,
          true,
        );
      }

      if (!wdResult.healthy) {
        return handleFailureWithRollback(
          'watchdog',
          wdResult.detail,
          wdResult.failedPlugins.length > 0 ? wdResult.failedPlugins : undefined,
          true,
        );
      }

      const wdEnd = now();
      steps = updateStepInList(steps, 'watchdog', {
        status: 'completed',
        finishedAt: wdEnd.toISOString(),
        durationMs: Math.max(0, wdEnd.getTime() - wdStart.getTime()),
        summary: wdResult.detail,
      });
      await persist({
        phase: 'committed',
        progressPercent: 100,
        finishedAt: wdEnd.toISOString(),
        currentLogLine: `Upgrade to v${plan.targetDshVersion} committed successfully.`,
      });

      return state;
    },
  );
}
