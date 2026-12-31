import React from 'react';
import { MODEL_TOOL_NAMES } from '../../core/contracts.js';
import type {
  HostGateFinding,
  PreflightCounts,
  PreflightReport,
  StaticScanHit,
} from '../../core/types.js';
import { dispatchOpenPreflightView, toSafeHttpsUrl } from '../api.js';
import {
  localizeHostGate,
  localizePluginReason,
  localizePluginReasons,
  localizeToolSummaryNote,
  selectPrimaryReason,
} from '../localize.js';
import { useDuStyles } from '../styles.js';

export interface PreflightToolCardOpenOptions {
  readonly focusIncompatible?: boolean;
  readonly targetDshVersion?: string;
  readonly profile?: string;
}

export interface ToolCallBlockLike {
  readonly result?: unknown;
  readonly output?: unknown;
  readonly content?: unknown;
  readonly data?: unknown;
  readonly error?: unknown;
  readonly status?: string;
  readonly [key: string]: unknown;
}

export interface PreflightToolCardProps {
  /** Real DSH `ToolCallOwnerProps` lifecycle phase. */
  readonly phase?: 'preparing' | 'start' | 'result' | string;
  /** Real DSH `ToolCallOwnerProps` block envelope carrying `result` / `output` / `content`. */
  readonly block?: ToolCallBlockLike;
  /** Real DSH `ToolCallOwnerProps` tool name. */
  readonly toolName?: string;
  /** Real DSH `ToolCallOwnerProps` call identifier. */
  readonly callId?: string;
  readonly report?: PreflightReport;
  readonly payload?: unknown;
  readonly result?: unknown;
  readonly output?: unknown;
  readonly data?: unknown;
  readonly status?: string;
  readonly state?: string;
  readonly error?: unknown;
  readonly toolCall?: {
    readonly name?: string;
    readonly status?: string;
    readonly result?: unknown;
    readonly output?: unknown;
    readonly error?: unknown;
  };
  readonly onOpenPreflight?: (
    report: PreflightReport | undefined,
    options?: PreflightToolCardOpenOptions,
  ) => void;
}

interface NormalizedBlockingPlugin {
  readonly key: string;
  readonly packageName: string;
  readonly currentVersion: string;
  readonly reasons: readonly string[];
  readonly staticHits: readonly StaticScanHit[];
  readonly staticHitsCount: number;
  readonly linkUrl: string | null;
}

interface NormalizedCoUpgradePlugin {
  readonly key: string;
  readonly packageName: string;
  readonly currentVersion: string;
  readonly targetVersion: string | null;
  readonly pinned: boolean;
  readonly summary: string;
  readonly linkUrl: string | null;
}

interface NormalizedUnknownPlugin {
  readonly key: string;
  readonly packageName: string;
  readonly currentVersion: string;
  readonly reasons: readonly string[];
  readonly linkUrl: string | null;
}

interface NormalizedCardModel {
  readonly fullReport: PreflightReport | null;
  readonly currentDshVersion: string;
  readonly targetDshVersion: string;
  readonly profile: string;
  readonly durationMs: number;
  readonly hasHardHostBlocker: boolean;
  readonly counts: PreflightCounts;
  readonly hostGates: readonly HostGateFinding[];
  readonly blockingPlugins: readonly NormalizedBlockingPlugin[];
  readonly coUpgradePlugins: readonly NormalizedCoUpgradePlugin[];
  readonly unknownPlugins: readonly NormalizedUnknownPlugin[];
  readonly summaryNote: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toSafeNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function toSafeStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function toSafeStaticHits(value: unknown): readonly StaticScanHit[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const hits: StaticScanHit[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      continue;
    }
    if (typeof item.file !== 'string' || typeof item.symbolOrPattern !== 'string') {
      continue;
    }
    hits.push({
      ruleId: typeof item.ruleId === 'string' ? item.ruleId : 'static-hit',
      severity:
        item.severity === 'high' || item.severity === 'medium' || item.severity === 'info'
          ? item.severity
          : 'medium',
      introducedInDsh: typeof item.introducedInDsh === 'string' ? item.introducedInDsh : '',
      symbolOrPattern: item.symbolOrPattern,
      file: item.file,
      line: toSafeNumber(item.line, 1),
      snippet: typeof item.snippet === 'string' ? item.snippet : '',
      upgradeGuideUrl: typeof item.upgradeGuideUrl === 'string' ? item.upgradeGuideUrl : undefined,
    });
  }
  return hits;
}

