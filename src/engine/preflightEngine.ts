import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { parseDocument } from 'yaml';
import {
  type DshHostContextLike,
  type DshPluginInventoryLike,
  type IssueExplanation,
  type PreflightOptions,
  type PreflightService,
  safeGetOptionalService,
} from '../core/contracts.js';
import {
  resolveProfileControlFiles,
  resolveQuarantineFile,
  resolveUpdateHelperPaths,
} from '../core/paths.js';
import { assertPathWithinRoot } from '../core/security.js';
import type {
  BreakingRuleset,
  DshReleaseChannel,
  HostEnvironmentInfo,
  PluginCompatibilityAssessment,
  PluginFiberState,
  PluginRiskLevel,
  PluginSourceKind,
  PluginUpdateInfo,
  PreflightCounts,
  PreflightReport,
  QuarantineRecord,
  ReleaseInfo,
  StaticScanHit,
  UpgradeTargetInfo,
  UserPreferences,
} from '../core/types.js';
import {
  extractValidatedGitHubOwnerRepo,
  normalizeGitHubPluginSpec,
  sanitizeHttpsUrl,
  validateNpmPackageName,
  validateSemverVersion,
} from '../core/validators.js';
import { CommunityCatalogClient, toPluginCommunityMeta } from './communityCatalog.js';
import { type HostDetectorDeps, detectHostEnvironment } from './hostDetector.js';
import {
  DEFAULT_REQUIRED_NODE_RANGE,
  type HostSafetyGateInput,
  type ShadowedPackageEvidence,
  evaluateHostSafetyGates,
  hasHardHostBlocker,
} from './hostSafetyGate.js';
import {
  type PluginCandidateQuery,
  RegistryClient,
  type RegistryClientOptions,
} from './registryClient.js';
import {
  type PluginPackageManifestLike,
  classifyPluginSource,
  evaluatePluginCompatibility,
  readCompatibilityExemptionsFile,
} from './semverCompat.js';
import {
  extractShadowedCorePackagesFromManifest,
  loadBreakingRuleset,
  scanCordisPatchFile,
  scanNodeModulesForCoreShadowing,
  scanPluginDirectory,
  selectActiveBreakingRules,
} from './staticScanner.js';

const MAX_CONTROL_FILE_BYTES = 1024 * 1024; // 1 MiB
const SELF_PACKAGE_NAMES = new Set<string>(['dsh-update-helper', '@fangwenky/dsh-update-helper']);

export interface DiscoveredPluginRecord {
  readonly id: string;
  readonly packageName: string;
  readonly displayName: string;
  readonly source: PluginSourceKind;
  readonly currentVersion: string;
  readonly enabled: boolean;
  readonly pinned: boolean;
  readonly quarantined: boolean;
  readonly fiberState: PluginFiberState;
  readonly installPath?: string;
  readonly githubSpec?: string;
  readonly manifest: PluginPackageManifestLike;
  readonly profileCordisMountCount?: number;
}

export interface PreflightEngineOptions {
  readonly hostDetectorDeps?: HostDetectorDeps;
  readonly registryClient?: RegistryClient;
  readonly registryOptions?: RegistryClientOptions;
  readonly communityCatalog?: CommunityCatalogClient;
  readonly breakingRulesPath?: string;
  readonly hostContext?: DshHostContextLike;
  readonly dshHomeDir?: string;
  readonly cwd?: string;
  readonly workspacePaths?: readonly string[];
  readonly activeLongConnectionsCount?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly discoverPlugins?: (
    env: HostEnvironmentInfo,
  ) => Promise<readonly DiscoveredPluginRecord[]>;
  readonly now?: () => Date;
}

export interface EngineStatusSummary {
  readonly env: HostEnvironmentInfo;
  readonly target: UpgradeTargetInfo;
  readonly report: PreflightReport;
}

interface ComputedPreflightBundle {
  readonly report: PreflightReport;
  readonly releaseInfo: ReleaseInfo;
}

const RISK_SORT_ORDER: Readonly<Record<PluginRiskLevel, number>> = {
  blocking: 0,
  'co-upgrade-available': 1,
  unknown: 2,
  compatible: 3,
};

function readBoundedUtf8Safe(
  filePath: string,
  maxBytes: number = MAX_CONTROL_FILE_BYTES,
): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      return null;
    }
    return fs.readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

function readJsonFileSafe(filePath: string): unknown | null {
  const rawText = readBoundedUtf8Safe(filePath, MAX_CONTROL_FILE_BYTES);
  if (rawText === null) {
    return null;
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    return null;
  }
}

function readPreferencesSafe(dshHomeDir: string): UserPreferences {
  try {
    const { preferencesFile } = resolveUpdateHelperPaths(dshHomeDir);
    const raw = readJsonFileSafe(preferencesFile);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { pinnedPlugins: [] };
    }
    const rec = raw as Record<string, unknown>;
    const pinnedPlugins = Array.isArray(rec.pinnedPlugins)
      ? rec.pinnedPlugins.filter((item): item is string => typeof item === 'string')
      : [];
    return {
      pinnedPlugins,
      trackedPlugins: Array.isArray(rec.trackedPlugins)
        ? rec.trackedPlugins.filter((item): item is string => typeof item === 'string')
        : undefined,
      preferredChannel:
        typeof rec.preferredChannel === 'string'
          ? (rec.preferredChannel as DshReleaseChannel)
          : undefined,
      lastCheckedAt: typeof rec.lastCheckedAt === 'string' ? rec.lastCheckedAt : undefined,
      lastKnownLatestVersion:
        typeof rec.lastKnownLatestVersion === 'string' ? rec.lastKnownLatestVersion : undefined,
    };
  } catch {
    return { pinnedPlugins: [] };
  }
}

