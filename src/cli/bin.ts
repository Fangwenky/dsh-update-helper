#!/usr/bin/env node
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

const isDirectExecution = typeof process.argv[1] === 'string' && process.argv[1].endsWith('bin.js');
if (isDirectExecution) {
  process.exitCode = main();
}
