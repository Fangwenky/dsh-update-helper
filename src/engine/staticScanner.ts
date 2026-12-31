import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { parseDocument } from 'yaml';
import { assertPathWithinRoot } from '../core/security.js';
import type {
  BreakingRule,
  BreakingRuleset,
  PluginWarnings,
  StaticScanHit,
} from '../core/types.js';
import {
  CONTROL_CHARS_RE,
  sanitizeHttpsUrl,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../core/validators.js';
import type { PluginPackageManifestLike } from './semverCompat.js';

export const MAX_SCAN_FILE_BYTES = 512 * 1024; // 512 KiB per file
export const MAX_PLUGIN_SCAN_BYTES = 4 * 1024 * 1024; // 4 MiB total per plugin
export const MAX_PLUGIN_SCAN_FILES = 500;
export const MAX_WALK_ENTRIES = 5000;
export const MAX_SCAN_DEPTH = 12;
export const MAX_SCAN_LINE_LENGTH = 4096; // 4 KiB per-window ReDoS guard
export const MAX_SCAN_LINE_OVERLAP = 256; // 256-char overlap across long-line windows
export const MAX_SNIPPET_LENGTH = 160;
const SNIPPET_CONTEXT_RADIUS = 200;
const MAX_HITS_PER_PLUGIN = 50;
const MAX_SHALLOW_CORE_ENTRIES = 100;
const MAX_CALL_SCAN_WINDOW = 4096;

const SKIPPED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'coverage',
  '.cache',
  '.turbo',
  '.next',
  'test',
  'tests',
  '__tests__',
]);

