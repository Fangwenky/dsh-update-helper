import { createRequire } from 'node:module';
import path from 'node:path';
import {
  DSH_SLOT_IDS,
  type DshDefineToolFn,
  type DshDefineToolInput,
  type DshDisposable,
  type DshLoggerLike,
  type DshModelToolDefinition,
  type DshToolExecutionContextLike,
  type DshToolOutputDefinition,
  type DshToolParameterDefinition,
  type DshToolsServiceLike,
  MODEL_TOOL_NAMES,
  type PreflightService,
  type TransactionService,
} from '../core/contracts.js';
import type {
  DshReleaseChannel,
  FailedPluginOutcome,
  PluginCompatibilityAssessment,
  PreflightReport,
  SkippedPluginOutcome,
  SnapshotManifest,
  StaticScanHit,
  UpdatePluginsResult,
} from '../core/types.js';
import {
  CONTROL_CHARS_RE,
  SecurityValidationError,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/validators.js';
import {
  type HostRuntimeState,
  buildUpgradeTargetInfo,
  createHostRuntimeState,
  safeOptionalHttpsUrl,
  sanitizeErrorMessage,
} from './httpApi.js';

const VALID_CHANNELS = new Set<DshReleaseChannel>(['latest', 'next', 'alpha', 'nightly', 'custom']);
const LOCK_ERROR_CODES = new Set(['LOCK_CONFLICT', 'LOCK_HELD', 'ELOCKED', 'CONCURRENT_OPERATION']);
const MAX_NOTE_LENGTH = 500;
const MAX_PLUGIN_UPDATE_ITEMS = 50;

export interface ToolApprovalRequest {
  readonly toolName: string;
  readonly summary: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export type ToolApprovalHook = (request: ToolApprovalRequest) => Promise<boolean> | boolean;

export interface ModelToolsDependencies {
  readonly preflight?: PreflightService;
  readonly tx?: TransactionService;
  readonly state?: HostRuntimeState;
  readonly logger?: DshLoggerLike;
  readonly approvalHook?: ToolApprovalHook;
  readonly defineTool?: DshDefineToolFn;
}

export interface PreflightToolCardPayload {
  readonly reportId: string;
  readonly generatedAt: string;
  readonly durationMs: number;
  readonly currentDshVersion: string;
  readonly targetDshVersion: string;
  readonly distribution: PreflightReport['env']['distribution'];
  readonly profile: string;
  readonly isDowngrade: boolean;
  readonly catalogDegraded: boolean;
  readonly hasHardHostBlocker: boolean;
  readonly counts: PreflightReport['counts'];
  readonly hostGates: PreflightReport['hostGates'];
  readonly breakingChangesSummary: readonly string[];
  readonly blockingPlugins: readonly {
    readonly packageName: string;
    readonly displayName: string;
    readonly currentVersion: string;
    readonly risk: PluginCompatibilityAssessment['risk'];
    readonly reasons: readonly string[];
    readonly evidenceBadges: readonly string[];
    readonly staticHitsCount: number;
    readonly recommendedAction: PluginCompatibilityAssessment['recommendedAction'];
  }[];
  readonly coUpgradePlugins: readonly {
    readonly packageName: string;
    readonly displayName: string;
    readonly currentVersion: string;
    readonly targetVersion: string | null;
    readonly source: 'npm' | 'github' | null;
    readonly pinned: boolean;
    readonly recommendedAction: PluginCompatibilityAssessment['recommendedAction'];
  }[];
  readonly unknownPlugins: readonly {
    readonly packageName: string;
    readonly displayName: string;
    readonly currentVersion: string;
    readonly reasons: readonly string[];
    readonly recommendedAction: PluginCompatibilityAssessment['recommendedAction'];
  }[];
  readonly settingsAction: {
    readonly sectionId: string;
    readonly view: 'preflight';
    readonly reportId: string;
  };
  readonly nextStepHint: string;
}

export interface RollbackDiffSummary {
  readonly snapshotId: string;
  readonly snapshotCreatedAt: string;
  readonly trigger: SnapshotManifest['trigger'];
  readonly profile: string;
  readonly currentDshVersion: string;
  readonly targetDshVersion: string;
  readonly dshVersionChanged: boolean;
  readonly distribution: string;
  readonly restoreHostBinary: boolean;
  readonly filesToRestore: readonly string[];
  readonly snapshotEnabledPlugins: readonly string[];
  readonly currentEnabledPlugins?: readonly string[];
  readonly pluginsToReEnable?: readonly string[];
  readonly pluginsToDisable?: readonly string[];
}

class ToolInputError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ToolInputError';
    this.code = code;
  }
}

function asRecord(input: unknown): Record<string, unknown> {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return {};
}

function parseOptionalProfile(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new SecurityValidationError('INVALID_IDENTIFIER', 'profile must be a string.');
  }
  return validateSafeIdentifier(value, 'profile');
}

function parseOptionalSemver(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new SecurityValidationError(
      'INVALID_SEMVER_VERSION',
      `${field} must be a SemVer string.`,
    );
  }
  return validateSemverVersion(value);
}

function parseOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new ToolInputError('INVALID_REQUEST', `${field} must be a boolean.`);
  }
  return value;
}

function parseOptionalChannel(value: unknown): DshReleaseChannel | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || !VALID_CHANNELS.has(value as DshReleaseChannel)) {
    throw new ToolInputError(
      'INVALID_REQUEST',
      'channel must be one of: latest, next, alpha, nightly, custom.',
    );
  }
  return value as DshReleaseChannel;
}

function parseOptionalNote(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > MAX_NOTE_LENGTH || CONTROL_CHARS_RE.test(value)) {
    throw new ToolInputError(
      'INVALID_REQUEST',
      `note must be a string up to ${MAX_NOTE_LENGTH} characters without control characters.`,
    );
  }
  return value;
}

function isApprovalResultGranted(value: unknown): boolean {
  if (value === true) {
    return true;
  }
  if (value && typeof value === 'object') {
    const obj = value as { readonly approved?: unknown; readonly confirmed?: unknown };
    return obj.approved === true || obj.confirmed === true;
  }
  return false;
}

/**
 * Resolves explicit user approval strictly from the host tool execution context or host approval
 * hook — NEVER trusting AI-supplied tool arguments alone.
 * Explicit `context.approved === false` always takes precedence; host confirmation/hook errors fail closed.
 */
async function checkExplicitApproval(
  context: DshToolExecutionContextLike | undefined,
  approvalHook: ToolApprovalHook | undefined,
  request: ToolApprovalRequest,
  logger?: DshLoggerLike,
): Promise<boolean> {
  if (context?.approved === false) {
    return false;
  }
  if (context?.approved === true) {
    return true;
  }

  const hostConfirmFn =
    typeof context?.requestApproval === 'function'
      ? context.requestApproval.bind(context)
      : typeof context?.confirm === 'function'
        ? context.confirm.bind(context)
        : typeof context?.askApproval === 'function'
          ? context.askApproval.bind(context)
          : null;

  if (hostConfirmFn) {
    try {
      return isApprovalResultGranted(await hostConfirmFn(request));
    } catch (error) {
      logger?.warn(
        '[dsh-update-helper/modelTools] Host execution approval callback threw; failing closed:',
        error instanceof Error ? error.message : String(error),
      );
      return false;
    }
  }

  if (approvalHook) {
    try {
      return (await approvalHook(request)) === true;
    } catch (error) {
      logger?.warn(
        '[dsh-update-helper/modelTools] Approval hook threw; failing closed:',
        error instanceof Error ? error.message : String(error),
      );
      return false;
    }
  }
  return false;
}

