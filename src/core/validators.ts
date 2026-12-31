import semver from 'semver';

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const GITHUB_PLUGIN_SPEC_RE =
  /^github:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})(?:#([A-Za-z0-9._/-]{1,120}))?$/;
const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check to reject ASCII control chars in URLs, paths, and identifiers
export const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export type SecurityValidationErrorCode =
  | 'INVALID_NPM_PACKAGE_NAME'
  | 'INVALID_SEMVER_VERSION'
  | 'INVALID_GITHUB_SPEC'
  | 'INVALID_IDENTIFIER'
  | 'INVALID_HTTPS_URL'
  | 'PATH_OUTSIDE_ROOT'
  | 'SYMLINK_OUTSIDE_ROOT'
  | 'INVALID_EXECUTABLE'
  | 'INVALID_EXEC_ARG'
  | 'INVALID_EXEC_OPTION'
  | 'INVALID_TARGET_PATH'
  | 'INVALID_DSH_HOME';

export class SecurityValidationError extends Error {
  readonly code: SecurityValidationErrorCode;

  constructor(code: SecurityValidationErrorCode, message: string) {
    super(message);
    this.name = 'SecurityValidationError';
    this.code = code;
  }
}

function isPrototypePollutionKey(value: string): boolean {
  return PROTOTYPE_POLLUTION_KEYS.has(value.toLowerCase());
}

/**
 * Validates an npm package name (scoped or unscoped) against a strict allowlist.
 * Rejects uppercase, whitespace, control characters, path traversal (`..`), leading flag/dot/tilde
 * characters, prototype-pollution keys, and shell metacharacters.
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
  const slashIndex = name.indexOf('/');
  const bareName = slashIndex >= 0 ? name.slice(slashIndex + 1) : name;
  if (isPrototypePollutionKey(name) || isPrototypePollutionKey(bareName)) {
    throw new SecurityValidationError(
      'INVALID_NPM_PACKAGE_NAME',
      `Package name uses a forbidden prototype-pollution key: ${JSON.stringify(name)}`,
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
  const owner = match[1] ?? '';
  const repo = match[2] ?? '';
  const ref = match[3];
  if (owner.startsWith('-') || owner.includes('..')) {
    throw new SecurityValidationError(
      'INVALID_GITHUB_SPEC',
      `Invalid GitHub owner in spec: ${JSON.stringify(spec)}`,
    );
  }
  if (
    repo === '.' ||
    repo === '..' ||
    repo.startsWith('-') ||
    repo.startsWith('.') ||
    repo.endsWith('.')
  ) {
    throw new SecurityValidationError(
      'INVALID_GITHUB_SPEC',
      `Invalid GitHub repository name in spec: ${JSON.stringify(spec)}`,
    );
  }
  if (
    ref !== undefined &&
    (ref.startsWith('-') ||
      ref.startsWith('.') ||
      ref.endsWith('.') ||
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

function extractGitHubOwnerRepoRef(
  depSpec: string,
): { readonly ownerRepo: string; readonly existingRef?: string } | null {
  const trimmed = depSpec.trim();
  if (!trimmed) {
    return null;
  }

  let ownerRepo: string | null = null;
  let existingRef: string | undefined;
  const lower = trimmed.toLowerCase();

  if (lower.startsWith('github:')) {
    const body = trimmed.slice('github:'.length);
    const hashIdx = body.indexOf('#');
    ownerRepo = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
    existingRef = hashIdx >= 0 ? body.slice(hashIdx + 1) : undefined;
  } else if (lower.startsWith('git@github.com:')) {
    const body = trimmed.slice('git@github.com:'.length).replace(/\.git(?=#|$)/i, '');
    const hashIdx = body.indexOf('#');
    ownerRepo = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
    existingRef = hashIdx >= 0 ? body.slice(hashIdx + 1) : undefined;
  } else {
    const candidateUrl = lower.startsWith('git+') ? trimmed.slice(4) : trimmed;
    try {
      const parsed = new URL(candidateUrl);
      const host = parsed.hostname.toLowerCase();
      if (host === 'github.com' || host === 'codeload.github.com') {
        const parts = parsed.pathname
          .replace(/^\/+|\/+$/g, '')
          .replace(/\.git$/i, '')
          .split('/');
        if (parts.length >= 2 && parts[0] && parts[1]) {
          ownerRepo = `${parts[0]}/${parts[1]}`;
          if (host === 'codeload.github.com') {
            const trailingRef = parts.length >= 4 ? parts[parts.length - 1] : undefined;
            existingRef = (parsed.hash ? parsed.hash.slice(1) : undefined) ?? trailingRef;
          } else {
            existingRef = parsed.hash ? parsed.hash.slice(1) : undefined;
          }
        }
      }
    } catch {
      ownerRepo = null;
    }
  }

  if (!ownerRepo) {
    return null;
  }
  const normalizedRef =
    existingRef && existingRef.trim().length > 0 ? existingRef.trim() : undefined;
  return {
    ownerRepo,
    ...(normalizedRef !== undefined ? { existingRef: normalizedRef } : {}),
  };
}

/**
 * Extracts and validates the `owner/repo` identity from any supported GitHub dependency specifier
 * (`github:owner/repo(#ref)?`, `git@github.com:owner/repo(.git)?(#ref)?`,
 * `(git+)?https://github.com/owner/repo(.git)?(#ref)?`, or `codeload.github.com`), even when an
 * installed spec carries a legacy ref such as `#semver:^1.0.0` or `#v1.0.0+build.1`.
 */
export function extractValidatedGitHubOwnerRepo(depSpec: string): string | null {
  const parsed = extractGitHubOwnerRepoRef(depSpec);
  if (!parsed) {
    return null;
  }
  try {
    validateGitHubPluginSpec(`github:${parsed.ownerRepo}`);
    return parsed.ownerRepo;
  } catch {
    return null;
  }
}

/**
 * Normalizes any supported GitHub dependency specifier (`github:owner/repo(#ref)?`,
 * `git@github.com:owner/repo(.git)?(#ref)?`, `(git+)?https://github.com/owner/repo(.git)?(#ref)?`,
 * or `https://codeload.github.com/owner/repo/.../<ref>`) into a validated `github:owner/repo(#ref)?` spec.
 */
export function normalizeGitHubPluginSpec(depSpec: string): string | null {
  const parsed = extractGitHubOwnerRepoRef(depSpec);
  if (!parsed) {
    return null;
  }
  const candidate =
    parsed.existingRef !== undefined
      ? `github:${parsed.ownerRepo}#${parsed.existingRef}`
      : `github:${parsed.ownerRepo}`;
  try {
    return validateGitHubPluginSpec(candidate);
  } catch {
    return null;
  }
}

/**
 * Derives a strictly validated `github:owner/repo#ref` update specifier from an installed GitHub
 * dependency spec and an optional SemVer `targetVersion` or explicit `preferredRef`.
 *
 * Ref selection priority:
 * 1. Explicit `preferredRef` (e.g. exact upstream GitHub Release `tag_name` such as `v0.1.56` or `0.1.56`)
 * 2. When `targetVersion` is provided: preserve bare numeric SemVer tag style ONLY when `existingRef`
 *    itself is a bare numeric SemVer tag (e.g. `#1.0.0`); default to `#v<targetVersion>` when `depSpec`
 *    has no `#ref`, uses a commit SHA (e.g. `#3331b90...`), uses a branch name, or already uses `#v...`.
 * 3. When neither is provided: `github:owner/repo`.
 */
export function deriveGitHubUpdateSpec(
  depSpec: string,
  targetVersion?: string,
  preferredRef?: string,
): string | null {
  const parsed = extractGitHubOwnerRepoRef(depSpec);
  if (!parsed) {
    return null;
  }

  let candidateSpec: string;
  const trimmedPreferred = preferredRef?.trim();
  if (trimmedPreferred) {
    candidateSpec = `github:${parsed.ownerRepo}#${trimmedPreferred}`;
  } else if (targetVersion !== undefined) {
    let safeVersion: string;
    try {
      safeVersion = validateSemverVersion(targetVersion);
    } catch {
      return null;
    }
    const existingRef = parsed.existingRef;
    const existingIsBareSemverTag =
      existingRef !== undefined &&
      !existingRef.startsWith('v') &&
      !existingRef.startsWith('V') &&
      semver.valid(existingRef) !== null &&
      semver.valid(existingRef) === existingRef;
    const nextRef = existingIsBareSemverTag ? safeVersion : `v${safeVersion}`;
    candidateSpec = `github:${parsed.ownerRepo}#${nextRef}`;
  } else {
    candidateSpec = `github:${parsed.ownerRepo}`;
  }

  try {
    return validateGitHubPluginSpec(candidateSpec);
  } catch {
    return null;
  }
}

/**
 * Validates safe single-segment identifiers such as profile names, snapshot IDs, and plan IDs.
 * Rejects CLI flags (`-` prefix), leading/trailing dots, `..`, prototype-pollution keys,
 * and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`).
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
    id.endsWith('.') ||
    id.includes('..') ||
    isPrototypePollutionKey(id) ||
    WINDOWS_RESERVED_DEVICE_RE.test(id)
  ) {
    throw new SecurityValidationError(
      'INVALID_IDENTIFIER',
      `Invalid ${label}: ${JSON.stringify(id)}`,
    );
  }
  return id;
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
 * Strips absolute POSIX/Windows/UNC/home filesystem paths (including spaces and `@scope` segments)
 * and stack-like lines from error messages so host internals are never leaked.
 */
export function sanitizeErrorMessage(message: string): string {
  const firstLine = message.split(/\r?\n/, 1)[0] ?? '';
  return (
    firstLine
      // UNC paths: \\server\share\... (including spaces inside quoted/unquoted segments)
      .replace(/\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9.$_-]+(?:\\[^'",;)}\]\r\n]+)*/g, '<path>')
      // Windows drive paths with backslashes or forward slashes (including spaces and @scope)
      .replace(/[A-Za-z]:[\\/](?:[^'",;)}\]\r\n]+)/g, '<path>')
      // Home-relative paths: ~/... or ~\...
      .replace(/(?:^|[\s(:['"])~[\\/](?:[^\s'",;)}\]]+)/g, (match) => {
        const prefix = match.startsWith('~') ? '' : match.slice(0, 1);
        return `${prefix}<path>`;
      })
      // Quoted POSIX absolute paths (may contain spaces and @scope)
      .replace(/(['"])\/(?:[^'"\r\n]+)\1/g, '$1<path>$1')
      // Unquoted POSIX absolute paths with >= 2 segments (supports @scope)
      .replace(/(?:^|[\s(:['"])\/(?:[@A-Za-z0-9._-]+\/)+[@A-Za-z0-9._-]*/g, (match) => {
        const prefix = match.startsWith('/') ? '' : match.slice(0, 1);
        return `${prefix}<path>`;
      })
      .trim()
  );
}
