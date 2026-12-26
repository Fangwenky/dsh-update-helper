import fs from 'node:fs';
import path from 'node:path';
import type { PreflightService, TransactionService } from '../core/contracts.js';
import { atomicWriteFile } from '../core/security.js';
import {
  CLI_EXIT_CODES,
  type CliExitCode,
  type DshReleaseChannel,
  type UpgradeExecutionState,
  type UpgradePlan,
  type UpgradePlanPluginAction,
} from '../core/types.js';
import {
  CONTROL_CHARS_RE,
  SecurityValidationError,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/validators.js';
import {
  CLI_VERSION,
  formatDoctorReport,
  formatExecutionState,
  formatHelpText,
  formatJson,
  formatManualRecoveryGuidance,
  formatPreflightReport,
  formatRestoreQuarantinedResult,
  formatRollbackResult,
  formatSafeModeResult,
  formatUpgradePlan,
} from './formatters.js';
import { generateRescueScripts } from './rescueScripts.js';

const VALID_CHANNELS = new Set<DshReleaseChannel>(['latest', 'next', 'alpha', 'nightly', 'custom']);
const LOCK_OR_TIMEOUT_CODES = new Set([
  'LOCK_CONFLICT',
  'LOCK_HELD',
  'ELOCKED',
  'WAIT_PID_TIMEOUT',
  'TIMEOUT',
  'ETIMEDOUT',
]);
const MAX_PID = 4_194_304;

export interface CliOutputStream {
  write(chunk: string): unknown;
}

export interface CliStreams {
  readonly stdout: CliOutputStream;
  readonly stderr: CliOutputStream;
}

export interface CliDependencies {
  readonly preflight?: PreflightService;
  readonly tx?: TransactionService;
  readonly streams?: CliStreams;
  readonly dshHomeDir?: string;
  readonly cliBinPath?: string;
}

class CliUsageError extends Error {
  readonly exitCode: CliExitCode;

  constructor(message: string, exitCode: CliExitCode = CLI_EXIT_CODES.RUNTIME_ERROR) {
    super(message);
    this.name = 'CliUsageError';
    this.exitCode = exitCode;
  }
}

interface ParsedArgs {
  readonly flags: ReadonlyMap<string, string | boolean>;
  readonly positionals: readonly string[];
}

function parseCommandArgs(
  argv: readonly string[],
  valueFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string>,
): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  let i = 0;
  while (i < argv.length) {
    const token = argv[i] ?? '';
    if (token === '--') {
      for (let j = i + 1; j < argv.length; j += 1) {
        const rest = argv[j];
        if (rest !== undefined) {
          positionals.push(rest);
        }
      }
      break;
    }

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (booleanFlags.has(flagName)) {
        if (inlineValue !== undefined) {
          throw new CliUsageError(`Flag ${flagName} does not take a value.`);
        }
        flags.set(flagName, true);
        i += 1;
        continue;
      }

      if (valueFlags.has(flagName)) {
        if (inlineValue !== undefined) {
          flags.set(flagName, inlineValue);
          i += 1;
          continue;
        }
        const nextToken = argv[i + 1];
        if (nextToken === undefined) {
          throw new CliUsageError(`Missing value for option ${flagName}.`);
        }
        flags.set(flagName, nextToken);
        i += 2;
        continue;
      }

      throw new CliUsageError(`Unknown option: ${flagName}`);
    }

    if (token === '-h') {
      flags.set('--help', true);
      i += 1;
      continue;
    }
    if (token === '-v') {
      flags.set('--version', true);
      i += 1;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      throw new CliUsageError(`Unknown option: ${token}`);
    }

    positionals.push(token);
    i += 1;
  }

  return { flags, positionals };
}

function getStringFlag(parsed: ParsedArgs, name: string): string | undefined {
  const val = parsed.flags.get(name);
  return typeof val === 'string' ? val : undefined;
}

