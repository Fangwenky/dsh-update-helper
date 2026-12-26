import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');
const cliBinPath = path.join(rootDir, 'lib', 'cli', 'bin.js');
const SHEBANG = '#!/usr/bin/env node';

if (!fs.existsSync(cliBinPath)) {
  console.error(`[postbuild-cli] FAILED: CLI entrypoint missing at ${cliBinPath}`);
  process.exit(1);
}

const raw = fs.readFileSync(cliBinPath, 'utf8').replace(/\r\n/g, '\n');
if (!raw.startsWith(`${SHEBANG}\n`)) {
  const withoutDuplicate = raw.startsWith('#!') ? raw.slice(raw.indexOf('\n') + 1) : raw;
  fs.writeFileSync(cliBinPath, `${SHEBANG}\n${withoutDuplicate}`, 'utf8');
}

if (process.platform !== 'win32') {
  fs.chmodSync(cliBinPath, 0o755);
}

console.log(
  `[postbuild-cli] Verified executable CLI entrypoint: ${path.relative(rootDir, cliBinPath)}`,
);
