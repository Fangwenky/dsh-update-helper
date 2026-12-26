import React from 'react';
import type {
  CreatePlanRequestDto,
  QuarantineRestoreRequestDto,
  StatusResponseDto,
} from '../core/contracts.js';
import type {
  PluginCompatibilityAssessment,
  PreflightReport,
  QuarantineRecord,
  UpgradeExecutionState,
} from '../core/types.js';
import {
  DU_NAVIGATE_EVENT,
  type DuNavigationIntent,
  type UpdateHelperApiClient,
  consumePendingNavigationIntent,
  defaultApiClient,
  formatErrorMessage,
} from './api.js';
import { DashboardView } from './components/DashboardView.js';
import { PreflightView } from './components/PreflightView.js';
import { SnapshotDrawer } from './components/SnapshotDrawer.js';
import { UpgradeProgressView } from './components/UpgradeProgressView.js';
import { useDuStyles } from './styles.js';

export type PanelView = 'dashboard' | 'preflight' | 'progress';

export interface SettingsPanelProps {
  readonly api?: UpdateHelperApiClient;
  readonly initialView?: PanelView;
  readonly initialReport?: PreflightReport | null;
  readonly pollIntervalMs?: number;
}

export function SettingsPanel({
  api = defaultApiClient,
  initialView = 'dashboard',
  initialReport = null,
  pollIntervalMs = 1500,
}: SettingsPanelProps): React.ReactElement {
  useDuStyles();

  const [view, setView] = React.useState<PanelView>(initialView);
  const [status, setStatus] = React.useState<StatusResponseDto | null>(null);
  const [report, setReport] = React.useState<PreflightReport | null>(initialReport);
  const [executionState, setExecutionState] = React.useState<UpgradeExecutionState | null>(null);

  const [isLoading, setIsLoading] = React.useState(true);
  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const [isRunningPreflight, setIsRunningPreflight] = React.useState(false);
  const [isSubmittingUpgrade, setIsSubmittingUpgrade] = React.useState(false);
  const [isCreatingSnapshot, setIsCreatingSnapshot] = React.useState(false);
  const [busyPackages, setBusyPackages] = React.useState<ReadonlySet<string>>(() => new Set());
  const [busySnapshotId, setBusySnapshotId] = React.useState<string | null>(null);
  const [busyQuarantinePackage, setBusyQuarantinePackage] = React.useState<string | null>(null);

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = React.useState<string | null>(null);

  const loadStatus = React.useCallback(
    async (signal?: AbortSignal, silent = false): Promise<StatusResponseDto | null> => {
      if (!silent) {
        setIsRefreshing(true);
      }
      try {
        const nextStatus = await api.getStatus({ signal });
        if (signal?.aborted) {
          return null;
        }
        setStatus(nextStatus);
        if (nextStatus.executionState) {
          setExecutionState(nextStatus.executionState);
        }
        setErrorMessage(null);
        return nextStatus;
      } catch (error) {
        if (signal?.aborted) {
          return null;
        }
        setErrorMessage(formatErrorMessage(error, '无法加载更新与插件状态'));
        return null;
      } finally {
        if (!signal?.aborted) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [api],
  );

  const handleOpenPreflight = React.useCallback(
    async (forceRefresh = false, presetReport?: PreflightReport): Promise<void> => {
      if (presetReport) {
        setReport(presetReport);
        setView('preflight');
        setErrorMessage(null);
        return;
      }

      setIsRunningPreflight(true);
      setErrorMessage(null);
      try {
        const nextReport = await api.runPreflight({
          profile: status?.env.activeProfile,
          targetDshVersion: status?.target.isUpToDate ? undefined : status?.target.targetVersion,
          forceRefresh,
        });
        setReport(nextReport);
        setView('preflight');
      } catch (error) {
        setErrorMessage(formatErrorMessage(error, '运行更新前兼容性体检失败'));
      } finally {
        setIsRunningPreflight(false);
      }
    },
    [api, status?.env.activeProfile, status?.target.isUpToDate, status?.target.targetVersion],
  );

  React.useEffect(() => {
    const controller = new AbortController();
    void loadStatus(controller.signal, false);

    const pending = consumePendingNavigationIntent();
    if (pending?.view === 'preflight') {
      void handleOpenPreflight(false, pending.report);
    }

    const handleNavigate = (event: Event): void => {
      const detail = (event as CustomEvent<DuNavigationIntent>).detail;
      if (detail?.view === 'preflight') {
        void handleOpenPreflight(false, detail.report);
      } else if (detail?.view === 'dashboard') {
        setView('dashboard');
      } else if (detail?.view === 'progress' && executionState) {
        setView('progress');
      }
    };

    window.addEventListener(DU_NAVIGATE_EVENT, handleNavigate);
    return () => {
      controller.abort();
      window.removeEventListener(DU_NAVIGATE_EVENT, handleNavigate);
    };
  }, [loadStatus, handleOpenPreflight, executionState]);

  const markPackageBusy = (packageName: string, busy: boolean): void => {
    setBusyPackages((prev) => {
      const next = new Set(prev);
      if (busy) {
        next.add(packageName);
      } else {
        next.delete(packageName);
      }
      return next;
    });
  };

  const handleTogglePlugin = async (
    plugin: PluginCompatibilityAssessment,
    nextEnabled: boolean,
    forceEnableQuarantined = false,
  ): Promise<void> => {
    markPackageBusy(plugin.packageName, true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      await api.togglePlugin({
        profile: status?.env.activeProfile,
        packageName: plugin.packageName,
        enabled: nextEnabled,
        forceEnableQuarantined: forceEnableQuarantined || undefined,
      });
      await loadStatus(undefined, true);
    } catch (error) {
      setErrorMessage(formatErrorMessage(error, `切换 ${plugin.packageName} 状态失败`));
    } finally {
      markPackageBusy(plugin.packageName, false);
    }
  };

  const handleTogglePin = async (plugin: PluginCompatibilityAssessment): Promise<void> => {
    markPackageBusy(plugin.packageName, true);
    setErrorMessage(null);
    try {
      await api.setPluginPinned({
        packageName: plugin.packageName,
        pinned: !plugin.pinned,
      });
      await loadStatus(undefined, true);
    } catch (error) {
      setErrorMessage(formatErrorMessage(error, `更新 ${plugin.packageName} 版本锁定状态失败`));
    } finally {
      markPackageBusy(plugin.packageName, false);
    }
  };

  const handleUpdatePlugin = async (_plugin: PluginCompatibilityAssessment): Promise<void> => {
    await handleOpenPreflight(false);
  };

  const handleCheckQuarantinedPlugin = async (
    plugin: PluginCompatibilityAssessment,
    record?: QuarantineRecord,
  ): Promise<void> => {
    const hasUpgrade = Boolean(
      record?.availableUpgradeVersion ?? plugin.coUpgradeCandidate?.version,
    );
    if (hasUpgrade) {
      await handleRestoreQuarantined({
        profile: status?.env.activeProfile,
        packageNames: [plugin.packageName],
        upgradeBeforeRestore: true,
      });
      return;
    }
    setDrawerOpen(true);
    await loadStatus(undefined, false);
  };

  const handleSubmitUpgrade = async (planInput: CreatePlanRequestDto): Promise<void> => {
    setIsSubmittingUpgrade(true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const plan = await api.createPlan(planInput);
      const nextExec = await api.applyPlan({
        planId: plan.planId,
        autoRollback: plan.autoRollback,
      });
      setExecutionState(nextExec);
      setView('progress');
    } catch (error) {
      setErrorMessage(formatErrorMessage(error, '启动安全升级失败'));
    } finally {
      setIsSubmittingUpgrade(false);
    }
  };

  const handleCreateSnapshot = async (): Promise<void> => {
    setIsCreatingSnapshot(true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const created = await api.createSnapshot({
        profile: status?.env.activeProfile,
        note: '手动创建的配置与版本快照',
      });
      setNoticeMessage(`已创建手动快照 ${created.snapshotId}`);
      await loadStatus(undefined, true);
    } catch (error) {
      setErrorMessage(formatErrorMessage(error, '创建手动快照失败'));
    } finally {
      setIsCreatingSnapshot(false);
    }
  };

  const handleRollback = async (snapshotId?: string): Promise<void> => {
    if (snapshotId) {
      setBusySnapshotId(snapshotId);
    }
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const result = await api.rollback({
        snapshotId,
        profile: status?.env.activeProfile,
        restoreHostBinary: status?.env.canSelfUpgradeHostBinary,
      });
      if (result.success) {
        setNoticeMessage(
          `已回滚至快照 ${result.snapshotId}（DSH ${result.restoredDshVersion}），对话记录与工作区文件未受影响。`,
        );
        setDrawerOpen(false);
        setView('dashboard');
        await loadStatus(undefined, true);
      } else {
        setErrorMessage(result.error ?? '回滚执行未完成，请检查日志或使用局外急救 CLI。');
      }
    } catch (error) {
      setErrorMessage(formatErrorMessage(error, '执行快照回滚失败'));
    } finally {
      setBusySnapshotId(null);
    }
  };

  const handleRestoreQuarantined = async (input: QuarantineRestoreRequestDto): Promise<void> => {
    const firstPkg = input.packageNames?.[0] ?? null;
    setBusyQuarantinePackage(firstPkg);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const result = await api.restoreQuarantined({
        ...input,
        profile: input.profile ?? status?.env.activeProfile,
      });
      if (result.failed.length > 0) {
        const failText = result.failed.map((f) => `${f.packageName}: ${f.error}`).join('；');
        setErrorMessage(`部分隔离插件恢复失败：${failText}`);
      } else if (result.restored.length > 0) {
        setNoticeMessage(`已恢复启用 ${result.restored.join('、')}`);
      }
      await loadStatus(undefined, true);
    } catch (error) {
      setErrorMessage(formatErrorMessage(error, '恢复已隔离插件失败'));
    } finally {
      setBusyQuarantinePackage(null);
    }
  };

  const handleIsolateFailedPlugins = async (packageNames: readonly string[]): Promise<void> => {
    setErrorMessage(null);
    try {
      for (const packageName of packageNames) {
        await api.togglePlugin({
          profile: status?.env.activeProfile,
          packageName,
          enabled: false,
        });
      }
      setNoticeMessage(`已临时隔离异常插件：${packageNames.join('、')}`);
      await loadStatus(undefined, true);
    } catch (error) {
      setErrorMessage(formatErrorMessage(error, '隔离异常插件失败'));
    }
  };

  return (
    <div className="du-root du-panel">
      {noticeMessage && (
        <div className="du-scroll" style={{ flex: 'none', paddingBottom: 0 }}>
          <div className="du-container">
            <output className="du-banner du-banner--ok">
              <div className="du-banner-body">{noticeMessage}</div>
              <button
                type="button"
                className="du-btn du-btn--sm du-btn--ghost"
                onClick={() => setNoticeMessage(null)}
              >
                关闭
              </button>
            </output>
          </div>
        </div>
      )}

      {isLoading && !status && view === 'dashboard' ? (
        <div className="du-scroll">
          <div className="du-container">
            <output className="du-empty">正在加载 DeepSeek Harness 版本与插件健康状态…</output>
          </div>
        </div>
      ) : view === 'preflight' && report ? (
        <PreflightView
          report={report}
          isSubmitting={isSubmittingUpgrade}
          errorMessage={errorMessage}
          onBack={() => setView('dashboard')}
          onSubmitUpgrade={(planInput) => {
            void handleSubmitUpgrade(planInput);
          }}
        />
      ) : view === 'progress' && executionState ? (
        <UpgradeProgressView
          executionState={executionState}
          api={api}
          pollIntervalMs={pollIntervalMs}
          onStateChange={setExecutionState}
          onBack={() => {
            setView('dashboard');
            void loadStatus(undefined, true);
          }}
          onOpenSnapshots={() => setDrawerOpen(true)}
          onRollback={(snapshotId) => {
            void handleRollback(snapshotId);
          }}
          onIsolateFailedPlugins={(pkgs) => {
            void handleIsolateFailedPlugins(pkgs);
          }}
        />
      ) : status ? (
        <DashboardView
          status={status}
          isRefreshing={isRefreshing}
          isRunningPreflight={isRunningPreflight}
          busyPackages={busyPackages}
          errorMessage={errorMessage}
          onRefresh={() => {
            void loadStatus(undefined, false);
          }}
          onOpenPreflight={() => {
            void handleOpenPreflight(false);
          }}
          onOpenSnapshots={() => setDrawerOpen(true)}
          onOpenProgress={executionState ? () => setView('progress') : undefined}
          onTogglePlugin={(plugin, nextEnabled, force) => {
            void handleTogglePlugin(plugin, nextEnabled, force);
          }}
          onTogglePin={(plugin) => {
            void handleTogglePin(plugin);
          }}
          onUpdatePlugin={(plugin) => {
            void handleUpdatePlugin(plugin);
          }}
          onCheckQuarantinedPlugin={(plugin, record) => {
            void handleCheckQuarantinedPlugin(plugin, record);
          }}
        />
      ) : (
        <div className="du-scroll">
          <div className="du-container">
            <div className="du-banner du-banner--err" role="alert">
              <div className="du-banner-body">
                <span className="du-banner-title">无法加载更新与插件状态</span>
                <span>{errorMessage ?? '请确认 dsh-update-helper 宿主服务已启动。'}</span>
              </div>
              <button
                type="button"
                className="du-btn du-btn--sm"
                onClick={() => {
                  void loadStatus(undefined, false);
                }}
              >
                重试
              </button>
            </div>
          </div>
        </div>
      )}

      <SnapshotDrawer
        open={drawerOpen}
        snapshots={status?.snapshots ?? []}
        quarantined={status?.quarantined ?? []}
        activeSnapshotId={executionState?.snapshotId}
        isCreatingSnapshot={isCreatingSnapshot}
        busySnapshotId={busySnapshotId}
        busyQuarantinePackage={busyQuarantinePackage}
        onClose={() => setDrawerOpen(false)}
        onCreateSnapshot={() => {
          void handleCreateSnapshot();
        }}
        onRollback={(snapshotId) => {
          void handleRollback(snapshotId);
        }}
        onRestoreQuarantined={(input) => {
          void handleRestoreQuarantined(input);
        }}
      />
    </div>
  );
}
