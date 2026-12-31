import type {
  BreakingRuleset,
  DoctorReport,
  DshReleaseChannel,
  HostEnvironmentInfo,
  PendingDesktopPlan,
  PluginCompatibilityAssessment,
  PluginFiberState,
  PreflightReport,
  QuarantineRecord,
  ReleaseInfo,
  RollbackResult,
  SnapshotManifest,
  SnapshotTrigger,
  UpdatePluginsResult,
  UpgradeExecutionState,
  UpgradePlan,
  UpgradePlanPluginAction,
  UpgradeTargetInfo,
  UserPreferences,
} from './types.js';

// ---------------------------------------------------------------------------
// 1. Canonical Route, Tool, and Slot Identifiers (Shared across Lanes C & D)
// ---------------------------------------------------------------------------

export const API_BASE_PATH = '/dsh-update-helper/api' as const;

export const API_ROUTES = {
  STATUS: `${API_BASE_PATH}/status`,
  PREFLIGHT: `${API_BASE_PATH}/preflight`,
  PLUGIN_TOGGLE: `${API_BASE_PATH}/plugins/toggle`,
  PLUGIN_PIN: `${API_BASE_PATH}/plugins/pin`,
  PLUGIN_UPDATE: `${API_BASE_PATH}/plugins/update`,
  QUARANTINE_RESTORE: `${API_BASE_PATH}/plugins/quarantine-restore`,
  SNAPSHOTS: `${API_BASE_PATH}/snapshots`,
  ROLLBACK: `${API_BASE_PATH}/rollback`,
  PLAN: `${API_BASE_PATH}/plan`,
  APPLY: `${API_BASE_PATH}/apply`,
  EXECUTION_STATE: `${API_BASE_PATH}/execution-state`,
  PENDING_PLAN_CANCEL: `${API_BASE_PATH}/pending-plan/cancel`,
} as const;

export const MODEL_TOOL_NAMES = {
  STATUS: 'update_helper_status',
  PREFLIGHT: 'update_helper_preflight',
  EXPLAIN_ISSUE: 'update_helper_explain_issue',
  SNAPSHOT: 'update_helper_snapshot',
  APPLY_PLAN: 'update_helper_apply_plan',
  ROLLBACK: 'update_helper_rollback',
  UPDATE_PLUGINS: 'update_helper_update_plugins',
} as const;

export const DSH_SLOT_IDS = {
  SETTINGS_SECTION_ID: 'dsh-update-helper',
  SETTINGS_SECTION_GROUP: 'plugins',
  SETTINGS_SECTION_ORDER: 120,
  PLUGINS_TAB_ID: 'dsh-update-helper',
  PLUGINS_TAB_ORDER: 5,
  REGISTRANT: 'dsh-update-helper',
  TOOLVIEW_KEY: MODEL_TOOL_NAMES.PREFLIGHT,
} as const;

// ---------------------------------------------------------------------------
// 2. Service Layer Contracts (Implemented by Lanes A & B, Consumed by Lane C)
// ---------------------------------------------------------------------------

export interface PreflightOptions {
  readonly targetDshVersion?: string;
  readonly channel?: DshReleaseChannel;
  readonly profile?: string;
  readonly forceRefresh?: boolean;
  readonly offline?: boolean;
}

export interface IssueExplanation {
  readonly found: boolean;
  readonly title: string;
  readonly summary: string;
  readonly remediation: string;
  readonly ruleId?: string;
  readonly introducedInDsh?: string;
  readonly upgradeGuideUrl?: string;
}

export interface PreflightService {
  detectEnvironment(options?: { readonly profile?: string }): Promise<HostEnvironmentInfo>;
  getLatestReleaseInfo(options?: {
    readonly channel?: DshReleaseChannel;
    readonly forceRefresh?: boolean;
  }): Promise<ReleaseInfo>;
  runPreflight(options?: PreflightOptions): Promise<PreflightReport>;
  explainIssue(input: {
    readonly ruleId?: string;
    readonly packageName?: string;
    readonly targetDshVersion?: string;
  }): Promise<IssueExplanation>;
  loadBreakingRules(): Promise<BreakingRuleset>;
}

export interface CreateSnapshotOptions {
  readonly profile?: string;
  readonly trigger?: SnapshotTrigger;
  readonly targetDshVersion?: string;
  readonly note?: string;
}

