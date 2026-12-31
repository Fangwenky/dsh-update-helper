import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { parseDocument } from 'yaml';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');

class YamlJsExpression {
  constructor(expr) {
    this.__dshJsTag = true;
    this.expr = expr;
  }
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

function isIdentCharCode(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 45
  );
}

function isWhitespaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

/**
 * Strictly O(N) linear scanner that strips balanced `var(--token-name, <fallback>)` expressions
 * so fallback color literals inside CSS custom properties are allowed, while any raw color
 * literals outside `var(--..., ...)` — or inside unclosed/statement-crossing `var(` calls —
 * remain exposed to static scanning.
 */
export function stripCssVarCalls(input) {
  const len = input.length;
  const stack = [];
  const spans = [];
  let i = 0;

  while (i < len) {
    const ch = input[i];

    if (
      ch === 'v' &&
      input.startsWith('var(', i) &&
      (i === 0 || !isIdentCharCode(input.charCodeAt(i - 1)))
    ) {
      let k = i + 4;
      while (k < len && isWhitespaceCode(input.charCodeAt(k))) {
        k += 1;
      }
      if (
        k + 2 < len &&
        input[k] === '-' &&
        input[k + 1] === '-' &&
        isIdentCharCode(input.charCodeAt(k + 2))
      ) {
        stack.push({ isVar: true, start: i });
        i += 4;
        continue;
      }
    }

    if (stack.length > 0) {
      if (ch === ';' || ch === '{' || ch === '}') {
        // Unclosed var( crossed a CSS statement or block boundary: abort open frames.
        stack.length = 0;
      } else if (ch === '(') {
        stack.push({ isVar: false, start: i });
      } else if (ch === ')') {
        const frame = stack.pop();
        if (frame?.isVar) {
          while (spans.length > 0 && spans[spans.length - 1][0] >= frame.start) {
            spans.pop();
          }
          spans.push([frame.start, i + 1]);
        }
      }
    }

    i += 1;
  }

  if (spans.length === 0) {
    return input;
  }

  const chunks = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start > cursor) {
      chunks.push(input.slice(cursor, start));
    }
    chunks.push(input.slice(start, end).replace(/[^\n]/g, ' '));
    cursor = end;
  }
  if (cursor < len) {
    chunks.push(input.slice(cursor));
  }
  return chunks.join('');
}

/**
 * Strips JS/CSS comments while preserving newline counts and leaving URLs intact.
 */
function stripCommentsPreserveLines(input) {
  return input
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (_m, prefix) => `${prefix}`);
}

/**
 * Scans client source text for forbidden `dangerouslySetInnerHTML` and hardcoded colors
 * outside balanced CSS `var(--..., fallback)` expressions.
 */
export function scanClientSourceSafety(raw, rel = '<memory>') {
  const findings = [];
  const hexColorRe =
    /(?<![a-zA-Z0-9_-])#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F])/g;
  const funcColorRe = /\b(?:rgba?|hsla?)\s*\(/gi;

  if (raw.includes('dangerouslySetInnerHTML')) {
    findings.push(`Forbidden dangerouslySetInnerHTML found in ${rel}`);
  }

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
      findings.push(
        `Hardcoded hex color literal (${hexMatches.join(', ')}) outside CSS var() fallback in ${rel}:${idx + 1}`,
      );
    }
    const funcMatches = line.match(funcColorRe);
    if (funcMatches) {
      findings.push(
        `Hardcoded color function (${funcMatches.join(', ')}) outside CSS var() fallback in ${rel}:${idx + 1}`,
      );
    }
  }

  return findings;
}

/**
 * Validates `cordis.patch.yml` contents, enforcing the `!!js` YAML tag, valid JS expression syntax,
 * and anti-double-mount guard ordering (`!e.disabled` placed last).
 */
