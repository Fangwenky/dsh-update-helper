import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLI_EXIT_CODES,
  type CliExitCode,
  type LockfileRecord,
  assertPathWithinRoot,
  resolveUpdateHelperPaths,
  validateSafeIdentifier,
} from '../core/index.js';

export type PidAliveChecker = (pid: number) => boolean;

export const MAX_LOCKFILE_BYTES = 16 * 1024;
export const DEFAULT_CROSS_HOST_STALE_TTL_MS = 10 * 60 * 1000;
const RECLAIM_LOCK_TTL_MS = 5_000;
const MAX_ACQUIRE_ATTEMPTS = 8;
const PARTIAL_FILE_GRACE_MS = 1_500;
const PARTIAL_FILE_RETRY_DELAY_MS = 45;

export type SafeReadFileErrorCode = 'SYMLINK_REJECTED' | 'NOT_REGULAR_FILE' | 'FILE_TOO_LARGE';

export class SafeReadFileError extends Error {
  readonly code: SafeReadFileErrorCode;
  readonly filePath: string;
  readonly sizeBytes?: number;
  readonly maxBytes?: number;

  constructor(
    code: SafeReadFileErrorCode,
    filePath: string,
    message: string,
    meta?: { readonly sizeBytes?: number; readonly maxBytes?: number },
  ) {
    super(message);
    this.name = 'SafeReadFileError';
    this.code = code;
    this.filePath = filePath;
    this.sizeBytes = meta?.sizeBytes;
    this.maxBytes = meta?.maxBytes;
  }
}

export interface SafeReadFileOptions {
  readonly maxBytes: number;
  readonly allowMissing?: boolean;
}

/**
 * Safely reads a regular file with `lstat` symlink rejection, `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`
 * fd open, `fstat()` verification on the same fd (TOCTOU-free), and strict bounded byte reading.
 */
export async function safeReadRegularFile(
  filePath: string,
  options: SafeReadFileOptions,
): Promise<Buffer | null> {
  const { maxBytes, allowMissing = false } = options;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error(`maxBytes must be a positive finite number, got: ${String(maxBytes)}`);
  }

  let lstat: fs.Stats;
  try {
    lstat = await fs.promises.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT' && allowMissing) {
      return null;
    }
    throw error;
  }

  if (lstat.isSymbolicLink()) {
    throw new SafeReadFileError(
      'SYMLINK_REJECTED',
      filePath,
      `Refusing to read symbolic link: ${filePath}`,
    );
  }
  if (!lstat.isFile()) {
    throw new SafeReadFileError(
      'NOT_REGULAR_FILE',
      filePath,
      `Refusing to read non-regular file: ${filePath}`,
    );
  }
  if (lstat.size > maxBytes) {
    throw new SafeReadFileError(
      'FILE_TOO_LARGE',
      filePath,
      `File "${filePath}" (${lstat.size} bytes) exceeds limit of ${maxBytes} bytes.`,
      { sizeBytes: lstat.size, maxBytes },
    );
  }

  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' && allowMissing) {
      return null;
    }
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new SafeReadFileError(
        'SYMLINK_REJECTED',
        filePath,
        `Refusing to follow symbolic link on open: ${filePath}`,
      );
    }
    throw error;
  }

  try {
    const fstat = await handle.stat();
    if (!fstat.isFile()) {
      throw new SafeReadFileError(
        'NOT_REGULAR_FILE',
        filePath,
        `Opened descriptor is not a regular file: ${filePath}`,
      );
    }
    if (fstat.size > maxBytes) {
      throw new SafeReadFileError(
        'FILE_TOO_LARGE',
        filePath,
        `File "${filePath}" (${fstat.size} bytes) exceeds limit of ${maxBytes} bytes.`,
        { sizeBytes: fstat.size, maxBytes },
      );
    }

    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkSize = Math.min(64 * 1024, maxBytes + 1);

    while (true) {
      const remainingAllowance = maxBytes - totalRead + 1;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remainingAllowance));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new SafeReadFileError(
          'FILE_TOO_LARGE',
          filePath,
          `File "${filePath}" exceeded limit of ${maxBytes} bytes while reading.`,
          { sizeBytes: totalRead, maxBytes },
        );
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }

    return chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, totalRead);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Safely reads a regular UTF-8 text file with symlink rejection and strict byte cap.
 */
