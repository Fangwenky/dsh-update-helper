import {
  type QuarantineRecord,
  type RestoreQuarantinedInput,
  type RestoreQuarantinedResult,
  assertPathWithinRoot,
  atomicWriteFile,
  resolveProfileControlFiles,
  resolveQuarantineFile,
  resolveUpdateHelperPaths,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/index.js';
import { safeReadRegularFileUtf8 } from './lockfile.js';
import { applyQuarantineOverridesFile, removeQuarantineOverridesFile } from './yamlPatcher.js';

export const MAX_QUARANTINE_FILE_BYTES = 512 * 1024;

export class QuarantineStoreError extends Error {
  readonly code: 'QUARANTINE_STORE_CORRUPT';

  constructor(message: string) {
    super(message);
    this.name = 'QuarantineStoreError';
    this.code = 'QUARANTINE_STORE_CORRUPT';
  }
}

interface QuarantineStoreDocument {
  readonly schemaVersion: 1;
  readonly profile: string;
  readonly updatedAt: string;
  readonly records: readonly QuarantineRecord[];
}

export interface QuarantinePluginEntryInput {
  readonly id?: string;
  readonly packageName: string;
  readonly displayName?: string;
  readonly previousVersion: string;
  readonly previousEnabled?: boolean;
  readonly reason: string;
  readonly targetDshVersion: string;
  readonly snapshotId?: string;
  readonly availableUpgradeVersion?: string;
}

export interface QuarantineStoreDeps {
  readonly now?: () => Date;
}

export interface RestoreQuarantinedOptions extends QuarantineStoreDeps {
  readonly upgradePlugin?: (record: QuarantineRecord) => Promise<void>;
}

function isQuarantineRecord(value: unknown): value is QuarantineRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    typeof obj.packageName === 'string' &&
    typeof obj.displayName === 'string' &&
    typeof obj.previousVersion === 'string' &&
    typeof obj.previousEnabled === 'boolean' &&
    typeof obj.quarantinedAt === 'string' &&
    typeof obj.reason === 'string' &&
    typeof obj.targetDshVersion === 'string'
  );
}

/**
 * [P1-7] & [P2-3]: Reads `quarantine/<profile>.json` via bounded regular-file read (`O_NOFOLLOW`)
 * and throws `QuarantineStoreError` on corrupted JSON instead of silently clearing records.
 */
async function readQuarantineRecords(
  dshHomeDir: string,
  profile: string,
): Promise<readonly QuarantineRecord[]> {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const filePath = resolveQuarantineFile(dshHomeDir, safeProfile);

  const raw = await safeReadRegularFileUtf8(filePath, {
    maxBytes: MAX_QUARANTINE_FILE_BYTES,
    allowMissing: true,
  });
  if (raw === null) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new QuarantineStoreError(
      `Quarantine store file "${filePath}" contains invalid JSON; refusing to silently discard records.`,
    );
  }

  if (Array.isArray(parsed)) {
    return parsed.filter(isQuarantineRecord);
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as { records?: unknown }).records)
  ) {
    return (parsed as { records: unknown[] }).records.filter(isQuarantineRecord);
  }

  throw new QuarantineStoreError(
    `Quarantine store file "${filePath}" has an unexpected schema; refusing to silently discard records.`,
  );
}

async function writeQuarantineRecords(
  dshHomeDir: string,
  profile: string,
  records: readonly QuarantineRecord[],
  now: () => Date,
): Promise<void> {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const helperPaths = resolveUpdateHelperPaths(dshHomeDir);
  const filePath = assertPathWithinRoot(
    helperPaths.quarantineDir,
    resolveQuarantineFile(dshHomeDir, safeProfile),
  );

  const doc: QuarantineStoreDocument = {
    schemaVersion: 1,
    profile: safeProfile,
    updatedAt: now().toISOString(),
    records,
  };
  await atomicWriteFile(filePath, `${JSON.stringify(doc, null, 2)}\n`, {
    dirMode: 0o700,
    fileMode: 0o600,
  });
}

/**
 * Lists all quarantined plugins for a given profile.
 */
export async function listQuarantined(
  dshHomeDir: string,
  profile: string,
): Promise<readonly QuarantineRecord[]> {
  return readQuarantineRecords(dshHomeDir, profile);
}

/**
 * Quarantines one or more plugins by appending marker-commented quarantine overrides to
 * `~/.dsh/profiles/<profile>/cordis.patch.yml` (preserving all user config and `!!js` guards)
 * and recording full metadata in `~/.dsh/update-helper/quarantine/<profile>.json`.
 * [P2-3]: Preserves the original `prior.previousEnabled` on repeated quarantine.
 */
