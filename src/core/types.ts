/**
 * Frozen Stage 0 core data contracts for `dsh-update-helper`.
 * Shared across Lane A (Engine), Lane B (Transactions), Lane C (Host & CLI), and Lane D (Client UI).
 */

// ---------------------------------------------------------------------------
// 1. Host Environment & Release Metadata
// ---------------------------------------------------------------------------

export type DshDistributionKind =
  | 'electron-desktop'
  | 'npm-global'
  | 'pnpm-global'
  | 'npx-ephemeral'
  | 'git-source'
  | 'unknown';

export type DshReleaseChannel = 'latest' | 'next' | 'alpha' | 'nightly' | 'custom';

export interface NodeRuntimeInfo {
  readonly executablePath: string;
  readonly version: string;
  readonly source: 'current-process' | 'system-path' | 'desktop-bundled';
}

export interface HostEnvironmentInfo {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly distribution: DshDistributionKind;
  readonly dshVersion: string;
  readonly dshChannel: DshReleaseChannel;
  readonly installDir: string | null;
  readonly dshHomeDir: string;
  readonly activeProfile: string;
  readonly profileDir: string;
  readonly availableProfiles: readonly string[];
  readonly nodeRuntime: NodeRuntimeInfo;
  /** True only for npm/pnpm global installs; Desktop binaries MUST be updated via official updater. */
  readonly canSelfUpgradeHostBinary: boolean;
  readonly detectedAt: string;
}

export interface ReleaseInfo {
  readonly version: string;
  readonly channel: DshReleaseChannel;
  readonly publishedAt?: string;
  readonly requiredNodeRange?: string;
  readonly releaseNotesUrl?: string;
  readonly breakingChangesCount?: number;
  readonly breakingHighlights?: readonly string[];
  readonly offlineDegraded: boolean;
  readonly checkedAt: string;
}

export interface UpgradeTargetInfo {
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly channel: DshReleaseChannel;
  readonly isUpToDate: boolean;
  readonly isDowngrade: boolean;
  readonly publishedAt?: string;
  readonly releaseNotesUrl?: string;
  readonly breakingChangesCount: number;
  readonly offlineDegraded: boolean;
  readonly lastCheckedAt: string;
}

// ---------------------------------------------------------------------------
// 2. Preflight Report, Host Safety Gates & Plugin Compatibility
// ---------------------------------------------------------------------------

export type PluginSourceKind =
  | 'official-optional'
  | 'npm'
  | 'github'
  | 'tarball'
  | 'local-link'
  | 'home-readonly';

export type PluginRiskLevel = 'blocking' | 'co-upgrade-available' | 'unknown' | 'compatible';

export type PluginFiberState =
  | 'active'
  | 'failed'
  | 'disabled'
  | 'loading'
  | 'pending'
  | 'disposed'
  | 'unloading'
  | 'unknown';

export type PluginRecommendedAction = 'keep' | 'co-upgrade' | 'quarantine' | 'skip-pinned';

export type HostGateCode =
  | 'NODE_VERSION_TOO_LOW'
  | 'WINDOWS_WORKSPACE_IN_INSTALL_DIR'
  | 'CORE_PACKAGE_SHADOWED'
  | 'ACTIVE_PROCESS_LOCK'
  | 'ACTIVE_LONG_CONNECTIONS'
  | 'EXEMPTIONS_WILL_EXPIRE';

export type HostGateSeverity = 'blocker' | 'warning' | 'info';

export interface HostGateFinding {
  readonly code: HostGateCode;
  readonly severity: HostGateSeverity;
  readonly title: string;
  readonly detail: string;
  readonly remediation: string;
  readonly evidencePaths?: readonly string[];
}

export interface StaticScanHit {
  readonly ruleId: string;
  readonly severity: 'high' | 'medium' | 'info';
  readonly introducedInDsh: string;
  readonly symbolOrPattern: string;
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
  readonly upgradeGuideUrl?: string;
}