export async function safeReadRegularFileUtf8(
  filePath: string,
  options: SafeReadFileOptions,
): Promise<string | null> {
  const buf = await safeReadRegularFile(filePath, options);
  return buf === null ? null : buf.toString('utf8');
}

interface InternalLockfileRecord extends LockfileRecord {
  readonly token?: string;
}

export interface LockfileDeps {
  readonly isPidAlive?: PidAliveChecker;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly currentPid?: number;
  readonly hostname?: string;
}

export interface AcquireLockOptions extends LockfileDeps {
  readonly dshHomeDir: string;
  readonly operation: string;
  readonly profile: string;
  /** Optional TTL in ms after which a lock is treated as stale even if PID appears alive. */
  readonly staleTtlMs?: number;
}

export interface LockHandle {
  readonly lockPath: string;
  readonly record: LockfileRecord;
  release(): Promise<void>;
}

export interface LockfileInspection {
  readonly exists: boolean;
  readonly lockPath: string;
  readonly record: LockfileRecord | null;
  readonly isStale: boolean;
  readonly reason?: string;
}

export class LockConflictError extends Error {
  readonly code = 'LOCK_CONFLICT' as const;
  readonly exitCode: CliExitCode = CLI_EXIT_CODES.LOCK_OR_TIMEOUT;
  readonly lockPath: string;
  readonly holder: LockfileRecord;

  constructor(lockPath: string, holder: LockfileRecord, message?: string) {
    super(
      message ??
        `Another dsh-update-helper operation (${holder.operation}) on profile "${holder.profile}" is currently running (pid=${holder.pid}, startedAt=${holder.startedAt}).`,
    );
    this.name = 'LockConflictError';
    this.lockPath = lockPath;
    this.holder = holder;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Checks whether a process PID is alive using `process.kill(pid, 0)`.
 * `EPERM` means the process exists (owned by another user); `ESRCH` means it is dead/zombie.
 */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'EPERM') {
      return true;
    }
    if (code === 'ESRCH') {
      return false;
    }
    return false;
  }
}

function parseLockRecord(raw: string): InternalLockfileRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.pid !== 'number' ||
      !Number.isInteger(obj.pid) ||
      obj.pid <= 0 ||
      typeof obj.startedAt !== 'string' ||
      typeof obj.operation !== 'string' ||
      obj.operation.length === 0 ||
      typeof obj.profile !== 'string' ||
      obj.profile.length === 0
    ) {
      return null;
    }
    return {
      pid: obj.pid,
      startedAt: obj.startedAt,
      operation: obj.operation,
      profile: obj.profile,
      ...(typeof obj.hostname === 'string' ? { hostname: obj.hostname } : {}),
      ...(typeof obj.token === 'string' && obj.token.length > 0 ? { token: obj.token } : {}),
    };
  } catch {
    return null;
  }
}

function stripInternalToken(rec: InternalLockfileRecord): LockfileRecord {
  return {
    pid: rec.pid,
    startedAt: rec.startedAt,
    operation: rec.operation,
    profile: rec.profile,
    ...(rec.hostname !== undefined ? { hostname: rec.hostname } : {}),
  };
}

function isRecordExpired(record: LockfileRecord, nowMs: number, staleTtlMs?: number): boolean {
  if (staleTtlMs === undefined || !Number.isFinite(staleTtlMs) || staleTtlMs <= 0) {
    return false;
  }
  const startedMs = Date.parse(record.startedAt);
  if (Number.isNaN(startedMs)) {
    return true;
  }
  return nowMs - startedMs > staleTtlMs;
}

function evaluateRecordStaleness(
  record: InternalLockfileRecord,
  options: {
    readonly checkAlive: PidAliveChecker;
    readonly nowMs: number;
    readonly currentHostname: string;
    readonly staleTtlMs?: number;
  },
): { readonly isStale: boolean; readonly reason?: string } {
  // [P2-1]: On shared $HOME across different hosts, local process.kill(pid, 0) is meaningless;
  // evaluate staleness strictly via TTL instead of misinterpreting a foreign PID.
  if (record.hostname && record.hostname !== options.currentHostname) {
    const effectiveTtl = options.staleTtlMs ?? DEFAULT_CROSS_HOST_STALE_TTL_MS;
    if (isRecordExpired(record, options.nowMs, effectiveTtl)) {
      return {
        isStale: true,
        reason: `Remote host lock (${record.hostname}, pid=${record.pid}) exceeded TTL (${effectiveTtl}ms).`,
      };
    }
    return { isStale: false };
  }

  let alive = false;
  try {
    alive = options.checkAlive(record.pid);
  } catch {
    alive = false;
  }

  if (!alive) {
    return {
      isStale: true,
      reason: `Lock holder PID ${record.pid} is no longer running (ESRCH).`,
    };
  }

  if (isRecordExpired(record, options.nowMs, options.staleTtlMs)) {
    return {
      isStale: true,
      reason: `Lock held by PID ${record.pid} exceeded TTL (${options.staleTtlMs}ms).`,
    };
  }

  return { isStale: false };
}

