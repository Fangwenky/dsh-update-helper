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
import { listCordisPatchEntries } from './yamlPatcher.js';

export const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024; // 512 KB hard cap per file
export const MAX_SNAPSHOT_TOTAL_BYTES = 1024 * 1024; // 1 MB hard cap per snapshot directory
export const MAX_RETAINED_SNAPSHOTS = 10;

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
}

export interface SnapshotIntegrityResult {
  readonly valid: boolean;
  readonly snapshotId: string;
  readonly manifest?: SnapshotManifest;
  readonly verifiedFiles: readonly string[];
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

function isValidManifestObject(value: unknown): value is SnapshotManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.snapshotId === 'string' &&
    typeof obj.createdAt === 'string' &&
    typeof obj.trigger === 'string' &&
    typeof obj.profile === 'string' &&
    typeof obj.dshVersion === 'string' &&
    typeof obj.distribution === 'string' &&
    typeof obj.nodeVersion === 'string' &&
    typeof obj.pluginCount === 'number' &&
    Array.isArray(obj.enabledPlugins) &&
    Array.isArray(obj.files) &&
    typeof obj.totalSizeBytes === 'number'
  );
}

/**
 * Creates a zero-secret, `< 100 KB` (hard capped at 512 KB/file, 1 MB total) atomic control-plane
 * snapshot with `0o700` directory permissions, SHA-256 checksums, and automatic 10-snapshot rotation.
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

  try {
    const fileEntries: SnapshotFileEntry[] = [];
    let totalBytes = 0;
    let packageJsonBytes: Buffer | null = null;
    let cordisYamlBytes: Buffer | null = null;

    for (const relativePath of SNAPSHOT_ALLOWLIST_PATHS) {
      const sourcePath = sourceMap[relativePath];
      // Verify symlink containment within dshHomeDir BEFORE reading any bytes.
      const safeSource = assertPathWithinRoot(helperPaths.dshHomeDir, sourcePath);

      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(safeSource);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          continue;
        }
        throw error;
      }

      if (!stat.isFile()) {
        throw new SnapshotStoreError(
          'SNAPSHOT_UNSAFE_SOURCE',
          `Allowlisted snapshot source is not a regular file: ${safeSource}`,
        );
      }

      if (stat.size > MAX_SNAPSHOT_FILE_BYTES) {
        throw new SnapshotStoreError(
          'SNAPSHOT_FILE_TOO_LARGE',
          `Control-plane file "${relativePath}" (${stat.size} bytes) exceeds hard limit of ${MAX_SNAPSHOT_FILE_BYTES} bytes.`,
        );
      }

      const content = await fs.promises.readFile(safeSource);
      if (content.byteLength > MAX_SNAPSHOT_FILE_BYTES) {
        throw new SnapshotStoreError(
          'SNAPSHOT_FILE_TOO_LARGE',
          `Control-plane file "${relativePath}" (${content.byteLength} bytes) exceeds hard limit of ${MAX_SNAPSHOT_FILE_BYTES} bytes.`,
        );
      }

      totalBytes += content.byteLength;
      if (totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
        throw new SnapshotStoreError(
          'SNAPSHOT_TOTAL_TOO_LARGE',
          `Snapshot "${snapshotId}" total payload (${totalBytes} bytes) exceeds hard limit of ${MAX_SNAPSHOT_TOTAL_BYTES} bytes.`,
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
    const manifest: SnapshotManifest = {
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
    if (totalBytes + manifestByteLen > MAX_SNAPSHOT_TOTAL_BYTES) {
      throw new SnapshotStoreError(
        'SNAPSHOT_TOTAL_TOO_LARGE',
        `Snapshot "${snapshotId}" including manifest (${totalBytes + manifestByteLen} bytes) exceeds hard limit of ${MAX_SNAPSHOT_TOTAL_BYTES} bytes.`,
      );
    }

    const manifestPath = assertPathWithinRoot(snapshotDir, path.join(snapshotDir, 'manifest.json'));
    await atomicWriteFile(manifestPath, manifestJson, { dirMode: 0o700, fileMode: 0o600 });

    await pruneOldSnapshots(
      params.dshHomeDir,
      params.maxRetained ?? MAX_RETAINED_SNAPSHOTS,
      snapshotId,
    );

    return manifest;
  } catch (error) {
    // Roll back partial snapshot directory on any error.
    await fs.promises.rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function pruneOldSnapshots(
  dshHomeDir: string,
  maxRetained: number,
  protectedSnapshotId: string,
): Promise<void> {
  const limit = Math.max(1, maxRetained);
  const all = await listSnapshots(dshHomeDir);
  if (all.length <= limit) {
    return;
  }

  const toDelete = all.slice(limit);
  for (const snap of toDelete) {
    if (snap.snapshotId === protectedSnapshotId) {
      continue;
    }
    const dir = resolveSnapshotDir(dshHomeDir, snap.snapshotId);
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Loads a single snapshot manifest by ID, or returns `null` if not found.
 */
