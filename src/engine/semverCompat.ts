import fs from 'node:fs';
import semver from 'semver';
import type { PluginSourceKind } from '../core/types.js';
import { validateSemverVersion } from '../core/validators.js';

export interface PluginPackageManifestLike {
  readonly name?: string;
  readonly version?: string;
  readonly engines?: Readonly<Record<string, unknown>>;
  readonly peerDependencies?: Readonly<Record<string, unknown>>;
  readonly dependencies?: Readonly<Record<string, unknown>>;
  readonly optionalDependencies?: Readonly<Record<string, unknown>>;
  readonly bundledDependencies?: readonly string[] | Readonly<Record<string, unknown>>;
  readonly bundleDependencies?: readonly string[] | Readonly<Record<string, unknown>>;
  readonly scripts?: Readonly<Record<string, unknown>>;
  readonly gypfile?: boolean;
  readonly _resolved?: string;
  readonly dsh?: Readonly<Record<string, unknown>>;
}

export type SemverDeclarationSource = 'engines.dsh' | 'peerDependencies' | 'none';

export interface PeerConstraintEvaluation {
  readonly packageName: string;
  readonly range: string;
  readonly satisfied: boolean;
  readonly invalidRange: boolean;
  readonly isWildcard: boolean;
}

export interface SemverCompatibilityResult {
  readonly status: 'compatible' | 'incompatible' | 'undeclared';
  readonly declarationSource: SemverDeclarationSource;
  readonly declaredDshRange: string | null;
  readonly isWildcardRange: boolean;
  readonly evaluations: readonly PeerConstraintEvaluation[];
  readonly reasons: readonly string[];
}

export interface CompatibilityExemptionEntry {
  readonly pluginKey: string;
  readonly exemptedDshVersion: string;
  readonly expiresAtTarget: boolean;
  readonly reason: string;
}

const DSH_PEER_PREFIX = '@deepseek-ai/dsh-';
const DSH_ROOT_PACKAGE = '@deepseek-ai/dsh';
const OFFICIAL_OPTIONAL_PREFIXES = [
  '@deepseek-ai/dsh-plugin-',
  '@deepseek-ai/dsh-tool-',
  '@deepseek-ai/dsh-ext-',
  '@deepseek-ai/dsh-channel-',
  '@deepseek-ai/dsh-client-ui-',
] as const;

function isWildcardSemverRange(range: string): boolean {
  const normalized = range.trim().toLowerCase();
  return (
    normalized === '*' ||
    normalized === 'x' ||
    normalized === 'x.x' ||
    normalized === 'x.x.x' ||
    normalized === '>=0.0.0' ||
    normalized === '>=0.0.0-0'
  );
}

function evaluateRangeAgainstTarget(
  targetDshVersion: string,
  range: string,
): { readonly satisfied: boolean; readonly invalidRange: boolean; readonly isWildcard: boolean } {
  const trimmed = range.trim();
  const isWildcard = isWildcardSemverRange(trimmed);
  if (semver.validRange(trimmed, { includePrerelease: true }) === null) {
    return { satisfied: false, invalidRange: true, isWildcard: false };
  }
  const satisfied = semver.satisfies(targetDshVersion, trimmed, { includePrerelease: true });
  return { satisfied, invalidRange: false, isWildcard };
}

/**
 * 100% faithful replica of DSH official `evaluatePluginCompatibility`:
 * - If `package.json` declares a non-empty `engines.dsh` string, evaluate ONLY `engines.dsh`
 *   and completely ignore `peerDependencies`.
 * - Otherwise, evaluate ALL `@deepseek-ai/dsh` and `@deepseek-ai/dsh-*` entries in `peerDependencies`.
 * - Always uses `semver.satisfies(targetDshVersion, range, { includePrerelease: true })`.
 * - If neither is declared, returns `status: 'undeclared'` (never falsely marked incompatible).
 */
