import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';
import { resolveDshHomeDir, resolveProfileDir } from '../core/paths.js';
import {
  assertPathWithinRoot,
  normalizePathForComparison,
  safeExecFile,
} from '../core/security.js';
import type {
  DshDistributionKind,
  DshReleaseChannel,
  HostEnvironmentInfo,
  NodeRuntimeInfo,
} from '../core/types.js';
import {
  CONTROL_CHARS_RE,
  SecurityValidationError,
  validateSafeIdentifier,
} from '../core/validators.js';

const MIN_DISCOVERED_NODE_VERSION = '20.0.0';
const MAX_GIT_ANCESTOR_DEPTH = 6;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024; // 1 MiB
const VALID_CHANNELS = new Set<DshReleaseChannel>(['latest', 'next', 'alpha', 'nightly', 'custom']);

export interface HostDetectorFs {
  existsSync(filePath: string): boolean;
  readdirSync(dirPath: string): readonly string[];
  isDirectorySync(dirPath: string): boolean;
  readFileSync(filePath: string): string;
  realpathSync?(filePath: string): string;
  statSizeSync?(filePath: string): number | null;
}

export interface HostDetectorDeps {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly execPath?: string;
  readonly versions?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly now?: () => Date;
  readonly fs?: HostDetectorFs;
  readonly probeNodeVersion?: (executablePath: string) => Promise<string | null>;
  readonly resolveDshPackageJsonPath?: () => string | null;
  readonly hostDshVersion?: string;
  readonly installDir?: string | null;
  readonly appUpdateYmlPath?: string;
}

export interface DetectHostOptions {
  readonly profile?: string;
  readonly dshHomeDir?: string;
}

function readBoundedRealFileSync(filePath: string, maxBytes: number): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error(`File ${filePath} is not a regular file within ${maxBytes} bytes.`);
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const defaultHostDetectorFs: HostDetectorFs = {
  existsSync(filePath: string): boolean {
    return fs.existsSync(filePath);
  },
  readdirSync(dirPath: string): readonly string[] {
    return fs.readdirSync(dirPath);
  },
  isDirectorySync(dirPath: string): boolean {
    try {
      return fs.statSync(dirPath).isDirectory();
    } catch {
      return false;
    }
  },
  readFileSync(filePath: string): string {
    return readBoundedRealFileSync(filePath, MAX_PACKAGE_JSON_BYTES);
  },
  realpathSync(filePath: string): string {
    return fs.realpathSync(filePath);
  },
  statSizeSync(filePath: string): number | null {
    try {
      const st = fs.statSync(filePath);
      return st.isFile() ? st.size : null;
    } catch {
      return null;
    }
  },
};

