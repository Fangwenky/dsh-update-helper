import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  resolveProfileControlFiles,
  resolveQuarantineFile,
  resolveSnapshotDir,
} from '../../src/core/index.js';
import {
  MAX_SNAPSHOT_FILE_BYTES,
  MAX_SNAPSHOT_LOCKFILE_BYTES,
  SNAPSHOT_ALLOWLIST_PATHS,
  SnapshotStoreError,
  assertSnapshotIntegrity,
  createSnapshot,
  getSnapshot,
  listSnapshots,
  readSnapshotFile,
  verifySnapshotIntegrity,
} from '../../src/tx/snapshotStore.js';

async function seedProfileControlFiles(dshHomeDir: string, profile: string): Promise<void> {
  const control = resolveProfileControlFiles(dshHomeDir, profile);
  const quarantineFile = resolveQuarantineFile(dshHomeDir, profile);

  await fs.promises.mkdir(control.profileDir, { recursive: true });
  await fs.promises.mkdir(path.dirname(quarantineFile), { recursive: true });

  await fs.promises.writeFile(
    control.globalCordisPatch,
    '- insert:\n    - id: global-plugin\n      name: global-plugin\n',
    'utf8',
  );
  await fs.promises.writeFile(
    control.packageJson,
    JSON.stringify({
      name: 'dsh-profile',
      dependencies: {
        'dsh-update-helper': '0.1.0',
        'plugin-alpha': '1.2.3',
      },
    }),
    'utf8',
  );
  await fs.promises.writeFile(control.pnpmLock, 'lockfileVersion: 9.0\n', 'utf8');
  await fs.promises.writeFile(
    control.cordisPatch,
    '- insert:\n    - id: plugin-alpha\n      name: plugin-alpha\n',
    'utf8',
  );
  await fs.promises.writeFile(
    control.compatibilityJson,
    JSON.stringify({ exemptions: {} }),
    'utf8',
  );
  await fs.promises.writeFile(
    quarantineFile,
    JSON.stringify({ schemaVersion: 1, profile, updatedAt: '2026-04-01T00:00:00Z', records: [] }),
    'utf8',
  );

  // Plant sensitive/forbidden files that MUST NEVER be snapshotted!
  await fs.promises.writeFile(
    path.join(dshHomeDir, '.env'),
    'SECRET_API_KEY=supersecret\n',
    'utf8',
  );
  await fs.promises.writeFile(
    path.join(control.profileDir, '.env'),
    'PROFILE_SECRET=topsecret\n',
    'utf8',
  );
  await fs.promises.mkdir(path.join(dshHomeDir, 'sessions'), { recursive: true });
  await fs.promises.writeFile(
    path.join(dshHomeDir, 'sessions', 'chat-001.json'),
    '{"messages":["private"]}',
    'utf8',
  );
  await fs.promises.mkdir(path.join(control.profileDir, 'credentials'), { recursive: true });
  await fs.promises.writeFile(
    path.join(control.profileDir, 'credentials', 'token.json'),
    '{"token":"abc"}',
    'utf8',
  );
}