function toSafeHostGates(value: unknown): readonly HostGateFinding[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const gates: HostGateFinding[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      continue;
    }
    if (typeof item.title !== 'string' || typeof item.detail !== 'string') {
      continue;
    }
    gates.push({
      code: (typeof item.code === 'string'
        ? item.code
        : 'ACTIVE_PROCESS_LOCK') as HostGateFinding['code'],
      severity:
        item.severity === 'blocker' || item.severity === 'warning' || item.severity === 'info'
          ? item.severity
          : 'warning',
      title: item.title,
      detail: item.detail,
      remediation: typeof item.remediation === 'string' ? item.remediation : '',
      evidencePaths: toSafeStringArray(item.evidencePaths),
    });
  }
  return gates;
}

function toSafeCounts(value: unknown): PreflightCounts | null {
  if (!isRecord(value)) {
    return null;
  }
  return {
    total: toSafeNumber(value.total, 0),
    blocking: toSafeNumber(value.blocking, 0),
    coUpgradeAvailable: toSafeNumber(value.coUpgradeAvailable, 0),
    unknown: toSafeNumber(value.unknown, 0),
    compatible: toSafeNumber(value.compatible, 0),
    quarantined: toSafeNumber(value.quarantined, 0),
  };
}

function getSafePluginLink(hits: readonly StaticScanHit[], communityMeta: unknown): string | null {
  for (const hit of hits) {
    const safeGuide = toSafeHttpsUrl(hit.upgradeGuideUrl);
    if (safeGuide) {
      return safeGuide;
    }
  }
  const communityUrl =
    isRecord(communityMeta) && typeof communityMeta.dshPluginAppUrl === 'string'
      ? communityMeta.dshPluginAppUrl
      : null;
  return toSafeHttpsUrl(communityUrl);
}

function isFullPreflightReport(value: unknown): value is PreflightReport {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.reportId === 'string' &&
    typeof value.targetDshVersion === 'string' &&
    isRecord(value.env) &&
    typeof value.env.dshVersion === 'string' &&
    Array.isArray(value.plugins) &&
    isRecord(value.counts)
  );
}

function normalizeFullReport(report: PreflightReport): NormalizedCardModel {
  const hostGates = toSafeHostGates(report.hostGates);
  const safePlugins = Array.isArray(report.plugins) ? report.plugins : [];

  const blockingPlugins: NormalizedBlockingPlugin[] = [];
  const coUpgradePlugins: NormalizedCoUpgradePlugin[] = [];
  const unknownPlugins: NormalizedUnknownPlugin[] = [];
  let compatibleCount = 0;
  let quarantinedCount = 0;

  for (let idx = 0; idx < safePlugins.length; idx += 1) {
    const plugin = safePlugins[idx];
    if (!plugin || !isRecord(plugin)) {
      continue;
    }
    if (plugin.quarantined) {
      quarantinedCount += 1;
      continue;
    }
    const pkg = typeof plugin.packageName === 'string' ? plugin.packageName : `plugin-${idx}`;
    const ver = typeof plugin.currentVersion === 'string' ? plugin.currentVersion : '0.0.0';
    const reasons = toSafeStringArray(plugin.reasons);
    const hits = toSafeStaticHits(plugin.staticHits);
    const linkUrl = getSafePluginLink(hits, plugin.communityMeta);

    if (plugin.risk === 'blocking') {
      blockingPlugins.push({
        key: `${plugin.id || pkg}-${idx}`,
        packageName: pkg,
        currentVersion: ver,
        reasons,
        staticHits: hits,
        staticHitsCount: hits.length,
        linkUrl,
      });
    } else if (plugin.risk === 'co-upgrade-available') {
      const candidate = isRecord(plugin.coUpgradeCandidate) ? plugin.coUpgradeCandidate : null;
      coUpgradePlugins.push({
        key: `${plugin.id || pkg}-${idx}`,
        packageName: pkg,
        currentVersion: ver,
        targetVersion: typeof candidate?.version === 'string' ? candidate.version : null,
        pinned: Boolean(plugin.pinned),
        summary:
          typeof candidate?.changelogSummary === 'string' && candidate.changelogSummary.length > 0
            ? candidate.changelogSummary
            : (reasons[0] ?? '已有兼容新版，可随本体同步升级。'),
        linkUrl,
      });
    } else if (plugin.risk === 'unknown') {
      unknownPlugins.push({
        key: `${plugin.id || pkg}-${idx}`,
        packageName: pkg,
        currentVersion: ver,
        reasons,
        linkUrl,
      });
    } else if (plugin.risk === 'compatible') {
      compatibleCount += 1;
    }
  }

  const counts: PreflightCounts = {
    total: safePlugins.length,
    blocking: blockingPlugins.length,
    coUpgradeAvailable: coUpgradePlugins.length,
    unknown: unknownPlugins.length,
    compatible: compatibleCount,
    quarantined: quarantinedCount,
  };

  return {
    fullReport: report,
    currentDshVersion: report.env.dshVersion,
    targetDshVersion: report.targetDshVersion,
    profile: typeof report.env.activeProfile === 'string' ? report.env.activeProfile : 'default',
    durationMs: toSafeNumber(report.durationMs, 0),
    hasHardHostBlocker:
      Boolean(report.hasHardHostBlocker) || hostGates.some((gate) => gate.severity === 'blocker'),
    counts,
    hostGates,
    blockingPlugins,
    coUpgradePlugins,
    unknownPlugins,
    summaryNote: null,
  };
}

