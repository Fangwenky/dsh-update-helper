import os from 'node:os';
import path from 'node:path';
import { assertPathWithinRoot } from './security.js';
import { CONTROL_CHARS_RE, SecurityValidationError, validateSafeIdentifier } from './validators.js';

export const DSH_HOME_DIR_NAME = '.dsh' as const;
export const UPDATE_HELPER_DIR_NAME = 'update-helper' as const;

export interface UpdateHelperPaths {
  readonly dshHomeDir: string;
  readonly rootDir: string;
  readonly lockFile: string;
  readonly preferencesFile: string;
  readonly catalogCacheFile: string;
  readonly quarantineDir: string;
  readonly pendingPlanFile: string;
  readonly plansDir: string;
  readonly executionStateFile: string;
  readonly snapshotsDir: string;
  readonly rescueScripts: {
    readonly sh: string;
    readonly command: string;
    readonly bat: string;
  };
}

export interface ProfileControlFilePaths {
  readonly dshHomeDir: string;
  readonly profile: string;
  readonly profileDir: string;
  readonly globalCordisPatch: string;
  readonly packageJson: string;
  readonly pnpmLock: string;
  readonly cordisPatch: string;
  readonly compatibilityJson: string;
  readonly desktopLock: string;
  readonly nodeModulesDir: string;
}

/**
 * Resolves `DSH_HOME` honoring explicit override > `process.env.DSH_HOME` > `~/.dsh`.
 * Rejects paths containing null bytes or ASCII control characters (`[\x00-\x1f\x7f]`).
 */
export function resolveDshHomeDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (override !== undefined && CONTROL_CHARS_RE.test(override)) {
    throw new SecurityValidationError(
      'INVALID_DSH_HOME',
      `DSH_HOME override contains forbidden control characters: ${JSON.stringify(override)}`,
    );
  }
  const trimmedOverride = override?.trim();
  let raw: string;
  if (trimmedOverride) {
    raw = trimmedOverride;
  } else {
    if (env.DSH_HOME !== undefined && CONTROL_CHARS_RE.test(env.DSH_HOME)) {
      throw new SecurityValidationError(
        'INVALID_DSH_HOME',
        `DSH_HOME environment variable contains forbidden control characters: ${JSON.stringify(env.DSH_HOME)}`,
      );
    }
    const trimmedEnv = env.DSH_HOME?.trim();
    raw = trimmedEnv || path.join(os.homedir(), DSH_HOME_DIR_NAME);
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new SecurityValidationError(
      'INVALID_DSH_HOME',
      `Resolved DSH_HOME path contains forbidden control characters: ${JSON.stringify(raw)}`,
    );
  }
  return path.resolve(raw);
}

/**
 * Resolves `~/.dsh/profiles/<profile>` with identifier and path-containment validation.
 */
export function resolveProfileDir(dshHomeDir: string, profile: string): string {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const resolvedHome = path.resolve(dshHomeDir);
  return assertPathWithinRoot(resolvedHome, path.join(resolvedHome, 'profiles', safeProfile));
}

/**
 * Resolves `~/.dsh/update-helper` root directory.
 */
export function resolveUpdateHelperRoot(dshHomeDir: string): string {
  const resolvedHome = path.resolve(dshHomeDir);
  return assertPathWithinRoot(resolvedHome, path.join(resolvedHome, UPDATE_HELPER_DIR_NAME));
}

/**
 * Resolves all static managed paths under `~/.dsh/update-helper/`.
 */
export function resolveUpdateHelperPaths(dshHomeDir: string): UpdateHelperPaths {
  const resolvedHome = path.resolve(dshHomeDir);
  const rootDir = resolveUpdateHelperRoot(resolvedHome);

  return {
    dshHomeDir: resolvedHome,
    rootDir,
    lockFile: assertPathWithinRoot(rootDir, path.join(rootDir, 'lock.json')),
    preferencesFile: assertPathWithinRoot(rootDir, path.join(rootDir, 'preferences.json')),
    catalogCacheFile: assertPathWithinRoot(rootDir, path.join(rootDir, 'catalog-cache.json')),
    quarantineDir: assertPathWithinRoot(rootDir, path.join(rootDir, 'quarantine')),
    pendingPlanFile: assertPathWithinRoot(rootDir, path.join(rootDir, 'pending-plan.json')),
    plansDir: assertPathWithinRoot(rootDir, path.join(rootDir, 'plans')),
    executionStateFile: assertPathWithinRoot(rootDir, path.join(rootDir, 'execution-state.json')),
    snapshotsDir: assertPathWithinRoot(rootDir, path.join(rootDir, 'snapshots')),
    rescueScripts: {
      sh: assertPathWithinRoot(rootDir, path.join(rootDir, 'rescue.sh')),
      command: assertPathWithinRoot(rootDir, path.join(rootDir, 'rescue.command')),
      bat: assertPathWithinRoot(rootDir, path.join(rootDir, 'rescue.bat')),
    },
  };
}

/**
 * Resolves `~/.dsh/update-helper/quarantine/<profile>.json`.
 */
export function resolveQuarantineFile(dshHomeDir: string, profile: string): string {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const { quarantineDir } = resolveUpdateHelperPaths(dshHomeDir);
  return assertPathWithinRoot(quarantineDir, path.join(quarantineDir, `${safeProfile}.json`));
}

/**
 * Resolves `~/.dsh/update-helper/plans/<planId>.json`.
 */
export function resolvePlanFile(dshHomeDir: string, planId: string): string {
  const safePlanId = validateSafeIdentifier(planId, 'planId');
  const { plansDir } = resolveUpdateHelperPaths(dshHomeDir);
  return assertPathWithinRoot(plansDir, path.join(plansDir, `${safePlanId}.json`));
}

/**
 * Resolves `~/.dsh/update-helper/snapshots/<snapshotId>`.
 */
export function resolveSnapshotDir(dshHomeDir: string, snapshotId: string): string {
  const safeSnapshotId = validateSafeIdentifier(snapshotId, 'snapshotId');
  const { snapshotsDir } = resolveUpdateHelperPaths(dshHomeDir);
  return assertPathWithinRoot(snapshotsDir, path.join(snapshotsDir, safeSnapshotId));
}

/**
 * Resolves the allowlisted control-plane files for a given DSH profile.
 */
export function resolveProfileControlFiles(
  dshHomeDir: string,
  profile: string,
): ProfileControlFilePaths {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const resolvedHome = path.resolve(dshHomeDir);
  const profileDir = resolveProfileDir(resolvedHome, safeProfile);

  return {
    dshHomeDir: resolvedHome,
    profile: safeProfile,
    profileDir,
    globalCordisPatch: assertPathWithinRoot(
      resolvedHome,
      path.join(resolvedHome, 'cordis.patch.yml'),
    ),
    packageJson: assertPathWithinRoot(profileDir, path.join(profileDir, 'package.json')),
    pnpmLock: assertPathWithinRoot(profileDir, path.join(profileDir, 'pnpm-lock.yaml')),
    cordisPatch: assertPathWithinRoot(profileDir, path.join(profileDir, 'cordis.patch.yml')),
    compatibilityJson: assertPathWithinRoot(
      profileDir,
      path.join(profileDir, 'compatibility.json'),
    ),
    desktopLock: assertPathWithinRoot(profileDir, path.join(profileDir, 'lock')),
    nodeModulesDir: assertPathWithinRoot(profileDir, path.join(profileDir, 'node_modules')),
  };
}
