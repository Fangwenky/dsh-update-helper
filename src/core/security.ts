import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const GITHUB_PLUGIN_SPEC_RE =
  /^github:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})(?:#([A-Za-z0-9._/-]{1,120}))?$/;
const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9._-]{1,80}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check to reject ASCII control chars in URLs and identifiers
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

const TRANSIENT_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const ATOMIC_RENAME_BACKOFF_MS = [25, 75, 150] as const;

export class SecurityValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SecurityValidationError';
    this.code = code;
  }
}

export interface SafeExecFileOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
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
 * Validates an npm package name (scoped or unscoped) against a strict allowlist.
 * Rejects uppercase, whitespace, control characters, path traversal (`..`), and shell metacharacters.
 */
export function validateNpmPackageName(name: string): string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 214) {
    throw new SecurityValidationError(
      'INVALID_NPM_PACKAGE_NAME',
      'Package name must be a non-empty string up to 214 characters.',
    );
  }
  if (name !== name.trim() || CONTROL_CHARS_RE.test(name)) {
    throw new SecurityValidationError(
      'INVALID_NPM_PACKAGE_NAME',
      `Package name contains forbidden whitespace or control characters: ${JSON.stringify(name)}`,
    );
  }
  if (name.includes('..') || !NPM_PACKAGE_NAME_RE.test(name)) {
    throw new SecurityValidationError(
      'INVALID_NPM_PACKAGE_NAME',
      `Invalid npm package name: ${JSON.stringify(name)}`,
    );
  }
  return name;
}

/**
 * Strictly validates an exact SemVer version string (rejecting leading `v`, whitespace, or loose syntax).
 */
export function validateSemverVersion(version: string): string {
  if (typeof version !== 'string' || version.length === 0 || version.length > 128) {
    throw new SecurityValidationError(
      'INVALID_SEMVER_VERSION',
      'SemVer version must be a non-empty string up to 128 characters.',
    );
  }
  if (version !== version.trim() || CONTROL_CHARS_RE.test(version)) {
    throw new SecurityValidationError(
      'INVALID_SEMVER_VERSION',
      `SemVer version contains forbidden whitespace or control characters: ${JSON.stringify(version)}`,
    );
  }
  const normalized = semver.valid(version);
  if (!normalized || normalized !== version) {
    throw new SecurityValidationError(
      'INVALID_SEMVER_VERSION',
      `Invalid strict SemVer version: ${JSON.stringify(version)}`,
    );
  }
  return version;
}

/**
 * Strictly validates a GitHub plugin specifier (`github:owner/repo` or `github:owner/repo#ref`).
 */
export function validateGitHubPluginSpec(spec: string): string {
  if (typeof spec !== 'string' || spec.length === 0 || spec.length > 256) {
    throw new SecurityValidationError(
      'INVALID_GITHUB_SPEC',
      'GitHub plugin spec must be a non-empty string up to 256 characters.',
    );
  }
  if (spec !== spec.trim() || CONTROL_CHARS_RE.test(spec) || spec.includes('..')) {
    throw new SecurityValidationError(
      'INVALID_GITHUB_SPEC',
      `Invalid GitHub plugin spec: ${JSON.stringify(spec)}`,
    );
  }
  const match = GITHUB_PLUGIN_SPEC_RE.exec(spec);
  if (!match) {
    throw new SecurityValidationError(
      'INVALID_GITHUB_SPEC',
      `GitHub plugin spec does not match github:owner/repo(#ref)?: ${JSON.stringify(spec)}`,
    );
  }
  const repo = match[2] ?? '';
  const ref = match[3];
  if (repo === '.' || repo === '..') {
    throw new SecurityValidationError(
      'INVALID_GITHUB_SPEC',
      `Invalid GitHub repository name in spec: ${JSON.stringify(spec)}`,
    );
  }
  if (
    ref !== undefined &&
    (ref.startsWith('-') ||
      ref.startsWith('/') ||
      ref.endsWith('/') ||
      ref.includes('//') ||
      ref === '.' ||
      ref.includes('..'))
  ) {
    throw new SecurityValidationError(
      'INVALID_GITHUB_SPEC',
      `Invalid GitHub ref in spec: ${JSON.stringify(spec)}`,
    );
  }
  return spec;
}