const DEFAULT_JSON_TOOL_OUTPUT: DshToolOutputDefinition = {
  schema: { type: 'json' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
};

function buildParametersFromInputSchema(
  inputSchema: Readonly<Record<string, unknown>>,
): Readonly<Record<string, DshToolParameterDefinition>> {
  const properties = inputSchema.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    return {};
  }
  const requiredSet = new Set<string>(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );

  const parameters: Record<string, DshToolParameterDefinition> = {};
  for (const [key, rawProp] of Object.entries(properties as Record<string, unknown>)) {
    if (!rawProp || typeof rawProp !== 'object' || Array.isArray(rawProp)) {
      continue;
    }
    const prop = rawProp as Record<string, unknown>;
    const type = typeof prop.type === 'string' ? prop.type : 'string';
    const description = typeof prop.description === 'string' ? prop.description : undefined;
    const enumValues = Array.isArray(prop.enum)
      ? prop.enum.filter((item): item is string => typeof item === 'string')
      : undefined;

    parameters[key] = {
      type,
      ...(requiredSet.has(key) ? { required: true } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(enumValues && enumValues.length > 0 ? { enum: enumValues } : {}),
    };
  }
  return parameters;
}

function withDshToolMetadata(
  spec: Omit<DshModelToolDefinition, 'parameters' | 'output'>,
): DshModelToolDefinition {
  return {
    ...spec,
    parameters: buildParametersFromInputSchema(spec.inputSchema),
    output: DEFAULT_JSON_TOOL_OUTPUT,
  };
}

function toDefineToolInput(tool: DshModelToolDefinition): DshDefineToolInput {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    output: tool.output,
    execute: tool.execute,
  };
}

/**
 * Wraps every Model Tool `execute` handler so exceptions are converted into structured,
 * sanitized payloads with zero stack traces or host path leakage.
 */
function wrapToolExecute(
  options: {
    readonly isWriteTool: boolean;
    readonly toolName: string;
    readonly logger?: DshLoggerLike;
  },
  fn: DshModelToolDefinition['execute'],
): DshModelToolDefinition['execute'] {
  return async (rawInput, context) => {
    try {
      return await fn(rawInput, context);
    } catch (error) {
      let code = 'INTERNAL_ERROR';
      let message = 'An unexpected internal error occurred.';

      if (error instanceof SecurityValidationError || error instanceof ToolInputError) {
        code = error.code;
        message = sanitizeErrorMessage(error.message);
      } else {
        const errObj = error as { readonly code?: unknown; readonly message?: unknown } | null;
        const rawCode = typeof errObj?.code === 'string' ? errObj.code.toUpperCase() : '';
        const rawMsg = typeof errObj?.message === 'string' ? errObj.message : String(error);

        if (LOCK_ERROR_CODES.has(rawCode)) {
          code = 'LOCK_CONFLICT';
          message = 'Another update-helper operation is currently in progress.';
        } else {
          options.logger?.error(
            `[dsh-update-helper/modelTools] Unhandled error in ${options.toolName}:`,
            rawCode || 'INTERNAL_ERROR',
            rawMsg,
          );
        }
      }

      if (options.isWriteTool) {
        return {
          executed: false,
          ok: false,
          code,
          message,
        };
      }
      if (options.toolName === MODEL_TOOL_NAMES.EXPLAIN_ISSUE) {
        return {
          ok: false,
          found: false,
          code,
          message,
        };
      }
      return {
        ok: false,
        code,
        message,
      };
    }
  };
}

function sanitizeSnapshotForToolOutput(snapshot: SnapshotManifest): Record<string, unknown> {
  return {
    snapshotId: snapshot.snapshotId,
    createdAt: snapshot.createdAt,
    trigger: snapshot.trigger,
    profile: snapshot.profile,
    dshVersion: snapshot.dshVersion,
    ...(snapshot.targetDshVersion !== undefined
      ? { targetDshVersion: snapshot.targetDshVersion }
      : {}),
    distribution: snapshot.distribution,
    nodeVersion: snapshot.nodeVersion,
    pluginCount: snapshot.pluginCount,
    enabledPlugins: snapshot.enabledPlugins,
    files: snapshot.files.map((file) => ({
      relativePath: file.relativePath,
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
    })),
    totalSizeBytes: snapshot.totalSizeBytes,
    ...(snapshot.note !== undefined ? { note: snapshot.note } : {}),
  };
}

function buildPreflightToolPayload(report: PreflightReport): PreflightToolCardPayload {
  const activePlugins = report.plugins.filter((plugin) => !plugin.quarantined);
  const quarantinedCount = report.plugins.length - activePlugins.length;

  const blockingPlugins = activePlugins
    .filter((plugin) => plugin.risk === 'blocking')
    .map((plugin) => ({
      packageName: plugin.packageName,
      displayName: plugin.displayName,
      currentVersion: plugin.currentVersion,
      risk: plugin.risk,
      reasons: plugin.reasons,
      evidenceBadges: plugin.evidenceBadges,
      staticHitsCount: plugin.staticHits.length,
      recommendedAction: plugin.recommendedAction,
    }));

  const coUpgradePlugins = activePlugins
    .filter((plugin) => plugin.risk === 'co-upgrade-available')
    .map((plugin) => ({
      packageName: plugin.packageName,
      displayName: plugin.displayName,
      currentVersion: plugin.currentVersion,
      targetVersion: plugin.coUpgradeCandidate?.version ?? null,
      source: plugin.coUpgradeCandidate?.source ?? null,
      pinned: plugin.pinned,
      recommendedAction: plugin.recommendedAction,
    }));

  const unknownPlugins = activePlugins
    .filter((plugin) => plugin.risk === 'unknown')
    .map((plugin) => ({
      packageName: plugin.packageName,
      displayName: plugin.displayName,
      currentVersion: plugin.currentVersion,
      reasons: plugin.reasons,
      recommendedAction: plugin.recommendedAction,
    }));

  const compatibleCount = activePlugins.filter((plugin) => plugin.risk === 'compatible').length;
  const counts: PreflightReport['counts'] = {
    total: report.plugins.length,
    blocking: blockingPlugins.length,
    coUpgradeAvailable: coUpgradePlugins.length,
    unknown: unknownPlugins.length,
    compatible: compatibleCount,
    quarantined: quarantinedCount,
  };

  let nextStepHint: string;
  if (report.hasHardHostBlocker) {
    nextStepHint =
      'Resolve the blocking host safety gate(s) before generating or applying an upgrade plan.';
  } else if (counts.blocking > 0 || counts.coUpgradeAvailable > 0) {
    nextStepHint =
      'Review the compatibility report in Settings > Update Helper to generate a dry-run UpgradePlan, then confirm before applying.';
  } else {
    nextStepHint =
      'All checked plugins appear compatible. Create a dry-run UpgradePlan and approve it to proceed with the upgrade.';
  }

  return {
    reportId: report.reportId,
    generatedAt: report.generatedAt,
    durationMs: report.durationMs,
    currentDshVersion: report.env.dshVersion,
    targetDshVersion: report.targetDshVersion,
    distribution: report.env.distribution,
    profile: report.env.activeProfile,
    isDowngrade: report.isDowngrade,
    catalogDegraded: report.catalogDegraded,
    hasHardHostBlocker: report.hasHardHostBlocker,
    counts,
    hostGates: report.hostGates,
    breakingChangesSummary: report.breakingChangesSummary,
    blockingPlugins,
    coUpgradePlugins,
    unknownPlugins,
    settingsAction: {
      sectionId: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
      view: 'preflight',
      reportId: report.reportId,
    },
    nextStepHint,
  };
}