export interface CreatePlanInput {
  readonly reportId: string;
  readonly profile?: string;
  readonly targetDshVersion: string;
  readonly createSnapshot?: boolean;
  readonly autoRollback?: boolean;
  readonly actions: readonly UpgradePlanPluginAction[];
  readonly hostBlockersAcknowledged?: boolean;
}

export interface ApplyPlanInput {
  readonly planId: string;
  readonly waitPid?: number;
  readonly autoRollback?: boolean;
  readonly approvedByUser?: boolean;
}

export interface RollbackInput {
  readonly snapshotId?: string;
  readonly profile?: string;
  readonly restoreHostBinary?: boolean;
  readonly approvedByUser?: boolean;
}

export interface QuarantineRestoreUpgradeTarget {
  readonly targetVersion?: string;
  readonly source?: 'npm' | 'github';
  readonly githubSpec?: string;
}

export interface RestoreQuarantinedInput {
  readonly profile?: string;
  readonly packageNames?: readonly string[];
  readonly all?: boolean;
  readonly upgradeBeforeRestore?: boolean;
  readonly upgradeTargets?: Readonly<Record<string, QuarantineRestoreUpgradeTarget>>;
}

export interface CancelPendingDesktopHandoffInput {
  readonly profile?: string;
  readonly approvedByUser?: boolean;
}

export interface CancelPendingDesktopHandoffResult {
  readonly cancelled: boolean;
  readonly planId: string;
  readonly profile: string;
  readonly snapshotId: string;
  readonly restoredFromSnapshot: boolean;
  readonly restoredPlugins: readonly string[];
  readonly warnings: readonly string[];
}

export interface RestoreQuarantinedResult {
  readonly restored: readonly string[];
  readonly failed: readonly {
    readonly packageName: string;
    readonly error: string;
  }[];
}

export interface TogglePluginInput {
  readonly profile?: string;
  readonly packageName: string;
  readonly enabled: boolean;
  readonly forceEnableQuarantined?: boolean;
}

export interface SetPluginPinnedInput {
  readonly packageName: string;
  readonly pinned: boolean;
}

export interface PluginUpdateItemDto {
  readonly packageName: string;
  readonly targetVersion?: string;
  readonly source?: 'npm' | 'github';
}

export interface UpdatePluginsRequestDto {
  readonly profile?: string;
  readonly plugins: readonly PluginUpdateItemDto[];
  readonly createSnapshot?: boolean;
  readonly autoRollback?: boolean;
  readonly respectPinned?: boolean;
}

export interface UpdatePluginsInput extends UpdatePluginsRequestDto {
  readonly approvedByUser?: boolean;
}

export interface TransactionService {
  createSnapshot(options?: CreateSnapshotOptions): Promise<SnapshotManifest>;
  listSnapshots(options?: { readonly profile?: string }): Promise<readonly SnapshotManifest[]>;
  getSnapshot(snapshotId: string): Promise<SnapshotManifest | null>;
  createPlan(input: CreatePlanInput): Promise<UpgradePlan>;
  loadPlan(planId: string): Promise<UpgradePlan | null>;
  applyPlan(input: ApplyPlanInput): Promise<UpgradeExecutionState>;
  getExecutionState(): Promise<UpgradeExecutionState | null>;
  rollback(input: RollbackInput): Promise<RollbackResult>;
  listQuarantined(options?: { readonly profile?: string }): Promise<readonly QuarantineRecord[]>;
  restoreQuarantined(input: RestoreQuarantinedInput): Promise<RestoreQuarantinedResult>;
  togglePlugin(input: TogglePluginInput): Promise<{
    readonly packageName: string;
    readonly enabled: boolean;
  }>;
  setPluginPinned(input: SetPluginPinnedInput): Promise<{
    readonly packageName: string;
    readonly pinned: boolean;
  }>;
  updatePlugins?(input: UpdatePluginsInput): Promise<UpdatePluginsResult>;
  getPreferences(): Promise<UserPreferences>;
  enterSafeMode(options?: { readonly profile?: string }): Promise<{
    readonly snapshot: SnapshotManifest;
    readonly disabledPlugins: readonly string[];
  }>;
  runDoctor(options?: { readonly profile?: string; readonly fix?: boolean }): Promise<DoctorReport>;
  checkPendingDesktopPlan(): Promise<PendingDesktopPlan | null>;
  resumePendingDesktopPlan(): Promise<UpgradeExecutionState | null>;
  cancelPendingDesktopHandoff?(
    input?: CancelPendingDesktopHandoffInput,
  ): Promise<CancelPendingDesktopHandoffResult>;
}

