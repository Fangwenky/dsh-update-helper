import React from 'react';
import { MODEL_TOOL_NAMES } from '../../core/contracts.js';
import type { PluginCompatibilityAssessment, PreflightReport } from '../../core/types.js';
import { dispatchOpenPreflightView, toSafeHttpsUrl } from '../api.js';
import { useDuStyles } from '../styles.js';

export interface PreflightToolCardProps {
  readonly report?: PreflightReport;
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
    report: PreflightReport,
    options?: { readonly focusIncompatible?: boolean },
  ) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPreflightReport(value: unknown): value is PreflightReport {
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

function tryExtractReport(candidate: unknown): PreflightReport | null {
  if (candidate === null || candidate === undefined) {
    return null;
  }
  if (typeof candidate === 'string') {
    try {
      return tryExtractReport(JSON.parse(candidate));
    } catch {
      return null;
    }
  }
  if (isPreflightReport(candidate)) {
    return candidate;
  }
  if (isRecord(candidate)) {
    if ('report' in candidate) {
      const nested = tryExtractReport(candidate.report);
      if (nested) {
        return nested;
      }
    }
    if ('data' in candidate) {
      const nested = tryExtractReport(candidate.data);
      if (nested) {
        return nested;
      }
    }
    if ('content' in candidate && typeof candidate.content === 'string') {
      const nested = tryExtractReport(candidate.content);
      if (nested) {
        return nested;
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

function getSafePluginLink(plugin: PluginCompatibilityAssessment): string | null {
  for (const hit of plugin.staticHits) {
    const safeGuide = toSafeHttpsUrl(hit.upgradeGuideUrl);
    if (safeGuide) {
      return safeGuide;
    }
  }
  return toSafeHttpsUrl(plugin.communityMeta?.dshPluginAppUrl);
}

export function PreflightToolCard(props: PreflightToolCardProps): React.ReactElement {
  useDuStyles();
  const [showIncompatibleDetails, setShowIncompatibleDetails] = React.useState(false);

  const report = React.useMemo(() => {
    return (
      tryExtractReport(props.report) ??
      tryExtractReport(props.result) ??
      tryExtractReport(props.output) ??
      tryExtractReport(props.data) ??
      tryExtractReport(props.toolCall?.result) ??
      tryExtractReport(props.toolCall?.output)
    );
  }, [props.report, props.result, props.output, props.data, props.toolCall]);

  const effectiveStatus = props.status ?? props.state ?? props.toolCall?.status;
  const effectiveError = props.error ?? props.toolCall?.error;

  if (!report) {
    if (
      effectiveStatus === 'running' ||
      effectiveStatus === 'pending' ||
      effectiveStatus === 'loading'
    ) {
      return (
        <div className="du-root du-toolview">
          <div className="du-tool-row">
            <span>正在运行安全体检</span>
            <code className="du-code">{MODEL_TOOL_NAMES.PREFLIGHT}</code>
          </div>
        </div>
      );
    }

    return (
      <div className="du-root du-toolview">
        <output className="du-banner du-banner--warn">
          <div className="du-banner-body">
            <span className="du-banner-title">安全更新体检暂未返回结构化结果</span>
            <span>
              {typeof effectiveError === 'string' && effectiveError.length > 0
                ? effectiveError
                : '请前往设置页「更新与插件管理」重新运行体检。'}
            </span>
          </div>
        </output>
      </div>
    );
  }

  const blockingPlugins = report.plugins.filter((p) => !p.quarantined && p.risk === 'blocking');
  const coUpgradePlugins = report.plugins.filter(
    (p) => !p.quarantined && p.risk === 'co-upgrade-available',
  );
  const unknownPlugins = report.plugins.filter((p) => !p.quarantined && p.risk === 'unknown');
  const hostBlockers = report.hostGates.filter((g) => g.severity === 'blocker');

  const attentionItems: {
    readonly key: string;
    readonly chipClass: string;
    readonly tag: string;
    readonly title: string;
    readonly summary: string;
    readonly linkUrl: string | null;
  }[] = [];

  for (const gate of hostBlockers) {
    attentionItems.push({
      key: `gate-${gate.code}`,
      chipClass: 'du-chip du-chip--err',
      tag: '主机阻塞',
      title: gate.title,
      summary: gate.detail,
      linkUrl: null,
    });
  }

  for (const plugin of blockingPlugins) {
    attentionItems.push({
      key: `blocking-${plugin.id}`,
      chipClass: 'du-chip du-chip--err',
      tag: '不兼容',
      title: `${plugin.packageName} (${formatVersion(plugin.currentVersion)})`,
      summary: plugin.reasons[0] ?? '存在不兼容风险，建议升级时临时隔离（不删配置）。',
      linkUrl: getSafePluginLink(plugin),
    });
  }

  for (const plugin of coUpgradePlugins) {
    attentionItems.push({
      key: `coupgrade-${plugin.id}`,
      chipClass: 'du-chip du-chip--info',
      tag: '协同升',
      title: plugin.coUpgradeCandidate
        ? `${plugin.packageName} (→ ${formatVersion(plugin.coUpgradeCandidate.version)})`
        : plugin.packageName,
      summary:
        plugin.coUpgradeCandidate?.changelogSummary ??
        plugin.reasons[0] ??
        '已有兼容新版，可随本体同步升级。',
      linkUrl: getSafePluginLink(plugin),
    });
  }

  for (const plugin of unknownPlugins) {
    attentionItems.push({
      key: `unknown-${plugin.id}`,
      chipClass: 'du-chip du-chip--warn',
      tag: '未知',
      title: `${plugin.packageName} (${formatVersion(plugin.currentVersion)})`,
      summary: plugin.reasons[0] ?? '未声明兼容版本区间，可按静态扫描线索决定。',
      linkUrl: getSafePluginLink(plugin),
    });
  }

  const visibleAttention = attentionItems.slice(0, 4);
  const hasIncompatible = blockingPlugins.length > 0 || hostBlockers.length > 0;
  const durationSeconds = (report.durationMs / 1000).toFixed(1);

  const conclusionChip = report.hasHardHostBlocker ? (
    <span className="du-chip du-chip--err">命中 {hostBlockers.length || 1} 项主机阻塞</span>
  ) : report.counts.blocking > 0 ? (
    <span className="du-chip du-chip--warn">需处理 {report.counts.blocking} 项不兼容</span>
  ) : report.counts.coUpgradeAvailable > 0 ? (
    <span className="du-chip du-chip--info">可协同升级 {report.counts.coUpgradeAvailable} 项</span>
  ) : (
    <span className="du-chip du-chip--ok">可直接安全升级</span>
  );

  const handleOpenSettingsPreflight = (focusIncompatible = false): void => {
    if (props.onOpenPreflight) {
      props.onOpenPreflight(report, { focusIncompatible });
    }
    dispatchOpenPreflightView(report, { focusIncompatible });
  };

  return (
    <section className="du-root du-toolview" aria-label="安全更新体检摘要卡片">
      <div className="du-tool-row">
        <span aria-hidden="true">✓</span>
        <span>已运行安全体检</span>
        <code className="du-code">{MODEL_TOOL_NAMES.PREFLIGHT}</code>
        <span className="du-mono">
          {formatVersion(report.env.dshVersion)} → {formatVersion(report.targetDshVersion)} ·{' '}
          {durationSeconds}s
        </span>
      </div>

      <div className="du-copilot-card">
        <div className="du-cc-head">
          <div className="du-shield-box du-shield-box--sm">
            <ShieldSmallIcon />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="du-status-top">
              <span className="du-status-name">安全更新体检摘要</span>
              <span className="du-ver-pill">
                {formatVersion(report.env.dshVersion)} → {formatVersion(report.targetDshVersion)}
              </span>
            </div>
            <div className="du-status-meta">
              已扫描 profile <code className="du-code">{report.env.activeProfile}</code> 的{' '}
              {report.counts.total} 个插件
              {report.counts.quarantined > 0 ? `（含 ${report.counts.quarantined} 个已隔离）` : ''}
            </div>
          </div>
          {conclusionChip}
        </div>

        <div className="du-cc-body">
          <div className="du-cc-pills">
            <span className="du-chip du-chip--err">
              <span className="du-chip-dot" aria-hidden="true" />
              {report.counts.blocking} 个不兼容
            </span>
            <span className="du-chip du-chip--info">
              <span className="du-chip-dot" aria-hidden="true" />
              {report.counts.coUpgradeAvailable} 个可协同升级
            </span>
            <span className="du-chip du-chip--warn">
              <span className="du-chip-dot" aria-hidden="true" />
              {report.counts.unknown} 个未知风险
            </span>
            <span className="du-chip du-chip--ok">
              <span className="du-chip-dot" aria-hidden="true" />
              {report.counts.compatible} 个已验证兼容
            </span>
          </div>

          {visibleAttention.length > 0 && (
            <div className="du-cc-list">
              {visibleAttention.map((item) => (
                <div key={item.key} className="du-cc-row">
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
              {hostBlockers.map((gate) => (
                <div key={gate.code} className="du-hit-item">
                  <div className="du-hit-meta">
                    <strong>{gate.title}</strong>
                    <span className="du-mono">{gate.code}</span>
                  </div>
                  <div className="du-pdesc">{gate.detail}</div>
                  <div className="du-pdesc">修复建议：{gate.remediation}</div>
                </div>
              ))}

              {blockingPlugins.map((plugin) => (
                <div key={plugin.id} className="du-hit-item">
                  <div className="du-hit-meta">
                    <strong>{plugin.packageName}</strong>
                    <span className="du-mono">{formatVersion(plugin.currentVersion)}</span>
                  </div>
                  <div className="du-pdesc du-pdesc--err">{plugin.reasons.join('；')}</div>
                  {plugin.staticHits.map((hit) => {
                    const safeGuide = toSafeHttpsUrl(hit.upgradeGuideUrl);
                    return (
                      <div key={`${hit.ruleId}-${hit.file}-${hit.line}`}>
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
                  })}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="du-cc-foot">
          <span className="du-pdesc">
            安全升级前将自动创建快照，随时可一键回滚至 {formatVersion(report.env.dshVersion)}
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
