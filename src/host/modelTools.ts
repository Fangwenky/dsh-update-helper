import {
  DSH_SLOT_IDS,
  type DshDisposable,
  type DshLoggerLike,
  type DshModelToolDefinition,
  type DshToolsServiceLike,
  MODEL_TOOL_NAMES,
  type PreflightService,
  type TransactionService,
} from '../core/contracts.js';
import type {
  DshReleaseChannel,
  PluginCompatibilityAssessment,
  PreflightReport,
  SnapshotManifest,
  StaticScanHit,
} from '../core/types.js';
import {
  CONTROL_CHARS_RE,
  SecurityValidationError,
  sanitizeHttpsUrl,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/validators.js';
import {
  type HostRuntimeState,
  buildUpgradeTargetInfo,
  createHostRuntimeState,
  sanitizeErrorMessage,
} from './httpApi.js';

const VALID_CHANNELS = new Set<DshReleaseChannel>(['latest', 'next', 'alpha', 'nightly', 'custom']);
const MAX_NOTE_LENGTH = 500;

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
    throw new Error(`${field} must be a boolean.`);
  }
  return value;
}

function parseOptionalChannel(value: unknown): DshReleaseChannel | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || !VALID_CHANNELS.has(value as DshReleaseChannel)) {
    throw new Error('channel must be one of: latest, next, alpha, nightly, custom.');
  }
  return value as DshReleaseChannel;
}

function parseOptionalNote(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > MAX_NOTE_LENGTH || CONTROL_CHARS_RE.test(value)) {
    throw new Error(
      `note must be a string up to ${MAX_NOTE_LENGTH} characters without control characters.`,
    );
  }
  return value;
}

function safeOptionalHttpsUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  try {
    return sanitizeHttpsUrl(rawUrl);
  } catch {
    return undefined;
  }
}

/**
 * Resolves explicit user approval strictly from the host tool execution context or host approval
 * hook — NEVER trusting AI-supplied tool arguments alone.
 */
async function checkExplicitApproval(
  context: { readonly approved?: boolean; readonly [key: string]: unknown } | undefined,
  approvalHook: ToolApprovalHook | undefined,
  request: ToolApprovalRequest,
): Promise<boolean> {
  if (context?.approved === true) {
    return true;
  }
  if (approvalHook) {
    return (await approvalHook(request)) === true;
  }
  return false;
}

