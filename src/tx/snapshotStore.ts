import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type DshDistributionKind,
  type SnapshotFileEntry,
  type SnapshotManifest,
  type SnapshotTrigger,
  assertPathWithinRoot,
  atomicWriteFile,
  resolveProfileControlFiles,
  resolveQuarantineFile,
  resolveSnapshotDir,
  resolveUpdateHelperPaths,
  sha256Hex,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/index.js';
import { SafeReadFileError, safeReadRegularFile, safeReadRegularFileUtf8 } from './lockfile.js';
import { listCordisPatchEntries } from './yamlPatcher.js';

export const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024; // 512 KB hard cap per standard control-plane file
export const MAX_SNAPSHOT_LOCKFILE_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap for profile pnpm-lock.yaml
export const MAX_SNAPSHOT_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MiB hard cap per snapshot directory
export const MAX_SNAPSHOT_MANIFEST_BYTES = 128 * 1024; // 128 KB hard cap for manifest.json

export function getSnapshotFileMaxBytes(relativePath: SnapshotAllowlistRelativePath): number {
  return relativePath === 'profile-pnpm-lock.yaml'
    ? MAX_SNAPSHOT_LOCKFILE_BYTES
    : MAX_SNAPSHOT_FILE_BYTES;
}
export const MAX_RETAINED_SNAPSHOTS = 10;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const VALID_TRIGGERS = new Set<SnapshotTrigger>([
  'auto-upgrade',
  'manual',
  'safe-mode',
  'pre-rollback',
]);
const VALID_DISTRIBUTIONS = new Set<DshDistributionKind>([
  'electron-desktop',
  'npm-global',
  'pnpm-global',
  'npx-ephemeral',
  'git-source',
  'unknown',
]);

export type SnapshotAllowlistRelativePath =
  | 'global-cordis.patch.yml'
  | 'profile-package.json'
  | 'profile-pnpm-lock.yaml'
  | 'profile-cordis.patch.yml'
  | 'profile-compatibility.json'
  | 'profile-quarantine.json';

export const SNAPSHOT_ALLOWLIST_PATHS: readonly SnapshotAllowlistRelativePath[] = [
  'global-cordis.patch.yml',
  'profile-package.json',
  'profile-pnpm-lock.yaml',
  'profile-cordis.patch.yml',
  'profile-compatibility.json',
  'profile-quarantine.json',
] as const;

const SNAPSHOT_ALLOWLIST_SET = new Set<string>(SNAPSHOT_ALLOWLIST_PATHS);

export type SnapshotErrorCode =
  | 'SNAPSHOT_FILE_TOO_LARGE'
  | 'SNAPSHOT_TOTAL_TOO_LARGE'
  | 'SNAPSHOT_NOT_FOUND'
  | 'SNAPSHOT_INTEGRITY_FAILED'
  | 'SNAPSHOT_UNSAFE_SOURCE';

export class SnapshotStoreError extends Error {
  readonly code: SnapshotErrorCode;
  readonly details?: readonly string[];

  constructor(code: SnapshotErrorCode, message: string, details?: readonly string[]) {
    super(message);
    this.name = 'SnapshotStoreError';
    this.code = code;
    this.details = details;
  }
}

export interface CreateSnapshotParams {
  readonly dshHomeDir: string;
  readonly profile: string;
  readonly trigger?: SnapshotTrigger;
  readonly dshVersion?: string;
  readonly targetDshVersion?: string;
  readonly distribution?: DshDistributionKind;
  readonly nodeVersion?: string;
  readonly note?: string;
  readonly now?: () => Date;
  readonly maxRetained?: number;
  /** Additional snapshot IDs that must NEVER be pruned during rotation (e.g., active rollback target). */
  readonly protectedSnapshotIds?: readonly string[];
  /** Optional tighter total byte limit (clamped to MAX_SNAPSHOT_TOTAL_BYTES). */
  readonly maxTotalBytes?: number;
}