function readQuarantineRecordsSafe(
  dshHomeDir: string,
  profile: string,
): readonly QuarantineRecord[] {
  try {
    const qFile = resolveQuarantineFile(dshHomeDir, profile);
    const raw = readJsonFileSafe(qFile);
    if (Array.isArray(raw)) {
      return raw.filter((item): item is QuarantineRecord =>
        Boolean(item && typeof item === 'object'),
      );
    }
    if (raw && typeof raw === 'object') {
      const rec = raw as Record<string, unknown>;
      if (Array.isArray(rec.records)) {
        return rec.records.filter((item): item is QuarantineRecord =>
          Boolean(item && typeof item === 'object'),
        );
      }
    }
    return [];
  } catch {
    return [];
  }
}

interface CordisPatchSummary {
  readonly disabledByKey: ReadonlyMap<string, boolean>;
  readonly mountCountByPackage: ReadonlyMap<string, number>;
  readonly idByPackage: ReadonlyMap<string, string>;
  readonly explicitEnabledInsertKeys: ReadonlySet<string>;
}

function parseCordisPatchSummary(patchFilePath: string): CordisPatchSummary {
  const disabledByKey = new Map<string, boolean>();
  const mountCountByPackage = new Map<string, number>();
  const idByPackage = new Map<string, string>();
  const explicitEnabledInsertKeys = new Set<string>();

  try {
    const raw = readBoundedUtf8Safe(patchFilePath, MAX_CONTROL_FILE_BYTES);
    if (raw === null) {
      return { disabledByKey, mountCountByPackage, idByPackage, explicitEnabledInsertKeys };
    }
    const doc = parseDocument(raw, {
      customTags: [
        {
          tag: 'tag:yaml.org,2002:js',
          resolve(str: string) {
            return { __js: str };
          },
        },
      ],
    });
    const parsed = doc.toJS() as unknown;
    if (!Array.isArray(parsed)) {
      return { disabledByKey, mountCountByPackage, idByPackage, explicitEnabledInsertKeys };
    }

    for (const op of parsed) {
      if (!op || typeof op !== 'object') {
        continue;
      }
      const opRec = op as Record<string, unknown>;
      const isInsert = opRec.insert !== undefined;
      const rawTargets = isInsert ? opRec.insert : opRec.update;
      const entries = Array.isArray(rawTargets)
        ? (rawTargets as unknown[])
        : rawTargets && typeof rawTargets === 'object'
          ? [rawTargets]
          : [];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') {
          continue;
        }
        const rec = entry as Record<string, unknown>;
        const name = typeof rec.name === 'string' ? rec.name.trim() : '';
        const id = typeof rec.id === 'string' ? rec.id.trim() : '';
        const key = name || id;
        if (!key) {
          continue;
        }
        if (isInsert) {
          mountCountByPackage.set(key, (mountCountByPackage.get(key) ?? 0) + 1);
          if (rec.disabled !== true) {
            if (name) {
              explicitEnabledInsertKeys.add(name);
            }
            if (id) {
              explicitEnabledInsertKeys.add(id);
            }
          }
        }
        if (id && name && !idByPackage.has(name)) {
          idByPackage.set(name, id);
        }
        if (typeof rec.disabled === 'boolean') {
          if (name) {
            disabledByKey.set(name, rec.disabled);
          }
          if (id) {
            disabledByKey.set(id, rec.disabled);
          }
        }
      }
    }
  } catch {
    // Ignore malformed cordis.patch.yml during read-only inspection
  }

  return { disabledByKey, mountCountByPackage, idByPackage, explicitEnabledInsertKeys };
}

function isSymlinkOutsideDir(rootDir: string, candidatePath: string): boolean {
  try {
    const lstat = fs.lstatSync(candidatePath);
    if (!lstat.isSymbolicLink()) {
      return false;
    }
    assertPathWithinRoot(rootDir, candidatePath);
    return false;
  } catch {
    return true;
  }
}

async function readHostInventoryMap(
  hostContext?: DshHostContextLike,
): Promise<ReadonlyMap<string, { readonly id: string; readonly state: PluginFiberState }>> {
  const map = new Map<string, { readonly id: string; readonly state: PluginFiberState }>();
  const inv = safeGetOptionalService<DshPluginInventoryLike>(hostContext, 'pluginInventory', true);
  if (!inv) {
    return map;
  }
  try {
    const items = inv.listPlugins ? await inv.listPlugins() : inv.entries ? [...inv.entries()] : [];
    for (const item of items) {
      const key = item.packageName ?? item.name ?? item.id;
      if (key) {
        map.set(key, { id: item.id, state: item.state });
      }
    }
  } catch {
    // Soft-dependency failure must never break preflight
  }
  return map;
}

