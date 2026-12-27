import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DSH_SLOT_IDS, type DshHostContextLike } from '../../src/core/contracts.js';
import { safeExecFile } from '../../src/core/security.js';
import { buildCommandEnv, resolvePackageManagerInvocation } from '../../src/tx/rollback.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(testDir, '..', '..');

const REQUIRED_BUILT_FILES = [
  'lib/host/index.js',
  'lib/host/index.d.ts',
  'lib/host/bootstrap.js',
  'lib/cli/bin.js',
  'lib/cli/bootstrap.js',
  'lib/client.js',
] as const;

const PACKAGE_VERSION = (
  JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as {
    readonly version: string;
  }
).version;

const BARE_ESM_RE =
  /^\s*(?:import\s+(?:[\w*{}\s,]+\s+from\s+)?['"]|export\s+(?:default|const|let|var|function|class|type|interface|\{|\*))/m;
const ENV_LEAK_RE = /(?:^|\/)\.env(?:\.|$)/i;

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function getNewestMtimeMs(targetPath: string): number {
  if (!fs.existsSync(targetPath)) {
    return 0;
  }
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) {
    return stat.mtimeMs;
  }
  let newest = 0;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') {
      continue;
    }
    const entryNewest = getNewestMtimeMs(path.join(targetPath, entry.name));
    if (entryNewest > newest) {
      newest = entryNewest;
    }
  }
  return newest;
}

function needsFreshBuild(): boolean {
  let oldestBuiltMtime = Number.POSITIVE_INFINITY;
  for (const rel of REQUIRED_BUILT_FILES) {
    const abs = path.join(rootDir, ...rel.split('/'));
    if (!fs.existsSync(abs)) {
      return true;
    }
    oldestBuiltMtime = Math.min(oldestBuiltMtime, fs.statSync(abs).mtimeMs);
  }

  const inputPaths: string[] = [
    path.join(rootDir, 'src'),
    path.join(rootDir, 'scripts'),
    path.join(rootDir, 'package.json'),
  ];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.isFile() && /^tsconfig.*\.json$/.test(entry.name)) {
      inputPaths.push(path.join(rootDir, entry.name));
    }
  }

  let newestSourceMtime = 0;
  for (const inputPath of inputPaths) {
    newestSourceMtime = Math.max(newestSourceMtime, getNewestMtimeMs(inputPath));
  }
  return newestSourceMtime > oldestBuiltMtime;
}

async function ensureBuiltArtifacts(): Promise<void> {
  if (!needsFreshBuild()) {
    return;
  }
  const tscBin = path.join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');
  const tscRes = await safeExecFile(process.execPath, [tscBin, '-p', 'tsconfig.json'], {
    cwd: rootDir,
    timeoutMs: 90_000,
  });
  if (tscRes.exitCode !== 0) {
    throw new Error(`tsc build failed: ${tscRes.stderr || tscRes.stdout}`);
  }

  const wrapRes = await safeExecFile(
    process.execPath,
    [path.join(rootDir, 'scripts', 'wrap-client.mjs')],
    { cwd: rootDir, timeoutMs: 60_000 },
  );
  if (wrapRes.exitCode !== 0) {
    throw new Error(`wrap-client failed: ${wrapRes.stderr || wrapRes.stdout}`);
  }

  const postCliRes = await safeExecFile(
    process.execPath,
    [path.join(rootDir, 'scripts', 'postbuild-cli.mjs')],
    { cwd: rootDir, timeoutMs: 30_000 },
  );
  if (postCliRes.exitCode !== 0) {
    throw new Error(`postbuild-cli failed: ${postCliRes.stderr || postCliRes.stdout}`);
  }
}

