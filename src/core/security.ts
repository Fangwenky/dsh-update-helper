import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SecurityValidationError } from './validators.js';

export {
  CONTROL_CHARS_RE,
  SecurityValidationError,
  type SecurityValidationErrorCode,
  deriveGitHubUpdateSpec,
  extractValidatedGitHubOwnerRepo,
  normalizeGitHubPluginSpec,
  sanitizeHttpsUrl,
  validateGitHubPluginSpec,
  validateNpmPackageName,
  validateSafeIdentifier,
  validateSemverVersion,
} from './validators.js';

const UNSUPPORTED_CHMOD_ERROR_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP']);

const TRANSIENT_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const ATOMIC_RENAME_BACKOFF_MS = [25, 75, 150] as const;
const MAX_SYMLINK_HOPS = 40;
const WINDOWS_BATCH_EXTENSION_RE = /\.(?:cmd|bat)$/i;

export interface SafeExecFileOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly signal?: AbortSignal;
}

export interface SafeExecFileResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface AtomicWriteOptions {
  readonly dirMode?: number;
  readonly fileMode?: number;
  readonly encoding?: BufferEncoding;
}

/**
 * Normalizes a filesystem path for containment comparisons.
 * On Windows, strips extended-length prefixes (`\\?\UNC\server\share` -> `\\server\share`,
 * `\\?\C:\...` -> `C:\...`) and lowercases for case-insensitive comparison.
 */
export function normalizePathForComparison(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') {
    return filePath;
  }
  let normalized = filePath;
  if (/^\\\\\?\\UNC\\/i.test(normalized)) {
    normalized = `\\\\${normalized.slice(8)}`;
  } else if (normalized.startsWith('\\\\?\\')) {
    normalized = normalized.slice(4);
  }
  return normalized.toLowerCase();
}