/**
 * Atomically publishes complete lockfile payload via same-dir temp file + `fsync` + `link`,
 * falling back to `O_CREAT | O_EXCL` only when hardlinks are unsupported by the filesystem.
 * Returns `true` if published, `false` if `lockPath` already exists (`EEXIST`).
 */
async function publishLockfileAtomically(
  lockPath: string,
  payload: string,
  currentPid: number,
  token: string,
): Promise<boolean> {
  const parentDir = path.dirname(lockPath);
  const tempPath = path.join(parentDir, `.lock-${currentPid}-${token.slice(0, 12)}.tmp`);

  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(tempPath, 'wx', 0o600);
    await handle.writeFile(payload, { encoding: 'utf8' });
    if (process.platform !== 'win32') {
      await handle.chmod(0o600).catch(() => undefined);
    }
    await handle.sync();
    await handle.close();
    handle = null;

    try {
      await fs.promises.link(tempPath, lockPath);
      await fs.promises.unlink(tempPath).catch(() => undefined);
      return true;
    } catch (linkError) {
      const code = (linkError as NodeJS.ErrnoException | null)?.code;
      await fs.promises.unlink(tempPath).catch(() => undefined);

      if (code === 'EEXIST') {
        return false;
      }

      // Filesystems without hardlink support (e.g., certain FAT/FUSE/macOS SMB mounts): fallback to O_CREAT|O_EXCL.
      if (
        code === 'EPERM' ||
        code === 'EXDEV' ||
        code === 'ENOTSUP' ||
        code === 'EOPNOTSUPP' ||
        code === 'ENOSYS'
      ) {
        const openFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
        let wxHandle: fs.promises.FileHandle | null = null;
        try {
          wxHandle = await fs.promises.open(lockPath, openFlags, 0o600);
          await wxHandle.writeFile(payload, { encoding: 'utf8' });
          if (process.platform !== 'win32') {
            await wxHandle.chmod(0o600).catch(() => undefined);
          }
          await wxHandle.sync();
          await wxHandle.close();
          wxHandle = null;
          return true;
        } catch (wxError) {
          if (wxHandle) {
            await wxHandle.close().catch(() => undefined);
          }
          if ((wxError as NodeJS.ErrnoException | null)?.code === 'EEXIST') {
            return false;
          }
          throw wxError;
        }
      }

      throw linkError;
    }
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.promises.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function isSameInode(a: fs.Stats, b: fs.Stats): boolean {
  if (a.ino !== 0 && b.ino !== 0) {
    return a.ino === b.ino && a.dev === b.dev;
  }
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

/**
 * Serializes stale/corrupt lock reclamation via a short-TTL `lock.reclaim` (`wx`) guard,
 * re-verifying inode + token/content before unlinking `lockPath` to eliminate TOCTOU races.
 */
async function reclaimStaleLockSafely(params: {
  readonly lockPath: string;
  readonly reclaimPath: string;
  readonly expectedStat: fs.Stats;
  readonly expectedRaw: string;
  readonly expectedToken?: string;
  readonly currentPid: number;
  readonly currentHostname: string;
  readonly staleTtlMs?: number;
  readonly enforcePartialGrace?: boolean;
  readonly now: () => Date;
  readonly checkAlive: PidAliveChecker;
}): Promise<boolean> {
  const {
    lockPath,
    reclaimPath,
    expectedStat,
    expectedRaw,
    expectedToken,
    currentPid,
    currentHostname,
    staleTtlMs,
    enforcePartialGrace = true,
    now,
    checkAlive,
  } = params;
  const reclaimToken = randomBytes(8).toString('hex');
  const reclaimPayload = JSON.stringify({
    pid: currentPid,
    startedAt: now().toISOString(),
    token: reclaimToken,
  });

  const openFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
  let guardHandle: fs.promises.FileHandle | null = null;
  let acquiredGuard = false;

  for (let i = 0; i < 2; i += 1) {
    try {
      guardHandle = await fs.promises.open(reclaimPath, openFlags, 0o600);
      await guardHandle.writeFile(reclaimPayload, 'utf8');
      await guardHandle.close();
      guardHandle = null;
      acquiredGuard = true;
      break;
    } catch (error) {
      if (guardHandle) {
        await guardHandle.close().catch(() => undefined);
        guardHandle = null;
      }
      if ((error as NodeJS.ErrnoException | null)?.code !== 'EEXIST') {
        throw error;
      }
      // Check if an older reclaim guard died or exceeded short TTL.
      const existingGuardRaw = await safeReadRegularFileUtf8(reclaimPath, {
        maxBytes: MAX_LOCKFILE_BYTES,
        allowMissing: true,
      }).catch(() => null);
      if (existingGuardRaw === null) {
        continue;
      }
      let guardStale = false;
      try {
        const parsed = JSON.parse(existingGuardRaw) as { pid?: number; startedAt?: string };
        const startedMs =
          typeof parsed.startedAt === 'string' ? Date.parse(parsed.startedAt) : Number.NaN;
        const expired =
          Number.isNaN(startedMs) || now().getTime() - startedMs > RECLAIM_LOCK_TTL_MS;
        const dead =
          typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && !checkAlive(parsed.pid);
        guardStale = expired || dead;
      } catch {
        const guardStat = await fs.promises.lstat(reclaimPath).catch(() => null);
        guardStale = guardStat !== null && Date.now() - guardStat.mtimeMs > RECLAIM_LOCK_TTL_MS;
      }
      if (guardStale) {
        await fs.promises.unlink(reclaimPath).catch(() => undefined);
        continue;
      }
      // Another process is actively reclaiming right now.
      return false;
    }
  }

  if (!acquiredGuard) {
    return false;
  }

  try {
    // Re-stat and re-read lock.json to prove it is STILL the exact same stale lock.
    let currentStat: fs.Stats;
    try {
      currentStat = await fs.promises.lstat(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        return true;
      }
      throw error;
    }
    if (!isSameInode(expectedStat, currentStat)) {
      return false;
    }
    const currentRaw = await safeReadRegularFileUtf8(lockPath, {
      maxBytes: MAX_LOCKFILE_BYTES,
      allowMissing: true,
    });
    if (currentRaw === null) {
      return true;
    }

    const currentParsed = parseLockRecord(currentRaw);
    if (expectedToken !== undefined) {
      if (!currentParsed || currentParsed.token !== expectedToken) {
        return false;
      }
    } else if (currentRaw !== expectedRaw) {
      return false;
    }

    // [P0-1]: Re-verify staleness / partial-write grace INSIDE lock.reclaim before unlinking.
    if (currentParsed !== null) {
      const recheck = evaluateRecordStaleness(currentParsed, {
        checkAlive,
        nowMs: now().getTime(),
        currentHostname,
        staleTtlMs,
      });
      if (!recheck.isStale) {
        return false;
      }
    } else if (enforcePartialGrace) {
      const fileAgeMs = Math.max(0, Date.now() - currentStat.mtimeMs);
      if (fileAgeMs < PARTIAL_FILE_GRACE_MS) {
        return false;
      }
    }

    await fs.promises.unlink(lockPath).catch((err) => {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        throw err;
      }
    });
    return true;
  } finally {
    await fs.promises.unlink(reclaimPath).catch(() => undefined);
  }
}

/**
 * Inspects `~/.dsh/update-helper/lock.json` without modifying it (bounded regular-file read).
 */
export async function inspectLockfile(
  dshHomeDir: string,
  deps: LockfileDeps & { readonly staleTtlMs?: number } = {},
): Promise<LockfileInspection> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const lockPath = assertPathWithinRoot(paths.rootDir, paths.lockFile);
  const checkAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const now = deps.now ?? (() => new Date());
  const currentHostname = deps.hostname ?? os.hostname();

  let raw: string | null;
  try {
    raw = await safeReadRegularFileUtf8(lockPath, {
      maxBytes: MAX_LOCKFILE_BYTES,
      allowMissing: true,
    });
  } catch (error) {
    if (error instanceof SafeReadFileError) {
      return {
        exists: true,
        lockPath,
        record: null,
        isStale: false,
        reason: error.message,
      };
    }
    throw error;
  }

  if (raw === null) {
    return { exists: false, lockPath, record: null, isStale: false };
  }

  const record = parseLockRecord(raw);
  if (!record) {
    return {
      exists: true,
      lockPath,
      record: null,
      isStale: true,
      reason: 'Lockfile is corrupted or incomplete.',
    };
  }

  const staleness = evaluateRecordStaleness(record, {
    checkAlive,
    nowMs: now().getTime(),
    currentHostname,
    staleTtlMs: deps.staleTtlMs,
  });

  return {
    exists: true,
    lockPath,
    record: stripInternalToken(record),
    isStale: staleness.isStale,
    ...(staleness.reason !== undefined ? { reason: staleness.reason } : {}),
  };
}

