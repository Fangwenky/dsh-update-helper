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
  UpdatePluginsResult,
  UpgradeExecutionState,
} from '../core/types.js';
import {
  DU_NAVIGATE_EVENT,
  type DuNavigationIntent,
  type UpdateHelperApiClient,
  clearPendingNavigationIntent,
  consumePendingNavigationIntent,
  defaultApiClient,
  formatErrorMessage,
  isAbortLikeError,
} from './api.js';
import { DashboardView } from './components/DashboardView.js';
import { PreflightView } from './components/PreflightView.js';
import { SnapshotDrawer } from './components/SnapshotDrawer.js';
import { UpgradeProgressView } from './components/UpgradeProgressView.js';
import { resolveQuarantineUpgradeVersion } from './localize.js';
import { useDuStyles } from './styles.js';

export type PanelView = 'dashboard' | 'preflight' | 'progress';

export interface SettingsPanelProps {
  readonly api?: UpdateHelperApiClient;
  readonly initialView?: PanelView;
  readonly initialReport?: PreflightReport | null;
  readonly pollIntervalMs?: number;
}

interface OpenPreflightOptions {
  readonly forceRefresh?: boolean;
  readonly presetReport?: PreflightReport;
  readonly targetDshVersion?: string;
  readonly profile?: string;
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
  const [isIsolatingFailed, setIsIsolatingFailed] = React.useState(false);
  const [isCancellingHandoff, setIsCancellingHandoff] = React.useState(false);
  const [isBatchUpdatingPlugins, setIsBatchUpdatingPlugins] = React.useState(false);
  const [busyPackages, setBusyPackages] = React.useState<ReadonlySet<string>>(() => new Set());
  const [updatingPackages, setUpdatingPackages] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [busySnapshotId, setBusySnapshotId] = React.useState<string | null>(null);
  const [busyQuarantinePackages, setBusyQuarantinePackages] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [errorKind, setErrorKind] = React.useState<'load' | 'action'>('load');
  const [failedUpdatePackageNames, setFailedUpdatePackageNames] = React.useState<readonly string[]>(
    [],
  );
  const [noticeMessage, setNoticeMessage] = React.useState<string | null>(null);

  const mountedRef = React.useRef(true);
  const statusAbortRef = React.useRef<AbortController | null>(null);
  const statusSeqRef = React.useRef(0);
  const preflightAbortRef = React.useRef<AbortController | null>(null);
  const preflightSeqRef = React.useRef(0);
  const writeInFlightRef = React.useRef(false);

  const anyPluginUpdating = isBatchUpdatingPlugins || updatingPackages.size > 0;
  const anyWriteInFlight =
    anyPluginUpdating ||
    busyPackages.size > 0 ||
    isCreatingSnapshot ||
    busySnapshotId !== null ||
    busyQuarantinePackages.size > 0 ||
    isSubmittingUpgrade ||
    isIsolatingFailed ||
    isCancellingHandoff;