function sanitizeStaticHits(hits: readonly StaticScanHit[]): readonly StaticScanHit[] {
  return hits.map((hit) => {
    const safeUrl = safeOptionalHttpsUrl(hit.upgradeGuideUrl);
    return {
      ruleId: hit.ruleId,
      severity: hit.severity,
      introducedInDsh: hit.introducedInDsh,
      symbolOrPattern: hit.symbolOrPattern,
      file: hit.file,
      line: hit.line,
      snippet: hit.snippet,
      ...(safeUrl !== undefined ? { upgradeGuideUrl: safeUrl } : {}),
    };
  });
}

function buildRollbackDiff(
  snapshot: SnapshotManifest,
  currentDshVersion: string,
  distribution: string,
  restoreHostBinary: boolean,
  latestReport: PreflightReport | null,
): RollbackDiffSummary {
  const currentEnabledPlugins = latestReport
    ? latestReport.plugins.filter((p) => p.enabled).map((p) => p.packageName)
    : undefined;

  let pluginsToReEnable: readonly string[] | undefined;
  let pluginsToDisable: readonly string[] | undefined;
  if (currentEnabledPlugins) {
    const currentSet = new Set(currentEnabledPlugins);
    const snapSet = new Set(snapshot.enabledPlugins);
    pluginsToReEnable = snapshot.enabledPlugins.filter((pkg) => !currentSet.has(pkg));
    pluginsToDisable = currentEnabledPlugins.filter((pkg) => !snapSet.has(pkg));
  }

  return {
    snapshotId: snapshot.snapshotId,
    snapshotCreatedAt: snapshot.createdAt,
    trigger: snapshot.trigger,
    profile: snapshot.profile,
    currentDshVersion,
    targetDshVersion: snapshot.dshVersion,
    dshVersionChanged: currentDshVersion !== snapshot.dshVersion,
    distribution,
    restoreHostBinary,
    filesToRestore: snapshot.files.map((file) => file.relativePath),
    snapshotEnabledPlugins: snapshot.enabledPlugins,
    ...(currentEnabledPlugins !== undefined ? { currentEnabledPlugins } : {}),
    ...(pluginsToReEnable !== undefined ? { pluginsToReEnable } : {}),
    ...(pluginsToDisable !== undefined ? { pluginsToDisable } : {}),
  };
}

/**
 * Builds all 7 canonical `update_helper_*` Model Tools:
 * - 3 read-only tools (`status`, `preflight`, `explain_issue`)
 * - 4 approval-gated write tools (`snapshot`, `apply_plan`, `rollback`, `update_plugins`)
 */
