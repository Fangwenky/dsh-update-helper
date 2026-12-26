import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type DshHostContextLike,
  type HostEnvironmentInfo,
  resolveDshHomeDir,
} from '../core/index.js';
import { type PreflightEngineOptions, createPreflightEngine } from '../engine/index.js';
import { type TransactionServiceOptions, createTransactionService } from '../tx/index.js';
import { type DshUpdateHelperServices, resolveOptionalHostAdapters } from './plugin.js';

export interface DefaultHostServicesOptions {
  /** Override DSH home directory (defaults to `process.env.DSH_HOME` or `~/.dsh`). */
  readonly dshHomeDir?: string;
  /** Default profile name when omitted by callers. */
  readonly defaultProfile?: string;
  /** Explicit path to the compiled CLI entrypoint (`lib/cli/bin.js`). */
  readonly cliBinPath?: string;
  /** Optional Cordis host context used to connect live `pluginInventory` / `pluginManager`. */
  readonly hostContext?: DshHostContextLike;
  /** Optional environment detector override connected to `TransactionService`. */
  readonly detectEnv?: (profile?: string) => Promise<HostEnvironmentInfo> | HostEnvironmentInfo;
  /** Optional overrides forwarded to Lane A `createPreflightEngine(...)`. */
  readonly preflightOptions?: PreflightEngineOptions;
  /** Optional overrides forwarded to Lane B `createTransactionService(...)`. */
  readonly txOptions?: TransactionServiceOptions;
}

export interface BootstrappedHostServices extends DshUpdateHelperServices {
  readonly dshHomeDir: string;
  readonly cliBinPath: string;
}

/**
 * Resolves the compiled `lib/cli/bin.js` entrypoint cleanly from `import.meta.url`
 * across POSIX and Windows (supporting both built `lib/` and source `src/` test execution).
 */
export function resolveDefaultCliBinPath(moduleUrl: string = import.meta.url): string {
  const currentDir = path.dirname(fileURLToPath(moduleUrl));
  const siblingCliBin = path.resolve(currentDir, '..', 'cli', 'bin.js');
  if (fs.existsSync(siblingCliBin)) {
    return siblingCliBin;
  }
  return path.resolve(currentDir, '..', '..', 'lib', 'cli', 'bin.js');
}

/**
 * Assembles the real Stage 1 Lane A (`PreflightEngine`) and Lane B (`TransactionService`)
 * implementations wired together for the Cordis Host plugin.
 */
export function createDefaultHostServices(
  options: DefaultHostServicesOptions = {},
): BootstrappedHostServices {
  const dshHomeDir = resolveDshHomeDir(
    options.dshHomeDir ?? options.preflightOptions?.dshHomeDir ?? options.txOptions?.dshHomeDir,
  );
  const cliBinPath = options.cliBinPath
    ? path.resolve(options.cliBinPath)
    : resolveDefaultCliBinPath();
  const hostContext = options.hostContext ?? options.preflightOptions?.hostContext;

  const preflight = createPreflightEngine({
    ...options.preflightOptions,
    dshHomeDir,
    ...(hostContext ? { hostContext } : {}),
  });

  const optionalAdapters = hostContext ? resolveOptionalHostAdapters(hostContext) : {};
  const pluginInventory = options.txOptions?.pluginInventory ?? optionalAdapters.pluginInventory;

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
    ...(pluginInventory ? { pluginInventory } : {}),
  });

  return {
    preflight,
    tx,
    dshHomeDir,
    cliBinPath,
  };
}
