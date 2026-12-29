import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI_EXIT_CODES, resolveUpdateHelperPaths } from '../../src/core/index.js';
import {
  LockConflictError,
  acquireLock,
  cleanStaleLockfile,
  defaultIsPidAlive,
  inspectLockfile,
  withLock,
} from '../../src/tx/lockfile.js';

describe('tx/lockfile', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-tx-lock-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('acquires an exclusive O_CREAT|O_EXCL lock, writes metadata, and releases idempotently', async () => {
    const fixedNow = () => new Date('2026-04-01T10:00:00.000Z');
    const lock = await acquireLock({
      dshHomeDir: tmpDir,
      operation: 'upgrade',
      profile: 'web',
      now: fixedNow,
      currentPid: 4242,
      hostname: 'test-host',
    });

    const lockPath = resolveUpdateHelperPaths(tmpDir).lockFile;
    expect(lock.lockPath).toBe(lockPath);
    expect(lock.record).toEqual({
      pid: 4242,
      startedAt: '2026-04-01T10:00:00.000Z',
      operation: 'upgrade',
      profile: 'web',
      hostname: 'test-host',
    });

    const raw = JSON.parse(await fs.promises.readFile(lockPath, 'utf8'));
    expect(raw.pid).toBe(4242);

    await lock.release();
    expect(fs.existsSync(lockPath)).toBe(false);

    // Calling release a second time is a safe no-op.
    await expect(lock.release()).resolves.toBeUndefined();
  });

  it('throws LockConflictError with CLI exit code 3 when a live PID holds the lock', async () => {
    const lock = await acquireLock({
      dshHomeDir: tmpDir,
      operation: 'cli-upgrade',
      profile: 'default',
      currentPid: 1111,
      isPidAlive: (pid) => pid === 1111,
    });

    try {
      await expect(
        acquireLock({
          dshHomeDir: tmpDir,
          operation: 'rollback',
          profile: 'default',
          currentPid: 2222,
          isPidAlive: (pid) => pid === 1111,
        }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(LockConflictError);
        const conflict = error as LockConflictError;
        expect(conflict.code).toBe('LOCK_CONFLICT');
        expect(conflict.exitCode).toBe(CLI_EXIT_CODES.LOCK_OR_TIMEOUT);
        expect(conflict.holder.pid).toBe(1111);
        expect(conflict.holder.operation).toBe('cli-upgrade');
        return true;
      });
    } finally {
      await lock.release();
    }
  });

  it('automatically cleans zombie locks whose PID is dead (ESRCH) and acquires cleanly', async () => {
    const lockPath = resolveUpdateHelperPaths(tmpDir).lockFile;
    await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.promises.writeFile(
      lockPath,
      JSON.stringify({
        pid: 999_991,
        startedAt: '2026-03-01T00:00:00.000Z',
        operation: 'crashed-upgrade',
        profile: 'desktop',
      }),
      'utf8',
    );

    const inspection = await inspectLockfile(tmpDir, {
      isPidAlive: () => false,
    });
    expect(inspection.exists).toBe(true);
    expect(inspection.isStale).toBe(true);

    const acquired = await acquireLock({
      dshHomeDir: tmpDir,
      operation: 'recovery',
      profile: 'desktop',
      currentPid: 5555,
      isPidAlive: (pid) => pid === 5555,
    });

    expect(acquired.record.pid).toBe(5555);
    expect(acquired.record.operation).toBe('recovery');
    await acquired.release();
  });

  it('automatically recovers from corrupted lockfile JSON and expired TTL locks', async () => {
    const lockPath = resolveUpdateHelperPaths(tmpDir).lockFile;
    await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.promises.writeFile(lockPath, '{not-valid-json', 'utf8');

    const lock1 = await acquireLock({
      dshHomeDir: tmpDir,
      operation: 'first',
      profile: 'default',
      currentPid: 3001,
      now: () => new Date('2026-04-01T00:00:00.000Z'),
      sleep: async () => undefined,
    });
    expect(lock1.record.pid).toBe(3001);

    // Simulate TTL expiry even while PID 3001 appears alive.
    const lock2 = await acquireLock({
      dshHomeDir: tmpDir,
      operation: 'second',
      profile: 'default',
      currentPid: 3002,
      staleTtlMs: 60_000,
      now: () => new Date('2026-04-01T01:00:00.000Z'),
      isPidAlive: () => true,
    });
    expect(lock2.record.pid).toBe(3002);

    // Releasing stale lock1 must NOT delete lock2's file.
    await lock1.release();
    expect(fs.existsSync(lockPath)).toBe(true);

    await lock2.release();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('withLock releases lock even if callback throws, and cleanStaleLockfile respects live locks', async () => {
    const lockPath = resolveUpdateHelperPaths(tmpDir).lockFile;
    await expect(
      withLock(
        {
          dshHomeDir: tmpDir,
          operation: 'failing-op',
          profile: 'default',
          currentPid: 7001,
        },
        async () => {
          expect(fs.existsSync(lockPath)).toBe(true);
          throw new Error('boom');
        },
      ),
    ).rejects.toThrow('boom');

    expect(fs.existsSync(lockPath)).toBe(false);

    // Live lock must NOT be cleaned by cleanStaleLockfile.
    const live = await acquireLock({
      dshHomeDir: tmpDir,
      operation: 'live-op',
      profile: 'default',
      currentPid: 7002,
    });
    expect(await cleanStaleLockfile(tmpDir, { isPidAlive: () => true })).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);

    // Once PID dies, cleanStaleLockfile removes it.
    expect(await cleanStaleLockfile(tmpDir, { isPidAlive: () => false })).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
    await live.release();
  });

  it('defaultIsPidAlive detects current process as alive and rejects invalid PIDs', () => {
    expect(defaultIsPidAlive(process.pid)).toBe(true);
    expect(defaultIsPidAlive(0)).toBe(false);
    expect(defaultIsPidAlive(-1)).toBe(false);
    expect(defaultIsPidAlive(1.5)).toBe(false);
  });

  it('falls back to O_CREAT|O_EXCL when fs.promises.link returns macOS EOPNOTSUPP', async () => {
    const lockPath = resolveUpdateHelperPaths(tmpDir).lockFile;
    const linkSpy = vi
      .spyOn(fs.promises, 'link')
      .mockRejectedValueOnce(
        Object.assign(new Error('Operation not supported on socket'), { code: 'EOPNOTSUPP' }),
      );
    try {
      const lock = await acquireLock({
        dshHomeDir: tmpDir,
        operation: 'desktop-handoff',
        profile: 'desktop',
        currentPid: 8811,
      });
      expect(linkSpy).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(lockPath)).toBe(true);
      expect(lock.record.pid).toBe(8811);
      await lock.release();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      linkSpy.mockRestore();
    }
  });
});