export function createModelTools(deps: ModelToolsDependencies): readonly DshModelToolDefinition[] {
  const state = deps.state ?? createHostRuntimeState();

  const statusTool: DshModelToolDefinition = withDshToolMetadata({
    name: MODEL_TOOL_NAMES.STATUS,
    description:
      'Inspect current DeepSeek Harness distribution/version, plugin health summary, quarantined plugins, and recent snapshots (read-only).',
    readOnly: true,
    requiresApproval: false,
    inputSchema: {
      type: 'object',
      properties: {
        profile: {
          type: 'string',
          description: 'Optional DSH profile name (e.g. desktop, web, tui).',
        },
      },
      additionalProperties: false,
    },
    execute: wrapToolExecute(
      { isWriteTool: false, toolName: MODEL_TOOL_NAMES.STATUS, logger: deps.logger },
      async (rawInput) => {
        const input = asRecord(rawInput);
        const profile = parseOptionalProfile(input.profile);

        if (!deps.preflight || !deps.tx) {
          return {
            degraded: true,
            readOnly: true,
            code: 'SERVICE_UNAVAILABLE',
            message:
              'dsh-update-helper is running in read-only degraded mode because PreflightService or TransactionService is not injected.',
          };
        }

        const [env, preferences, quarantined, snapshots, executionState, pendingDesktopPlan] =
          await Promise.all([
            deps.preflight.detectEnvironment(profile ? { profile } : undefined),
            deps.tx.getPreferences(),
            deps.tx.listQuarantined(profile ? { profile } : undefined),
            deps.tx.listSnapshots(profile ? { profile } : undefined),
            deps.tx.getExecutionState(),
            deps.tx.checkPendingDesktopPlan(),
          ]);

        const releaseInfo = await deps.preflight.getLatestReleaseInfo({
          channel: preferences.preferredChannel ?? env.dshChannel,
        });

        let latestReport = state.getLatestReport(env.activeProfile);
        if (!latestReport) {
          try {
            latestReport = await deps.preflight.runPreflight({
              profile: env.activeProfile,
              targetDshVersion: releaseInfo.version,
              offline: releaseInfo.offlineDegraded,
            });
            if (releaseInfo.offlineDegraded && latestReport.offlineDegraded === undefined) {
              latestReport = { ...latestReport, offlineDegraded: true };
            }
            state.recordReport(latestReport);
          } catch {
            latestReport = null;
          }
        }
        const latestSnapshot = snapshots[0] ?? null;

        const updatablePlugins = (latestReport?.plugins ?? [])
          .filter((plugin) => !plugin.quarantined && plugin.availableUpdate !== undefined)
          .map((plugin) => ({
            packageName: plugin.packageName,
            currentVersion: plugin.currentVersion,
            latestCompatibleVersion: plugin.availableUpdate?.latestCompatibleVersion ?? null,
            latestVersion: plugin.availableUpdate?.latestVersion ?? null,
            compatibleWithCurrentDsh: plugin.availableUpdate?.compatibleWithCurrentDsh ?? false,
            ...(plugin.availableUpdate?.incompatibilityReason !== undefined
              ? { incompatibilityReason: plugin.availableUpdate.incompatibilityReason }
              : {}),
            pinned: plugin.pinned,
            source:
              plugin.availableUpdate?.source ?? (plugin.source === 'github' ? 'github' : 'npm'),
          }));
        const updatablePluginsCount = updatablePlugins.filter(
          (item) => item.compatibleWithCurrentDsh && item.latestCompatibleVersion !== null,
        ).length;

        return {
          degraded: false,
          env: {
            platform: env.platform,
            arch: env.arch,
            distribution: env.distribution,
            dshVersion: env.dshVersion,
            dshChannel: env.dshChannel,
            activeProfile: env.activeProfile,
            availableProfiles: env.availableProfiles,
            nodeVersion: env.nodeRuntime.version,
            canSelfUpgradeHostBinary: env.canSelfUpgradeHostBinary,
          },
          target: buildUpgradeTargetInfo(env.dshVersion, releaseInfo),
          updatablePluginsCount,
          updatablePlugins,
          pluginSummary: latestReport
            ? {
                ...latestReport.counts,
                pinned: preferences.pinnedPlugins.length,
                reportId: latestReport.reportId,
                checkedAt: latestReport.generatedAt,
              }
            : {
                total: null,
                blocking: null,
                coUpgradeAvailable: null,
                unknown: null,
                compatible: null,
                quarantined: quarantined.length,
                pinned: preferences.pinnedPlugins.length,
                reportId: null,
                checkedAt: null,
              },
          quarantined: quarantined.map((item) => ({
            packageName: item.packageName,
            displayName: item.displayName,
            previousVersion: item.previousVersion,
            reason: item.reason,
            targetDshVersion: item.targetDshVersion,
            quarantinedAt: item.quarantinedAt,
          })),
          snapshots: {
            count: snapshots.length,
            latest: latestSnapshot
              ? {
                  snapshotId: latestSnapshot.snapshotId,
                  createdAt: latestSnapshot.createdAt,
                  trigger: latestSnapshot.trigger,
                  dshVersion: latestSnapshot.dshVersion,
                  pluginCount: latestSnapshot.pluginCount,
                  note: latestSnapshot.note,
                }
              : null,
          },
          pendingDesktopPlan: pendingDesktopPlan
            ? {
                planId: pendingDesktopPlan.planId,
                fromDshVersion: pendingDesktopPlan.fromDshVersion,
                targetDshVersion: pendingDesktopPlan.targetDshVersion,
                status: pendingDesktopPlan.status,
              }
            : null,
          executionPhase: executionState?.phase ?? 'idle',
        };
      },
    ),
  });

  const preflightTool: DshModelToolDefinition = withDshToolMetadata({
    name: MODEL_TOOL_NAMES.PREFLIGHT,
    description:
      'Run a read-only upgrade compatibility preflight check against a target DeepSeek Harness version and return a compact structured summary card.',
    readOnly: true,
    requiresApproval: false,
    inputSchema: {
      type: 'object',
      properties: {
        targetDshVersion: {
          type: 'string',
          description: 'Optional strict SemVer target DSH version (e.g. 0.4.0-alpha.1).',
        },
        channel: {
          type: 'string',
          enum: ['latest', 'next', 'alpha', 'nightly', 'custom'],
          description: 'Optional release channel when targetDshVersion is omitted.',
        },
        profile: {
          type: 'string',
          description: 'Optional DSH profile name.',
        },
        forceRefresh: {
          type: 'boolean',
          description: 'Force refresh remote release and plugin registry caches.',
        },
      },
      additionalProperties: false,
    },
    execute: wrapToolExecute(
      { isWriteTool: false, toolName: MODEL_TOOL_NAMES.PREFLIGHT, logger: deps.logger },
      async (rawInput) => {
        const input = asRecord(rawInput);
        const targetDshVersion = parseOptionalSemver(input.targetDshVersion, 'targetDshVersion');
        const channel = parseOptionalChannel(input.channel);
        const profile = parseOptionalProfile(input.profile);
        const forceRefresh = parseOptionalBoolean(input.forceRefresh, 'forceRefresh');

        if (!deps.preflight) {
          return {
            degraded: true,
            code: 'SERVICE_UNAVAILABLE',
            message:
              'PreflightService is not available; plugin is running in read-only degraded mode.',
          };
        }

        const report = await deps.preflight.runPreflight({
          ...(targetDshVersion !== undefined ? { targetDshVersion } : {}),
          ...(channel !== undefined ? { channel } : {}),
          ...(profile !== undefined ? { profile } : {}),
          ...(forceRefresh !== undefined ? { forceRefresh } : {}),
        });
        state.recordReport(report);
        return buildPreflightToolPayload(report);
      },
    ),
  });

  const explainIssueTool: DshModelToolDefinition = withDshToolMetadata({
    name: MODEL_TOOL_NAMES.EXPLAIN_ISSUE,
    description:
      'Explain why a specific plugin or breaking-change rule is flagged as incompatible, including source line hits and recommended remediation (read-only).',
    readOnly: true,
    requiresApproval: false,
    inputSchema: {
      type: 'object',
      properties: {
        packageName: {
          type: 'string',
          description: 'Optional npm package name of the affected plugin.',
        },
        ruleId: {
          type: 'string',
          description: 'Optional breaking-change rule ID.',
        },
        targetDshVersion: {
          type: 'string',
          description: 'Optional strict SemVer target DSH version.',
        },
        reportId: {
          type: 'string',
          description: 'Optional reportId from a previous update_helper_preflight call.',
        },
      },
      additionalProperties: false,
    },
    execute: wrapToolExecute(
      { isWriteTool: false, toolName: MODEL_TOOL_NAMES.EXPLAIN_ISSUE, logger: deps.logger },
      async (rawInput) => {
        const input = asRecord(rawInput);
        let packageName: string | undefined;
        if (input.packageName !== undefined) {
          if (typeof input.packageName !== 'string') {
            throw new SecurityValidationError(
              'INVALID_NPM_PACKAGE_NAME',
              'packageName must be a string.',
            );
          }
          packageName = validateNpmPackageName(input.packageName);
        }

        let ruleId: string | undefined;
        if (input.ruleId !== undefined) {
          if (typeof input.ruleId !== 'string') {
            throw new SecurityValidationError('INVALID_IDENTIFIER', 'ruleId must be a string.');
          }
          ruleId = validateSafeIdentifier(input.ruleId, 'ruleId');
        }

        if (!packageName && !ruleId) {
          return {
            found: false,
            code: 'INVALID_REQUEST',
            message: 'Provide at least one of packageName or ruleId to explain an issue.',
          };
        }

        const targetDshVersion = parseOptionalSemver(input.targetDshVersion, 'targetDshVersion');
        let reportId: string | undefined;
        if (input.reportId !== undefined) {
          if (typeof input.reportId !== 'string') {
            throw new SecurityValidationError('INVALID_IDENTIFIER', 'reportId must be a string.');
          }
          reportId = validateSafeIdentifier(input.reportId, 'reportId');
        }

        if (!deps.preflight) {
          return {
            found: false,
            degraded: true,
            code: 'SERVICE_UNAVAILABLE',
            message:
              'PreflightService is not available; plugin is running in read-only degraded mode.',
          };
        }

        const explanation = await deps.preflight.explainIssue({
          ...(ruleId !== undefined ? { ruleId } : {}),
          ...(packageName !== undefined ? { packageName } : {}),
          ...(targetDshVersion !== undefined ? { targetDshVersion } : {}),
        });

        const report = reportId ? state.getReportById(reportId) : state.getLatestReport();
        const matchedPlugin = packageName
          ? report?.plugins.find((plugin) => plugin.packageName === packageName)
          : undefined;

        const staticHits = matchedPlugin
          ? sanitizeStaticHits(
              ruleId
                ? matchedPlugin.staticHits.filter((hit) => hit.ruleId === ruleId)
                : matchedPlugin.staticHits,
            )
          : [];
        const safeGuideUrl = safeOptionalHttpsUrl(explanation.upgradeGuideUrl);

        return {
          found: explanation.found || matchedPlugin !== undefined,
          ...(packageName !== undefined ? { packageName } : {}),
          ...((explanation.ruleId ?? ruleId) ? { ruleId: explanation.ruleId ?? ruleId } : {}),
          title: explanation.title,
          summary: explanation.summary,
          remediation: explanation.remediation,
          ...(explanation.introducedInDsh !== undefined
            ? { introducedInDsh: explanation.introducedInDsh }
            : {}),
          ...(safeGuideUrl !== undefined ? { upgradeGuideUrl: safeGuideUrl } : {}),
          ...(matchedPlugin
            ? {
                risk: matchedPlugin.risk,
                recommendedAction: matchedPlugin.recommendedAction,
                declaredDshRange: matchedPlugin.declaredDshRange,
                reasons: matchedPlugin.reasons,
                coUpgradeCandidate: matchedPlugin.coUpgradeCandidate ?? null,
              }
            : {}),
          staticHits,
        };
      },
    ),
  });

  const snapshotTool: DshModelToolDefinition = withDshToolMetadata({
    name: MODEL_TOOL_NAMES.SNAPSHOT,
    description:
      'Create a zero-secret manual control-plane snapshot before making changes. Requires explicit user approval.',
    readOnly: false,
    requiresApproval: true,
    inputSchema: {
      type: 'object',
      properties: {
        profile: {
          type: 'string',
          description: 'Optional DSH profile name.',
        },
        note: {
          type: 'string',
          description: 'Optional human-readable label for this snapshot.',
        },
      },
      additionalProperties: false,
    },
    execute: wrapToolExecute(
      { isWriteTool: true, toolName: MODEL_TOOL_NAMES.SNAPSHOT, logger: deps.logger },
      async (rawInput, context) => {
        const input = asRecord(rawInput);
        const profile = parseOptionalProfile(input.profile);
        const note = parseOptionalNote(input.note);

        if (!deps.tx) {
          return {
            executed: false,
            degraded: true,
            code: 'SERVICE_UNAVAILABLE',
            message:
              'TransactionService is not available; cannot create snapshot in degraded mode.',
          };
        }

        const approved = await checkExplicitApproval(
          context,
          deps.approvalHook,
          {
            toolName: MODEL_TOOL_NAMES.SNAPSHOT,
            summary: `Create manual snapshot${profile ? ` for profile ${profile}` : ''}`,
            details: { profile: profile ?? 'active', note: note ?? '' },
          },
          deps.logger,
        );

        if (!approved) {
          return {
            executed: false,
            requiresApproval: true,
            code: 'APPROVAL_REQUIRED',
            message:
              'Explicit user approval is required before creating a manual snapshot. Ask the user to approve this action.',
            preview: {
              action: 'create-snapshot',
              profile: profile ?? 'active',
              ...(note !== undefined ? { note } : {}),
            },
          };
        }

        const snapshot = await deps.tx.createSnapshot({
          trigger: 'manual',
          ...(profile !== undefined ? { profile } : {}),
          ...(note !== undefined ? { note } : {}),
        });
        return {
          executed: true,
          snapshot: sanitizeSnapshotForToolOutput(snapshot),
        };
      },
    ),
  });

  const applyPlanTool: DshModelToolDefinition = withDshToolMetadata({
    name: MODEL_TOOL_NAMES.APPLY_PLAN,
    description:
      'Execute a previously generated dry-run UpgradePlan. Strictly requires a valid planId from preflight and explicit user approval.',
    readOnly: false,
    requiresApproval: true,
    inputSchema: {
      type: 'object',
      required: ['planId'],
      properties: {
        planId: {
          type: 'string',
          description: 'Required planId created from a prior preflight dry-run plan.',
        },
        autoRollback: {
          type: 'boolean',
          description: 'Automatically roll back to snapshot if post-upgrade health checks fail.',
        },
      },
      additionalProperties: false,
    },
    execute: wrapToolExecute(
      { isWriteTool: true, toolName: MODEL_TOOL_NAMES.APPLY_PLAN, logger: deps.logger },
      async (rawInput, context) => {
        const input = asRecord(rawInput);
        const rawPlanId = input.planId;
        if (typeof rawPlanId !== 'string' || rawPlanId.trim().length === 0) {
          return {
            executed: false,
            code: 'PLAN_ID_REQUIRED',
            message:
              'Refused to modify host without a valid planId. Run update_helper_preflight first, create a dry-run UpgradePlan, and obtain explicit user approval.',
          };
        }

        const planId = validateSafeIdentifier(rawPlanId, 'planId');
        const autoRollback = parseOptionalBoolean(input.autoRollback, 'autoRollback');

        if (!deps.tx) {
          return {
            executed: false,
            degraded: true,
            code: 'SERVICE_UNAVAILABLE',
            planId,
            message:
              'TransactionService is not available; cannot apply upgrade plan in degraded mode.',
          };
        }

        const plan = await deps.tx.loadPlan(planId);
        if (!plan) {
          return {
            executed: false,
            code: 'PLAN_NOT_FOUND',
            planId,
            message: `UpgradePlan '${planId}' was not found. Run update_helper_preflight and generate a fresh dry-run plan first.`,
          };
        }

        const planSummary = {
          planId: plan.planId,
          reportId: plan.reportId,
          profile: plan.profile,
          track: plan.track,
          fromDshVersion: plan.fromDshVersion,
          targetDshVersion: plan.targetDshVersion,
          isDowngrade: plan.isDowngrade,
          createSnapshot: plan.createSnapshot,
          autoRollback: autoRollback ?? plan.autoRollback,
          actionsCount: plan.actions.length,
          actions: plan.actions.map((action) => ({
            packageName: action.packageName,
            action: action.action,
            currentVersion: action.currentVersion,
            ...(action.targetVersion !== undefined ? { targetVersion: action.targetVersion } : {}),
          })),
        };

        const approved = await checkExplicitApproval(
          context,
          deps.approvalHook,
          {
            toolName: MODEL_TOOL_NAMES.APPLY_PLAN,
            summary: `Apply upgrade plan ${plan.planId} (${plan.fromDshVersion} -> ${plan.targetDshVersion})`,
            details: planSummary,
          },
          deps.logger,
        );

        if (!approved) {
          return {
            executed: false,
            requiresApproval: true,
            code: 'APPROVAL_REQUIRED',
            planId,
            planSummary,
            message:
              'Explicit user approval is required before executing this UpgradePlan. Review the plan summary with the user and confirm first.',
          };
        }

        const executionState = await deps.tx.applyPlan({
          planId,
          ...(autoRollback !== undefined ? { autoRollback } : {}),
          approvedByUser: true,
        });
        state.invalidateReports(plan.profile);
        return {
          executed: true,
          planId,
          executionState,
        };
      },
    ),
  });

  const rollbackTool: DshModelToolDefinition = withDshToolMetadata({
    name: MODEL_TOOL_NAMES.ROLLBACK,
    description:
      'Roll back DSH control-plane files and optionally host binary to a saved snapshot. Displays current vs target version diff and requires explicit user approval.',
    readOnly: false,
    requiresApproval: true,
    inputSchema: {
      type: 'object',
      properties: {
        snapshotId: {
          type: 'string',
          description: 'Optional snapshotId to restore (defaults to latest snapshot).',
        },
        profile: {
          type: 'string',
          description: 'Optional DSH profile name.',
        },
        restoreHostBinary: {
          type: 'boolean',
          description: 'Whether to also downgrade/restore the host binary when supported.',
        },
      },
      additionalProperties: false,
    },
    execute: wrapToolExecute(
      { isWriteTool: true, toolName: MODEL_TOOL_NAMES.ROLLBACK, logger: deps.logger },
      async (rawInput, context) => {
        const input = asRecord(rawInput);
        const profile = parseOptionalProfile(input.profile);
        const restoreHostBinary = parseOptionalBoolean(
          input.restoreHostBinary,
          'restoreHostBinary',
        );

        let snapshotId: string | undefined;
        if (input.snapshotId !== undefined) {
          if (typeof input.snapshotId !== 'string') {
            throw new SecurityValidationError('INVALID_IDENTIFIER', 'snapshotId must be a string.');
          }
          snapshotId = validateSafeIdentifier(input.snapshotId, 'snapshotId');
        }

        if (!deps.tx || !deps.preflight) {
          return {
            executed: false,
            degraded: true,
            code: 'SERVICE_UNAVAILABLE',
            message:
              'PreflightService or TransactionService is not available; cannot perform rollback in degraded mode.',
          };
        }

        const targetSnapshot = snapshotId
          ? await deps.tx.getSnapshot(snapshotId)
          : ((await deps.tx.listSnapshots(profile ? { profile } : undefined))[0] ?? null);

        if (!targetSnapshot) {
          return {
            executed: false,
            code: 'SNAPSHOT_NOT_FOUND',
            ...(snapshotId !== undefined ? { snapshotId } : {}),
            message: snapshotId
              ? `Snapshot '${snapshotId}' was not found.`
              : 'No snapshots are available for rollback.',
          };
        }

        if (profile !== undefined && profile !== targetSnapshot.profile) {
          return {
            executed: false,
            code: 'PROFILE_MISMATCH',
            snapshotId: targetSnapshot.snapshotId,
            message: `Snapshot '${targetSnapshot.snapshotId}' belongs to profile '${targetSnapshot.profile}', not '${profile}'.`,
          };
        }

        const env = await deps.preflight.detectEnvironment({
          profile: targetSnapshot.profile,
        });

        if (
          restoreHostBinary === true &&
          (env.distribution === 'electron-desktop' || !env.canSelfUpgradeHostBinary)
        ) {
          return {
            executed: false,
            code: 'DESKTOP_HOST_BINARY_PROTECTED',
            snapshotId: targetSnapshot.snapshotId,
            message:
              'Refused restoreHostBinary: true on Desktop/non-self-upgradable distribution. Restore control-plane files with restoreHostBinary: false and use the official Desktop installer/updater for the app binary.',
          };
        }

        const resolvedRestoreHostBinary = restoreHostBinary ?? env.canSelfUpgradeHostBinary;
        const latestReport = state.getLatestReport(env.activeProfile);
        const diff = buildRollbackDiff(
          targetSnapshot,
          env.dshVersion,
          env.distribution,
          resolvedRestoreHostBinary,
          latestReport,
        );

        const approved = await checkExplicitApproval(
          context,
          deps.approvalHook,
          {
            toolName: MODEL_TOOL_NAMES.ROLLBACK,
            summary: `Roll back DSH ${diff.currentDshVersion} -> ${diff.targetDshVersion} using snapshot ${diff.snapshotId}`,
            details: diff as unknown as Record<string, unknown>,
          },
          deps.logger,
        );

        if (!approved) {
          return {
            executed: false,
            requiresApproval: true,
            code: 'APPROVAL_REQUIRED',
            diff,
            message:
              'Explicit user approval is required before executing rollback. Review the version and plugin diff with the user and confirm first.',
          };
        }

        const result = await deps.tx.rollback({
          snapshotId: targetSnapshot.snapshotId,
          profile: targetSnapshot.profile,
          restoreHostBinary: resolvedRestoreHostBinary,
          approvedByUser: true,
        });
        state.invalidateReports(targetSnapshot.profile);
        return {
          executed: true,
          diff,
          result,
        };
      },
    ),
  });

  const updatePluginsTool: DshModelToolDefinition = withDshToolMetadata({
    name: MODEL_TOOL_NAMES.UPDATE_PLUGINS,
    description:
      'Safely update one or more installed DSH plugins independently (without modifying DSH host binaries) using an automatic pre-update snapshot and rollback protection. Strictly requires explicit user approval.',
    readOnly: false,
    requiresApproval: true,
    inputSchema: {
      type: 'object',
      properties: {
        plugins: {
          type: 'array',
          description: 'Optional list of specific plugin npm package names to update.',
        },
        all: {
          type: 'boolean',
          description:
            'When true, update all compatible, unpinned, non-quarantined, non-readonly plugins with available updates.',
        },
        profile: {
          type: 'string',
          description: 'Optional DSH profile name.',
        },
        createSnapshot: {
          type: 'boolean',
          description:
            'Create an automatic pre-update snapshot before mutating plugins (default: true).',
        },
        autoRollback: {
          type: 'boolean',
          description:
            'Automatically roll back to the pre-update snapshot on failure (default: true).',
        },
        respectPinned: {
          type: 'boolean',
          description:
            'Skip pinned plugins during update (defaults to true when all: true, false when explicit plugins are specified).',
        },
      },
      additionalProperties: false,
    },
    execute: wrapToolExecute(
      { isWriteTool: true, toolName: MODEL_TOOL_NAMES.UPDATE_PLUGINS, logger: deps.logger },
      async (rawInput, context) => {
        const input = asRecord(rawInput);
        const profile = parseOptionalProfile(input.profile);
        const all = parseOptionalBoolean(input.all, 'all') ?? false;
        const createSnapshot = parseOptionalBoolean(input.createSnapshot, 'createSnapshot') ?? true;
        const autoRollback = parseOptionalBoolean(input.autoRollback, 'autoRollback') ?? true;
        const respectPinned = parseOptionalBoolean(input.respectPinned, 'respectPinned');

        const requestedPlugins: string[] = [];
        if (input.plugins !== undefined) {
          if (!Array.isArray(input.plugins)) {
            throw new ToolInputError(
              'INVALID_REQUEST',
              'plugins must be an array of package names.',
            );
          }
          if (input.plugins.length > MAX_PLUGIN_UPDATE_ITEMS) {
            throw new ToolInputError(
              'INVALID_REQUEST',
              `plugins exceeds maximum batch size of ${MAX_PLUGIN_UPDATE_ITEMS}.`,
            );
          }
          const seen = new Set<string>();
          for (const entry of input.plugins) {
            if (typeof entry !== 'string') {
              throw new SecurityValidationError(
                'INVALID_NPM_PACKAGE_NAME',
                'Every entry in plugins must be a string.',
              );
            }
            const safePkg = validateNpmPackageName(entry);
            if (!seen.has(safePkg)) {
              seen.add(safePkg);
              requestedPlugins.push(safePkg);
            }
          }
        }

        if (!all && requestedPlugins.length === 0) {
          return {
            executed: false,
            code: 'INVALID_REQUEST',
            message: 'Specify plugins (non-empty package name array) or all: true.',
          };
        }

        if (!deps.preflight || !deps.tx || typeof deps.tx.updatePlugins !== 'function') {
          return {
            executed: false,
            degraded: true,
            code: 'SERVICE_UNAVAILABLE',
            message:
              'PreflightService or TransactionService.updatePlugins is not available; cannot update plugins in degraded mode.',
          };
        }

        const env = await deps.preflight.detectEnvironment(profile ? { profile } : undefined);
        let report = state.getLatestReport(env.activeProfile);
        if (!report || report.offlineDegraded === true) {
          report = await deps.preflight.runPreflight({
            profile: env.activeProfile,
            offline: false,
          });
          state.recordReport(report);
        }
        if (report.offlineDegraded === true) {
          return {
            executed: false,
            code: 'COMPATIBILITY_CHECK_UNAVAILABLE',
            profile: env.activeProfile,
            message:
              'Unable to verify upstream plugin updates online (offline degraded). Check network connectivity and retry.',
          };
        }

        const effectiveRespectPinned = respectPinned ?? all;
        const pluginByName = new Map(
          report.plugins.map((assessment) => [assessment.packageName, assessment]),
        );

        const plannedUpdates: Array<{
          readonly packageName: string;
          readonly fromVersion: string;
          readonly toVersion: string;
          readonly source: 'npm' | 'github';
        }> = [];
        const skippedPlugins: Array<{ readonly packageName: string; readonly reason: string }> = [];
        const incompatiblePlugins: Array<{
          readonly packageName: string;
          readonly currentVersion: string;
          readonly latestVersion: string | null;
          readonly reason: string;
        }> = [];

        if (all) {
          for (const plugin of report.plugins) {
            if (plugin.quarantined) {
              continue;
            }
            if (
              plugin.source === 'home-readonly' ||
              plugin.source === 'local-link' ||
              plugin.source === 'tarball'
            ) {
              continue;
            }
            const available = plugin.availableUpdate;
            if (!available) {
              continue;
            }
            if (!available.compatibleWithCurrentDsh || !available.latestCompatibleVersion) {
              skippedPlugins.push({
                packageName: plugin.packageName,
                reason:
                  available.incompatibilityReason ??
                  `Latest version requires a different DSH version (current DSH: ${env.dshVersion}).`,
              });
              continue;
            }
            if (effectiveRespectPinned && plugin.pinned) {
              skippedPlugins.push({
                packageName: plugin.packageName,
                reason: 'Plugin is pinned; skipped because respectPinned is enabled.',
              });
              continue;
            }
            plannedUpdates.push({
              packageName: plugin.packageName,
              fromVersion: plugin.currentVersion,
              toVersion: available.latestCompatibleVersion,
              source: available.source,
            });
          }
        } else {
          for (const pkgName of requestedPlugins) {
            const plugin = pluginByName.get(pkgName);
            if (!plugin) {
              skippedPlugins.push({
                packageName: pkgName,
                reason: `Plugin '${pkgName}' is not installed in profile '${env.activeProfile}'.`,
              });
              continue;
            }
            if (
              plugin.source === 'home-readonly' ||
              plugin.source === 'local-link' ||
              plugin.source === 'tarball'
            ) {
              skippedPlugins.push({
                packageName: pkgName,
                reason: `Plugin source '${plugin.source}' does not support automatic updates.`,
              });
              continue;
            }
            if (plugin.quarantined) {
              skippedPlugins.push({
                packageName: pkgName,
                reason: 'Plugin is currently quarantined; restore it before updating.',
              });
              continue;
            }
            if (effectiveRespectPinned && plugin.pinned) {
              skippedPlugins.push({
                packageName: pkgName,
                reason: 'Plugin is pinned; skipped because respectPinned is enabled.',
              });
              continue;
            }
            const available = plugin.availableUpdate;
            if (
              available &&
              (!available.compatibleWithCurrentDsh || !available.latestCompatibleVersion)
            ) {
              incompatiblePlugins.push({
                packageName: pkgName,
                currentVersion: plugin.currentVersion,
                latestVersion: available.latestVersion ?? null,
                reason:
                  available.incompatibilityReason ??
                  `Available update is incompatible with current DSH ${env.dshVersion}.`,
              });
              continue;
            }
            if (!available?.latestCompatibleVersion) {
              skippedPlugins.push({
                packageName: pkgName,
                reason: 'Plugin is already at the latest compatible version.',
              });
              continue;
            }
            plannedUpdates.push({
              packageName: pkgName,
              fromVersion: plugin.currentVersion,
              toVersion: available.latestCompatibleVersion,
              source: available.source,
            });
          }
        }

        if (incompatiblePlugins.length > 0 && plannedUpdates.length === 0) {
          return {
            executed: false,
            code: 'INCOMPATIBLE_PLUGIN_UPDATE',
            profile: env.activeProfile,
            incompatiblePlugins,
            message:
              'Refused to update plugin(s) whose newer release is incompatible with the current DeepSeek Harness version.',
          };
        }

        if (plannedUpdates.length === 0) {
          return {
            executed: false,
            ok: true,
            code: 'NO_UPDATES_AVAILABLE',
            profile: env.activeProfile,
            updates: [],
            skipped: skippedPlugins,
            message: 'No compatible plugin updates are available for the current DSH version.',
          };
        }

        const preview = {
          action: 'update-plugins',
          profile: env.activeProfile,
          currentDshVersion: env.dshVersion,
          createSnapshot,
          autoRollback,
          respectPinned: effectiveRespectPinned,
          snapshotProtectionNotice: createSnapshot
            ? 'An automatic zero-secret control-plane snapshot will be created before updating plugins, with automatic rollback on failure.'
            : 'Automatic pre-update snapshot creation is disabled for this request.',
          updates: plannedUpdates.map((item) => ({
            packageName: item.packageName,
            fromVersion: item.fromVersion,
            toVersion: item.toVersion,
            transition: `${item.fromVersion} → ${item.toVersion}`,
            source: item.source,
          })),
          skipped: skippedPlugins,
          ...(incompatiblePlugins.length > 0 ? { incompatible: incompatiblePlugins } : {}),
        };

        const approved = await checkExplicitApproval(
          context,
          deps.approvalHook,
          {
            toolName: MODEL_TOOL_NAMES.UPDATE_PLUGINS,
            summary: `Update ${plannedUpdates.length} plugin(s) in profile ${env.activeProfile}: ${plannedUpdates.map((u) => `${u.packageName} (${u.fromVersion} -> ${u.toVersion})`).join(', ')}`,
            details: preview,
          },
          deps.logger,
        );

        if (!approved) {
          return {
            executed: false,
            requiresApproval: true,
            code: 'APPROVAL_REQUIRED',
            preview,
            message:
              'Explicit user approval is required before updating plugins. Review the planned version transitions, skipped plugins, and snapshot protection notice with the user first.',
          };
        }

        const rawResult = await deps.tx.updatePlugins({
          profile: env.activeProfile,
          plugins: plannedUpdates.map((item) => ({
            packageName: item.packageName,
            targetVersion: item.toVersion,
            source: item.source,
          })),
          createSnapshot,
          autoRollback,
          respectPinned: effectiveRespectPinned,
          approvedByUser: true,
        });
        state.invalidateReports(env.activeProfile);

        const preRejectedFailed: FailedPluginOutcome[] = incompatiblePlugins.map((item) => ({
          packageName: item.packageName,
          error: item.reason,
        }));
        const mergedFailed: FailedPluginOutcome[] = [...rawResult.failed, ...preRejectedFailed];
        const mergedSkippedByPkg = new Map<string, SkippedPluginOutcome>();
        for (const item of skippedPlugins) {
          mergedSkippedByPkg.set(item.packageName, item);
        }
        for (const item of rawResult.skipped) {
          mergedSkippedByPkg.set(item.packageName, item);
        }
        const mergedSkipped: SkippedPluginOutcome[] = [...mergedSkippedByPkg.values()];

        let finalResult: UpdatePluginsResult = rawResult;
        if (preRejectedFailed.length > 0) {
          const preRejectSummary = preRejectedFailed
            .map((item) => `${item.packageName}: ${item.error}`)
            .join('; ');
          const mergedError = rawResult.error
            ? `${rawResult.error}; ${preRejectSummary}`
            : preRejectSummary;
          finalResult = {
            ...rawResult,
            success: rawResult.updated.length > 0,
            failed: mergedFailed,
            error: mergedError,
          };
        }

        const partialSuccess = finalResult.updated.length > 0 && finalResult.failed.length > 0;
        const updatedList = finalResult.updated
          .map((item) => `${item.packageName} (${item.fromVersion} -> ${item.toVersion})`)
          .join(', ');
        const failedList = finalResult.failed
          .map((item) => `${item.packageName}: ${item.error}`)
          .join('; ');
        const snapshotPart = finalResult.snapshotId ? ` (snapshot: ${finalResult.snapshotId})` : '';

        let summary: string;
        if (partialSuccess) {
          summary = `Updated ${finalResult.updated.length} plugin(s) (${updatedList}); ${finalResult.failed.length} plugin(s) failed without affecting other updates (${failedList})${snapshotPart}.`;
        } else if (finalResult.updated.length > 0) {
          const skippedPart = mergedSkipped.length > 0 ? `; ${mergedSkipped.length} skipped` : '';
          summary = `Updated ${finalResult.updated.length} plugin(s) (${updatedList})${skippedPart}${snapshotPart}.`;
        } else if (finalResult.failed.length > 0) {
          const rollbackPart = finalResult.rolledBack
            ? ` (automatically rolled back to snapshot ${finalResult.snapshotId ?? ''})`
            : '';
          summary = `Failed to update ${finalResult.failed.length} plugin(s) (${failedList})${rollbackPart}.`;
        } else {
          summary = `No plugins were updated (${mergedSkipped.length} skipped).`;
        }

        return {
          executed: true,
          partialSuccess,
          summary,
          updated: finalResult.updated,
          failed: finalResult.failed,
          skipped: mergedSkipped,
          result: finalResult,
        };
      },
    ),
  });

  return [
    statusTool,
    preflightTool,
    explainIssueTool,
    snapshotTool,
    applyPlanTool,
    rollbackTool,
    updatePluginsTool,
  ];
}