  const statusRef = React.useRef<StatusResponseDto | null>(status);
  statusRef.current = status;
  const executionStateRef = React.useRef<UpgradeExecutionState | null>(executionState);
  executionStateRef.current = executionState;

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      statusAbortRef.current?.abort();
      preflightAbortRef.current?.abort();
    };
  }, []);

  const loadStatus = React.useCallback(
    async (
      silent = false,
      forceRefresh = false,
      options?: { readonly preserveError?: boolean },
    ): Promise<StatusResponseDto | null> => {
      statusAbortRef.current?.abort();
      const controller = new AbortController();
      statusAbortRef.current = controller;
      const seq = statusSeqRef.current + 1;
      statusSeqRef.current = seq;

      if (!silent && mountedRef.current) {
        setIsRefreshing(true);
      }

      try {
        const nextStatus = await api.getStatus({
          signal: controller.signal,
          ...(forceRefresh ? { forceRefresh: true } : {}),
        });
        if (!mountedRef.current || controller.signal.aborted || seq !== statusSeqRef.current) {
          return null;
        }
        setStatus(nextStatus);
        setExecutionState(nextStatus.executionState ?? null);
        if (!options?.preserveError) {
          setErrorMessage(null);
          setFailedUpdatePackageNames([]);
        }
        return nextStatus;
      } catch (error) {
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          seq !== statusSeqRef.current ||
          isAbortLikeError(error)
        ) {
          return null;
        }
        setErrorKind('load');
        setFailedUpdatePackageNames([]);
        setErrorMessage(formatErrorMessage(error, '无法加载更新与插件状态'));
        return null;
      } finally {
        if (mountedRef.current && seq === statusSeqRef.current) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [api],
  );

  const handleOpenPreflight = React.useCallback(
    async (options: OpenPreflightOptions = {}): Promise<void> => {
      const { forceRefresh = false, presetReport, targetDshVersion, profile } = options;

      if (presetReport) {
        preflightAbortRef.current?.abort();
        preflightSeqRef.current += 1;
        if (!mountedRef.current) {
          return;
        }
        setReport(presetReport);
        setView('preflight');
        setErrorMessage(null);
        setIsRunningPreflight(false);
        return;
      }

      preflightAbortRef.current?.abort();
      const controller = new AbortController();
      preflightAbortRef.current = controller;
      const seq = preflightSeqRef.current + 1;
      preflightSeqRef.current = seq;

      setIsRunningPreflight(true);
      setErrorMessage(null);

      const currentStatus = statusRef.current;
      const resolvedProfile = profile ?? currentStatus?.env.activeProfile;
      const resolvedTarget =
        targetDshVersion ??
        (currentStatus && !currentStatus.target.isUpToDate
          ? currentStatus.target.targetVersion
          : undefined);

      try {
        const nextReport = await api.runPreflight(
          {
            ...(resolvedProfile ? { profile: resolvedProfile } : {}),
            ...(resolvedTarget ? { targetDshVersion: resolvedTarget } : {}),
            forceRefresh,
          },
          { signal: controller.signal },
        );
        if (!mountedRef.current || controller.signal.aborted || seq !== preflightSeqRef.current) {
          return;
        }
        setReport(nextReport);
        setView('preflight');
      } catch (error) {
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          seq !== preflightSeqRef.current ||
          isAbortLikeError(error)
        ) {
          return;
        }
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(formatErrorMessage(error, '运行更新前兼容性体检失败'));
      } finally {
        if (mountedRef.current && seq === preflightSeqRef.current) {
          setIsRunningPreflight(false);
        }
      }
    },
    [api],
  );

  const handleCheckUpdates = React.useCallback(async (): Promise<void> => {
    setErrorMessage(null);
    setNoticeMessage(null);
    setFailedUpdatePackageNames([]);
    const freshStatus = await loadStatus(false, true);
    if (!mountedRef.current || !freshStatus) {
      return;
    }
    if (!freshStatus.target.isUpToDate) {
      await handleOpenPreflight({
        forceRefresh: false,
        targetDshVersion: freshStatus.target.targetVersion,
        profile: freshStatus.env.activeProfile,
      });
      return;
    }
    const ver = freshStatus.target.currentVersion.startsWith('v')
      ? freshStatus.target.currentVersion
      : `v${freshStatus.target.currentVersion}`;
    setNoticeMessage(`当前已是最新版本（${ver}），无需升级。`);
  }, [loadStatus, handleOpenPreflight]);

  const handleOpenPreflightRef = React.useRef(handleOpenPreflight);
  handleOpenPreflightRef.current = handleOpenPreflight;

  // Mount-only initial status load (depends strictly on loadStatus to prevent refetch loops).
  React.useEffect(() => {
    void loadStatus(false);

    const pending = consumePendingNavigationIntent();
    if (pending?.view === 'preflight') {
      void handleOpenPreflightRef.current({
        presetReport: pending.report,
        targetDshVersion: pending.targetDshVersion,
        profile: pending.profile,
      });
    }
  }, [loadStatus]);

  // Dedicated cross-surface navigation listener reading latest callbacks & state via refs.
  React.useEffect(() => {
    const handleNavigate = (event: Event): void => {
      const detail = (event as CustomEvent<DuNavigationIntent>).detail;
      clearPendingNavigationIntent();
      if (detail?.view === 'preflight') {
        void handleOpenPreflightRef.current({
          presetReport: detail.report,
          targetDshVersion: detail.targetDshVersion,
          profile: detail.profile,
        });
      } else if (detail?.view === 'dashboard') {
        setErrorMessage(null);
        setView('dashboard');
      } else if (detail?.view === 'progress' && executionStateRef.current) {
        setView('progress');
      }
    };

    window.addEventListener(DU_NAVIGATE_EVENT, handleNavigate);
    return () => {
      window.removeEventListener(DU_NAVIGATE_EVENT, handleNavigate);
    };
  }, []);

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

  const markQuarantinePackagesBusy = (packageNames: readonly string[], busy: boolean): void => {
    setBusyQuarantinePackages((prev) => {
      const next = new Set(prev);
      for (const pkg of packageNames) {
        if (busy) {
          next.add(pkg);
        } else {
          next.delete(pkg);
        }
      }
      return next;
    });
  };

  const handleTogglePlugin = async (
    plugin: PluginCompatibilityAssessment,
    nextEnabled: boolean,
    forceEnableQuarantined = false,
  ): Promise<void> => {
    if (anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    writeInFlightRef.current = true;
    markPackageBusy(plugin.packageName, true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      await api.togglePlugin({
        profile: statusRef.current?.env.activeProfile,
        packageName: plugin.packageName,
        enabled: nextEnabled,
        forceEnableQuarantined: forceEnableQuarantined || undefined,
      });
      await loadStatus(true);
    } catch (error) {
      if (mountedRef.current) {
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(formatErrorMessage(error, `切换 ${plugin.packageName} 状态失败`));
      }
    } finally {
      writeInFlightRef.current = false;
      if (mountedRef.current) {
        markPackageBusy(plugin.packageName, false);
      }
    }
  };

  const handleTogglePin = async (plugin: PluginCompatibilityAssessment): Promise<void> => {
    if (anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    writeInFlightRef.current = true;
    markPackageBusy(plugin.packageName, true);
    setErrorMessage(null);
    try {
      await api.setPluginPinned({
        packageName: plugin.packageName,
        pinned: !plugin.pinned,
      });
      await loadStatus(true);
    } catch (error) {
      if (mountedRef.current) {
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(formatErrorMessage(error, `更新 ${plugin.packageName} 版本锁定状态失败`));
      }
    } finally {
      writeInFlightRef.current = false;
      if (mountedRef.current) {
        markPackageBusy(plugin.packageName, false);
      }
    }
  };

  const handleUpdatePlugin = async (_plugin: PluginCompatibilityAssessment): Promise<void> => {
    await handleOpenPreflight({ forceRefresh: false });
  };

  const formatStandaloneUpdateNotice = (
    updated: readonly {
      readonly packageName: string;
      readonly fromVersion: string;
      readonly toVersion: string;
    }[],
    skipped: readonly { readonly packageName: string; readonly reason: string }[],
    snapshotId?: string,
    restartRecommended = false,
  ): string => {
    const parts: string[] = [];
    if (updated.length > 0) {
      const summary = updated
        .map((item) => `${item.packageName} (v${item.fromVersion} → v${item.toVersion})`)
        .join('、');
      parts.push(`已安全更新 ${updated.length} 个插件：${summary}`);
    } else {
      parts.push('本次无可更新的插件');
    }
    if (skipped.length > 0) {
      const skippedSummary = skipped
        .map((item) => `${item.packageName}（${item.reason}）`)
        .join('、');
      parts.push(`已跳过 ${skipped.length} 个：${skippedSummary}`);
    }
    if (snapshotId) {
      parts.push(`自动快照：${snapshotId}`);
    }
    if (restartRecommended) {
      parts.push('建议重载或重启 DSH 使新版本插件生效');
    }
    return `${parts.join('；')}。`;
  };

  const applyPluginUpdateResult = async (
    result: UpdatePluginsResult,
    isBatch: boolean,
  ): Promise<void> => {
    const hasUpdated = result.updated.length > 0;
    const hasFailed = result.failed.length > 0;

    if (hasUpdated && !hasFailed) {
      setNoticeMessage(
        formatStandaloneUpdateNotice(
          result.updated,
          result.skipped,
          result.snapshotId,
          result.restartRecommended,
        ),
      );
      setErrorMessage(null);
      setFailedUpdatePackageNames([]);
      await loadStatus(true);
      return;
    }

    if (hasUpdated && hasFailed) {
      setNoticeMessage(
        formatStandaloneUpdateNotice(
          result.updated,
          result.skipped,
          result.snapshotId,
          result.restartRecommended,
        ),
      );
      const failList = result.failed.map((item) => `${item.packageName}: ${item.error}`).join('；');
      setErrorKind('action');
      setFailedUpdatePackageNames(result.failed.map((item) => item.packageName));
      setErrorMessage(`以下 ${result.failed.length} 个插件更新失败（不影响其余插件）：${failList}`);
      await loadStatus(true, false, { preserveError: true });
      return;
    }

    if (hasFailed || !result.success) {
      const failDetail =
        result.failed.map((item) => `${item.packageName}: ${item.error}`).join('；') ||
        result.error ||
        (isBatch ? '批量插件更新失败' : '插件更新失败');
      const rollbackHint = result.rolledBack
        ? `（已自动回滚至快照 ${result.snapshotId ?? ''}）`
        : '';
      const prefix = isBatch ? '批量安全更新插件失败' : '安全更新插件失败';
      setNoticeMessage(null);
      setErrorKind('action');
      setFailedUpdatePackageNames(result.failed.map((item) => item.packageName));
      setErrorMessage(`${prefix}${rollbackHint}：${failDetail}`);
      await loadStatus(true, false, { preserveError: true });
      return;
    }

    setNoticeMessage(
      formatStandaloneUpdateNotice(
        result.updated,
        result.skipped,
        result.snapshotId,
        result.restartRecommended,
      ),
    );
    setErrorMessage(null);
    setFailedUpdatePackageNames([]);
    await loadStatus(true);
  };

  const handleSafeUpdatePlugin = async (plugin: PluginCompatibilityAssessment): Promise<void> => {
    const targetVersion = plugin.availableUpdate?.latestCompatibleVersion;
    if (!targetVersion || anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    writeInFlightRef.current = true;
    setUpdatingPackages(new Set([plugin.packageName]));
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const result = await api.updatePlugins({
        profile: statusRef.current?.env.activeProfile,
        plugins: [
          {
            packageName: plugin.packageName,
            targetVersion,
            source: plugin.availableUpdate?.source,
          },
        ],
        createSnapshot: true,
        autoRollback: true,
        respectPinned: false,
      });
      if (!mountedRef.current) {
        return;
      }
      await applyPluginUpdateResult(result, false);
    } catch (error) {
      if (mountedRef.current) {
        setErrorKind('action');
        setFailedUpdatePackageNames([plugin.packageName]);
        setErrorMessage(formatErrorMessage(error, `安全更新 ${plugin.packageName} 失败`));
      }
    } finally {
      writeInFlightRef.current = false;
      if (mountedRef.current) {
        setUpdatingPackages(new Set());
      }
    }
  };

  const handleBatchUpdatePlugins = async (
    plugins: readonly PluginCompatibilityAssessment[],
  ): Promise<void> => {
    const candidates = plugins.filter((plugin) =>
      Boolean(plugin.availableUpdate?.latestCompatibleVersion),
    );
    if (candidates.length === 0 || anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    writeInFlightRef.current = true;
    setIsBatchUpdatingPlugins(true);
    setUpdatingPackages(new Set(candidates.map((plugin) => plugin.packageName)));
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const result = await api.updatePlugins({
        profile: statusRef.current?.env.activeProfile,
        plugins: candidates.map((plugin) => ({
          packageName: plugin.packageName,
          targetVersion: plugin.availableUpdate?.latestCompatibleVersion,
          source: plugin.availableUpdate?.source,
        })),
        createSnapshot: true,
        autoRollback: true,
        respectPinned: true,
      });
      if (!mountedRef.current) {
        return;
      }
      await applyPluginUpdateResult(result, true);
    } catch (error) {
      if (mountedRef.current) {
        setErrorKind('action');
        setFailedUpdatePackageNames(candidates.map((plugin) => plugin.packageName));
        setErrorMessage(formatErrorMessage(error, '批量安全更新插件失败'));
      }
    } finally {
      writeInFlightRef.current = false;
      if (mountedRef.current) {
        setIsBatchUpdatingPlugins(false);
        setUpdatingPackages(new Set());
      }
    }
  };

  const handleCheckQuarantinedPlugin = async (
    plugin: PluginCompatibilityAssessment,
    record?: QuarantineRecord,
  ): Promise<void> => {
    if (anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    const knownUpgrade = resolveQuarantineUpgradeVersion(plugin, record);
    if (knownUpgrade) {
      await handleRestoreQuarantined({
        profile: statusRef.current?.env.activeProfile,
        packageNames: [plugin.packageName],
        upgradeBeforeRestore: true,
      });
      return;
    }
    setNoticeMessage(null);
    const freshStatus = await loadStatus(false, true);
    if (!mountedRef.current || !freshStatus) {
      return;
    }
    const freshPlugin = freshStatus.plugins.find((p) => p.packageName === plugin.packageName);
    const freshRecord = freshStatus.quarantined.find((r) => r.packageName === plugin.packageName);
    const foundUpgrade = resolveQuarantineUpgradeVersion(freshPlugin, freshRecord);
    if (foundUpgrade) {
      const verLabel = foundUpgrade.startsWith('v') ? foundUpgrade : `v${foundUpgrade}`;
      setNoticeMessage(
        `已检测到 ${plugin.packageName} 兼容新版 ${verLabel}，可点击「升级并恢复」一键升级并恢复启用。`,
      );
    } else {
      const dshVer = freshStatus.env.dshVersion.startsWith('v')
        ? freshStatus.env.dshVersion
        : `v${freshStatus.env.dshVersion}`;
      setNoticeMessage(
        `已完成联网检查：${plugin.packageName} 当前暂无适配 DSH ${dshVer} 的兼容新版。`,
      );
    }
  };

  const handleCheckQuarantinedRecordFromDrawer = async (
    record: QuarantineRecord,
  ): Promise<void> => {
    if (anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    setNoticeMessage(null);
    const freshStatus = await loadStatus(false, true);
    if (!mountedRef.current || !freshStatus) {
      return;
    }
    const freshPlugin = freshStatus.plugins.find((p) => p.packageName === record.packageName);
    const freshRecord = freshStatus.quarantined.find((r) => r.packageName === record.packageName);
    const foundUpgrade = resolveQuarantineUpgradeVersion(freshPlugin, freshRecord);
    if (foundUpgrade) {
      const verLabel = foundUpgrade.startsWith('v') ? foundUpgrade : `v${foundUpgrade}`;
      setNoticeMessage(
        `已检测到 ${record.packageName} 兼容新版 ${verLabel}，可直接点击「升级并恢复启用」。`,
      );
    } else {
      const dshVer = freshStatus.env.dshVersion.startsWith('v')
        ? freshStatus.env.dshVersion
        : `v${freshStatus.env.dshVersion}`;
      setNoticeMessage(
        `已完成联网检查：${record.packageName} 当前暂无适配 DSH ${dshVer} 的兼容新版。`,
      );
    }
  };

  const handleCancelPendingDesktopHandoff = async (): Promise<void> => {
    if (
      anyWriteInFlight ||
      writeInFlightRef.current ||
      typeof api.cancelPendingDesktopHandoff !== 'function'
    ) {
      return;
    }
    writeInFlightRef.current = true;
    setIsCancellingHandoff(true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const result = await api.cancelPendingDesktopHandoff({
        profile: executionStateRef.current?.profile ?? statusRef.current?.env.activeProfile,
      });
      if (!mountedRef.current) {
        return;
      }
      setExecutionState(null);
      setView('dashboard');
      const baseNotice =
        result.restoredPlugins.length > 0
          ? `已取消本次 Desktop 升级交接，并恢复交接前快照与预隔离插件（${result.restoredPlugins.join('、')}）。`
          : '已取消本次 Desktop 升级交接并恢复至交接前状态。';
      const warningCount = Array.isArray(result.warnings)
        ? result.warnings.filter(Boolean).length
        : 0;
      setNoticeMessage(
        warningCount > 0
          ? `${baseNotice}（有 ${warningCount} 项警告，已回退解除隔离，请注意核对状态）`
          : baseNotice,
      );
      await loadStatus(true);
    } catch (error) {
      if (mountedRef.current) {
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(formatErrorMessage(error, '取消 Desktop 升级交接失败'));
      }
    } finally {
      writeInFlightRef.current = false;
      if (mountedRef.current) {
        setIsCancellingHandoff(false);
      }
    }
  };

  const handleSubmitUpgrade = async (planInput: CreatePlanRequestDto): Promise<void> => {
    if (anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    writeInFlightRef.current = true;
    setIsSubmittingUpgrade(true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const plan = await api.createPlan(planInput);
      const nextExec = await api.applyPlan({
        planId: plan.planId,
        autoRollback: plan.autoRollback,
      });
      if (!mountedRef.current) {
        return;
      }
      setExecutionState(nextExec);
      setView('progress');
    } catch (error) {
      if (mountedRef.current) {
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(formatErrorMessage(error, '启动安全升级失败'));
      }
    } finally {
      writeInFlightRef.current = false;
      if (mountedRef.current) {
        setIsSubmittingUpgrade(false);
      }
    }
  };

  const handleCreateSnapshot = async (): Promise<void> => {
    if (anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    writeInFlightRef.current = true;
    setIsCreatingSnapshot(true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const created = await api.createSnapshot({
        profile: statusRef.current?.env.activeProfile,
        note: '手动创建的配置与版本快照',
      });
      if (!mountedRef.current) {
        return;
      }
      setNoticeMessage(`已创建手动快照 ${created.snapshotId}`);
      await loadStatus(true);
    } catch (error) {
      if (mountedRef.current) {
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(formatErrorMessage(error, '创建手动快照失败'));
      }
    } finally {
      writeInFlightRef.current = false;
      if (mountedRef.current) {
        setIsCreatingSnapshot(false);
      }
    }
  };

  const handleRollback = async (snapshotId?: string): Promise<void> => {
    if (anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    writeInFlightRef.current = true;
    setBusySnapshotId(snapshotId ?? '__latest__');
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const result = await api.rollback({
        snapshotId,
        profile: statusRef.current?.env.activeProfile,
        restoreHostBinary: statusRef.current?.env.canSelfUpgradeHostBinary,
      });
      if (!mountedRef.current) {
        return;
      }
      if (result.success) {
        setNoticeMessage(
          `已回滚至快照 ${result.snapshotId}（DSH ${result.restoredDshVersion}），对话记录与工作区文件未受影响。`,
        );
        setExecutionState(null);
        setDrawerOpen(false);
        setView('dashboard');
        await loadStatus(true);
      } else {
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(result.error ?? '回滚执行未完成，请检查日志或使用局外急救 CLI。');
      }
    } catch (error) {
      if (mountedRef.current) {
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(formatErrorMessage(error, '执行快照回滚失败'));
      }
    } finally {
      writeInFlightRef.current = false;
      if (mountedRef.current) {
        setBusySnapshotId(null);
      }
    }
  };

  const handleRestoreQuarantined = async (input: QuarantineRestoreRequestDto): Promise<void> => {
    if (anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    writeInFlightRef.current = true;
    const targetPackages = input.packageNames ?? [];
    markQuarantinePackagesBusy(targetPackages, true);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const result = await api.restoreQuarantined({
        ...input,
        profile: input.profile ?? statusRef.current?.env.activeProfile,
      });
      if (!mountedRef.current) {
        return;
      }
      if (result.failed.length > 0) {
        const failText = result.failed.map((f) => `${f.packageName}: ${f.error}`).join('；');
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(`部分隔离插件恢复失败：${failText}`);
        await loadStatus(true, false, { preserveError: true });
      } else {
        if (result.restored.length > 0) {
          setNoticeMessage(`已恢复启用 ${result.restored.join('、')}`);
        }
        await loadStatus(true);
      }
    } catch (error) {
      if (mountedRef.current) {
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(formatErrorMessage(error, '恢复已隔离插件失败'));
      }
    } finally {
      writeInFlightRef.current = false;
      if (mountedRef.current) {
        markQuarantinePackagesBusy(targetPackages, false);
      }
    }
  };

  const handleIsolateFailedPlugins = async (packageNames: readonly string[]): Promise<void> => {
    if (anyWriteInFlight || writeInFlightRef.current) {
      return;
    }
    writeInFlightRef.current = true;
    setIsIsolatingFailed(true);
    setErrorMessage(null);
    try {
      for (const packageName of packageNames) {
        await api.togglePlugin({
          profile: statusRef.current?.env.activeProfile,
          packageName,
          enabled: false,
        });
      }
      if (!mountedRef.current) {
        return;
      }
      setNoticeMessage(`已临时隔离异常插件：${packageNames.join('、')}`);
      await loadStatus(true);
    } catch (error) {
      if (mountedRef.current) {
        setErrorKind('action');
        setFailedUpdatePackageNames([]);
        setErrorMessage(formatErrorMessage(error, '隔离异常插件失败'));
      }
    } finally {
      writeInFlightRef.current = false;
      if (mountedRef.current) {
        setIsIsolatingFailed(false);
      }
    }
  };

  return (
    <div className="du-root du-panel">
      <div className="du-panel-body">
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
            onBack={() => {
              setErrorMessage(null);
              setView('dashboard');
            }}
            onSubmitUpgrade={(planInput) => {
              void handleSubmitUpgrade(planInput);
            }}
          />
        ) : view === 'progress' && executionState ? (
          <UpgradeProgressView
            executionState={executionState}
            api={api}
            pollIntervalMs={pollIntervalMs}
            isRollbackBusy={busySnapshotId !== null}
            isIsolateBusy={isIsolatingFailed}
            isCancellingHandoff={isCancellingHandoff}
            errorMessage={errorMessage}
            onDismissError={() => setErrorMessage(null)}
            onStateChange={setExecutionState}
            onBack={() => {
              setErrorMessage(null);
              setView('dashboard');
              void loadStatus(true);
            }}
            onOpenSnapshots={() => setDrawerOpen(true)}
            onRollback={(snapshotId) => {
              void handleRollback(snapshotId);
            }}
            onIsolateFailedPlugins={(pkgs) => {
              void handleIsolateFailedPlugins(pkgs);
            }}
            onCancelHandoff={
              typeof api.cancelPendingDesktopHandoff === 'function'
                ? () => {
                    void handleCancelPendingDesktopHandoff();
                  }
                : undefined
            }
          />
        ) : status ? (
          <DashboardView
            status={status}
            isRefreshing={isRefreshing}
            isRunningPreflight={isRunningPreflight}
            isUpdatingPlugins={isBatchUpdatingPlugins}
            anyWriteInFlight={anyWriteInFlight}
            busyPackages={busyPackages}
            updatingPackages={updatingPackages}
            busyQuarantinePackages={busyQuarantinePackages}
            errorMessage={errorMessage}
            errorKind={errorKind}
            failedUpdatePlugins={status.plugins.filter(
              (plugin) =>
                failedUpdatePackageNames.includes(plugin.packageName) &&
                !plugin.quarantined &&
                plugin.availableUpdate?.compatibleWithCurrentDsh === true &&
                Boolean(plugin.availableUpdate?.latestCompatibleVersion),
            )}
            onDismissError={() => {
              setErrorMessage(null);
              setFailedUpdatePackageNames([]);
            }}
            onRetryFailedPlugins={() => {
              const retryTargets = status.plugins.filter(
                (plugin) =>
                  failedUpdatePackageNames.includes(plugin.packageName) &&
                  !plugin.quarantined &&
                  plugin.availableUpdate?.compatibleWithCurrentDsh === true &&
                  Boolean(plugin.availableUpdate?.latestCompatibleVersion),
              );
              if (retryTargets.length === 1 && retryTargets[0]) {
                void handleSafeUpdatePlugin(retryTargets[0]);
              } else if (retryTargets.length > 1) {
                void handleBatchUpdatePlugins(retryTargets);
              }
            }}
            onRefresh={() => {
              void loadStatus(false, true);
            }}
            onOpenPreflight={() => {
              void handleOpenPreflight({ forceRefresh: false });
            }}
            onCheckUpdates={() => {
              void handleCheckUpdates();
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
            onSafeUpdatePlugin={(plugin) => {
              void handleSafeUpdatePlugin(plugin);
            }}
            onBatchUpdatePlugins={(plugins) => {
              void handleBatchUpdatePlugins(plugins);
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
                    void loadStatus(false);
                  }}
                >
                  重试
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <SnapshotDrawer
        open={drawerOpen}
        snapshots={status?.snapshots ?? []}
        quarantined={status?.quarantined ?? []}
        plugins={status?.plugins ?? []}
        activeSnapshotId={executionState?.snapshotId}
        anyWriteInFlight={anyWriteInFlight}
        isRefreshing={isRefreshing}
        isCreatingSnapshot={isCreatingSnapshot}
        busySnapshotId={busySnapshotId}
        busyQuarantinePackages={busyQuarantinePackages}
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
        onCheckQuarantinedUpdates={(record) => {
          void handleCheckQuarantinedRecordFromDrawer(record);
        }}
      />
    </div>
  );
}