export interface SnapshotIntegrityResult {
  readonly valid: boolean;
  readonly snapshotId: string;
  readonly manifest?: SnapshotManifest;
  readonly verifiedFiles: readonly string[];
  /** Exact SHA-256-verified file contents buffered in memory for TOCTOU-free rollback restoration. */
  readonly verifiedContents: ReadonlyMap<SnapshotAllowlistRelativePath, Buffer>;
  readonly errors: readonly string[];
}

export function isAllowlistedSnapshotFile(
  relativePath: string,
): relativePath is SnapshotAllowlistRelativePath {
  return SNAPSHOT_ALLOWLIST_SET.has(relativePath);
}

/**
 * Resolves the exact 6 allowlisted control-plane source file paths for a profile.
 */
export function resolveSnapshotSourceMap(
  dshHomeDir: string,
  profile: string,
): Readonly<Record<SnapshotAllowlistRelativePath, string>> {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const control = resolveProfileControlFiles(dshHomeDir, safeProfile);
  const quarantineFile = resolveQuarantineFile(dshHomeDir, safeProfile);

  return {
    'global-cordis.patch.yml': control.globalCordisPatch,
    'profile-package.json': control.packageJson,
    'profile-pnpm-lock.yaml': control.pnpmLock,
    'profile-cordis.patch.yml': control.cordisPatch,
    'profile-compatibility.json': control.compatibilityJson,
    'profile-quarantine.json': quarantineFile,
  };
}

function generateSnapshotId(date: Date): string {
  const stamp = date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\./g, '')
    .replace(/[^a-zA-Z0-9]/g, '');
  const suffix = randomBytes(4).toString('hex');
  return validateSafeIdentifier(`snap-${stamp}-${suffix}`, 'snapshotId');
}

/**
 * [P2-2]: Processes plugin states in order so a later `disabled: false` clears an earlier `disabled: true`.
 */
function extractPluginSummary(
  packageJsonBytes: Buffer | null,
  cordisYamlBytes: Buffer | null,
): { pluginCount: number; enabledPlugins: readonly string[] } {
  const discovered = new Set<string>();
  const disabled = new Set<string>();

  if (packageJsonBytes) {
    try {
      const parsed = JSON.parse(packageJsonBytes.toString('utf8')) as {
        dependencies?: Record<string, unknown>;
        optionalDependencies?: Record<string, unknown>;
      };
      for (const section of [parsed.dependencies, parsed.optionalDependencies]) {
        if (section && typeof section === 'object') {
          for (const pkgName of Object.keys(section)) {
            discovered.add(pkgName);
          }
        }
      }
    } catch {
      // Ignore malformed package.json when computing informational summary.
    }
  }

  if (cordisYamlBytes) {
    try {
      const entries = listCordisPatchEntries(cordisYamlBytes.toString('utf8'));
      for (const entry of entries) {
        const key = entry.name ?? entry.id;
        if (!key) {
          continue;
        }
        discovered.add(key);
        if (entry.disabled) {
          disabled.add(key);
        } else {
          disabled.delete(key);
        }
      }
    } catch {
      // Ignore malformed YAML when computing informational summary.
    }
  }

  const enabledPlugins = [...discovered].filter((name) => !disabled.has(name)).sort();
  return {
    pluginCount: discovered.size,
    enabledPlugins,
  };
}

function isValidSnapshotFileEntry(value: unknown): value is SnapshotFileEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.relativePath === 'string' &&
    typeof obj.originalPath === 'string' &&
    typeof obj.sha256 === 'string' &&
    SHA256_HEX_RE.test(obj.sha256) &&
    typeof obj.sizeBytes === 'number' &&
    Number.isInteger(obj.sizeBytes) &&
    obj.sizeBytes >= 0
  );
}

/**
 * [P1-3]: Strictly validates manifest schema including `snapshotId`, `profile`, and every `files[i]` item.
 */