export function evaluatePluginCompatibility(
  manifest: PluginPackageManifestLike,
  targetDshVersion: string,
): SemverCompatibilityResult {
  const safeTarget = validateSemverVersion(targetDshVersion);
  const rawEnginesDsh = manifest.engines?.dsh;
  const enginesDsh = typeof rawEnginesDsh === 'string' ? rawEnginesDsh.trim() : '';

  if (enginesDsh.length > 0) {
    const check = evaluateRangeAgainstTarget(safeTarget, enginesDsh);
    const evaluation: PeerConstraintEvaluation = {
      packageName: 'engines.dsh',
      range: enginesDsh,
      satisfied: check.satisfied,
      invalidRange: check.invalidRange,
      isWildcard: check.isWildcard,
    };

    if (check.invalidRange) {
      return {
        status: 'incompatible',
        declarationSource: 'engines.dsh',
        declaredDshRange: enginesDsh,
        isWildcardRange: false,
        evaluations: [evaluation],
        reasons: [`Invalid engines.dsh SemVer range: ${JSON.stringify(enginesDsh)}.`],
      };
    }

    if (!check.satisfied) {
      return {
        status: 'incompatible',
        declarationSource: 'engines.dsh',
        declaredDshRange: enginesDsh,
        isWildcardRange: false,
        evaluations: [evaluation],
        reasons: [
          `Declared engines.dsh (${enginesDsh}) does not satisfy target DSH ${safeTarget}.`,
        ],
      };
    }

    return {
      status: 'compatible',
      declarationSource: 'engines.dsh',
      declaredDshRange: enginesDsh,
      isWildcardRange: check.isWildcard,
      evaluations: [evaluation],
      reasons: [`Declared engines.dsh (${enginesDsh}) satisfies target DSH ${safeTarget}.`],
    };
  }

  const peerDeps = manifest.peerDependencies;
  const matchingPeers: Array<[string, string]> = [];
  if (peerDeps && typeof peerDeps === 'object') {
    for (const [depName, depRange] of Object.entries(peerDeps)) {
      if (
        (depName === DSH_ROOT_PACKAGE || depName.startsWith(DSH_PEER_PREFIX)) &&
        typeof depRange === 'string' &&
        depRange.trim().length > 0
      ) {
        matchingPeers.push([depName, depRange.trim()]);
      }
    }
  }

  if (matchingPeers.length === 0) {
    return {
      status: 'undeclared',
      declarationSource: 'none',
      declaredDshRange: null,
      isWildcardRange: false,
      evaluations: [],
      reasons: ['Plugin does not declare engines.dsh or @deepseek-ai/dsh* peerDependencies.'],
    };
  }

  const evaluations: PeerConstraintEvaluation[] = [];
  const failureReasons: string[] = [];

  for (const [depName, depRange] of matchingPeers) {
    const check = evaluateRangeAgainstTarget(safeTarget, depRange);
    evaluations.push({
      packageName: depName,
      range: depRange,
      satisfied: check.satisfied,
      invalidRange: check.invalidRange,
      isWildcard: check.isWildcard,
    });
    if (check.invalidRange) {
      failureReasons.push(
        `Invalid peerDependencies.${depName} SemVer range: ${JSON.stringify(depRange)}.`,
      );
    } else if (!check.satisfied) {
      failureReasons.push(
        `peerDependencies.${depName} (${depRange}) does not satisfy target DSH ${safeTarget}.`,
      );
    }
  }

  const declaredDshRange =
    matchingPeers.length === 1
      ? (matchingPeers[0]?.[1] ?? null)
      : matchingPeers.map(([name, range]) => `${name}@${range}`).join('; ');

  const allWildcard = evaluations.every((item) => item.isWildcard);
  if (failureReasons.length > 0) {
    return {
      status: 'incompatible',
      declarationSource: 'peerDependencies',
      declaredDshRange,
      isWildcardRange: false,
      evaluations,
      reasons: failureReasons,
    };
  }

  return {
    status: 'compatible',
    declarationSource: 'peerDependencies',
    declaredDshRange,
    isWildcardRange: allWildcard,
    evaluations,
    reasons: [
      `All ${evaluations.length} @deepseek-ai/dsh* peerDependencies satisfy target DSH ${safeTarget}.`,
    ],
  };
}