const SKIPPED_SOURCE_FILE_RE = /(?:^|\/)(?:[^/]+\.d\.[cm]?ts|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/i;

const NATIVE_ADDON_PACKAGE_RE =
  /^(?:node-gyp|prebuild-install|node-pre-gyp|@mapbox\/node-pre-gyp|node-gyp-build|cmake-js|napi-rs|@napi-rs\/.+)$/i;

const NATIVE_ADDON_SCRIPT_RE =
  /(?:\.node\b|binding\.gyp|\bnode-gyp\b|\bprebuild-install\b|\bnode-pre-gyp\b|\bcmake-js\b|\bnapi\b)/;

export const CORE_SHADOW_PACKAGE_RE =
  /^@deepseek-ai\/(?:dsh|dsh-storage-domain|dsh-agent|dsh-core|cordis|dsh-host-.+|dsh-client-.+)$/;

const PRESET_OR_PROJECTION_OVERRIDE_RE =
  /\b(?:overridePreset|registerPreset|presets?\.(?:set|override|replace|register)|overrideProjection|registerProjection|projections?\.(?:set|override|replace|register)|ctx\.(?:preset|projection)\.(?:set|override|register))\b|['"`](?:preset|projection)[.:/][a-zA-Z0-9_-]+['"`]/;

const SECRET_REDACTION_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|ghp|gho|ghu|ghs|glpat|npm)_[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(["']?(?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*["'])[^"'\s]{4,}(["'])/gi,
];

const BUILTIN_RULES_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'data',
  'breaking-rules.json',
);

export interface StaticScanOptions {
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxFiles?: number;
  readonly maxDepth?: number;
  readonly maxWalkEntries?: number;
  readonly profileCordisMountCount?: number;
}

export interface PluginStaticScanResult {
  readonly hits: readonly StaticScanHit[];
  readonly warnings: PluginWarnings;
  readonly filesScanned: number;
  readonly bytesScanned: number;
  readonly truncated: boolean;
}

class YamlJsTagMarker {
  readonly expr: string;
  constructor(expr: string) {
    this.expr = expr;
  }
}

function readBoundedFileBuffer(filePath: string, maxBytes: number): Buffer | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      return null;
    }
    return fs.readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

/**
 * Loads and validates `data/breaking-rules.json` (or an injected rules file path).
 */
export function loadBreakingRuleset(rulesPath: string = BUILTIN_RULES_PATH): BreakingRuleset {
  const raw = JSON.parse(fs.readFileSync(rulesPath, 'utf8')) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid breaking ruleset JSON in ${rulesPath}`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || !Array.isArray(obj.rules)) {
    throw new Error(`Unsupported breaking ruleset schema in ${rulesPath}`);
  }

  validateSemverVersion(String(obj.version ?? ''));
  validateSemverVersion(String(obj.minDshVersion ?? ''));
  validateSemverVersion(String(obj.maxDshVersion ?? ''));
  sanitizeHttpsUrl(String(obj.sourceRepo ?? ''));

  const seenIds = new Set<string>();
  for (const item of obj.rules) {
    if (!item || typeof item !== 'object') {
      throw new Error('Breaking rule entry must be an object.');
    }
    const rule = item as BreakingRule;
    validateSafeIdentifier(rule.id, 'ruleId');
    if (seenIds.has(rule.id)) {
      throw new Error(`Duplicate breaking rule id: ${rule.id}`);
    }
    seenIds.add(rule.id);

    validateSemverVersion(rule.introducedInDsh);
    if (semver.validRange(rule.affectedRange, { includePrerelease: true }) === null) {
      throw new Error(`Invalid affectedRange for rule ${rule.id}: ${rule.affectedRange}`);
    }
    sanitizeHttpsUrl(rule.upgradeGuideUrl);
    if (
      rule.titleZh !== undefined &&
      (typeof rule.titleZh !== 'string' || rule.titleZh.trim().length === 0)
    ) {
      throw new Error(`Invalid titleZh for breaking rule ${rule.id}.`);
    }
    if (
      rule.remediationZh !== undefined &&
      (typeof rule.remediationZh !== 'string' || rule.remediationZh.trim().length === 0)
    ) {
      throw new Error(`Invalid remediationZh for breaking rule ${rule.id}.`);
    }
    if (!Array.isArray(rule.fileGlobs) || rule.fileGlobs.length === 0) {
      throw new Error(`Breaking rule ${rule.id} must declare at least one fileGlob.`);
    }
    if (!Array.isArray(rule.patterns) || rule.patterns.length === 0) {
      throw new Error(`Breaking rule ${rule.id} must declare at least one pattern.`);
    }
    for (const pattern of rule.patterns) {
      // Validate regex compilation eagerly
      new RegExp(pattern.regex, pattern.flags);
    }
  }

  return raw as BreakingRuleset;
}

/**
 * Selects only rules applicable to transitioning from `currentDshVersion` to `targetDshVersion`:
 * - Rules with `crossVersion === true` are always active (inherent cross-version hazards).
 * - Version-scoped rules are active ONLY when `introducedInDsh` falls in `(currentDsh, targetDsh]`
 *   and `targetDsh` satisfies `affectedRange` (with `{ includePrerelease: true }`).
 */
export function selectActiveBreakingRules(
  ruleset: BreakingRuleset,
  currentDshVersion: string,
  targetDshVersion: string,
): readonly BreakingRule[] {
  const safeTarget = validateSemverVersion(targetDshVersion);
  const currentValid = semver.valid(currentDshVersion);
  const hasKnownCurrent = currentValid !== null && currentValid !== '0.0.0';

  return ruleset.rules.filter((rule) => {
    if (rule.crossVersion) {
      return true;
    }
    if (!semver.satisfies(safeTarget, rule.affectedRange, { includePrerelease: true })) {
      return false;
    }
    if (!hasKnownCurrent) {
      return semver.lte(rule.introducedInDsh, safeTarget);
    }
    if (!semver.gt(safeTarget, currentValid)) {
      return false;
    }
    return (
      semver.gt(rule.introducedInDsh, currentValid) && semver.lte(rule.introducedInDsh, safeTarget)
    );
  });
}

function toPosixRelative(rootDir: string, absoluteFilePath: string): string {
  return path.relative(rootDir, absoluteFilePath).split(path.sep).join('/');
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').trim();
  let regexStr = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i] ?? '';
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        regexStr += '(?:.*/)?';
        i += 3;
      } else {
        regexStr += '.*';
        i += 2;
      }
      continue;
    }
    if (ch === '*') {
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
    i += 1;
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

function matchesAnyGlob(relPosixPath: string, globs: readonly string[]): boolean {
  for (const glob of globs) {
    if (globToRegExp(glob).test(relPosixPath)) {
      return true;
    }
  }
  return false;
}

/**
 * Sanitizes a matched code line into a single-line, secret-redacted snippet of at most 160 chars.
 */
export function sanitizeScanSnippet(rawLine: string): string {
  let clean = rawLine
    .replace(/[\r\n]+/g, ' ')
    .replace(CONTROL_CHARS_RE, ' ')
    .trim();
  for (const re of SECRET_REDACTION_PATTERNS) {
    re.lastIndex = 0;
    clean = clean.replace(re, (...args) => {
      if (typeof args[1] === 'string' && typeof args[2] === 'string') {
        return `${args[1]}[REDACTED]${args[2]}`;
      }
      return '[REDACTED]';
    });
  }
  clean = clean.replace(/\s+/g, ' ').trim();
  if (clean.length > MAX_SNIPPET_LENGTH) {
    return `${clean.slice(0, MAX_SNIPPET_LENGTH - 3)}...`;
  }
  return clean;
}

function findLineInManifestSection(
  rawJson: string,
  sectionName: string,
  packageName: string,
): { readonly line: number; readonly lineText: string } {
  const lines = rawJson.split(/\r?\n/);
  const sectionKeyRe = new RegExp(`"${sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:`);
  const pkgLiteral = `"${packageName}"`;
  let inSection = false;
  let braceDepth = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const text = lines[idx] ?? '';
    if (!inSection) {
      if (sectionKeyRe.test(text)) {
        inSection = true;
        braceDepth = (text.match(/[{[]/g)?.length ?? 0) - (text.match(/[}\]]/g)?.length ?? 0);
        if (text.includes(pkgLiteral)) {
          return { line: idx + 1, lineText: text };
        }
      }
      continue;
    }

    if (text.includes(pkgLiteral)) {
      return { line: idx + 1, lineText: text };
    }
    braceDepth += (text.match(/[{[]/g)?.length ?? 0) - (text.match(/[}\]]/g)?.length ?? 0);
    if (braceDepth <= 0) {
      inSection = false;
    }
  }

  return { line: 1, lineText: `"${sectionName}": { "${packageName}": ... }` };
}

function extractManifestSectionPackages(
  manifest: Record<string, unknown>,
  sectionName: string,
): readonly { readonly name: string; readonly spec: string; readonly section: string }[] {
  const results: Array<{ readonly name: string; readonly spec: string; readonly section: string }> =
    [];
  const sectionKeys =
    sectionName === 'bundledDependencies'
      ? ['bundledDependencies', 'bundleDependencies']
      : [sectionName];

  for (const key of sectionKeys) {
    const val = manifest[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim().length > 0) {
          results.push({ name: item.trim(), spec: 'bundled', section: key });
        }
      }
    } else if (val && typeof val === 'object') {
      for (const [depName, depSpec] of Object.entries(val as Record<string, unknown>)) {
        results.push({
          name: depName,
          spec: typeof depSpec === 'string' ? depSpec : '*',
          section: key,
        });
      }
    }
  }
  return results;
}

/**
 * Extracts core `@deepseek-ai/*` package names shadowed in non-peer manifest sections
 * (`dependencies`, `optionalDependencies`, `bundledDependencies`, `bundleDependencies`).
 * NEVER flags `peerDependencies` or `devDependencies`.
 */
export function extractShadowedCorePackagesFromManifest(
  manifest: PluginPackageManifestLike | Record<string, unknown>,
): readonly string[] {
  const rec = manifest as Record<string, unknown>;
  const shadowed = new Set<string>();
  for (const section of ['dependencies', 'optionalDependencies', 'bundledDependencies']) {
    for (const dep of extractManifestSectionPackages(rec, section)) {
      if (CORE_SHADOW_PACKAGE_RE.test(dep.name)) {
        shadowed.add(dep.name);
      }
    }
  }
  return [...shadowed].sort();
}

/**
 * Shallowly inspects `<nodeModulesDir>/@deepseek-ai/*` (depth 1, skipping symlinks)
 * for installed core packages that shadow the DSH host runtime (#13385).
 */