function isCompactToolPayload(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.currentDshVersion === 'string' &&
    typeof value.targetDshVersion === 'string' &&
    isRecord(value.counts)
  );
}

function normalizeCompactPayload(payload: Record<string, unknown>): NormalizedCardModel {
  const hostGates = toSafeHostGates(payload.hostGates);

  const blockingPlugins: NormalizedBlockingPlugin[] = [];
  if (Array.isArray(payload.blockingPlugins)) {
    for (let idx = 0; idx < payload.blockingPlugins.length; idx += 1) {
      const item = payload.blockingPlugins[idx];
      if (!isRecord(item) || typeof item.packageName !== 'string') {
        continue;
      }
      const staticHits = toSafeStaticHits(item.staticHits);
      const staticHitsCount = toSafeNumber(item.staticHitsCount, staticHits.length);
      const reasons = toSafeStringArray(item.reasons);
      const safeGuide =
        staticHits.map((h) => toSafeHttpsUrl(h.upgradeGuideUrl)).find(Boolean) ??
        toSafeHttpsUrl(typeof item.upgradeGuideUrl === 'string' ? item.upgradeGuideUrl : null);

      blockingPlugins.push({
        key: `${item.packageName}-${idx}`,
        packageName: item.packageName,
        currentVersion: typeof item.currentVersion === 'string' ? item.currentVersion : '0.0.0',
        reasons,
        staticHits,
        staticHitsCount,
        linkUrl: safeGuide ?? null,
      });
    }
  }

  const coUpgradePlugins: NormalizedCoUpgradePlugin[] = [];
  if (Array.isArray(payload.coUpgradePlugins)) {
    for (let idx = 0; idx < payload.coUpgradePlugins.length; idx += 1) {
      const item = payload.coUpgradePlugins[idx];
      if (!isRecord(item) || typeof item.packageName !== 'string') {
        continue;
      }
      const pinned = Boolean(item.pinned);
      const targetVersion = typeof item.targetVersion === 'string' ? item.targetVersion : null;
      coUpgradePlugins.push({
        key: `${item.packageName}-${idx}`,
        packageName: item.packageName,
        currentVersion: typeof item.currentVersion === 'string' ? item.currentVersion : '0.0.0',
        targetVersion,
        pinned,
        summary: pinned
          ? '已锁定版本（Pin），默认跳过协同升级。'
          : typeof item.changelogSummary === 'string' && item.changelogSummary.length > 0
            ? item.changelogSummary
            : '已有兼容新版，可随本体同步升级。',
        linkUrl: toSafeHttpsUrl(
          typeof item.dshPluginAppUrl === 'string' ? item.dshPluginAppUrl : null,
        ),
      });
    }
  }

  const unknownPlugins: NormalizedUnknownPlugin[] = [];
  if (Array.isArray(payload.unknownPlugins)) {
    for (let idx = 0; idx < payload.unknownPlugins.length; idx += 1) {
      const item = payload.unknownPlugins[idx];
      if (!isRecord(item) || typeof item.packageName !== 'string') {
        continue;
      }
      unknownPlugins.push({
        key: `${item.packageName}-${idx}`,
        packageName: item.packageName,
        currentVersion: typeof item.currentVersion === 'string' ? item.currentVersion : '0.0.0',
        reasons: toSafeStringArray(item.reasons),
        linkUrl: toSafeHttpsUrl(
          typeof item.dshPluginAppUrl === 'string' ? item.dshPluginAppUrl : null,
        ),
      });
    }
  }

  const counts = toSafeCounts(payload.counts) ?? {
    total: blockingPlugins.length + coUpgradePlugins.length + unknownPlugins.length,
    blocking: blockingPlugins.length,
    coUpgradeAvailable: coUpgradePlugins.length,
    unknown: unknownPlugins.length,
    compatible: 0,
    quarantined: 0,
  };

  const summaryNote =
    typeof payload.summary === 'string' && payload.summary.trim().length > 0
      ? payload.summary
      : typeof payload.nextStepHint === 'string' && payload.nextStepHint.trim().length > 0
        ? payload.nextStepHint
        : null;

  return {
    fullReport: null,
    currentDshVersion: String(payload.currentDshVersion),
    targetDshVersion: String(payload.targetDshVersion),
    profile:
      typeof payload.profile === 'string' && payload.profile.length > 0
        ? payload.profile
        : 'default',
    durationMs: toSafeNumber(payload.durationMs, 0),
    hasHardHostBlocker:
      Boolean(payload.hasHardHostBlocker) || hostGates.some((gate) => gate.severity === 'blocker'),
    counts,
    hostGates,
    blockingPlugins,
    coUpgradePlugins,
    unknownPlugins,
    summaryNote,
  };
}