function extractExemptedVersion(entry: unknown): string | null {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const rec = entry as Record<string, unknown>;
  for (const key of ['dshVersion', 'allowedDshVersion', 'targetDshVersion', 'version']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

/**
 * Parses `compatibility.json` data and determines which exact-version exemptions
 * will expire when upgrading/downgrading to `targetDshVersion`.
 */
export function evaluateCompatibilityExemptions(
  rawCompatibilityData: unknown,
  targetDshVersion: string,
): readonly CompatibilityExemptionEntry[] {
  const safeTarget = validateSemverVersion(targetDshVersion);
  if (!rawCompatibilityData || typeof rawCompatibilityData !== 'object') {
    return [];
  }

  const pairs: Array<[string, string]> = [];
  const root = rawCompatibilityData as Record<string, unknown>;

  if (Array.isArray(root.exemptions)) {
    for (const item of root.exemptions) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const rec = item as Record<string, unknown>;
      const pluginKey =
        (typeof rec.packageName === 'string' && rec.packageName.trim()) ||
        (typeof rec.plugin === 'string' && rec.plugin.trim()) ||
        (typeof rec.id === 'string' && rec.id.trim()) ||
        '';
      const ver = extractExemptedVersion(rec);
      if (pluginKey && ver) {
        pairs.push([pluginKey, ver]);
      }
    }
  } else if (root.exemptions && typeof root.exemptions === 'object') {
    for (const [pluginKey, entry] of Object.entries(root.exemptions as Record<string, unknown>)) {
      const ver = extractExemptedVersion(entry);
      if (pluginKey.trim() && ver) {
        pairs.push([pluginKey.trim(), ver]);
      }
    }
  } else {
    for (const [pluginKey, entry] of Object.entries(root)) {
      if (pluginKey === 'schemaVersion' || pluginKey === 'version' || pluginKey === 'updatedAt') {
        continue;
      }
      const ver = extractExemptedVersion(entry);
      if (pluginKey.trim() && ver) {
        pairs.push([pluginKey.trim(), ver]);
      }
    }
  }

  return pairs.map(([pluginKey, exemptedDshVersion]) => {
    const exactMatch =
      semver.valid(exemptedDshVersion) !== null
        ? exemptedDshVersion === safeTarget
        : semver.validRange(exemptedDshVersion, { includePrerelease: true }) !== null
          ? semver.satisfies(safeTarget, exemptedDshVersion, { includePrerelease: true })
          : exemptedDshVersion === safeTarget;

    return {
      pluginKey,
      exemptedDshVersion,
      expiresAtTarget: !exactMatch,
      reason: exactMatch
        ? `Exemption for ${pluginKey} remains valid for DSH ${safeTarget}.`
        : `Exact-version exemption for ${pluginKey} (DSH ${exemptedDshVersion}) expires at DSH ${safeTarget}.`,
    };
  });
}

/**
 * Reads a profile `compatibility.json` file from disk and evaluates expiring exemptions.
 * Gracefully returns an empty list if the file is missing or malformed.
 */
export function readCompatibilityExemptionsFile(
  compatibilityJsonPath: string,
  targetDshVersion: string,
): readonly CompatibilityExemptionEntry[] {
  try {
    if (!fs.existsSync(compatibilityJsonPath)) {
      return [];
    }
    const raw = JSON.parse(fs.readFileSync(compatibilityJsonPath, 'utf8')) as unknown;
    return evaluateCompatibilityExemptions(raw, targetDshVersion);
  } catch {
    return [];
  }
}

export interface ClassifyPluginSourceInput {
  readonly packageName: string;
  readonly dependencySpec?: string;
  readonly resolvedUrl?: string;
  readonly isSymlinkOutsideNodeModules?: boolean;
  readonly isHomeReadonly?: boolean;
}

/**
 * Classifies how a DSH plugin was installed (`official-optional`, `npm`, `github`,
 * `tarball`, `local-link`, or `home-readonly`).
 */
export function classifyPluginSource(input: ClassifyPluginSourceInput): PluginSourceKind {
  if (input.isHomeReadonly) {
    return 'home-readonly';
  }

  const spec = (input.dependencySpec ?? '').trim();
  const resolved = (input.resolvedUrl ?? '').trim();
  const combinedLower = `${spec} ${resolved}`.toLowerCase();

  if (
    spec.startsWith('file:') ||
    spec.startsWith('link:') ||
    spec.startsWith('workspace:') ||
    input.isSymlinkOutsideNodeModules
  ) {
    return 'local-link';
  }

  if (
    spec.startsWith('github:') ||
    spec.startsWith('git+') ||
    spec.startsWith('https://github.com/') ||
    spec.startsWith('git@github.com:') ||
    combinedLower.includes('codeload.github.com') ||
    combinedLower.includes('github.com/')
  ) {
    return 'github';
  }

  if (
    spec.endsWith('.tgz') ||
    spec.endsWith('.tar.gz') ||
    spec.startsWith('https://') ||
    spec.startsWith('http://')
  ) {
    return 'tarball';
  }

  if (
    OFFICIAL_OPTIONAL_PREFIXES.some((prefix) => input.packageName.startsWith(prefix)) ||
    (input.packageName.startsWith('@deepseek-ai/dsh-') && input.packageName !== '@deepseek-ai/dsh')
  ) {
    return 'official-optional';
  }

  return 'npm';
}