export function scanNodeModulesForCoreShadowing(
  nodeModulesDir: string,
  rootDir: string = nodeModulesDir,
): readonly { readonly packageName: string; readonly entryPath: string }[] {
  const scopeDir = path.join(nodeModulesDir, '@deepseek-ai');
  let safeScopeDir: string;
  try {
    safeScopeDir = assertPathWithinRoot(rootDir, scopeDir);
  } catch {
    return [];
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(safeScopeDir);
  } catch {
    return [];
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(safeScopeDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: Array<{ readonly packageName: string; readonly entryPath: string }> = [];
  let inspected = 0;
  for (const entry of entries) {
    if (inspected >= MAX_SHALLOW_CORE_ENTRIES) {
      break;
    }
    inspected += 1;
    if (entry.isSymbolicLink()) {
      continue;
    }
    const candidateName = `@deepseek-ai/${entry.name}`;
    if (!CORE_SHADOW_PACKAGE_RE.test(candidateName)) {
      continue;
    }
    const entryPath = path.join(safeScopeDir, entry.name);
    try {
      const entryStat = fs.lstatSync(entryPath);
      if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        continue;
      }
      assertPathWithinRoot(rootDir, entryPath);
      found.push({ packageName: candidateName, entryPath });
    } catch {
      // Skip invalid or out-of-root entries
    }
  }

  return found.sort((a, b) => a.packageName.localeCompare(b.packageName));
}

function scanPackageManifestRule(
  rawJson: string,
  relFile: string,
  rule: BreakingRule,
  shadowedOut: Set<string>,
): StaticScanHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return [];
  }

  const manifest = parsed as Record<string, unknown>;
  const sections =
    rule.manifestSections && rule.manifestSections.length > 0
      ? rule.manifestSections
      : ['dependencies', 'optionalDependencies', 'bundledDependencies'];

  const hits: StaticScanHit[] = [];
  for (const section of sections) {
    const entries = extractManifestSectionPackages(manifest, section);
    for (const entry of entries) {
      const syntheticLine = `"${entry.name}": "${entry.spec}"`;
      for (const pattern of rule.patterns) {
        const regex = new RegExp(pattern.regex, pattern.flags);
        if (regex.test(syntheticLine)) {
          if (CORE_SHADOW_PACKAGE_RE.test(entry.name)) {
            shadowedOut.add(entry.name);
          }
          const loc = findLineInManifestSection(rawJson, entry.section, entry.name);
          hits.push({
            ruleId: rule.id,
            severity: rule.severity,
            introducedInDsh: rule.introducedInDsh,
            symbolOrPattern: `${entry.section}.${entry.name}`,
            file: relFile,
            line: loc.line,
            snippet: sanitizeScanSnippet(loc.lineText),
            upgradeGuideUrl: sanitizeHttpsUrl(rule.upgradeGuideUrl),
          });
          break;
        }
      }
    }
  }

  return hits;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'new',
  'do',
  'else',
  'instanceof',
]);

const REGEX_PREFIX_PUNCTUATORS = new Set([
  '(',
  '[',
  '{',
  '}',
  ',',
  ';',
  ':',
  '=',
  '!',
  '?',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
]);

function isIdentStartChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // _
    code === 36 // $
  );
}

function isIdentPartChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStartChar(ch) || (code >= 48 && code <= 57);
}

function isWhitespaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

interface LexedJsSource {
  /** Original source with `//` and `/* ... *\/` comments replaced by spaces (1-to-1 offsets/lines). */
  readonly commentStripped: string;
  /**
   * Comment-stripped source with string literals, regex literals, and template raw text chunks
   * also masked to spaces (while keeping `${...}` expressions intact and balanced via `(` / `)`).
   */
  readonly codeOnly: string;
}

/**
 * Single-pass O(N) JS/TS lexical scanner that tracks strings, template literals with arbitrarily
 * nested `${...}` brace expressions, regex literals (with `[...]` char classes and `\` escapes),
 * and `//` / `/* ... *\/` comments while strictly preserving character offsets and `\n` line counts.
 */