export function validateCordisPatchContent(raw) {
  const patchErrors = [];
  const doc = parseDocument(raw, {
    customTags: [
      {
        tag: 'tag:yaml.org,2002:js',
        resolve(str) {
          return new YamlJsExpression(str);
        },
      },
    ],
  });
  if (doc.errors.length > 0) {
    patchErrors.push(
      `cordis.patch.yml failed YAML parsing: ${doc.errors.map((e) => e.message).join('; ')}`,
    );
    return patchErrors;
  }

  const parsed = doc.toJS();
  if (!Array.isArray(parsed) || parsed.length === 0) {
    patchErrors.push('cordis.patch.yml must be a non-empty YAML sequence');
    return patchErrors;
  }

  const insertEntries = parsed.flatMap((op) =>
    op && typeof op === 'object' && Array.isArray(op.insert) ? op.insert : [],
  );
  const entry = insertEntries.find(
    (item) => item && typeof item === 'object' && item.id === 'dsh-update-helper',
  );
  if (!entry) {
    patchErrors.push("cordis.patch.yml must contain an insert entry with id: 'dsh-update-helper'");
    return patchErrors;
  }
  if (entry.name !== 'dsh-update-helper') {
    patchErrors.push("cordis.patch.yml entry must declare name: 'dsh-update-helper'");
  }
  if (
    !(entry.disabled instanceof YamlJsExpression) ||
    !entry.disabled.__dshJsTag ||
    typeof entry.disabled.expr !== 'string' ||
    entry.disabled.expr.trim().length === 0
  ) {
    patchErrors.push(
      'cordis.patch.yml entry must define a !!js tagged disabled anti-double-mount guard (plain strings evaluate truthy in Cordis)',
    );
    return patchErrors;
  }

  const expr = entry.disabled.expr;
  try {
    new vm.Script(`(${expr})`, { filename: 'cordis.patch.yml#disabled' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    patchErrors.push(`cordis.patch.yml !!js disabled guard has invalid JS syntax: ${message}`);
    return patchErrors;
  }

  const idIdx = expr.indexOf("e.options.id !== 'dsh-update-helper'");
  const nameIdx = expr.indexOf("e.options.name === 'dsh-update-helper'");
  const disabledIdx = expr.lastIndexOf('!e.disabled');

  if (idIdx === -1 || nameIdx === -1 || disabledIdx === -1) {
    patchErrors.push('cordis.patch.yml disabled guard must check id, name, and !e.disabled');
    return patchErrors;
  }
  if (!(disabledIdx > idIdx && disabledIdx > nameIdx)) {
    patchErrors.push(
      'cordis.patch.yml disabled guard MUST place !e.disabled LAST to prevent Entry.disabled getter recursion',
    );
  }
  return patchErrors;
}

/**
 * Validates Cordis v4 `inject` exports on built host and client bundles to ensure the plugin
 * never regresses to unsupported `{ optional: [...] }` objects that stall Cordis on
 * "Waiting for dependencies".
 */
export function validateCordisInjectContracts(hostModule, clientModule) {
  const injectErrors = [];

  if (!hostModule || typeof hostModule !== 'object') {
    injectErrors.push('lib/host/index.js did not evaluate to a valid module object');
  } else {
    if (!Array.isArray(hostModule.inject) || hostModule.inject.length !== 0) {
      injectErrors.push(
        `lib/host/index.js export 'inject' MUST be an empty array [] (never { optional: [...] }), got: ${JSON.stringify(hostModule.inject)}`,
      );
    }
    const defaultHostInject = hostModule.default?.inject;
    if (!Array.isArray(defaultHostInject) || defaultHostInject.length !== 0) {
      injectErrors.push(
        `lib/host/index.js default.inject MUST be an empty array [], got: ${JSON.stringify(defaultHostInject)}`,
      );
    }
  }

  if (!clientModule || typeof clientModule !== 'object') {
    injectErrors.push('lib/client.js did not evaluate to a valid module object');
  } else {
    const isValidClientInject = (value) =>
      Array.isArray(value) &&
      value.includes('slots') &&
      value.every((entry) => typeof entry === 'string' && entry.length > 0);

    if (!isValidClientInject(clientModule.inject)) {
      injectErrors.push(
        `lib/client.js export 'inject' MUST be a non-empty string array containing 'slots' (never { optional: [...] }), got: ${JSON.stringify(clientModule.inject)}`,
      );
    }
    const defaultClientInject = clientModule.default?.inject;
    if (!isValidClientInject(defaultClientInject)) {
      injectErrors.push(
        `lib/client.js default.inject MUST be a non-empty string array containing 'slots', got: ${JSON.stringify(defaultClientInject)}`,
      );
    }
  }

  return injectErrors;
}

/**
 * Validates normalized `package.json` metadata (`repository.url` and `bin['dsh-update-helper']`)
 * so `npm pkg fix` warnings never regress on publish.
 */
export function validatePackageMetadata(pkg) {
  const metadataErrors = [];
  const repoUrl = pkg?.repository?.url;
  if (typeof repoUrl !== 'string' || !repoUrl.startsWith('git+https://')) {
    metadataErrors.push(
      `package.json repository.url must start with 'git+https://' (npm pkg fix normalization), got: ${JSON.stringify(repoUrl)}`,
    );
  }
  const binTarget = pkg?.bin?.['dsh-update-helper'];
  if (typeof binTarget !== 'string' || binTarget.length === 0 || binTarget.startsWith('./')) {
    metadataErrors.push(
      `package.json bin['dsh-update-helper'] must be a normalized path without './' prefix (npm pkg fix normalization), got: ${JSON.stringify(binTarget)}`,
    );
  }
  return metadataErrors;
}

/**
 * Validates that `CLI_VERSION` in `src/cli/formatters.ts` (and built `lib/cli/formatters.js`
 * when provided) matches `package.json`'s `version` exactly.
 */
export function validateCliVersionSync(pkgVersion, formatterSource, builtCliVersion) {
  const versionErrors = [];
  if (typeof pkgVersion !== 'string' || pkgVersion.length === 0) {
    versionErrors.push('package.json version must be a non-empty string');
    return versionErrors;
  }

  const match = /\bexport\s+const\s+CLI_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(formatterSource);
  if (!match) {
    versionErrors.push('Unable to locate exported CLI_VERSION constant in src/cli/formatters.ts');
  } else if (match[1] !== pkgVersion) {
    versionErrors.push(
      `src/cli/formatters.ts CLI_VERSION (${match[1]}) does not match package.json version (${pkgVersion})`,
    );
  }

  if (builtCliVersion !== undefined && builtCliVersion !== pkgVersion) {
    versionErrors.push(
      `lib/cli/formatters.js CLI_VERSION (${String(builtCliVersion)}) does not match package.json version (${pkgVersion})`,
    );
  }

  return versionErrors;
}

async function runAllChecks() {
  const errors = [];
  const fail = (message) => {
    errors.push(message);
  };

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

    for (const metadataError of validatePackageMetadata(pkg)) {
      fail(metadataError);
    }
  }

  async function checkCliVersionSync() {
    const pkgPath = path.join(rootDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const formattersSrcPath = path.join(rootDir, 'src', 'cli', 'formatters.ts');
    if (!fs.existsSync(formattersSrcPath)) {
      fail('Missing CLI formatters source: src/cli/formatters.ts');
      return;
    }
    const formatterSource = fs.readFileSync(formattersSrcPath, 'utf8');

    const builtFormattersPath = path.join(rootDir, 'lib', 'cli', 'formatters.js');
    let builtCliVersion;
    if (!fs.existsSync(builtFormattersPath)) {
      fail('Missing built CLI formatters module: lib/cli/formatters.js');
    } else {
      try {
        const formattersMod = await import(
          `${pathToFileURL(builtFormattersPath).href}?dist-check=${Date.now()}`
        );
        if (
          typeof formattersMod.CLI_VERSION !== 'string' ||
          formattersMod.CLI_VERSION.length === 0
        ) {
          fail(
            `Built lib/cli/formatters.js must export a non-empty string CLI_VERSION, got: ${typeof formattersMod.CLI_VERSION}`,
          );
        } else {
          builtCliVersion = formattersMod.CLI_VERSION;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        fail(`Failed to import built lib/cli/formatters.js for CLI_VERSION check: ${message}`);
      }
    }

    for (const versionError of validateCliVersionSync(
      pkg.version,
      formatterSource,
      builtCliVersion,
    )) {
      fail(versionError);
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
    if (!/factory:\s*\(require\)\s*=>\s*\{\r?\n\s*'use strict';/.test(content)) {
      fail("lib/client.js factory must start with explicit 'use strict'; directive");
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
      fail(
        `lib/cli/bin.js must start with '#!/usr/bin/env node', got: ${JSON.stringify(firstLine)}`,
      );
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
    for (const file of clientFiles) {
      const rel = path.relative(rootDir, file);
      const raw = fs.readFileSync(file, 'utf8');
      for (const finding of scanClientSourceSafety(raw, rel)) {
        fail(finding);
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
    for (const patchError of validateCordisPatchContent(raw)) {
      fail(patchError);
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

  async function checkCordisInjectExports() {
    const hostEntryPath = path.join(rootDir, 'lib', 'host', 'index.js');
    const clientBundlePath = path.join(rootDir, 'lib', 'client.js');
    if (!fs.existsSync(hostEntryPath) || !fs.existsSync(clientBundlePath)) {
      return;
    }

    let hostModule;
    try {
      hostModule = await import(`${pathToFileURL(hostEntryPath).href}?dist-check=${Date.now()}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(`Failed to import built lib/host/index.js for inject verification: ${message}`);
      return;
    }

    let clientModule;
    try {
      const clientCode = fs.readFileSync(clientBundlePath, 'utf8');
      const reactStub = {
        createElement: () => null,
        Fragment: Symbol.for('react.fragment'),
        useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
        useEffect: () => {},
        useMemo: (factory) => factory(),
        useCallback: (fn) => fn,
        useRef: (initial) => ({ current: initial }),
      };
      const sandbox = {
        URL,
        URLSearchParams,
        console,
        window: {
          __ModuleLoader__: {
            load(entry) {
              clientModule = entry.factory((depId) => {
                if (depId === 'react') {
                  return reactStub;
                }
                throw new Error(`Unexpected runtime require() in lib/client.js: ${depId}`);
              });
            },
          },
        },
      };
      vm.runInNewContext(clientCode, sandbox);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(`Failed to evaluate built lib/client.js for inject verification: ${message}`);
      return;
    }

    for (const injectError of validateCordisInjectContracts(hostModule, clientModule)) {
      fail(injectError);
    }
  }

  checkPackageTargets();
  await checkCliVersionSync();
  checkClientBundle();
  checkCliShebang();
  checkNoNativeBinaries();
  checkClientSourceSafety();
  checkCordisPatch();
  checkBreakingRulesFile();
  await checkCordisInjectExports();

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
}

function isDirectScriptExecution() {
  const argv1 = process.argv[1];
  if (typeof argv1 !== 'string' || argv1.length === 0) {
    return false;
  }
  try {
    const invoked = fs.realpathSync(argv1);
    const current = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? invoked.toLowerCase() === current.toLowerCase()
      : invoked === current;
  } catch {
    return false;
  }
}

if (isDirectScriptExecution()) {
  runAllChecks().catch((error) => {
    console.error(
      `[check-distribution] FAILED unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
