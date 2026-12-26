import fs from 'node:fs';
import path from 'node:path';
import {
  Document,
  Pair,
  Scalar,
  type ScalarTag,
  YAMLMap,
  YAMLSeq,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
} from 'yaml';
import {
  assertPathWithinRoot,
  atomicWriteFile,
  resolveProfileControlFiles,
  validateNpmPackageName,
  validateSafeIdentifier,
} from '../core/index.js';

export const YAML_JS_TAG = 'tag:yaml.org,2002:js' as const;

export const FATAL_RECOVERY_BAK_RE = /^cordis\.patch\.yml\.bak-(.+)$/;

const JS_CUSTOM_TAG: ScalarTag = {
  tag: YAML_JS_TAG,
  identify: () => false,
  resolve(str: string): string {
    return str;
  },
};

export interface PluginPatchUpdate {
  readonly packageName: string;
  readonly id?: string;
  readonly enabled: boolean;
  /** When true, only modifies existing entries and does not append a new override. */
  readonly onlyIfExists?: boolean;
}

export interface CordisPatchPluginEntry {
  readonly id?: string;
  readonly name?: string;
  readonly disabled: boolean;
  readonly hasJsDisabledGuard: boolean;
  readonly disabledExpression?: string;
  readonly operation: 'insert' | 'update' | 'patch' | 'plugins' | 'root';
}