function lexJsSourcePreservingLines(source: string): LexedJsSource {
  const len = source.length;
  const commentStripped: string[] = [];
  const codeOnly: string[] = [];
  let i = 0;
  let state:
    | 'normal'
    | 'single'
    | 'double'
    | 'template'
    | 'regex'
    | 'lineComment'
    | 'blockComment' = 'normal';
  let regexAllowed = true;
  let inRegexCharClass = false;
  const templateBraceDepths: number[] = [];

  const pushSpacePreservingNewline = (target: string[], ch: string): void => {
    target.push(ch === '\n' || ch === '\r' ? ch : ' ');
  };

  while (i < len) {
    const ch = source[i] ?? '';
    const next = i + 1 < len ? (source[i + 1] ?? '') : '';

    if (state === 'normal') {
      if (isWhitespaceChar(ch)) {
        commentStripped.push(ch);
        codeOnly.push(ch);
        i += 1;
        continue;
      }
      if (ch === '/' && next === '/') {
        state = 'lineComment';
        commentStripped.push(' ', ' ');
        codeOnly.push(' ', ' ');
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'blockComment';
        commentStripped.push(' ', ' ');
        codeOnly.push(' ', ' ');
        i += 2;
        continue;
      }
      if (ch === '/') {
        if (regexAllowed) {
          state = 'regex';
          inRegexCharClass = false;
          commentStripped.push(ch);
          codeOnly.push(' ');
          i += 1;
          continue;
        }
        commentStripped.push(ch);
        codeOnly.push(ch);
        regexAllowed = true;
        i += 1;
        continue;
      }
      if (ch === "'") {
        state = 'single';
        commentStripped.push(ch);
        codeOnly.push(' ');
        i += 1;
        continue;
      }
      if (ch === '"') {
        state = 'double';
        commentStripped.push(ch);
        codeOnly.push(' ');
        i += 1;
        continue;
      }
      if (ch === '`') {
        state = 'template';
        commentStripped.push(ch);
        codeOnly.push(' ');
        i += 1;
        continue;
      }
      if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
        commentStripped.push(ch, next);
        codeOnly.push(ch, next);
        regexAllowed = false;
        i += 2;
        continue;
      }
      if (isIdentStartChar(ch)) {
        let end = i + 1;
        while (end < len && isIdentPartChar(source[end] ?? '')) {
          end += 1;
        }
        const word = source.slice(i, end);
        commentStripped.push(word);
        codeOnly.push(word);
        regexAllowed = REGEX_PREFIX_KEYWORDS.has(word);
        i = end;
        continue;
      }
      if (ch === '{') {
        if (templateBraceDepths.length > 0) {
          const topIdx = templateBraceDepths.length - 1;
          templateBraceDepths[topIdx] = (templateBraceDepths[topIdx] ?? 0) + 1;
        }
        commentStripped.push(ch);
        codeOnly.push(ch);
        regexAllowed = true;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (templateBraceDepths.length > 0) {
          const topIdx = templateBraceDepths.length - 1;
          const depth = templateBraceDepths[topIdx] ?? 0;
          if (depth > 0) {
            templateBraceDepths[topIdx] = depth - 1;
            commentStripped.push(ch);
            codeOnly.push(ch);
            regexAllowed = true;
          } else {
            templateBraceDepths.pop();
            commentStripped.push(ch);
            codeOnly.push(')');
            state = 'template';
          }
          i += 1;
          continue;
        }
        commentStripped.push(ch);
        codeOnly.push(ch);
        regexAllowed = true;
        i += 1;
        continue;
      }
      commentStripped.push(ch);
      codeOnly.push(ch);
      regexAllowed = REGEX_PREFIX_PUNCTUATORS.has(ch);
      i += 1;
      continue;
    }

    if (state === 'single' || state === 'double') {
      if (ch === '\\' && i + 1 < len) {
        commentStripped.push(ch, next);
        codeOnly.push(' ');
        pushSpacePreservingNewline(codeOnly, next);
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        // Fail-safe recovery on unterminated single/double-quoted strings
        commentStripped.push(ch);
        codeOnly.push(ch);
        state = 'normal';
        regexAllowed = true;
        i += 1;
        continue;
      }
      commentStripped.push(ch);
      codeOnly.push(' ');
      if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"')) {
        state = 'normal';
        regexAllowed = false;
      }
      i += 1;
      continue;
    }

    if (state === 'template') {
      if (ch === '\\' && i + 1 < len) {
        commentStripped.push(ch, next);
        codeOnly.push(' ');
        pushSpacePreservingNewline(codeOnly, next);
        i += 2;
        continue;
      }
      if (ch === '$' && next === '{') {
        templateBraceDepths.push(0);
        commentStripped.push('$', '{');
        codeOnly.push(' ', '(');
        state = 'normal';
        regexAllowed = true;
        i += 2;
        continue;
      }
      if (ch === '`') {
        commentStripped.push(ch);
        codeOnly.push(' ');
        state = 'normal';
        regexAllowed = false;
        i += 1;
        continue;
      }
      commentStripped.push(ch);
      pushSpacePreservingNewline(codeOnly, ch);
      i += 1;
      continue;
    }

    if (state === 'regex') {
      if (ch === '\n' || ch === '\r') {
        // JS regex literals cannot span unescaped newlines; recover safely.
        commentStripped.push(ch);
        codeOnly.push(ch);
        state = 'normal';
        regexAllowed = true;
        i += 1;
        continue;
      }
      if (ch === '\\' && i + 1 < len && next !== '\n' && next !== '\r') {
        commentStripped.push(ch, next);
        codeOnly.push(' ', ' ');
        i += 2;
        continue;
      }
      commentStripped.push(ch);
      codeOnly.push(' ');
      if (ch === '[' && !inRegexCharClass) {
        inRegexCharClass = true;
      } else if (ch === ']' && inRegexCharClass) {
        inRegexCharClass = false;
      } else if (ch === '/' && !inRegexCharClass) {
        state = 'normal';
        regexAllowed = false;
      }
      i += 1;
      continue;
    }

    if (state === 'lineComment') {
      if (ch === '\n' || ch === '\r') {
        commentStripped.push(ch);
        codeOnly.push(ch);
        if (ch === '\n') {
          state = 'normal';
        }
      } else {
        commentStripped.push(' ');
        codeOnly.push(' ');
      }
      i += 1;
      continue;
    }

    // blockComment
    if (ch === '*' && next === '/') {
      commentStripped.push(' ', ' ');
      codeOnly.push(' ', ' ');
      state = 'normal';
      i += 2;
      continue;
    }
    pushSpacePreservingNewline(commentStripped, ch);
    pushSpacePreservingNewline(codeOnly, ch);
    i += 1;
  }

  return {
    commentStripped: commentStripped.join(''),
    codeOnly: codeOnly.join(''),
  };
}

/**
 * Strips JS/TS `//` single-line and `/* ... *\/` block comments in O(N) while strictly preserving
 * string, template (including nested `${...}`), and regex literals, character offsets, and `\n` line counts.
 */
export function stripJsCommentsPreservingLines(source: string): string {
  return lexJsSourcePreservingLines(source).commentStripped;
}