function tryExtractModel(candidate: unknown, depth = 0): NormalizedCardModel | null {
  if (candidate === null || candidate === undefined || depth > 6) {
    return null;
  }
  if (typeof candidate === 'string') {
    try {
      return tryExtractModel(JSON.parse(candidate), depth + 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(candidate)) {
    for (const item of candidate) {
      if (isRecord(item) && typeof item.text === 'string') {
        const nestedFromText = tryExtractModel(item.text, depth + 1);
        if (nestedFromText) {
          return nestedFromText;
        }
      }
      const nested = tryExtractModel(item, depth + 1);
      if (nested) {
        return nested;
      }
    }
    return null;
  }
  if (isFullPreflightReport(candidate)) {
    return normalizeFullReport(candidate);
  }
  if (isCompactToolPayload(candidate)) {
    return normalizeCompactPayload(candidate);
  }
  if (isRecord(candidate)) {
    for (const key of ['report', 'payload', 'result', 'output', 'data', 'content'] as const) {
      if (key in candidate && candidate[key] !== undefined) {
        const nested = tryExtractModel(candidate[key], depth + 1);
        if (nested) {
          return nested;
        }
      }
    }
    if (typeof candidate.text === 'string') {
      const nested = tryExtractModel(candidate.text, depth + 1);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

function extractFallbackErrorMessage(candidates: readonly unknown[], depth = 0): string | null {
  if (depth > 6) {
    return null;
  }
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) {
      continue;
    }
    if (Array.isArray(candidate)) {
      const nested = extractFallbackErrorMessage(candidate, depth + 1);
      if (nested) {
        return nested;
      }
      continue;
    }
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length === 0) {
        continue;
      }
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          const nested = extractFallbackErrorMessage([parsed], depth + 1);
          if (nested) {
            return nested;
          }
        } catch {
          return trimmed;
        }
      } else {
        return trimmed;
      }
    }
    if (candidate instanceof Error && candidate.message.trim().length > 0) {
      return candidate.message;
    }
    if (isRecord(candidate)) {
      if (candidate.degraded === true && typeof candidate.message === 'string') {
        return candidate.message;
      }
      if (typeof candidate.message === 'string' && candidate.message.trim().length > 0) {
        return candidate.message;
      }
      if (typeof candidate.text === 'string') {
        const nested = extractFallbackErrorMessage([candidate.text], depth + 1);
        if (nested) {
          return nested;
        }
      }
      if ('error' in candidate) {
        const nested = extractFallbackErrorMessage([candidate.error], depth + 1);
        if (nested) {
          return nested;
        }
      }
    }
  }
  return null;
}

function formatVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

function ShieldSmallIcon(): React.ReactElement {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3l7 3v6c0 5-3.5 8-7 9-3.5-1-7-4-7-9V6l7-3z" />
      <path d="M9.5 12.2l1.8 1.8 3.6-3.8" />
    </svg>
  );
}

export function PreflightToolCard(props: PreflightToolCardProps): React.ReactElement {
  useDuStyles();
  const [showIncompatibleDetails, setShowIncompatibleDetails] = React.useState(false);

  const model = React.useMemo(() => {
    return (
      tryExtractModel(props.report) ??
      tryExtractModel(props.payload) ??
      tryExtractModel(props.result) ??
      tryExtractModel(props.output) ??
      tryExtractModel(props.data) ??
      tryExtractModel(props.block?.result) ??
      tryExtractModel(props.block?.output) ??
      tryExtractModel(props.block?.content) ??
      tryExtractModel(props.block?.data) ??
      tryExtractModel(props.block) ??
      tryExtractModel(props.toolCall?.result) ??
      tryExtractModel(props.toolCall?.output)
    );
  }, [
    props.report,
    props.payload,
    props.result,
    props.output,
    props.data,
    props.block,
    props.toolCall,
  ]);

  const effectiveStatus =
    props.status ?? props.state ?? props.block?.status ?? props.toolCall?.status;
  const displayToolName = props.toolName || props.toolCall?.name || MODEL_TOOL_NAMES.PREFLIGHT;
  const fallbackMessage = extractFallbackErrorMessage([
    props.error,
    props.block?.error,
    props.toolCall?.error,
    props.payload,
    props.result,
    props.output,
    props.data,
    props.block?.result,
    props.block?.output,
    props.block?.content,
    props.toolCall?.result,
    props.toolCall?.output,
  ]);

  if (!model) {
    if (
      props.phase === 'preparing' ||
      props.phase === 'start' ||
      effectiveStatus === 'running' ||
      effectiveStatus === 'pending' ||
      effectiveStatus === 'loading'
    ) {
      return (
        <div className="du-root du-toolview">
          <div className="du-tool-row">
            <span>正在运行安全体检</span>
            <code className="du-code">{displayToolName}</code>
          </div>
        </div>
      );
    }

    return (
      <div className="du-root du-toolview">
        <output className="du-banner du-banner--warn">
          <div className="du-banner-body">
            <span className="du-banner-title">安全更新体检暂未返回结构化结果</span>
            <span>{fallbackMessage ?? '请前往设置页「DSH 更新助手」重新运行体检。'}</span>
          </div>
        </output>
      </div>
    );
  }

  const hostBlockers = model.hostGates.filter((gate) => gate.severity === 'blocker');

  const attentionItems: {
    readonly key: string;
    readonly chipClass: string;
    readonly tag: string;
    readonly title: string;
    readonly summary: string;
    readonly linkUrl: string | null;
  }[] = [];

  for (let idx = 0; idx < hostBlockers.length; idx += 1) {
    const gate = hostBlockers[idx];
    if (!gate) {
      continue;
    }
    const localizedGate = localizeHostGate(gate);
    attentionItems.push({
      key: `gate-${gate.code}-${idx}`,
      chipClass: 'du-chip du-chip--err',
      tag: '主机阻塞',
      title: localizedGate.title,
      summary: localizedGate.detail,
      linkUrl: null,
    });
  }

  for (const plugin of model.blockingPlugins) {
    const hitsSuffix =
      plugin.staticHitsCount > 0 && plugin.staticHits.length === 0
        ? `（命中 ${plugin.staticHitsCount} 处静态风险）`
        : '';
    const primaryBlocking = selectPrimaryReason({
      risk: 'blocking',
      reasons: plugin.reasons,
      staticHits: plugin.staticHits,
    });
    attentionItems.push({
      key: `blocking-${plugin.key}`,
      chipClass: 'du-chip du-chip--err',
      tag: '不兼容',
      title: `${plugin.packageName} (${formatVersion(plugin.currentVersion)})`,
      summary: `${primaryBlocking}${hitsSuffix}`,
      linkUrl: plugin.linkUrl,
    });
  }

  for (const plugin of model.coUpgradePlugins) {
    attentionItems.push({
      key: `coupgrade-${plugin.key}`,
      chipClass: 'du-chip du-chip--info',
      tag: plugin.pinned ? '已锁定' : '协同升',
      title: plugin.targetVersion
        ? `${plugin.packageName} (→ ${formatVersion(plugin.targetVersion)})`
        : plugin.packageName,
      summary: localizePluginReason(plugin.summary),
      linkUrl: plugin.linkUrl,
    });
  }

  for (const plugin of model.unknownPlugins) {
    attentionItems.push({
      key: `unknown-${plugin.key}`,
      chipClass: 'du-chip du-chip--warn',
      tag: '未知',
      title: `${plugin.packageName} (${formatVersion(plugin.currentVersion)})`,
      summary: selectPrimaryReason({
        risk: 'unknown',
        reasons: plugin.reasons,
      }),
      linkUrl: plugin.linkUrl,
    });
  }

  const visibleAttention = attentionItems.slice(0, 4);
  const hasIncompatible = model.blockingPlugins.length > 0 || hostBlockers.length > 0;
  const durationSeconds = (model.durationMs / 1000).toFixed(1);

  const conclusionChip = model.hasHardHostBlocker ? (
    <span className="du-chip du-chip--err">命中 {hostBlockers.length || 1} 项主机阻塞</span>
  ) : model.counts.blocking > 0 ? (
    <span className="du-chip du-chip--warn">需处理 {model.counts.blocking} 项不兼容</span>
  ) : model.counts.coUpgradeAvailable > 0 ? (
    <span className="du-chip du-chip--info">可协同升级 {model.counts.coUpgradeAvailable} 项</span>
  ) : (
    <span className="du-chip du-chip--ok">可直接安全升级</span>
  );

  const handleOpenSettingsPreflight = (focusIncompatible = false): void => {
    const openOptions: PreflightToolCardOpenOptions = {
      focusIncompatible,
      targetDshVersion: model.targetDshVersion,
      profile: model.profile,
    };

    // Never pass a half-synthesized report for compact Lane C payloads;
    // passing `undefined` prompts SettingsPanel to fetch the full PreflightReport.
    if (props.onOpenPreflight) {
      props.onOpenPreflight(model.fullReport ?? undefined, openOptions);
      return;
    }

    dispatchOpenPreflightView(model.fullReport ?? undefined, openOptions);
  };

  return (
    <section className="du-root du-toolview" aria-label="安全更新体检摘要卡片">
      <div className="du-tool-row">
        <span aria-hidden="true">✓</span>
        <span>已运行安全体检</span>
        <code className="du-code">{MODEL_TOOL_NAMES.PREFLIGHT}</code>
        <span className="du-mono">
          {formatVersion(model.currentDshVersion)} → {formatVersion(model.targetDshVersion)} ·{' '}
          {durationSeconds}s
        </span>
      </div>

      <div className="du-copilot-card">
        <div className="du-cc-head">
          <div className="du-shield-box du-shield-box--sm">
            <ShieldSmallIcon />
          </div>
          <div style={{ flex: '1 1 200px', minWidth: 0 }}>
            <div className="du-status-top">
              <span className="du-status-name">安全更新体检摘要</span>
              <span className="du-ver-pill">
                {formatVersion(model.currentDshVersion)} → {formatVersion(model.targetDshVersion)}
              </span>
            </div>
            <div className="du-status-meta">
              已扫描 profile <code className="du-code">{model.profile}</code> 的{' '}
              {model.counts.total} 个插件
              {model.counts.quarantined > 0 ? `（含 ${model.counts.quarantined} 个已隔离）` : ''}
            </div>
          </div>
          {conclusionChip}
        </div>

        <div className="du-cc-body">
          <div className="du-cc-pills">
            <span className="du-chip du-chip--err">
              <span className="du-chip-dot" aria-hidden="true" />
              {model.counts.blocking} 个不兼容
            </span>
            <span className="du-chip du-chip--info">
              <span className="du-chip-dot" aria-hidden="true" />
              {model.counts.coUpgradeAvailable} 个可协同升级
            </span>
            <span className="du-chip du-chip--warn">
              <span className="du-chip-dot" aria-hidden="true" />
              {model.counts.unknown} 个未知风险
            </span>
            <span className="du-chip du-chip--ok">
              <span className="du-chip-dot" aria-hidden="true" />
              {model.counts.compatible} 个已验证兼容
            </span>
          </div>

          {model.summaryNote && (
            <div className="du-pdesc">{localizeToolSummaryNote(model.summaryNote)}</div>
          )}

          {visibleAttention.length > 0 && (
            <div className="du-cc-list">
              {visibleAttention.map((item, idx) => (
                <div key={`${item.key}-${idx}`} className="du-cc-row">
                  <span className={item.chipClass}>{item.tag}</span>
                  <div className="du-cc-row-txt">
                    <strong>{item.title}</strong>：{item.summary}
                    {item.linkUrl && (
                      <>
                        {' '}
                        <a
                          className="du-link"
                          href={item.linkUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          查看参考 ↗
                        </a>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {showIncompatibleDetails && hasIncompatible && (
            <div className="du-hits-box" aria-label="不兼容与阻塞详情">
              {hostBlockers.map((gate, gateIdx) => {
                const localizedGate = localizeHostGate(gate);
                return (
                  <div key={`${gate.code}-${gateIdx}`} className="du-hit-item">
                    <div className="du-hit-meta">
                      <strong>{localizedGate.title}</strong>
                      <span className="du-mono">{gate.code}</span>
                    </div>
                    <div className="du-pdesc">{localizedGate.detail}</div>
                    {localizedGate.remediation && (
                      <div className="du-pdesc">修复建议：{localizedGate.remediation}</div>
                    )}
                  </div>
                );
              })}

              {model.blockingPlugins.map((plugin, pluginIdx) => (
                <div key={`${plugin.key}-${pluginIdx}`} className="du-hit-item">
                  <div className="du-hit-meta">
                    <strong>{plugin.packageName}</strong>
                    <span className="du-mono">{formatVersion(plugin.currentVersion)}</span>
                  </div>
                  <div className="du-pdesc du-pdesc--err">
                    {localizePluginReasons({
                      risk: 'blocking',
                      reasons: plugin.reasons,
                      staticHits: plugin.staticHits,
                    }).join('；') || '存在明确不兼容风险'}
                  </div>
                  {plugin.staticHits.length > 0 ? (
                    plugin.staticHits.map((hit, hitIdx) => {
                      const safeGuide = toSafeHttpsUrl(hit.upgradeGuideUrl);
                      return (
                        <div key={`${hit.ruleId}-${hit.file}-${hit.line}-${hitIdx}`}>
                          <div className="du-hit-meta du-mono">
                            <span>
                              {hit.file}:{hit.line} ({hit.symbolOrPattern})
                            </span>
                            {safeGuide && (
                              <a
                                className="du-link"
                                href={safeGuide}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                迁移指南 ↗
                              </a>
                            )}
                          </div>
                          <pre className="du-hit-snippet">{hit.snippet}</pre>
                        </div>
                      );
                    })
                  ) : plugin.staticHitsCount > 0 ? (
                    <div className="du-pdesc">
                      共命中 {plugin.staticHitsCount} 处静态扫描风险，点击下方「打开更新体检详情
                      ↗」查看完整源码行号与修复建议。
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="du-cc-foot">
          <span className="du-pdesc">
            安全升级前将自动创建快照，随时可一键回滚至 {formatVersion(model.currentDshVersion)}
          </span>
          <div className="du-status-acts">
            {hasIncompatible && (
              <button
                type="button"
                className="du-btn du-btn--sm du-btn--ghost"
                aria-expanded={showIncompatibleDetails}
                onClick={() => setShowIncompatibleDetails((prev) => !prev)}
              >
                {showIncompatibleDetails ? '收起不兼容详情' : '查看不兼容详情'}
              </button>
            )}
            <button
              type="button"
              className="du-btn du-btn--sm du-btn--primary"
              onClick={() => handleOpenSettingsPreflight(false)}
            >
              打开更新体检详情 ↗
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