export interface PluginCoUpgradeCandidate {
  readonly version: string;
  readonly source: 'npm' | 'github';
  readonly githubRef?: string;
  readonly githubSpec?: string;
  readonly publishedAt?: string;
  readonly changelogSummary?: string;
  readonly requiresBuildScript?: boolean;
}

export interface PluginUpdateInfo {
  readonly latestCompatibleVersion?: string;
  readonly latestVersion?: string;
  readonly source: 'npm' | 'github';
  readonly compatibleWithCurrentDsh: boolean;
  readonly incompatibilityReason?: string;
  readonly publishedAt?: string;
  readonly changelogSummary?: string;
  readonly requiresBuildScript?: boolean;
}

export interface PluginWarnings {
  readonly hasNativeAddon: boolean;
  readonly hasDoubleMount: boolean;
  readonly shadowsCorePackages: readonly string[];
  readonly overridesPresetOrProjection: boolean;
}

export interface PluginCommunityMeta {
  readonly catalogSource: 'awesome-dsh-plugin';
  readonly stars?: number;
  readonly downloads?: number;
  readonly capabilities?: readonly string[];
  readonly capabilityRedLines?: readonly string[];
  readonly dshPluginAppUrl: string;
}

export interface PluginInventoryEntry {
  readonly id: string;
  readonly packageName: string;
  readonly displayName: string;
  readonly source: PluginSourceKind;
  readonly currentVersion: string;
  readonly enabled: boolean;
  readonly pinned: boolean;
  readonly quarantined: boolean;
  readonly fiberState: PluginFiberState;
  readonly diagnostic?: string;
  readonly declaredDshRange: string | null;
  readonly installPath?: string;
}

export interface PluginCompatibilityAssessment {
  readonly id: string;
  readonly packageName: string;
  readonly displayName: string;
  readonly source: PluginSourceKind;
  readonly currentVersion: string;
  readonly enabled: boolean;
  readonly pinned: boolean;
  readonly quarantined: boolean;
  readonly fiberState: PluginFiberState;
  readonly risk: PluginRiskLevel;
  readonly reasons: readonly string[];
  readonly evidenceBadges: readonly string[];
  readonly declaredDshRange: string | null;
  readonly coUpgradeCandidate?: PluginCoUpgradeCandidate;
  readonly availableUpdate?: PluginUpdateInfo;
  readonly staticHits: readonly StaticScanHit[];
  readonly warnings: PluginWarnings;
  readonly communityMeta?: PluginCommunityMeta;
  readonly recommendedAction: PluginRecommendedAction;
}

export interface PreflightCounts {
  readonly total: number;
  readonly blocking: number;
  readonly coUpgradeAvailable: number;
  readonly unknown: number;
  readonly compatible: number;
  readonly quarantined: number;
}

export interface PreflightReport {
  readonly reportId: string;
  readonly generatedAt: string;
  readonly durationMs: number;
  readonly env: HostEnvironmentInfo;
  readonly targetDshVersion: string;
  readonly isDowngrade: boolean;
  readonly hostGates: readonly HostGateFinding[];
  readonly hasHardHostBlocker: boolean;
  readonly breakingChangesSummary: readonly string[];
  readonly plugins: readonly PluginCompatibilityAssessment[];
  readonly counts: PreflightCounts;
  readonly catalogDegraded: boolean;
  /** True when preflight ran offline or upstream registry metadata could not be verified online. */
  readonly offlineDegraded?: boolean;
}

// ---------------------------------------------------------------------------
// 3. Snapshots, Quarantine, Preferences & Dual-Track Execution State
// ---------------------------------------------------------------------------

export type SnapshotTrigger = 'auto-upgrade' | 'manual' | 'safe-mode' | 'pre-rollback';