describe('Build, Runtime & Distribution Packaging Smoke', () => {
  beforeAll(async () => {
    await ensureBuiltArtifacts();
  }, 120_000);

  it('executes compiled lib/client.js in vm.Script classic-script mode and mounts both DSH UI slots with zero bare ESM syntax', () => {
    const clientPath = path.join(rootDir, 'lib', 'client.js');
    const code = fs.readFileSync(clientPath, 'utf8');

    expect(BARE_ESM_RE.test(code)).toBe(false);
    expect(code.split(/\r?\n/, 1)[0]).toBe(
      'window.__ModuleLoader__.load({ id: "dsh-update-helper", factory: (require) => {',
    );
    expect(() => new vm.Script(code, { filename: 'lib/client.js' })).not.toThrow();

    let loadedModule:
      | {
          readonly apply?: (ctx: DshHostContextLike) => () => void;
          readonly default?: { readonly apply?: (ctx: DshHostContextLike) => () => void };
        }
      | undefined;

    const sandbox = {
      URL,
      URLSearchParams,
      console,
      window: {
        __ModuleLoader__: {
          load(entry: { id: string; factory: (req: (id: string) => unknown) => unknown }) {
            expect(entry.id).toBe('dsh-update-helper');
            loadedModule = entry.factory((depId: string) => {
              if (depId === 'react') {
                return React;
              }
              throw new Error(`Unexpected runtime require() in lib/client.js: ${depId}`);
            }) as typeof loadedModule;
          },
        },
      },
    };

    vm.runInNewContext(code, sandbox);
    expect(loadedModule).toBeDefined();
    const applyClient = loadedModule?.apply ?? loadedModule?.default?.apply;
    expect(typeof applyClient).toBe('function');

    const injectedSlots: Array<{ slotName: string; entry: Readonly<Record<string, unknown>> }> = [];
    const disposedSlots: string[] = [];
    const mockCtx: DshHostContextLike = {
      inject: vi.fn(),
      slots: {
        inject(slotName, entry) {
          injectedSlots.push({ slotName, entry: entry as Readonly<Record<string, unknown>> });
          return () => disposedSlots.push(slotName);
        },
      },
    };

    const dispose = applyClient?.(mockCtx);
    const settingsSlot = injectedSlots.find((s) => s.slotName === 'settings.section');
    const toolviewSlot = injectedSlots.find((s) => s.slotName === 'tool.call.toolview');

    expect(settingsSlot?.entry.id).toBe(DSH_SLOT_IDS.SETTINGS_SECTION_ID);
    expect(settingsSlot?.entry.group).toBe(DSH_SLOT_IDS.SETTINGS_SECTION_GROUP);
    expect(settingsSlot?.entry.order).toBe(120);
    expect(settingsSlot?.entry.title).toBe('DSH 更新助手');
    expect(settingsSlot?.entry.registrant).toBe(DSH_SLOT_IDS.REGISTRANT);

    expect(toolviewSlot?.entry.key).toBe('update_helper_preflight');
    expect(toolviewSlot?.entry.registrant).toBe(DSH_SLOT_IDS.REGISTRANT);

    dispose?.();
    expect(disposedSlots).toEqual(['settings.section', 'tool.call.toolview']);
  });

  it('dynamically imports compiled lib/host/index.js with zero @deepseek-ai/* host packages and auto-wires real default services', async () => {
    const builtHostUrl = pathToFileURL(path.join(rootDir, 'lib', 'host', 'index.js')).href;
    const hostMod = (await import(builtHostUrl)) as {
      readonly name: string;
      readonly apply: (
        ctx: DshHostContextLike,
        config?: { readonly autoResumeDesktopPlan?: boolean },
      ) => { readonly degraded: boolean; readonly dispose: () => void };
      readonly createDefaultHostServices: unknown;
      readonly default: { readonly name: string; readonly apply: unknown };
    };

    expect(hostMod.name).toBe('dsh-update-helper');
    expect(hostMod.default.name).toBe('dsh-update-helper');
    expect(hostMod.default.apply).toBe(hostMod.apply);
    expect(typeof hostMod.createDefaultHostServices).toBe('function');

    const sandboxHome = createTempDir('dsh-smoke-host-home-');
    const prevDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = sandboxHome;

    try {
      const registeredRoutes: unknown[] = [];
      const registeredTools: unknown[] = [];
      const mockCtx: DshHostContextLike = {
        webserver: {
          registerRoute(route) {
            registeredRoutes.push(route);
            return () => undefined;
          },
        },
        tools: {
          registerTool(tool) {
            registeredTools.push(tool);
            return () => undefined;
          },
        },
        inject(deps, cb) {
          const ready = deps.every((d) => d in mockCtx && mockCtx[d] !== undefined);
          return ready ? cb(mockCtx) : () => undefined;
        },
        on: vi.fn(() => () => undefined),
      };

      const handle = hostMod.apply(mockCtx, { autoResumeDesktopPlan: false });
      expect(handle.degraded).toBe(false);
      expect(registeredRoutes).toHaveLength(12);
      expect(registeredTools).toHaveLength(7);
      handle.dispose();
    } finally {
      if (prevDshHome === undefined) {
        Reflect.deleteProperty(process.env, 'DSH_HOME');
      } else {
        process.env.DSH_HOME = prevDshHome;
      }
    }
  });

  it('executes compiled lib/cli/bin.js as a real child process in an isolated sandbox DSH_HOME', async () => {
    const builtCliBin = path.join(rootDir, 'lib', 'cli', 'bin.js');
    const sandboxHome = createTempDir('dsh-smoke-cli-home-');
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DSH_HOME: sandboxHome,
    };

    const versionRes = await safeExecFile(process.execPath, [builtCliBin, '--version'], {
      env: childEnv,
      timeoutMs: 30_000,
    });
    expect(versionRes.exitCode).toBe(0);
    expect(versionRes.stdout).toContain(`dsh-update-helper ${PACKAGE_VERSION}`);

    const helpRes = await safeExecFile(process.execPath, [builtCliBin, '--help'], {
      env: childEnv,
      timeoutMs: 30_000,
    });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain('check');
    expect(helpRes.stdout).toContain('doctor');
    expect(helpRes.stdout).toContain('restore-quarantined');

    const doctorRes = await safeExecFile(process.execPath, [builtCliBin, 'doctor', '--json'], {
      env: childEnv,
      timeoutMs: 30_000,
    });
    expect(doctorRes.exitCode).toBe(0);
    const doctorReport = JSON.parse(doctorRes.stdout) as {
      healthy: boolean;
      staleLockDetected: boolean;
    };
    expect(doctorReport.healthy).toBe(true);
    expect(doctorReport.staleLockDetected).toBe(false);
  }, 60_000);

  it('produces a clean npm pack --json --dry-run manifest with all required files and zero leaked test/src/secret files', async () => {
    const npmInv = resolvePackageManagerInvocation('npm');
    const packRes = await safeExecFile(
      npmInv.bin,
      [...npmInv.prefixArgs, 'pack', '--json', '--dry-run'],
      {
        cwd: rootDir,
        env: buildCommandEnv(npmInv.envOverrides),
        timeoutMs: 60_000,
      },
    );
    expect(packRes.exitCode).toBe(0);

    const parsed = JSON.parse(packRes.stdout) as Array<{
      readonly files: ReadonlyArray<{ readonly path: string }>;
    }>;
    expect(Array.isArray(parsed)).toBe(true);
    const packedPaths = new Set((parsed[0]?.files ?? []).map((f) => f.path));

    const requiredFiles = [
      'package.json',
      'lib/host/index.js',
      'lib/host/index.d.ts',
      'lib/host/bootstrap.js',
      'lib/cli/bin.js',
      'lib/cli/bootstrap.js',
      'lib/client.js',
      'data/breaking-rules.json',
      'cordis.patch.yml',
      'README.md',
      'README_CN.md',
      'LICENSE',
    ];
    for (const required of requiredFiles) {
      expect(packedPaths.has(required), `Missing required packed file: ${required}`).toBe(true);
    }

    for (const packed of packedPaths) {
      expect(packed.startsWith('test/'), `Unexpected test file in pack: ${packed}`).toBe(false);
      expect(packed.startsWith('src/'), `Unexpected src file in pack: ${packed}`).toBe(false);
      expect(packed.endsWith('.node'), `Forbidden native binary in pack: ${packed}`).toBe(false);
      expect(ENV_LEAK_RE.test(packed), `Secret leak in pack: ${packed}`).toBe(false);
      expect(packed.endsWith('.tgz'), `Unexpected tarball in pack: ${packed}`).toBe(false);
    }
  }, 60_000);
});
