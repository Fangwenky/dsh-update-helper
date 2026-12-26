import React from 'react';
import type {
  UpgradeExecutionPhase,
  UpgradeExecutionState,
  UpgradeStepId,
  UpgradeStepState,
  UpgradeStepStatus,
} from '../../core/types.js';
import type { UpdateHelperApiClient } from '../api.js';

export interface UpgradeProgressViewProps {
  readonly executionState: UpgradeExecutionState;
  readonly api?: Pick<UpdateHelperApiClient, 'getExecutionState'>;
  readonly pollIntervalMs?: number;
  readonly onStateChange?: (nextState: UpgradeExecutionState) => void;
  readonly onBack: () => void;
  readonly onOpenSnapshots: () => void;
  readonly onRollback?: (snapshotId?: string) => void;
  readonly onIsolateFailedPlugins?: (packageNames: readonly string[]) => void;
}

const CANONICAL_STEP_IDS: readonly UpgradeStepId[] = [
  'snapshot',
  'quarantine',
  'co-upgrade',
  'host-upgrade',
  'watchdog',
];

function isPollingPhase(phase: UpgradeExecutionPhase): boolean {
  return phase === 'prepared' || phase === 'running' || phase === 'awaiting-desktop-restart';
}

function formatVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

function formatDuration(durationMs?: number): string | null {
  if (typeof durationMs !== 'number' || Number.isNaN(durationMs) || durationMs < 0) {
    return null;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function defaultStepTitle(stepId: UpgradeStepId, isDesktop: boolean): string {
  switch (stepId) {
    case 'snapshot':
      return '创建配置与版本快照';
    case 'quarantine':
      return '临时隔离不兼容插件';
    case 'co-upgrade':
      return '协同更新适配插件';
    case 'host-upgrade':
      return isDesktop ? '移交 Desktop 官方签名更新器' : '升级 DSH 本体并重启';
    case 'watchdog':
      return '首启健康自检';
  }
}

function formatStepMeta(step: UpgradeStepState): string {
  const dur = formatDuration(step.durationMs);
  switch (step.status) {
    case 'completed':
      return dur ? `已完成 · ${dur}` : '已完成';
    case 'running':
      return dur ? `进行中 · ${dur}` : '进行中';
    case 'waiting-user':
      return '等待用户操作';
    case 'failed':
      return dur ? `失败 · ${dur}` : '失败';
    case 'skipped':
      return '已跳过';
    case 'pending':
      return '等待执行';
  }
}

function getStepGlyph(status: UpgradeStepStatus, index: number): string {
  switch (status) {
    case 'completed':
      return '✓';
    case 'running':
      return '●';
    case 'waiting-user':
      return '⏸';
    case 'failed':
      return '✕';
    case 'skipped':
      return '—';
    case 'pending':
      return String(index + 1);
  }
}

function normalizeSteps(state: UpgradeExecutionState): readonly UpgradeStepState[] {
  const byId = new Map<UpgradeStepId, UpgradeStepState>();
  for (const step of state.steps) {
    byId.set(step.id, step);
  }
  const isDesktop = state.track === 'electron-desktop';
  return CANONICAL_STEP_IDS.map((id) => {
    const existing = byId.get(id);
    if (existing) {
      return existing;
    }
    return {
      id,
      title: defaultStepTitle(id, isDesktop),
      status: 'pending',
    };
  });
}

export function UpgradeProgressView({
  executionState,
  api,
  pollIntervalMs = 1500,
  onStateChange,
  onBack,
  onOpenSnapshots,
  onRollback,
  onIsolateFailedPlugins,
}: UpgradeProgressViewProps): React.ReactElement {
  const [state, setState] = React.useState<UpgradeExecutionState>(executionState);
  const [showDetailedLog, setShowDetailedLog] = React.useState(false);
  const [reconnecting, setReconnecting] = React.useState(false);

  React.useEffect(() => {
    setState(executionState);
  }, [executionState]);

  React.useEffect(() => {
    if (!api || !isPollingPhase(state.phase)) {
      return;
    }

    let cancelled = false;
    let activeController: AbortController | null = null;

    const pollOnce = async (): Promise<void> => {
      activeController?.abort();
      activeController = new AbortController();
      try {
        const latest = await api.getExecutionState({ signal: activeController.signal });
        if (cancelled) {
          return;
        }
        setReconnecting(false);
        if (latest) {
          setState(latest);
          onStateChange?.(latest);
        }
      } catch {
        if (!cancelled) {
          // During Web/CLI detached restart the host HTTP server transiently drops; keep polling.
          setReconnecting(true);
        }
      }
    };

    const timer = globalThis.setInterval(() => {
      void pollOnce();
    }, pollIntervalMs);

    return () => {
      cancelled = true;
      globalThis.clearInterval(timer);
      activeController?.abort();
    };
  }, [api, pollIntervalMs, state.phase, onStateChange]);

  const steps = React.useMemo(() => normalizeSteps(state), [state]);
  const progress = Math.max(0, Math.min(100, Math.round(state.progressPercent)));

  const currentStepIndex = React.useMemo(() => {
    if (state.currentStepId) {
      const idx = steps.findIndex((s) => s.id === state.currentStepId);
      if (idx >= 0) {
        return idx + 1;
      }
    }
    const activeIdx = steps.findIndex(
      (s) => s.status === 'running' || s.status === 'waiting-user' || s.status === 'failed',
    );
    if (activeIdx >= 0) {
      return activeIdx + 1;
    }
    const completedCount = steps.filter((s) => s.status === 'completed').length;
    return Math.min(steps.length, Math.max(1, completedCount));
  }, [state.currentStepId, steps]);

  const detailedLogContent = React.useMemo(() => {
    const lines: string[] = [];
    for (const step of steps) {
      if (step.detailLog) {
        lines.push(`[${step.id}] ${step.detailLog}`);
      } else if (step.summary) {
        lines.push(`[${step.id}] ${step.summary}`);
      }
      if (step.error) {
        lines.push(`[${step.id}:error] ${step.error}`);
      }
    }
    if (state.currentLogLine && !lines.some((line) => line.includes(state.currentLogLine ?? ''))) {
      lines.push(state.currentLogLine);
    }
    return lines.length > 0 ? lines.join('\n') : '暂无详细日志输出。';
  }, [steps, state.currentLogLine]);

  const isDesktopHandoff =
    state.phase === 'awaiting-desktop-restart' ||
    (state.track === 'electron-desktop' &&
      steps.some((step) => step.id === 'host-upgrade' && step.status === 'waiting-user'));
  const isCommitted = state.phase === 'committed';
  const isFailed = state.phase === 'failed';
  const isRolledBack = state.phase === 'rolled-back';
  const failedPlugins = state.failedPlugins ?? [];

  const titleText = isCommitted
    ? `已安全升级至 ${formatVersion(state.targetDshVersion)}`
    : isDesktopHandoff
      ? `请通过 Desktop 官方更新器升级至 ${formatVersion(state.targetDshVersion)}`
      : isRolledBack
        ? `升级异常 · 已自动回滚至 ${formatVersion(state.fromDshVersion)}`
        : isFailed
          ? '安全升级遇到异常'
          : `正在安全升级至 ${formatVersion(state.targetDshVersion)}`;

  const progressBarClass = isCommitted
    ? 'du-pbar-fill du-pbar-fill--ok'
    : isFailed || isRolledBack
      ? 'du-pbar-fill du-pbar-fill--err'
      : 'du-pbar-fill';

  return (
    <div className="du-scroll">
      <div className="du-container">
        <header className="du-page-head">
          <nav className="du-crumb" aria-label="面包屑导航">
            <button type="button" className="du-crumb-btn" onClick={onBack}>
              ‹ 更新与插件管理
            </button>
            <span aria-hidden="true">/</span>
            <span className="du-crumb-cur">
              {isCommitted
                ? '安全升级已完成'
                : isDesktopHandoff
                  ? '等待 Desktop 更新器交接'
                  : '安全升级执行中'}
            </span>
          </nav>

          <div className="du-page-head-row">
            <h2 className="du-page-title">{titleText}</h2>
            <span
              className={
                isCommitted
                  ? 'du-chip du-chip--ok'
                  : isFailed || isRolledBack
                    ? 'du-chip du-chip--err'
                    : isDesktopHandoff
                      ? 'du-chip du-chip--warn'
                      : 'du-chip du-chip--info'
              }
            >
              第 {currentStepIndex} / {steps.length} 步 · {progress}%
            </span>
            <span className="du-chip du-chip--neutral">
              {state.track === 'electron-desktop' ? 'Desktop 官方交接轨' : 'Web / CLI 脱离守护轨'}
            </span>
          </div>

          <div
            className="du-pbar-wrap"
            role="progressbar"
            tabIndex={0}
            aria-label="安全升级总进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
          >
            <div className={progressBarClass} style={{ width: `${progress}%` }} />
          </div>
        </header>

        {reconnecting && state.track === 'cli-detached' && (
          <output className="du-banner du-banner--info">
            <div className="du-banner-body">
              <span className="du-banner-title">脱离守护进程正在重启宿主服务…</span>
              <span>
                正在等待新版 DeepSeek Harness 重新上线并自动执行首启健康自检，请勿关闭窗口。
              </span>
            </div>
          </output>
        )}

        {isDesktopHandoff && (
          <output className="du-banner du-banner--warn">
            <div className="du-banner-body">
              <span className="du-banner-title">
                已完成快照保护与冲突预隔离 · 请移交官方签名更新器
              </span>
              <span>
                为保护 Electron 代码签名完整，本插件不会覆写 Desktop
                应用二进制。请先关闭占用重启的长连接，再点击 DeepSeek Harness 官方更新弹窗安装{' '}
                {formatVersion(state.targetDshVersion)}
                ；新版首启后将自动读取 <code className="du-code">pending-plan.json</code>{' '}
                续跑插件协同升级与健康自检。
              </span>
            </div>
          </output>
        )}

        {isCommitted && (
          <output className="du-banner du-banner--ok">
            <div className="du-banner-body">
              <span className="du-banner-title">
                已安全升级至 {formatVersion(state.targetDshVersion)} · 所有活跃插件运行正常
              </span>
              <span>所有前置快照与隔离配置已妥善保存，您可随时查看已隔离插件或返回总览。</span>
            </div>
            <div className="du-status-acts">
              <button type="button" className="du-btn du-btn--sm" onClick={onOpenSnapshots}>
                查看隔离插件
              </button>
              <button type="button" className="du-btn du-btn--sm du-btn--primary" onClick={onBack}>
                完成
              </button>
            </div>
          </output>
        )}

        {(isFailed || failedPlugins.length > 0) && (
          <div className="du-banner du-banner--err" role="alert">
            <div className="du-banner-body">
              <span className="du-banner-title">首启健康自检或升级步骤检测到异常</span>
              {state.error && <div>{state.error}</div>}
              {failedPlugins.length > 0 && (
                <div>
                  异常插件：
                  {failedPlugins.map((pkg) => (
                    <code key={pkg} className="du-code">
                      {pkg}
                    </code>
                  ))}
                </div>
              )}
            </div>
            <div className="du-status-acts">
              {failedPlugins.length > 0 && onIsolateFailedPlugins && (
                <button
                  type="button"
                  className="du-btn du-btn--sm"
                  onClick={() => onIsolateFailedPlugins(failedPlugins)}
                >
                  仅隔离异常插件
                </button>
              )}
              {onRollback && (
                <button
                  type="button"
                  className="du-btn du-btn--sm du-btn--danger"
                  onClick={() => onRollback(state.snapshotId)}
                >
                  一键回滚至 {formatVersion(state.fromDshVersion)}
                </button>
              )}
            </div>
          </div>
        )}

        <section className="du-timeline" aria-label="五步安全升级流水">
          {steps.map((step, index) => {
            const isActiveStep =
              step.status === 'running' ||
              step.status === 'waiting-user' ||
              step.id === state.currentStepId;
            const inlineLog = isActiveStep ? (state.currentLogLine ?? step.detailLog) : undefined;

            return (
              <div key={step.id} className={`du-tstep du-tstep--${step.status}`}>
                <div className={`du-tglyph du-tglyph--${step.status}`} aria-hidden="true">
                  {getStepGlyph(step.status, index)}
                </div>
                <div className="du-tbody">
                  <div className="du-ttop">
                    <span className="du-ttitle">
                      {index + 1}.{' '}
                      {step.title || defaultStepTitle(step.id, state.track === 'electron-desktop')}
                    </span>
                    <span className="du-tmeta">{formatStepMeta(step)}</span>
                  </div>
                  {step.summary && <div className="du-tdesc">{step.summary}</div>}
                  {step.error && <div className="du-pdesc du-pdesc--err">{step.error}</div>}
                  {inlineLog && <div className="du-log-line">{inlineLog}</div>}
                </div>
              </div>
            );
          })}
        </section>

        <section className="du-status-card" aria-label="快照保护与日志操作">
          <span className="du-chip du-chip--ok">
            <span className="du-chip-dot" aria-hidden="true" />
            已受快照保护
          </span>
          <span className="du-tdesc" style={{ flex: 1 }}>
            {state.snapshotId ? `快照 ${state.snapshotId} · ` : ''}
            即使重启失败或插件异常，也可随时通过快照一键回滚到 {formatVersion(state.fromDshVersion)}
            ，不丢失任何会话。
          </span>
          <div className="du-status-acts">
            <button
              type="button"
              className="du-btn du-btn--sm"
              aria-expanded={showDetailedLog}
              onClick={() => setShowDetailedLog((prev) => !prev)}
            >
              {showDetailedLog ? '收起详细日志' : '查看详细日志'}
            </button>
            <button type="button" className="du-btn du-btn--sm" onClick={onOpenSnapshots}>
              打开快照回滚
            </button>
          </div>
        </section>

        {showDetailedLog && (
          <section aria-label="详细终端日志">
            <pre className="du-log-detail">{detailedLogContent}</pre>
          </section>
        )}
      </div>
    </div>
  );
}
