#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CLI_EXIT_CODES, type CliExitCode } from '../core/types.js';
import { createDefaultCliDependencies, resolveCliBinPath } from './bootstrap.js';
import { type CliDependencies, runCli } from './commands.js';

export {
  type DefaultCliDependenciesOptions,
  createDefaultCliDependencies,
  resolveCliBinPath,
} from './bootstrap.js';
export { type CliDependencies, type CliOutputStream, type CliStreams, runCli } from './commands.js';
export * from './formatters.js';
export * from './rescueScripts.js';

/**
 * Main CLI entrypoint supporting dependency injection and automatic Stage 2 bootstrap wiring.
 * When `deps` is omitted or omits `'preflight'` / `'tx'`, missing services are lazily filled from
 * `createDefaultCliDependencies()`, while explicit degraded-mode injection
 * (`{ preflight: undefined, tx: undefined }`) is strictly preserved.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  deps?: CliDependencies,
): Promise<CliExitCode> {
  let resolvedDeps: CliDependencies;
  if (deps === undefined) {
    resolvedDeps = createDefaultCliDependencies();
  } else {
    const hasPreflight = 'preflight' in deps;
    const hasTx = 'tx' in deps;
    const defaults =
      !hasPreflight || !hasTx
        ? createDefaultCliDependencies({
            ...(deps.dshHomeDir !== undefined ? { dshHomeDir: deps.dshHomeDir } : {}),
            ...(deps.cliBinPath !== undefined ? { cliBinPath: deps.cliBinPath } : {}),
            ...(deps.streams !== undefined ? { streams: deps.streams } : {}),
          })
        : undefined;

    resolvedDeps = {
      ...defaults,
      ...deps,
      preflight: hasPreflight ? deps.preflight : defaults?.preflight,
      tx: hasTx ? deps.tx : defaults?.tx,
      cliBinPath: deps.cliBinPath ?? defaults?.cliBinPath ?? resolveCliBinPath(),
    };
  }

  return await runCli(argv, {
    ...resolvedDeps,
    cliBinPath: resolvedDeps.cliBinPath ?? resolveCliBinPath(),
  });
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
  void main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Fatal CLI error: ${message}\n`);
      process.exitCode = CLI_EXIT_CODES.RUNTIME_ERROR;
    });
}