export interface SnapshotFileEntry {
  readonly relativePath: string;
  readonly originalPath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface SnapshotManifest {
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly trigger: SnapshotTrigger;
  readonly profile: string;
  readonly dshVersion: string;
  readonly targetDshVersion?: string;
  readonly distribution: DshDistributionKind;
  readonly nodeVersion: string;
  readonly pluginCount: number;
  readonly enabledPlugins: readonly string[];
  readonly files: readonly SnapshotFileEntry[];
  readonly totalSizeBytes: number;
  readonly note?: string;
}

export interface QuarantineRecord {
  readonly id: string;
  readonly packageName: string;
  readonly displayName: string;
  readonly previousVersion: string;
  readonly previousEnabled: boolean;
  readonly quarantinedAt: string;
  readonly reason: string;
  readonly targetDshVersion: string;
  readonly snapshotId?: string;
  readonly availableUpgradeVersion?: string;
}

export interface UserPreferences {
  readonly pinnedPlugins: readonly string[];
  readonly trackedPlugins?: readonly string[];
  readonly preferredChannel?: DshReleaseChannel;
  readonly lastCheckedAt?: string;
  readonly lastKnownLatestVersion?: string;
}

export type UpgradeTrack = 'cli-detached' | 'electron-desktop';

export type UpgradePluginDecision = 'keep' | 'co-upgrade' | 'quarantine' | 'skip-pinned';

export interface UpgradePlanPluginAction {
  readonly id: string;
  readonly packageName: string;
  readonly action: UpgradePluginDecision;
  readonly currentVersion: string;
  readonly targetVersion?: string;
  readonly source?: 'npm' | 'github';
  readonly reason?: string;
}

export interface UpgradePlan {
  readonly planId: string;
  readonly reportId: string;
  readonly createdAt: string;
  readonly profile: string;
  readonly track: UpgradeTrack;
  readonly fromDshVersion: string;
  readonly targetDshVersion: string;
  readonly isDowngrade: boolean;
  readonly createSnapshot: boolean;
  readonly autoRollback: boolean;
  readonly actions: readonly UpgradePlanPluginAction[];
  readonly hostBlockersAcknowledged?: boolean;
}

export interface PendingDesktopPlan {
  readonly planId: string;
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly profile: string;
  readonly fromDshVersion: string;
  readonly targetDshVersion: string;
  readonly coUpgradePlugins: readonly UpgradePlanPluginAction[];
  readonly quarantinedPlugins: readonly string[];
  readonly status: 'awaiting-desktop-restart' | 'resuming' | 'completed' | 'failed';
}

export type UpgradeStepId = 'snapshot' | 'quarantine' | 'co-upgrade' | 'host-upgrade' | 'watchdog';

export type UpgradeStepStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'waiting-user';

export interface UpgradeStepState {
  readonly id: UpgradeStepId;
  readonly title: string;
  readonly status: UpgradeStepStatus;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  readonly summary?: string;
  readonly detailLog?: string;
  readonly error?: string;
}

export type UpgradeExecutionPhase =
  | 'idle'
  | 'prepared'
  | 'running'
  | 'awaiting-desktop-restart'
  | 'committed'
  | 'rolled-back'
  | 'failed';

export interface UpgradeExecutionState {
  readonly executionId: string;
  readonly planId: string;
  readonly track: UpgradeTrack;
  readonly profile: string;
  readonly fromDshVersion: string;
  readonly targetDshVersion: string;
  readonly phase: UpgradeExecutionPhase;
  readonly progressPercent: number;
  readonly snapshotId?: string;
  readonly currentStepId?: UpgradeStepId;
  readonly steps: readonly UpgradeStepState[];
  readonly currentLogLine?: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt?: string;
  readonly failedPlugins?: readonly string[];
  readonly error?: string;
}

export interface LockfileRecord {
  readonly pid: number;
  readonly startedAt: string;
  readonly operation: string;
  readonly profile: string;
  readonly hostname?: string;
}

export interface RollbackResult {
  readonly success: boolean;
  readonly snapshotId: string;
  readonly profile: string;
  readonly restoredDshVersion: string;
  readonly restoredFiles: readonly string[];
  readonly restoredPlugins: readonly string[];
  readonly hostDowngraded: boolean;
  readonly warnings: readonly string[];
  readonly error?: string;
}

export interface UpdatedPluginOutcome {
  readonly packageName: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly source: 'npm' | 'github';
}

export interface SkippedPluginOutcome {
  readonly packageName: string;
  readonly reason: string;
}

export interface FailedPluginOutcome {
  readonly packageName: string;
  readonly error: string;
}

export interface UpdatePluginsResult {
  readonly success: boolean;
  readonly profile: string;
  readonly snapshotId?: string;
  readonly updated: readonly UpdatedPluginOutcome[];
  readonly skipped: readonly SkippedPluginOutcome[];
  readonly failed: readonly FailedPluginOutcome[];
  readonly rolledBack: boolean;
  readonly restartRecommended: boolean;
  readonly error?: string;
}

export interface DoctorIssue {
  readonly code: string;
  readonly severity: 'error' | 'warning' | 'info';
  readonly message: string;
  readonly path?: string;
  readonly fixable: boolean;
  readonly fixed?: boolean;
  readonly remediation: string;
}

export interface DoctorReport {
  readonly checkedAt: string;
  readonly profile: string;
  readonly healthy: boolean;
  readonly issues: readonly DoctorIssue[];
  readonly detectedBakFiles: readonly string[];
  readonly pendingPlanPresent: boolean;
  readonly staleLockDetected: boolean;
}

// ---------------------------------------------------------------------------
// 4. Breaking-Changes Ruleset
// ---------------------------------------------------------------------------

export type BreakingRuleCategory =
  | 'cordis-api'
  | 'removed-package'
  | 'removed-export'
  | 'event-or-service'
  | 'config-key'
  | 'client-ui'
  | 'packaging-risk'
  | 'native-addon';

export type BreakingRuleTargetKind =
  | 'source-code'
  | 'package-manifest'
  | 'cordis-patch'
  | 'file-tree';

export interface BreakingRulePattern {
  readonly regex: string;
  readonly flags?: string;
  readonly symbolOrPattern: string;
}

export interface BreakingRule {
  readonly id: string;
  readonly title: string;
  readonly titleZh?: string;
  readonly category: BreakingRuleCategory;
  readonly severity: 'high' | 'medium' | 'info';
  readonly introducedInDsh: string;
  readonly affectedRange: string;
  readonly crossVersion: boolean;
  readonly targetKind: BreakingRuleTargetKind;
  readonly fileGlobs: readonly string[];
  readonly manifestSections?: readonly string[];
  readonly patterns: readonly BreakingRulePattern[];
  readonly description: string;
  readonly remediation: string;
  readonly remediationZh?: string;
  readonly upgradeGuideUrl: string;
}

export interface BreakingRuleset {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly generatedAt: string;
  readonly sourceRepo: string;
  readonly minDshVersion: string;
  readonly maxDshVersion: string;
  readonly rules: readonly BreakingRule[];
}

// ---------------------------------------------------------------------------
// 5. CLI Exit Codes
// ---------------------------------------------------------------------------

export const CLI_EXIT_CODES = {
  /** Success / fully compatible. */
  OK: 0,
  /** Generic runtime or validation error. */
  RUNTIME_ERROR: 1,
  /** Preflight detected blocking plugin(s) or a hard host blocker. */
  PREFLIGHT_BLOCKED: 2,
  /** Concurrent lock held by another process or host exit wait timed out. */
  LOCK_OR_TIMEOUT: 3,
  /** Upgrade failed and automatic rollback succeeded. */
  UPGRADE_FAILED_ROLLED_BACK: 4,
  /** Upgrade failed and rollback also failed; manual intervention required. */
  UPGRADE_FAILED_ROLLBACK_FAILED: 5,
} as const;

export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];