/**
 * Atomically acquires `~/.dsh/update-helper/lock.json` using temp+fsync+link (with `O_CREAT|O_EXCL`
 * fallback), serialized stale/zombie reclamation via `lock.reclaim`, and fail-closed `release()`.
 */
export async function acquireLock(options: AcquireLockOptions): Promise<LockHandle> {
  const safeProfile = validateSafeIdentifier(options.profile, 'profile');
  const operation = options.operation.trim();
  if (operation.length === 0) {
    throw new Error('Lock operation name must be a non-empty string.');
  }

  const paths = resolveUpdateHelperPaths(options.dshHomeDir);
  const lockPath = assertPathWithinRoot(paths.rootDir, paths.lockFile);
  const reclaimPath = assertPathWithinRoot(paths.rootDir, path.join(paths.rootDir, 'lock.reclaim'));
  const checkAlive = options.isPidAlive ?? defaultIsPidAlive;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? defaultSleep;
  const currentPid = options.currentPid ?? process.pid;
  const currentHostname = options.hostname ?? os.hostname();

  await fs.promises.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await fs.promises.chmod(path.dirname(lockPath), 0o700).catch(() => undefined);
  }

  const token = randomBytes(16).toString('hex');
  const internalRecord: InternalLockfileRecord = {
    pid: currentPid,
    startedAt: now().toISOString(),
    operation,
    profile: safeProfile,
    hostname: currentHostname,
    token,
  };
  const publicRecord = stripInternalToken(internalRecord);
  const payload = `${JSON.stringify(internalRecord, null, 2)}\n`;

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    const published = await publishLockfileAtomically(lockPath, payload, currentPid, token);
    if (published) {
      let released = false;
      return {
        lockPath,
        record: publicRecord,
        async release(): Promise<void> {
          if (released) {
            return;
          }
          released = true;
          // [P1-1]: Fail-closed ownership verification — ONLY unlink when token + all fields match.
          let currentRaw: string | null;
          try {
            currentRaw = await safeReadRegularFileUtf8(lockPath, {
              maxBytes: MAX_LOCKFILE_BYTES,
              allowMissing: true,
            });
          } catch {
            return;
          }
          if (currentRaw === null) {
            return;
          }
          const current = parseLockRecord(currentRaw);
          if (
            !current ||
            current.token !== token ||
            current.pid !== internalRecord.pid ||
            current.startedAt !== internalRecord.startedAt ||
            current.operation !== internalRecord.operation ||
            current.profile !== internalRecord.profile
          ) {
            return;
          }
          await fs.promises.unlink(lockPath).catch(() => undefined);
        },
      };
    }

    // Lock already exists — inspect safely using bounded regular-file read.
    let existingStat: fs.Stats;
    let existingRaw: string | null;
    try {
      existingStat = await fs.promises.lstat(lockPath);
      existingRaw = await safeReadRegularFileUtf8(lockPath, {
        maxBytes: MAX_LOCKFILE_BYTES,
        allowMissing: true,
      });
    } catch (readError) {
      if ((readError as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        continue;
      }
      throw readError;
    }

    if (existingRaw === null) {
      continue;
    }

    const existing = parseLockRecord(existingRaw);
    if (!existing) {
      // [P0-1]: Do NOT immediately delete a newly-created partial/non-empty JSON file while
      // another process may still be flushing it; retry briefly first.
      const fileAgeMs = Math.max(0, Date.now() - existingStat.mtimeMs);
      if (fileAgeMs < PARTIAL_FILE_GRACE_MS && attempt < 4) {
        await sleep(PARTIAL_FILE_RETRY_DELAY_MS);
        continue;
      }
      const reclaimed = await reclaimStaleLockSafely({
        lockPath,
        reclaimPath,
        expectedStat: existingStat,
        expectedRaw: existingRaw,
        currentPid,
        currentHostname,
        staleTtlMs: options.staleTtlMs,
        enforcePartialGrace: false,
        now,
        checkAlive,
      });
      if (!reclaimed) {
        await sleep(PARTIAL_FILE_RETRY_DELAY_MS);
      }
      continue;
    }

    const staleness = evaluateRecordStaleness(existing, {
      checkAlive,
      nowMs: now().getTime(),
      currentHostname,
      staleTtlMs: options.staleTtlMs,
    });

    if (staleness.isStale) {
      const reclaimed = await reclaimStaleLockSafely({
        lockPath,
        reclaimPath,
        expectedStat: existingStat,
        expectedRaw: existingRaw,
        expectedToken: existing.token,
        currentPid,
        currentHostname,
        staleTtlMs: options.staleTtlMs,
        now,
        checkAlive,
      });
      if (!reclaimed) {
        await sleep(PARTIAL_FILE_RETRY_DELAY_MS);
      }
      continue;
    }

    throw new LockConflictError(lockPath, stripInternalToken(existing));
  }

  const finalCheck = await inspectLockfile(options.dshHomeDir, {
    ...options,
    staleTtlMs: options.staleTtlMs,
  });
  if (finalCheck.record) {
    throw new LockConflictError(lockPath, finalCheck.record);
  }
  throw new LockConflictError(
    lockPath,
    {
      pid: 0,
      startedAt: now().toISOString(),
      operation: 'unknown',
      profile: safeProfile,
    },
    `Failed to acquire lock at ${lockPath} after ${MAX_ACQUIRE_ATTEMPTS} attempts due to concurrent contention.`,
  );
}

