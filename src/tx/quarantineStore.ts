import fs from 'node:fs';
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
import { patchCordisPatchFile } from './yamlPatcher.js';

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

async function readQuarantineRecords(
  dshHomeDir: string,
  profile: string,
): Promise<readonly QuarantineRecord[]> {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const filePath = resolveQuarantineFile(dshHomeDir, safeProfile);

  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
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
  return [];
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
 * Quarantines one or more plugins by recording full metadata in
 * `~/.dsh/update-helper/quarantine/<profile>.json` and disabling them in
 * `~/.dsh/profiles/<profile>/cordis.patch.yml` (preserving all user plugin configs).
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
      previousEnabled: entry.previousEnabled ?? prior?.previousEnabled ?? true,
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

  // Disable in profile cordis.patch.yml WITHOUT removing user config or !!js tags.
  const controlFiles = resolveProfileControlFiles(dshHomeDir, safeProfile);
  await patchCordisPatchFile(
    dshHomeDir,
    controlFiles.cordisPatch,
    newlyQuarantined.map((record) => ({
      packageName: record.packageName,
      id: record.id,
      enabled: false,
    })),
  );

  await writeQuarantineRecords(dshHomeDir, safeProfile, merged, now);
  return newlyQuarantined;
}

/**
 * Restores one or more quarantined plugins back to their previous enabled state
 * and removes them from `~/.dsh/update-helper/quarantine/<profile>.json`.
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

  const requestedNames = input.all
    ? existing.map((rec) => rec.packageName)
    : (input.packageNames ?? []).map((name) => validateNpmPackageName(name));

  const targetSet = new Set(requestedNames);
  const byPackage = new Map(existing.map((rec) => [rec.packageName, rec]));

  const restored: string[] = [];
  const failed: { readonly packageName: string; readonly error: string }[] = [];
  const remaining = new Map(byPackage);
  const cordisUpdates: { packageName: string; id: string; enabled: boolean }[] = [];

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

    cordisUpdates.push({
      packageName: record.packageName,
      id: record.id,
      enabled: record.previousEnabled,
    });
    remaining.delete(packageName);
    restored.push(packageName);
  }

  if (cordisUpdates.length > 0) {
    const controlFiles = resolveProfileControlFiles(dshHomeDir, safeProfile);
    await patchCordisPatchFile(dshHomeDir, controlFiles.cordisPatch, cordisUpdates);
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