function invokeDisposable(disposable: unknown): void {
  if (typeof disposable === 'function') {
    (disposable as () => void)();
  } else if (
    disposable &&
    typeof disposable === 'object' &&
    'dispose' in disposable &&
    typeof (disposable as { dispose?: unknown }).dispose === 'function'
  ) {
    (disposable as { dispose: () => void }).dispose();
  }
}

function disposeAll(disposables: unknown[]): void {
  while (disposables.length > 0) {
    const handle = disposables.pop();
    try {
      invokeDisposable(handle);
    } catch {
      // Ignore teardown errors during unload.
    }
  }
}

type DefineToolResolution =
  | { readonly kind: 'sync'; readonly defineTool: DshDefineToolFn }
  | { readonly kind: 'esm-async' }
  | { readonly kind: 'absent' };

const DSH_TOOLS_PACKAGE = '@deepseek-ai/dsh-tools';

function tryResolveDshDefineToolSync(): DefineToolResolution {
  const requireCandidates = [createRequire(import.meta.url)];
  try {
    requireCandidates.push(createRequire(path.join(process.cwd(), 'package.json')));
  } catch {
    // Ignore invalid cwd fallback.
  }

  for (const req of requireCandidates) {
    let resolvedPath: string;
    try {
      resolvedPath = req.resolve(DSH_TOOLS_PACKAGE);
    } catch {
      continue;
    }

    try {
      const loaded = req(resolvedPath) as { readonly defineTool?: unknown } | null;
      if (typeof loaded?.defineTool === 'function') {
        return { kind: 'sync', defineTool: loaded.defineTool as DshDefineToolFn };
      }
      return { kind: 'absent' };
    } catch (error) {
      const code = (error as { readonly code?: unknown } | null)?.code;
      if (code === 'ERR_REQUIRE_ESM' || code === 'ERR_REQUIRE_ASYNC_MODULE') {
        return { kind: 'esm-async' };
      }
      return { kind: 'absent' };
    }
  }

  return { kind: 'absent' };
}