function scanCtxOnBooleanThirdArg(
  codeOnlyContent: string,
  rawContent: string,
  relFile: string,
  rule: BreakingRule,
): StaticScanHit[] {
  const hits: StaticScanHit[] = [];
  const upgradeGuideUrl = sanitizeHttpsUrl(rule.upgradeGuideUrl);
  const symbolOrPattern = rule.patterns[0]?.symbolOrPattern ?? 'ctx.on(event, fn, true)';
  const callHeadRe = /\bctx\.(?:on|once)\s*\(/g;
  const maxTotalOps = Math.max(codeOnlyContent.length * 2, 65_536);

  let totalOps = 0;
  let currentLine = 1;
  let lineCursor = 0;
  let match: RegExpExecArray | null = callHeadRe.exec(codeOnlyContent);

  while (match !== null && hits.length < 20 && totalOps < maxTotalOps) {
    const matchStart = match.index;
    while (lineCursor < matchStart) {
      if (codeOnlyContent.charCodeAt(lineCursor) === 10) {
        currentLine += 1;
      }
      lineCursor += 1;
    }

    const argsStart = matchStart + match[0].length;
    const scanLimit = Math.min(codeOnlyContent.length, argsStart + MAX_CALL_SCAN_WINDOW);
    const topLevelArgs: string[] = [];
    let currentArgStart = argsStart;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let closeParenIdx = -1;

    // Strings, template text, comments, and regex literals are already masked in `codeOnlyContent`.
    for (let pos = argsStart; pos < scanLimit && totalOps < maxTotalOps; pos += 1) {
      totalOps += 1;
      const ch = codeOnlyContent[pos] ?? '';
      if (ch === '(') {
        parenDepth += 1;
        continue;
      }
      if (ch === '[') {
        bracketDepth += 1;
        continue;
      }
      if (ch === '{') {
        braceDepth += 1;
        continue;
      }
      if (ch === ']') {
        if (bracketDepth > 0) bracketDepth -= 1;
        continue;
      }
      if (ch === '}') {
        if (braceDepth > 0) braceDepth -= 1;
        continue;
      }
      if (ch === ')') {
        if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          topLevelArgs.push(codeOnlyContent.slice(currentArgStart, pos));
          closeParenIdx = pos;
          break;
        }
        if (parenDepth > 0) parenDepth -= 1;
        continue;
      }
      if (ch === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        topLevelArgs.push(codeOnlyContent.slice(currentArgStart, pos));
        currentArgStart = pos + 1;
      }
    }

    if (closeParenIdx !== -1 && topLevelArgs.length >= 3) {
      const thirdArg = (topLevelArgs[2] ?? '').trim();
      if (thirdArg === 'true' || thirdArg === 'false') {
        const winStart = Math.max(0, matchStart - SNIPPET_CONTEXT_RADIUS);
        const winEnd = Math.min(rawContent.length, closeParenIdx + 1 + SNIPPET_CONTEXT_RADIUS);
        hits.push({
          ruleId: rule.id,
          severity: rule.severity,
          introducedInDsh: rule.introducedInDsh,
          symbolOrPattern,
          file: relFile,
          line: currentLine,
          snippet: sanitizeScanSnippet(rawContent.slice(winStart, winEnd)),
          upgradeGuideUrl,
        });
      }
    }

    match = callHeadRe.exec(codeOnlyContent);
  }

  return hits;
}

function findTopLevelKeyLine(
  rawJson: string,
  keyName: string,
): { readonly line: number; readonly lineText: string } {
  const lines = rawJson.split(/\r?\n/);
  const keyRe = new RegExp(`"${keyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:`);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const text = lines[idx] ?? '';
    if (keyRe.test(text)) {
      return { line: idx + 1, lineText: text };
    }
  }
  return { line: 1, lineText: `"${keyName}": ...` };
}

function scanPackageJsonForNativeAddon(
  rawJson: string,
  parsedPkg: Record<string, unknown>,
  relFile: string,
  rule: BreakingRule,
): StaticScanHit[] {
  const hits: StaticScanHit[] = [];
  const upgradeGuideUrl = sanitizeHttpsUrl(rule.upgradeGuideUrl);

  if (parsedPkg.gypfile === true) {
    const loc = findTopLevelKeyLine(rawJson, 'gypfile');
    hits.push({
      ruleId: rule.id,
      severity: rule.severity,
      introducedInDsh: rule.introducedInDsh,
      symbolOrPattern: 'package.json:gypfile',
      file: relFile,
      line: loc.line,
      snippet: sanitizeScanSnippet(loc.lineText),
      upgradeGuideUrl,
    });
  }

  if (
    parsedPkg.binary !== null &&
    typeof parsedPkg.binary === 'object' &&
    !Array.isArray(parsedPkg.binary)
  ) {
    const loc = findTopLevelKeyLine(rawJson, 'binary');
    hits.push({
      ruleId: rule.id,
      severity: rule.severity,
      introducedInDsh: rule.introducedInDsh,
      symbolOrPattern: 'package.json:binary',
      file: relFile,
      line: loc.line,
      snippet: sanitizeScanSnippet(loc.lineText),
      upgradeGuideUrl,
    });
  }

  if (
    parsedPkg.scripts !== null &&
    typeof parsedPkg.scripts === 'object' &&
    !Array.isArray(parsedPkg.scripts)
  ) {
    for (const [scriptName, scriptCmd] of Object.entries(
      parsedPkg.scripts as Record<string, unknown>,
    )) {
      if (typeof scriptCmd === 'string' && NATIVE_ADDON_SCRIPT_RE.test(scriptCmd)) {
        const loc = findLineInManifestSection(rawJson, 'scripts', scriptName);
        hits.push({
          ruleId: rule.id,
          severity: rule.severity,
          introducedInDsh: rule.introducedInDsh,
          symbolOrPattern: `scripts.${scriptName}`,
          file: relFile,
          line: loc.line,
          snippet: sanitizeScanSnippet(loc.lineText),
          upgradeGuideUrl,
        });
      }
    }
  }

  for (const section of ['dependencies', 'optionalDependencies'] as const) {
    const entries = extractManifestSectionPackages(parsedPkg, section);
    for (const entry of entries) {
      if (NATIVE_ADDON_PACKAGE_RE.test(entry.name) || NATIVE_ADDON_SCRIPT_RE.test(entry.spec)) {
        const loc = findLineInManifestSection(rawJson, entry.section, entry.name);
        hits.push({
          ruleId: rule.id,
          severity: rule.severity,
          introducedInDsh: rule.introducedInDsh,
          symbolOrPattern: `${entry.section}.${entry.name}`,
          file: relFile,
          line: loc.line,
          snippet: sanitizeScanSnippet(loc.lineText),
          upgradeGuideUrl,
        });
      }
    }
  }

  return hits;
}