export interface FatalRecoveryBakFile {
  readonly path: string;
  readonly fileName: string;
  readonly scope: 'global' | 'profile';
  readonly timestampLabel: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface PatchCordisResult {
  readonly yaml: string;
  readonly updatedPackages: readonly string[];
  readonly insertedOverrides: readonly string[];
  readonly preservedJsTags: number;
}

export interface ParseCordisResult {
  readonly doc: Document;
  readonly errors: readonly string[];
}

/**
 * Parses a `cordis.patch.yml` document while preserving comments and `!!js` custom tags.
 */
export function parseCordisDocument(rawYaml: string): ParseCordisResult {
  const doc = parseDocument(rawYaml, {
    customTags: [JS_CUSTOM_TAG],
    keepSourceTokens: true,
  });
  return {
    doc,
    errors: doc.errors.map((err) => err.message),
  };
}

/**
 * Serializes a parsed Cordis YAML document without wrapping long `!!js` expressions.
 */
export function stringifyCordisDocument(doc: Document): string {
  const rendered = doc.toString({ lineWidth: 0 });
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

function getScalarString(map: YAMLMap, key: string): string | undefined {
  const pair = map.items.find(
    (item) => isPair(item) && isScalar(item.key) && item.key.value === key,
  );
  if (!pair || !isPair(pair) || !isScalar(pair.value)) {
    return undefined;
  }
  return typeof pair.value.value === 'string' ? pair.value.value : undefined;
}

function getPairByKey(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find(
    (item): item is Pair => isPair(item) && isScalar(item.key) && item.key.value === key,
  );
}

function isJsTaggedScalar(node: unknown): node is Scalar {
  return isScalar(node) && node.tag === YAML_JS_TAG;
}

function countJsTags(node: unknown): number {
  if (!node) {
    return 0;
  }
  if (isJsTaggedScalar(node)) {
    return 1;
  }
  if (isSeq(node)) {
    return node.items.reduce<number>((sum, item) => sum + countJsTags(item), 0);
  }
  if (isMap(node)) {
    return node.items.reduce<number>((sum, pair) => {
      if (!isPair(pair)) {
        return sum;
      }
      return sum + countJsTags(pair.key) + countJsTags(pair.value);
    }, 0);
  }
  return 0;
}

function readDisabledState(map: YAMLMap): {
  disabled: boolean;
  hasJsDisabledGuard: boolean;
  disabledExpression?: string;
} {
  const disabledPair = getPairByKey(map, 'disabled');
  if (!disabledPair || !disabledPair.value) {
    return { disabled: false, hasJsDisabledGuard: false };
  }
  if (isJsTaggedScalar(disabledPair.value)) {
    return {
      disabled: false,
      hasJsDisabledGuard: true,
      disabledExpression:
        typeof disabledPair.value.value === 'string'
          ? disabledPair.value.value
          : String(disabledPair.value.value ?? ''),
    };
  }
  if (isScalar(disabledPair.value)) {
    return {
      disabled: Boolean(disabledPair.value.value),
      hasJsDisabledGuard: false,
    };
  }
  return { disabled: false, hasJsDisabledGuard: false };
}

function collectPluginMaps(
  doc: Document,
): { map: YAMLMap; operation: CordisPatchPluginEntry['operation'] }[] {
  const results: { map: YAMLMap; operation: CordisPatchPluginEntry['operation'] }[] = [];
  const root = doc.contents;

  if (isSeq(root)) {
    for (const item of root.items) {
      if (!isMap(item)) {
        continue;
      }
      const insertPair = getPairByKey(item, 'insert');
      const updatePair = getPairByKey(item, 'update');
      const patchPair = getPairByKey(item, 'patch');

      if (insertPair) {
        if (isSeq(insertPair.value)) {
          for (const entry of insertPair.value.items) {
            if (isMap(entry)) {
              results.push({ map: entry, operation: 'insert' });
            }
          }
        } else if (isMap(insertPair.value)) {
          results.push({ map: insertPair.value, operation: 'insert' });
        }
        continue;
      }

      if (updatePair) {
        if (isSeq(updatePair.value)) {
          for (const entry of updatePair.value.items) {
            if (isMap(entry)) {
              results.push({ map: entry, operation: 'update' });
            }
          }
        } else if (isMap(updatePair.value)) {
          results.push({ map: updatePair.value, operation: 'update' });
        }
        continue;
      }

      if (patchPair) {
        if (isSeq(patchPair.value)) {
          for (const entry of patchPair.value.items) {
            if (isMap(entry)) {
              results.push({ map: entry, operation: 'patch' });
            }
          }
        } else if (isMap(patchPair.value)) {
          results.push({ map: patchPair.value, operation: 'patch' });
        }
        continue;
      }

      if (getScalarString(item, 'name') || getScalarString(item, 'id')) {
        results.push({ map: item, operation: 'root' });
      }
    }
    return results;
  }

  if (isMap(root)) {
    const pluginsPair = getPairByKey(root, 'plugins');
    if (pluginsPair && isSeq(pluginsPair.value)) {
      for (const entry of pluginsPair.value.items) {
        if (isMap(entry)) {
          results.push({ map: entry, operation: 'plugins' });
        }
      }
    }
  }

  return results;
}

function matchesPluginEntry(map: YAMLMap, packageName: string, id?: string): boolean {
  const entryName = getScalarString(map, 'name');
  const entryId = getScalarString(map, 'id');
  if (entryName === packageName || entryId === packageName) {
    return true;
  }
  if (id && (entryId === id || entryName === id)) {
    return true;
  }
  return false;
}

function setMapDisabledFlag(map: YAMLMap, enabled: boolean): void {
  const existingPair = getPairByKey(map, 'disabled');
  const disabledValue = !enabled;
  if (existingPair) {
    const newScalar = new Scalar(disabledValue);
    existingPair.value = newScalar;
  } else {
    map.add(new Pair(new Scalar('disabled'), new Scalar(disabledValue)));
  }
}

function ensureRootSeq(doc: Document): YAMLSeq {
  if (isSeq(doc.contents)) {
    return doc.contents;
  }
  const seq = new YAMLSeq();
  doc.contents = seq;
  return seq;
}

/**
 * Lists plugin entries declared in a `cordis.patch.yml` document.
 */
export function listCordisPatchEntries(rawYaml: string): readonly CordisPatchPluginEntry[] {
  if (rawYaml.trim().length === 0) {
    return [];
  }
  const { doc, errors } = parseCordisDocument(rawYaml);
  if (errors.length > 0) {
    throw new Error(`Invalid cordis.patch.yml YAML syntax: ${errors.join('; ')}`);
  }

  return collectPluginMaps(doc).map(({ map, operation }) => {
    const state = readDisabledState(map);
    return {
      id: getScalarString(map, 'id'),
      name: getScalarString(map, 'name'),
      disabled: state.disabled,
      hasJsDisabledGuard: state.hasJsDisabledGuard,
      ...(state.disabledExpression !== undefined
        ? { disabledExpression: state.disabledExpression }
        : {}),
      operation,
    };
  });
}

/**
 * Losslessly patches plugin enabled/disabled states inside `cordis.patch.yml` text.
 * Preserves YAML comments, unrelated entries, user plugin config blocks, and `!!js` tags.
 */
export function patchCordisYaml(
  rawYaml: string,
  updates: readonly PluginPatchUpdate[],
): PatchCordisResult {
  const normalizedUpdates = updates.map((u) => ({
    ...u,
    packageName: validateNpmPackageName(u.packageName),
  }));

  const isEmptyInput = rawYaml.trim().length === 0;
  const doc = isEmptyInput
    ? new Document(new YAMLSeq(), { customTags: [JS_CUSTOM_TAG] })
    : (() => {
        const parsed = parseCordisDocument(rawYaml);
        if (parsed.errors.length > 0) {
          throw new Error(`Invalid cordis.patch.yml YAML syntax: ${parsed.errors.join('; ')}`);
        }
        return parsed.doc;
      })();

  const updatedPackages: string[] = [];
  const insertedOverrides: string[] = [];

  for (const update of normalizedUpdates) {
    const existingMaps = collectPluginMaps(doc).filter(({ map }) =>
      matchesPluginEntry(map, update.packageName, update.id),
    );

    if (existingMaps.length > 0) {
      for (const { map } of existingMaps) {
        setMapDisabledFlag(map, update.enabled);
      }
      updatedPackages.push(update.packageName);
      continue;
    }

    if (update.onlyIfExists) {
      continue;
    }

    // Handle top-level map with `plugins: { <pkg>: ... }` if present.
    if (isMap(doc.contents)) {
      const pluginsPair = getPairByKey(doc.contents, 'plugins');
      if (pluginsPair && isMap(pluginsPair.value)) {
        const existingPkgPair = getPairByKey(pluginsPair.value, update.packageName);
        if (existingPkgPair && isMap(existingPkgPair.value)) {
          setMapDisabledFlag(existingPkgPair.value, update.enabled);
          updatedPackages.push(update.packageName);
        } else {
          const entryMap = new YAMLMap();
          entryMap.add(new Pair(new Scalar('disabled'), new Scalar(!update.enabled)));
          pluginsPair.value.add(new Pair(new Scalar(update.packageName), entryMap));
          insertedOverrides.push(update.packageName);
        }
        continue;
      }
    }

    // Standard Cordis patch sequence: append an `- update:` operation.
    const seq = ensureRootSeq(doc);
    const entryMap = new YAMLMap();
    entryMap.add(new Pair(new Scalar('id'), new Scalar(update.id ?? update.packageName)));
    entryMap.add(new Pair(new Scalar('name'), new Scalar(update.packageName)));
    entryMap.add(new Pair(new Scalar('disabled'), new Scalar(!update.enabled)));

    const opMap = new YAMLMap();
    opMap.add(new Pair(new Scalar('update'), entryMap));
    seq.add(opMap);
    insertedOverrides.push(update.packageName);
  }

  const preservedJsTags = countJsTags(doc.contents);
  return {
    yaml: stringifyCordisDocument(doc),
    updatedPackages,
    insertedOverrides,
    preservedJsTags,
  };
}

/**
 * Reads, patches, and atomically writes a `cordis.patch.yml` file inside `dshHomeDir`.
 */
export async function patchCordisPatchFile(
  dshHomeDir: string,
  targetFilePath: string,
  updates: readonly PluginPatchUpdate[],
): Promise<PatchCordisResult> {
  const safePath = assertPathWithinRoot(dshHomeDir, targetFilePath);
  let raw = '';
  try {
    raw = await fs.promises.readFile(safePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw error;
    }
  }

  const patched = patchCordisYaml(raw, updates);
  await atomicWriteFile(safePath, patched.yaml, { dirMode: 0o700, fileMode: 0o600 });
  return patched;
}

/**
 * Discovers official `fatal-recovery.ts` backup files (`cordis.patch.yml.bak-*`) in both
 * global `~/.dsh/` and `~/.dsh/profiles/<profile>/`, sorted newest first.
 */
export async function findFatalRecoveryBakFiles(
  dshHomeDir: string,
  profile: string,
): Promise<readonly FatalRecoveryBakFile[]> {
  const safeProfile = validateSafeIdentifier(profile, 'profile');
  const control = resolveProfileControlFiles(dshHomeDir, safeProfile);
  const dirs: readonly { dir: string; scope: 'global' | 'profile' }[] = [
    { dir: control.profileDir, scope: 'profile' },
    { dir: control.dshHomeDir, scope: 'global' },
  ];

  const found: FatalRecoveryBakFile[] = [];

  for (const { dir, scope } of dirs) {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        continue;
      }
      throw error;
    }

    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const match = FATAL_RECOVERY_BAK_RE.exec(entry.name);
      if (!match) {
        continue;
      }
      const fullPath = assertPathWithinRoot(control.dshHomeDir, path.join(dir, entry.name));
      const stat = await fs.promises.stat(fullPath);
      found.push({
        path: fullPath,
        fileName: entry.name,
        scope,
        timestampLabel: match[1] ?? '',
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    }
  }

  found.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs;
    }
    return b.fileName.localeCompare(a.fileName);
  });

  return found;
}

