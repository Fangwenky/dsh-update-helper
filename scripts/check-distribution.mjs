import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parseDocument } from 'yaml';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');

const errors = [];

function fail(message) {
  errors.push(message);
}

function collectExportTargets(value, out) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      collectExportTargets(child, out);
    }
  }
}

function walkFiles(dir, result = []) {
  if (!fs.existsSync(dir)) {
    return result;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, result);
    } else if (entry.isFile()) {
      result.push(full);
    }
  }
  return result;
}

/**
 * Strips `var(--token-name, <fallback>)` expressions using balanced parenthesis matching
 * so fallback color literals inside CSS custom properties are allowed, while any raw
 * color literals outside `var(--..., ...)` remain exposed to static scanning.
 */
function stripCssVarCalls(input) {
  let out = '';
  let i = 0;
  while (i < input.length) {
    const rest = input.slice(i);
    const match = /^var\(\s*--[a-zA-Z0-9_-]+/.exec(rest);
    if (!match) {
      out += input[i];
      i += 1;
      continue;
    }
    let depth = 1;
    let j = i + 4; // right after 'var('
    while (j < input.length && depth > 0) {
      const ch = input[j];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      j += 1;
    }
    // Preserve newline count so line numbers remain accurate.
    const segment = input.slice(i, j);
    out += segment.replace(/[^\n]/g, ' ');
    i = j;
  }
  return out;
}

/**
 * Strips JS/CSS comments while preserving newline counts and leaving URLs intact.
 */
function stripCommentsPreserveLines(input) {
  return input
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (_m, prefix) => `${prefix}`);
}

function checkPackageTargets() {
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

  const requiredTargets = [];
  if (typeof pkg.main === 'string') requiredTargets.push(['main', pkg.main]);
  if (typeof pkg.types === 'string') requiredTargets.push(['types', pkg.types]);
  if (pkg.bin && typeof pkg.bin === 'object') {
    for (const [binName, binTarget] of Object.entries(pkg.bin)) {
      if (typeof binTarget === 'string') {
        requiredTargets.push([`bin.${binName}`, binTarget]);
      }
    }
  }
  if (pkg.dsh?.bundle?.patch) {
    requiredTargets.push(['dsh.bundle.patch', pkg.dsh.bundle.patch]);
  }
  if (pkg.exports && typeof pkg.exports === 'object') {
    const exportPaths = [];
    collectExportTargets(pkg.exports, exportPaths);
    for (const target of exportPaths) {
      requiredTargets.push(['exports', target]);
    }
  }

  for (const [field, relTarget] of requiredTargets) {
    const absTarget = path.resolve(rootDir, relTarget);
    if (!fs.existsSync(absTarget)) {
      fail(`package.json ${field} target does not exist on disk: ${relTarget}`);
    }
  }
}