async function defaultDiscoverPlugins(
  env: HostEnvironmentInfo,
  hostContext?: DshHostContextLike,
): Promise<readonly DiscoveredPluginRecord[]> {
  const controlFiles = resolveProfileControlFiles(env.dshHomeDir, env.activeProfile);
  const prefs = readPreferencesSafe(env.dshHomeDir);
  const pinnedSet = new Set(prefs.pinnedPlugins);
  const quarantineRecords = readQuarantineRecordsSafe(env.dshHomeDir, env.activeProfile);
  const quarantinedSet = new Set(quarantineRecords.map((r) => r.packageName));
  const patchSummary = parseCordisPatchSummary(controlFiles.cordisPatch);
  const hostInventory = await readHostInventoryMap(hostContext);

  const profilePkgRaw = readJsonFileSafe(controlFiles.packageJson);
  const profileDeps = new Map<string, string>();
  let hasProfileBundles = false;
  const profileBundlesSet = new Set<string>();
  if (profilePkgRaw && typeof profilePkgRaw === 'object' && !Array.isArray(profilePkgRaw)) {
    const rec = profilePkgRaw as Record<string, unknown>;
    for (const section of ['dependencies', 'optionalDependencies'] as const) {
      const sectionObj = rec[section];
      if (sectionObj && typeof sectionObj === 'object' && !Array.isArray(sectionObj)) {
        for (const [depName, depSpec] of Object.entries(sectionObj as Record<string, unknown>)) {
          if (typeof depSpec === 'string') {
            profileDeps.set(depName, depSpec);
          }
        }
      }
    }
    const dshField = rec.dsh;
    if (dshField && typeof dshField === 'object' && !Array.isArray(dshField)) {
      const profileField = (dshField as Record<string, unknown>).profile;
      if (profileField && typeof profileField === 'object' && !Array.isArray(profileField)) {
        const bundlesField = (profileField as Record<string, unknown>).bundles;
        if (Array.isArray(bundlesField)) {
          hasProfileBundles = true;
          for (const entry of bundlesField) {
            if (typeof entry === 'string') {
              const trimmed = entry.trim();
              if (trimmed.length > 0) {
                profileBundlesSet.add(trimmed);
              }
            }
          }
        }
      }
    }
  }

  const discovered: DiscoveredPluginRecord[] = [];
  const seenPackages = new Set<string>();

  const collectFromRoot = (
    depsMap: ReadonlyMap<string, string>,
    nodeModulesDir: string,
    isHomeReadonly: boolean,
  ): void => {
    for (const [rawPkgName, depSpec] of depsMap.entries()) {
      let packageName: string;
      try {
        packageName = validateNpmPackageName(rawPkgName);
      } catch {
        continue;
      }
      if (seenPackages.has(packageName)) {
        continue;
      }
      seenPackages.add(packageName);

      let installPath: string | undefined;
      let manifest: PluginPackageManifestLike = { name: packageName };
      let symlinkOutside = false;

      const candidateDir = path.join(nodeModulesDir, ...packageName.split('/'));
      if (fs.existsSync(candidateDir)) {
        symlinkOutside = isSymlinkOutsideDir(nodeModulesDir, candidateDir);
        installPath = candidateDir;
        const pkgJsonPath = path.join(candidateDir, 'package.json');
        const parsedManifest = readJsonFileSafe(pkgJsonPath);
        if (
          parsedManifest &&
          typeof parsedManifest === 'object' &&
          !Array.isArray(parsedManifest)
        ) {
          manifest = parsedManifest as PluginPackageManifestLike;
        }
      }

      const source = classifyPluginSource({
        packageName,
        dependencySpec: depSpec,
        resolvedUrl: typeof manifest._resolved === 'string' ? manifest._resolved : undefined,
        isSymlinkOutsideNodeModules: symlinkOutside,
        isHomeReadonly,
      });

      const invEntry = hostInventory.get(packageName);
      const id = invEntry?.id ?? patchSummary.idByPackage.get(packageName) ?? packageName;
      const quarantined = quarantinedSet.has(packageName);
      const disabledInPatch =
        patchSummary.disabledByKey.get(packageName) === true ||
        patchSummary.disabledByKey.get(id) === true;
      const hasExplicitPatchEnable =
        patchSummary.explicitEnabledInsertKeys.has(packageName) ||
        patchSummary.explicitEnabledInsertKeys.has(id) ||
        patchSummary.disabledByKey.get(packageName) === false ||
        patchSummary.disabledByKey.get(id) === false;
      const isBundlePlugin = Boolean(
        manifest.dsh &&
          typeof manifest.dsh === 'object' &&
          !Array.isArray(manifest.dsh) &&
          'bundle' in manifest.dsh &&
          Boolean((manifest.dsh as Record<string, unknown>).bundle),
      );
      const disabledByProfileBundles =
        !isHomeReadonly &&
        hasProfileBundles &&
        isBundlePlugin &&
        !profileBundlesSet.has(packageName) &&
        !hasExplicitPatchEnable;
      const disabledByHostInventory = invEntry?.state === 'disabled';
      const enabled =
        !quarantined && !disabledInPatch && !disabledByProfileBundles && !disabledByHostInventory;
      const fiberState: PluginFiberState = invEntry?.state ?? (enabled ? 'unknown' : 'disabled');
      const normalizedManifestVersion =
        typeof manifest.version === 'string' ? semver.valid(manifest.version) : null;
      const currentVersion =
        normalizedManifestVersion ?? semver.coerce(depSpec)?.version ?? '0.0.0';
      const dshMeta = manifest.dsh;
      const displayName =
        (dshMeta && typeof dshMeta.displayName === 'string' && dshMeta.displayName.trim()) ||
        packageName;

      let githubSpec: string | undefined;
      if (source === 'github') {
        githubSpec = normalizeGitHubPluginSpec(depSpec) ?? undefined;
        if (!githubSpec) {
          const ownerRepo = extractValidatedGitHubOwnerRepo(depSpec);
          if (ownerRepo) {
            githubSpec = `github:${ownerRepo}`;
          }
        }
      }

      discovered.push({
        id,
        packageName,
        displayName,
        source,
        currentVersion,
        enabled,
        pinned: pinnedSet.has(packageName),
        quarantined,
        fiberState,
        installPath,
        githubSpec,
        manifest,
        profileCordisMountCount: patchSummary.mountCountByPackage.get(packageName) ?? 0,
      });
    }
  };

  collectFromRoot(profileDeps, controlFiles.nodeModulesDir, false);

  // Also inspect read-only global home plugins under ~/.dsh/package.json if present
  const homePkgPath = path.join(env.dshHomeDir, 'package.json');
  const homePkgRaw = readJsonFileSafe(homePkgPath);
  if (homePkgRaw && typeof homePkgRaw === 'object' && !Array.isArray(homePkgRaw)) {
    const homeDeps = new Map<string, string>();
    const rec = homePkgRaw as Record<string, unknown>;
    for (const section of ['dependencies', 'optionalDependencies'] as const) {
      const sectionObj = rec[section];
      if (sectionObj && typeof sectionObj === 'object' && !Array.isArray(sectionObj)) {
        for (const [depName, depSpec] of Object.entries(sectionObj as Record<string, unknown>)) {
          if (typeof depSpec === 'string') {
            homeDeps.set(depName, depSpec);
          }
        }
      }
    }
    collectFromRoot(homeDeps, path.join(env.dshHomeDir, 'node_modules'), true);
  }

  return discovered;
}

