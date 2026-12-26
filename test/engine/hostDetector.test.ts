import { describe, expect, it } from 'vitest';
import {
  type HostDetectorFs,
  detectHostEnvironment,
  discoverNodeRuntime,
  inferDshChannel,
} from '../../src/engine/hostDetector.js';

function createMemoryFs(
  files: Record<string, string>,
  dirs: readonly string[] = [],
): HostDetectorFs {
  const normalizedFiles = new Map<string, string>();
  for (const [k, v] of Object.entries(files)) {
    normalizedFiles.set(k.replace(/\\/g, '/'), v);
  }
  const normalizedDirs = new Set<string>(
    dirs.map((d) => d.replace(/\\/g, '/').replace(/\/+$/, '')),
  );

  // Auto-populate parent directories for files and explicitly supplied directories
  for (const entryPath of [...normalizedFiles.keys(), ...normalizedDirs]) {
    const parts = entryPath.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join('/');
      if (ancestor.length > 0) {
        normalizedDirs.add(ancestor);
      }
    }
  }

  return {
    existsSync(filePath: string): boolean {
      const key = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
      return normalizedFiles.has(key) || normalizedDirs.has(key);
    },
    isDirectorySync(dirPath: string): boolean {
      const key = dirPath.replace(/\\/g, '/').replace(/\/+$/, '');
      return normalizedDirs.has(key);
    },
    readdirSync(dirPath: string): readonly string[] {
      const prefix = `${dirPath.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
      const children = new Set<string>();
      for (const candidate of [...normalizedFiles.keys(), ...normalizedDirs]) {
        if (candidate.startsWith(prefix)) {
          const rest = candidate.slice(prefix.length);
          const first = rest.split('/')[0];
          if (first) {
            children.add(first);
          }
        }
      }
      return [...children];
    },
    readFileSync(filePath: string): string {
      const key = filePath.replace(/\\/g, '/');
      const content = normalizedFiles.get(key);
      if (content === undefined) {
        throw new Error(`ENOENT: ${filePath}`);
      }
      return content;
    },
  };
}

describe('hostDetector', () => {
  it('detects electron-desktop and forbids self-upgrading host binary', async () => {
    const memFs = createMemoryFs(
      {
        '/Applications/DeepSeek Harness.app/Contents/Resources/app-update.yml':
          'provider: generic\n',
        '/Applications/DeepSeek Harness.app/Contents/Resources/node/bin/node': '',
        '/Users/alice/.dsh/profiles/desktop/package.json': '{}',
        '/Users/alice/.dsh/profiles/web/package.json': '{}',
      },
      ['/Users/alice/.dsh/profiles/desktop', '/Users/alice/.dsh/profiles/web'],
    );

    const env = await detectHostEnvironment(
      {},
      {
        platform: 'darwin',
        arch: 'arm64',
        homeDir: '/Users/alice',
        env: { PATH: '' },
        execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
        versions: { node: '22.14.0', electron: '35.0.0' },
        installDir: '/Applications/DeepSeek Harness.app',
        hostDshVersion: '0.3.0-rc.2',
        fs: memFs,
        probeNodeVersion: async (exe) => (exe.includes('DeepSeek Harness.app') ? '22.15.0' : null),
      },
    );

    expect(env.distribution).toBe('electron-desktop');
    expect(env.canSelfUpgradeHostBinary).toBe(false);
    expect(env.activeProfile).toBe('desktop');
    expect(env.availableProfiles).toEqual(['desktop', 'web']);
    expect(env.dshVersion).toBe('0.3.0-rc.2');
    expect(env.dshChannel).toBe('next');
    expect(env.nodeRuntime.source).toBe('desktop-bundled');
    expect(env.nodeRuntime.version).toBe('22.15.0');
  });

  it('detects npm-global, pnpm-global, npx-ephemeral, git-source, and unknown distributions', async () => {
    // 1. npm-global
    const npmFs = createMemoryFs({
      '/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json': JSON.stringify({
        name: '@deepseek-ai/dsh',
        version: '0.3.0',
      }),
      '/home/dev/.dsh/profiles/web/package.json': '{}',
    });
    const npmEnv = await detectHostEnvironment(
      {},
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        execPath: '/usr/bin/node',
        versions: { node: '22.12.0' },
        fs: npmFs,
        resolveDshPackageJsonPath: () =>
          '/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json',
      },
    );
    expect(npmEnv.distribution).toBe('npm-global');
    expect(npmEnv.canSelfUpgradeHostBinary).toBe(true);
    expect(npmEnv.dshVersion).toBe('0.3.0');
    expect(npmEnv.dshChannel).toBe('latest');

    // 2. pnpm-global
    const pnpmFs = createMemoryFs({
      '/home/dev/.local/share/pnpm/global/5/node_modules/@deepseek-ai/dsh/package.json':
        JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-alpha.1' }),
    });
    const pnpmEnv = await detectHostEnvironment(
      { profile: 'web' },
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        execPath: '/usr/bin/node',
        versions: { node: '24.22.3' },
        fs: pnpmFs,
        resolveDshPackageJsonPath: () =>
          '/home/dev/.local/share/pnpm/global/5/node_modules/@deepseek-ai/dsh/package.json',
      },
    );
    expect(pnpmEnv.distribution).toBe('pnpm-global');
    expect(pnpmEnv.canSelfUpgradeHostBinary).toBe(true);
    expect(pnpmEnv.dshChannel).toBe('alpha');

    // 3. npx-ephemeral
    const npxFs = createMemoryFs({
      '/home/dev/.npm/_npx/ab12cd34/node_modules/@deepseek-ai/dsh/package.json': JSON.stringify({
        name: '@deepseek-ai/dsh',
        version: '0.3.0',
      }),
    });
    const npxEnv = await detectHostEnvironment(
      { profile: 'cli' },
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        execPath: '/usr/bin/node',
        versions: { node: '22.12.0' },
        fs: npxFs,
        resolveDshPackageJsonPath: () =>
          '/home/dev/.npm/_npx/ab12cd34/node_modules/@deepseek-ai/dsh/package.json',
      },
    );
    expect(npxEnv.distribution).toBe('npx-ephemeral');
    expect(npxEnv.canSelfUpgradeHostBinary).toBe(false);

    // 4. git-source
    const gitFs = createMemoryFs(
      {
        '/home/dev/repos/deepseek-harness/packages/dsh/package.json': JSON.stringify({
          name: '@deepseek-ai/dsh',
          version: '0.4.0-nightly.20261225',
        }),
      },
      ['/home/dev/repos/deepseek-harness/.git'],
    );
    const gitEnv = await detectHostEnvironment(
      { profile: 'dev' },
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        execPath: '/usr/bin/node',
        versions: { node: '22.12.0' },
        fs: gitFs,
        resolveDshPackageJsonPath: () =>
          '/home/dev/repos/deepseek-harness/packages/dsh/package.json',
      },
    );
    expect(gitEnv.distribution).toBe('git-source');
    expect(gitEnv.canSelfUpgradeHostBinary).toBe(false);
    expect(gitEnv.dshChannel).toBe('nightly');

    // 5. unknown
    const unknownEnv = await detectHostEnvironment(
      { profile: 'web' },
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        execPath: '/usr/bin/node',
        versions: { node: '22.12.0' },
        fs: createMemoryFs({}),
        resolveDshPackageJsonPath: () => null,
      },
    );
    expect(unknownEnv.distribution).toBe('unknown');
    expect(unknownEnv.canSelfUpgradeHostBinary).toBe(false);
  });

  it('respects DSH_HOME env var and discovers Windows Desktop bundled Node when PATH lacks Node >= 20', async () => {
    const winFs = createMemoryFs({
      'C:\\OldNode\\node.exe': '',
      'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\node\\node.exe': '',
    });

    const runtime = await discoverNodeRuntime(
      {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: {
          PATH: 'C:\\OldNode;C:\\Windows\\System32',
          LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
        },
        execPath:
          'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe',
        versions: { node: '22.12.0', electron: '35.0.0' },
        fs: winFs,
        probeNodeVersion: async (exe) => {
          if (exe.includes('OldNode')) return '18.20.4';
          if (exe.includes('DeepSeek Harness')) return '24.22.3';
          return null;
        },
      },
      'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness',
    );

    expect(runtime.source).toBe('desktop-bundled');
    expect(runtime.version).toBe('24.22.3');
    expect(runtime.executablePath).toContain('node.exe');

    const env = await detectHostEnvironment(
      {},
      {
        platform: 'linux',
        homeDir: '/home/alice',
        env: { DSH_HOME: '/custom/dsh-home' },
        execPath: '/usr/bin/node',
        versions: { node: '22.15.0' },
        fs: createMemoryFs({}, ['/custom/dsh-home/profiles/custom-web']),
        resolveDshPackageJsonPath: () => null,
      },
    );
    expect(env.dshHomeDir).toBe('/custom/dsh-home');
    expect(env.activeProfile).toBe('custom-web');
    expect(env.availableProfiles).toEqual(['custom-web']);
  });

  it('infers release channels accurately', () => {
    expect(inferDshChannel('0.3.0')).toBe('latest');
    expect(inferDshChannel('0.3.0-rc.2')).toBe('next');
    expect(inferDshChannel('0.4.0-alpha.1')).toBe('alpha');
    expect(inferDshChannel('0.4.0-nightly.1')).toBe('nightly');
    expect(inferDshChannel('0.4.0-exp.1')).toBe('custom');
    expect(inferDshChannel('0.3.0', 'alpha')).toBe('alpha');
  });

  it('[P1-5, P1-6, P2-3] guards canSelfUpgradeHostBinary, classifies pnpm dlx, skips escaping profile symlinks, and strips Windows PATH quotes', async () => {
    // 1. Trailing-slashless Windows Electron install dir & Linux deepseek-harness -> electron-desktop
    const winDesktopEnv = await detectHostEnvironment(
      { profile: 'web' },
      {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: { PATH: '"C:\\Program Files\\nodejs"' },
        execPath:
          'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe',
        installDir: 'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness',
        versions: { node: '22.14.0' },
        fs: createMemoryFs({ 'C:\\Program Files\\nodejs\\node.exe': '' }),
        probeNodeVersion: async (exe) =>
          exe === 'C:\\Program Files\\nodejs\\node.exe' ? '22.15.0' : null,
      },
    );
    expect(winDesktopEnv.distribution).toBe('electron-desktop');
    expect(winDesktopEnv.canSelfUpgradeHostBinary).toBe(false);
    expect(winDesktopEnv.nodeRuntime.source).toBe('system-path');
    expect(winDesktopEnv.nodeRuntime.executablePath).toBe('C:\\Program Files\\nodejs\\node.exe');

    // 2. pnpm dlx classified as npx-ephemeral BEFORE pnpm-global
    const dlxFs = createMemoryFs({
      '/home/dev/.local/share/pnpm/dlx/abc123/node_modules/@deepseek-ai/dsh/package.json':
        JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0' }),
    });
    const dlxEnv = await detectHostEnvironment(
      { profile: 'web' },
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        execPath: '/usr/bin/node',
        versions: { node: '22.14.0' },
        fs: dlxFs,
        resolveDshPackageJsonPath: () =>
          '/home/dev/.local/share/pnpm/dlx/abc123/node_modules/@deepseek-ai/dsh/package.json',
      },
    );
    expect(dlxEnv.distribution).toBe('npx-ephemeral');
    expect(dlxEnv.canSelfUpgradeHostBinary).toBe(false);

    // 3. Unrecognized anchor path, missing pkg.name, or @deepseek-ai/dsh-plugin-foo boundary falls back to unknown
    const mysteryFs = createMemoryFs({
      '/tmp/random-dir/package.json': JSON.stringify({ name: 'not-dsh', version: '1.0.0' }),
      '/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json': JSON.stringify({
        version: '0.3.0',
      }),
      '/usr/local/lib/node_modules/@deepseek-ai/dsh-plugin-foo/package.json': JSON.stringify({
        name: '@deepseek-ai/dsh',
        version: '0.3.0',
      }),
    });
    const mysteryEnv = await detectHostEnvironment(
      { profile: 'web' },
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        execPath: '/usr/bin/node',
        versions: { node: '22.14.0' },
        fs: mysteryFs,
        resolveDshPackageJsonPath: () => '/tmp/random-dir/package.json',
      },
    );
    expect(mysteryEnv.distribution).toBe('unknown');
    expect(mysteryEnv.canSelfUpgradeHostBinary).toBe(false);

    // Missing `name` in global anchor package.json must return unknown and NOT adopt its version
    const missingNameEnv = await detectHostEnvironment(
      { profile: 'web' },
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        execPath: '/usr/bin/node',
        versions: { node: '22.14.0' },
        fs: mysteryFs,
        resolveDshPackageJsonPath: () =>
          '/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json',
      },
    );
    expect(missingNameEnv.distribution).toBe('unknown');
    expect(missingNameEnv.canSelfUpgradeHostBinary).toBe(false);
    expect(missingNameEnv.dshVersion).toBe('0.0.0');

    // Sibling prefix @deepseek-ai/dsh-plugin-foo must NOT match /node_modules/@deepseek-ai/dsh boundary
    const pluginPrefixEnv = await detectHostEnvironment(
      { profile: 'web' },
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        execPath: '/usr/bin/node',
        versions: { node: '22.14.0' },
        fs: mysteryFs,
        resolveDshPackageJsonPath: () =>
          '/usr/local/lib/node_modules/@deepseek-ai/dsh-plugin-foo/package.json',
      },
    );
    expect(pluginPrefixEnv.distribution).toBe('unknown');
    expect(pluginPrefixEnv.canSelfUpgradeHostBinary).toBe(false);

    // 4. Escaping profile symlink skipped safely via realpathSync check
    const baseMemFs = createMemoryFs({}, [
      '/home/dev/.dsh/profiles/safe',
      '/home/dev/.dsh/profiles/escaped',
    ]);
    const symlinkFs: HostDetectorFs = {
      ...baseMemFs,
      realpathSync: (p) => (p.endsWith('/escaped') ? '/etc/passwd' : p),
    };
    const profileEnv = await detectHostEnvironment(
      {},
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        execPath: '/usr/bin/node',
        versions: { node: '22.14.0' },
        fs: symlinkFs,
        resolveDshPackageJsonPath: () => null,
      },
    );
    expect(profileEnv.availableProfiles).toEqual(['safe']);

    // 5. Electron fallback without PATH/bundled Node never returns GUI binary with node >= 20
    const electronNoNode = await discoverNodeRuntime({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '' },
      execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      versions: { node: '22.14.0', electron: '35.0.0' },
      fs: createMemoryFs({}),
    });
    expect(electronNoNode.version).toBe('0.0.0');
    expect(electronNoNode.executablePath).toBe('');

    // 6. Control chars before trim rejected in DSH_HOME and DSH_INSTALL_DIR
    await expect(
      detectHostEnvironment(
        {},
        {
          platform: 'linux',
          homeDir: '/home/dev',
          env: { DSH_HOME: '\n/home/dev/.dsh' },
          fs: createMemoryFs({}),
        },
      ),
    ).rejects.toThrow();
    await expect(
      detectHostEnvironment(
        {},
        {
          platform: 'linux',
          homeDir: '/home/dev',
          env: { DSH_INSTALL_DIR: '/opt/dsh\u0000' },
          fs: createMemoryFs({}),
        },
      ),
    ).rejects.toThrow();
  });

  it('reads DSH_CLIENT_VERSION (with DSH_VERSION precedence), extracts outermost macOS .app installDir, and filters node_modules & dotfiles from availableProfiles', async () => {
    const macFs = createMemoryFs(
      {
        '/Users/alice/.dsh/profiles/acp/package.json': '{}',
        '/Users/alice/.dsh/profiles/desktop/package.json': '{}',
        '/Users/alice/.dsh/profiles/web/package.json': '{}',
        '/Users/alice/.dsh/profiles/.DS_Store': '',
      },
      [
        '/Users/alice/.dsh/profiles/acp',
        '/Users/alice/.dsh/profiles/desktop',
        '/Users/alice/.dsh/profiles/web',
        '/Users/alice/.dsh/profiles/node_modules',
        '/Users/alice/.dsh/profiles/.cache',
      ],
    );

    // 1. Real macOS Electron main binary + DSH_CLIENT_VERSION=0.3.0-rc.5 + installDir omitted
    const mainBinaryEnv = await detectHostEnvironment(
      {},
      {
        platform: 'darwin',
        arch: 'arm64',
        homeDir: '/Users/alice',
        env: { DSH_CLIENT_VERSION: '0.3.0-rc.5', PATH: '' },
        execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
        versions: { node: '22.14.0', electron: '35.0.0' },
        fs: macFs,
        resolveDshPackageJsonPath: () => null,
      },
    );
    expect(mainBinaryEnv.dshVersion).toBe('0.3.0-rc.5');
    expect(mainBinaryEnv.dshChannel).toBe('next');
    expect(mainBinaryEnv.installDir).toBe('/Applications/DeepSeek Harness.app');
    expect(mainBinaryEnv.distribution).toBe('electron-desktop');
    expect(mainBinaryEnv.canSelfUpgradeHostBinary).toBe(false);
    expect(mainBinaryEnv.availableProfiles).toEqual(['acp', 'desktop', 'web']);

    // 2. Nested macOS Helper .app inside Contents/Frameworks resolves OUTERMOST .app root
    const helperBinaryEnv = await detectHostEnvironment(
      {},
      {
        platform: 'darwin',
        arch: 'arm64',
        homeDir: '/Users/alice',
        env: { DSH_CLIENT_VERSION: '0.3.0-rc.5', PATH: '' },
        execPath:
          '/Applications/DeepSeek Harness.app/Contents/Frameworks/DeepSeek Harness Helper.app/Contents/MacOS/DeepSeek Harness Helper',
        versions: { node: '22.14.0' },
        fs: macFs,
        resolveDshPackageJsonPath: () => null,
      },
    );
    expect(helperBinaryEnv.installDir).toBe('/Applications/DeepSeek Harness.app');
    expect(helperBinaryEnv.distribution).toBe('electron-desktop');
    expect(helperBinaryEnv.canSelfUpgradeHostBinary).toBe(false);
    expect(helperBinaryEnv.dshVersion).toBe('0.3.0-rc.5');

    // 3. DSH_VERSION still takes precedence over DSH_CLIENT_VERSION
    const precedenceEnv = await detectHostEnvironment(
      {},
      {
        platform: 'darwin',
        arch: 'arm64',
        homeDir: '/Users/alice',
        env: { DSH_VERSION: '0.3.2', DSH_CLIENT_VERSION: '0.3.0-rc.5', PATH: '' },
        execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
        versions: { node: '22.14.0', electron: '35.0.0' },
        fs: macFs,
        resolveDshPackageJsonPath: () => null,
      },
    );
    expect(precedenceEnv.dshVersion).toBe('0.3.2');
    expect(precedenceEnv.dshChannel).toBe('latest');
  });
});
