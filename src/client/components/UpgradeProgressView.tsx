import React from 'react';
import type {
  UpgradeExecutionPhase,
  UpgradeExecutionState,
  UpgradeStepId,
  UpgradeStepState,
  UpgradeStepStatus,
} from '../../core/types.js';
import { type UpdateHelperApiClient, isAbortLikeError, isValidExecutionState } from '../api.js';
import {
  localizeExecutionError,
  localizeUpgradeStepSummary,
  localizeUpgradeStepTitle,
} from '../localize.js';

export interface UpgradeProgressViewProps {
  readonly executionState: UpgradeExecutionState;
  readonly api?: Pick<UpdateHelperApiClient, 'getExecutionState'>;
  readonly pollIntervalMs?: number;
  readonly isRollbackBusy?: boolean;
  readonly isIsolateBusy?: boolean;
  readonly isCancellingHandoff?: boolean;
  readonly errorMessage?: string | null;
  readonly onDismissError?: () => void;
  readonly onStateChange?: (nextState: UpgradeExecutionState) => void;
  readonly onBack: () => void;
  readonly onOpenSnapshots: () => void;
  readonly onRollback?: (snapshotId?: string) => void;
  readonly onIsolateFailedPlugins?: (packageNames: readonly string[]) => void;
  readonly onCancelHandoff?: () => void;
}

type DesktopUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'ready'
  | 'error';

interface DshDesktopUpdatePresentation {
  readonly phase: DesktopUpdatePhase;
  readonly version?: string;
  readonly percent?: number;
  readonly failure?: string;
  readonly configurationError?: string;
}

interface DshDesktopUpdateBridge {
  readonly status?: () => Promise<unknown>;
  readonly open: () => Promise<void>;
  readonly subscribe?: (listener: (state: unknown) => void) => () => void;
}

const VALID_DESKTOP_UPDATE_PHASES = new Set<DesktopUpdatePhase>([
  'idle',
  'checking',
  'available',
  'downloading',
  'verifying',
  'installing',
  'ready',
  'error',
]);

function normalizeDesktopUpdatePresentation(value: unknown): DshDesktopUpdatePresentation | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.phase !== 'string' ||
    !VALID_DESKTOP_UPDATE_PHASES.has(obj.phase as DesktopUpdatePhase)
  ) {
    return null;
  }
  const percent =
    typeof obj.percent === 'number' && Number.isFinite(obj.percent)
      ? Math.max(0, Math.min(100, Math.round(obj.percent)))
      : undefined;
  return {
    phase: obj.phase as DesktopUpdatePhase,
    ...(typeof obj.version === 'string' && obj.version.trim().length > 0
      ? { version: obj.version.trim() }
      : {}),
    ...(percent !== undefined ? { percent } : {}),
    ...(typeof obj.failure === 'string' && obj.failure.trim().length > 0
      ? { failure: obj.failure.trim() }
      : {}),
    ...(typeof obj.configurationError === 'string' && obj.configurationError.trim().length > 0
      ? { configurationError: obj.configurationError.trim() }
      : {}),
  };
}

