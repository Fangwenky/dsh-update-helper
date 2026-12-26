#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CLI_EXIT_CODES } from '../core/types.js';

/**
 * Stage 0 placeholder CLI entrypoint.
 * Stage 1 Lane C replaces this with the full offline rescue & upgrade CLI.
 */
export function main(argv: readonly string[] = process.argv.slice(2)): number {
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write('dsh-update-helper 0.1.0\n');
    return CLI_EXIT_CODES.OK;
  }
  process.stdout.write('dsh-update-helper CLI (Stage 0 contract freeze placeholder)\n');
  return CLI_EXIT_CODES.OK;
}

/**
 * Determines whether the CLI module is being executed directly (including via global/npx symlinks).
 */
export function isDirectCliExecution(
  argv1: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url,
): boolean {
  if (typeof argv1 !== 'string' || argv1.length === 0) {
    return false;
  }
  try {
    const invokedRealpath = fs.realpathSync(argv1);
    const currentFile = fileURLToPath(moduleUrl);
    let currentRealpath: string;
    try {
      currentRealpath = fs.realpathSync(currentFile);
    } catch {
      currentRealpath = currentFile;
    }
    if (process.platform === 'win32') {
      return invokedRealpath.toLowerCase() === currentRealpath.toLowerCase();
    }
    return invokedRealpath === currentRealpath;
  } catch {
    return false;
  }
}

if (isDirectCliExecution()) {
  process.exitCode = main();
}