function getPathModule(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normalizeSlashes(input: string): string {
  return input.replace(/\\/g, '/');
}

function isElectronBinaryPath(filePath: string | null | undefined): boolean {
  if (!filePath) {
    return false;
  }
  const normalized = normalizeSlashes(filePath).toLowerCase().replace(/\/+$/, '');
  return (
    /(?:^|\/)deepseek harness(?:\.app|\.exe|\/|$)/.test(normalized) ||
    /(?:^|\/)(?:opt|usr\/lib|usr\/share|usr\/local\/lib|\.local\/share|applications)\/deepseek-harness(?:\/|$)/.test(
      normalized,
    ) ||
    normalized.endsWith('/deepseek-harness') ||
    /(?:^|\/)electron(?:\.app|\.exe|\/|$)/.test(normalized)
  );
}

/**
 * Infers the DSH release channel from an explicit channel string or SemVer prerelease tag.
 */
export function inferDshChannel(dshVersion: string, explicitChannel?: string): DshReleaseChannel {
  const trimmed = explicitChannel?.trim().toLowerCase();
  if (trimmed && VALID_CHANNELS.has(trimmed as DshReleaseChannel)) {
    return trimmed as DshReleaseChannel;
  }

  const parsed = semver.parse(dshVersion);
  if (!parsed || parsed.prerelease.length === 0) {
    return 'latest';
  }

  const preTag = String(parsed.prerelease[0] ?? '').toLowerCase();
  if (preTag.includes('nightly') || preTag.includes('canary')) {
    return 'nightly';
  }
  if (preTag.includes('alpha')) {
    return 'alpha';
  }
  if (preTag.includes('rc') || preTag.includes('beta') || preTag.includes('next')) {
    return 'next';
  }
  return 'custom';
}

function parseNodeVersionOutput(raw: string): string | null {
  const trimmed = raw.trim().replace(/^v/i, '');
  const valid = semver.valid(trimmed);
  return valid ?? null;
}

async function defaultProbeNodeVersion(executablePath: string): Promise<string | null> {
  try {
    const result = await safeExecFile(executablePath, ['-v'], { timeoutMs: 3000 });
    if (result.exitCode !== 0) {
      return null;
    }
    return parseNodeVersionOutput(result.stdout);
  } catch {
    return null;
  }
}

function getDesktopBundledNodeCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  installDir: string | null,
): readonly string[] {
  const p = getPathModule(platform);
  const candidates: string[] = [];

  if (platform === 'darwin') {
    if (installDir) {
      candidates.push(
        p.join(installDir, 'Contents', 'Resources', 'node', 'bin', 'node'),
        p.join(
          installDir,
          'Contents',
          'Resources',
          'app.asar.unpacked',
          'resources',
          'node',
          'bin',
          'node',
        ),
        p.join(installDir, 'resources', 'node', 'bin', 'node'),
      );
    }
    candidates.push(
      '/Applications/DeepSeek Harness.app/Contents/Resources/node/bin/node',
      '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/resources/node/bin/node',
      p.join(
        homeDir,
        'Applications',
        'DeepSeek Harness.app',
        'Contents',
        'Resources',
        'node',
        'bin',
        'node',
      ),
    );
  } else if (platform === 'win32') {
    if (installDir) {
      candidates.push(
        p.join(installDir, 'resources', 'node', 'node.exe'),
        p.join(installDir, 'resources', 'app.asar.unpacked', 'resources', 'node', 'node.exe'),
        p.join(installDir, 'node.exe'),
      );
    }
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      candidates.push(
        p.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'node', 'node.exe'),
        p.join(
          localAppData,
          'Programs',
          'DeepSeek Harness',
          'resources',
          'app.asar.unpacked',
          'resources',
          'node',
          'node.exe',
        ),
      );
    }
    const programFiles = env.PROGRAMFILES?.trim() || env.ProgramFiles?.trim();
    if (programFiles) {
      candidates.push(p.join(programFiles, 'DeepSeek Harness', 'resources', 'node', 'node.exe'));
    }
  } else {
    if (installDir) {
      candidates.push(
        p.join(installDir, 'resources', 'node', 'bin', 'node'),
        p.join(installDir, 'resources', 'node', 'node'),
      );
    }
    candidates.push(
      '/opt/DeepSeek Harness/resources/node/bin/node',
      '/usr/lib/deepseek-harness/resources/node/bin/node',
      p.join(homeDir, '.local', 'share', 'deepseek-harness', 'resources', 'node', 'bin', 'node'),
    );
  }

  return [...new Set(candidates)];
}