/**
 * Validates safe single-segment identifiers such as profile names, snapshot IDs, and plan IDs.
 */
export function validateSafeIdentifier(id: string, label = 'identifier'): string {
  if (typeof id !== 'string' || id.length === 0 || id.length > 80) {
    throw new SecurityValidationError(
      'INVALID_IDENTIFIER',
      `Invalid ${label}: must be 1-80 characters.`,
    );
  }
  if (
    CONTROL_CHARS_RE.test(id) ||
    !SAFE_IDENTIFIER_RE.test(id) ||
    id === '.' ||
    id === '..' ||
    id.includes('..') ||
    id.startsWith('.')
  ) {
    throw new SecurityValidationError(
      'INVALID_IDENTIFIER',
      `Invalid ${label}: ${JSON.stringify(id)}`,
    );
  }
  return id;
}

function normalizeForComparison(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

function isPathContained(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizeForComparison(path.resolve(rootDir));
  const normCandidate = normalizeForComparison(path.resolve(candidatePath));
  const rel = path.relative(normRoot, normCandidate);
  if (rel === '') {
    return true;
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function resolveRealpathWithMissingTail(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      return missingSegments.length > 0
        ? path.join(realAncestor, ...missingSegments.reverse())
        : realAncestor;
    } catch {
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
 * Dual path-containment guard (lexical `path.resolve` + `fs.realpathSync` ancestor walk)
 * that blocks `../` traversal, sibling prefix collisions, cross-drive escapes, and symlink escapes.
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
 * Sanitizes external links: permits ONLY `https://` URLs with no embedded credentials or control chars.
 */
export function sanitizeHttpsUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw new SecurityValidationError('INVALID_HTTPS_URL', 'URL must be a non-empty string.');
  }
  if (rawUrl !== rawUrl.trim() || CONTROL_CHARS_RE.test(rawUrl)) {
    throw new SecurityValidationError(
      'INVALID_HTTPS_URL',
      `URL contains forbidden whitespace or control characters: ${JSON.stringify(rawUrl)}`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SecurityValidationError(
      'INVALID_HTTPS_URL',
      `Malformed URL: ${JSON.stringify(rawUrl)}`,
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new SecurityValidationError(
      'INVALID_HTTPS_URL',
      `Only https:// URLs are permitted, received protocol: ${parsed.protocol}`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SecurityValidationError(
      'INVALID_HTTPS_URL',
      'URLs with embedded credentials are not permitted.',
    );
  }
  if (!parsed.hostname) {
    throw new SecurityValidationError('INVALID_HTTPS_URL', 'URL must include a hostname.');
  }

  return parsed.toString();
}

/**
 * Executes a binary strictly via `execFile` with array arguments, `shell: false`, and `windowsHide: true`.
 */
export function safeExecFile(
  bin: string,
  args: readonly string[],
  options: SafeExecFileOptions = {},
): Promise<SafeExecFileResult> {
  if (typeof bin !== 'string' || bin.length === 0 || bin.includes('\0')) {
    return Promise.reject(
      new SecurityValidationError(
        'INVALID_EXECUTABLE',
        'Executable path must be a non-empty string without null bytes.',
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

  return new Promise<SafeExecFileResult>((resolve, reject) => {
    execFile(
      bin,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs ?? 60_000,
        maxBuffer: options.maxBufferBytes ?? 4 * 1024 * 1024,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 });
          return;
        }
        const execError = error as NodeJS.ErrnoException & { code?: number | string };
        if (typeof execError.code === 'number') {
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
 * Atomically writes a file by writing to a same-directory temp file, calling `fsync()`,
 * and renaming into place (with bounded retries for transient Windows EPERM/EBUSY locks).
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
    await handle.sync();
    await handle.close();
    handle = null;

    if (process.platform !== 'win32') {
      await fs.promises.chmod(tempPath, fileMode);
    }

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