function buildPreflightToolPayload(report: PreflightReport): PreflightToolCardPayload {
  const blockingPlugins = report.plugins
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

  const coUpgradePlugins = report.plugins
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

  const unknownPlugins = report.plugins
    .filter((plugin) => plugin.risk === 'unknown')
    .map((plugin) => ({
      packageName: plugin.packageName,
      displayName: plugin.displayName,
      currentVersion: plugin.currentVersion,
      reasons: plugin.reasons,
      recommendedAction: plugin.recommendedAction,
    }));

  let nextStepHint: string;
  if (report.hasHardHostBlocker) {
    nextStepHint =
      'Resolve the blocking host safety gate(s) before generating or applying an upgrade plan.';
  } else if (report.counts.blocking > 0 || report.counts.coUpgradeAvailable > 0) {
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
    counts: report.counts,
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
 * Builds all 6 canonical `update_helper_*` Model Tools:
 * - 3 read-only tools (`status`, `preflight`, `explain_issue`)
 * - 3 approval-gated write tools (`snapshot`, `apply_plan`, `rollback`)
 */
export function createModelTools(deps: ModelToolsDependencies): readonly DshModelToolDefinition[] {
  const state = deps.state ?? createHostRuntimeState();

  const statusTool: DshModelToolDefinition = {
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
    execute: async (rawInput) => {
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

      const latestReport = state.getLatestReport(env.activeProfile);
      const latestSnapshot = snapshots[0] ?? null;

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
  };

  const preflightTool: DshModelToolDefinition = {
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
    execute: async (rawInput) => {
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
  };

  const explainIssueTool: DshModelToolDefinition = {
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
    execute: async (rawInput) => {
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
  };

  const snapshotTool: DshModelToolDefinition = {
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
    execute: async (rawInput, context) => {
      const input = asRecord(rawInput);
      const profile = parseOptionalProfile(input.profile);
      const note = parseOptionalNote(input.note);

      const approved = await checkExplicitApproval(context, deps.approvalHook, {
        toolName: MODEL_TOOL_NAMES.SNAPSHOT,
        summary: `Create manual snapshot${profile ? ` for profile ${profile}` : ''}`,
        details: { profile: profile ?? 'active', note: note ?? '' },
      });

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

      if (!deps.tx) {
        return {
          executed: false,
          degraded: true,
          code: 'SERVICE_UNAVAILABLE',
          message: 'TransactionService is not available; cannot create snapshot in degraded mode.',
        };
      }

      const snapshot = await deps.tx.createSnapshot({
        trigger: 'manual',
        ...(profile !== undefined ? { profile } : {}),
        ...(note !== undefined ? { note } : {}),
      });
      return {
        executed: true,
        snapshot,
      };
    },
  };

  const applyPlanTool: DshModelToolDefinition = {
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
    execute: async (rawInput, context) => {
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

      let planId: string;
      try {
        planId = validateSafeIdentifier(rawPlanId, 'planId');
      } catch (error) {
        return {
          executed: false,
          code: 'INVALID_IDENTIFIER',
          message: sanitizeErrorMessage(
            error instanceof Error ? error.message : 'Invalid planId format.',
          ),
        };
      }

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

      const approved = await checkExplicitApproval(context, deps.approvalHook, {
        toolName: MODEL_TOOL_NAMES.APPLY_PLAN,
        summary: `Apply upgrade plan ${plan.planId} (${plan.fromDshVersion} -> ${plan.targetDshVersion})`,
        details: planSummary,
      });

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
  };

  const rollbackTool: DshModelToolDefinition = {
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
    execute: async (rawInput, context) => {
      const input = asRecord(rawInput);
      const profile = parseOptionalProfile(input.profile);
      const restoreHostBinary = parseOptionalBoolean(input.restoreHostBinary, 'restoreHostBinary');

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

      const env = await deps.preflight.detectEnvironment({
        profile: profile ?? targetSnapshot.profile,
      });
      const resolvedRestoreHostBinary = restoreHostBinary ?? env.canSelfUpgradeHostBinary;
      const latestReport = state.getLatestReport(env.activeProfile);
      const diff = buildRollbackDiff(
        targetSnapshot,
        env.dshVersion,
        env.distribution,
        resolvedRestoreHostBinary,
        latestReport,
      );

      const approved = await checkExplicitApproval(context, deps.approvalHook, {
        toolName: MODEL_TOOL_NAMES.ROLLBACK,
        summary: `Roll back DSH ${diff.currentDshVersion} -> ${diff.targetDshVersion} using snapshot ${diff.snapshotId}`,
        details: diff as unknown as Record<string, unknown>,
      });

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
        profile: profile ?? targetSnapshot.profile,
        restoreHostBinary: resolvedRestoreHostBinary,
        approvedByUser: true,
      });
      state.invalidateReports(profile ?? targetSnapshot.profile);
      return {
        executed: true,
        diff,
        result,
      };
    },
  };

  return [statusTool, preflightTool, explainIssueTool, snapshotTool, applyPlanTool, rollbackTool];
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

/**
 * Registers all 6 `update_helper_*` Model Tools on a DSH tools service and returns a teardown handle.
 */
export function registerModelTools(
  toolsService: DshToolsServiceLike,
  deps: ModelToolsDependencies,
): () => void {
  const registerFn =
    typeof toolsService.registerTool === 'function'
      ? toolsService.registerTool.bind(toolsService)
      : typeof toolsService.register === 'function'
        ? toolsService.register.bind(toolsService)
        : null;

  if (!registerFn) {
    deps.logger?.warn(
      '[dsh-update-helper/modelTools] Tools service exposes neither registerTool nor register.',
    );
    return () => undefined;
  }

  const tools = createModelTools(deps);
  const disposables: unknown[] = [];

  for (const tool of tools) {
    const handle: unknown = registerFn(tool);
    if (handle !== undefined && handle !== null) {
      disposables.push(handle as DshDisposable);
    }
  }

  let disposed = false;
  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    while (disposables.length > 0) {
      const handle = disposables.pop();
      try {
        invokeDisposable(handle);
      } catch {
        // Ignore teardown errors during unload.
      }
    }
  };
}