function getDesktopUpdateBridge(): DshDesktopUpdateBridge | undefined {
  try {
    const g = globalThis as {
      readonly dshDesktop?: {
        readonly protocolVersion?: unknown;
        readonly updates?: unknown;
      };
    };
    const desktop = g.dshDesktop;
    if (!desktop || typeof desktop !== 'object' || desktop.protocolVersion !== 1) {
      return undefined;
    }
    const updates = desktop.updates;
    if (!updates || typeof updates !== 'object') {
      return undefined;
    }
    const candidate = updates as Record<string, unknown>;
    if (typeof candidate.open !== 'function') {
      return undefined;
    }
    const openFn = candidate.open as () => unknown;
    const statusFn =
      typeof candidate.status === 'function' ? (candidate.status as () => unknown) : undefined;
    const subscribeFn =
      typeof candidate.subscribe === 'function'
        ? (candidate.subscribe as (listener: (state: unknown) => void) => unknown)
        : undefined;

    return {
      open: () => Promise.resolve(openFn.call(updates)).then(() => undefined),
      ...(statusFn ? { status: () => Promise.resolve(statusFn.call(updates)) } : {}),
      ...(subscribeFn
        ? {
            subscribe: (listener: (state: unknown) => void) => {
              const unsub = subscribeFn.call(updates, listener);
              return typeof unsub === 'function' ? (unsub as () => void) : () => {};
            },
          }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function getDesktopUpdaterButtonLabel(
  presentation: DshDesktopUpdatePresentation | null,
  targetDshVersion: string,
  isOpening: boolean,
): string {
  if (isOpening) {
    return '正在拉起官方更新器…';
  }
  switch (presentation?.phase) {
    case 'checking':
      return '正在检查更新…';
    case 'downloading':
      return typeof presentation.percent === 'number'
        ? `正在下载更新（${presentation.percent}%）…`
        : '正在下载更新…';
    case 'verifying':
      return '正在校验安装包…';
    case 'installing':
      return '正在安装并准备重启…';
    case 'ready':
      return '更新已就绪 · 立即重启安装';
    case 'error':
      return '重试官方更新器';
    default:
      return `立即启动官方更新器升级 ${formatVersion(targetDshVersion)}`;
  }
}

const CANONICAL_STEP_IDS: readonly UpgradeStepId[] = [
  'snapshot',
  'quarantine',
  'co-upgrade',
  'host-upgrade',
  'watchdog',
];

/**
 * High-frequency polling applies ONLY to active non-blocking execution phases.
 * Electron Desktop handoff (`awaiting-desktop-restart`) uses explicit manual refresh.
 */
function isAutoPollingPhase(phase: UpgradeExecutionPhase): boolean {
  return phase === 'prepared' || phase === 'running';
}

function formatVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

function formatDuration(durationMs?: number): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function defaultStepTitle(stepId: UpgradeStepId, isDesktop: boolean): string {
  return localizeUpgradeStepTitle(stepId, isDesktop);
}

function formatStepMeta(step: UpgradeStepState, isDesktopHandoff: boolean): string {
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
      if (isDesktopHandoff && step.id === 'co-upgrade' && Boolean(step.summary)) {
        return '重启后自动执行';
      }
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
  const rawSteps = Array.isArray(state.steps) ? state.steps : [];
  for (const step of rawSteps) {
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
  isRollbackBusy = false,
  isIsolateBusy = false,
  isCancellingHandoff = false,
  errorMessage,
  onDismissError,
  onStateChange,
  onBack,
  onOpenSnapshots,
  onRollback,
  onIsolateFailedPlugins,
  onCancelHandoff,
}: UpgradeProgressViewProps): React.ReactElement {
  const [state, setState] = React.useState<UpgradeExecutionState>(executionState);
  const [showDetailedLog, setShowDetailedLog] = React.useState(false);
  const [confirmCancelHandoff, setConfirmCancelHandoff] = React.useState(false);
  const [reconnecting, setReconnecting] = React.useState(false);
  const [isManualChecking, setIsManualChecking] = React.useState(false);
  const [desktopUpdateState, setDesktopUpdateState] =
    React.useState<DshDesktopUpdatePresentation | null>(null);
  const [isOpeningDesktopUpdater, setIsOpeningDesktopUpdater] = React.useState(false);
  const [desktopUpdaterError, setDesktopUpdaterError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!confirmCancelHandoff) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setConfirmCancelHandoff(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [confirmCancelHandoff]);

  const onStateChangeRef = React.useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const pollSeqRef = React.useRef(0);
  const manualControllerRef = React.useRef<AbortController | null>(null);
  const openingDesktopUpdaterRef = React.useRef(false);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      manualControllerRef.current?.abort();
    };
  }, []);

  React.useEffect(() => {
    setState(executionState);
  }, [executionState]);

  React.useEffect(() => {
    if (!api || !isAutoPollingPhase(state.phase)) {
      setReconnecting(false);
      return;
    }

    let cancelled = false;
    let timeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;
    let activeController: AbortController | null = null;

    const scheduleNext = (): void => {
      if (cancelled) {
        return;
      }
      timeoutId = globalThis.setTimeout(() => {
        void pollOnce();
      }, pollIntervalMs);
    };

    const pollOnce = async (): Promise<void> => {
      if (cancelled) {
        return;
      }
      const seq = pollSeqRef.current + 1;
      pollSeqRef.current = seq;
      const controller = new AbortController();
      activeController = controller;
      let shouldContinue = true;

      try {
        const latest = await api.getExecutionState({ signal: controller.signal });
        if (cancelled || controller.signal.aborted || seq !== pollSeqRef.current) {
          shouldContinue = false;
          return;
        }
        setReconnecting(false);
        if (isValidExecutionState(latest)) {
          setState(latest);
          onStateChangeRef.current?.(latest);
          if (!isAutoPollingPhase(latest.phase)) {
            shouldContinue = false;
          }
        }
      } catch (error) {
        if (
          cancelled ||
          controller.signal.aborted ||
          seq !== pollSeqRef.current ||
          isAbortLikeError(error)
        ) {
          shouldContinue = false;
          return;
        }
        // During Web/CLI detached restart the host HTTP server transiently drops; keep polling.
        setReconnecting(true);
      } finally {
        if (!cancelled && shouldContinue) {
          scheduleNext();
        }
      }
    };

    scheduleNext();

    return () => {
      cancelled = true;
      pollSeqRef.current += 1;
      if (timeoutId !== null) {
        globalThis.clearTimeout(timeoutId);
      }
      activeController?.abort();
      setReconnecting(false);
    };
  }, [api, pollIntervalMs, state.phase]);

  const handleManualCheckState = async (): Promise<void> => {
    if (!api || isManualChecking) {
      return;
    }
    manualControllerRef.current?.abort();
    const controller = new AbortController();
    manualControllerRef.current = controller;
    const seq = pollSeqRef.current + 1;
    pollSeqRef.current = seq;
    setIsManualChecking(true);

    try {
      const latest = await api.getExecutionState({ signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted || seq !== pollSeqRef.current) {
        return;
      }
      setReconnecting(false);
      if (isValidExecutionState(latest)) {
        setState(latest);
        onStateChangeRef.current?.(latest);
      }
    } catch (error) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        seq !== pollSeqRef.current ||
        isAbortLikeError(error)
      ) {
        return;
      }
      setReconnecting(true);
    } finally {
      if (mountedRef.current && seq === pollSeqRef.current) {
        setIsManualChecking(false);
      }
    }
  };

  const steps = React.useMemo(() => normalizeSteps(state), [state]);
  const progress = Number.isFinite(state.progressPercent)
    ? Math.max(0, Math.min(100, Math.round(state.progressPercent)))
    : 0;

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

  const primaryActiveStepId = React.useMemo<UpgradeStepId | undefined>(() => {
    if (state.currentStepId && steps.some((step) => step.id === state.currentStepId)) {
      return state.currentStepId;
    }
    const activeStep = steps.find(
      (step) =>
        step.status === 'running' || step.status === 'waiting-user' || step.status === 'failed',
    );
    return activeStep?.id;
  }, [state.currentStepId, steps]);

  const isDesktopHandoff =
    state.phase === 'awaiting-desktop-restart' ||
    (state.track === 'electron-desktop' &&
      steps.some((step) => step.id === 'host-upgrade' && step.status === 'waiting-user'));
  const isCommitted = state.phase === 'committed';
  const isFailed = state.phase === 'failed';
  const isRolledBack = state.phase === 'rolled-back';
  const failedPlugins = state.failedPlugins ?? [];
  const hasSnapshotProtection =
    typeof state.snapshotId === 'string' && state.snapshotId.trim().length > 0;

  const desktopUpdateBridge = React.useMemo(
    () => (isDesktopHandoff ? getDesktopUpdateBridge() : undefined),
    [isDesktopHandoff],
  );

  React.useEffect(() => {
    if (!isDesktopHandoff || !desktopUpdateBridge) {
      setDesktopUpdateState(null);
      setDesktopUpdaterError(null);
      return;
    }

    let disposed = false;
    let unsubscribe: (() => void) | undefined;

    try {
      unsubscribe = desktopUpdateBridge.subscribe?.((nextRaw) => {
        if (disposed) {
          return;
        }
        const normalized = normalizeDesktopUpdatePresentation(nextRaw);
        if (normalized) {
          setDesktopUpdateState(normalized);
          if (normalized.phase !== 'error') {
            setDesktopUpdaterError(null);
          }
        }
      });
    } catch {
      // Non-fatal: manual open() still works even if subscribe throws.
    }

    if (desktopUpdateBridge.status) {
      void desktopUpdateBridge
        .status()
        .then((initialRaw) => {
          if (disposed) {
            return;
          }
          const normalized = normalizeDesktopUpdatePresentation(initialRaw);
          if (normalized) {
            setDesktopUpdateState(normalized);
          }
        })
        .catch(() => {
          // Non-fatal: user can still click open() directly.
        });
    }

    return () => {
      disposed = true;
      try {
        unsubscribe?.();
      } catch {
        // Ignore bridge cleanup exceptions.
      }
    };
  }, [isDesktopHandoff, desktopUpdateBridge]);

  const handleOpenDesktopUpdater = async (): Promise<void> => {
    if (!desktopUpdateBridge || openingDesktopUpdaterRef.current) {
      return;
    }
    openingDesktopUpdaterRef.current = true;
    setIsOpeningDesktopUpdater(true);
    setDesktopUpdaterError(null);
    try {
      await desktopUpdateBridge.open();
    } catch (error) {
      if (mountedRef.current) {
        const msg =
          error instanceof Error && error.message.trim().length > 0
            ? error.message.trim()
            : '无法拉起官方更新器，请通过左下角「新版本」按钮手动触发。';
        setDesktopUpdaterError(msg);
      }
    } finally {
      openingDesktopUpdaterRef.current = false;
      if (mountedRef.current) {
        setIsOpeningDesktopUpdater(false);
      }
    }
  };

  const isDesktopUpdaterBusy =
    isOpeningDesktopUpdater ||
    desktopUpdateState?.phase === 'checking' ||
    desktopUpdateState?.phase === 'downloading' ||
    desktopUpdateState?.phase === 'verifying' ||
    desktopUpdateState?.phase === 'installing';

  const desktopUpdaterButtonLabel = getDesktopUpdaterButtonLabel(
    desktopUpdateState,
    state.targetDshVersion,
    isOpeningDesktopUpdater,
  );

  const desktopBridgeErrorText =
    desktopUpdaterError ??
    (desktopUpdateState?.phase === 'error'
      ? (desktopUpdateState.failure ??
        desktopUpdateState.configurationError ??
        '官方更新器返回异常，请重试或通过左下角「新版本」按钮手动触发。')
      : null);

  const breadcrumbText = isCommitted
    ? '安全升级已完成'
    : isRolledBack
      ? '已自动回滚'
      : isFailed
        ? '安全升级异常'
        : isDesktopHandoff
          ? '等待 Desktop 更新器交接'
          : '安全升级执行中';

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
              ‹ DSH 更新助手
            </button>
            <span aria-hidden="true">/</span>
            <span className="du-crumb-cur">{breadcrumbText}</span>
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

        {errorMessage && (
          <div className="du-banner du-banner--err" role="alert">
            <div className="du-banner-body">
              <span className="du-banner-title">操作未能完成</span>
              <span>{errorMessage}</span>
            </div>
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
        )}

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
                应用二进制。请先关闭占用重启的长连接，
                {desktopUpdateBridge
                  ? `点击下方主按钮即可直接拉起官方更新器安装 ${formatVersion(state.targetDshVersion)}`
                  : `再点击 DeepSeek Harness 官方更新弹窗安装 ${formatVersion(state.targetDshVersion)}`}
                ；新版首启后将自动读取 <code className="du-code">pending-plan.json</code>{' '}
                续跑插件协同升级与健康自检。
              </span>
              {desktopBridgeErrorText && (
                <div className="du-pdesc du-pdesc--err">{desktopBridgeErrorText}</div>
              )}
              {confirmCancelHandoff && onCancelHandoff && (
                <div
                  className="du-confirm-box"
                  role="alertdialog"
                  aria-label="确认取消本次 Desktop 升级交接"
                >
                  <span>
                    确认取消本次 Desktop 升级交接？系统将回滚至交接前快照并自动恢复已预隔离的插件。
                  </span>
                  <div className="du-status-acts">
                    <button
                      type="button"
                      className="du-btn du-btn--sm du-btn--danger"
                      disabled={isCancellingHandoff}
                      onClick={() => {
                        setConfirmCancelHandoff(false);
                        onCancelHandoff();
                      }}
                    >
                      {isCancellingHandoff ? '取消交接中…' : '确认取消并恢复预隔离'}
                    </button>
                    <button
                      type="button"
                      className="du-btn du-btn--sm"
                      disabled={isCancellingHandoff}
                      onClick={() => setConfirmCancelHandoff(false)}
                    >
                      继续等待更新器
                    </button>
                  </div>
                </div>
              )}
            </div>
            {(desktopUpdateBridge || api || onCancelHandoff) && (
              <div className="du-status-acts">
                {desktopUpdateBridge && (
                  <button
                    type="button"
                    className="du-btn du-btn--sm du-btn--primary"
                    disabled={isDesktopUpdaterBusy || isCancellingHandoff}
                    onClick={() => {
                      void handleOpenDesktopUpdater();
                    }}
                  >
                    {desktopUpdaterButtonLabel}
                  </button>
                )}
                {api && (
                  <button
                    type="button"
                    className="du-btn du-btn--sm"
                    disabled={isManualChecking || isCancellingHandoff}
                    onClick={() => {
                      void handleManualCheckState();
                    }}
                  >
                    {isManualChecking ? '检查中…' : '重新检查状态'}
                  </button>
                )}
                {onCancelHandoff && (
                  <button
                    type="button"
                    className="du-btn du-btn--sm du-btn--ghost"
                    disabled={isCancellingHandoff}
                    onClick={() => setConfirmCancelHandoff(true)}
                  >
                    {isCancellingHandoff ? '取消中…' : '取消本次交接并恢复预隔离'}
                  </button>
                )}
              </div>
            )}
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

        {isRolledBack && (
          <output className="du-banner du-banner--warn">
            <div className="du-banner-body">
              <span className="du-banner-title">
                已自动回滚至 {formatVersion(state.fromDshVersion)}
              </span>
              <span>
                {state.error
                  ? `触发原因：${localizeExecutionError(state.error)}。`
                  : '升级过程中检测到异常，系统已自动恢复至升级前快照。'}
                对话记录与本地工作区文件未受任何影响。
              </span>
            </div>
            <div className="du-status-acts">
              <button type="button" className="du-btn du-btn--sm du-btn--primary" onClick={onBack}>
                返回总览
              </button>
            </div>
          </output>
        )}

        {!isRolledBack && (isFailed || failedPlugins.length > 0) && (
          <div className="du-banner du-banner--err" role="alert">
            <div className="du-banner-body">
              <span className="du-banner-title">首启健康自检或升级步骤检测到异常</span>
              {state.error && <div>{localizeExecutionError(state.error)}</div>}
              {failedPlugins.length > 0 && (
                <div>
                  异常插件：
                  {(() => {
                    const seen = new Map<string, number>();
                    return failedPlugins.map((pkg) => {
                      const count = (seen.get(pkg) ?? 0) + 1;
                      seen.set(pkg, count);
                      return (
                        <code key={count === 1 ? pkg : `${pkg}#${count}`} className="du-code">
                          {pkg}
                        </code>
                      );
                    });
                  })()}
                </div>
              )}
            </div>
            <div className="du-status-acts">
              {failedPlugins.length > 0 && onIsolateFailedPlugins && (
                <button
                  type="button"
                  className="du-btn du-btn--sm"
                  disabled={isIsolateBusy || isRollbackBusy}
                  onClick={() => onIsolateFailedPlugins(failedPlugins)}
                >
                  {isIsolateBusy ? '隔离中…' : '仅隔离异常插件'}
                </button>
              )}
              {onRollback && (
                <button
                  type="button"
                  className="du-btn du-btn--sm du-btn--danger"
                  disabled={isRollbackBusy || isIsolateBusy}
                  onClick={() => onRollback(state.snapshotId)}
                >
                  {isRollbackBusy ? '回滚中…' : `一键回滚至 ${formatVersion(state.fromDshVersion)}`}
                </button>
              )}
            </div>
          </div>
        )}

        <section className="du-timeline" aria-label="五步安全升级流水">
          {steps.map((step, index) => {
            const isPrimaryActive = step.id === primaryActiveStepId;
            const localizedSummary = localizeUpgradeStepSummary(step, state, isDesktopHandoff);
            const normalizedSummary = step.summary?.trim();
            const normalizedCurrentLog = state.currentLogLine?.trim();
            const normalizedDetailLog = step.detailLog?.trim();
            const suppressHandoffLog = isDesktopHandoff && step.id === 'host-upgrade';
            const inlineLog = isPrimaryActive
              ? suppressHandoffLog
                ? normalizedDetailLog &&
                  normalizedDetailLog !== normalizedSummary &&
                  normalizedDetailLog !== localizedSummary
                  ? step.detailLog
                  : undefined
                : normalizedCurrentLog &&
                    normalizedCurrentLog !== normalizedSummary &&
                    normalizedCurrentLog !== localizedSummary
                  ? state.currentLogLine
                  : normalizedDetailLog &&
                      normalizedDetailLog !== normalizedSummary &&
                      normalizedDetailLog !== localizedSummary
                    ? step.detailLog
                    : undefined
              : undefined;

            return (
              <div key={step.id} className={`du-tstep du-tstep--${step.status}`}>
                <div className={`du-tglyph du-tglyph--${step.status}`} aria-hidden="true">
                  {getStepGlyph(step.status, index)}
                </div>
                <div className="du-tbody">
                  <div className="du-ttop">
                    <span className="du-ttitle">
                      {index + 1}. {defaultStepTitle(step.id, state.track === 'electron-desktop')}
                    </span>
                    <span className="du-tmeta">{formatStepMeta(step, isDesktopHandoff)}</span>
                  </div>
                  {localizedSummary && <div className="du-tdesc">{localizedSummary}</div>}
                  {step.error && (
                    <div className="du-pdesc du-pdesc--err">
                      {localizeExecutionError(step.error)}
                    </div>
                  )}
                  {inlineLog && <div className="du-log-line">{inlineLog}</div>}
                </div>
              </div>
            );
          })}
        </section>

        <section className="du-status-card" aria-label="快照保护与日志操作">
          {hasSnapshotProtection ? (
            <span className="du-chip du-chip--ok">
              <span className="du-chip-dot" aria-hidden="true" />
              已受快照保护
            </span>
          ) : (
            <span className="du-chip du-chip--neutral">未创建回滚快照</span>
          )}
          <span className="du-tdesc" style={{ flex: '1 1 220px', minWidth: 0 }}>
            {hasSnapshotProtection
              ? `快照 ${state.snapshotId} · 即使重启失败或插件异常，也可随时通过快照一键回滚到 ${formatVersion(state.fromDshVersion)}，不丢失任何会话。`
              : '本次升级未启用自动快照；您仍可在历史快照抽屉中查看或恢复既有快照。'}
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
