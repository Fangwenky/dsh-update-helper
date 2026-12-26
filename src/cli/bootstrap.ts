import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type HostEnvironmentInfo, resolveDshHomeDir } from '../core/index.js';
import { type PreflightEngineOptions, createPreflightEngine } from '../engine/index.js';
import { type TransactionServiceOptions, createTransactionService } from '../tx/index.js';
import type { CliDependencies, CliStreams } from './commands.js';

export interface DefaultCliDependenciesOptions {
  /** Override DSH home directory (defaults to `process.env.DSH_HOME` or `~/.dsh`). */
  readonly dshHomeDir?: string;
  /** Default profile name when omitted by callers. */
  readonly defaultProfile?: string;
  /** Explicit path to the compiled CLI entrypoint (`lib/cli/bin.js`). */
  readonly cliBinPath?: string;
  /** Custom stdout/stderr streams (defaults to `process.stdout` / `process.stderr`). */
  readonly streams?: CliStreams;
  /** Optional environment detector override connected to `TransactionService`. */
  readonly detectEnv?: (profile?: string) => Promise<HostEnvironmentInfo> | HostEnvironmentInfo;
  /** Optional overrides forwarded to Lane A `createPreflightEngine(...)`. */
  readonly preflightOptions?: PreflightEngineOptions;
  /** Optional overrides forwarded to Lane B `createTransactionService(...)`. */
  readonly txOptions?: TransactionServiceOptions;
}

/**
 * Resolves the compiled `lib/cli/bin.js` entrypoint cleanly from `import.meta.url`
 * across POSIX and Windows (supporting both built `lib/` and source `src/` test execution).
 */
export function resolveCliBinPath(moduleUrl: string = import.meta.url): string {
  const currentDir = path.dirname(fileURLToPath(moduleUrl));
  const siblingCliBin = path.resolve(currentDir, 'bin.js');
  if (fs.existsSync(siblingCliBin)) {
    return siblingCliBin;
  }
  return path.resolve(currentDir, '..', '..', 'lib', 'cli', 'bin.js');
}

/**
 * Assembles the real Stage 1 Lane A (`PreflightEngine`) and Lane B (`TransactionService`)
 * dependencies for out-of-band CLI execution.
 */
export function createDefaultCliDependencies(
  options: DefaultCliDependenciesOptions = {},
): CliDependencies {
  const dshHomeDir = resolveDshHomeDir(
    options.dshHomeDir ?? options.preflightOptions?.dshHomeDir ?? options.txOptions?.dshHomeDir,
  );
  const cliBinPath = options.cliBinPath ? path.resolve(options.cliBinPath) : resolveCliBinPath();

  const preflight = createPreflightEngine({
    ...options.preflightOptions,
    dshHomeDir,
  });

  const getEnvironment =
    options.detectEnv ??
    options.txOptions?.getEnvironment ??
    (async (profile?: string): Promise<HostEnvironmentInfo> =>
      await preflight.detectEnvironment(profile ? { profile } : undefined));

  const tx = createTransactionService({
    ...options.txOptions,
    dshHomeDir,
    ...(options.defaultProfile !== undefined ? { defaultProfile: options.defaultProfile } : {}),
    getEnvironment,
  });

  return {
    preflight,
    tx,
    dshHomeDir,
    cliBinPath,
    ...(options.streams ? { streams: options.streams } : {}),
  };
}