function generateReportId(now: Date): string {
  const ts = now
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14);
  return `rpt-${ts}-${randomBytes(4).toString('hex')}`;
}

function buildEvidenceBadges(
  declarationSource: 'engines.dsh' | 'peerDependencies' | 'none',
  staticHits: readonly StaticScanHit[],
  hasCoUpgrade: boolean,
): readonly string[] {
  const badges: string[] = [];
  if (declarationSource === 'engines.dsh') {
    badges.push('契约: engines.dsh');
  } else if (declarationSource === 'peerDependencies') {
    badges.push('契约: peerDependencies');
  } else {
    badges.push('契约: 未声明');
  }

  const versionTags = new Set<string>();
  let hasCrossVersion = false;
  for (const hit of staticHits) {
    if (
      hit.ruleId === 'core-package-shadowing-risk' ||
      hit.ruleId === 'native-node-addon-detected'
    ) {
      hasCrossVersion = true;
    } else {
      versionTags.add(hit.introducedInDsh);
    }
  }
  for (const ver of [...versionTags].sort()) {
    badges.push(`扫描: v${ver}`);
  }
  if (hasCrossVersion) {
    badges.push('扫描: 跨版本隐患');
  }
  if (hasCoUpgrade) {
    badges.push('生态: 可协同升级');
  }
  return badges;
}