function isValidManifestObject(value: unknown): value is SnapshotManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.snapshotId !== 'string' ||
    typeof obj.createdAt !== 'string' ||
    typeof obj.trigger !== 'string' ||
    !VALID_TRIGGERS.has(obj.trigger as SnapshotTrigger) ||
    typeof obj.profile !== 'string' ||
    typeof obj.dshVersion !== 'string' ||
    typeof obj.distribution !== 'string' ||
    !VALID_DISTRIBUTIONS.has(obj.distribution as DshDistributionKind) ||
    typeof obj.nodeVersion !== 'string' ||
    typeof obj.pluginCount !== 'number' ||
    !Number.isInteger(obj.pluginCount) ||
    obj.pluginCount < 0 ||
    !Array.isArray(obj.enabledPlugins) ||
    !obj.enabledPlugins.every((p) => typeof p === 'string') ||
    !Array.isArray(obj.files) ||
    !obj.files.every(isValidSnapshotFileEntry) ||
    typeof obj.totalSizeBytes !== 'number' ||
    !Number.isInteger(obj.totalSizeBytes) ||
    obj.totalSizeBytes < 0
  ) {
    return false;
  }

  try {
    validateSafeIdentifier(obj.snapshotId, 'snapshotId');
    validateSafeIdentifier(obj.profile, 'profile');
  } catch {
    return false;
  }

  return true;
}

function normalizeTimestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * [P1-4]: Collects snapshot IDs referenced by active `pending-plan.json`, `execution-state.json`,
 * or `quarantine/*.json` so automatic rotation never prunes an in-use snapshot.
 */
async function collectActiveProtectedSnapshotIds(dshHomeDir: string): Promise<Set<string>> {
  const protectedIds = new Set<string>();
  const helperPaths = resolveUpdateHelperPaths(dshHomeDir);

  const tryReadJson = async (filePath: string): Promise<unknown> => {
    const raw = await safeReadRegularFileUtf8(filePath, {
      maxBytes: MAX_SNAPSHOT_MANIFEST_BYTES,
      allowMissing: true,
    }).catch(() => null);
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };

  // 1. pending-plan.json
  const pending = (await tryReadJson(helperPaths.pendingPlanFile)) as {
    snapshotId?: unknown;
    status?: unknown;
  } | null;
  if (pending && typeof pending.snapshotId === 'string' && pending.status !== 'completed') {
    protectedIds.add(pending.snapshotId);
  }

  // 2. execution-state.json
  const execState = (await tryReadJson(helperPaths.executionStateFile)) as {
    snapshotId?: unknown;
    phase?: unknown;
  } | null;
  if (
    execState &&
    typeof execState.snapshotId === 'string' &&
    (execState.phase === 'running' ||
      execState.phase === 'awaiting-desktop-restart' ||
      execState.phase === 'prepared')
  ) {
    protectedIds.add(execState.snapshotId);
  }

  // 3. quarantine/*.json
  try {
    const qEntries = await fs.promises.readdir(helperPaths.quarantineDir, { withFileTypes: true });
    for (const entry of qEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue;
      }
      const qPath = assertPathWithinRoot(
        helperPaths.quarantineDir,
        path.join(helperPaths.quarantineDir, entry.name),
      );
      const qDoc = (await tryReadJson(qPath)) as { records?: unknown } | unknown[] | null;
      const records = Array.isArray(qDoc)
        ? qDoc
        : qDoc && typeof qDoc === 'object' && Array.isArray(qDoc.records)
          ? qDoc.records
          : [];
      for (const rec of records) {
        if (
          rec &&
          typeof rec === 'object' &&
          typeof (rec as { snapshotId?: unknown }).snapshotId === 'string'
        ) {
          protectedIds.add((rec as { snapshotId: string }).snapshotId);
        }
      }
    }
  } catch {
    // Missing quarantine dir is normal.
  }

  return protectedIds;
}

/**
 * Creates a zero-secret, atomic control-plane snapshot (hard capped at 512 KB per standard file,
 * 4 MiB for `pnpm-lock.yaml`, and 8 MiB total) with `0o700` directory permissions, `O_NOFOLLOW`
 * symlink rejection, SHA-256 checksums, and automatic 10-snapshot rotation.
 */
