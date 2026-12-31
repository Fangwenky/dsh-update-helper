import React from 'react';
import type { StatusResponseDto } from '../../core/contracts.js';
import type {
  DshDistributionKind,
  PluginCompatibilityAssessment,
  PluginSourceKind,
  QuarantineRecord,
} from '../../core/types.js';
import { toSafeHttpsUrl } from '../api.js';
import {
  localizePluginReason,
  resolveQuarantineUpgradeVersion,
  selectPrimaryReason,
} from '../localize.js';

export type DashboardFilter = 'all' | 'updatable' | 'incompatible' | 'disabled';

export interface DashboardViewProps {
  readonly status: StatusResponseDto;
  readonly isRefreshing?: boolean;
  readonly isRunningPreflight?: boolean;
  readonly isUpdatingPlugins?: boolean;
  readonly anyWriteInFlight?: boolean;
  readonly busyPackages?: ReadonlySet<string>;
  readonly updatingPackages?: ReadonlySet<string>;
  readonly busyQuarantinePackages?: ReadonlySet<string>;
  readonly errorMessage?: string | null;
  readonly errorKind?: 'load' | 'action';
  readonly failedUpdatePlugins?: readonly PluginCompatibilityAssessment[];
  readonly onDismissError?: () => void;
  readonly onRetryFailedPlugins?: () => void;
  readonly onRefresh: () => void;
  readonly onOpenPreflight: () => void;
  readonly onCheckUpdates?: () => void;
  readonly onOpenSnapshots: () => void;
  readonly onOpenProgress?: () => void;
  readonly onTogglePlugin: (
    plugin: PluginCompatibilityAssessment,
    nextEnabled: boolean,
    forceEnableQuarantined?: boolean,
  ) => void;
  readonly onTogglePin: (plugin: PluginCompatibilityAssessment) => void;
  readonly onUpdatePlugin: (plugin: PluginCompatibilityAssessment) => void;
  readonly onSafeUpdatePlugin?: (plugin: PluginCompatibilityAssessment) => void;
  readonly onBatchUpdatePlugins?: (plugins: readonly PluginCompatibilityAssessment[]) => void;
  readonly onCheckQuarantinedPlugin: (
    plugin: PluginCompatibilityAssessment,
    record?: QuarantineRecord,
  ) => void;
}

function formatDistributionLabel(kind: DshDistributionKind): string {
  switch (kind) {
    case 'electron-desktop':
      return 'Desktop';
    case 'npm-global':
      return 'Web CLI · npm';
    case 'pnpm-global':
      return 'Web CLI · pnpm';
    case 'npx-ephemeral':
      return 'npx 临时运行';
    case 'git-source':
      return 'Git 源码';
    default:
      return '未知分发';
  }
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

function formatVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

function getRiskOrder(plugin: PluginCompatibilityAssessment): number {
  if (plugin.quarantined) {
    return 4;
  }
  switch (plugin.risk) {
    case 'blocking':
      return 0;
    case 'co-upgrade-available':
      return 1;
    case 'unknown':
      return 2;
    case 'compatible':
      return 3;
  }
}

function hasCompatibleStandaloneUpdate(plugin: PluginCompatibilityAssessment): boolean {
  return Boolean(
    !plugin.quarantined &&
      plugin.source !== 'home-readonly' &&
      plugin.source !== 'local-link' &&
      plugin.source !== 'tarball' &&
      plugin.availableUpdate?.latestCompatibleVersion,
  );
}

function matchesFilter(plugin: PluginCompatibilityAssessment, filter: DashboardFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'updatable':
      return (
        !plugin.quarantined &&
        Boolean(plugin.availableUpdate?.latestCompatibleVersion || plugin.coUpgradeCandidate)
      );
    case 'incompatible':
      return !plugin.quarantined && plugin.risk === 'blocking';
    case 'disabled':
      return !plugin.enabled || plugin.quarantined;
  }
}

function matchesQuery(plugin: PluginCompatibilityAssessment, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return true;
  }
  const fields = [
    plugin.displayName,
    plugin.packageName,
    plugin.source,
    formatSourceLabel(plugin.source),
    plugin.currentVersion,
    plugin.declaredDshRange ?? '',
    ...plugin.reasons,
  ];
  return fields.some((field) => field.toLowerCase().includes(normalized));
}

function ShieldIcon(): React.ReactElement {
  return (
    <svg
      width="20"
      height="20"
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

function HistoryIcon(): React.ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function SearchIcon(): React.ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </svg>
  );
}