export async function quarantinePlugins(
  dshHomeDir: string,
  profile: string,
  entries: readonly QuarantinePluginEntryInput[],
  deps: QuarantineStoreDeps = {},
): Promise<readonly QuarantineRecord[]> {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const now = deps.now ?? (() => new Date());

  if (entries.length === 0) {
    return readQuarantineRecords(dshHomeDir, safeProfile);
  }

  const timestamp = now().toISOString();
  const existing = await readQuarantineRecords(dshHomeDir, safeProfile);
  const byPackage = new Map<string, QuarantineRecord>(
    existing.map((record) => [record.packageName, record]),
  );

  const newlyQuarantined: QuarantineRecord[] = [];
  for (const entry of entries) {
    const packageName = validateNpmPackageName(entry.packageName);
    const targetDshVersion = validateSemverVersion(entry.targetDshVersion);
    const snapshotId =
      entry.snapshotId !== undefined
        ? validateSafeIdentifier(entry.snapshotId, 'snapshotId')
        : undefined;
    const availableUpgradeVersion =
      entry.availableUpgradeVersion !== undefined
        ? validateSemverVersion(entry.availableUpgradeVersion)
        : undefined;

    const prior = byPackage.get(packageName);
    const record: QuarantineRecord = {
      id: entry.id ?? prior?.id ?? packageName,
      packageName,
      displayName: entry.displayName ?? prior?.displayName ?? packageName,
      previousVersion: entry.previousVersion,
      // [P2-3]: Preserve first-recorded `prior.previousEnabled` when re-quarantining.
      previousEnabled:
        prior !== undefined ? prior.previousEnabled : (entry.previousEnabled ?? true),
      quarantinedAt: timestamp,
      reason: entry.reason,
      targetDshVersion,
      ...(snapshotId !== undefined ? { snapshotId } : {}),
      ...(availableUpgradeVersion !== undefined ? { availableUpgradeVersion } : {}),
    };
    byPackage.set(packageName, record);
    newlyQuarantined.push(record);
  }

  const merged = [...byPackage.values()].sort((a, b) => a.packageName.localeCompare(b.packageName));

  // [P1-5]: Append marker-commented quarantine overrides (never mutating user `!!js` guards in-place).
  const controlFiles = resolveProfileControlFiles(dshHomeDir, safeProfile);
  await applyQuarantineOverridesFile(
    dshHomeDir,
    controlFiles.cordisPatch,
    newlyQuarantined.map((record) => ({
      packageName: record.packageName,
      id: record.id,
    })),
  );

  await writeQuarantineRecords(dshHomeDir, safeProfile, merged, now);
  return newlyQuarantined;
}

/**
 * Restores one or more quarantined plugins by cleanly removing their dedicated quarantine
 * override markers from `cordis.patch.yml` and removing them from `quarantine/<profile>.json`.
 * [P2-3]: In `all: true` mode, a single invalid record is reported in `failed` without blocking others.
 */
export async function restoreQuarantinedPlugins(
  dshHomeDir: string,
  profile: string,
  input: Omit<RestoreQuarantinedInput, 'profile'>,
  options: RestoreQuarantinedOptions = {},
): Promise<RestoreQuarantinedResult> {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const now = options.now ?? (() => new Date());
  const existing = await readQuarantineRecords(dshHomeDir, safeProfile);

  const byPackage = new Map(existing.map((rec) => [rec.packageName, rec]));
  const restored: string[] = [];
  const failed: { readonly packageName: string; readonly error: string }[] = [];
  const remaining = new Map(byPackage);
  const cordisRemovals: { packageName: string; id: string; previousEnabled: boolean }[] = [];

  const targetNames: string[] = [];
  if (input.all) {
    for (const rec of existing) {
      try {
        targetNames.push(validateNpmPackageName(rec.packageName));
      } catch (err) {
        failed.push({
          packageName: rec.packageName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } else {
    for (const name of input.packageNames ?? []) {
      targetNames.push(validateNpmPackageName(name));
    }
  }

  const targetSet = new Set(targetNames);

  for (const packageName of targetSet) {
    const record = byPackage.get(packageName);
    if (!record) {
      failed.push({
        packageName,
        error: `Plugin "${packageName}" is not currently quarantined in profile "${safeProfile}".`,
      });
      continue;
    }

    if (input.upgradeBeforeRestore && options.upgradePlugin) {
      try {
        await options.upgradePlugin(record);
      } catch (error) {
        failed.push({
          packageName,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
    }

    cordisRemovals.push({
      packageName: record.packageName,
      id: record.id,
      previousEnabled: record.previousEnabled,
    });
    remaining.delete(packageName);
    restored.push(packageName);
  }

  if (cordisRemovals.length > 0) {
    const controlFiles = resolveProfileControlFiles(dshHomeDir, safeProfile);
    await removeQuarantineOverridesFile(dshHomeDir, controlFiles.cordisPatch, cordisRemovals);
    const updatedRecords = [...remaining.values()].sort((a, b) =>
      a.packageName.localeCompare(b.packageName),
    );
    await writeQuarantineRecords(dshHomeDir, safeProfile, updatedRecords, now);
  }

  return { restored, failed };
}

/**
 * Convenience wrapper to restore a single quarantined plugin.
 */
export async function restoreQuarantinedPlugin(
  dshHomeDir: string,
  profile: string,
  packageName: string,
  options: RestoreQuarantinedOptions & { readonly upgradeBeforeRestore?: boolean } = {},
): Promise<RestoreQuarantinedResult> {
  return restoreQuarantinedPlugins(
    dshHomeDir,
    profile,
    {
      packageNames: [packageName],
      upgradeBeforeRestore: options.upgradeBeforeRestore,
    },
    options,
  );
}

/**
 * Removes a single plugin record from `quarantine/<profile>.json` without touching `cordis.patch.yml`.
 */
export async function removeQuarantineRecord(
  dshHomeDir: string,
  profile: string,
  packageName: string,
  deps: QuarantineStoreDeps = {},
): Promise<boolean> {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const safePkg = validateNpmPackageName(packageName);
  const now = deps.now ?? (() => new Date());
  const existing = await readQuarantineRecords(dshHomeDir, safeProfile);
  const filtered = existing.filter((rec) => rec.packageName !== safePkg);
  if (filtered.length === existing.length) {
    return false;
  }
  await writeQuarantineRecords(dshHomeDir, safeProfile, filtered, now);
  return true;
}
