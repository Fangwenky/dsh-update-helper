import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveProfileControlFiles, resolveQuarantineFile } from '../../src/core/index.js';
import {
  listQuarantined,
  quarantinePlugins,
  restoreQuarantinedPlugin,
  restoreQuarantinedPlugins,
} from '../../src/tx/quarantineStore.js';
import {
  applyQuarantineOverridesYaml,
  findFatalRecoveryBakFiles,
  listCordisPatchEntries,
  mergeFatalRecoveryBackupYaml,
  patchCordisYaml,
} from '../../src/tx/yamlPatcher.js';

const SAMPLE_CORDIS_YAML = `# User top-level comment
- insert:
    - id: dsh-update-helper
      name: 'dsh-update-helper'
      # Anti-double-mount guard must keep !!js tag
      disabled: !!js "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && (e.options.name === 'dsh-update-helper' || e.options.name === '@fangwenky/dsh-update-helper') && !e.disabled)"
    - id: legacy-plugin
      name: legacy-plugin
      # Keep user settings intact!
      config:
        endpoint: https://example.invalid
        retries: 3
`;

describe('tx/yamlPatcher & tx/quarantineStore', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-tx-quarantine-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('patches plugin disabled flags losslessly while preserving comments, config blocks, and !!js tags', () => {
    const result = patchCordisYaml(SAMPLE_CORDIS_YAML, [
      { packageName: 'legacy-plugin', enabled: false },
      { packageName: 'unlisted-plugin', enabled: false },
    ]);

    expect(result.updatedPackages).toEqual(['legacy-plugin']);
    expect(result.insertedOverrides).toEqual(['unlisted-plugin']);
    expect(result.preservedJsTags).toBe(1);

    // Comments and !!js tag MUST survive intact on a single line.
    expect(result.yaml).toContain('# User top-level comment');
    expect(result.yaml).toContain('# Anti-double-mount guard must keep !!js tag');
    expect(result.yaml).toContain('# Keep user settings intact!');
    expect(result.yaml).toContain('endpoint: https://example.invalid');
    expect(result.yaml).toContain('retries: 3');
    expect(result.yaml).toContain(
      `disabled: !!js "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && (e.options.name === 'dsh-update-helper' || e.options.name === '@fangwenky/dsh-update-helper') && !e.disabled)"`,
    );

    const entries = listCordisPatchEntries(result.yaml);
    const helper = entries.find((e) => e.name === 'dsh-update-helper');
    const legacy = entries.find((e) => e.name === 'legacy-plugin');
    const unlisted = entries.find((e) => e.name === 'unlisted-plugin');
    expect(helper?.hasJsDisabledGuard).toBe(true);
    expect(legacy?.disabled).toBe(true);
    expect(unlisted?.disabled).toBe(true);

    // Re-enabling legacy-plugin flips disabled to false without touching !!js tag.
    const reEnabled = patchCordisYaml(result.yaml, [
      { packageName: 'legacy-plugin', enabled: true },
    ]);
    expect(reEnabled.preservedJsTags).toBe(1);
    const afterEntries = listCordisPatchEntries(reEnabled.yaml);
    expect(afterEntries.find((e) => e.name === 'legacy-plugin')?.disabled).toBe(false);
  });

  it('recognizes official fatal-recovery cordis.patch.yml.bak-* files and merges entries safely', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    await fs.promises.mkdir(control.profileDir, { recursive: true });

    const profileBak = path.join(control.profileDir, 'cordis.patch.yml.bak-20260401T120000Z');
    const globalBak = path.join(tmpDir, 'cordis.patch.yml.bak-20260401T110000Z');
    await fs.promises.writeFile(profileBak, SAMPLE_CORDIS_YAML, 'utf8');
    await fs.promises.writeFile(
      globalBak,
      '- insert:\n    - id: global-ext\n      name: global-ext\n',
      'utf8',
    );

    const baks = await findFatalRecoveryBakFiles(tmpDir, 'desktop');
    expect(baks).toHaveLength(2);
    expect(baks.map((b) => b.scope).sort()).toEqual(['global', 'profile']);

    // Simulate fatal-recovery stripping `legacy-plugin` while leaving only `dsh-update-helper`.
    const minimalCurrent = `- insert:
    - id: dsh-update-helper
      name: 'dsh-update-helper'
      disabled: !!js "[...ctx.loader.entries()].some((e) => e.options.id !== 'dsh-update-helper' && !e.disabled)"
`;
    const merged = mergeFatalRecoveryBackupYaml(minimalCurrent, SAMPLE_CORDIS_YAML);
    expect(merged.restoredEntries).toContain('legacy-plugin');
    expect(merged.yaml).toContain('disabled: !!js');
    expect(merged.yaml).toContain('endpoint: https://example.invalid');
  });

  it('quarantines and restores plugins via quarantineStore without losing user plugin config', async () => {
    const control = resolveProfileControlFiles(tmpDir, 'desktop');
    await fs.promises.mkdir(control.profileDir, { recursive: true });
    await fs.promises.writeFile(control.cordisPatch, SAMPLE_CORDIS_YAML, 'utf8');

    const quarantined = await quarantinePlugins(
      tmpDir,
      'desktop',
      [
        {
          id: 'legacy-plugin',
          packageName: 'legacy-plugin',
          previousVersion: '1.0.0',
          previousEnabled: true,
          reason: 'Uses removed agentCarrier API in DSH 0.4.0-alpha.1',
          targetDshVersion: '0.4.0-alpha.1',
          snapshotId: 'snap-20260401-abcd1234',
        },
      ],
      { now: () => new Date('2026-04-01T12:00:00.000Z') },
    );

    expect(quarantined).toHaveLength(1);
    expect(fs.existsSync(resolveQuarantineFile(tmpDir, 'desktop'))).toBe(true);

    const listed = await listQuarantined(tmpDir, 'desktop');
    expect(listed).toHaveLength(1);
    expect(listed[0]?.packageName).toBe('legacy-plugin');
    expect(listed[0]?.previousVersion).toBe('1.0.0');

    // Verify cordis.patch.yml appended a dedicated quarantine marker override while keeping config & !!js tag intact.
    const afterQuarantineYaml = await fs.promises.readFile(control.cordisPatch, 'utf8');
    expect(afterQuarantineYaml).toContain('endpoint: https://example.invalid');
    expect(afterQuarantineYaml).toContain('disabled: !!js');
    expect(afterQuarantineYaml).toContain('dsh-update-helper:quarantine:legacy-plugin');
    const afterQEntries = listCordisPatchEntries(afterQuarantineYaml).filter(
      (e) => e.name === 'legacy-plugin',
    );
    expect(afterQEntries[afterQEntries.length - 1]?.disabled).toBe(true);

    // If upgradeBeforeRestore fails, plugin stays quarantined and error is reported cleanly.
    const failedRestore = await restoreQuarantinedPlugins(
      tmpDir,
      'desktop',
      { packageNames: ['legacy-plugin'], upgradeBeforeRestore: true },
      {
        upgradePlugin: async () => {
          throw new Error('registry offline');
        },
      },
    );
    expect(failedRestore.restored).toEqual([]);
    expect(failedRestore.failed).toEqual([
      { packageName: 'legacy-plugin', error: 'registry offline' },
    ]);
    expect(await listQuarantined(tmpDir, 'desktop')).toHaveLength(1);

    // Restore without upgrade succeeds and cleanly removes the quarantine override marker!
    const restored = await restoreQuarantinedPlugin(tmpDir, 'desktop', 'legacy-plugin');
    expect(restored.restored).toEqual(['legacy-plugin']);
    expect(restored.failed).toEqual([]);
    expect(await listQuarantined(tmpDir, 'desktop')).toEqual([]);

    const afterRestoreYaml = await fs.promises.readFile(control.cordisPatch, 'utf8');
    expect(afterRestoreYaml).not.toContain('dsh-update-helper:quarantine:legacy-plugin');
    expect(
      listCordisPatchEntries(afterRestoreYaml).find((e) => e.name === 'legacy-plugin')?.disabled,
    ).toBe(false);
    expect(afterRestoreYaml).toContain('disabled: !!js');
  });

  it('auto-initializes null `plugins:` mapping on root YAMLMap for both patchCordisYaml and applyQuarantineOverridesYaml', () => {
    const nullPluginsRoot = '# Profile root map with empty plugins\nplugins:\n';

    const patched = patchCordisYaml(nullPluginsRoot, [
      { packageName: '@anionex/dsh-vision-toolkit', enabled: false },
    ]);
    expect(patched.insertedOverrides).toEqual(['@anionex/dsh-vision-toolkit']);
    expect(
      listCordisPatchEntries(patched.yaml).find(
        (entry) => entry.name === '@anionex/dsh-vision-toolkit',
      )?.disabled,
    ).toBe(true);

    const quarantined = applyQuarantineOverridesYaml(nullPluginsRoot, [
      { packageName: '@nanmicoder/dsh-agent-teams', id: 'agent-teams' },
    ]);
    expect(quarantined.insertedOverrides).toEqual(['@nanmicoder/dsh-agent-teams']);
    expect(quarantined.yaml).toContain('dsh-update-helper:quarantine:@nanmicoder/dsh-agent-teams');
    expect(
      listCordisPatchEntries(quarantined.yaml).find(
        (entry) => entry.name === '@nanmicoder/dsh-agent-teams',
      )?.disabled,
    ).toBe(true);
  });
});