function stripWindowsPathQuotes(entry: string, platform: NodeJS.Platform): string {
  const trimmed = entry.trim();
  if (
    platform === 'win32' &&
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Discovers a usable Node.js (>= 20) runtime with priority:
 * 1. `process.execPath` (current Node process when not Electron app binary)
 * 2. `node` / `node.exe` found on `PATH` with version >= 20
 * 3. DSH Desktop bundled Node runtime (macOS / Windows / Linux standard install paths)
 * 4. Fallback: returns current process for standalone Node, or `version: '0.0.0'` for Electron
 *    so GUI executables are never misreported as a standalone Node >= 20 CLI runtime.
 */
export async function discoverNodeRuntime(
  deps: HostDetectorDeps = {},
  installDir: string | null = deps.installDir ?? null,
): Promise<NodeRuntimeInfo> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? os.homedir();
  const execPath = deps.execPath ?? process.execPath;
  const versions = deps.versions ?? process.versions;
  const fileSystem = deps.fs ?? defaultHostDetectorFs;
  const probeVersion = deps.probeNodeVersion ?? defaultProbeNodeVersion;
  const p = getPathModule(platform);

  const currentNodeVersion = semver.valid(versions.node ?? '') ?? '0.0.0';
  const runningAsElectron = Boolean(versions.electron) || isElectronBinaryPath(execPath);

  // 1. Current Node.js process (when not running inside an Electron executable)
  if (
    !runningAsElectron &&
    currentNodeVersion !== '0.0.0' &&
    semver.gte(currentNodeVersion, MIN_DISCOVERED_NODE_VERSION)
  ) {
    return {
      executablePath: execPath,
      version: currentNodeVersion,
      source: 'current-process',
    };
  }

  // 2. System PATH lookup for node >= 20
  const rawPath = env.PATH ?? env.Path ?? '';
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const nodeBinName = platform === 'win32' ? 'node.exe' : 'node';
  const pathDirs = rawPath
    .split(pathDelimiter)
    .map((entry) => stripWindowsPathQuotes(entry, platform))
    .filter((entry) => entry.length > 0);

  for (const dir of pathDirs) {
    const candidate = p.join(dir, nodeBinName);
    if (!fileSystem.existsSync(candidate)) {
      continue;
    }
    const probed = await probeVersion(candidate);
    if (probed && semver.gte(probed, MIN_DISCOVERED_NODE_VERSION)) {
      return {
        executablePath: candidate,
        version: probed,
        source: 'system-path',
      };
    }
  }

  // 3. DSH Desktop bundled Node runtime
  const desktopCandidates = getDesktopBundledNodeCandidates(platform, env, homeDir, installDir);
  for (const candidate of desktopCandidates) {
    if (!fileSystem.existsSync(candidate)) {
      continue;
    }
    const probed = await probeVersion(candidate);
    if (probed && semver.gte(probed, MIN_DISCOVERED_NODE_VERSION)) {
      return {
        executablePath: candidate,
        version: probed,
        source: 'desktop-bundled',
      };
    }
  }

  // 4. Fallback: never report an Electron GUI binary as a valid Node >= 20 CLI runtime
  if (runningAsElectron) {
    return {
      executablePath: '',
      version: '0.0.0',
      source: 'current-process',
    };
  }

  return {
    executablePath: execPath,
    version: currentNodeVersion,
    source: 'current-process',
  };
}

function isContainedInDir(
  rootDir: string,
  candidatePath: string,
  platform: NodeJS.Platform,
): boolean {
  const p = getPathModule(platform);
  const normRoot = normalizePathForComparison(p.resolve(rootDir), platform);
  const normCandidate = normalizePathForComparison(p.resolve(candidatePath), platform);
  const rel = p.relative(normRoot, normCandidate);
  if (rel === '') {
    return true;
  }
  return rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

function discoverAvailableProfiles(
  dshHomeDir: string,
  platform: NodeJS.Platform,
  fileSystem: HostDetectorFs,
): string[] {
  const p = getPathModule(platform);
  const profilesRoot = p.join(dshHomeDir, 'profiles');
  if (!fileSystem.existsSync(profilesRoot)) {
    return [];
  }

  let entries: readonly string[];
  try {
    entries = fileSystem.readdirSync(profilesRoot);
  } catch {
    return [];
  }

  const useRealContainment = fileSystem === defaultHostDetectorFs && platform === process.platform;
  let realProfilesRoot = profilesRoot;
  if (fileSystem.realpathSync) {
    try {
      realProfilesRoot = fileSystem.realpathSync(profilesRoot);
    } catch {
      realProfilesRoot = profilesRoot;
    }
  }

  const profiles: string[] = [];
  for (const entry of entries) {
    if (entry === 'node_modules' || entry.startsWith('.')) {
      continue;
    }
    try {
      const safeName = validateSafeIdentifier(entry, 'profile');
      const candidatePath = p.join(profilesRoot, safeName);

      if (useRealContainment) {
        assertPathWithinRoot(profilesRoot, candidatePath);
      } else if (fileSystem.realpathSync) {
        let resolvedCandidate: string;
        try {
          resolvedCandidate = fileSystem.realpathSync(candidatePath);
        } catch {
          continue;
        }
        if (!isContainedInDir(realProfilesRoot, resolvedCandidate, platform)) {
          continue;
        }
      }

      if (fileSystem.isDirectorySync(candidatePath)) {
        profiles.push(safeName);
      }
    } catch {
      // Skip invalid identifiers or symlinks escaping profilesRoot
    }
  }
  return profiles.sort();
}

function hasGitAncestor(
  startDir: string,
  platform: NodeJS.Platform,
  fileSystem: HostDetectorFs,
): boolean {
  const p = getPathModule(platform);
  let cursor = startDir;
  for (let depth = 0; depth <= MAX_GIT_ANCESTOR_DEPTH; depth += 1) {
    if (fileSystem.existsSync(p.join(cursor, '.git'))) {
      return true;
    }
    const parent = p.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return false;
}

function isEphemeralDlxOrNpxPath(targetPath: string): boolean {
  const normalized = normalizeSlashes(targetPath).toLowerCase();
  return (
    normalized.includes('/_npx/') ||
    normalized.includes('/npm-cache/_npx/') ||
    normalized.includes('/pnpm/dlx/') ||
    normalized.includes('/pnpm-cache/dlx/') ||
    normalized.includes('/dlx/')
  );
}

function isPnpmGlobalPath(targetPath: string): boolean {
  const normalized = normalizeSlashes(targetPath).toLowerCase();
  if (isEphemeralDlxOrNpxPath(normalized)) {
    return false;
  }
  return (
    normalized.includes('/pnpm/global/') ||
    normalized.includes('/pnpm-global/') ||
    normalized.includes('/.local/share/pnpm/') ||
    normalized.includes('/library/pnpm/') ||
    normalized.includes('/appdata/local/pnpm/') ||
    normalized.includes('/.pnpm/') ||
    normalized.includes('/.pnpm-store/')
  );
}

function isExplicitNpmGlobalPath(targetPath: string, env: NodeJS.ProcessEnv): boolean {
  const normalized = normalizeSlashes(targetPath).toLowerCase();
  if (!/\/node_modules\/@deepseek-ai\/dsh(?:\/|$)/.test(normalized)) {
    return false;
  }

  const npmPrefix = env.npm_config_prefix?.trim();
  if (npmPrefix) {
    const normPrefix = normalizeSlashes(npmPrefix).toLowerCase().replace(/\/+$/, '');
    if (normPrefix.length > 0 && normalized.startsWith(`${normPrefix}/`)) {
      return true;
    }
  }

  return (
    normalized.includes('/usr/local/lib/node_modules/') ||
    normalized.includes('/usr/lib/node_modules/') ||
    normalized.includes('/opt/homebrew/lib/node_modules/') ||
    normalized.includes('/.nvm/versions/node/') ||
    normalized.includes('/.fnm/node-versions/') ||
    normalized.includes('/.volta/tools/') ||
    normalized.includes('/.asdf/installs/nodejs/') ||
    normalized.includes('/.npm-global/') ||
    normalized.includes('/npm-global/') ||
    normalized.includes('/appdata/roaming/npm/node_modules/') ||
    normalized.includes('/program files/nodejs/node_modules/')
  );
}

function defaultResolveDshPackageJsonPath(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  cwd: string,
  fileSystem: HostDetectorFs,
): string | null {
  const p = getPathModule(platform);
  const candidates: string[] = [];

  if (env.DSH_INSTALL_DIR !== undefined) {
    if (CONTROL_CHARS_RE.test(env.DSH_INSTALL_DIR)) {
      throw new SecurityValidationError(
        'INVALID_TARGET_PATH',
        `DSH_INSTALL_DIR contains forbidden control characters: ${JSON.stringify(env.DSH_INSTALL_DIR)}`,
      );
    }
    const base = env.DSH_INSTALL_DIR.trim();
    if (base) {
      candidates.push(
        p.join(base, 'package.json'),
        p.join(base, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
      );
    }
  }

  candidates.push(p.join(cwd, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));

  for (const candidate of candidates) {
    if (fileSystem.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function readPackageJsonSafe(
  pkgPath: string,
  fileSystem: HostDetectorFs,
): { readonly name?: string; readonly version?: string } | null {
  try {
    if (fileSystem.statSizeSync) {
      const size = fileSystem.statSizeSync(pkgPath);
      if (size === null || size > MAX_PACKAGE_JSON_BYTES) {
        return null;
      }
    }
    const rawText = fileSystem.readFileSync(pkgPath);
    if (Buffer.byteLength(rawText, 'utf8') > MAX_PACKAGE_JSON_BYTES) {
      return null;
    }
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    return {
      name: typeof rec.name === 'string' ? rec.name : undefined,
      version: typeof rec.version === 'string' ? rec.version : undefined,
    };
  } catch {
    return null;
  }
}

function extractMacOsElectronAppRoot(
  execPath: string,
  platform: NodeJS.Platform,
  versions: Readonly<Record<string, string | undefined>>,
): string | null {
  if (platform !== 'darwin' || !execPath || CONTROL_CHARS_RE.test(execPath)) {
    return null;
  }
  if (!versions.electron && !isElectronBinaryPath(execPath)) {
    return null;
  }
  const normalized = normalizeSlashes(execPath);
  if (!normalized.startsWith('/')) {
    return null;
  }
  const resolved = path.posix.resolve(normalized);
  const segments = resolved.split('/');
  for (let i = 1; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    const nextSegment = segments[i + 1];
    if (
      segment &&
      segment.length > 4 &&
      segment.toLowerCase().endsWith('.app') &&
      nextSegment?.toLowerCase() === 'contents'
    ) {
      return segments.slice(0, i + 1).join('/');
    }
  }
  return null;
}

function detectInstallDirFromAnchor(
  anchorPackageJson: string | null,
  explicitInstallDir: string | null | undefined,
  platform: NodeJS.Platform,
): string | null {
  if (explicitInstallDir !== undefined) {
    return explicitInstallDir;
  }
  if (!anchorPackageJson) {
    return null;
  }
  const p = getPathModule(platform);
  return p.dirname(anchorPackageJson);
}

function hasElectronAppUpdateYml(
  installDir: string | null,
  explicitAppUpdateYmlPath: string | undefined,
  platform: NodeJS.Platform,
  fileSystem: HostDetectorFs,
): boolean {
  if (explicitAppUpdateYmlPath && fileSystem.existsSync(explicitAppUpdateYmlPath)) {
    return true;
  }
  if (!installDir) {
    return false;
  }
  const p = getPathModule(platform);
  const candidates = [
    p.join(installDir, 'resources', 'app-update.yml'),
    p.join(installDir, 'Contents', 'Resources', 'app-update.yml'),
    p.join(installDir, 'app-update.yml'),
  ];
  return candidates.some((candidate) => fileSystem.existsSync(candidate));
}

function classifyDistribution(input: {
  readonly activeProfile: string;
  readonly versions: Readonly<Record<string, string | undefined>>;
  readonly execPath: string;
  readonly installDir: string | null;
  readonly anchorPackageJson: string | null;
  readonly anchorPkgName?: string;
  readonly appUpdateYmlPath?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly fileSystem: HostDetectorFs;
}): DshDistributionKind {
  const {
    activeProfile,
    versions,
    execPath,
    installDir,
    anchorPackageJson,
    anchorPkgName,
    appUpdateYmlPath,
    env,
    platform,
    fileSystem,
  } = input;

  // 1. Electron Desktop has highest priority
  if (
    activeProfile === 'desktop' ||
    Boolean(versions.electron) ||
    isElectronBinaryPath(execPath) ||
    isElectronBinaryPath(installDir) ||
    hasElectronAppUpdateYml(installDir, appUpdateYmlPath, platform, fileSystem)
  ) {
    return 'electron-desktop';
  }

  // 2. Inspect INSTALL_ANCHOR (@deepseek-ai/dsh/package.json or installDir)
  const anchorDir = anchorPackageJson
    ? getPathModule(platform).dirname(anchorPackageJson)
    : installDir;
  if (!anchorDir) {
    return 'unknown';
  }

  let resolvedAnchor = anchorDir;
  if (fileSystem.realpathSync) {
    try {
      resolvedAnchor = fileSystem.realpathSync(anchorDir);
    } catch {
      resolvedAnchor = anchorDir;
    }
  }

  // Check ephemeral npx / pnpm dlx BEFORE pnpm global store
  if (isEphemeralDlxOrNpxPath(anchorDir) || isEphemeralDlxOrNpxPath(resolvedAnchor)) {
    return 'npx-ephemeral';
  }

  if (hasGitAncestor(resolvedAnchor, platform, fileSystem)) {
    return 'git-source';
  }

  // For non-Electron/npx/git anchors, require verified package.json name === '@deepseek-ai/dsh'
  if (anchorPackageJson !== null && anchorPkgName !== '@deepseek-ai/dsh') {
    return 'unknown';
  }

  if (isPnpmGlobalPath(anchorDir) || isPnpmGlobalPath(resolvedAnchor)) {
    return 'pnpm-global';
  }

  // Require explicit global npm install evidence before enabling self-upgrade
  if (isExplicitNpmGlobalPath(anchorDir, env) || isExplicitNpmGlobalPath(resolvedAnchor, env)) {
    return 'npm-global';
  }

  return 'unknown';
}

function resolveDshHomeForPlatform(
  override: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
): string {
  if (override !== undefined && CONTROL_CHARS_RE.test(override)) {
    throw new SecurityValidationError(
      'INVALID_DSH_HOME',
      `DSH_HOME override contains forbidden control characters: ${JSON.stringify(override)}`,
    );
  }
  if (env.DSH_HOME !== undefined && CONTROL_CHARS_RE.test(env.DSH_HOME)) {
    throw new SecurityValidationError(
      'INVALID_DSH_HOME',
      `DSH_HOME environment variable contains forbidden control characters: ${JSON.stringify(env.DSH_HOME)}`,
    );
  }
  if (platform === process.platform && homeDir === os.homedir()) {
    return resolveDshHomeDir(override, env);
  }
  const p = getPathModule(platform);
  const raw = override?.trim() || env.DSH_HOME?.trim() || p.join(homeDir, '.dsh');
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new SecurityValidationError(
      'INVALID_DSH_HOME',
      `Resolved DSH_HOME path contains forbidden control characters: ${JSON.stringify(raw)}`,
    );
  }
  return p.resolve(raw);
}

function resolveProfileDirForPlatform(
  dshHomeDir: string,
  profile: string,
  platform: NodeJS.Platform,
): string {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  if (platform === process.platform) {
    return resolveProfileDir(dshHomeDir, safeProfile);
  }
  const p = getPathModule(platform);
  return p.join(dshHomeDir, 'profiles', safeProfile);
}

/**
 * Detects the local DSH host environment, distribution form, active profile,
 * DSH version/channel, install directory, and Node.js runtime.
 */
export async function detectHostEnvironment(
  options: DetectHostOptions = {},
  deps: HostDetectorDeps = {},
): Promise<HostEnvironmentInfo> {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? os.homedir();
  const execPath = deps.execPath ?? process.execPath;
  const versions = deps.versions ?? process.versions;
  const cwd = deps.cwd ?? process.cwd();
  const now = deps.now ?? (() => new Date());
  const fileSystem = deps.fs ?? defaultHostDetectorFs;

  if (env.DSH_INSTALL_DIR !== undefined && CONTROL_CHARS_RE.test(env.DSH_INSTALL_DIR)) {
    throw new SecurityValidationError(
      'INVALID_TARGET_PATH',
      `DSH_INSTALL_DIR contains forbidden control characters: ${JSON.stringify(env.DSH_INSTALL_DIR)}`,
    );
  }

  const dshHomeDir = resolveDshHomeForPlatform(options.dshHomeDir, env, platform, homeDir);
  const availableProfiles = discoverAvailableProfiles(dshHomeDir, platform, fileSystem);

  const anchorPackageJson = deps.resolveDshPackageJsonPath
    ? deps.resolveDshPackageJsonPath()
    : defaultResolveDshPackageJsonPath(platform, env, cwd, fileSystem);

  const installDir =
    detectInstallDirFromAnchor(
      anchorPackageJson,
      deps.installDir !== undefined ? deps.installDir : env.DSH_INSTALL_DIR?.trim() || undefined,
      platform,
    ) ?? extractMacOsElectronAppRoot(execPath, platform, versions);

  const electronHint =
    Boolean(versions.electron) ||
    isElectronBinaryPath(execPath) ||
    isElectronBinaryPath(installDir) ||
    hasElectronAppUpdateYml(installDir, deps.appUpdateYmlPath, platform, fileSystem);

  let activeProfile: string;
  if (options.profile !== undefined) {
    activeProfile = validateSafeIdentifier(options.profile, 'profile');
  } else if (env.DSH_PROFILE?.trim()) {
    activeProfile = validateSafeIdentifier(env.DSH_PROFILE.trim(), 'profile');
  } else if (electronHint) {
    activeProfile = 'desktop';
  } else if (availableProfiles.includes('web')) {
    activeProfile = 'web';
  } else if (availableProfiles.includes('desktop')) {
    activeProfile = 'desktop';
  } else if (availableProfiles.includes('default')) {
    activeProfile = 'default';
  } else {
    activeProfile = availableProfiles[0] ?? 'default';
  }

  const profileDir = resolveProfileDirForPlatform(dshHomeDir, activeProfile, platform);
  const anchorPkg = anchorPackageJson ? readPackageJsonSafe(anchorPackageJson, fileSystem) : null;

  const distribution = classifyDistribution({
    activeProfile,
    versions,
    execPath,
    installDir,
    anchorPackageJson,
    anchorPkgName: anchorPkg?.name,
    appUpdateYmlPath: deps.appUpdateYmlPath,
    env,
    platform,
    fileSystem,
  });

  const rawVersion =
    deps.hostDshVersion?.trim() ||
    env.DSH_VERSION?.trim() ||
    env.DSH_CLIENT_VERSION?.trim() ||
    (anchorPkg?.name === '@deepseek-ai/dsh' ? anchorPkg.version?.trim() : undefined) ||
    '0.0.0';
  const dshVersion = semver.valid(rawVersion) ?? '0.0.0';
  const dshChannel = inferDshChannel(dshVersion, env.DSH_CHANNEL);

  const nodeRuntime = await discoverNodeRuntime(deps, installDir);
  const canSelfUpgradeHostBinary = distribution === 'npm-global' || distribution === 'pnpm-global';

  return {
    platform,
    arch,
    distribution,
    dshVersion,
    dshChannel,
    installDir,
    dshHomeDir,
    activeProfile,
    profileDir,
    availableProfiles,
    nodeRuntime,
    canSelfUpgradeHostBinary,
    detectedAt: now().toISOString(),
  };
}