function sanitizeOptionalHttpsUrl(rawUrl: string | undefined): string | undefined {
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
 * Full implementation of Stage 0 `PreflightService` integrating:
 * - Host environment & Node runtime discovery (`hostDetector`)
 * - Official DSH SemVer compatibility gate (`semverCompat`)
 * - Concurrent npm/GitHub registry client (`registryClient`)
 * - 6 host safety gates (`hostSafetyGate`)
 * - Tier 2 read-only static breaking-change scanner (`staticScanner`)
 * - Tier 3 24h cached community catalog (`communityCatalog`)
 */
export class PreflightEngine implements PreflightService {
  private readonly hostDetectorDeps: HostDetectorDeps;
  private readonly registryClient: RegistryClient;
  private readonly communityCatalog: CommunityCatalogClient;
  private readonly breakingRulesPath?: string;
  private readonly hostContext?: DshHostContextLike;
  private readonly dshHomeDir?: string;
  private readonly cwd?: string;
  private readonly workspacePaths?: readonly string[];
  private readonly activeLongConnectionsCount?: number;
  private readonly isProcessAlive?: (pid: number) => boolean;
  private readonly discoverPluginsFn?: (
    env: HostEnvironmentInfo,
  ) => Promise<readonly DiscoveredPluginRecord[]>;
  private readonly now: () => Date;

  private cachedRuleset: BreakingRuleset | null = null;
  private lastReport: PreflightReport | null = null;

  constructor(options: PreflightEngineOptions = {}) {
    this.hostDetectorDeps = options.hostDetectorDeps ?? {};
    this.registryClient = options.registryClient ?? new RegistryClient(options.registryOptions);
    this.communityCatalog = options.communityCatalog ?? new CommunityCatalogClient();
    this.breakingRulesPath = options.breakingRulesPath;
    this.hostContext = options.hostContext;
    this.dshHomeDir = options.dshHomeDir;
    this.cwd = options.cwd;
    this.workspacePaths = options.workspacePaths;
    this.activeLongConnectionsCount = options.activeLongConnectionsCount;
    this.isProcessAlive = options.isProcessAlive;
    this.discoverPluginsFn = options.discoverPlugins;
    this.now = options.now ?? (() => new Date());
  }

  async detectEnvironment(options?: { readonly profile?: string }): Promise<HostEnvironmentInfo> {
    return detectHostEnvironment(
      {
        profile: options?.profile,
        dshHomeDir: this.dshHomeDir,
      },
      this.hostDetectorDeps,
    );
  }

  async loadBreakingRules(): Promise<BreakingRuleset> {
    if (!this.cachedRuleset) {
      this.cachedRuleset = loadBreakingRuleset(this.breakingRulesPath);
    }
    return this.cachedRuleset;
  }

  async getLatestReleaseInfo(options?: {
    readonly channel?: DshReleaseChannel;
    readonly forceRefresh?: boolean;
  }): Promise<ReleaseInfo> {
    const env = await this.detectEnvironment();
    const channel = options?.channel ?? env.dshChannel;
    const metadata = await this.registryClient.getDshReleaseMetadata({
      channel,
      fallbackVersion: env.dshVersion,
      forceRefresh: options?.forceRefresh,
    });
    const ruleset = await this.loadBreakingRules();
    const activeBreaking =
      metadata.releaseInfo.version !== '0.0.0'
        ? selectActiveBreakingRules(ruleset, env.dshVersion, metadata.releaseInfo.version).filter(
            (rule) => !rule.crossVersion,
          )
        : [];

    return {
      ...metadata.releaseInfo,
      breakingChangesCount: activeBreaking.length,
      breakingHighlights: activeBreaking.slice(0, 5).map((rule) => rule.title),
    };
  }

  /**
   * Convenience status summary combining detected host environment, target release metadata
   * (including `publishedAt`, `releaseNotesUrl`, and combined `offlineDegraded`), and preflight report.
   */
  async getStatus(options?: PreflightOptions): Promise<EngineStatusSummary> {
    const { report, releaseInfo } = await this.computePreflight(options ?? {});
    this.lastReport = report;

    const channel = options?.channel ?? report.env.dshChannel;
    const isUpToDate =
      semver.valid(report.env.dshVersion) !== null &&
      report.env.dshVersion === report.targetDshVersion;

    const target: UpgradeTargetInfo = {
      currentVersion: report.env.dshVersion,
      targetVersion: report.targetDshVersion,
      channel,
      isUpToDate,
      isDowngrade: report.isDowngrade,
      publishedAt: releaseInfo.publishedAt,
      releaseNotesUrl: sanitizeOptionalHttpsUrl(releaseInfo.releaseNotesUrl),
      breakingChangesCount: report.breakingChangesSummary.length,
      offlineDegraded: releaseInfo.offlineDegraded || report.catalogDegraded,
      lastCheckedAt: report.generatedAt,
    };

    return {
      env: report.env,
      target,
      report,
    };
  }

  private async computePreflight(options: PreflightOptions): Promise<ComputedPreflightBundle> {
    const startedAtMs = Date.now();
    const nowDate = this.now();
    const env = await this.detectEnvironment({ profile: options.profile });
    const ruleset = await this.loadBreakingRules();

    const channel = options.channel ?? env.dshChannel;
    const explicitTarget = options.targetDshVersion
      ? validateSemverVersion(options.targetDshVersion)
      : undefined;

    const [releaseMeta, catalogResult, discoveredPlugins] = await Promise.all([
      this.registryClient.getDshReleaseMetadata({
        channel,
        targetVersion: explicitTarget,
        fallbackVersion: env.dshVersion !== '0.0.0' ? env.dshVersion : ruleset.maxDshVersion,
        forceRefresh: options.forceRefresh,
        offline: options.offline,
      }),
      this.communityCatalog.loadCatalog(env.dshHomeDir, {
        forceRefresh: options.forceRefresh,
        offline: options.offline,
      }),
      this.discoverPluginsFn
        ? this.discoverPluginsFn(env)
        : defaultDiscoverPlugins(env, this.hostContext),
    ]);

    const targetDshVersion =
      explicitTarget ??
      (semver.valid(releaseMeta.releaseInfo.version) && releaseMeta.releaseInfo.version !== '0.0.0'
        ? releaseMeta.releaseInfo.version
        : env.dshVersion !== '0.0.0'
          ? env.dshVersion
          : ruleset.maxDshVersion);

    const isDowngrade =
      semver.valid(env.dshVersion) !== null &&
      env.dshVersion !== '0.0.0' &&
      semver.lt(targetDshVersion, env.dshVersion);

    const activeRules = selectActiveBreakingRules(ruleset, env.dshVersion, targetDshVersion);
    const shadowingRule = activeRules.find((rule) => rule.id === 'core-package-shadowing-risk');
    const breakingChangesSummary = activeRules
      .filter((rule) => !rule.crossVersion)
      .map((rule) => `[v${rule.introducedInDsh}] ${rule.title}`);

    // Tier 1 (SemVer) + Tier 2 (Static scan) evaluation per plugin
    const shadowedEvidence: ShadowedPackageEvidence[] = [];
    const intermediate = discoveredPlugins.map((plugin) => {
      const isSelfPackage = SELF_PACKAGE_NAMES.has(plugin.packageName);
      const semverResult = evaluatePluginCompatibility(plugin.manifest, targetDshVersion);
      const rulesForPlugin = isSelfPackage
        ? activeRules.filter((rule) => rule.targetKind !== 'source-code')
        : activeRules;

      let scanResult: ReturnType<typeof scanPluginDirectory>;
      if (plugin.installPath) {
        const rawScanResult = scanPluginDirectory(plugin.installPath, rulesForPlugin, {
          profileCordisMountCount: plugin.profileCordisMountCount,
        });
        scanResult = isSelfPackage
          ? {
              ...rawScanResult,
              warnings: {
                ...rawScanResult.warnings,
                overridesPresetOrProjection: false,
              },
            }
          : rawScanResult;
      } else {
        // Fallback: inspect manifest directly when installPath is absent (#13385)
        const manifestShadowed = extractShadowedCorePackagesFromManifest(plugin.manifest);
        const fallbackHits: StaticScanHit[] = [];
        if (shadowingRule) {
          for (const pkgName of manifestShadowed) {
            fallbackHits.push({
              ruleId: shadowingRule.id,
              severity: shadowingRule.severity,
              introducedInDsh: shadowingRule.introducedInDsh,
              symbolOrPattern: `dependencies.${pkgName}`,
              file: 'package.json',
              line: 1,
              snippet: `Manifest declares core package: ${pkgName}`,
              upgradeGuideUrl: sanitizeHttpsUrl(shadowingRule.upgradeGuideUrl),
            });
          }
        }
        scanResult = {
          hits: fallbackHits,
          warnings: {
            hasNativeAddon: plugin.manifest.gypfile === true,
            hasDoubleMount: (plugin.profileCordisMountCount ?? 0) > 1,
            shadowsCorePackages: manifestShadowed,
            overridesPresetOrProjection: false,
          },
          filesScanned: 0,
          bytesScanned: 0,
          truncated: false,
        };
      }

      for (const shadowedPkg of scanResult.warnings.shadowsCorePackages) {
        shadowedEvidence.push({
          packageName: shadowedPkg,
          shadowedByPlugin: plugin.packageName,
          evidencePath: plugin.installPath
            ? path.join(plugin.installPath, 'package.json')
            : undefined,
        });
      }

      const hasHighStaticHit = scanResult.hits.some((hit) => hit.severity === 'high');
      const needsCoUpgradeLookup = semverResult.status === 'incompatible' || hasHighStaticHit;

      return {
        plugin,
        isSelfPackage,
        semverResult,
        scanResult,
        hasHighStaticHit,
        needsCoUpgradeLookup,
      };
    });

    // Profile-level #13385 core package shadowing checks (profile package.json + profile node_modules/@deepseek-ai/*)
    let profileControlFiles: ReturnType<typeof resolveProfileControlFiles> | null = null;
    try {
      profileControlFiles = resolveProfileControlFiles(env.dshHomeDir, env.activeProfile);
    } catch {
      profileControlFiles = null;
    }

    if (profileControlFiles) {
      const profilePkgRaw = readJsonFileSafe(profileControlFiles.packageJson);
      if (profilePkgRaw && typeof profilePkgRaw === 'object' && !Array.isArray(profilePkgRaw)) {
        for (const shadowedPkg of extractShadowedCorePackagesFromManifest(
          profilePkgRaw as Record<string, unknown>,
        )) {
          shadowedEvidence.push({
            packageName: shadowedPkg,
            shadowedByPlugin: `profile:${env.activeProfile}`,
            evidencePath: profileControlFiles.packageJson,
          });
        }
      }

      const profileNodeModulesShadows = scanNodeModulesForCoreShadowing(
        profileControlFiles.nodeModulesDir,
        profileControlFiles.profileDir,
      );
      for (const nested of profileNodeModulesShadows) {
        shadowedEvidence.push({
          packageName: nested.packageName,
          shadowedByPlugin: `profile:${env.activeProfile}`,
          evidencePath: nested.entryPath,
        });
      }
    }

    // Parallel co-upgrade lookup + standalone daily plugin update lookup (bounded concurrency <= 6 inside RegistryClient)
    const candidateQueries: PluginCandidateQuery[] = intermediate
      .filter(
        (item) =>
          item.needsCoUpgradeLookup &&
          (item.plugin.source === 'npm' ||
            item.plugin.source === 'official-optional' ||
            item.plugin.source === 'github'),
      )
      .map((item) => ({
        packageName: item.plugin.packageName,
        currentVersion: item.plugin.currentVersion,
        source: item.plugin.source,
        githubSpec: item.plugin.githubSpec,
      }));

    const dailyUpdateQueries: PluginCandidateQuery[] = intermediate
      .filter(
        (item) =>
          item.plugin.source === 'npm' ||
          item.plugin.source === 'official-optional' ||
          item.plugin.source === 'github',
      )
      .map((item) => ({
        packageName: item.plugin.packageName,
        currentVersion: item.plugin.currentVersion,
        source: item.plugin.source,
        githubSpec: item.plugin.githubSpec,
      }));

    const hasValidCurrentDsh = semver.valid(env.dshVersion) !== null && env.dshVersion !== '0.0.0';
    const [coUpgradeMap, availableUpdateMap] = await Promise.all([
      this.registryClient.findCoUpgradeCandidates(candidateQueries, targetDshVersion, {
        offline: options.offline,
        forceRefresh: options.forceRefresh,
      }),
      hasValidCurrentDsh
        ? this.registryClient.findCurrentDshPluginUpdates(dailyUpdateQueries, env.dshVersion, {
            offline: options.offline,
            forceRefresh: options.forceRefresh,
          })
        : Promise.resolve(new Map<string, PluginUpdateInfo>()),
    ]);

    // 4-Level Risk Verdict Resolution
    const assessments: PluginCompatibilityAssessment[] = intermediate.map((item) => {
      const { plugin, isSelfPackage, semverResult, scanResult, hasHighStaticHit } = item;
      const coUpgradeCandidate = coUpgradeMap.get(plugin.packageName);
      const availableUpdate = availableUpdateMap.get(plugin.packageName);
      const blockingReasons: string[] = [];
      const warningReasons: string[] = [];
      const infoReasons: string[] = [];

      const isBlockedBySemver = semverResult.status === 'incompatible';
      if (isBlockedBySemver) {
        blockingReasons.push(...semverResult.reasons);
      } else {
        infoReasons.push(...semverResult.reasons);
      }

      if (isSelfPackage && semverResult.status === 'compatible') {
        infoReasons.push('Built-in cross-version compatibility layer for DSH 0.2.x/0.3.x/0.4.x.');
      }

      for (const hit of scanResult.hits) {
        if (hit.severity === 'high') {
          blockingReasons.push(
            `Static scan [${hit.ruleId}] at ${hit.file}:${hit.line} (${hit.symbolOrPattern}).`,
          );
        } else if (hit.severity === 'medium') {
          warningReasons.push(
            `Static warning [${hit.ruleId}] at ${hit.file}:${hit.line} (${hit.symbolOrPattern}).`,
          );
        }
      }

      if (scanResult.warnings.hasDoubleMount) {
        warningReasons.push('Detected potential Cordis double-mount risk in cordis.patch.yml.');
      }
      if (scanResult.warnings.overridesPresetOrProjection) {
        warningReasons.push('Plugin overrides or registers Preset/Projection extensions.');
      }

      let risk: PluginRiskLevel;
      if (isBlockedBySemver || hasHighStaticHit) {
        if (coUpgradeCandidate) {
          risk = 'co-upgrade-available';
          infoReasons.push(
            `Compatible update v${coUpgradeCandidate.version} (${coUpgradeCandidate.source}) is available for DSH ${targetDshVersion}.`,
          );
        } else {
          risk = 'blocking';
        }
      } else if (semverResult.status === 'undeclared') {
        // Tier 4 guarantee: NEVER falsely mark undeclared plugins red without high static hits!
        risk = 'unknown';
      } else {
        risk = 'compatible';
      }

      const reasons: string[] = [...blockingReasons, ...warningReasons, ...infoReasons];

      let recommendedAction: PluginCompatibilityAssessment['recommendedAction'];
      if (risk === 'co-upgrade-available') {
        recommendedAction = plugin.pinned ? 'skip-pinned' : 'co-upgrade';
      } else if (risk === 'blocking') {
        recommendedAction = 'quarantine';
      } else {
        recommendedAction = 'keep';
      }

      const communityEntry = catalogResult.entriesByPackage.get(plugin.packageName);

      return {
        id: plugin.id,
        packageName: plugin.packageName,
        displayName: plugin.displayName,
        source: plugin.source,
        currentVersion: plugin.currentVersion,
        enabled: plugin.enabled,
        pinned: plugin.pinned,
        quarantined: plugin.quarantined,
        fiberState: plugin.fiberState,
        risk,
        reasons,
        evidenceBadges: buildEvidenceBadges(
          semverResult.declarationSource,
          scanResult.hits,
          Boolean(coUpgradeCandidate),
        ),
        declaredDshRange: semverResult.declaredDshRange,
        coUpgradeCandidate,
        ...(availableUpdate ? { availableUpdate } : {}),
        staticHits: scanResult.hits,
        warnings: scanResult.warnings,
        communityMeta: toPluginCommunityMeta(communityEntry),
        recommendedAction,
      };
    });

    // Sort assessments by risk severity then packageName
    assessments.sort((a, b) => {
      const diff = RISK_SORT_ORDER[a.risk] - RISK_SORT_ORDER[b.risk];
      return diff !== 0 ? diff : a.packageName.localeCompare(b.packageName);
    });

    const expiringExemptions = profileControlFiles
      ? readCompatibilityExemptionsFile(profileControlFiles.compatibilityJson, targetDshVersion)
      : [];

    if (profileControlFiles) {
      const profilePatchHits = scanCordisPatchFile(
        profileControlFiles.cordisPatch,
        profileControlFiles.profileDir,
        activeRules,
      );
      for (const hit of profilePatchHits) {
        breakingChangesSummary.push(
          `Profile cordis.patch.yml:${hit.line} matched ${hit.ruleId} (${hit.symbolOrPattern})`,
        );
      }
    }

    const requiredNodeRange =
      (Object.hasOwn(releaseMeta.versionNodeEngines, targetDshVersion)
        ? releaseMeta.versionNodeEngines[targetDshVersion]
        : undefined) ??
      releaseMeta.releaseInfo.requiredNodeRange ??
      DEFAULT_REQUIRED_NODE_RANGE;

    const gateInput: HostSafetyGateInput = {
      env,
      targetDshVersion,
      requiredNodeRange,
      cwd: this.cwd ?? this.hostDetectorDeps.cwd ?? process.cwd(),
      workspacePaths: this.workspacePaths,
      shadowedCorePackages: shadowedEvidence,
      expiringExemptions,
      activeLongConnectionsCount: this.activeLongConnectionsCount,
      isProcessAlive: this.isProcessAlive,
    };

    const hostGates = evaluateHostSafetyGates(gateInput);

    const activeAssessments = assessments.filter((p) => !p.quarantined);
    const counts: PreflightCounts = {
      total: assessments.length,
      blocking: activeAssessments.filter((p) => p.risk === 'blocking').length,
      coUpgradeAvailable: activeAssessments.filter((p) => p.risk === 'co-upgrade-available').length,
      unknown: activeAssessments.filter((p) => p.risk === 'unknown').length,
      compatible: activeAssessments.filter((p) => p.risk === 'compatible').length,
      quarantined: assessments.length - activeAssessments.length,
    };

    const report: PreflightReport = {
      reportId: generateReportId(nowDate),
      generatedAt: nowDate.toISOString(),
      durationMs: Math.max(0, Date.now() - startedAtMs),
      env,
      targetDshVersion,
      isDowngrade,
      hostGates,
      hasHardHostBlocker: hasHardHostBlocker(hostGates),
      breakingChangesSummary: [...new Set(breakingChangesSummary)],
      plugins: assessments,
      counts,
      catalogDegraded: catalogResult.catalogDegraded,
      offlineDegraded: Boolean(options.offline || releaseMeta.releaseInfo.offlineDegraded),
    };

    return {
      report,
      releaseInfo: releaseMeta.releaseInfo,
    };
  }

  async runPreflight(options: PreflightOptions = {}): Promise<PreflightReport> {
    const { report } = await this.computePreflight(options);
    this.lastReport = report;
    return report;
  }

  async explainIssue(input: {
    readonly ruleId?: string;
    readonly packageName?: string;
    readonly targetDshVersion?: string;
  }): Promise<IssueExplanation> {
    const ruleset = await this.loadBreakingRules();

    if (input.ruleId) {
      const rule = ruleset.rules.find((item) => item.id === input.ruleId);
      if (rule) {
        return {
          found: true,
          title: rule.title,
          summary: rule.description,
          remediation: rule.remediation,
          ruleId: rule.id,
          introducedInDsh: rule.introducedInDsh,
          upgradeGuideUrl: sanitizeOptionalHttpsUrl(rule.upgradeGuideUrl),
        };
      }
    }

    if (input.packageName) {
      let safePkg: string;
      try {
        safePkg = validateNpmPackageName(input.packageName);
      } catch {
        return {
          found: false,
          title: `Invalid package name: ${input.packageName}`,
          summary: 'The supplied package name is not a valid npm package identifier.',
          remediation: 'Verify the plugin package name and retry.',
        };
      }

      let safeTargetVersion: string | undefined;
      if (input.targetDshVersion !== undefined) {
        try {
          safeTargetVersion = validateSemverVersion(input.targetDshVersion);
        } catch {
          return {
            found: false,
            title: `Invalid target DSH version: ${input.targetDshVersion}`,
            summary: 'The supplied targetDshVersion is not a valid strict SemVer version.',
            remediation: 'Provide an exact SemVer version such as "0.4.0-alpha.1".',
          };
        }
      }

      // Reuse cached report when matching; otherwise compute without overwriting this.lastReport
      let report = this.lastReport;
      if (!report || (safeTargetVersion && report.targetDshVersion !== safeTargetVersion)) {
        const computed = await this.computePreflight({
          targetDshVersion: safeTargetVersion,
          offline: true,
        });
        report = computed.report;
      }

      const assessment = report.plugins.find((item) => item.packageName === safePkg);
      if (!assessment) {
        return {
          found: false,
          title: `Plugin not found: ${safePkg}`,
          summary: `Plugin ${safePkg} was not found in the active profile "${report.env.activeProfile}".`,
          remediation:
            'Check the active profile or run preflight again to refresh plugin inventory.',
        };
      }

      const topHit =
        assessment.staticHits.find((h) => h.severity === 'high') ?? assessment.staticHits[0];
      if (topHit) {
        const matchedRule = ruleset.rules.find((item) => item.id === topHit.ruleId);
        const coUpgradeNote = assessment.coUpgradeCandidate
          ? ` A compatible update v${assessment.coUpgradeCandidate.version} is available.`
          : '';
        return {
          found: true,
          title: `${safePkg}: ${matchedRule?.title ?? topHit.ruleId}`,
          summary: `${matchedRule?.description ?? assessment.reasons.join(' ')} Hit at ${topHit.file}:${topHit.line}.${coUpgradeNote}`,
          remediation:
            matchedRule?.remediation ??
            (assessment.coUpgradeCandidate
              ? `Co-upgrade ${safePkg} to v${assessment.coUpgradeCandidate.version}.`
              : `Quarantine ${safePkg} before upgrading DSH to ${report.targetDshVersion}.`),
          ruleId: topHit.ruleId,
          introducedInDsh: topHit.introducedInDsh,
          upgradeGuideUrl: sanitizeOptionalHttpsUrl(
            topHit.upgradeGuideUrl ?? matchedRule?.upgradeGuideUrl,
          ),
        };
      }

      if (assessment.risk === 'blocking' || assessment.risk === 'co-upgrade-available') {
        const remediation = assessment.coUpgradeCandidate
          ? assessment.pinned
            ? `${safePkg} is pinned; unpin or manually upgrade to v${assessment.coUpgradeCandidate.version} to support DSH ${report.targetDshVersion}.`
            : `Co-upgrade ${safePkg} from v${assessment.currentVersion} to v${assessment.coUpgradeCandidate.version}.`
          : `Quarantine ${safePkg} before upgrading to DSH ${report.targetDshVersion} until a compatible release is published.`;
        return {
          found: true,
          title: `${safePkg} (${assessment.risk})`,
          summary: assessment.reasons.join(' '),
          remediation,
        };
      }

      return {
        found: true,
        title: `${safePkg} (${assessment.risk})`,
        summary: assessment.reasons.join(' '),
        remediation:
          assessment.risk === 'unknown'
            ? 'No compatibility metadata declared and no high-severity breaking API hits found; keep enabled or test after upgrade.'
            : 'No action required; plugin is compatible with target DSH version.',
      };
    }

    return {
      found: false,
      title: 'Issue not found',
      summary: 'Provide a known breaking ruleId or an installed plugin packageName to explain.',
      remediation: 'Run preflight first to obtain rule IDs and affected plugin package names.',
    };
  }

  /**
   * Alias for `explainIssue` for ergonomic callers.
   */
  async explainPluginIssue(input: {
    readonly ruleId?: string;
    readonly packageName?: string;
    readonly targetDshVersion?: string;
  }): Promise<IssueExplanation> {
    return this.explainIssue(input);
  }
}

export function createPreflightEngine(options: PreflightEngineOptions = {}): PreflightEngine {
  return new PreflightEngine(options);
}