describe('tx/snapshotStore', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-tx-snap-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('copies strictly the 6 allowlisted control-plane files, never secrets/sessions, with 0o700 permissions and valid SHA-256', async () => {
    await seedProfileControlFiles(tmpDir, 'desktop');

    const manifest = await createSnapshot({
      dshHomeDir: tmpDir,
      profile: 'desktop',
      trigger: 'auto-upgrade',
      dshVersion: '0.3.2',
      targetDshVersion: '0.4.0-alpha.1',
      distribution: 'electron-desktop',
      note: 'before 0.4 upgrade',
    });

    expect(manifest.files).toHaveLength(6);
    expect(manifest.files.map((f) => f.relativePath).sort()).toEqual(
      [...SNAPSHOT_ALLOWLIST_PATHS].sort(),
    );
    expect(manifest.totalSizeBytes).toBeLessThan(100 * 1024);
    expect(manifest.enabledPlugins).toContain('plugin-alpha');
    expect(manifest.enabledPlugins).toContain('dsh-update-helper');

    const snapDir = resolveSnapshotDir(tmpDir, manifest.snapshotId);
    const entries = await fs.promises.readdir(snapDir);
    expect(entries.sort()).toEqual(['manifest.json', ...SNAPSHOT_ALLOWLIST_PATHS].sort());

    // Ensure no secret bytes leaked anywhere inside the snapshot directory.
    for (const fileName of entries) {
      const content = await fs.promises.readFile(path.join(snapDir, fileName), 'utf8');
      expect(content).not.toContain('supersecret');
      expect(content).not.toContain('topsecret');
      expect(content).not.toContain('private');
    }

    if (process.platform !== 'win32') {
      const stat = await fs.promises.stat(snapDir);
      expect(stat.mode & 0o777).toBe(0o700);
    }

    const integrity = await verifySnapshotIntegrity(tmpDir, manifest.snapshotId);
    expect(integrity.valid).toBe(true);
    expect(integrity.errors).toEqual([]);
    expect(integrity.verifiedFiles).toHaveLength(6);

    const fetched = await getSnapshot(tmpDir, manifest.snapshotId);
    expect(fetched?.snapshotId).toBe(manifest.snapshotId);
  });

  it('allows pnpm-lock.yaml > 512 KB (up to 4 MiB) while rejecting oversized control files and total snapshot cap, cleaning up partial dirs', async () => {
    await seedProfileControlFiles(tmpDir, 'web');
    const control = resolveProfileControlFiles(tmpDir, 'web');

    // Case 0: large real-world pnpm-lock.yaml (700 KB > 512 KB, <= 4 MiB) succeeds & verifies cleanly!
    const largeLockBytes = 700 * 1024;
    await fs.promises.writeFile(
      control.pnpmLock,
      `lockfileVersion: '9.0'\n#${'x'.repeat(largeLockBytes)}\n`,
      'utf8',
    );
    const largeSnap = await createSnapshot({
      dshHomeDir: tmpDir,
      profile: 'web',
    });
    const largeCheck = await verifySnapshotIntegrity(tmpDir, largeSnap.snapshotId);
    expect(largeCheck.valid).toBe(true);
    const readBack = await readSnapshotFile(tmpDir, largeSnap.snapshotId, 'profile-pnpm-lock.yaml');
    expect(readBack.byteLength).toBeGreaterThan(MAX_SNAPSHOT_FILE_BYTES);

    // Clean up snapshot so subsequent rejection assertions check empty list cleanly.
    await fs.promises.rm(resolveSnapshotDir(tmpDir, largeSnap.snapshotId), {
      recursive: true,
      force: true,
    });
    await fs.promises.writeFile(control.pnpmLock, "lockfileVersion: '9.0'\n", 'utf8');

    // Case 1a: standard control-plane file (cordis.patch.yml) > 512 KB is rejected.
    await fs.promises.writeFile(
      control.cordisPatch,
      'a'.repeat(MAX_SNAPSHOT_FILE_BYTES + 1),
      'utf8',
    );
    await expect(
      createSnapshot({
        dshHomeDir: tmpDir,
        profile: 'web',
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(SnapshotStoreError);
      expect((error as SnapshotStoreError).code).toBe('SNAPSHOT_FILE_TOO_LARGE');
      return true;
    });
    expect(await listSnapshots(tmpDir)).toHaveLength(0);
    await fs.promises.writeFile(control.cordisPatch, '- insert: []\n', 'utf8');

    // Case 1b: pnpm-lock.yaml > 4 MiB is rejected.
    await fs.promises.writeFile(
      control.pnpmLock,
      'a'.repeat(MAX_SNAPSHOT_LOCKFILE_BYTES + 1),
      'utf8',
    );
    await expect(
      createSnapshot({
        dshHomeDir: tmpDir,
        profile: 'web',
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(SnapshotStoreError);
      expect((error as SnapshotStoreError).code).toBe('SNAPSHOT_FILE_TOO_LARGE');
      return true;
    });
    expect(await listSnapshots(tmpDir)).toHaveLength(0);

    // Case 2: files within individual caps whose combined payload exceeds maxTotalBytes!
    const chunk = 'b'.repeat(400 * 1024);
    await fs.promises.writeFile(control.pnpmLock, chunk, 'utf8');
    await fs.promises.writeFile(control.compatibilityJson, chunk, 'utf8');
    await fs.promises.writeFile(control.cordisPatch, chunk, 'utf8');

    await expect(
      createSnapshot({
        dshHomeDir: tmpDir,
        profile: 'web',
        maxTotalBytes: 1024 * 1024,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(SnapshotStoreError);
      expect((error as SnapshotStoreError).code).toBe('SNAPSHOT_TOTAL_TOO_LARGE');
      return true;
    });
    expect(await listSnapshots(tmpDir)).toHaveLength(0);
  });

  it('automatically rotates snapshots to keep only the latest 10 (manual + auto combined)', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'web');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(
      control.packageJson,
      JSON.stringify({ name: 'dsh-web', dependencies: { 'plugin-alpha': '1.0.0' } }),
      'utf8',
    );

    const createdIds: string[] = [];
    const baseMs = Date.parse('2026-04-01T00:00:00.000Z');
    for (let i = 0; i < 12; i += 1) {
      const snap = await createSnapshot({
        dshHomeDir: tmpDir,
        profile: 'web',
        trigger: i % 2 === 0 ? 'manual' : 'auto-upgrade',
        now: () => new Date(baseMs + i * 1_000),
      });
      createdIds.push(snap.snapshotId);
    }

    const retained = await listSnapshots(tmpDir);
    expect(retained).toHaveLength(10);
    // Newest first: indices 11 down to 2 remain; indices 0 and 1 were pruned.
    expect(retained[0]?.snapshotId).toBe(createdIds[11]);
    expect(retained[9]?.snapshotId).toBe(createdIds[2]);
    expect(await getSnapshot(tmpDir, createdIds[0] as string)).toBeNull();
    expect(await getSnapshot(tmpDir, createdIds[1] as string)).toBeNull();
  }, 30_000);

  it('detects and rejects SHA-256 tampering, missing files, and non-allowlisted manifest entries', async () => {
    await seedProfileControlFiles(tmpDir, 'web');
    const manifest = await createSnapshot({
      dshHomeDir: tmpDir,
      profile: 'web',
    });
    const snapDir = resolveSnapshotDir(tmpDir, manifest.snapshotId);

    // Tamper 1 byte in profile-package.json.
    const pkgSnapPath = path.join(snapDir, 'profile-package.json');
    const origContent = await fs.promises.readFile(pkgSnapPath, 'utf8');
    await fs.promises.writeFile(pkgSnapPath, `${origContent} `, 'utf8');

    const checkTampered = await verifySnapshotIntegrity(tmpDir, manifest.snapshotId);
    expect(checkTampered.valid).toBe(false);
    expect(
      checkTampered.errors.some((e) => e.includes('Size mismatch') || e.includes('SHA-256')),
    ).toBe(true);
    await expect(assertSnapshotIntegrity(tmpDir, manifest.snapshotId)).rejects.toThrow(
      SnapshotStoreError,
    );

    // Same-length byte flip -> specifically catches SHA-256 mismatch.
    const flipped = origContent.replace('plugin-alpha', 'plugin-alphb');
    await fs.promises.writeFile(pkgSnapPath, flipped, 'utf8');
    const checkHash = await verifySnapshotIntegrity(tmpDir, manifest.snapshotId);
    expect(checkHash.valid).toBe(false);
    expect(checkHash.errors.some((e) => e.includes('SHA-256 mismatch'))).toBe(true);

    // Restore file, then inject a non-allowlisted entry into manifest.json.
    await fs.promises.writeFile(pkgSnapPath, origContent, 'utf8');
    const manifestPath = path.join(snapDir, 'manifest.json');
    const tamperedManifest = {
      ...manifest,
      files: [
        ...manifest.files,
        {
          relativePath: '../../.env',
          originalPath: path.join(tmpDir, '.env'),
          sha256: '0'.repeat(64),
          sizeBytes: 10,
        },
      ],
    };
    await fs.promises.writeFile(manifestPath, JSON.stringify(tamperedManifest, null, 2), 'utf8');
    const checkNonAllowlist = await verifySnapshotIntegrity(tmpDir, manifest.snapshotId);
    expect(checkNonAllowlist.valid).toBe(false);
    expect(checkNonAllowlist.errors.some((e) => e.includes('Non-allowlisted'))).toBe(true);
  });
});