function lineMatchesSlidingWindow(line: string, regex: RegExp): boolean {
  if (line.length <= MAX_SCAN_LINE_LENGTH) {
    return regex.test(line);
  }
  const budget = Math.min(line.length, MAX_SCAN_FILE_BYTES);
  const step = MAX_SCAN_LINE_LENGTH - MAX_SCAN_LINE_OVERLAP;
  for (let start = 0; start < budget; start += step) {
    const end = Math.min(budget, start + MAX_SCAN_LINE_LENGTH);
    if (regex.test(line.slice(start, end))) {
      return true;
    }
    if (end >= budget) {
      break;
    }
  }
  return false;
}

/**
 * Line-by-line bounded regex scanner that scans long minified lines using overlapping 4 KiB
 * sliding windows (256-char overlap, bounded by `MAX_SCAN_FILE_BYTES`) to prevent quadratic ReDoS
 * without silently missing matches beyond byte 4096 in single-line bundles.
 */
function scanTextAgainstRule(
  content: string,
  relFile: string,
  rule: BreakingRule,
  rawContentForSnippet: string = content,
  codeOnlyContent?: string,
): StaticScanHit[] {
  if (rule.id === 'cordis-ctx-on-boolean-third-arg') {
    const codeOnly = codeOnlyContent ?? lexJsSourcePreservingLines(content).codeOnly;
    return scanCtxOnBooleanThirdArg(codeOnly, rawContentForSnippet, relFile, rule);
  }

  const hits: StaticScanHit[] = [];
  const lines = content.split(/\r?\n/);
  const rawLines = rawContentForSnippet === content ? lines : rawContentForSnippet.split(/\r?\n/);
  const upgradeGuideUrl = sanitizeHttpsUrl(rule.upgradeGuideUrl);
  const step = MAX_SCAN_LINE_LENGTH - MAX_SCAN_LINE_OVERLAP;

  for (const pattern of rule.patterns) {
    const baseFlags = (pattern.flags ?? '').replace(/m/g, '');
    const flags = baseFlags.includes('g') ? baseFlags : `${baseFlags}g`;
    const regex = new RegExp(pattern.regex, flags);
    let patternMatchCount = 0;

    for (let lineIdx = 0; lineIdx < lines.length && patternMatchCount < 20; lineIdx += 1) {
      const scanLine = lines[lineIdx] ?? '';
      if (scanLine.length === 0) {
        continue;
      }
      const rawLine = rawLines[lineIdx] ?? scanLine;

      if (scanLine.length <= MAX_SCAN_LINE_LENGTH) {
        regex.lastIndex = 0;
        let match: RegExpExecArray | null = regex.exec(scanLine);
        while (match !== null && patternMatchCount < 20) {
          patternMatchCount += 1;
          const winStart = Math.max(0, match.index - SNIPPET_CONTEXT_RADIUS);
          const winEnd = Math.min(
            rawLine.length,
            match.index + match[0].length + SNIPPET_CONTEXT_RADIUS,
          );
          const snippetWindow = rawLine.slice(winStart, winEnd);

          hits.push({
            ruleId: rule.id,
            severity: rule.severity,
            introducedInDsh: rule.introducedInDsh,
            symbolOrPattern: pattern.symbolOrPattern,
            file: relFile,
            line: lineIdx + 1,
            snippet: sanitizeScanSnippet(snippetWindow),
            upgradeGuideUrl,
          });

          if (match[0].length === 0) {
            regex.lastIndex += 1;
          }
          match = regex.exec(scanLine);
        }
        continue;
      }

      // Sliding window scan for long minified single lines (> 4 KiB) with 256-char overlap
      const budget = Math.min(scanLine.length, MAX_SCAN_FILE_BYTES);
      const seenAbsoluteOffsets = new Set<number>();
      for (let chunkStart = 0; chunkStart < budget && patternMatchCount < 20; chunkStart += step) {
        const chunkEnd = Math.min(budget, chunkStart + MAX_SCAN_LINE_LENGTH);
        const chunk = scanLine.slice(chunkStart, chunkEnd);
        regex.lastIndex = 0;
        let match: RegExpExecArray | null = regex.exec(chunk);
        while (match !== null && patternMatchCount < 20) {
          const absStart = chunkStart + match.index;
          if (!seenAbsoluteOffsets.has(absStart)) {
            seenAbsoluteOffsets.add(absStart);
            patternMatchCount += 1;
            const winStart = Math.max(0, absStart - SNIPPET_CONTEXT_RADIUS);
            const winEnd = Math.min(
              rawLine.length,
              absStart + match[0].length + SNIPPET_CONTEXT_RADIUS,
            );
            const snippetWindow = rawLine.slice(winStart, winEnd);

            hits.push({
              ruleId: rule.id,
              severity: rule.severity,
              introducedInDsh: rule.introducedInDsh,
              symbolOrPattern: pattern.symbolOrPattern,
              file: relFile,
              line: lineIdx + 1,
              snippet: sanitizeScanSnippet(snippetWindow),
              upgradeGuideUrl,
            });
          }

          if (match[0].length === 0) {
            regex.lastIndex += 1;
          }
          match = regex.exec(chunk);
        }
        if (chunkEnd >= budget) {
          break;
        }
      }
    }
  }
  return hits;
}

