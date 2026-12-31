import React from 'react';
import type { CreatePlanRequestDto } from '../../core/contracts.js';
import type {
  HostGateFinding,
  PluginCompatibilityAssessment,
  PluginSourceKind,
  PreflightReport,
  UpgradePlanPluginAction,
  UpgradePluginDecision,
} from '../../core/types.js';
import { CONTROL_CHARS_RE } from '../../core/validators.js';
import { toSafeHttpsUrl } from '../api.js';
import {
  localizeBreakingChangeLine,
  localizeBreakingRuleById,
  localizeHostGate,
  localizePluginReasons,
  selectPrimaryReason,
} from '../localize.js';

const MAX_ACTION_REASON_LENGTH = 500;

function truncateActionReason(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const cleaned = raw.replace(new RegExp(CONTROL_CHARS_RE.source, 'g'), ' ').trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  if (cleaned.length <= MAX_ACTION_REASON_LENGTH) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_ACTION_REASON_LENGTH - 1)}…`;
}

export interface PreflightViewProps {
  readonly report: PreflightReport;
  readonly isSubmitting?: boolean;
  readonly errorMessage?: string | null;
  readonly onBack: () => void;
  readonly onSubmitUpgrade: (planInput: CreatePlanRequestDto) => void;
}

function formatVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

function formatSourceLabel(source: PluginSourceKind): string {
  switch (source) {
    case 'npm':
      return 'npm';
    case 'github':
      return 'GitHub';
    case 'local-link':
      return '本地';
    case 'official-optional':
      return '官方可选';
    case 'tarball':
      return 'Tarball';
    case 'home-readonly':
      return '全局只读';
  }
}

function canCoUpgradePlugin(plugin: PluginCompatibilityAssessment): boolean {
  return plugin.source !== 'home-readonly' && Boolean(plugin.coUpgradeCandidate);
}

function buildInitialDecisions(report: PreflightReport): Record<string, UpgradePluginDecision> {
  const initial: Record<string, UpgradePluginDecision> = {};
  for (const plugin of report.plugins) {
    if (plugin.quarantined) {
      continue;
    }
    if (plugin.source === 'home-readonly') {
      initial[plugin.packageName] = 'keep';
      continue;
    }
    switch (plugin.risk) {
      case 'blocking':
        initial[plugin.packageName] = 'quarantine';
        break;
      case 'co-upgrade-available':
        if (!plugin.coUpgradeCandidate) {
          initial[plugin.packageName] = 'keep';
        } else {
          initial[plugin.packageName] = plugin.pinned ? 'skip-pinned' : 'co-upgrade';
        }
        break;
      case 'unknown':
        initial[plugin.packageName] = 'keep';
        break;
      case 'compatible':
        initial[plugin.packageName] = 'keep';
        break;
    }
  }
  return initial;
}

function deduplicateStrings(
  values: readonly string[],
): readonly { readonly value: string; readonly key: string }[] {
  const seen = new Map<string, number>();
  return values.map((value) => {
    const count = (seen.get(value) ?? 0) + 1;
    seen.set(value, count);
    return { value, key: count === 1 ? value : `${value}#${count}` };
  });
}

function renderHostGate(gate: HostGateFinding, key: string): React.ReactElement {
  const localized = localizeHostGate(gate);
  const bannerClass =
    gate.severity === 'blocker'
      ? 'du-banner du-banner--err'
      : gate.severity === 'warning'
        ? 'du-banner du-banner--warn'
        : 'du-banner du-banner--info';

  const content = (
    <div className="du-banner-body">
      <div className="du-status-top">
        <span className="du-banner-title">{localized.title}</span>
        <span className="du-chip du-chip--src">{gate.code}</span>
      </div>
      <div>{localized.detail}</div>
      <div>
        <strong>修复步骤：</strong>
        {localized.remediation}
      </div>
      {gate.evidencePaths && gate.evidencePaths.length > 0 && (
        <div className="du-status-meta">
          <span>涉及路径：</span>
          {deduplicateStrings(gate.evidencePaths).map((entry) => (
            <code key={entry.key} className="du-code">
              {entry.value}
            </code>
          ))}
        </div>
      )}
    </div>
  );

  if (gate.severity === 'blocker') {
    return (
      <div key={key} className={bannerClass} role="alert">
        {content}
      </div>
    );
  }

  return (
    <output key={key} className={bannerClass}>
      {content}
    </output>
  );
}

