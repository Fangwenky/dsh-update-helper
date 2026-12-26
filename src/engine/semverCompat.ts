import fs from 'node:fs';
import semver from 'semver';
import type { PluginSourceKind } from '../core/types.js';
import { CONTROL_CHARS_RE, validateSemverVersion } from '../core/validators.js';

export const MAX_COMPATIBILITY_FILE_BYTES = 1024 * 1024; // 1 MiB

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
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const OFFICIAL_OPTIONAL_PREFIXES = [
  '@deepseek-ai/dsh-plugin-',
  '@deepseek-ai/dsh-tool-',
  '@deepseek-ai/dsh-ext-',
  '@deepseek-ai/dsh-channel-',
  '@deepseek-ai/dsh-client-ui-',
] as const;

function isWildcardSemverRange(range: string): boolean {
  const trimmed = range.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const branches = trimmed.split('||');
  // Reject empty OR-branches such as "* || " or "|| *"
  if (branches.some((branch) => branch.trim().length === 0)) {
    return false;
  }
  const normalizedRange = semver.validRange(trimmed, { includePrerelease: true });
  if (normalizedRange === null) {
    return false;
  }
  if (normalizedRange === '*' || normalizedRange === '' || normalizedRange === '>=0.0.0-0') {
    return true;
  }
  const lower = trimmed.toLowerCase();
  return (
    lower === '*' ||
    lower === 'x' ||
    lower === 'x.x' ||
    lower === 'x.x.x' ||
    lower === '>=0.0.0' ||
    lower === '>=0.0.0-0'
  );
}

function evaluateRangeAgainstTarget(
  targetDshVersion: string,
  range: string,
): { readonly satisfied: boolean; readonly invalidRange: boolean; readonly isWildcard: boolean } {
  const trimmed = range.trim();
  if (semver.validRange(trimmed, { includePrerelease: true }) === null) {
    return { satisfied: false, invalidRange: true, isWildcard: false };
  }
  const isWildcard = isWildcardSemverRange(trimmed);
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
  if (peerDeps && typeof peerDeps === 'object' && !Array.isArray(peerDeps)) {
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
    return trimmed.length > 0 && !CONTROL_CHARS_RE.test(trimmed) ? trimmed : null;
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return null;
  }
  const rec = entry as Record<string, unknown>;
  for (const key of ['dshVersion', 'allowedDshVersion', 'targetDshVersion', 'version']) {
    const val = rec[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0 && !CONTROL_CHARS_RE.test(trimmed)) {
        return trimmed;
      }
    }
  }
  return null;
}

function collectExemptionArrayItems(items: readonly unknown[], out: Array<[string, string]>): void {
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const pluginKey =
      (typeof rec.packageName === 'string' && rec.packageName.trim()) ||
      (typeof rec.plugin === 'string' && rec.plugin.trim()) ||
      (typeof rec.id === 'string' && rec.id.trim()) ||
      '';
    if (!pluginKey || FORBIDDEN_KEYS.has(pluginKey.toLowerCase())) {
      continue;
    }
    const ver = extractExemptedVersion(rec);
    if (ver) {
      out.push([pluginKey, ver]);
    }
  }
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

  if (Array.isArray(rawCompatibilityData)) {
    collectExemptionArrayItems(rawCompatibilityData, pairs);
  } else {
    const root = rawCompatibilityData as Record<string, unknown>;
    if (Array.isArray(root.exemptions)) {
      collectExemptionArrayItems(root.exemptions, pairs);
    } else if (
      root.exemptions &&
      typeof root.exemptions === 'object' &&
      !Array.isArray(root.exemptions)
    ) {
      for (const [pluginKey, entry] of Object.entries(root.exemptions as Record<string, unknown>)) {
        const trimmedKey = pluginKey.trim();
        if (!trimmedKey || FORBIDDEN_KEYS.has(trimmedKey.toLowerCase())) {
          continue;
        }
        const ver = extractExemptedVersion(entry);
        if (ver) {
          pairs.push([trimmedKey, ver]);
        }
      }
    } else {
      for (const [pluginKey, entry] of Object.entries(root)) {
        const trimmedKey = pluginKey.trim();
        if (
          !trimmedKey ||
          FORBIDDEN_KEYS.has(trimmedKey.toLowerCase()) ||
          trimmedKey === 'schemaVersion' ||
          trimmedKey === 'version' ||
          trimmedKey === 'updatedAt'
        ) {
          continue;
        }
        const ver = extractExemptedVersion(entry);
        if (ver) {
          pairs.push([trimmedKey, ver]);
        }
      }
    }
  }

  return pairs.map(([pluginKey, rawExemptedVersion]) => {
    const normalizedExact = semver.valid(rawExemptedVersion);
    const exactMatch =
      normalizedExact !== null
        ? normalizedExact === safeTarget
        : semver.validRange(rawExemptedVersion, { includePrerelease: true }) !== null
          ? semver.satisfies(safeTarget, rawExemptedVersion, { includePrerelease: true })
          : rawExemptedVersion === safeTarget;

    return {
      pluginKey,
      exemptedDshVersion: normalizedExact ?? rawExemptedVersion,
      expiresAtTarget: !exactMatch,
      reason: exactMatch
        ? `Exemption for ${pluginKey} remains valid for DSH ${safeTarget}.`
        : `Exact-version exemption for ${pluginKey} (DSH ${normalizedExact ?? rawExemptedVersion}) expires at DSH ${safeTarget}.`,
    };
  });
}