function inspectCordisPatchForDoubleMountRisk(rawYaml: string): boolean {
  try {
    const doc = parseDocument(rawYaml, {
      customTags: [
        {
          tag: 'tag:yaml.org,2002:js',
          resolve(str: string) {
            return new YamlJsTagMarker(str);
          },
        },
      ],
    });
    if (doc.errors.length > 0) {
      return false;
    }
    const parsed = doc.toJS() as unknown;
    if (!Array.isArray(parsed)) {
      return false;
    }

    for (const op of parsed) {
      if (!op || typeof op !== 'object') {
        continue;
      }
      const insertList = (op as Record<string, unknown>).insert;
      if (!Array.isArray(insertList)) {
        continue;
      }
      for (const entry of insertList) {
        if (!entry || typeof entry !== 'object') {
          continue;
        }
        const rec = entry as Record<string, unknown>;
        if (!rec.name && !rec.id) {
          continue;
        }
        const disabled = rec.disabled;
        // Missing !!js anti-double-mount guard on bundle insert
        if (!(disabled instanceof YamlJsTagMarker)) {
          return true;
        }
        // Check short-circuit order: `!e.disabled` must come after id/name checks to prevent recursion
        const expr = disabled.expr;
        const disabledIdx = expr.indexOf('!e.disabled');
        const idOrNameIdx = Math.max(expr.indexOf('e.options.id'), expr.indexOf('e.options.name'));
        if (disabledIdx !== -1 && idOrNameIdx !== -1 && disabledIdx < idOrNameIdx) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Scans a standalone `cordis.patch.yml` file (such as a profile's `cordis.patch.yml`)
 * against active `cordis-patch` breaking rules (e.g., `removed-profile-config-keys`).
 */
export function scanCordisPatchFile(
  patchFilePath: string,
  rootDir: string,
  activeRules: readonly BreakingRule[],
): readonly StaticScanHit[] {
  const patchRules = activeRules.filter((rule) => rule.targetKind === 'cordis-patch');
  if (patchRules.length === 0) {
    return [];
  }

  let safePath: string;
  try {
    safePath = assertPathWithinRoot(rootDir, patchFilePath);
  } catch {
    return [];
  }

  const buffer = readBoundedFileBuffer(safePath, MAX_SCAN_FILE_BYTES);
  if (!buffer || buffer.includes(0)) {
    return [];
  }

  const content = buffer.toString('utf8');
  const relFile = toPosixRelative(rootDir, safePath);
  const hits: StaticScanHit[] = [];
  for (const rule of patchRules) {
    hits.push(...scanTextAgainstRule(content, relFile, rule));
  }
  return hits;
}

/**
 * Performs read-only Tier 2 static scanning of an installed plugin directory.
 * - Strictly enforces `assertPathWithinRoot`, skips ALL symlinks (prevents in-root symlink loops)
 * - Caps total visited entries (<= 5000), files scanned, file size (<= 512 KiB), and total bytes
 * - Shallowly inspects `<plugin>/node_modules/@deepseek-ai/` for #13385 core shadowing while skipping general `node_modules`
 * - Strictly honors `rule.manifestSections` so `core-package-shadowing-risk` NEVER flags `peerDependencies`
 * - Scopes `cordis-patch` rules to `cordis.patch.yml` files only inside plugin directories
 * - Never executes plugin code.
 */
export function scanPluginDirectory(
  pluginRootDir: string,
  activeRules: readonly BreakingRule[],
  options: StaticScanOptions = {},
): PluginStaticScanResult {
  const maxFileBytes = Math.min(options.maxFileBytes ?? MAX_SCAN_FILE_BYTES, MAX_SCAN_FILE_BYTES);
  const maxTotalBytes = options.maxTotalBytes ?? MAX_PLUGIN_SCAN_BYTES;
  const maxFiles = options.maxFiles ?? MAX_PLUGIN_SCAN_FILES;
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH;
  const maxWalkEntries = options.maxWalkEntries ?? MAX_WALK_ENTRIES;

  const emptyWarnings: PluginWarnings = {
    hasNativeAddon: false,
    hasDoubleMount: (options.profileCordisMountCount ?? 0) > 1,
    shadowsCorePackages: [],
    overridesPresetOrProjection: false,
  };

  const resolvedRoot = path.resolve(pluginRootDir);
  if (!fs.existsSync(resolvedRoot)) {
    return {
      hits: [],
      warnings: emptyWarnings,
      filesScanned: 0,
      bytesScanned: 0,
      truncated: false,
    };
  }

  const hits: StaticScanHit[] = [];
  const dedupKeys = new Set<string>();
  const shadowedCorePackages = new Set<string>();
  let hasNativeAddon = false;
  let hasDoubleMount = (options.profileCordisMountCount ?? 0) > 1;
  let overridesPresetOrProjection = false;
  let filesScanned = 0;
  let bytesScanned = 0;
  let visitedEntries = 0;
  let truncated = false;

  const pushHit = (hit: StaticScanHit): void => {
    if (hits.length >= MAX_HITS_PER_PLUGIN) {
      return;
    }
    const key = `${hit.ruleId}|${hit.file}|${hit.line}|${hit.symbolOrPattern}`;
    if (dedupKeys.has(key)) {
      return;
    }
    dedupKeys.add(key);
    hits.push(hit);
  };

  const fileTreeRules = activeRules.filter((rule) => rule.targetKind === 'file-tree');
  const manifestRules = activeRules.filter((rule) => rule.targetKind === 'package-manifest');
  const sourceCodeRules = activeRules.filter((rule) => rule.targetKind === 'source-code');
  const cordisPatchRules = activeRules.filter((rule) => rule.targetKind === 'cordis-patch');
  const shadowingRule = manifestRules.find((rule) => rule.id === 'core-package-shadowing-risk');

  // Dedicated shallow scan of <plugin>/node_modules/@deepseek-ai/* for #13385 core shadowing
  const nestedShadows = scanNodeModulesForCoreShadowing(
    path.join(resolvedRoot, 'node_modules'),
    resolvedRoot,
  );
  for (const nested of nestedShadows) {
    shadowedCorePackages.add(nested.packageName);
    if (shadowingRule) {
      pushHit({
        ruleId: shadowingRule.id,
        severity: shadowingRule.severity,
        introducedInDsh: shadowingRule.introducedInDsh,
        symbolOrPattern: `node_modules.${nested.packageName}`,
        file: toPosixRelative(resolvedRoot, nested.entryPath),
        line: 1,
        snippet: sanitizeScanSnippet(`Nested core package detected: ${nested.packageName}`),
        upgradeGuideUrl: sanitizeHttpsUrl(shadowingRule.upgradeGuideUrl),
      });
    }
  }

  const walk = (dirPath: string, depth: number): void => {
    if (depth > maxDepth || truncated) {
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (truncated) {
        return;
      }
      visitedEntries += 1;
      if (visitedEntries > maxWalkEntries) {
        truncated = true;
        return;
      }
      if (SKIPPED_DIR_NAMES.has(entry.name)) {
        continue;
      }
      // Skip all symlinks immediately to prevent symlink-loop DoS and root escapes
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(dirPath, entry.name);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) {
        continue;
      }

      let safePath: string;
      try {
        safePath = assertPathWithinRoot(resolvedRoot, fullPath);
      } catch {
        continue;
      }

      if (lstat.isDirectory()) {
        walk(safePath, depth + 1);
        continue;
      }
      if (!lstat.isFile()) {
        continue;
      }

      if (filesScanned >= maxFiles) {
        truncated = true;
        return;
      }

      const relPosix = toPosixRelative(resolvedRoot, safePath);
      const lowerRel = relPosix.toLowerCase();
      const baseLower = path.posix.basename(lowerRel);

      // 1. Binary / file-tree native addon checks (never read binary .node contents)
      if (lowerRel.endsWith('.node') || baseLower === 'binding.gyp') {
        hasNativeAddon = true;
        for (const rule of fileTreeRules) {
          if (matchesAnyGlob(relPosix, rule.fileGlobs)) {
            pushHit({
              ruleId: rule.id,
              severity: rule.severity,
              introducedInDsh: rule.introducedInDsh,
              symbolOrPattern: lowerRel.endsWith('.node') ? '*.node' : 'binding.gyp',
              file: relPosix,
              line: 1,
              snippet: sanitizeScanSnippet(`Native addon file detected: ${relPosix}`),
              upgradeGuideUrl: sanitizeHttpsUrl(rule.upgradeGuideUrl),
            });
          }
        }
        if (lowerRel.endsWith('.node')) {
          filesScanned += 1;
          continue;
        }
      }

      const isRootPackageJson = relPosix === 'package.json';
      const isCordisPatch = baseLower === 'cordis.patch.yml';
      const isSkippedSourceFile = SKIPPED_SOURCE_FILE_RE.test(relPosix);
      const matchingSourceRules = isSkippedSourceFile
        ? []
        : sourceCodeRules.filter((rule) => matchesAnyGlob(relPosix, rule.fileGlobs));
      // Scope cordis-patch rules inside plugin packages strictly to cordis.patch.yml
      const matchingPatchRules = isCordisPatch ? cordisPatchRules : [];
      const matchingFileTreeTextRules = isRootPackageJson
        ? fileTreeRules.filter((rule) => matchesAnyGlob(relPosix, rule.fileGlobs))
        : [];
      const isSourceFile = !isSkippedSourceFile && /\.(?:js|mjs|cjs|ts|tsx)$/.test(lowerRel);

      if (
        !isRootPackageJson &&
        !isCordisPatch &&
        matchingSourceRules.length === 0 &&
        matchingPatchRules.length === 0 &&
        matchingFileTreeTextRules.length === 0 &&
        !isSourceFile
      ) {
        continue;
      }

      if (lstat.size > maxFileBytes) {
        continue;
      }
      if (bytesScanned + lstat.size > maxTotalBytes) {
        truncated = true;
        return;
      }

      const buffer = readBoundedFileBuffer(safePath, maxFileBytes);
      if (!buffer) {
        continue;
      }

      filesScanned += 1;
      bytesScanned += buffer.byteLength;

      // Skip binary files containing null bytes
      if (buffer.includes(0)) {
        continue;
      }
      const content = buffer.toString('utf8');

      // 2. Package manifest checks (strictly scoped by rule.manifestSections)
      if (isRootPackageJson) {
        for (const rule of manifestRules) {
          for (const hit of scanPackageManifestRule(
            content,
            relPosix,
            rule,
            shadowedCorePackages,
          )) {
            pushHit(hit);
          }
        }
        let parsedPkg: Record<string, unknown> | null = null;
        try {
          const parsedRaw: unknown = JSON.parse(content);
          if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)) {
            parsedPkg = parsedRaw as Record<string, unknown>;
            for (const shadowed of extractShadowedCorePackagesFromManifest(parsedPkg)) {
              shadowedCorePackages.add(shadowed);
            }
            if (parsedPkg.gypfile === true) {
              hasNativeAddon = true;
            }
          }
        } catch {
          // Ignore invalid package.json
        }
        for (const rule of matchingFileTreeTextRules) {
          if (rule.id === 'native-node-addon-detected') {
            if (parsedPkg) {
              for (const hit of scanPackageJsonForNativeAddon(content, parsedPkg, relPosix, rule)) {
                hasNativeAddon = true;
                pushHit(hit);
              }
            }
          } else {
            for (const hit of scanTextAgainstRule(content, relPosix, rule)) {
              if (rule.category === 'native-addon') {
                hasNativeAddon = true;
              }
              pushHit(hit);
            }
          }
        }
      }

      // 3. Cordis patch double-mount risk check
      if (isCordisPatch && inspectCordisPatchForDoubleMountRisk(content)) {
        hasDoubleMount = true;
      }

      const lexedSource = isSourceFile ? lexJsSourcePreservingLines(content) : null;
      const sourceScanContent = lexedSource ? lexedSource.commentStripped : content;

      // 4. Preset / Projection override warning check (bounded sliding window, comment-stripped)
      if (isSourceFile && !overridesPresetOrProjection) {
        for (const scanLine of sourceScanContent.split(/\r?\n/)) {
          if (lineMatchesSlidingWindow(scanLine, PRESET_OR_PROJECTION_OVERRIDE_RE)) {
            overridesPresetOrProjection = true;
            break;
          }
        }
      }

      // 5. Text-based source-code & cordis-patch breaking rules
      for (const rule of matchingSourceRules) {
        for (const hit of scanTextAgainstRule(
          sourceScanContent,
          relPosix,
          rule,
          content,
          lexedSource?.codeOnly,
        )) {
          if (rule.category === 'native-addon') {
            hasNativeAddon = true;
          }
          pushHit(hit);
        }
      }
      for (const rule of matchingPatchRules) {
        for (const hit of scanTextAgainstRule(content, relPosix, rule)) {
          if (rule.category === 'native-addon') {
            hasNativeAddon = true;
          }
          pushHit(hit);
        }
      }
    }
  };

  walk(resolvedRoot, 0);

  return {
    hits,
    warnings: {
      hasNativeAddon,
      hasDoubleMount,
      shadowsCorePackages: [...shadowedCorePackages].sort(),
      overridesPresetOrProjection,
    },
    filesScanned,
    bytesScanned,
    truncated,
  };
}
