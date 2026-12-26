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