function getBoolFlag(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags.get(name) === true;
}

function parseOptionalProfile(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return validateSafeIdentifier(raw, 'profile');
}

function parseOptionalTarget(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return validateSemverVersion(raw);
}

function parseOptionalChannel(raw: string | undefined): DshReleaseChannel | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!VALID_CHANNELS.has(raw as DshReleaseChannel)) {
    throw new CliUsageError(
      `Invalid --channel value ${JSON.stringify(raw)}; expected latest, next, alpha, nightly, or custom.`,
    );
  }
  return raw as DshReleaseChannel;
}

function parseOptionalPid(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new CliUsageError(`Invalid --wait-pid value: ${JSON.stringify(raw)}`);
  }
  const pid = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) {
    throw new CliUsageError(`--wait-pid must be between 1 and ${MAX_PID}.`);
  }
  return pid;
}

function classifyErrorExitCode(error: unknown): CliExitCode {
  if (error instanceof CliUsageError) {
    return error.exitCode;
  }
  const errObj = error as { readonly code?: unknown; readonly message?: unknown } | null;
  const code = typeof errObj?.code === 'string' ? errObj.code.toUpperCase() : '';
  const message = typeof errObj?.message === 'string' ? errObj.message : '';

  if (code === 'PREFLIGHT_BLOCKED' || code === 'HARD_HOST_BLOCKER') {
    return CLI_EXIT_CODES.PREFLIGHT_BLOCKED;
  }
  if (
    LOCK_OR_TIMEOUT_CODES.has(code) ||
    /\b(?:lock(?:ed|file| conflict)?|wait-pid timed? out|timed? out waiting)\b/i.test(message)
  ) {
    return CLI_EXIT_CODES.LOCK_OR_TIMEOUT;
  }
  if (code === 'UPGRADE_FAILED_ROLLED_BACK' || code === 'ROLLED_BACK') {
    return CLI_EXIT_CODES.UPGRADE_FAILED_ROLLED_BACK;
  }
  if (code === 'UPGRADE_FAILED_ROLLBACK_FAILED' || code === 'ROLLBACK_FAILED') {
    return CLI_EXIT_CODES.UPGRADE_FAILED_ROLLBACK_FAILED;
  }
  return CLI_EXIT_CODES.RUNTIME_ERROR;
}

function resolveStreams(deps: CliDependencies): CliStreams {
  return (
    deps.streams ?? {
      stdout: process.stdout,
      stderr: process.stderr,
    }
  );
}

function writeError(
  streams: CliStreams,
  jsonMode: boolean,
  exitCode: CliExitCode,
  message: string,
  extra?: Readonly<Record<string, unknown>>,
): CliExitCode {
  if (jsonMode) {
    streams.stderr.write(
      formatJson({
        ok: false,
        exitCode,
        error: message,
        ...(extra ?? {}),
      }),
    );
  } else {
    streams.stderr.write(`Error: ${message}\n`);
  }
  return exitCode;
}

function requirePreflight(deps: CliDependencies): PreflightService {
  if (!deps.preflight) {
    throw new CliUsageError(
      'PreflightService is not configured for this CLI invocation.',
      CLI_EXIT_CODES.RUNTIME_ERROR,
    );
  }
  return deps.preflight;
}

function requireTx(deps: CliDependencies): TransactionService {
  if (!deps.tx) {
    throw new CliUsageError(
      'TransactionService is not configured for this CLI invocation.',
      CLI_EXIT_CODES.RUNTIME_ERROR,
    );
  }
  return deps.tx;
}