// ---------------------------------------------------------------------------
// 3. HTTP / RPC DTO Contracts (Shared between Host API & Client UI)
// ---------------------------------------------------------------------------

export interface ApiErrorResponse {
  readonly ok: false;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

export interface StatusResponseDto {
  readonly env: HostEnvironmentInfo;
  readonly target: UpgradeTargetInfo;
  readonly plugins: readonly PluginCompatibilityAssessment[];
  readonly quarantined: readonly QuarantineRecord[];
  readonly snapshots: readonly SnapshotManifest[];
  readonly preferences: UserPreferences;
  readonly executionState: UpgradeExecutionState | null;
  readonly pendingDesktopPlan: PendingDesktopPlan | null;
}

export interface PreflightRequestDto {
  readonly targetDshVersion?: string;
  readonly channel?: DshReleaseChannel;
  readonly profile?: string;
  readonly forceRefresh?: boolean;
}

export interface PluginToggleRequestDto {
  readonly profile?: string;
  readonly packageName: string;
  readonly enabled: boolean;
  readonly forceEnableQuarantined?: boolean;
}

export interface PluginPinRequestDto {
  readonly packageName: string;
  readonly pinned: boolean;
}

export interface QuarantineRestoreRequestDto {
  readonly profile?: string;
  readonly packageNames?: readonly string[];
  readonly all?: boolean;
  readonly upgradeBeforeRestore?: boolean;
}

export interface CreateSnapshotRequestDto {
  readonly profile?: string;
  readonly note?: string;
}

export interface RollbackRequestDto {
  readonly snapshotId?: string;
  readonly profile?: string;
  readonly restoreHostBinary?: boolean;
}

export interface CreatePlanRequestDto {
  readonly reportId: string;
  readonly profile?: string;
  readonly targetDshVersion: string;
  readonly createSnapshot?: boolean;
  readonly autoRollback?: boolean;
  readonly actions: readonly UpgradePlanPluginAction[];
  readonly hostBlockersAcknowledged?: boolean;
}

export interface ApplyPlanRequestDto {
  readonly planId: string;
  readonly autoRollback?: boolean;
}

export interface CancelPendingPlanRequestDto {
  readonly profile?: string;
}

// ---------------------------------------------------------------------------
// 4. Soft-Dependency Structural Host Types (Zero hard imports on DSH packages)
// ---------------------------------------------------------------------------

export type DshDisposable = (() => void) | { readonly dispose: () => void };

export interface DshEventOptions {
  readonly prepend?: boolean;
}

export interface DshLoggerLike {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
}

export interface DshLoaderEntryLike {
  readonly options: {
    readonly id?: string;
    readonly name?: string;
    readonly [key: string]: unknown;
  };
  readonly disabled?: boolean;
}

export interface DshLoaderLike {
  entries(): Iterable<DshLoaderEntryLike>;
}

export interface DshBundleInfoLike {
  readonly name: string;
  readonly version?: string;
  readonly update?: 'registry' | 'git';
  readonly updatable?: boolean;
  readonly enabled?: boolean;
}

export interface DshPluginManagerLike {
  listBundles?(): Promise<readonly DshBundleInfoLike[]>;
  listVersions?(packageName: string): Promise<readonly string[]>;
  installBundle?(spec: string): Promise<unknown>;
  updateBundle?(packageName: string, options?: Record<string, unknown>): Promise<unknown>;
  writePluginEnabled?(pluginId: string, enabled: boolean): Promise<void>;
}

export interface DshPluginInventoryEntryLike {
  readonly id: string;
  readonly name?: string;
  readonly packageName?: string;
  readonly state: PluginFiberState;
  readonly diagnostic?: string;
}

export interface DshPluginInventoryLike {
  listPlugins?():
    | Promise<readonly DshPluginInventoryEntryLike[]>
    | readonly DshPluginInventoryEntryLike[];
  entries?(): Iterable<DshPluginInventoryEntryLike>;
}

export interface DshHttpRequestLike {
  readonly method: string;
  readonly path: string;
  readonly url?: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly query?: Readonly<Record<string, string | string[] | undefined>>;
  readonly body?: unknown;
}

export interface DshHttpResponseLike {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

export interface DshWebRouteDefinition {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly path: string;
  readonly auth: 'required' | 'optional' | 'none';
  readonly handler: (req: DshHttpRequestLike) => Promise<DshHttpResponseLike> | DshHttpResponseLike;
}

export interface DshNodeHttpRequestLike {
  readonly method?: string;
  readonly url?: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly readableEnded?: boolean;
  readonly complete?: boolean;
  readonly readableLength?: number;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  once?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  pause?(): unknown;
  resume?(): unknown;
  destroy?(error?: Error): unknown;
}

export interface DshNodeHttpResponseLike {
  readonly headersSent?: boolean;
  readonly writableEnded?: boolean;
  readonly destroyed?: boolean;
  statusCode?: number;
  setHeader?(name: string, value: string | number | readonly string[]): unknown;
  writeHead?(statusCode: number, headers?: Readonly<Record<string, string | string[]>>): unknown;
  end(chunk?: string | Uint8Array): unknown;
}

export interface DshWebServerPrefixRouteDefinition {
  readonly kind: 'prefix' | 'exact';
  readonly path: string;
  readonly auth?: 'required' | 'anonymous' | 'deny';
  readonly handler: (
    req: DshNodeHttpRequestLike,
    res: DshNodeHttpResponseLike,
    peer?: unknown,
  ) => void | Promise<void>;
}

export interface DshWebServerLike {
  /** Real DSH v0.2/v0.3/v0.4 prefix/exact Node HTTP route registration. */
  register?(route: DshWebServerPrefixRouteDefinition): unknown;
  /** Returns an optional `DshDisposable` teardown handle. */
  registerRoute?(route: DshWebRouteDefinition): unknown;
  /** Returns an optional `DshDisposable` teardown handle. */
  addRoute?(route: DshWebRouteDefinition): unknown;
  /** Optional legacy route registration alias. */
  route?(route: DshWebRouteDefinition): unknown;
}

export interface DshConnectionRejectionLike {
  readonly status?: number;
  readonly statusCode?: number;
  readonly code?: string;
  readonly message?: string;
  readonly reason?: string;
}

export interface DshConnectionAdmitResultLike extends DshConnectionRejectionLike {
  readonly ok?: boolean;
  readonly admitted?: boolean;
}

export interface DshConnectionLike {
  readonly requestRejection?:
    | DshConnectionRejectionLike
    | string
    | boolean
    | null
    | ((
        req: DshNodeHttpRequestLike,
        peer?: unknown,
      ) =>
        | DshConnectionRejectionLike
        | string
        | boolean
        | null
        | undefined
        | Promise<DshConnectionRejectionLike | string | boolean | null | undefined>);
  readonly admit?: (
    req: DshNodeHttpRequestLike,
    peer?: unknown,
  ) =>
    | boolean
    | DshConnectionAdmitResultLike
    | null
    | undefined
    | Promise<boolean | DshConnectionAdmitResultLike | null | undefined>;
}

export interface DshToolParameterDefinition {
  readonly type: string;
  readonly required?: boolean;
  readonly description?: string;
  readonly enum?: readonly string[];
}

export interface DshToolRenderBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface DshToolOutputDefinition {
  readonly schema: Readonly<{ readonly type: 'json' }>;
  readonly render: (args: unknown, value: unknown) => readonly DshToolRenderBlock[];
}

export interface DshToolExecutionContextLike {
  readonly approved?: boolean;
  readonly confirm?: (request: unknown) => unknown | Promise<unknown>;
  readonly requestApproval?: (request: unknown) => unknown | Promise<unknown>;
  readonly askApproval?: (request: unknown) => unknown | Promise<unknown>;
  readonly [key: string]: unknown;
}

export interface DshDefineToolInput {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, DshToolParameterDefinition>>;
  readonly output: DshToolOutputDefinition;
  readonly execute: (
    input: Record<string, unknown>,
    context?: DshToolExecutionContextLike,
  ) => Promise<unknown>;
}

export type DshDefineToolFn = (definition: DshDefineToolInput) => unknown;

export interface DshModelToolDefinition extends DshDefineToolInput {
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnly?: boolean;
  readonly requiresApproval?: boolean;
}

export interface DshToolsServiceLike {
  /** Returns an optional `DshDisposable` teardown handle. */
  registerTool?(tool: DshModelToolDefinition): unknown;
  /** Real DSH tools registration method accepting `defineTool(...)` definitions. */
  register?(tool: unknown): unknown;
  /** Optional legacy tool registration alias. */
  addTool?(tool: DshModelToolDefinition): unknown;
}

export interface DshSlotRegistrationOptions {
  readonly name: string;
  readonly id?: string;
  readonly key?: string;
  readonly group?: string;
  readonly order?: number;
  readonly label?: string | (() => string);
  readonly registrant?: string;
  readonly [key: string]: unknown;
}

export interface DshSlotsLike {
  /** Real DSH slot registration returning a disposer. */
  register?(options: DshSlotRegistrationOptions, render: (props: never) => unknown): unknown;
  /**
   * Real DSH callback form (`slots.inject(name, () => slots.register(...))`)
   * and legacy stub object form (`slots.inject(name, specObj)`).
   */
  inject(
    slotName: string,
    entryOrFactory: (() => unknown) | Readonly<Record<string, unknown>>,
  ): unknown;
}

export interface DshHostContextLike {
  /** Soft-dependency injection; callback and return may provide an optional `DshDisposable`. */
  inject(deps: readonly string[], callback: (ctx: DshHostContextLike) => unknown): unknown;
  /** Event subscription using v0.2/v0.3/v0.4-safe `DshEventOptions` object form. */
  on?(event: string, listener: (...args: unknown[]) => unknown, options?: DshEventOptions): unknown;
  /** One-shot event subscription using v0.2/v0.3/v0.4-safe `DshEventOptions` object form. */
  once?(
    event: string,
    listener: (...args: unknown[]) => unknown,
    options?: DshEventOptions,
  ): unknown;
  /** Cordis v4 scoped effect cleanup registration. */
  effect?(callback: () => (() => void) | undefined): unknown;
  /** Cordis v4 dynamic service lookup. */
  get?(name: string): unknown;
  logger?(name: string): DshLoggerLike;
  readonly loader?: DshLoaderLike;
  readonly pluginManager?: DshPluginManagerLike;
  readonly pluginInventory?: DshPluginInventoryLike;
  readonly webServer?: DshWebServerLike;
  readonly webserver?: DshWebServerLike;
  readonly connection?: DshConnectionLike;
  readonly tools?: DshToolsServiceLike;
  readonly slots?: DshSlotsLike;
  readonly [key: string]: unknown;
}

/**
 * Cordis v4 strict-proxy-safe optional service lookup.
 * - Prefers `ctx.get(key)` inside `try/catch` whenever `typeof ctx.get === 'function'`,
 *   and NEVER falls through to `ctx[key]` on a Cordis v4 Proxy (where direct access to
 *   uninjected services synchronously throws `cannot get property "<name>" without inject`).
 * - Falls back to reading `ctx[key]` inside `try/catch` ONLY when `typeof ctx.get !== 'function'`
 *   (e.g., lightweight unit-test stubs without `.get`).
 */
export function safeGetOptionalService<T>(
  ctx: DshHostContextLike | undefined,
  serviceKey: string,
  includeRemoteAliases = false,
): T | undefined {
  if (!ctx || typeof ctx !== 'object') {
    return undefined;
  }

  const candidates = includeRemoteAliases
    ? [serviceKey, `remote:${serviceKey}`, `remote.${serviceKey}`]
    : [serviceKey];

  let getFn: unknown;
  try {
    getFn = ctx.get;
  } catch {
    getFn = undefined;
  }

  if (typeof getFn === 'function') {
    for (const key of candidates) {
      try {
        const value = (getFn as (name: string) => unknown).call(ctx, key);
        if (value !== undefined && value !== null) {
          return value as T;
        }
      } catch {
        // Ignore dynamic service lookup errors for absent optional services.
      }
    }
    return undefined;
  }

  for (const key of candidates) {
    try {
      const value = (ctx as Record<string, unknown>)[key];
      if (value !== undefined && value !== null) {
        return value as T;
      }
    } catch {
      // Ignore strict proxy property access errors for uninjected optional services.
    }
  }
  return undefined;
}