/**
 * Merges plugin entries from an official `cordis.patch.yml.bak-*` backup back into a current
 * `cordis.patch.yml`, restoring previously removed/disabled entries while preserving comments
 * and any existing `!!js` guards (such as `dsh-update-helper`).
 */
export function mergeFatalRecoveryBackupYaml(
  currentYaml: string,
  backupYaml: string,
): { readonly yaml: string; readonly restoredEntries: readonly string[] } {
  const parsedBackup = parseCordisDocument(backupYaml);
  if (parsedBackup.errors.length > 0) {
    throw new Error(`Invalid backup YAML syntax: ${parsedBackup.errors.join('; ')}`);
  }

  const parsedCurrent =
    currentYaml.trim().length === 0
      ? { doc: new Document(new YAMLSeq(), { customTags: [JS_CUSTOM_TAG] }), errors: [] }
      : parseCordisDocument(currentYaml);
  if (parsedCurrent.errors.length > 0) {
    throw new Error(`Invalid current cordis.patch.yml syntax: ${parsedCurrent.errors.join('; ')}`);
  }

  const currentMaps = collectPluginMaps(parsedCurrent.doc);
  const existingKeys = new Set<string>();
  for (const { map } of currentMaps) {
    const name = getScalarString(map, 'name');
    const id = getScalarString(map, 'id');
    if (name) existingKeys.add(name);
    if (id) existingKeys.add(id);
  }

  const restoredEntries: string[] = [];
  const backupMaps = collectPluginMaps(parsedBackup.doc);
  const seq = ensureRootSeq(parsedCurrent.doc);

  for (const { map: bakMap, operation } of backupMaps) {
    const name = getScalarString(bakMap, 'name');
    const id = getScalarString(bakMap, 'id');
    const key = name ?? id;
    if (!key) {
      continue;
    }

    if (existingKeys.has(key)) {
      // If current entry exists without a !!js guard and backup had it enabled while current disabled it, restore enabled state.
      const bakState = readDisabledState(bakMap);
      const matchingCurrent = currentMaps.find(({ map }) => matchesPluginEntry(map, key, id));
      if (matchingCurrent) {
        const curState = readDisabledState(matchingCurrent.map);
        if (!curState.hasJsDisabledGuard && curState.disabled && !bakState.disabled) {
          setMapDisabledFlag(matchingCurrent.map, true);
          restoredEntries.push(key);
        }
      }
      continue;
    }

    // Entry was removed by fatal recovery — clone it cleanly back into the document.
    const cloned = bakMap.clone() as YAMLMap;
    if (operation === 'insert') {
      const insertSeq = new YAMLSeq();
      insertSeq.add(cloned);
      const opMap = new YAMLMap();
      opMap.add(new Pair(new Scalar('insert'), insertSeq));
      seq.add(opMap);
    } else {
      const opMap = new YAMLMap();
      opMap.add(new Pair(new Scalar(operation === 'patch' ? 'patch' : 'update'), cloned));
      seq.add(opMap);
    }
    existingKeys.add(key);
    restoredEntries.push(key);
  }

  return {
    yaml: stringifyCordisDocument(parsedCurrent.doc),
    restoredEntries,
  };
}