/**
 * Registers all 7 `update_helper_*` Model Tools on a DSH tools service and returns a teardown handle.
 * - For real DSH `ctx.tools.register`, wraps tools with `@deepseek-ai/dsh-tools`'s `defineTool(...)`
 *   when installed (optional soft dependency, zero error when absent) and otherwise registers
 *   structurally `defineTool`-compatible definitions with `parameters`, `output.render`, and `execute`.
 * - Preserves synchronous `registerTool` / `addTool` registration and rolls back already-registered
 *   tools if any registration throws.
 */
export function registerModelTools(
  toolsService: DshToolsServiceLike,
  deps: ModelToolsDependencies,
): () => void {
  const useRegister =
    typeof toolsService.register === 'function' && typeof toolsService.registerTool !== 'function';
  const registerFn: ((tool: unknown) => unknown) | null = useRegister
    ? (toolsService.register?.bind(toolsService) ?? null)
    : typeof toolsService.registerTool === 'function'
      ? toolsService.registerTool.bind(toolsService)
      : typeof toolsService.register === 'function'
        ? toolsService.register.bind(toolsService)
        : typeof toolsService.addTool === 'function'
          ? toolsService.addTool.bind(toolsService)
          : null;

  if (!registerFn) {
    deps.logger?.warn(
      '[dsh-update-helper/modelTools] Tools service exposes none of register, registerTool, or addTool.',
    );
    return () => undefined;
  }

  const tools = createModelTools(deps);
  const disposables: unknown[] = [];
  let disposed = false;

  const registerAllWithWrapper = (defineToolFn?: DshDefineToolFn): void => {
    try {
      for (const tool of tools) {
        if (disposed) {
          disposeAll(disposables);
          return;
        }
        const payload = defineToolFn ? defineToolFn(toDefineToolInput(tool)) : tool;
        const handle: unknown = registerFn(payload);
        if (handle !== undefined && handle !== null) {
          if (disposed) {
            invokeDisposable(handle);
          } else {
            disposables.push(handle as DshDisposable);
          }
        }
      }
    } catch (error) {
      disposeAll(disposables);
      throw error;
    }
  };

  if (useRegister) {
    if (deps.defineTool) {
      registerAllWithWrapper(deps.defineTool);
    } else {
      const resolution = tryResolveDshDefineToolSync();
      if (resolution.kind === 'sync') {
        registerAllWithWrapper(resolution.defineTool);
      } else if (resolution.kind === 'esm-async') {
        void (async () => {
          let dynamicDefineTool: DshDefineToolFn | undefined;
          try {
            const specifier: string = DSH_TOOLS_PACKAGE;
            const mod = (await import(specifier)) as { readonly defineTool?: unknown } | null;
            if (typeof mod?.defineTool === 'function') {
              dynamicDefineTool = mod.defineTool as DshDefineToolFn;
            }
          } catch {
            // Optional dependency absent or failed to load; fall back to plain defineTool-compatible shape.
          }
          if (disposed) {
            return;
          }
          try {
            registerAllWithWrapper(dynamicDefineTool);
          } catch (error) {
            deps.logger?.error(
              '[dsh-update-helper/modelTools] Failed to register model tools asynchronously:',
              error instanceof Error ? error.message : String(error),
            );
          }
        })();
      } else {
        registerAllWithWrapper();
      }
    }
  } else {
    registerAllWithWrapper(deps.defineTool);
  }

  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    disposeAll(disposables);
  };
}
