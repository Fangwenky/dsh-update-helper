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
import { safeReadRegularFileUtf8 } from './lockfile.js';

export const YAML_JS_TAG = 'tag:yaml.org,2002:js' as const;
export const MAX_CORDIS_YAML_BYTES = 512 * 1024;
export const FATAL_RECOVERY_BAK_RE = /^cordis\.patch\.yml\.bak-(.+)$/;
export const QUARANTINE_MARKER_PREFIX = 'dsh-update-helper:quarantine:' as const;

const JS_CUSTOM_TAG: ScalarTag = {
  tag: YAML_JS_TAG,
  identify: () => false,
  resolve(str: string): string {
    return str;
  },
};

export type YamlPatchErrorCode = 'INVALID_YAML_SYNTAX' | 'UNSUPPORTED_YAML_ROOT';

export class YamlPatchError extends Error {
  readonly code: YamlPatchErrorCode;

  constructor(code: YamlPatchErrorCode, message: string) {
    super(message);
    this.name = 'YamlPatchError';
    this.code = code;
  }
}

export interface PluginPatchUpdate {
  readonly packageName: string;
  readonly id?: string;
  readonly enabled: boolean;
  /** When true, only modifies existing entries and does not append a new override. */
  readonly onlyIfExists?: boolean;
}