export async function createSnapshot(params: CreateSnapshotParams): Promise<SnapshotManifest> {
  const safeProfile = validateSafeIdentifier(params.profile, 'profile');
  const targetDshVersion =
    params.targetDshVersion !== undefined
      ? validateSemverVersion(params.targetDshVersion)
      : undefined;
  const now = params.now ?? (() => new Date());
  const createdDate = now();
  const snapshotId = generateSnapshotId(createdDate);

  const helperPaths = resolveUpdateHelperPaths(params.dshHomeDir);
  const snapshotsDir = assertPathWithinRoot(helperPaths.rootDir, helperPaths.snapshotsDir);
  const snapshotDir = resolveSnapshotDir(params.dshHomeDir, snapshotId);
  const sourceMap = resolveSnapshotSourceMap(params.dshHomeDir, safeProfile);

  await fs.promises.mkdir(snapshotsDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await fs.promises.chmod(snapshotsDir, 0o700).catch(() => undefined);
  }

  await fs.promises.mkdir(snapshotDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await fs.promises.chmod(snapshotDir, 0o700).catch(() => undefined);
  }

  const effectiveMaxTotalBytes =
    params.maxTotalBytes !== undefined &&
    Number.isFinite(params.maxTotalBytes) &&
    params.maxTotalBytes > 0
      ? Math.min(MAX_SNAPSHOT_TOTAL_BYTES, Math.floor(params.maxTotalBytes))
      : MAX_SNAPSHOT_TOTAL_BYTES;

  let manifest: SnapshotManifest;
  try {
    const fileEntries: SnapshotFileEntry[] = [];
    let totalBytes = 0;
    let packageJsonBytes: Buffer | null = null;
    let cordisYamlBytes: Buffer | null = null;

    for (const relativePath of SNAPSHOT_ALLOWLIST_PATHS) {
      const sourcePath = sourceMap[relativePath];
      const fileMaxBytes = getSnapshotFileMaxBytes(relativePath);
      // [P0-2]: First reject symlinks BEFORE assertPathWithinRoot/reading so even intra-root
      // symlinks pointing at `~/.dsh/.env` or `sessions/` are strictly blocked!
      let preLstat: fs.Stats | null = null;
      try {
        preLstat = await fs.promises.lstat(sourcePath);
      } catch (lstatError) {
        if ((lstatError as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          continue;
        }
        throw lstatError;
      }
      if (preLstat.isSymbolicLink() || !preLstat.isFile()) {
        throw new SnapshotStoreError(
          'SNAPSHOT_UNSAFE_SOURCE',
          `Allowlisted snapshot source "${relativePath}" is a symlink or non-regular file: ${sourcePath}`,
        );
      }

      const safeSource = assertPathWithinRoot(helperPaths.dshHomeDir, sourcePath);

      let content: Buffer | null;
      try {
        content = await safeReadRegularFile(safeSource, {
          maxBytes: fileMaxBytes,
          allowMissing: true,
        });
      } catch (readError) {
        if (readError instanceof SafeReadFileError) {
          if (readError.code === 'FILE_TOO_LARGE') {
            throw new SnapshotStoreError(
              'SNAPSHOT_FILE_TOO_LARGE',
              `Control-plane file "${relativePath}" exceeds hard limit of ${fileMaxBytes} bytes.`,
            );
          }
          throw new SnapshotStoreError(
            'SNAPSHOT_UNSAFE_SOURCE',
            `Allowlisted snapshot source "${relativePath}" rejected: ${readError.message}`,
          );
        }
        throw readError;
      }

      if (content === null) {
        continue;
      }

      totalBytes += content.byteLength;
      if (totalBytes > effectiveMaxTotalBytes) {
        throw new SnapshotStoreError(
          'SNAPSHOT_TOTAL_TOO_LARGE',
          `Snapshot "${snapshotId}" total payload (${totalBytes} bytes) exceeds hard limit of ${effectiveMaxTotalBytes} bytes.`,
        );
      }

      if (relativePath === 'profile-package.json') {
        packageJsonBytes = content;
      } else if (relativePath === 'profile-cordis.patch.yml') {
        cordisYamlBytes = content;
      }

      const destPath = assertPathWithinRoot(snapshotDir, path.join(snapshotDir, relativePath));
      await atomicWriteFile(destPath, content, { dirMode: 0o700, fileMode: 0o600 });

      fileEntries.push({
        relativePath,
        originalPath: safeSource,
        sha256: sha256Hex(content),
        sizeBytes: content.byteLength,
      });
    }

    const summary = extractPluginSummary(packageJsonBytes, cordisYamlBytes);
    manifest = {
      snapshotId,
      createdAt: createdDate.toISOString(),
      trigger: params.trigger ?? 'manual',
      profile: safeProfile,
      dshVersion: params.dshVersion ?? '0.0.0',
      ...(targetDshVersion !== undefined ? { targetDshVersion } : {}),
      distribution: params.distribution ?? 'unknown',
      nodeVersion: params.nodeVersion ?? process.versions.node,
      pluginCount: summary.pluginCount,
      enabledPlugins: summary.enabledPlugins,
      files: fileEntries,
      totalSizeBytes: totalBytes,
      ...(params.note !== undefined ? { note: params.note } : {}),
    };

    const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestByteLen = Buffer.byteLength(manifestJson, 'utf8');
    if (totalBytes + manifestByteLen > effectiveMaxTotalBytes) {
      throw new SnapshotStoreError(
        'SNAPSHOT_TOTAL_TOO_LARGE',
        `Snapshot "${snapshotId}" including manifest (${totalBytes + manifestByteLen} bytes) exceeds hard limit of ${effectiveMaxTotalBytes} bytes.`,
      );
    }

    const manifestPath = assertPathWithinRoot(snapshotDir, path.join(snapshotDir, 'manifest.json'));
    await atomicWriteFile(manifestPath, manifestJson, { dirMode: 0o700, fileMode: 0o600 });
  } catch (error) {
    // Roll back partial snapshot directory ONLY on creation failure.
    await fs.promises.rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  // [P1-4]: Run rotation OUTSIDE creation try/catch so a pruning issue never deletes the new snapshot.
  const rawLimit = params.maxRetained;
  const effectiveLimit =
    rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.floor(rawLimit)
      : MAX_RETAINED_SNAPSHOTS;

  const extraProtected = new Set<string>([snapshotId, ...(params.protectedSnapshotIds ?? [])]);
  await pruneOldSnapshots(params.dshHomeDir, effectiveLimit, extraProtected).catch(() => undefined);

  return manifest;
}

async function pruneOldSnapshots(
  dshHomeDir: string,
  maxRetained: number,
  explicitProtected: ReadonlySet<string>,
): Promise<void> {
  const all = await listSnapshots(dshHomeDir);
  if (all.length <= maxRetained) {
    return;
  }

  const activeRefs = await collectActiveProtectedSnapshotIds(dshHomeDir);
  const protectedIds = new Set<string>([...explicitProtected, ...activeRefs]);

  const toDelete = all.slice(maxRetained);
  for (const snap of toDelete) {
    if (protectedIds.has(snap.snapshotId)) {
      continue;
    }
    const dir = resolveSnapshotDir(dshHomeDir, snap.snapshotId);
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Loads a single snapshot manifest by ID (bounded regular-file read), or returns `null` if not found.
 */
export async function getSnapshot(
  dshHomeDir: string,
  snapshotId: string,
): Promise<SnapshotManifest | null> {
  const safeId = validateSafeIdentifier(snapshotId, 'snapshotId');
  const snapshotDir = resolveSnapshotDir(dshHomeDir, safeId);
  const manifestPath = assertPathWithinRoot(snapshotDir, path.join(snapshotDir, 'manifest.json'));

  let raw: string | null;
  try {
    raw = await safeReadRegularFileUtf8(manifestPath, {
      maxBytes: MAX_SNAPSHOT_MANIFEST_BYTES,
      allowMissing: true,
    });
  } catch (error) {
    if (error instanceof SafeReadFileError) {
      return null;
    }
    throw error;
  }

  if (raw === null) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isValidManifestObject(parsed) || parsed.snapshotId !== safeId) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Lists snapshots sorted newest-first (strict weak ordering even with malformed timestamps),
 * optionally filtered by profile.
 */
export async function listSnapshots(
  dshHomeDir: string,
  options: { readonly profile?: string } = {},
): Promise<readonly SnapshotManifest[]> {
  const filterProfile =
    options.profile !== undefined ? validateSafeIdentifier(options.profile, 'profile') : undefined;
  const helperPaths = resolveUpdateHelperPaths(dshHomeDir);
  const snapshotsDir = assertPathWithinRoot(helperPaths.rootDir, helperPaths.snapshotsDir);

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(snapshotsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  const manifests: SnapshotManifest[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      continue;
    }
    let safeId: string;
    try {
      safeId = validateSafeIdentifier(entry.name, 'snapshotId');
    } catch {
      continue;
    }
    const manifest = await getSnapshot(dshHomeDir, safeId);
    if (!manifest) {
      continue;
    }
    if (filterProfile && manifest.profile !== filterProfile) {
      continue;
    }
    manifests.push(manifest);
  }

  manifests.sort((a, b) => {
    const aMs = normalizeTimestampMs(a.createdAt);
    const bMs = normalizeTimestampMs(b.createdAt);
    if (bMs !== aMs) {
      return bMs > aMs ? 1 : -1;
    }
    return b.snapshotId.localeCompare(a.snapshotId);
  });

  return manifests;
}

/**
 * Verifies every file listed in a snapshot's `manifest.json` against the allowlist,
 * symlink rejection, path containment, byte size limits, and exact SHA-256 checksums.
 * Returns `verifiedContents` in memory so rollback can write atomically with zero TOCTOU.
 */
export async function verifySnapshotIntegrity(
  dshHomeDir: string,
  snapshotId: string,
): Promise<SnapshotIntegrityResult> {
  const safeId = validateSafeIdentifier(snapshotId, 'snapshotId');
  const snapshotDir = resolveSnapshotDir(dshHomeDir, safeId);
  const manifestPath = assertPathWithinRoot(snapshotDir, path.join(snapshotDir, 'manifest.json'));
  const errors: string[] = [];
  const verifiedFiles: string[] = [];
  const verifiedContents = new Map<SnapshotAllowlistRelativePath, Buffer>();

  let manifestRaw: string | null;
  try {
    manifestRaw = await safeReadRegularFileUtf8(manifestPath, {
      maxBytes: MAX_SNAPSHOT_MANIFEST_BYTES,
      allowMissing: true,
    });
  } catch (error) {
    if (error instanceof SafeReadFileError) {
      return {
        valid: false,
        snapshotId: safeId,
        verifiedFiles,
        verifiedContents,
        errors: [`Unsafe snapshot manifest for "${safeId}": ${error.message}`],
      };
    }
    throw error;
  }

  if (manifestRaw === null) {
    return {
      valid: false,
      snapshotId: safeId,
      verifiedFiles,
      verifiedContents,
      errors: [`Snapshot manifest not found for "${safeId}".`],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRaw);
  } catch {
    return {
      valid: false,
      snapshotId: safeId,
      verifiedFiles,
      verifiedContents,
      errors: [`Snapshot manifest.json for "${safeId}" contains invalid JSON.`],
    };
  }

  if (!isValidManifestObject(parsed)) {
    return {
      valid: false,
      snapshotId: safeId,
      verifiedFiles,
      verifiedContents,
      errors: [`Snapshot manifest.json for "${safeId}" failed schema validation.`],
    };
  }

  if (parsed.snapshotId !== safeId) {
    errors.push(
      `Snapshot manifest snapshotId mismatch: expected "${safeId}", got "${parsed.snapshotId}".`,
    );
  }

  let computedTotalBytes = 0;
  const seenRelative = new Set<string>();

  for (const entry of parsed.files) {
    if (!isAllowlistedSnapshotFile(entry.relativePath)) {
      errors.push(`Non-allowlisted file in snapshot manifest: "${entry.relativePath}".`);
      continue;
    }
    if (seenRelative.has(entry.relativePath)) {
      errors.push(`Duplicate file entry in snapshot manifest: "${entry.relativePath}".`);
      continue;
    }
    seenRelative.add(entry.relativePath);

    let filePath: string;
    try {
      filePath = assertPathWithinRoot(snapshotDir, path.join(snapshotDir, entry.relativePath));
    } catch (pathError) {
      errors.push(
        `Snapshot file "${entry.relativePath}" failed path containment check: ${pathError instanceof Error ? pathError.message : String(pathError)}`,
      );
      continue;
    }

    let content: Buffer | null;
    try {
      content = await safeReadRegularFile(filePath, {
        maxBytes: getSnapshotFileMaxBytes(entry.relativePath),
        allowMissing: true,
      });
    } catch (readError) {
      if (readError instanceof SafeReadFileError) {
        errors.push(`Snapshot entry "${entry.relativePath}" rejected: ${readError.message}`);
      } else {
        errors.push(
          `Unable to read snapshot file "${entry.relativePath}": ${readError instanceof Error ? readError.message : String(readError)}`,
        );
      }
      continue;
    }

    if (content === null) {
      errors.push(`Missing snapshot file: "${entry.relativePath}".`);
      continue;
    }

    if (content.byteLength !== entry.sizeBytes) {
      errors.push(
        `Size mismatch for "${entry.relativePath}": expected ${entry.sizeBytes} bytes, found ${content.byteLength} bytes.`,
      );
      continue;
    }

    const actualSha = sha256Hex(content);
    if (actualSha !== entry.sha256) {
      errors.push(
        `SHA-256 mismatch for "${entry.relativePath}": expected ${entry.sha256}, found ${actualSha}.`,
      );
      continue;
    }

    computedTotalBytes += content.byteLength;
    verifiedFiles.push(entry.relativePath);
    verifiedContents.set(entry.relativePath, content);
  }

  if (computedTotalBytes !== parsed.totalSizeBytes) {
    errors.push(
      `Total size mismatch: manifest declares ${parsed.totalSizeBytes} bytes, verified ${computedTotalBytes} bytes.`,
    );
  }

  const manifestBytes = Buffer.byteLength(manifestRaw, 'utf8');
  if (computedTotalBytes + manifestBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
    errors.push(
      `Snapshot total size (${computedTotalBytes + manifestBytes} bytes) exceeds ${MAX_SNAPSHOT_TOTAL_BYTES} bytes hard cap.`,
    );
  }

  return {
    valid: errors.length === 0,
    snapshotId: safeId,
    manifest: parsed,
    verifiedFiles,
    verifiedContents: errors.length === 0 ? verifiedContents : new Map(),
    errors,
  };
}

/**
 * Verifies snapshot integrity and throws `SnapshotStoreError` if any file is tampered or missing.
 */
export async function assertSnapshotIntegrity(
  dshHomeDir: string,
  snapshotId: string,
): Promise<SnapshotManifest> {
  const result = await verifySnapshotIntegrity(dshHomeDir, snapshotId);
  if (!result.valid || !result.manifest) {
    throw new SnapshotStoreError(
      'SNAPSHOT_INTEGRITY_FAILED',
      `Snapshot "${snapshotId}" failed integrity verification: ${result.errors.join(' | ')}`,
      result.errors,
    );
  }
  return result.manifest;
}

/**
 * Reads an allowlisted regular file from a snapshot directory (symlink-rejected & bounded).
 */
export async function readSnapshotFile(
  dshHomeDir: string,
  snapshotId: string,
  relativePath: SnapshotAllowlistRelativePath,
): Promise<Buffer> {
  if (!isAllowlistedSnapshotFile(relativePath)) {
    throw new SnapshotStoreError(
      'SNAPSHOT_UNSAFE_SOURCE',
      `Refusing to read non-allowlisted snapshot path: ${relativePath}`,
    );
  }
  const snapshotDir = resolveSnapshotDir(dshHomeDir, snapshotId);
  const filePath = assertPathWithinRoot(snapshotDir, path.join(snapshotDir, relativePath));
  const buf = await safeReadRegularFile(filePath, {
    maxBytes: getSnapshotFileMaxBytes(relativePath),
    allowMissing: false,
  });
  return buf as Buffer;
}
