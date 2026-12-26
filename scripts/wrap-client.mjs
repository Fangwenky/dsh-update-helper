import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');
const entryFile = path.join(rootDir, 'src', 'client', 'index.tsx');
const outFile = path.join(rootDir, 'lib', 'client.js');

const BARE_ESM_RE =
  /^\s*(?:import\s+(?:[\w*{}\s,]+\s+from\s+)?['"]|export\s+(?:default|const|let|var|function|class|type|interface|\{|\*))/m;

async function main() {
  if (!fs.existsSync(entryFile)) {
    throw new Error(`Client entry file not found: ${entryFile}`);
  }

  const result = await build({
    entryPoints: [entryFile],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: ['es2022'],
    jsx: 'transform',
    external: ['react'],
    legalComments: 'none',
    logLevel: 'silent',
  });

  const output = result.outputFiles?.[0];
  if (!output) {
    throw new Error('esbuild produced no output for client bundle');
  }

  const cjsBody = output.text.trimEnd();
  const wrapped = [
    '/* dsh-update-helper client bundle — wrapped for DSH classic <script> ModuleLoader */',
    '(() => {',
    "  if (typeof window === 'undefined' || !window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== 'function') {",
    '    return;',
    '  }',
    '  window.__ModuleLoader__.load({',
    "    id: 'dsh-update-helper',",
    '    factory: (require) => {',
    "      'use strict';",
    '      const module = { exports: {} };',
    '      const exports = module.exports;',
    cjsBody,
    '      return module.exports;',
    '    },',
    '  });',
    '})();',
    '',
  ].join('\n');

  // Mandatory static assertion #1: V8 classic-script syntax check (rejects any ESM import/export).
  try {
    new vm.Script(wrapped, { filename: 'lib/client.js' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Wrapped lib/client.js is not a valid classic script (ESM leak?): ${message}`);
  }

  // Mandatory static assertion #2: Explicit regex guard against bare ESM syntax.
  if (BARE_ESM_RE.test(wrapped)) {
    throw new Error('Wrapped lib/client.js contains forbidden bare ESM import/export syntax.');
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, wrapped, 'utf8');
  console.log(
    `[wrap-client] Built classic script bundle: ${path.relative(rootDir, outFile)} (${Buffer.byteLength(wrapped, 'utf8')} bytes)`,
  );
}

main().catch((error) => {
  console.error(`[wrap-client] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
