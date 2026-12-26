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

const MAX_ACQUIRE_ATTEMPTS = 6;
const EMPTY_FILE_GRACE_MS = 1_000;
const EMPTY_FILE_RETRY_DELAY_MS = 40;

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

function parseLockRecord(raw: string): LockfileRecord | null {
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
      typeof obj.profile !== 'string'
    ) {
      return null;
    }
    return {
      pid: obj.pid,
      startedAt: obj.startedAt,
      operation: obj.operation,
      profile: obj.profile,
      ...(typeof obj.hostname === 'string' ? { hostname: obj.hostname } : {}),
    };
  } catch {
    return null;
  }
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

/**
 * Inspects `~/.dsh/update-helper/lock.json` without modifying it.
 */
export async function inspectLockfile(
  dshHomeDir: string,
  deps: LockfileDeps & { readonly staleTtlMs?: number } = {},
): Promise<LockfileInspection> {
  const paths = resolveUpdateHelperPaths(dshHomeDir);
  const lockPath = assertPathWithinRoot(paths.rootDir, paths.lockFile);
  const checkAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const now = deps.now ?? (() => new Date());

  let raw: string;
  try {
    raw = await fs.promises.readFile(lockPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { exists: false, lockPath, record: null, isStale: false };
    }
    throw error;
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

  if (!checkAlive(record.pid)) {
    return {
      exists: true,
      lockPath,
      record,
      isStale: true,
      reason: `Lock holder PID ${record.pid} is no longer running (ESRCH).`,
    };
  }

  if (isRecordExpired(record, now().getTime(), deps.staleTtlMs)) {
    return {
      exists: true,
      lockPath,
      record,
      isStale: true,
      reason: `Lock held by PID ${record.pid} exceeded TTL (${deps.staleTtlMs}ms).`,
    };
  }

  return { exists: true, lockPath, record, isStale: false };
}

/**
 * Atomically acquires `~/.dsh/update-helper/lock.json` using `O_CREAT | O_EXCL`.
 * Automatically cleans up zombie/stale locks whose PID is no longer alive.
 * Throws `LockConflictError` (exitCode 3) if another live holder owns the lock.
 */
export async function acquireLock(options: AcquireLockOptions): Promise<LockHandle> {
  const safeProfile = validateSafeIdentifier(options.profile, 'profile');
  const operation = options.operation.trim();
  if (operation.length === 0) {
    throw new Error('Lock operation name must be a non-empty string.');
  }

  const paths = resolveUpdateHelperPaths(options.dshHomeDir);
  const lockPath = assertPathWithinRoot(paths.rootDir, paths.lockFile);
  const checkAlive = options.isPidAlive ?? defaultIsPidAlive;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? defaultSleep;
  const currentPid = options.currentPid ?? process.pid;
  const hostname = options.hostname ?? os.hostname();

  await fs.promises.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await fs.promises.chmod(path.dirname(lockPath), 0o700).catch(() => undefined);
  }

  const record: LockfileRecord = {
    pid: currentPid,
    startedAt: now().toISOString(),
    operation,
    profile: safeProfile,
    hostname,
  };
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  const openFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await fs.promises.open(lockPath, openFlags, 0o600);
      await handle.writeFile(payload, { encoding: 'utf8' });
      if (process.platform !== 'win32') {
        await handle.chmod(0o600).catch(() => undefined);
      }
      await handle.sync();
      await handle.close();
      handle = null;

      let released = false;
      return {
        lockPath,
        record,
        async release(): Promise<void> {
          if (released) {
            return;
          }
          released = true;
          try {
            const currentRaw = await fs.promises.readFile(lockPath, 'utf8');
            const current = parseLockRecord(currentRaw);
            if (
              current &&
              (current.pid !== record.pid ||
                current.startedAt !== record.startedAt ||
                current.operation !== record.operation)
            ) {
              // Lock was replaced by another holder; do not unlink their lock.
              return;
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
              return;
            }
          }
          await fs.promises.unlink(lockPath).catch(() => undefined);
        },
      };
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EEXIST') {
        throw error;
      }

      // Lock already exists — inspect whether it belongs to a live process or a dead zombie.
      let existingRaw: string;
      let existingStat: fs.Stats;
      try {
        [existingRaw, existingStat] = await Promise.all([
          fs.promises.readFile(lockPath, 'utf8'),
          fs.promises.stat(lockPath),
        ]);
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          // Holder released just as we checked; retry acquire immediately.
          continue;
        }
        throw readError;
      }

      const existing = parseLockRecord(existingRaw);
      if (!existing) {
        // Another process may have just created the file and not finished writing JSON yet.
        const fileAgeMs = Math.max(0, Date.now() - existingStat.mtimeMs);
        if (existingRaw.trim().length === 0 && fileAgeMs < EMPTY_FILE_GRACE_MS && attempt < 3) {
          await sleep(EMPTY_FILE_RETRY_DELAY_MS);
          continue;
        }
        // Corrupt/abandoned lockfile — remove and retry O_CREAT | O_EXCL atomically.
        await fs.promises.unlink(lockPath).catch(() => undefined);
        continue;
      }

      const alive = checkAlive(existing.pid);
      const expired = isRecordExpired(existing, now().getTime(), options.staleTtlMs);
      if (!alive || expired) {
        // Zombie or expired lock — unlink safely and race via O_CREAT | O_EXCL.
        await fs.promises.unlink(lockPath).catch(() => undefined);
        continue;
      }

      throw new LockConflictError(lockPath, existing);
    }
  }

  // Fallback inspection if concurrent contention exhausted all retry attempts.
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
 * Removes a stale/zombie lockfile if (and only if) it is verified stale.
 * Returns `true` if a stale lock was removed, `false` if no lock existed or it is still live.
 */
export async function cleanStaleLockfile(
  dshHomeDir: string,
  deps: LockfileDeps & { readonly staleTtlMs?: number } = {},
): Promise<boolean> {
  const inspection = await inspectLockfile(dshHomeDir, deps);
  if (!inspection.exists || !inspection.isStale) {
    return false;
  }
  await fs.promises.unlink(inspection.lockPath).catch(() => undefined);
  return true;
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