function checkClientBundle() {
  const clientBundlePath = path.join(rootDir, 'lib', 'client.js');
  if (!fs.existsSync(clientBundlePath)) {
    fail('Missing built client bundle: lib/client.js');
    return;
  }

  const content = fs.readFileSync(clientBundlePath, 'utf8');
  if (!content.includes('window.__ModuleLoader__.load')) {
    fail('lib/client.js must register through window.__ModuleLoader__.load');
  }
  if (!content.includes("'dsh-update-helper'") && !content.includes('"dsh-update-helper"')) {
    fail("lib/client.js must declare plugin id 'dsh-update-helper'");
  }

  try {
    new vm.Script(content, { filename: 'lib/client.js' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(`lib/client.js failed classic-script parse (bare ESM syntax leak): ${message}`);
  }

  const bareEsmRe =
    /^\s*(?:import\s+(?:[\w*{}\s,]+\s+from\s+)?['"]|export\s+(?:default|const|let|var|function|class|type|interface|\{|\*))/m;
  if (bareEsmRe.test(content)) {
    fail('lib/client.js contains bare ESM import/export syntax');
  }
}

function checkCliShebang() {
  const cliBinPath = path.join(rootDir, 'lib', 'cli', 'bin.js');
  if (!fs.existsSync(cliBinPath)) {
    fail('Missing built CLI entrypoint: lib/cli/bin.js');
    return;
  }
  const firstLine = fs.readFileSync(cliBinPath, 'utf8').split(/\r?\n/, 1)[0];
  if (firstLine !== '#!/usr/bin/env node') {
    fail(`lib/cli/bin.js must start with '#!/usr/bin/env node', got: ${JSON.stringify(firstLine)}`);
  }
}

function checkNoNativeBinaries() {
  const allFiles = walkFiles(rootDir);
  for (const file of allFiles) {
    if (file.endsWith('.node')) {
      fail(
        `Forbidden native binary (.node) detected in package tree: ${path.relative(rootDir, file)}`,
      );
    }
  }
}

function checkClientSourceSafety() {
  const clientDir = path.join(rootDir, 'src', 'client');
  if (!fs.existsSync(clientDir)) {
    fail('Missing src/client directory');
    return;
  }

  const clientFiles = walkFiles(clientDir).filter((file) => /\.(?:tsx?|jsx?|css)$/.test(file));
  const hexColorRe =
    /(?<![a-zA-Z0-9_-])#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F])/g;
  const funcColorRe = /\b(?:rgba?|hsla?)\s*\(/gi;

  for (const file of clientFiles) {
    const rel = path.relative(rootDir, file);
    const raw = fs.readFileSync(file, 'utf8');

    if (raw.includes('dangerouslySetInnerHTML')) {
      fail(`Forbidden dangerouslySetInnerHTML found in ${rel}`);
    }

    // Remove comments, URLs (to avoid false positives on #anchors), and CSS var(--..., fallback) calls.
    const withoutComments = stripCommentsPreserveLines(raw);
    const withoutUrls = withoutComments.replace(/https?:\/\/[^\s'"`)]+/g, (m) =>
      m.replace(/[^\n]/g, ' '),
    );
    const cleaned = stripCssVarCalls(withoutUrls);
    const lines = cleaned.split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? '';
      const hexMatches = line.match(hexColorRe);
      if (hexMatches) {
        fail(
          `Hardcoded hex color literal (${hexMatches.join(', ')}) outside CSS var() fallback in ${rel}:${idx + 1}`,
        );
      }
      const funcMatches = line.match(funcColorRe);
      if (funcMatches) {
        fail(
          `Hardcoded color function (${funcMatches.join(', ')}) outside CSS var() fallback in ${rel}:${idx + 1}`,
        );
      }
    }
  }
}

function checkCordisPatch() {
  const patchPath = path.join(rootDir, 'cordis.patch.yml');
  if (!fs.existsSync(patchPath)) {
    fail('Missing cordis.patch.yml');
    return;
  }
  const raw = fs.readFileSync(patchPath, 'utf8');
  const doc = parseDocument(raw, {
    customTags: [
      {
        tag: 'tag:yaml.org,2002:js',
        resolve(str) {
          return str;
        },
      },
    ],
  });
  if (doc.errors.length > 0) {
    fail(`cordis.patch.yml failed YAML parsing: ${doc.errors.map((e) => e.message).join('; ')}`);
    return;
  }

  const parsed = doc.toJSON();
  if (!Array.isArray(parsed) || parsed.length === 0) {
    fail('cordis.patch.yml must be a non-empty YAML sequence');
    return;
  }

  const insertEntries = parsed.flatMap((op) =>
    op && typeof op === 'object' && Array.isArray(op.insert) ? op.insert : [],
  );
  const entry = insertEntries.find(
    (item) => item && typeof item === 'object' && item.id === 'dsh-update-helper',
  );
  if (!entry) {
    fail("cordis.patch.yml must contain an insert entry with id: 'dsh-update-helper'");
    return;
  }
  if (entry.name !== 'dsh-update-helper') {
    fail("cordis.patch.yml entry must declare name: 'dsh-update-helper'");
  }
  if (typeof entry.disabled !== 'string') {
    fail('cordis.patch.yml entry must define a !!js disabled anti-double-mount guard');
    return;
  }

  const expr = entry.disabled;
  const idIdx = expr.indexOf("e.options.id !== 'dsh-update-helper'");
  const nameIdx = expr.indexOf("e.options.name === 'dsh-update-helper'");
  const disabledIdx = expr.lastIndexOf('!e.disabled');

  if (idIdx === -1 || nameIdx === -1 || disabledIdx === -1) {
    fail('cordis.patch.yml disabled guard must check id, name, and !e.disabled');
    return;
  }
  if (!(disabledIdx > idIdx && disabledIdx > nameIdx)) {
    fail(
      'cordis.patch.yml disabled guard MUST place !e.disabled LAST to prevent Entry.disabled getter recursion',
    );
  }
}

function checkBreakingRulesFile() {
  const rulesPath = path.join(rootDir, 'data', 'breaking-rules.json');
  if (!fs.existsSync(rulesPath)) {
    fail('Missing data/breaking-rules.json');
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
    if (!Array.isArray(parsed.rules) || parsed.rules.length < 10) {
      fail('data/breaking-rules.json must contain at least 10 breaking rules');
    }
  } catch (error) {
    fail(
      `data/breaking-rules.json is invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

checkPackageTargets();
checkClientBundle();
checkCliShebang();
checkNoNativeBinaries();
checkClientSourceSafety();
checkCordisPatch();
checkBreakingRulesFile();

if (errors.length > 0) {
  console.error('[check-distribution] FAILED with errors:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  '[check-distribution] All distribution, manifest, classic-script, and UI safety gates passed.',
);