/**
 * Removes a stale/zombie lockfile if (and only if) it is verified stale via serialized reclaim.
 */
export async function cleanStaleLockfile(
  dshHomeDir: string,
  deps: LockfileDeps & { readonly staleTtlMs?: number } = {},
): Promise<boolean> {
  const inspection = await inspectLockfile(dshHomeDir, deps);
  if (!inspection.exists || !inspection.isStale) {
    return false;
  }
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const reclaimPath = assertPathWithinRoot(paths.rootDir, path.join(paths.rootDir, 'lock.reclaim'));
  const checkAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const now = deps.now ?? (() => new Date());
  const currentPid = deps.currentPid ?? process.pid;
  const currentHostname = deps.hostname ?? os.hostname();

  let stat: fs.Stats;
  let raw: string | null;
  try {
    stat = await fs.promises.lstat(inspection.lockPath);
    raw = await safeReadRegularFileUtf8(inspection.lockPath, {
      maxBytes: MAX_LOCKFILE_BYTES,
      allowMissing: true,
    });
  } catch {
    return false;
  }
  if (raw === null) {
    return false;
  }

  // [P0-1]: Re-evaluate staleness & partial-write grace on the freshly read lock before reclaiming.
  const parsed = parseLockRecord(raw);
  if (parsed !== null) {
    const staleness = evaluateRecordStaleness(parsed, {
      checkAlive,
      nowMs: now().getTime(),
      currentHostname,
      staleTtlMs: deps.staleTtlMs,
    });
    if (!staleness.isStale) {
      return false;
    }
  } else {
    const fileAgeMs = Math.max(0, Date.now() - stat.mtimeMs);
    if (fileAgeMs < PARTIAL_FILE_GRACE_MS) {
      return false;
    }
  }

  return reclaimStaleLockSafely({
    lockPath: inspection.lockPath,
    reclaimPath,
    expectedStat: stat,
    expectedRaw: raw,
    expectedToken: parsed?.token,
    currentPid,
    currentHostname,
    staleTtlMs: deps.staleTtlMs,
    enforcePartialGrace: true,
    now,
    checkAlive,
  });
}

/**
 * Executes an async operation while holding the cross-process lockfile.
 */
export async function withLock<T>(
  options: AcquireLockOptions,
  fn: (lock: LockHandle) => Promise<T>,
): Promise<T> {
  const lock = await acquireLock(options);
  try {
    return await fn(lock);
  } finally {
    await lock.release();
  }
}