export interface QuarantineOverrideEntry {
  readonly packageName: string;
  readonly id?: string;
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

interface CollectedPluginRef {
  readonly map: YAMLMap | null;
  readonly ownerPluginsMap?: YAMLMap;
  readonly ownerPair?: Pair;
  readonly mapKey?: string;
  readonly operation: CordisPatchPluginEntry['operation'];
}

function validatePluginIdentifier(name: string): string {
  try {
    return validateNpmPackageName(name);
  } catch {
    return validateSafeIdentifier(name, 'pluginId');
  }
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

function readDisabledState(map: YAMLMap | null): {
  disabled: boolean;
  hasJsDisabledGuard: boolean;
  disabledExpression?: string;
} {
  if (!map) {
    return { disabled: false, hasJsDisabledGuard: false };
  }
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

/**
 * Collects plugin entries from both `YAMLSeq` (insert/update/patch/root) and `YAMLMap`
 * (`plugins: YAMLSeq` or `plugins: YAMLMap`, including null-valued map entries like `foo:`).
 */
function collectPluginRefs(doc: Document): CollectedPluginRef[] {
  const results: CollectedPluginRef[] = [];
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
    if (pluginsPair) {
      if (isSeq(pluginsPair.value)) {
        for (const entry of pluginsPair.value.items) {
          if (isMap(entry)) {
            results.push({ map: entry, operation: 'plugins' });
          }
        }
      } else if (isMap(pluginsPair.value)) {
        for (const pair of pluginsPair.value.items) {
          if (!isPair(pair) || !isScalar(pair.key) || typeof pair.key.value !== 'string') {
            continue;
          }
          results.push({
            map: isMap(pair.value) ? pair.value : null,
            ownerPluginsMap: pluginsPair.value,
            ownerPair: pair,
            mapKey: pair.key.value,
            operation: 'plugins',
          });
        }
      }
    }
  }

  return results;
}

function matchesPluginRef(ref: CollectedPluginRef, packageName: string, id?: string): boolean {
  if (ref.mapKey !== undefined) {
    if (ref.mapKey === packageName || (id !== undefined && ref.mapKey === id)) {
      return true;
    }
  }
  if (!ref.map) {
    return false;
  }
  const entryName = getScalarString(ref.map, 'name');
  const entryId = getScalarString(ref.map, 'id');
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
    existingPair.value = new Scalar(disabledValue);
  } else {
    map.add(new Pair(new Scalar('disabled'), new Scalar(disabledValue)));
  }
}

function setRefDisabledFlag(ref: CollectedPluginRef, enabled: boolean): void {
  if (ref.map) {
    setMapDisabledFlag(ref.map, enabled);
    return;
  }
  // [P1-6]: Handle `plugins:\n  foo:` (null value pair) without throwing `Key foo already set`.
  if (ref.ownerPair) {
    const entryMap = new YAMLMap();
    entryMap.add(new Pair(new Scalar('disabled'), new Scalar(!enabled)));
    ref.ownerPair.value = entryMap;
  }
}

/**
 * Inspects or initializes the root YAML container WITHOUT ever overwriting a non-empty `YAMLMap`.
 */
function resolveOrInitRoot(
  doc: Document,
):
  | { readonly kind: 'seq'; readonly seq: YAMLSeq }
  | { readonly kind: 'map'; readonly map: YAMLMap } {
  const root = doc.contents;
  if (root === null || root === undefined || (isScalar(root) && root.value === null)) {
    const seq = new YAMLSeq();
    doc.contents = seq;
    return { kind: 'seq', seq };
  }
  if (isSeq(root)) {
    return { kind: 'seq', seq: root };
  }
  if (isMap(root)) {
    return { kind: 'map', map: root };
  }
  throw new YamlPatchError(
    'UNSUPPORTED_YAML_ROOT',
    'cordis.patch.yml has an unsupported non-empty root YAML structure (expected sequence or mapping).',
  );
}

function buildQuarantineMarker(packageName: string): string {
  return `${QUARANTINE_MARKER_PREFIX}${packageName}`;
}

function commentContainsExactMarker(comment: string | null | undefined, marker: string): boolean {
  if (!comment) {
    return false;
  }
  return comment.split(/\r?\n/).some((line) => line.trim() === marker);
}

function stripExactMarkerFromComment(
  comment: string | null | undefined,
  marker: string,
): string | null {
  if (!comment) {
    return null;
  }
  const kept = comment.split(/\r?\n/).filter((line) => line.trim() !== marker);
  return kept.length > 0 ? kept.join('\n') : null;
}

function hasQuarantineMarker(
  node: { commentBefore?: string | null; comment?: string | null },
  marker: string,
): boolean {
  return (
    commentContainsExactMarker(node.commentBefore, marker) ||
    commentContainsExactMarker(node.comment, marker)
  );
}

function stripQuarantineMarker(
  node: { commentBefore?: string | null; comment?: string | null },
  marker: string,
): void {
  if (node.commentBefore !== undefined) {
    node.commentBefore = stripExactMarkerFromComment(node.commentBefore, marker);
  }
  if (node.comment !== undefined) {
    node.comment = stripExactMarkerFromComment(node.comment, marker);
  }
}

function parseOrCreateDocument(rawYaml: string): Document {
  if (rawYaml.trim().length === 0) {
    return new Document(new YAMLSeq(), { customTags: [JS_CUSTOM_TAG] });
  }
  const parsed = parseCordisDocument(rawYaml);
  if (parsed.errors.length > 0) {
    throw new YamlPatchError(
      'INVALID_YAML_SYNTAX',
      `Invalid cordis.patch.yml YAML syntax: ${parsed.errors.join('; ')}`,
    );
  }
  return parsed.doc;
}

/**
 * Lists plugin entries declared in a `cordis.patch.yml` document (sequence or map roots).
 */
export function listCordisPatchEntries(rawYaml: string): readonly CordisPatchPluginEntry[] {
  if (rawYaml.trim().length === 0) {
    return [];
  }
  const { doc, errors } = parseCordisDocument(rawYaml);
  if (errors.length > 0) {
    throw new YamlPatchError(
      'INVALID_YAML_SYNTAX',
      `Invalid cordis.patch.yml YAML syntax: ${errors.join('; ')}`,
    );
  }

  return collectPluginRefs(doc).map((ref) => {
    const state = readDisabledState(ref.map);
    const id = ref.map ? getScalarString(ref.map, 'id') : undefined;
    const name = ref.map ? (getScalarString(ref.map, 'name') ?? ref.mapKey) : ref.mapKey;
    return {
      ...(id !== undefined ? { id } : {}),
      ...(name !== undefined ? { name } : {}),
      disabled: state.disabled,
      hasJsDisabledGuard: state.hasJsDisabledGuard,
      ...(state.disabledExpression !== undefined
        ? { disabledExpression: state.disabledExpression }
        : {}),
      operation: ref.operation,
    };
  });
}

/**
 * Losslessly patches plugin enabled/disabled states inside `cordis.patch.yml` text.
 * Supports both root `YAMLSeq` and root `YAMLMap` (`plugins: seq | map`), never wiping non-empty
 * root maps, and preserves comments, user config blocks, and `!!js` tags.
 */
export function patchCordisYaml(
  rawYaml: string,
  updates: readonly PluginPatchUpdate[],
): PatchCordisResult {
  const normalizedUpdates = updates.map((u) => ({
    ...u,
    packageName: validatePluginIdentifier(u.packageName),
  }));

  const doc = parseOrCreateDocument(rawYaml);
  const rootInfo = resolveOrInitRoot(doc);
  const updatedPackages: string[] = [];
  const insertedOverrides: string[] = [];

  for (const update of normalizedUpdates) {
    const existingRefs = collectPluginRefs(doc).filter((ref) =>
      matchesPluginRef(ref, update.packageName, update.id),
    );

    if (existingRefs.length > 0) {
      for (const ref of existingRefs) {
        setRefDisabledFlag(ref, update.enabled);
      }
      updatedPackages.push(update.packageName);
      continue;
    }

    if (update.onlyIfExists) {
      continue;
    }

    if (rootInfo.kind === 'map') {
      let pluginsPair = getPairByKey(rootInfo.map, 'plugins');
      if (!pluginsPair) {
        const pluginsMap = new YAMLMap();
        pluginsPair = new Pair(new Scalar('plugins'), pluginsMap);
        rootInfo.map.add(pluginsPair);
      } else if (
        pluginsPair.value === null ||
        pluginsPair.value === undefined ||
        (isScalar(pluginsPair.value) && pluginsPair.value.value === null)
      ) {
        pluginsPair.value = new YAMLMap();
      }

      if (isSeq(pluginsPair.value)) {
        const entryMap = new YAMLMap();
        entryMap.add(new Pair(new Scalar('id'), new Scalar(update.id ?? update.packageName)));
        entryMap.add(new Pair(new Scalar('name'), new Scalar(update.packageName)));
        entryMap.add(new Pair(new Scalar('disabled'), new Scalar(!update.enabled)));
        pluginsPair.value.add(entryMap);
        insertedOverrides.push(update.packageName);
        continue;
      }

      if (isMap(pluginsPair.value)) {
        const existingPkgPair = getPairByKey(pluginsPair.value, update.packageName);
        if (existingPkgPair) {
          if (isMap(existingPkgPair.value)) {
            setMapDisabledFlag(existingPkgPair.value, update.enabled);
          } else {
            const entryMap = new YAMLMap();
            entryMap.add(new Pair(new Scalar('disabled'), new Scalar(!update.enabled)));
            existingPkgPair.value = entryMap;
          }
          updatedPackages.push(update.packageName);
        } else {
          const entryMap = new YAMLMap();
          entryMap.add(new Pair(new Scalar('disabled'), new Scalar(!update.enabled)));
          pluginsPair.value.add(new Pair(new Scalar(update.packageName), entryMap));
          insertedOverrides.push(update.packageName);
        }
        continue;
      }

      throw new YamlPatchError(
        'UNSUPPORTED_YAML_ROOT',
        'cordis.patch.yml root mapping has an unsupported non-map/non-seq `plugins` field.',
      );
    }

    // Standard Cordis patch sequence: append an `- update:` operation.
    const entryMap = new YAMLMap();
    entryMap.add(new Pair(new Scalar('id'), new Scalar(update.id ?? update.packageName)));
    entryMap.add(new Pair(new Scalar('name'), new Scalar(update.packageName)));
    entryMap.add(new Pair(new Scalar('disabled'), new Scalar(!update.enabled)));

    const opMap = new YAMLMap();
    opMap.add(new Pair(new Scalar('update'), entryMap));
    rootInfo.seq.add(opMap);
    insertedOverrides.push(update.packageName);
  }

  return {
    yaml: stringifyCordisDocument(doc),
    updatedPackages,
    insertedOverrides,
    preservedJsTags: countJsTags(doc.contents),
  };
}

/**
 * [P1-5]: Appends dedicated, marker-commented quarantine override entries at the end of
 * `cordis.patch.yml` WITHOUT mutating existing user entries, `!!js` guards, or sibling instances.
 */
export function applyQuarantineOverridesYaml(
  rawYaml: string,
  entries: readonly QuarantineOverrideEntry[],
): PatchCordisResult {
  const normalized = entries.map((e) => ({
    packageName: validatePluginIdentifier(e.packageName),
    id: e.id,
  }));

  const doc = parseOrCreateDocument(rawYaml);
  const rootInfo = resolveOrInitRoot(doc);
  const updatedPackages: string[] = [];
  const insertedOverrides: string[] = [];

  for (const entry of normalized) {
    const marker = buildQuarantineMarker(entry.packageName);

    if (rootInfo.kind === 'seq') {
      const existingIdx = rootInfo.seq.items.findIndex(
        (item) => isMap(item) && hasQuarantineMarker(item, marker),
      );
      if (existingIdx >= 0) {
        const existingItem = rootInfo.seq.items[existingIdx];
        if (isMap(existingItem)) {
          const updPair = getPairByKey(existingItem, 'update');
          if (updPair && isMap(updPair.value)) {
            setMapDisabledFlag(updPair.value, false);
          }
        }
        updatedPackages.push(entry.packageName);
        continue;
      }

      const entryMap = new YAMLMap();
      entryMap.add(new Pair(new Scalar('id'), new Scalar(entry.id ?? entry.packageName)));
      entryMap.add(new Pair(new Scalar('name'), new Scalar(entry.packageName)));
      entryMap.add(new Pair(new Scalar('disabled'), new Scalar(true)));

      const opMap = new YAMLMap();
      opMap.commentBefore = ` ${marker}`;
      opMap.add(new Pair(new Scalar('update'), entryMap));
      rootInfo.seq.add(opMap);
      insertedOverrides.push(entry.packageName);
      continue;
    }

    // Root YAMLMap handling (`plugins: seq | map`, auto-initializing `plugins: null`).
    let pluginsPair = getPairByKey(rootInfo.map, 'plugins');
    if (!pluginsPair) {
      pluginsPair = new Pair(new Scalar('plugins'), new YAMLMap());
      rootInfo.map.add(pluginsPair);
    } else if (
      pluginsPair.value === null ||
      pluginsPair.value === undefined ||
      (isScalar(pluginsPair.value) && pluginsPair.value.value === null)
    ) {
      pluginsPair.value = new YAMLMap();
    }

    if (isSeq(pluginsPair.value)) {
      const existingIdx = pluginsPair.value.items.findIndex(
        (item) => isMap(item) && hasQuarantineMarker(item, marker),
      );
      if (existingIdx >= 0) {
        const existingItem = pluginsPair.value.items[existingIdx];
        if (isMap(existingItem)) {
          setMapDisabledFlag(existingItem, false);
        }
        updatedPackages.push(entry.packageName);
        continue;
      }
      const entryMap = new YAMLMap();
      entryMap.commentBefore = ` ${marker}`;
      entryMap.add(new Pair(new Scalar('id'), new Scalar(entry.id ?? entry.packageName)));
      entryMap.add(new Pair(new Scalar('name'), new Scalar(entry.packageName)));
      entryMap.add(new Pair(new Scalar('disabled'), new Scalar(true)));
      pluginsPair.value.add(entryMap);
      insertedOverrides.push(entry.packageName);
      continue;
    }

    if (isMap(pluginsPair.value)) {
      const existingPair = getPairByKey(pluginsPair.value, entry.packageName);
      if (existingPair) {
        if (isMap(existingPair.value)) {
          const disabledPair = getPairByKey(existingPair.value, 'disabled');
          // Do not clobber existing `!!js` disabled guard on map entry; tag with marker only if safe.
          if (!disabledPair || !isJsTaggedScalar(disabledPair.value)) {
            setMapDisabledFlag(existingPair.value, false);
          }
          const hasExistingMarker =
            (isScalar(existingPair.key) && hasQuarantineMarker(existingPair.key, marker)) ||
            (pluginsPair.value.items[0] === existingPair &&
              hasQuarantineMarker(pluginsPair.value, marker));
          if (isScalar(existingPair.key) && !hasExistingMarker) {
            existingPair.key.commentBefore = existingPair.key.commentBefore
              ? `${existingPair.key.commentBefore}\n ${marker}`
              : ` ${marker}`;
          }
        } else {
          const entryMap = new YAMLMap();
          entryMap.add(new Pair(new Scalar('disabled'), new Scalar(true)));
          existingPair.value = entryMap;
          const hasExistingMarker =
            (isScalar(existingPair.key) && hasQuarantineMarker(existingPair.key, marker)) ||
            (pluginsPair.value.items[0] === existingPair &&
              hasQuarantineMarker(pluginsPair.value, marker));
          if (isScalar(existingPair.key) && !hasExistingMarker) {
            existingPair.key.commentBefore = existingPair.key.commentBefore
              ? `${existingPair.key.commentBefore}\n ${marker}`
              : ` ${marker}`;
          }
        }
        updatedPackages.push(entry.packageName);
      } else {
        const keyScalar = new Scalar(entry.packageName);
        keyScalar.commentBefore = ` ${marker}`;
        const entryMap = new YAMLMap();
        entryMap.add(new Pair(new Scalar('disabled'), new Scalar(true)));
        pluginsPair.value.add(new Pair(keyScalar, entryMap));
        insertedOverrides.push(entry.packageName);
      }
      continue;
    }

    throw new YamlPatchError(
      'UNSUPPORTED_YAML_ROOT',
      'cordis.patch.yml root mapping has an unsupported non-map/non-seq `plugins` field.',
    );
  }

  return {
    yaml: stringifyCordisDocument(doc),
    updatedPackages,
    insertedOverrides,
    preservedJsTags: countJsTags(doc.contents),
  };
}

/**
 * [P1-5]: Cleanly removes dedicated quarantine marker override entries when restoring plugins,
 * avoiding stray `disabled: false` overrides that would override `cordis.yml`.
 */
export function removeQuarantineOverridesYaml(
  rawYaml: string,
  entries: readonly {
    readonly packageName: string;
    readonly id?: string;
    readonly previousEnabled: boolean;
  }[],
): {
  readonly yaml: string;
  readonly removedPackages: readonly string[];
  readonly preservedJsTags: number;
} {
  const normalized = entries.map((e) => ({
    packageName: validatePluginIdentifier(e.packageName),
    id: e.id,
    previousEnabled: e.previousEnabled,
  }));

  if (rawYaml.trim().length === 0) {
    return { yaml: '', removedPackages: [], preservedJsTags: 0 };
  }

  const doc = parseOrCreateDocument(rawYaml);
  const rootInfo = resolveOrInitRoot(doc);
  const removedPackages: string[] = [];

  for (const entry of normalized) {
    const marker = buildQuarantineMarker(entry.packageName);

    if (rootInfo.kind === 'seq') {
      let removedAny = false;
      for (let i = rootInfo.seq.items.length - 1; i >= 0; i -= 1) {
        const item = rootInfo.seq.items[i];
        if (isMap(item) && hasQuarantineMarker(item, marker)) {
          // Always remove the synthetic `- update:` override appended by dsh-update-helper
          // so no unmarked `disabled: true` entry lingers in cordis.patch.yml.
          rootInfo.seq.items.splice(i, 1);
          removedAny = true;
        }
      }
      if (removedAny) {
        removedPackages.push(entry.packageName);
        continue;
      }

      // Fallback for legacy pre-marker quarantine edits: flip non-!!js disabled entry if previousEnabled.
      if (entry.previousEnabled) {
        const refs = collectPluginRefs(doc).filter((r) =>
          matchesPluginRef(r, entry.packageName, entry.id),
        );
        const lastRef = refs[refs.length - 1];
        if (lastRef?.map) {
          const state = readDisabledState(lastRef.map);
          if (!state.hasJsDisabledGuard && state.disabled) {
            setMapDisabledFlag(lastRef.map, true);
            removedPackages.push(entry.packageName);
          }
        }
      }
      continue;
    }

    // Root YAMLMap handling.
    const pluginsPair = getPairByKey(rootInfo.map, 'plugins');
    if (!pluginsPair) {
      continue;
    }
    if (isSeq(pluginsPair.value)) {
      let removedAny = false;
      for (let i = pluginsPair.value.items.length - 1; i >= 0; i -= 1) {
        const item = pluginsPair.value.items[i];
        if (isMap(item) && hasQuarantineMarker(item, marker)) {
          pluginsPair.value.items.splice(i, 1);
          removedAny = true;
        }
      }
      if (removedAny) {
        removedPackages.push(entry.packageName);
      }
    } else if (isMap(pluginsPair.value)) {
      const pairIdx = pluginsPair.value.items.findIndex(
        (p) => isPair(p) && isScalar(p.key) && p.key.value === entry.packageName,
      );
      if (pairIdx >= 0) {
        const pair = pluginsPair.value.items[pairIdx];
        const hasMarkerOnEntry =
          isPair(pair) &&
          isScalar(pair.key) &&
          (hasQuarantineMarker(pair.key, marker) ||
            (pairIdx === 0 && hasQuarantineMarker(pluginsPair.value, marker)));
        if (isPair(pair) && isScalar(pair.key) && hasMarkerOnEntry) {
          stripQuarantineMarker(pair.key, marker);
          if (pairIdx === 0) {
            stripQuarantineMarker(pluginsPair.value, marker);
          }
          if (entry.previousEnabled && isMap(pair.value)) {
            const disabledPair = getPairByKey(pair.value, 'disabled');
            const hasJsGuard = Boolean(disabledPair && isJsTaggedScalar(disabledPair.value));
            if (!hasJsGuard) {
              const nonDisabledKeys = pair.value.items.filter(
                (k) => !(isPair(k) && isScalar(k.key) && k.key.value === 'disabled'),
              );
              const hasUserComments = Boolean(
                pair.key.commentBefore ||
                  pair.key.comment ||
                  (pairIdx === 0 && pluginsPair.value.commentBefore),
              );
              if (nonDisabledKeys.length === 0 && !hasUserComments) {
                pluginsPair.value.items.splice(pairIdx, 1);
              } else {
                pair.value.delete('disabled');
              }
            }
          }
          removedPackages.push(entry.packageName);
        }
      }
    }
  }

  return {
    yaml: stringifyCordisDocument(doc),
    removedPackages,
    preservedJsTags: countJsTags(doc.contents),
  };
}

/**
 * Reads (bounded regular file, `O_NOFOLLOW`), patches, and atomically writes `cordis.patch.yml`.
 */
export async function patchCordisPatchFile(
  dshHomeDir: string,
  targetFilePath: string,
  updates: readonly PluginPatchUpdate[],
): Promise<PatchCordisResult> {
  const safePath = assertPathWithinRoot(dshHomeDir, targetFilePath);
  const raw =
    (await safeReadRegularFileUtf8(safePath, {
      maxBytes: MAX_CORDIS_YAML_BYTES,
      allowMissing: true,
    })) ?? '';

  const patched = patchCordisYaml(raw, updates);
  await atomicWriteFile(safePath, patched.yaml, { dirMode: 0o700, fileMode: 0o600 });
  return patched;
}

/**
 * Reads (bounded regular file), appends marker-commented quarantine overrides, and writes atomically.
 */
export async function applyQuarantineOverridesFile(
  dshHomeDir: string,
  targetFilePath: string,
  entries: readonly QuarantineOverrideEntry[],
): Promise<PatchCordisResult> {
  const safePath = assertPathWithinRoot(dshHomeDir, targetFilePath);
  const raw =
    (await safeReadRegularFileUtf8(safePath, {
      maxBytes: MAX_CORDIS_YAML_BYTES,
      allowMissing: true,
    })) ?? '';

  const patched = applyQuarantineOverridesYaml(raw, entries);
  await atomicWriteFile(safePath, patched.yaml, { dirMode: 0o700, fileMode: 0o600 });
  return patched;
}

/**
 * Reads (bounded regular file), removes marker-commented quarantine overrides, and writes atomically.
 */
export async function removeQuarantineOverridesFile(
  dshHomeDir: string,
  targetFilePath: string,
  entries: readonly {
    readonly packageName: string;
    readonly id?: string;
    readonly previousEnabled: boolean;
  }[],
): Promise<{
  readonly yaml: string;
  readonly removedPackages: readonly string[];
  readonly preservedJsTags: number;
}> {
  const safePath = assertPathWithinRoot(dshHomeDir, targetFilePath);
  const raw = await safeReadRegularFileUtf8(safePath, {
    maxBytes: MAX_CORDIS_YAML_BYTES,
    allowMissing: true,
  });
  if (raw === null) {
    return { yaml: '', removedPackages: [], preservedJsTags: 0 };
  }

  const result = removeQuarantineOverridesYaml(raw, entries);
  await atomicWriteFile(safePath, result.yaml, { dirMode: 0o700, fileMode: 0o600 });
  return result;
}

/**
 * Discovers official `fatal-recovery.ts` backup files (`cordis.patch.yml.bak-*`) in both
 * global `~/.dsh/` and `~/.dsh/profiles/<profile>/`, rejecting symlinks/oversized files and
 * tolerating concurrent `ENOENT` races.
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
      if (!entry.isFile() || entry.isSymbolicLink()) {
        continue;
      }
      const match = FATAL_RECOVERY_BAK_RE.exec(entry.name);
      if (!match) {
        continue;
      }
      let fullPath: string;
      try {
        fullPath = assertPathWithinRoot(control.dshHomeDir, path.join(dir, entry.name));
      } catch {
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(fullPath);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          continue;
        }
        throw statError;
      }
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CORDIS_YAML_BYTES) {
        continue;
      }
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
 * `cordis.patch.yml`. Supports both `YAMLSeq` and `YAMLMap` roots, checks the LAST effective
 * entry per plugin, restores original `!!js` guards, and skips any caller-excluded (e.g., quarantined) plugins.
 */
export function mergeFatalRecoveryBackupYaml(
  currentYaml: string,
  backupYaml: string,
  options: { readonly excludePackages?: ReadonlySet<string> } = {},
): { readonly yaml: string; readonly restoredEntries: readonly string[] } {
  const parsedBackup = parseCordisDocument(backupYaml);
  if (parsedBackup.errors.length > 0) {
    throw new YamlPatchError(
      'INVALID_YAML_SYNTAX',
      `Invalid backup YAML syntax: ${parsedBackup.errors.join('; ')}`,
    );
  }

  const currentDoc = parseOrCreateDocument(currentYaml);
  const rootInfo = resolveOrInitRoot(currentDoc);
  const exclude = options.excludePackages ?? new Set<string>();

  const currentRefs = collectPluginRefs(currentDoc);
  const existingKeys = new Set<string>();
  for (const ref of currentRefs) {
    if (ref.mapKey) existingKeys.add(ref.mapKey);
    if (ref.map) {
      const name = getScalarString(ref.map, 'name');
      const id = getScalarString(ref.map, 'id');
      if (name) existingKeys.add(name);
      if (id) existingKeys.add(id);
    }
  }

  const restoredEntries: string[] = [];
  const backupRefs = collectPluginRefs(parsedBackup.doc);

  for (const bakRef of backupRefs) {
    const name = bakRef.map
      ? (getScalarString(bakRef.map, 'name') ?? bakRef.mapKey)
      : bakRef.mapKey;
    const id = bakRef.map ? getScalarString(bakRef.map, 'id') : undefined;
    const key = name ?? id;
    if (!key || exclude.has(key) || (name && exclude.has(name)) || (id && exclude.has(id))) {
      continue;
    }

    if (existingKeys.has(key)) {
      const bakState = readDisabledState(bakRef.map);
      // [P2-4]: Match the LAST effective entry in currentRefs, and restore original `!!js` guard if stripped.
      const matchingCurrents = collectPluginRefs(currentDoc).filter((ref) =>
        matchesPluginRef(ref, key, id),
      );
      const effectiveCurrent = matchingCurrents[matchingCurrents.length - 1];
      if (effectiveCurrent) {
        const curState = readDisabledState(effectiveCurrent.map);
        if (bakState.hasJsDisabledGuard && !curState.hasJsDisabledGuard && bakRef.map) {
          const bakDisabledPair = getPairByKey(bakRef.map, 'disabled');
          if (bakDisabledPair?.value && isJsTaggedScalar(bakDisabledPair.value)) {
            const clonedJs = bakDisabledPair.value.clone();
            if (effectiveCurrent.map) {
              const curDisabledPair = getPairByKey(effectiveCurrent.map, 'disabled');
              if (curDisabledPair) {
                curDisabledPair.value = clonedJs;
              } else {
                effectiveCurrent.map.add(new Pair(new Scalar('disabled'), clonedJs));
              }
            } else if (effectiveCurrent.ownerPair) {
              const newMap = new YAMLMap();
              newMap.add(new Pair(new Scalar('disabled'), clonedJs));
              effectiveCurrent.ownerPair.value = newMap;
            }
            restoredEntries.push(key);
          }
        } else if (!curState.hasJsDisabledGuard && curState.disabled && !bakState.disabled) {
          setRefDisabledFlag(effectiveCurrent, true);
          restoredEntries.push(key);
        }
      }
      continue;
    }

    // Entry was removed by fatal recovery — clone it cleanly back into the document.
    const clonedMap = bakRef.map ? (bakRef.map.clone() as YAMLMap) : new YAMLMap();
    if (rootInfo.kind === 'seq') {
      if (bakRef.operation === 'insert' || bakRef.operation === 'plugins') {
        if (!getScalarString(clonedMap, 'name') && key) {
          clonedMap.add(new Pair(new Scalar('name'), new Scalar(key)));
        }
        const insertSeq = new YAMLSeq();
        insertSeq.add(clonedMap);
        const opMap = new YAMLMap();
        opMap.add(new Pair(new Scalar('insert'), insertSeq));
        rootInfo.seq.add(opMap);
      } else {
        const opMap = new YAMLMap();
        opMap.add(
          new Pair(new Scalar(bakRef.operation === 'patch' ? 'patch' : 'update'), clonedMap),
        );
        rootInfo.seq.add(opMap);
      }
    } else {
      // Root is YAMLMap.
      let pluginsPair = getPairByKey(rootInfo.map, 'plugins');
      if (!pluginsPair) {
        pluginsPair = new Pair(new Scalar('plugins'), new YAMLMap());
        rootInfo.map.add(pluginsPair);
      } else if (
        pluginsPair.value === null ||
        pluginsPair.value === undefined ||
        (isScalar(pluginsPair.value) && pluginsPair.value.value === null)
      ) {
        pluginsPair.value = new YAMLMap();
      }
      if (isSeq(pluginsPair.value)) {
        pluginsPair.value.add(clonedMap);
      } else if (isMap(pluginsPair.value)) {
        pluginsPair.value.add(new Pair(new Scalar(key), clonedMap));
      } else {
        throw new YamlPatchError(
          'UNSUPPORTED_YAML_ROOT',
          'Cannot merge backup into unsupported root `plugins` field.',
        );
      }
    }
    existingKeys.add(key);
    restoredEntries.push(key);
  }

  return {
    yaml: stringifyCordisDocument(currentDoc),
    restoredEntries,
  };
}