export async function getSnapshot(
  dshHomeDir: string,
  snapshotId: string,
): Promise<SnapshotManifest | null> {
  const safeId = validateSafeIdentifier(snapshotId, 'snapshotId');
  const snapshotDir = resolveSnapshotDir(dshHomeDir, safeId);
  const manifestPath = assertPathWithinRoot(snapshotDir, path.join(snapshotDir, 'manifest.json'));

  let raw: string;
  try {
    raw = await fs.promises.readFile(manifestPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return null;
    }
    throw error;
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
 * Lists snapshots sorted newest-first, optionally filtered by profile.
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
    if (!entry.isDirectory()) {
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
    const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (!Number.isNaN(timeDiff) && timeDiff !== 0) {
      return timeDiff;
    }
    return b.snapshotId.localeCompare(a.snapshotId);
  });

  return manifests;
}

/**
 * Verifies every file listed in a snapshot's `manifest.json` against the allowlist,
 * path containment, byte size limits, and exact SHA-256 checksums.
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

  let manifestRaw: string;
  try {
    manifestRaw = await fs.promises.readFile(manifestPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return {
        valid: false,
        snapshotId: safeId,
        verifiedFiles,
        errors: [`Snapshot manifest not found for "${safeId}".`],
      };
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRaw);
  } catch {
    return {
      valid: false,
      snapshotId: safeId,
      verifiedFiles,
      errors: [`Snapshot manifest.json for "${safeId}" contains invalid JSON.`],
    };
  }

  if (!isValidManifestObject(parsed)) {
    return {
      valid: false,
      snapshotId: safeId,
      verifiedFiles,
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

    let content: Buffer;
    try {
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) {
        errors.push(`Snapshot entry "${entry.relativePath}" is not a regular file.`);
        continue;
      }
      content = await fs.promises.readFile(filePath);
    } catch (readError) {
      if ((readError as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        errors.push(`Missing snapshot file: "${entry.relativePath}".`);
      } else {
        errors.push(
          `Unable to read snapshot file "${entry.relativePath}": ${readError instanceof Error ? readError.message : String(readError)}`,
        );
      }
      continue;
    }

    if (content.byteLength > MAX_SNAPSHOT_FILE_BYTES) {
      errors.push(
        `Snapshot file "${entry.relativePath}" (${content.byteLength} bytes) exceeds 512 KB cap.`,
      );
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
  }

  if (computedTotalBytes !== parsed.totalSizeBytes) {
    errors.push(
      `Total size mismatch: manifest declares ${parsed.totalSizeBytes} bytes, verified ${computedTotalBytes} bytes.`,
    );
  }

  const manifestBytes = Buffer.byteLength(manifestRaw, 'utf8');
  if (computedTotalBytes + manifestBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
    errors.push(
      `Snapshot total size (${computedTotalBytes + manifestBytes} bytes) exceeds 1 MB hard cap.`,
    );
  }

  return {
    valid: errors.length === 0,
    snapshotId: safeId,
    manifest: parsed,
    verifiedFiles,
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
 * Reads an allowlisted file from a snapshot directory (after validating path containment).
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
  return fs.promises.readFile(filePath);
}