function isPathContained(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizePathForComparison(path.resolve(normalizePathForComparison(rootDir)));
  const normCandidate = normalizePathForComparison(
    path.resolve(normalizePathForComparison(candidatePath)),
  );
  const rel = path.relative(normRoot, normCandidate);
  if (rel === '') {
    return true;
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function resolveRealpathWithMissingTail(targetPath: string, hops = 0): string {
  if (hops > MAX_SYMLINK_HOPS) {
    throw new SecurityValidationError(
      'SYMLINK_OUTSIDE_ROOT',
      `Exceeded maximum symlink resolution depth (${MAX_SYMLINK_HOPS}) while resolving: ${targetPath}`,
    );
  }

  const resolved = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      return missingSegments.length > 0
        ? path.join(realAncestor, ...missingSegments.reverse())
        : realAncestor;
    } catch (error) {
      if (!isMissingPathError(error)) {
        const code = (error as NodeJS.ErrnoException | null)?.code ?? 'UNKNOWN';
        throw new SecurityValidationError(
          'SYMLINK_OUTSIDE_ROOT',
          `Failed to safely resolve realpath for ${cursor} (${code}).`,
        );
      }

      let lstat: fs.Stats | null = null;
      try {
        lstat = fs.lstatSync(cursor);
      } catch (lstatError) {
        if (!isMissingPathError(lstatError)) {
          const code = (lstatError as NodeJS.ErrnoException | null)?.code ?? 'UNKNOWN';
          throw new SecurityValidationError(
            'SYMLINK_OUTSIDE_ROOT',
            `Failed to inspect path entry ${cursor} (${code}).`,
          );
        }
      }

      if (lstat?.isSymbolicLink()) {
        let rawLinkTarget: string;
        try {
          rawLinkTarget = fs.readlinkSync(cursor);
        } catch (readlinkError) {
          const code = (readlinkError as NodeJS.ErrnoException | null)?.code ?? 'UNKNOWN';
          throw new SecurityValidationError(
            'SYMLINK_OUTSIDE_ROOT',
            `Failed to read symlink target for ${cursor} (${code}).`,
          );
        }

        const parentReal = resolveRealpathWithMissingTail(path.dirname(cursor), hops + 1);
        const resolvedLinkTarget = path.resolve(parentReal, rawLinkTarget);
        const nextTarget =
          missingSegments.length > 0
            ? path.join(resolvedLinkTarget, ...missingSegments.reverse())
            : resolvedLinkTarget;
        return resolveRealpathWithMissingTail(nextTarget, hops + 1);
      }

      const parent = path.dirname(cursor);
      if (parent === cursor) {
        // Reached filesystem root without finding an existing ancestor.
        return resolved;
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Dual path-containment guard (lexical `path.resolve` + `fs.realpathSync` ancestor walk with
 * dangling/circular symlink resolution) that blocks `../` traversal, sibling prefix collisions,
 * cross-drive escapes, circular symlinks (`ELOOP`), and dangling or live symlink escapes.
 */
export function assertPathWithinRoot(rootDir: string, targetPath: string): string {
  if (
    typeof rootDir !== 'string' ||
    typeof targetPath !== 'string' ||
    rootDir.length === 0 ||
    targetPath.length === 0 ||
    rootDir.includes('\0') ||
    targetPath.includes('\0')
  ) {
    throw new SecurityValidationError(
      'PATH_OUTSIDE_ROOT',
      'Root directory and target path must be non-empty strings without null bytes.',
    );
  }

  // Reject Windows-style backslash traversal segments uniformly across all platforms.
  if (targetPath.includes('\\') && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(targetPath)) {
    throw new SecurityValidationError(
      'PATH_OUTSIDE_ROOT',
      `Target path contains forbidden traversal sequence: ${targetPath}`,
    );
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath);

  if (!isPathContained(resolvedRoot, resolvedTarget)) {
    throw new SecurityValidationError(
      'PATH_OUTSIDE_ROOT',
      `Target path escapes root directory: ${resolvedTarget}`,
    );
  }

  const realRoot = resolveRealpathWithMissingTail(resolvedRoot);
  const realTarget = resolveRealpathWithMissingTail(resolvedTarget);

  if (!isPathContained(realRoot, realTarget)) {
    throw new SecurityValidationError(
      'SYMLINK_OUTSIDE_ROOT',
      `Resolved realpath escapes root directory: ${realTarget}`,
    );
  }

  return resolvedTarget;
}

/**
 * Executes a binary strictly via `execFile` with array arguments, `shell: false`, and `windowsHide: true`.
 */
export function safeExecFile(
  bin: string,
  args: readonly string[],
  options: SafeExecFileOptions = {},
): Promise<SafeExecFileResult> {
  const trimmedBin = typeof bin === 'string' ? bin.trim() : '';
  if (typeof bin !== 'string' || trimmedBin.length === 0 || bin.includes('\0')) {
    return Promise.reject(
      new SecurityValidationError(
        'INVALID_EXECUTABLE',
        'Executable path must be a non-empty string without null bytes.',
      ),
    );
  }
  if (WINDOWS_BATCH_EXTENSION_RE.test(trimmedBin)) {
    return Promise.reject(
      new SecurityValidationError(
        'INVALID_EXECUTABLE',
        `Refusing to execute batch shim ${JSON.stringify(bin)} with shell: false; invoke the JavaScript entrypoint directly via process.execPath instead.`,
      ),
    );
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      return Promise.reject(
        new SecurityValidationError(
          'INVALID_EXEC_ARG',
          'All execFile arguments must be strings without null bytes.',
        ),
      );
    }
  }
  if (
    options.timeoutMs !== undefined &&
    (typeof options.timeoutMs !== 'number' ||
      !Number.isFinite(options.timeoutMs) ||
      options.timeoutMs <= 0)
  ) {
    return Promise.reject(
      new SecurityValidationError(
        'INVALID_EXEC_OPTION',
        `timeoutMs must be a finite positive number, received: ${String(options.timeoutMs)}`,
      ),
    );
  }
  if (
    options.maxBufferBytes !== undefined &&
    (typeof options.maxBufferBytes !== 'number' ||
      !Number.isFinite(options.maxBufferBytes) ||
      options.maxBufferBytes <= 0)
  ) {
    return Promise.reject(
      new SecurityValidationError(
        'INVALID_EXEC_OPTION',
        `maxBufferBytes must be a finite positive number, received: ${String(options.maxBufferBytes)}`,
      ),
    );
  }

  return new Promise<SafeExecFileResult>((resolve, reject) => {
    execFile(
      bin,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs ?? 60_000,
        maxBuffer: options.maxBufferBytes ?? 4 * 1024 * 1024,
        signal: options.signal,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 });
          return;
        }
        const execError = error as NodeJS.ErrnoException & {
          code?: number | string;
          killed?: boolean;
          signal?: NodeJS.Signals | null;
        };
        if (
          !execError.killed &&
          !execError.signal &&
          !options.signal?.aborted &&
          typeof execError.code === 'number'
        ) {
          resolve({
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            exitCode: execError.code,
          });
          return;
        }
        reject(error);
      },
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithWindowsRetry(tempPath: string, targetPath: string): Promise<void> {
  let attempt = 0;
  while (true) {
    try {
      await fs.promises.rename(tempPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const backoffMs = ATOMIC_RENAME_BACKOFF_MS[attempt];
      if (code && TRANSIENT_RENAME_ERROR_CODES.has(code) && backoffMs !== undefined) {
        attempt += 1;
        await delay(backoffMs);
        continue;
      }
      throw error;
    }
  }
}

/**
 * Atomically writes a file by writing to a same-directory temp file, enforcing permissions via fd
 * (`fchmod`), calling `fsync()`, and renaming into place (with bounded retries for transient
 * Windows EPERM/EBUSY locks).
 */
export async function atomicWriteFile(
  targetPath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  if (typeof targetPath !== 'string' || targetPath.length === 0 || targetPath.includes('\0')) {
    throw new SecurityValidationError(
      'INVALID_TARGET_PATH',
      'Target path must be a non-empty string without null bytes.',
    );
  }

  const resolvedTarget = path.resolve(targetPath);
  const parentDir = path.dirname(resolvedTarget);
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;

  await fs.promises.mkdir(parentDir, { recursive: true, mode: dirMode });
  if (process.platform !== 'win32' && options.dirMode !== undefined) {
    await fs.promises.chmod(parentDir, dirMode).catch(() => undefined);
  }

  const tempName = `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tempPath = path.join(parentDir, tempName);

  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(tempPath, 'wx', fileMode);
    if (typeof content === 'string') {
      await handle.writeFile(content, { encoding: options.encoding ?? 'utf8' });
    } else {
      await handle.writeFile(content);
    }
    if (process.platform !== 'win32') {
      try {
        await handle.chmod(fileMode);
      } catch (chmodError) {
        const chmodCode = (chmodError as NodeJS.ErrnoException | null)?.code;
        if (!chmodCode || !UNSUPPORTED_CHMOD_ERROR_CODES.has(chmodCode)) {
          throw chmodError;
        }
      }
    }
    await handle.sync();
    await handle.close();
    handle = null;

    await renameWithWindowsRetry(tempPath, resolvedTarget);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.promises.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Computes a lowercase hexadecimal SHA-256 digest.
 */
export function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}
