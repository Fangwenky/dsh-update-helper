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

export const MAX_SCAN_FILE_BYTES = 512 * 1024; // 512 KiB per file
export const MAX_PLUGIN_SCAN_BYTES = 4 * 1024 * 1024; // 4 MiB total per plugin
export const MAX_PLUGIN_SCAN_FILES = 500;
export const MAX_SCAN_DEPTH = 12;
export const MAX_SNIPPET_LENGTH = 160;
const MAX_HITS_PER_PLUGIN = 50;

const SKIPPED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'coverage',
  '.cache',
  '.turbo',
  '.next',
]);

const CORE_SHADOW_PACKAGE_RE =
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

/**
 * Loads and validates `data/breaking-rules.json` (or an injected rules file path).
 */
export function loadBreakingRuleset(rulesPath: string = BUILTIN_RULES_PATH): BreakingRuleset {
  const raw = JSON.parse(fs.readFileSync(rulesPath, 'utf8')) as unknown;
  if (!raw || typeof raw !== 'object') {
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
      // Preserve key wrapper groups for key=value redaction pattern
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

function getLineInfoAtOffset(
  content: string,
  offset: number,
): { readonly line: number; readonly lineText: string } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1;
      lineStart = i + 1;
    }
  }
  let lineEnd = content.indexOf('\n', lineStart);
  if (lineEnd === -1) {
    lineEnd = content.length;
  }
  return {
    line,
    lineText: content.slice(lineStart, lineEnd),
  };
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

function scanTextAgainstRule(
  content: string,
  relFile: string,
  rule: BreakingRule,
): StaticScanHit[] {
  const hits: StaticScanHit[] = [];
  for (const pattern of rule.patterns) {
    const flags = pattern.flags?.includes('g') ? pattern.flags : `${pattern.flags ?? ''}g`;
    const regex = new RegExp(pattern.regex, flags);
    let match: RegExpExecArray | null = regex.exec(content);
    let matchCount = 0;
    while (match !== null && matchCount < 20) {
      matchCount += 1;
      const loc = getLineInfoAtOffset(content, match.index);
      hits.push({
        ruleId: rule.id,
        severity: rule.severity,
        introducedInDsh: rule.introducedInDsh,
        symbolOrPattern: pattern.symbolOrPattern,
        file: relFile,
        line: loc.line,
        snippet: sanitizeScanSnippet(loc.lineText),
        upgradeGuideUrl: sanitizeHttpsUrl(rule.upgradeGuideUrl),
      });
      if (match[0].length === 0) {
        regex.lastIndex += 1;
      }
      match = regex.exec(content);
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

  if (!fs.existsSync(safePath)) {
    return [];
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(safePath);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.size > MAX_SCAN_FILE_BYTES) {
    return [];
  }

  let content: string;
  try {
    content = fs.readFileSync(safePath, 'utf8');
  } catch {
    return [];
  }

  const relFile = toPosixRelative(rootDir, safePath);
  const hits: StaticScanHit[] = [];
  for (const rule of patchRules) {
    hits.push(...scanTextAgainstRule(content, relFile, rule));
  }
  return hits;
}

/**
 * Performs read-only Tier 2 static scanning of an installed plugin directory.
 * - Strictly enforces `assertPathWithinRoot`, skipping symlinks escaping root
 * - Skips nested `node_modules` and enforces file/total byte limits to prevent DoS
 * - Strictly honors `rule.manifestSections` so `core-package-shadowing-risk` NEVER flags `peerDependencies`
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
  const textRules = activeRules.filter(
    (rule) => rule.targetKind === 'source-code' || rule.targetKind === 'cordis-patch',
  );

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
      if (SKIPPED_DIR_NAMES.has(entry.name)) {
        continue;
      }

      const fullPath = path.join(dirPath, entry.name);
      let safePath: string;
      try {
        safePath = assertPathWithinRoot(resolvedRoot, fullPath);
      } catch {
        // Symlink or traversal escaping plugin root: skip safely.
        continue;
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(safePath);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        walk(safePath, depth + 1);
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }

      if (filesScanned >= maxFiles) {
        truncated = true;
        return;
      }

      const relPosix = toPosixRelative(resolvedRoot, safePath);
      const lowerRel = relPosix.toLowerCase();

      // 1. Binary / file-tree native addon checks (never read binary .node contents)
      if (lowerRel.endsWith('.node') || path.posix.basename(lowerRel) === 'binding.gyp') {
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
      const isCordisPatch = path.posix.basename(lowerRel) === 'cordis.patch.yml';
      const matchingTextRules = textRules.filter((rule) =>
        matchesAnyGlob(relPosix, rule.fileGlobs),
      );
      const matchingFileTreeTextRules = isRootPackageJson
        ? fileTreeRules.filter((rule) => matchesAnyGlob(relPosix, rule.fileGlobs))
        : [];
      const isSourceFile = /\.(?:js|mjs|cjs|ts|tsx)$/.test(lowerRel);

      if (
        !isRootPackageJson &&
        !isCordisPatch &&
        matchingTextRules.length === 0 &&
        matchingFileTreeTextRules.length === 0 &&
        !isSourceFile
      ) {
        continue;
      }

      if (stat.size > maxFileBytes) {
        continue;
      }
      if (bytesScanned + stat.size > maxTotalBytes) {
        truncated = true;
        return;
      }

      let buffer: Buffer;
      try {
        buffer = fs.readFileSync(safePath);
      } catch {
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
        // Also collect core shadowing warnings even if activeRules was customized
        try {
          const parsedPkg = JSON.parse(content) as Record<string, unknown>;
          for (const section of ['dependencies', 'optionalDependencies', 'bundledDependencies']) {
            for (const dep of extractManifestSectionPackages(parsedPkg, section)) {
              if (CORE_SHADOW_PACKAGE_RE.test(dep.name)) {
                shadowedCorePackages.add(dep.name);
              }
            }
          }
          if (parsedPkg.gypfile === true) {
            hasNativeAddon = true;
          }
        } catch {
          // Ignore invalid package.json
        }
        for (const rule of matchingFileTreeTextRules) {
          for (const hit of scanTextAgainstRule(content, relPosix, rule)) {
            hasNativeAddon = true;
            pushHit(hit);
          }
        }
      }

      // 3. Cordis patch double-mount risk check
      if (isCordisPatch && inspectCordisPatchForDoubleMountRisk(content)) {
        hasDoubleMount = true;
      }

      // 4. Preset / Projection override warning check
      if (isSourceFile && PRESET_OR_PROJECTION_OVERRIDE_RE.test(content)) {
        overridesPresetOrProjection = true;
      }

      // 5. Text-based source-code & cordis-patch breaking rules
      for (const rule of matchingTextRules) {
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
