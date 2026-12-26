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
import { toSafeHttpsUrl } from '../api.js';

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

function buildInitialDecisions(report: PreflightReport): Record<string, UpgradePluginDecision> {
  const initial: Record<string, UpgradePluginDecision> = {};
  for (const plugin of report.plugins) {
    if (plugin.quarantined) {
      continue;
    }
    switch (plugin.risk) {
      case 'blocking':
        initial[plugin.packageName] = 'quarantine';
        break;
      case 'co-upgrade-available':
        initial[plugin.packageName] = plugin.pinned ? 'skip-pinned' : 'co-upgrade';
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

function renderHostGate(gate: HostGateFinding): React.ReactElement {
  const bannerClass =
    gate.severity === 'blocker'
      ? 'du-banner du-banner--err'
      : gate.severity === 'warning'
        ? 'du-banner du-banner--warn'
        : 'du-banner du-banner--info';

  const content = (
    <div className="du-banner-body">
      <div className="du-status-top">
        <span className="du-banner-title">{gate.title}</span>
        <span className="du-chip du-chip--src">{gate.code}</span>
      </div>
      <div>{gate.detail}</div>
      <div>
        <strong>修复步骤：</strong>
        {gate.remediation}
      </div>
      {gate.evidencePaths && gate.evidencePaths.length > 0 && (
        <div className="du-status-meta">
          <span>涉及路径：</span>
          {gate.evidencePaths.map((evidencePath) => (
            <code key={evidencePath} className="du-code">
              {evidencePath}
            </code>
          ))}
        </div>
      )}
    </div>
  );

  if (gate.severity === 'blocker') {
    return (
      <div key={gate.code} className={bannerClass} role="alert">
        {content}
      </div>
    );
  }

  return (
    <output key={gate.code} className={bannerClass}>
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

  React.useEffect(() => {
    setDecisions(buildInitialDecisions(report));
    setExpandedHits(new Set());
    setCompatibleExpanded(false);
    setCreateSnapshot(true);
  }, [report]);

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

  const ctaLabel = React.useMemo(() => {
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
  }, [actionSummary, isSubmitting, report.targetDshVersion]);

  const handleSubmit = (): void => {
    if (report.hasHardHostBlocker || isSubmitting) {
      return;
    }

    const actions: UpgradePlanPluginAction[] = [];
    for (const plugin of report.plugins) {
      if (plugin.quarantined) {
        continue;
      }
      const decision = decisions[plugin.packageName] ?? plugin.recommendedAction;
      actions.push({
        id: plugin.id,
        packageName: plugin.packageName,
        action: decision,
        currentVersion: plugin.currentVersion,
        targetVersion: decision === 'co-upgrade' ? plugin.coUpgradeCandidate?.version : undefined,
        source: decision === 'co-upgrade' ? plugin.coUpgradeCandidate?.source : undefined,
        reason: plugin.reasons[0],
      });
    }

    onSubmitUpgrade({
      reportId: report.reportId,
      profile: report.env.activeProfile,
      targetDshVersion: report.targetDshVersion,
      createSnapshot,
      autoRollback: createSnapshot,
      actions,
      hostBlockersAcknowledged: false,
    });
  };

  const durationSeconds = (report.durationMs / 1000).toFixed(1);
  const headerChip = report.hasHardHostBlocker ? (
    <span className="du-chip du-chip--err">
      <span className="du-chip-dot" aria-hidden="true" />
      命中主机阻塞项
    </span>
  ) : report.counts.blocking > 0 ? (
    <span className="du-chip du-chip--warn">
      <span className="du-chip-dot" aria-hidden="true" />含 {report.counts.blocking} 项不兼容插件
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
              <button type="button" className="du-crumb-btn" onClick={onBack}>
                ‹ 更新与插件管理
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
            <div className="du-banner du-banner--err" role="alert">
              <div className="du-banner-body">{errorMessage}</div>
            </div>
          )}

          {report.hostGates.length > 0 && (
            <section className="du-rgroup" aria-label="主机安全门禁检查">
              {report.hostGates.map(renderHostGate)}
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
                {report.breakingChangesSummary.map((item) => (
                  <div key={item}>• {item}</div>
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
              <strong className="du-stat-value">{report.counts.blocking}</strong>
            </div>
            <div className="du-stat-tile">
              <span className="du-stat-label">
                <span className="du-sdot du-sdot--info" aria-hidden="true" />
                有新版 · 协同升级
              </span>
              <strong className="du-stat-value">{report.counts.coUpgradeAvailable}</strong>
            </div>
            <div className="du-stat-tile">
              <span className="du-stat-label">
                <span className="du-sdot du-sdot--warn" aria-hidden="true" />
                未知风险 · 待确认
              </span>
              <strong className="du-stat-value">{report.counts.unknown}</strong>
            </div>
            <div className="du-stat-tile">
              <span className="du-stat-label">
                <span className="du-sdot du-sdot--ok" aria-hidden="true" />
                已验证兼容
              </span>
              <strong className="du-stat-value">{report.counts.compatible}</strong>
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

              {groups.blocking.map((plugin) => {
                const isQuarantineChecked = decisions[plugin.packageName] === 'quarantine';
                const isHitsOpen = expandedHits.has(plugin.packageName);
                const safeCommunityUrl = toSafeHttpsUrl(plugin.communityMeta?.dshPluginAppUrl);

                return (
                  <article key={plugin.id} className="du-pcard du-pcard--err">
                    <div className="du-pcard-main">
                      <input
                        type="checkbox"
                        className="du-checkbox"
                        checked={isQuarantineChecked}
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
                          <span
                            className={
                              isQuarantineChecked ? 'du-chip du-chip--err' : 'du-chip du-chip--warn'
                            }
                          >
                            {isQuarantineChecked ? '将临时隔离（保留配置）' : '强制保留（高风险）'}
                          </span>
                        </div>
                        <div className="du-pdesc du-pdesc--err">
                          {plugin.reasons.join('；') || '存在明确不兼容风险'}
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
                        {plugin.staticHits.map((hit) => {
                          const safeGuideUrl = toSafeHttpsUrl(hit.upgradeGuideUrl);
                          return (
                            <div
                              key={`${hit.ruleId}-${hit.file}-${hit.line}`}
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

              {groups.coUpgrade.map((plugin) => {
                const decision = decisions[plugin.packageName];
                const isChecked = decision === 'co-upgrade';
                const candidate = plugin.coUpgradeCandidate;

                return (
                  <article key={plugin.id} className="du-pcard">
                    <div className="du-pcard-main">
                      <input
                        type="checkbox"
                        className="du-checkbox"
                        checked={isChecked}
                        aria-label={`同步升级 ${plugin.packageName}`}
                        onChange={(event) =>
                          setPluginDecision(
                            plugin.packageName,
                            event.target.checked
                              ? 'co-upgrade'
                              : plugin.pinned
                                ? 'skip-pinned'
                                : 'keep',
                          )
                        }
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
                          {plugin.pinned && (
                            <span className="du-chip du-chip--warn">已锁定（Pin）· 默认跳过</span>
                          )}
                        </div>
                        <div className="du-pdesc">
                          {candidate?.changelogSummary ??
                            plugin.reasons[0] ??
                            `适配 ${formatVersion(report.targetDshVersion)}`}
                        </div>
                      </div>
                      <span
                        className={isChecked ? 'du-chip du-chip--info' : 'du-chip du-chip--neutral'}
                      >
                        {isChecked ? '同步升级' : plugin.pinned ? '已锁定跳过' : '暂不升级'}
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

              {groups.unknown.map((plugin) => {
                const decision = decisions[plugin.packageName] ?? 'keep';
                return (
                  <article key={plugin.id} className="du-pcard">
                    <div className="du-pcard-main">
                      <div className="du-pbody">
                        <div className="du-phead">
                          <span className="du-pname">{plugin.packageName}</span>
                          <span className="du-chip du-chip--src">
                            {formatSourceLabel(plugin.source)}
                          </span>
                          <span className="du-pver">{formatVersion(plugin.currentVersion)}</span>
                        </div>
                        <div className="du-pdesc">
                          {plugin.reasons.join('；') ||
                            '未声明 engines.dsh，静态扫描未命中已知破坏性 API'}
                        </div>
                      </div>

                      <fieldset
                        className="du-seg-tabs"
                        aria-label={`${plugin.packageName} 处理方式`}
                        style={{ margin: 0 }}
                      >
                        <button
                          type="button"
                          aria-pressed={decision === 'keep'}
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
                          className={
                            decision === 'quarantine' ? 'du-seg-tab du-seg-tab--on' : 'du-seg-tab'
                          }
                          onClick={() => setPluginDecision(plugin.packageName, 'quarantine')}
                        >
                          临时隔离
                        </button>
                      </fieldset>
                    </div>
                  </article>
                );
              })}
            </section>
          )}

          {groups.compatible.length > 0 && (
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
                  {groups.compatible.map((plugin) => (
                    <article key={plugin.id} className="du-pcard">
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
                          <div className="du-pdesc">
                            {plugin.reasons[0] ??
                              (plugin.declaredDshRange
                                ? `声明兼容 ${plugin.declaredDshRange}`
                                : '可无缝升级')}
                          </div>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      </div>

      <footer className="du-sticky-foot">
        <div className="du-sticky-inner">
          <label className="du-snap-opt">
            <input
              type="checkbox"
              className="du-checkbox"
              checked={createSnapshot}
              onChange={(event) => setCreateSnapshot(event.target.checked)}
            />
            <span>
              <span className="du-snap-opt-title">升级前自动创建回滚快照</span>
              {' · '}保存 DSH 版本、插件清单与 <code className="du-code">cordis.patch.yml</code>
              {!createSnapshot && <div className="du-snap-warn">未创建快照将无法一键回滚</div>}
            </span>
          </label>

          <div className="du-status-acts">
            {report.hasHardHostBlocker && (
              <span className="du-chip du-chip--err">已拦截一键升级：请先修复主机阻塞项</span>
            )}
            <button type="button" className="du-btn" onClick={onBack} disabled={isSubmitting}>
              暂缓升级
            </button>
            <button
              type="button"
              className="du-btn du-btn--primary"
              disabled={report.hasHardHostBlocker || isSubmitting}
              onClick={handleSubmit}
            >
              {ctaLabel}
            </button>
          </div>
        </div>
      </footer>
    </>
  );
}