/**
 * Reads a profile `compatibility.json` file from disk with bounded size (<= 1 MiB) and evaluates
 * expiring exemptions. Validates `targetDshVersion` strictly before disk access; gracefully returns
 * an empty list if the file is missing, oversized, non-regular, or malformed.
 */
export function readCompatibilityExemptionsFile(
  compatibilityJsonPath: string,
  targetDshVersion: string,
): readonly CompatibilityExemptionEntry[] {
  const safeTarget = validateSemverVersion(targetDshVersion);
  let fd: number | null = null;
  try {
    fd = fs.openSync(compatibilityJsonPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_COMPATIBILITY_FILE_BYTES) {
      return [];
    }
    const raw = JSON.parse(fs.readFileSync(fd, 'utf8')) as unknown;
    return evaluateCompatibilityExemptions(raw, safeTarget);
  } catch {
    return [];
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

export interface ClassifyPluginSourceInput {
  readonly packageName: string;
  readonly dependencySpec?: string;
  readonly resolvedUrl?: string;
  readonly isSymlinkOutsideNodeModules?: boolean;
  readonly isHomeReadonly?: boolean;
}

function stripQueryAndHash(raw: string): string {
  const idx = raw.search(/[?#]/);
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

function isTarballSpecOrUrl(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const withoutQuery = stripQueryAndHash(raw).toLowerCase();
  if (withoutQuery.endsWith('.tgz') || withoutQuery.endsWith('.tar.gz')) {
    return true;
  }
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host === 'github.com' && pathname.includes('/releases/download/')) {
      return true;
    }
  } catch {
    // Not a parseable URL
  }
  return false;
}

function isGitHubUrlOrSpec(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const lower = raw.toLowerCase();
  if (lower.startsWith('github:') || lower.startsWith('git@github.com:')) {
    return true;
  }
  const candidateUrl = lower.startsWith('git+') ? raw.slice(4) : raw;
  try {
    const parsed = new URL(candidateUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (
      (host === 'github.com' || host === 'codeload.github.com') &&
      !pathname.includes('/releases/download/')
    ) {
      return true;
    }
  } catch {
    // Not a URL
  }
  return false;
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
  const specLower = spec.toLowerCase();

  if (
    specLower.startsWith('file:') ||
    specLower.startsWith('link:') ||
    specLower.startsWith('workspace:') ||
    input.isSymlinkOutsideNodeModules
  ) {
    return 'local-link';
  }

  // Tarball archives (including .tgz/.tar.gz with query/hash and GitHub release asset downloads) take precedence
  if (isTarballSpecOrUrl(spec) || (resolved && isTarballSpecOrUrl(resolved) && !spec)) {
    return 'tarball';
  }

  // GitHub repos (validated hostname, excluding /releases/download/)
  if (isGitHubUrlOrSpec(spec) || specLower.startsWith('git+') || isGitHubUrlOrSpec(resolved)) {
    return 'github';
  }

  if (specLower.startsWith('https://') || specLower.startsWith('http://')) {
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