export function PreflightView({
  report,
  isSubmitting = false,
  errorMessage,
  onBack,
  onSubmitUpgrade,
}: PreflightViewProps): React.ReactElement {
  const [decisions, setDecisions] = React.useState<Record<string, UpgradePluginDecision>>(() =>
    buildInitialDecisions(report),
  );
  const [createSnapshot, setCreateSnapshot] = React.useState(true);
  const [expandedHits, setExpandedHits] = React.useState<ReadonlySet<string>>(() => new Set());
  const [compatibleExpanded, setCompatibleExpanded] = React.useState(false);
  const errorBannerRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    setDecisions(buildInitialDecisions(report));
    setExpandedHits(new Set());
    setCompatibleExpanded(false);
    setCreateSnapshot(true);
  }, [report]);

  React.useEffect(() => {
    if (errorMessage && typeof errorBannerRef.current?.scrollIntoView === 'function') {
      errorBannerRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [errorMessage]);

  const hasHardBlocker = React.useMemo(
    () => report.hasHardHostBlocker || report.hostGates.some((gate) => gate.severity === 'blocker'),
    [report.hasHardHostBlocker, report.hostGates],
  );

  const groups = React.useMemo(() => {
    const blocking: PluginCompatibilityAssessment[] = [];
    const coUpgrade: PluginCompatibilityAssessment[] = [];
    const unknown: PluginCompatibilityAssessment[] = [];
    const compatible: PluginCompatibilityAssessment[] = [];
    let quarantinedCount = 0;

    for (const plugin of report.plugins) {
      if (plugin.quarantined) {
        quarantinedCount += 1;
        continue;
      }
      switch (plugin.risk) {
        case 'blocking':
          blocking.push(plugin);
          break;
        case 'co-upgrade-available':
          coUpgrade.push(plugin);
          break;
        case 'unknown':
          unknown.push(plugin);
          break;
        case 'compatible':
          compatible.push(plugin);
          break;
      }
    }

    return { blocking, coUpgrade, unknown, compatible, quarantinedCount };
  }, [report.plugins]);

  const setPluginDecision = (packageName: string, decision: UpgradePluginDecision): void => {
    setDecisions((prev) => ({ ...prev, [packageName]: decision }));
  };

  const toggleHits = (packageName: string): void => {
    setExpandedHits((prev) => {
      const next = new Set(prev);
      if (next.has(packageName)) {
        next.delete(packageName);
      } else {
        next.add(packageName);
      }
      return next;
    });
  };

  const actionSummary = React.useMemo(() => {
    let coUpgradeCount = 0;
    let quarantineCount = 0;
    for (const decision of Object.values(decisions)) {
      if (decision === 'co-upgrade') {
        coUpgradeCount += 1;
      } else if (decision === 'quarantine') {
        quarantineCount += 1;
      }
    }
    return { coUpgradeCount, quarantineCount };
  }, [decisions]);

  const isSameVersion = report.env.dshVersion === report.targetDshVersion;

  const ctaLabel = React.useMemo(() => {
    if (isSameVersion) {
      return '当前已是目标版本，无需升级';
    }
    if (isSubmitting) {
      return '正在生成并执行安全升级…';
    }
    const parts: string[] = [];
    if (actionSummary.coUpgradeCount > 0) {
      parts.push(`协同更新 ${actionSummary.coUpgradeCount} 个`);
    }
    if (actionSummary.quarantineCount > 0) {
      parts.push(`临时隔离 ${actionSummary.quarantineCount} 个`);
    }
    if (parts.length > 0) {
      return `安全升级（${parts.join('、')}）`;
    }
    return `一键安全升级至 ${formatVersion(report.targetDshVersion)}`;
  }, [actionSummary, isSameVersion, isSubmitting, report.targetDshVersion]);

  const handleSubmit = (): void => {
    if (hasHardBlocker || isSameVersion || isSubmitting) {
      return;
    }

    const actions: UpgradePlanPluginAction[] = [];
    for (const plugin of report.plugins) {
      if (plugin.quarantined) {
        continue;
      }
      const rawDecision =
        plugin.source === 'home-readonly'
          ? 'keep'
          : (decisions[plugin.packageName] ?? plugin.recommendedAction);
      const decision: UpgradePluginDecision =
        rawDecision === 'co-upgrade' && !canCoUpgradePlugin(plugin) ? 'keep' : rawDecision;

      const safeReason = truncateActionReason(plugin.reasons[0]);
      actions.push({
        id: plugin.id,
        packageName: plugin.packageName,
        action: decision,
        currentVersion: plugin.currentVersion,
        targetVersion:
          decision === 'co-upgrade'
            ? (plugin.coUpgradeCandidate?.githubSpec ?? plugin.coUpgradeCandidate?.version)
            : undefined,
        source: decision === 'co-upgrade' ? plugin.coUpgradeCandidate?.source : undefined,
        ...(safeReason !== undefined ? { reason: safeReason } : {}),
      });
    }

    onSubmitUpgrade({
      reportId: report.reportId,
      profile: report.env.activeProfile,
      targetDshVersion: report.targetDshVersion,
      createSnapshot,
      autoRollback: createSnapshot,
      actions,
      ...(hasHardBlocker ? { hostBlockersAcknowledged: false } : {}),
    });
  };

  const durationSeconds = (report.durationMs / 1000).toFixed(1);
  const headerChip = hasHardBlocker ? (
    <span className="du-chip du-chip--err">
      <span className="du-chip-dot" aria-hidden="true" />
      命中主机阻塞项
    </span>
  ) : groups.blocking.length > 0 ? (
    <span className="du-chip du-chip--warn">
      <span className="du-chip-dot" aria-hidden="true" />含 {groups.blocking.length} 项不兼容插件
    </span>
  ) : (
    <span className="du-chip du-chip--ok">
      <span className="du-chip-dot" aria-hidden="true" />
      可安全升级
    </span>
  );

  return (
    <>
      <div className="du-scroll">
        <div className="du-container">
          <header className="du-page-head">
            <nav className="du-crumb" aria-label="面包屑导航">
              <button
                type="button"
                className="du-crumb-btn"
                disabled={isSubmitting}
                onClick={onBack}
              >
                ‹ DSH 更新助手
              </button>
              <span aria-hidden="true">/</span>
              <span className="du-crumb-cur">更新前兼容性体检</span>
            </nav>
            <div className="du-page-head-row">
              <h2 className="du-page-title">
                DeepSeek Harness {formatVersion(report.env.dshVersion)} →{' '}
                {formatVersion(report.targetDshVersion)} 安全升级方案
              </h2>
              {headerChip}
            </div>
          </header>

          {errorMessage && (
            <div ref={errorBannerRef} className="du-banner du-banner--err" role="alert">
              <div className="du-banner-body">{errorMessage}</div>
            </div>
          )}

          {report.hostGates.length > 0 && (
            <section className="du-rgroup" aria-label="主机安全门禁检查">
              {(() => {
                const seen = new Map<string, number>();
                return report.hostGates.map((gate) => {
                  const base = `${gate.code}:${gate.title}`;
                  const count = (seen.get(base) ?? 0) + 1;
                  seen.set(base, count);
                  return renderHostGate(gate, count === 1 ? base : `${base}#${count}`);
                });
              })()}
            </section>
          )}

          <section className="du-status-card du-status-card--stack" aria-label="目标版本摘要">
            <div className="du-status-top">
              <span className="du-status-name">
                {formatVersion(report.targetDshVersion)} 更新摘要与破坏性变更
              </span>
              <span className="du-chip du-chip--neutral">
                已通过官方清单 + 静态扫描（{durationSeconds}s）
              </span>
              {report.catalogDegraded && (
                <span className="du-chip du-chip--warn">离线缓存模式</span>
              )}
            </div>

            {report.breakingChangesSummary.length > 0 ? (
              <div className="du-breaking-box">
                <strong>API 破坏性变更：</strong>
                {deduplicateStrings(
                  report.breakingChangesSummary.map((line) => localizeBreakingChangeLine(line)),
                ).map((entry) => (
                  <div key={entry.key}>• {entry.value}</div>
                ))}
              </div>
            ) : (
              <div className="du-pdesc">目标版本未检测到已知插件 API 破坏性变更。</div>
            )}
          </section>

          <section className="du-stat-strip" aria-label="风险分级统计">
            <div className="du-stat-tile">
              <span className="du-stat-label">
                <span className="du-sdot du-sdot--err" aria-hidden="true" />
                明确不兼容 · 建议隔离
              </span>
              <strong className="du-stat-value">{groups.blocking.length}</strong>
            </div>
            <div className="du-stat-tile">
              <span className="du-stat-label">
                <span className="du-sdot du-sdot--info" aria-hidden="true" />
                有新版 · 协同升级
              </span>
              <strong className="du-stat-value">{groups.coUpgrade.length}</strong>
            </div>
            <div className="du-stat-tile">
              <span className="du-stat-label">
                <span className="du-sdot du-sdot--warn" aria-hidden="true" />
                未知风险 · 待确认
              </span>
              <strong className="du-stat-value">{groups.unknown.length}</strong>
            </div>
            <div className="du-stat-tile">
              <span className="du-stat-label">
                <span className="du-sdot du-sdot--ok" aria-hidden="true" />
                已验证兼容
              </span>
              <strong className="du-stat-value">{groups.compatible.length}</strong>
            </div>
          </section>

          {groups.blocking.length > 0 && (
            <section className="du-rgroup" aria-label="明确不兼容插件">
              <div className="du-rgroup-hd">
                <span className="du-chip du-chip--err">
                  <span className="du-chip-dot" aria-hidden="true" />
                  明确不兼容（{groups.blocking.length}）
                </span>
                <span className="du-rgroup-hint">
                  建议升级时自动临时隔离（保留配置），待作者发布兼容新版后再一键恢复
                </span>
              </div>

              {groups.blocking.map((plugin, idx) => {
                const isReadonly = plugin.source === 'home-readonly';
                const isQuarantineChecked =
                  !isReadonly && decisions[plugin.packageName] === 'quarantine';
                const isHitsOpen = expandedHits.has(plugin.packageName);
                const safeCommunityUrl = toSafeHttpsUrl(plugin.communityMeta?.dshPluginAppUrl);

                return (
                  <article key={`${plugin.id}-${idx}`} className="du-pcard du-pcard--err">
                    <div className="du-pcard-main">
                      <input
                        type="checkbox"
                        className="du-checkbox"
                        checked={isQuarantineChecked}
                        disabled={isReadonly || isSubmitting}
                        aria-label={`临时隔离 ${plugin.packageName}`}
                        onChange={(event) =>
                          setPluginDecision(
                            plugin.packageName,
                            event.target.checked ? 'quarantine' : 'keep',
                          )
                        }
                      />
                      <div className="du-pbody">
                        <div className="du-phead">
                          <span className="du-pname">{plugin.packageName}</span>
                          <span className="du-chip du-chip--src">
                            {formatSourceLabel(plugin.source)}
                          </span>
                          <span className="du-pver">{formatVersion(plugin.currentVersion)}</span>
                          {isReadonly ? (
                            <span
                              className="du-chip du-chip--neutral"
                              title="该插件位于全局只读层，升级计划无法修改其状态"
                            >
                              全局只读
                            </span>
                          ) : (
                            <span
                              className={
                                isQuarantineChecked
                                  ? 'du-chip du-chip--err'
                                  : 'du-chip du-chip--warn'
                              }
                            >
                              {isQuarantineChecked
                                ? '将临时隔离（保留配置）'
                                : '强制保留（高风险）'}
                            </span>
                          )}
                        </div>
                        <div className="du-pdesc du-pdesc--err">
                          <span>
                            {localizePluginReasons(plugin).join('；') || '存在明确不兼容风险'}
                          </span>
                          {safeCommunityUrl && plugin.staticHits.length === 0 && (
                            <>
                              {' · '}
                              <a
                                className="du-link"
                                href={safeCommunityUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                在插件目录查看详情 ↗
                              </a>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="du-pacts">
                        {plugin.staticHits.length > 0 && (
                          <button
                            type="button"
                            className="du-btn du-btn--sm"
                            aria-expanded={isHitsOpen}
                            onClick={() => toggleHits(plugin.packageName)}
                          >
                            {isHitsOpen ? '收起源码命中' : '查看源码命中'}
                          </button>
                        )}
                      </div>
                    </div>

                    {isHitsOpen && plugin.staticHits.length > 0 && (
                      <div className="du-hits-box">
                        {plugin.staticHits.map((hit, hitIdx) => {
                          const safeGuideUrl = toSafeHttpsUrl(hit.upgradeGuideUrl);
                          const ruleZh = localizeBreakingRuleById(hit.ruleId);
                          return (
                            <div
                              key={`${hit.ruleId}-${hit.file}-${hit.line}-${hitIdx}`}
                              className="du-hit-item"
                            >
                              <div className="du-hit-meta">
                                <span className="du-mono">
                                  {hit.file}:{hit.line} · <code>{hit.symbolOrPattern}</code>
                                </span>
                                <span className="du-mono">
                                  引入于 {formatVersion(hit.introducedInDsh)}
                                </span>
                              </div>
                              {ruleZh && (
                                <div className="du-pdesc">
                                  <strong>{ruleZh.titleZh}</strong>
                                  {ruleZh.remediationZh ? `：${ruleZh.remediationZh}` : ''}
                                </div>
                              )}
                              <pre className="du-hit-snippet">{hit.snippet}</pre>
                              {safeGuideUrl && (
                                <a
                                  className="du-link"
                                  href={safeGuideUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  查看迁移指南 ↗
                                </a>
                              )}
                            </div>
                          );
                        })}
                        {safeCommunityUrl && (
                          <a
                            className="du-link"
                            href={safeCommunityUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            在插件目录查看详情 ↗
                          </a>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </section>
          )}

          {groups.coUpgrade.length > 0 && (
            <section className="du-rgroup" aria-label="有新版可协同升级插件">
              <div className="du-rgroup-hd">
                <span className="du-chip du-chip--info">
                  <span className="du-chip-dot" aria-hidden="true" />
                  有新版可协同升级（{groups.coUpgrade.length}）
                </span>
                <span className="du-rgroup-hint">
                  未锁定插件已自动勾选，随 DSH 本体同步升级至兼容版本
                </span>
              </div>

              {groups.coUpgrade.map((plugin, idx) => {
                const isReadonly = plugin.source === 'home-readonly';
                const candidate = plugin.coUpgradeCandidate;
                const canUpgrade = canCoUpgradePlugin(plugin);
                const decision = decisions[plugin.packageName];
                const isChecked = canUpgrade && decision === 'co-upgrade';

                return (
                  <article key={`${plugin.id}-${idx}`} className="du-pcard">
                    <div className="du-pcard-main">
                      <input
                        type="checkbox"
                        className="du-checkbox"
                        checked={isChecked}
                        disabled={!canUpgrade || isSubmitting}
                        aria-label={`同步升级 ${plugin.packageName}`}
                        onChange={(event) => {
                          if (!canUpgrade) {
                            return;
                          }
                          setPluginDecision(
                            plugin.packageName,
                            event.target.checked
                              ? 'co-upgrade'
                              : plugin.pinned
                                ? 'skip-pinned'
                                : 'keep',
                          );
                        }}
                      />
                      <div className="du-pbody">
                        <div className="du-phead">
                          <span className="du-pname">{plugin.packageName}</span>
                          <span className="du-chip du-chip--src">
                            {formatSourceLabel(plugin.source)}
                          </span>
                          <span className="du-pver">
                            {formatVersion(plugin.currentVersion)}
                            {candidate ? (
                              <>
                                {' → '}
                                <strong className="du-pver-next">
                                  {formatVersion(candidate.version)}
                                </strong>
                              </>
                            ) : null}
                          </span>
                          {isReadonly && (
                            <span
                              className="du-chip du-chip--neutral"
                              title="该插件位于全局只读层，升级计划无法修改其版本"
                            >
                              全局只读
                            </span>
                          )}
                          {!isReadonly && plugin.pinned && (
                            <span className="du-chip du-chip--warn">已锁定（Pin）· 默认跳过</span>
                          )}
                        </div>
                        <div className="du-pdesc">
                          {candidate?.changelogSummary ??
                            selectPrimaryReason(plugin) ??
                            `适配 ${formatVersion(report.targetDshVersion)}`}
                        </div>
                      </div>
                      <span
                        className={isChecked ? 'du-chip du-chip--info' : 'du-chip du-chip--neutral'}
                      >
                        {isReadonly
                          ? '全局只读'
                          : isChecked
                            ? '同步升级'
                            : !candidate
                              ? '无可用候选版本'
                              : plugin.pinned
                                ? '已锁定跳过'
                                : '暂不升级'}
                      </span>
                    </div>
                  </article>
                );
              })}
            </section>
          )}

          {groups.unknown.length > 0 && (
            <section className="du-rgroup" aria-label="未知风险插件">
              <div className="du-rgroup-hd">
                <span className="du-chip du-chip--warn">
                  <span className="du-chip-dot" aria-hidden="true" />
                  未知风险（{groups.unknown.length}）
                </span>
                <span className="du-rgroup-hint">
                  未声明兼容范围，建议结合静态扫描线索自行选择保持启用或临时隔离
                </span>
              </div>

              {groups.unknown.map((plugin, idx) => {
                const isReadonly = plugin.source === 'home-readonly';
                const decision = isReadonly ? 'keep' : (decisions[plugin.packageName] ?? 'keep');
                const isHitsOpen = expandedHits.has(plugin.packageName);
                const safeCommunityUrl = toSafeHttpsUrl(plugin.communityMeta?.dshPluginAppUrl);

                return (
                  <article key={`${plugin.id}-${idx}`} className="du-pcard">
                    <div className="du-pcard-main">
                      <div className="du-pbody">
                        <div className="du-phead">
                          <span className="du-pname">{plugin.packageName}</span>
                          <span className="du-chip du-chip--src">
                            {formatSourceLabel(plugin.source)}
                          </span>
                          <span className="du-pver">{formatVersion(plugin.currentVersion)}</span>
                          {isReadonly && (
                            <span
                              className="du-chip du-chip--neutral"
                              title="该插件位于全局只读层，升级计划无法修改其状态"
                            >
                              全局只读
                            </span>
                          )}
                        </div>
                        <div className="du-pdesc">
                          <span>
                            {localizePluginReasons(plugin).join('；') ||
                              '未声明 engines.dsh，静态扫描未命中已知破坏性 API'}
                          </span>
                          {safeCommunityUrl && (
                            <>
                              {' · '}
                              <a
                                className="du-link"
                                href={safeCommunityUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                在插件目录查看详情 ↗
                              </a>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="du-pacts">
                        {plugin.staticHits.length > 0 && (
                          <button
                            type="button"
                            className="du-btn du-btn--sm"
                            aria-expanded={isHitsOpen}
                            onClick={() => toggleHits(plugin.packageName)}
                          >
                            {isHitsOpen ? '收起扫描线索' : '查看扫描线索'}
                          </button>
                        )}
                        <fieldset
                          className="du-seg-tabs"
                          aria-label={`${plugin.packageName} 处理方式`}
                          style={{ margin: 0 }}
                        >
                          <button
                            type="button"
                            aria-pressed={decision === 'keep'}
                            disabled={isReadonly || isSubmitting}
                            className={
                              decision === 'keep' ? 'du-seg-tab du-seg-tab--on' : 'du-seg-tab'
                            }
                            onClick={() => setPluginDecision(plugin.packageName, 'keep')}
                          >
                            保持启用
                          </button>
                          <button
                            type="button"
                            aria-pressed={decision === 'quarantine'}
                            disabled={isReadonly || isSubmitting}
                            className={
                              decision === 'quarantine' ? 'du-seg-tab du-seg-tab--on' : 'du-seg-tab'
                            }
                            onClick={() => setPluginDecision(plugin.packageName, 'quarantine')}
                          >
                            临时隔离
                          </button>
                        </fieldset>
                      </div>
                    </div>

                    {isHitsOpen && plugin.staticHits.length > 0 && (
                      <div className="du-hits-box">
                        {plugin.staticHits.map((hit, hitIdx) => {
                          const safeGuideUrl = toSafeHttpsUrl(hit.upgradeGuideUrl);
                          const ruleZh = localizeBreakingRuleById(hit.ruleId);
                          return (
                            <div
                              key={`${hit.ruleId}-${hit.file}-${hit.line}-${hitIdx}`}
                              className="du-hit-item"
                            >
                              <div className="du-hit-meta">
                                <span className="du-mono">
                                  {hit.file}:{hit.line} · <code>{hit.symbolOrPattern}</code>
                                </span>
                                <span className="du-mono">
                                  引入于 {formatVersion(hit.introducedInDsh)}
                                </span>
                              </div>
                              {ruleZh && (
                                <div className="du-pdesc">
                                  <strong>{ruleZh.titleZh}</strong>
                                  {ruleZh.remediationZh ? `：${ruleZh.remediationZh}` : ''}
                                </div>
                              )}
                              <pre className="du-hit-snippet">{hit.snippet}</pre>
                              {safeGuideUrl && (
                                <a
                                  className="du-link"
                                  href={safeGuideUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  查看迁移指南 ↗
                                </a>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </article>
                );
              })}
            </section>
          )}

          {groups.compatible.length > 0 ? (
            <section className="du-rgroup" aria-label="已验证兼容插件">
              <div className="du-rgroup-fold">
                <span className="du-chip du-chip--ok">
                  <span className="du-chip-dot" aria-hidden="true" />
                  已验证兼容（{groups.compatible.length}）
                </span>
                <span>
                  {groups.compatible
                    .slice(0, 3)
                    .map((p) => p.packageName)
                    .join('、')}
                  {groups.compatible.length > 3 ? ` 等 ${groups.compatible.length} 个插件` : ''}
                  均已验证兼容 {formatVersion(report.targetDshVersion)}
                  {groups.quarantinedCount > 0
                    ? `（另有 ${groups.quarantinedCount} 个已隔离插件保持原态）`
                    : ''}
                </span>
                <button
                  type="button"
                  className="du-btn du-btn--sm du-btn--ghost"
                  aria-expanded={compatibleExpanded}
                  onClick={() => setCompatibleExpanded((prev) => !prev)}
                >
                  {compatibleExpanded ? '收起' : '展开'}
                </button>
              </div>

              {compatibleExpanded && (
                <div className="du-plist">
                  {groups.compatible.map((plugin, idx) => (
                    <article key={`${plugin.id}-${idx}`} className="du-pcard">
                      <div className="du-pcard-main">
                        <div className="du-pbody">
                          <div className="du-phead">
                            <span className="du-pname">{plugin.packageName}</span>
                            <span className="du-chip du-chip--src">
                              {formatSourceLabel(plugin.source)}
                            </span>
                            <span className="du-pver">{formatVersion(plugin.currentVersion)}</span>
                            <span className="du-chip du-chip--ok">已验证兼容</span>
                          </div>
                          <div className="du-pdesc">{selectPrimaryReason(plugin)}</div>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          ) : groups.quarantinedCount > 0 ? (
            <section className="du-rgroup" aria-label="已隔离插件说明">
              <div className="du-rgroup-fold">
                <span className="du-chip du-chip--neutral">
                  已隔离（{groups.quarantinedCount}）
                </span>
                <span>另有 {groups.quarantinedCount} 个已隔离插件在本次升级中保持原态。</span>
              </div>
            </section>
          ) : null}
        </div>
      </div>

      <footer className="du-sticky-foot">
        <div className="du-sticky-stack">
          {errorMessage && (
            <div className="du-sticky-err" data-du-sticky-error="true">
              <span className="du-sticky-err-badge" aria-hidden="true">
                !
              </span>
              <span className="du-sticky-err-text">{errorMessage}</span>
            </div>
          )}
          <div className="du-sticky-inner">
            <label className="du-snap-opt">
              <input
                type="checkbox"
                className="du-checkbox"
                checked={createSnapshot}
                disabled={isSubmitting}
                onChange={(event) => setCreateSnapshot(event.target.checked)}
              />
              <span>
                <span className="du-snap-opt-title">升级前自动创建回滚快照</span>
                {' · '}保存 DSH 版本、插件清单与 <code className="du-code">cordis.patch.yml</code>
                {!createSnapshot && <div className="du-snap-warn">未创建快照将无法一键回滚</div>}
              </span>
            </label>

            <div className="du-status-acts du-sticky-actions">
              {hasHardBlocker && (
                <span className="du-chip du-chip--err">已拦截一键升级：请先修复主机阻塞项</span>
              )}
              <button type="button" className="du-btn" onClick={onBack} disabled={isSubmitting}>
                暂缓升级
              </button>
              <button
                type="button"
                className="du-btn du-btn--primary"
                disabled={hasHardBlocker || isSameVersion || isSubmitting}
                onClick={handleSubmit}
              >
                {ctaLabel}
              </button>
            </div>
          </div>
        </div>
      </footer>
    </>
  );
}