function RefreshIcon(): React.ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

function PinIcon(): React.ReactElement {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 17v5" />
      <path d="M8 3h8l-1 6 3 3v1H6v-1l3-3-1-6z" />
    </svg>
  );
}

function renderStatusChip(
  plugin: PluginCompatibilityAssessment,
  targetVersion: string,
): React.ReactElement {
  if (plugin.quarantined) {
    return <span className="du-chip du-chip--neutral">已隔离</span>;
  }
  switch (plugin.risk) {
    case 'blocking':
      return (
        <span className="du-chip du-chip--err">
          <span className="du-chip-dot" aria-hidden="true" />
          不兼容 {formatVersion(targetVersion)}
        </span>
      );
    case 'co-upgrade-available':
      return (
        <span className="du-chip du-chip--info">
          <span className="du-chip-dot" aria-hidden="true" />
          有新版协同升
        </span>
      );
    case 'unknown':
      return (
        <span className="du-chip du-chip--warn">
          <span className="du-chip-dot" aria-hidden="true" />
          未知风险
        </span>
      );
    case 'compatible':
      return (
        <span className="du-chip du-chip--ok">
          <span className="du-chip-dot" aria-hidden="true" />
          已验证兼容
        </span>
      );
  }
}

export function DashboardView({
  status,
  isRefreshing = false,
  isRunningPreflight = false,
  isUpdatingPlugins = false,
  anyWriteInFlight = false,
  busyPackages,
  updatingPackages,
  busyQuarantinePackages,
  errorMessage,
  errorKind,
  failedUpdatePlugins,
  onDismissError,
  onRetryFailedPlugins,
  onRefresh,
  onOpenPreflight,
  onCheckUpdates,
  onOpenSnapshots,
  onOpenProgress,
  onTogglePlugin,
  onTogglePin,
  onUpdatePlugin,
  onSafeUpdatePlugin,
  onBatchUpdatePlugins,
  onCheckQuarantinedPlugin,
}: DashboardViewProps): React.ReactElement {
  const [filter, setFilter] = React.useState<DashboardFilter>('all');
  const [searchQuery, setSearchQuery] = React.useState('');
  const [confirmForceEnablePkg, setConfirmForceEnablePkg] = React.useState<string | null>(null);
  const tabButtonRefs = React.useRef<Record<string, HTMLButtonElement | null>>({});

  React.useEffect(() => {
    if (confirmForceEnablePkg === null) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setConfirmForceEnablePkg(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [confirmForceEnablePkg]);

  const quarantineByPkg = React.useMemo(() => {
    const map = new Map<string, QuarantineRecord>();
    for (const rec of status.quarantined) {
      map.set(rec.packageName, rec);
    }
    return map;
  }, [status.quarantined]);

  const counts = React.useMemo(() => {
    let updatable = 0;
    let incompatible = 0;
    let disabled = 0;
    let quarantined = 0;
    for (const plugin of status.plugins) {
      if (plugin.quarantined) {
        quarantined += 1;
      } else {
        if (plugin.availableUpdate?.latestCompatibleVersion || plugin.coUpgradeCandidate) {
          updatable += 1;
        }
        if (plugin.risk === 'blocking') {
          incompatible += 1;
        }
      }
      if (!plugin.enabled || plugin.quarantined) {
        disabled += 1;
      }
    }
    return {
      total: status.plugins.length,
      updatable,
      incompatible,
      disabled,
      quarantined,
    };
  }, [status.plugins]);

  const batchUpdatablePlugins = React.useMemo(
    () =>
      status.plugins.filter((plugin) => !plugin.pinned && hasCompatibleStandaloneUpdate(plugin)),
    [status.plugins],
  );
  const hasAnyStandaloneUpdate = React.useMemo(
    () =>
      status.plugins.some(
        (plugin) =>
          !plugin.quarantined &&
          plugin.source !== 'home-readonly' &&
          Boolean(plugin.availableUpdate?.latestCompatibleVersion),
      ),
    [status.plugins],
  );
  const anyPluginUpdating = isUpdatingPlugins || (updatingPackages?.size ?? 0) > 0;
  const isAnyWriteBusy =
    anyWriteInFlight ||
    anyPluginUpdating ||
    (busyPackages?.size ?? 0) > 0 ||
    (busyQuarantinePackages?.size ?? 0) > 0;

  const filteredPlugins = React.useMemo(() => {
    return [...status.plugins]
      .filter((plugin) => matchesFilter(plugin, filter) && matchesQuery(plugin, searchQuery))
      .sort((a, b) => getRiskOrder(a) - getRiskOrder(b));
  }, [status.plugins, filter, searchQuery]);

  const { env, target } = status;
  const hasUpgrade = !target.isUpToDate;
  const safeReleaseNotesUrl = toSafeHttpsUrl(target.releaseNotesUrl);
  const shieldClass = target.offlineDegraded
    ? 'du-shield-box du-shield-box--warn'
    : hasUpgrade
      ? 'du-shield-box'
      : 'du-shield-box du-shield-box--ok';

  const hasActiveExecution =
    status.executionState !== null &&
    (status.executionState.phase === 'running' ||
      status.executionState.phase === 'prepared' ||
      status.executionState.phase === 'awaiting-desktop-restart');

  const metaParts: string[] = [];
  if (target.publishedAt) {
    metaParts.push(`发布于 ${target.publishedAt.slice(0, 10)}`);
  }
  if (target.breakingChangesCount > 0) {
    metaParts.push(`含 ${target.breakingChangesCount} 项破坏性插件 API 变更`);
  }
  const summaryDetails: string[] = [];
  if (counts.incompatible > 0) {
    summaryDetails.push(`${counts.incompatible} 不兼容`);
  }
  if (counts.updatable > 0) {
    summaryDetails.push(
      hasAnyStandaloneUpdate ? `${counts.updatable} 可更新` : `${counts.updatable} 可协同升`,
    );
  }
  if (counts.quarantined > 0) {
    summaryDetails.push(`${counts.quarantined} 已隔离`);
  }
  metaParts.push(
    summaryDetails.length > 0
      ? `共 ${counts.total} 个插件（${summaryDetails.join('、')}）`
      : `共 ${counts.total} 个插件`,
  );

  const filterTabs: readonly {
    readonly id: DashboardFilter;
    readonly label: string;
    readonly count: number;
  }[] = [
    { id: 'all', label: '全部', count: counts.total },
    { id: 'updatable', label: '有更新', count: counts.updatable },
    { id: 'incompatible', label: '不兼容', count: counts.incompatible },
    { id: 'disabled', label: '已禁用', count: counts.disabled },
  ];

  return (
    <div className="du-scroll">
      <div className="du-container">
        <header className="du-page-head">
          <div className="du-page-head-row">
            <h2 className="du-page-title">DSH 更新助手</h2>
            <span className="du-chip du-chip--neutral du-mono">
              dsh-update-helper · profile:{env.activeProfile}
            </span>
          </div>
          <p className="du-page-sub">
            在升级 DeepSeek Harness 前自动体检插件兼容性，支持协同更新、安全隔离与一键快照回滚。
          </p>
        </header>

        {errorMessage && (
          <div className="du-banner du-banner--err" role="alert">
            <div className="du-banner-body">
              <span>{errorMessage}</span>
            </div>
            <div className="du-status-acts">
              {errorKind === 'action' &&
                failedUpdatePlugins &&
                failedUpdatePlugins.length > 0 &&
                onRetryFailedPlugins && (
                  <button
                    type="button"
                    className="du-btn du-btn--sm"
                    onClick={onRetryFailedPlugins}
                    disabled={isAnyWriteBusy}
                  >
                    {isUpdatingPlugins ? '重试中…' : `重试失败插件 (${failedUpdatePlugins.length})`}
                  </button>
                )}
              {(errorKind === 'load' || (errorKind === undefined && !onDismissError)) && (
                <button
                  type="button"
                  className="du-btn du-btn--sm"
                  onClick={onRefresh}
                  disabled={isRefreshing}
                >
                  {isRefreshing ? '刷新中…' : '重试'}
                </button>
              )}
              {onDismissError && (
                <button
                  type="button"
                  className="du-btn du-btn--sm du-btn--ghost"
                  onClick={onDismissError}
                >
                  关闭
                </button>
              )}
            </div>
          </div>
        )}

        {target.offlineDegraded && (
          <output className="du-banner du-banner--warn">
            <div className="du-banner-body">
              <span>无法连接版本源，当前展示上次缓存结果（本地插件管理与快照回滚不受影响）。</span>
            </div>
            <button
              type="button"
              className="du-btn du-btn--sm"
              onClick={onRefresh}
              disabled={isRefreshing}
            >
              重试
            </button>
          </output>
        )}

        {hasActiveExecution && onOpenProgress && (
          <output className="du-banner du-banner--info">
            <div className="du-banner-body">
              <span className="du-banner-title">
                {status.executionState?.phase === 'awaiting-desktop-restart'
                  ? '等待 Desktop 官方更新器重启续跑'
                  : '安全升级任务正在执行'}
              </span>
              <span>
                目标版本{' '}
                {formatVersion(status.executionState?.targetDshVersion ?? target.targetVersion)} ·
                进度 {status.executionState?.progressPercent ?? 0}%
              </span>
            </div>
            <button
              type="button"
              className="du-btn du-btn--sm du-btn--primary"
              onClick={onOpenProgress}
            >
              查看升级进度
            </button>
          </output>
        )}

        <section className="du-status-card" aria-label="DeepSeek Harness 版本状态">
          <div className={shieldClass}>
            <ShieldIcon />
          </div>
          <div className="du-status-info">
            <div className="du-status-top">
              <span className="du-status-name">DeepSeek Harness</span>
              <span className="du-ver-pill">
                {hasUpgrade
                  ? `${formatVersion(target.currentVersion)} → ${formatVersion(target.targetVersion)}`
                  : formatVersion(target.currentVersion)}
              </span>
              <span className="du-chip du-chip--neutral">
                {formatDistributionLabel(env.distribution)}
              </span>
              {hasUpgrade ? (
                <span
                  className={target.isDowngrade ? 'du-chip du-chip--warn' : 'du-chip du-chip--info'}
                >
                  <span className="du-chip-dot" aria-hidden="true" />
                  {target.isDowngrade ? '目标版本低于当前版本' : '有新版本可升级'}
                </span>
              ) : target.offlineDegraded ? (
                <span className="du-chip du-chip--warn">
                  <span className="du-chip-dot" aria-hidden="true" />
                  离线缓存 {formatVersion(target.currentVersion)}
                </span>
              ) : (
                <span className="du-chip du-chip--ok">
                  <span className="du-chip-dot" aria-hidden="true" />
                  已是最新 {formatVersion(target.currentVersion)}
                </span>
              )}
            </div>
            <div className="du-status-meta">
              <span>{metaParts.join(' · ')}</span>
              {safeReleaseNotesUrl && (
                <a
                  className="du-link"
                  href={safeReleaseNotesUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  查看发行说明 ↗
                </a>
              )}
            </div>
          </div>

          <div className="du-status-acts">
            {batchUpdatablePlugins.length > 0 && onBatchUpdatePlugins && (
              <button
                type="button"
                className="du-btn du-btn--primary"
                disabled={isAnyWriteBusy}
                onClick={() => onBatchUpdatePlugins(batchUpdatablePlugins)}
              >
                {isUpdatingPlugins
                  ? '更新插件中…'
                  : `安全更新插件 (${batchUpdatablePlugins.length})`}
              </button>
            )}
            <button type="button" className="du-btn" onClick={onOpenSnapshots}>
              <HistoryIcon />
              <span>历史快照 ({status.snapshots.length})</span>
            </button>
            <button
              type="button"
              className={hasUpgrade ? 'du-btn du-btn--primary' : 'du-btn du-btn--soft'}
              onClick={hasUpgrade ? onOpenPreflight : (onCheckUpdates ?? onOpenPreflight)}
              disabled={isRunningPreflight || (!hasUpgrade && isRefreshing)}
            >
              {isRunningPreflight
                ? '体检中…'
                : !hasUpgrade && isRefreshing
                  ? '检查中…'
                  : hasUpgrade
                    ? '更新前体检'
                    : '检查更新'}
            </button>
          </div>
        </section>

        <div className="du-toolbar">
          <div
            className="du-seg-tabs"
            role="tablist"
            aria-label="插件筛选"
            onKeyDown={(event) => {
              const currentIndex = filterTabs.findIndex((t) => t.id === filter);
              if (currentIndex < 0) {
                return;
              }
              let nextIndex = -1;
              if (event.key === 'ArrowRight') {
                nextIndex = (currentIndex + 1) % filterTabs.length;
              } else if (event.key === 'ArrowLeft') {
                nextIndex = (currentIndex - 1 + filterTabs.length) % filterTabs.length;
              } else if (event.key === 'Home') {
                nextIndex = 0;
              } else if (event.key === 'End') {
                nextIndex = filterTabs.length - 1;
              }
              if (nextIndex >= 0) {
                const nextTab = filterTabs[nextIndex];
                if (nextTab) {
                  event.preventDefault();
                  setFilter(nextTab.id);
                  tabButtonRefs.current[nextTab.id]?.focus();
                }
              }
            }}
          >
            {filterTabs.map((tab) => {
              const active = filter === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    tabButtonRefs.current[tab.id] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  className={active ? 'du-seg-tab du-seg-tab--on' : 'du-seg-tab'}
                  onClick={() => setFilter(tab.id)}
                >
                  <span>{tab.label}</span>
                  <span className="du-seg-count">{tab.count}</span>
                </button>
              );
            })}
          </div>

          <div className="du-search-wrap">
            <SearchIcon />
            <input
              type="search"
              className="du-search-input"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="搜索插件名称、包名或来源…"
              aria-label="搜索插件"
            />
          </div>

          <button
            type="button"
            className="du-icon-btn"
            aria-label="刷新状态"
            title="刷新版本与插件状态"
            onClick={onRefresh}
            disabled={isRefreshing}
          >
            <RefreshIcon />
          </button>
        </div>

        {filteredPlugins.length === 0 ? (
          <div className="du-empty">
            {status.plugins.length === 0 ? (
              <span>当前 profile 尚未安装扩展插件，可直接检查 DSH 本体更新。</span>
            ) : (
              <>
                <span>没有匹配当前筛选条件的插件。</span>
                {(filter !== 'all' || searchQuery.trim().length > 0) && (
                  <button
                    type="button"
                    className="du-btn du-btn--sm"
                    onClick={() => {
                      setFilter('all');
                      setSearchQuery('');
                    }}
                  >
                    重置筛选
                  </button>
                )}
              </>
            )}
          </div>
        ) : (
          <ul className="du-plist" aria-label="插件健康清单">
            {filteredPlugins.map((plugin) => {
              const isBusy = busyPackages?.has(plugin.packageName) ?? false;
              const isUpdatingThis = updatingPackages?.has(plugin.packageName) ?? false;
              const isQuarantineBusy = busyQuarantinePackages?.has(plugin.packageName) ?? false;
              const isReadonly = plugin.source === 'home-readonly';
              const quarantineRecord = quarantineByPkg.get(plugin.packageName);
              const availableQuarantineUpgrade = resolveQuarantineUpgradeVersion(
                plugin,
                quarantineRecord,
              );
              const standaloneTargetVersion = hasCompatibleStandaloneUpdate(plugin)
                ? plugin.availableUpdate?.latestCompatibleVersion
                : undefined;
              const incompatibleLatestVersion =
                !plugin.quarantined &&
                plugin.availableUpdate &&
                !plugin.availableUpdate.compatibleWithCurrentDsh &&
                plugin.availableUpdate.latestVersion
                  ? plugin.availableUpdate.latestVersion
                  : undefined;
              const displayNextVersion = plugin.quarantined
                ? availableQuarantineUpgrade
                : (standaloneTargetVersion ?? plugin.coUpgradeCandidate?.version);
              const safeCommunityUrl = toSafeHttpsUrl(plugin.communityMeta?.dshPluginAppUrl);
              const isIncompatibleRow = !plugin.quarantined && plugin.risk === 'blocking';
              const isDimRow = plugin.quarantined || !plugin.enabled;
              const showingConfirm = confirmForceEnablePkg === plugin.packageName;

              const cardClasses = [
                'du-pcard',
                isIncompatibleRow ? 'du-pcard--err' : '',
                isDimRow ? 'du-pcard--dim' : '',
              ]
                .filter(Boolean)
                .join(' ');

              const primaryReason = selectPrimaryReason(plugin);

              return (
                <li key={`${plugin.source}:${plugin.packageName}`} className={cardClasses}>
                  <div className="du-pcard-main">
                    <div className="du-pbody">
                      <div className="du-phead">
                        <span className="du-pname">{plugin.packageName}</span>
                        <span className="du-chip du-chip--src">
                          {formatSourceLabel(plugin.source)}
                        </span>
                        <span className="du-pver">
                          {formatVersion(plugin.currentVersion)}
                          {displayNextVersion ? (
                            <>
                              {' → '}
                              <strong className="du-pver-next">
                                {formatVersion(displayNextVersion)}
                              </strong>
                            </>
                          ) : null}
                        </span>
                        {renderStatusChip(plugin, target.targetVersion)}
                        {standaloneTargetVersion && plugin.risk !== 'co-upgrade-available' && (
                          <span className="du-chip du-chip--info">
                            <span className="du-chip-dot" aria-hidden="true" />
                            有新版可升
                          </span>
                        )}
                        {incompatibleLatestVersion && (
                          <span
                            className="du-chip du-chip--warn"
                            title={
                              plugin.availableUpdate?.incompatibilityReason
                                ? localizePluginReason(plugin.availableUpdate.incompatibilityReason)
                                : undefined
                            }
                          >
                            <span className="du-chip-dot" aria-hidden="true" />
                            新版 {formatVersion(incompatibleLatestVersion)} 需更高 DSH
                          </span>
                        )}
                        {plugin.pinned && (
                          <span className="du-chip du-chip--neutral">已锁定（Pin）</span>
                        )}
                      </div>
                      <div className={isIncompatibleRow ? 'du-pdesc du-pdesc--err' : 'du-pdesc'}>
                        <span>{primaryReason}</span>
                        {safeCommunityUrl && (
                          <>
                            {' · '}
                            <a
                              className="du-link"
                              href={safeCommunityUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              插件详情 ↗
                            </a>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="du-pacts">
                      {standaloneTargetVersion ? (
                        <button
                          type="button"
                          className="du-btn du-btn--sm du-btn--primary"
                          disabled={isBusy || isAnyWriteBusy}
                          onClick={() =>
                            onSafeUpdatePlugin ? onSafeUpdatePlugin(plugin) : onUpdatePlugin(plugin)
                          }
                        >
                          {isUpdatingThis ? '更新中…' : '安全更新'}
                        </button>
                      ) : !plugin.quarantined && plugin.coUpgradeCandidate && !isReadonly ? (
                        <button
                          type="button"
                          className="du-btn du-btn--sm"
                          disabled={isBusy || isRunningPreflight || isAnyWriteBusy}
                          onClick={() => onUpdatePlugin(plugin)}
                        >
                          更新
                        </button>
                      ) : null}

                      {plugin.quarantined && !isReadonly && (
                        <button
                          type="button"
                          className={
                            availableQuarantineUpgrade
                              ? 'du-btn du-btn--sm du-btn--primary'
                              : 'du-btn du-btn--sm du-btn--ghost'
                          }
                          disabled={isBusy || isQuarantineBusy || isRefreshing || isAnyWriteBusy}
                          onClick={() => onCheckQuarantinedPlugin(plugin, quarantineRecord)}
                        >
                          {availableQuarantineUpgrade ? '升级并恢复' : '检查新版'}
                        </button>
                      )}

                      {isReadonly ? (
                        <span
                          className="du-chip du-chip--neutral"
                          title="该插件位于全局只读层（~/.dsh），无法在当前 profile 中修改启停或锁定状态"
                        >
                          全局只读
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={
                              plugin.pinned ? 'du-icon-btn du-icon-btn--pinned' : 'du-icon-btn'
                            }
                            aria-pressed={plugin.pinned}
                            aria-label={`锁定 ${plugin.packageName} 版本`}
                            title={
                              plugin.pinned
                                ? '已锁定当前版本，自动升级将跳过此插件'
                                : '锁定当前版本（Pin）'
                            }
                            disabled={isBusy || isAnyWriteBusy}
                            onClick={() => onTogglePin(plugin)}
                          >
                            <PinIcon />
                          </button>

                          <button
                            type="button"
                            role="switch"
                            aria-checked={plugin.enabled}
                            aria-label={`切换 ${plugin.packageName} 启用状态`}
                            className={plugin.enabled ? 'du-switch du-switch--on' : 'du-switch'}
                            disabled={isBusy || isAnyWriteBusy}
                            onClick={() => {
                              if (plugin.quarantined && !plugin.enabled) {
                                setConfirmForceEnablePkg(plugin.packageName);
                                return;
                              }
                              onTogglePlugin(plugin, !plugin.enabled);
                            }}
                          />
                        </>
                      )}
                    </div>
                  </div>

                  {showingConfirm && (
                    <div
                      className="du-confirm-box"
                      role="alertdialog"
                      aria-label="确认强制启用已隔离插件"
                    >
                      <span>
                        该插件（<code className="du-code">{plugin.packageName}</code>）与当前 DSH
                        存在已知不兼容，仍要强制启用？
                      </span>
                      <div className="du-status-acts">
                        <button
                          type="button"
                          className="du-btn du-btn--sm du-btn--danger"
                          disabled={isBusy || isAnyWriteBusy}
                          onClick={() => {
                            setConfirmForceEnablePkg(null);
                            onTogglePlugin(plugin, true, true);
                          }}
                        >
                          确认强制启用
                        </button>
                        <button
                          type="button"
                          className="du-btn du-btn--sm"
                          onClick={() => setConfirmForceEnablePkg(null)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