async function resolvePlanIdFromOption(
  rawPlanOption: string,
  tx: TransactionService,
): Promise<{ readonly planId: string; readonly plan: UpgradePlan }> {
  if (CONTROL_CHARS_RE.test(rawPlanOption) || rawPlanOption.includes('\0')) {
    throw new SecurityValidationError(
      'INVALID_TARGET_PATH',
      'Plan file path or planId contains forbidden control characters.',
    );
  }

  const resolvedPath = path.resolve(rawPlanOption);
  if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.promises.readFile(resolvedPath, 'utf8')) as unknown;
    } catch {
      throw new CliUsageError(`Failed to parse plan JSON file: ${rawPlanOption}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CliUsageError(`Plan file does not contain a JSON object: ${rawPlanOption}`);
    }
    const candidateId = (parsed as { readonly planId?: unknown }).planId;
    if (typeof candidateId !== 'string') {
      throw new CliUsageError(`Plan file is missing a valid planId: ${rawPlanOption}`);
    }
    const planId = validateSafeIdentifier(candidateId, 'planId');
    const loaded = (await tx.loadPlan(planId)) ?? (parsed as UpgradePlan);
    return { planId, plan: loaded };
  }

  const planId = validateSafeIdentifier(rawPlanOption, 'planId');
  const loaded = await tx.loadPlan(planId);
  if (!loaded) {
    throw new CliUsageError(`Upgrade plan not found: ${planId}`);
  }
  return { planId, plan: loaded };
}

async function handleCheck(
  args: readonly string[],
  deps: CliDependencies,
  streams: CliStreams,
): Promise<CliExitCode> {
  const parsed = parseCommandArgs(
    args,
    new Set(['--target', '--profile', '--channel']),
    new Set(['--json', '--force-refresh', '--offline', '--help']),
  );
  if (getBoolFlag(parsed, '--help')) {
    streams.stdout.write(formatHelpText());
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`Unexpected positional argument: ${parsed.positionals[0]}`);
  }

  const jsonMode = getBoolFlag(parsed, '--json');
  const targetDshVersion = parseOptionalTarget(getStringFlag(parsed, '--target'));
  const profile = parseOptionalProfile(getStringFlag(parsed, '--profile'));
  const channel = parseOptionalChannel(getStringFlag(parsed, '--channel'));
  const forceRefresh = getBoolFlag(parsed, '--force-refresh');
  const offline = getBoolFlag(parsed, '--offline');

  const preflight = requirePreflight(deps);
  const report = await preflight.runPreflight({
    ...(targetDshVersion !== undefined ? { targetDshVersion } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(forceRefresh ? { forceRefresh: true } : {}),
    ...(offline ? { offline: true } : {}),
  });

  streams.stdout.write(jsonMode ? formatJson(report) : formatPreflightReport(report));

  if (report.hasHardHostBlocker || report.counts.blocking > 0) {
    return CLI_EXIT_CODES.PREFLIGHT_BLOCKED;
  }
  return CLI_EXIT_CODES.OK;
}

async function handlePlan(
  args: readonly string[],
  deps: CliDependencies,
  streams: CliStreams,
): Promise<CliExitCode> {
  const parsed = parseCommandArgs(
    args,
    new Set(['--target', '--profile', '--out']),
    new Set(['--json', '--no-snapshot', '--no-auto-rollback', '--help']),
  );
  if (getBoolFlag(parsed, '--help')) {
    streams.stdout.write(formatHelpText());
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`Unexpected positional argument: ${parsed.positionals[0]}`);
  }

  const rawTarget = getStringFlag(parsed, '--target');
  if (!rawTarget) {
    throw new CliUsageError('plan requires --target <semver-version>.');
  }
  const targetDshVersion = validateSemverVersion(rawTarget);
  const profile = parseOptionalProfile(getStringFlag(parsed, '--profile'));
  const outFile = getStringFlag(parsed, '--out');
  const jsonMode = getBoolFlag(parsed, '--json');
  const createSnapshot = !getBoolFlag(parsed, '--no-snapshot');
  const autoRollback = !getBoolFlag(parsed, '--no-auto-rollback');

  if (outFile !== undefined && (outFile.trim().length === 0 || CONTROL_CHARS_RE.test(outFile))) {
    throw new SecurityValidationError('INVALID_TARGET_PATH', 'Invalid --out file path.');
  }

  const preflight = requirePreflight(deps);
  const tx = requireTx(deps);

  const report = await preflight.runPreflight({
    targetDshVersion,
    ...(profile !== undefined ? { profile } : {}),
  });

  const actions: UpgradePlanPluginAction[] = report.plugins.map((plugin) => ({
    id: plugin.id,
    packageName: plugin.packageName,
    action: plugin.recommendedAction,
    currentVersion: plugin.currentVersion,
    ...(plugin.recommendedAction === 'co-upgrade' && plugin.coUpgradeCandidate
      ? {
          targetVersion: plugin.coUpgradeCandidate.version,
          source: plugin.coUpgradeCandidate.source,
        }
      : {}),
    ...(plugin.reasons[0] ? { reason: plugin.reasons[0] } : {}),
  }));

  const plan = await tx.createPlan({
    reportId: report.reportId,
    profile: profile ?? report.env.activeProfile,
    targetDshVersion,
    createSnapshot,
    autoRollback,
    actions,
  });

  let resolvedOutPath: string | undefined;
  if (outFile) {
    resolvedOutPath = path.resolve(outFile);
    await atomicWriteFile(resolvedOutPath, formatJson(plan), { fileMode: 0o600 });
  }

  streams.stdout.write(jsonMode ? formatJson(plan) : formatUpgradePlan(plan, resolvedOutPath));
  return CLI_EXIT_CODES.OK;
}

async function handleApply(
  args: readonly string[],
  deps: CliDependencies,
  streams: CliStreams,
): Promise<CliExitCode> {
  const parsed = parseCommandArgs(
    args,
    new Set(['--plan', '--wait-pid']),
    new Set(['--auto-rollback', '--no-auto-rollback', '--json', '--help']),
  );
  if (getBoolFlag(parsed, '--help')) {
    streams.stdout.write(formatHelpText());
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`Unexpected positional argument: ${parsed.positionals[0]}`);
  }

  const rawPlan = getStringFlag(parsed, '--plan');
  if (!rawPlan) {
    throw new CliUsageError('apply requires --plan <file|planId>.');
  }

  const jsonMode = getBoolFlag(parsed, '--json');
  const waitPid = parseOptionalPid(getStringFlag(parsed, '--wait-pid'));
  const hasAutoRollback = getBoolFlag(parsed, '--auto-rollback');
  const hasNoAutoRollback = getBoolFlag(parsed, '--no-auto-rollback');
  if (hasAutoRollback && hasNoAutoRollback) {
    throw new CliUsageError('Cannot specify both --auto-rollback and --no-auto-rollback.');
  }

  const tx = requireTx(deps);
  const { planId, plan } = await resolvePlanIdFromOption(rawPlan, tx);
  const autoRollback = hasAutoRollback ? true : hasNoAutoRollback ? false : plan.autoRollback;

  let state: UpgradeExecutionState;
  try {
    state = await tx.applyPlan({
      planId,
      ...(waitPid !== undefined ? { waitPid } : {}),
      autoRollback,
      approvedByUser: true,
    });
  } catch (error) {
    const code = classifyErrorExitCode(error);
    const message = error instanceof Error ? error.message : String(error);
    if (code === CLI_EXIT_CODES.UPGRADE_FAILED_ROLLBACK_FAILED) {
      if (!jsonMode) {
        streams.stderr.write(
          formatManualRecoveryGuidance({
            dshHomeDir: deps.dshHomeDir,
            profile: plan.profile,
            error: message,
          }),
        );
      } else {
        writeError(streams, true, code, message, { manualRecoveryRequired: true });
      }
      return CLI_EXIT_CODES.UPGRADE_FAILED_ROLLBACK_FAILED;
    }
    return writeError(streams, jsonMode, code, message);
  }

  if (state.phase === 'committed' || state.phase === 'awaiting-desktop-restart') {
    streams.stdout.write(jsonMode ? formatJson(state) : formatExecutionState(state));
    return CLI_EXIT_CODES.OK;
  }

  if (state.phase === 'rolled-back') {
    streams.stdout.write(jsonMode ? formatJson(state) : formatExecutionState(state));
    return CLI_EXIT_CODES.UPGRADE_FAILED_ROLLED_BACK;
  }

  if (state.phase === 'failed') {
    const errMsg = state.error ?? 'Upgrade execution failed.';
    if (/\b(?:lock(?:ed|file| conflict)?|wait-pid timed? out|timed? out)\b/i.test(errMsg)) {
      streams.stdout.write(jsonMode ? formatJson(state) : formatExecutionState(state));
      return CLI_EXIT_CODES.LOCK_OR_TIMEOUT;
    }

    const rollbackAlreadyFailed = /\brollback\b.*\bfail/i.test(errMsg);
    if (rollbackAlreadyFailed) {
      streams.stdout.write(jsonMode ? formatJson(state) : formatExecutionState(state));
      if (!jsonMode) {
        streams.stderr.write(
          formatManualRecoveryGuidance({
            dshHomeDir: deps.dshHomeDir,
            profile: state.profile,
            snapshotId: state.snapshotId,
            error: errMsg,
          }),
        );
      }
      return CLI_EXIT_CODES.UPGRADE_FAILED_ROLLBACK_FAILED;
    }

    if (autoRollback && state.snapshotId) {
      try {
        const rb = await tx.rollback({
          snapshotId: state.snapshotId,
          profile: state.profile,
          approvedByUser: true,
        });
        if (rb.success) {
          streams.stdout.write(
            jsonMode
              ? formatJson({ executionState: state, rollback: rb })
              : `${formatExecutionState(state)}\n${formatRollbackResult(rb)}`,
          );
          return CLI_EXIT_CODES.UPGRADE_FAILED_ROLLED_BACK;
        }
        streams.stdout.write(
          jsonMode
            ? formatJson({ executionState: state, rollback: rb, manualRecoveryRequired: true })
            : `${formatExecutionState(state)}\n${formatRollbackResult(rb)}`,
        );
        if (!jsonMode) {
          streams.stderr.write(
            formatManualRecoveryGuidance({
              dshHomeDir: deps.dshHomeDir,
              profile: state.profile,
              snapshotId: state.snapshotId,
              error: rb.error ?? errMsg,
            }),
          );
        }
        return CLI_EXIT_CODES.UPGRADE_FAILED_ROLLBACK_FAILED;
      } catch (rbError) {
        const rbMessage = rbError instanceof Error ? rbError.message : String(rbError);
        if (jsonMode) {
          streams.stdout.write(
            formatJson({
              executionState: state,
              rollbackError: rbMessage,
              manualRecoveryRequired: true,
            }),
          );
        } else {
          streams.stdout.write(formatExecutionState(state));
          streams.stderr.write(
            formatManualRecoveryGuidance({
              dshHomeDir: deps.dshHomeDir,
              profile: state.profile,
              snapshotId: state.snapshotId,
              error: rbMessage,
            }),
          );
        }
        return CLI_EXIT_CODES.UPGRADE_FAILED_ROLLBACK_FAILED;
      }
    }

    streams.stdout.write(jsonMode ? formatJson(state) : formatExecutionState(state));
    return CLI_EXIT_CODES.RUNTIME_ERROR;
  }

  streams.stdout.write(jsonMode ? formatJson(state) : formatExecutionState(state));
  return CLI_EXIT_CODES.OK;
}

async function handleRollback(
  args: readonly string[],
  deps: CliDependencies,
  streams: CliStreams,
): Promise<CliExitCode> {
  const parsed = parseCommandArgs(
    args,
    new Set(['--profile']),
    new Set(['--restore-host-binary', '--json', '--help']),
  );
  if (getBoolFlag(parsed, '--help')) {
    streams.stdout.write(formatHelpText());
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.positionals.length > 1) {
    throw new CliUsageError('rollback accepts at most one positional [snapshot-id] argument.');
  }

  const rawSnapshotId = parsed.positionals[0];
  const snapshotId = rawSnapshotId
    ? validateSafeIdentifier(rawSnapshotId, 'snapshotId')
    : undefined;
  const profile = parseOptionalProfile(getStringFlag(parsed, '--profile'));
  const restoreHostBinary = getBoolFlag(parsed, '--restore-host-binary');
  const jsonMode = getBoolFlag(parsed, '--json');

  const tx = requireTx(deps);
  const result = await tx.rollback({
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(restoreHostBinary ? { restoreHostBinary: true } : {}),
    approvedByUser: true,
  });

  streams.stdout.write(jsonMode ? formatJson(result) : formatRollbackResult(result));
  if (!result.success) {
    if (!jsonMode) {
      streams.stderr.write(
        formatManualRecoveryGuidance({
          dshHomeDir: deps.dshHomeDir,
          profile: result.profile,
          snapshotId: result.snapshotId,
          error: result.error,
        }),
      );
    }
    return CLI_EXIT_CODES.RUNTIME_ERROR;
  }
  return CLI_EXIT_CODES.OK;
}

async function handleSafeMode(
  args: readonly string[],
  deps: CliDependencies,
  streams: CliStreams,
): Promise<CliExitCode> {
  const parsed = parseCommandArgs(args, new Set(['--profile']), new Set(['--json', '--help']));
  if (getBoolFlag(parsed, '--help')) {
    streams.stdout.write(formatHelpText());
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`Unexpected positional argument: ${parsed.positionals[0]}`);
  }

  const profile = parseOptionalProfile(getStringFlag(parsed, '--profile'));
  const jsonMode = getBoolFlag(parsed, '--json');

  const tx = requireTx(deps);
  const result = await tx.enterSafeMode(profile ? { profile } : undefined);
  streams.stdout.write(jsonMode ? formatJson(result) : formatSafeModeResult(result));
  return CLI_EXIT_CODES.OK;
}

async function handleRestoreQuarantined(
  args: readonly string[],
  deps: CliDependencies,
  streams: CliStreams,
): Promise<CliExitCode> {
  const parsed = parseCommandArgs(
    args,
    new Set(['--profile']),
    new Set(['--all', '--upgrade-first', '--json', '--help']),
  );
  if (getBoolFlag(parsed, '--help')) {
    streams.stdout.write(formatHelpText());
    return CLI_EXIT_CODES.OK;
  }

  const profile = parseOptionalProfile(getStringFlag(parsed, '--profile'));
  const all = getBoolFlag(parsed, '--all');
  const upgradeBeforeRestore = getBoolFlag(parsed, '--upgrade-first');
  const jsonMode = getBoolFlag(parsed, '--json');

  if (all && parsed.positionals.length > 0) {
    throw new CliUsageError('Specify either --all or specific <pkg> names, not both.');
  }
  if (!all && parsed.positionals.length === 0) {
    throw new CliUsageError('restore-quarantined requires either --all or at least one <pkg>.');
  }

  const packageNames = parsed.positionals.map((pkg) => validateNpmPackageName(pkg));
  const tx = requireTx(deps);
  const result = await tx.restoreQuarantined({
    ...(profile !== undefined ? { profile } : {}),
    ...(all ? { all: true } : { packageNames }),
    ...(upgradeBeforeRestore ? { upgradeBeforeRestore: true } : {}),
  });

  streams.stdout.write(jsonMode ? formatJson(result) : formatRestoreQuarantinedResult(result));
  return result.failed.length === 0 ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.RUNTIME_ERROR;
}

async function handleDoctor(
  args: readonly string[],
  deps: CliDependencies,
  streams: CliStreams,
): Promise<CliExitCode> {
  const parsed = parseCommandArgs(
    args,
    new Set(['--profile']),
    new Set(['--fix', '--generate-rescue-scripts', '--json', '--help']),
  );
  if (getBoolFlag(parsed, '--help')) {
    streams.stdout.write(formatHelpText());
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`Unexpected positional argument: ${parsed.positionals[0]}`);
  }

  const profile = parseOptionalProfile(getStringFlag(parsed, '--profile'));
  const fix = getBoolFlag(parsed, '--fix');
  const shouldGenerateRescue = getBoolFlag(parsed, '--generate-rescue-scripts');
  const jsonMode = getBoolFlag(parsed, '--json');

  const tx = requireTx(deps);
  const report = await tx.runDoctor({
    ...(profile !== undefined ? { profile } : {}),
    ...(fix ? { fix: true } : {}),
  });

  let rescuePaths:
    | { readonly sh: string; readonly command: string; readonly bat: string }
    | undefined;
  if (shouldGenerateRescue || (fix && deps.dshHomeDir !== undefined)) {
    const generated = await generateRescueScripts({
      dshHomeDir: deps.dshHomeDir,
      cliBinPath: deps.cliBinPath,
      defaultProfile: profile ?? report.profile,
    });
    rescuePaths = generated.paths;
  }

  if (jsonMode) {
    streams.stdout.write(
      formatJson(rescuePaths ? { ...report, rescueScripts: rescuePaths } : report),
    );
  } else {
    streams.stdout.write(formatDoctorReport(report));
    if (rescuePaths) {
      streams.stdout.write(
        `Generated rescue scripts: ${rescuePaths.sh}, ${rescuePaths.command}, ${rescuePaths.bat}\n`,
      );
    }
  }

  return report.healthy ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.RUNTIME_ERROR;
}

/**
 * Executes the out-of-band `dsh-update-helper` CLI command suite with strict exit code semantics
 * (`0`, `1`, `2`, `3`, `4`, `5`).
 */
export async function runCli(
  argv: readonly string[],
  deps: CliDependencies = {},
): Promise<CliExitCode> {
  const streams = resolveStreams(deps);
  const jsonRequested = argv.includes('--json');

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    streams.stdout.write(formatHelpText());
    return CLI_EXIT_CODES.OK;
  }
  if (argv[0] === '--version' || argv[0] === '-v') {
    streams.stdout.write(`dsh-update-helper ${CLI_VERSION}\n`);
    return CLI_EXIT_CODES.OK;
  }

  const command = argv[0] ?? '';
  const rest = argv.slice(1);

  try {
    switch (command) {
      case 'check':
        return await handleCheck(rest, deps, streams);
      case 'plan':
        return await handlePlan(rest, deps, streams);
      case 'apply':
        return await handleApply(rest, deps, streams);
      case 'rollback':
        return await handleRollback(rest, deps, streams);
      case 'safe-mode':
        return await handleSafeMode(rest, deps, streams);
      case 'restore-quarantined':
        return await handleRestoreQuarantined(rest, deps, streams);
      case 'doctor':
        return await handleDoctor(rest, deps, streams);
      default:
        return writeError(
          streams,
          jsonRequested,
          CLI_EXIT_CODES.RUNTIME_ERROR,
          `Unknown command: ${command}. Run 'dsh-update-helper --help' for usage.`,
        );
    }
  } catch (error) {
    const exitCode = classifyErrorExitCode(error);
    const message = error instanceof Error ? error.message : String(error);
    if (exitCode === CLI_EXIT_CODES.UPGRADE_FAILED_ROLLBACK_FAILED && !jsonRequested) {
      streams.stderr.write(
        formatManualRecoveryGuidance({
          dshHomeDir: deps.dshHomeDir,
          error: message,
        }),
      );
      return exitCode;
    }
    return writeError(streams, jsonRequested, exitCode, message);
  }
}
