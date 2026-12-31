import React from 'react';
import type { QuarantineRestoreRequestDto } from '../../core/contracts.js';
import type {
  PluginCompatibilityAssessment,
  QuarantineRecord,
  SnapshotManifest,
  SnapshotTrigger,
} from '../../core/types.js';
import {
  localizePluginReason,
  localizeSnapshotNote,
  resolveQuarantineUpgradeVersion,
} from '../localize.js';

export interface SnapshotDrawerProps {
  readonly open: boolean;
  readonly snapshots: readonly SnapshotManifest[];
  readonly quarantined: readonly QuarantineRecord[];
  readonly plugins?: readonly PluginCompatibilityAssessment[];
  readonly activeSnapshotId?: string;
  readonly anyWriteInFlight?: boolean;
  readonly isRefreshing?: boolean;
  readonly isCreatingSnapshot?: boolean;
  readonly busySnapshotId?: string | null;
  readonly busyQuarantinePackage?: string | null;
  readonly busyQuarantinePackages?: ReadonlySet<string>;
  readonly onClose: () => void;
  readonly onCreateSnapshot: () => void;
  readonly onRollback: (snapshotId: string) => void;
  readonly onRestoreQuarantined: (input: QuarantineRestoreRequestDto) => void;
  readonly onCheckQuarantinedUpdates?: (record: QuarantineRecord) => void;
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function formatVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

function formatTriggerLabel(trigger: SnapshotTrigger): string {
  switch (trigger) {
    case 'auto-upgrade':
      return '升级前自动创建';
    case 'manual':
      return '手动创建';
    case 'safe-mode':
      return '安全模式前创建';
    case 'pre-rollback':
      return '回滚前保护';
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatTimestamp(iso: string): string {
  return iso.replace('T', ' ').slice(0, 16);
}

export function SnapshotDrawer({
  open,
  snapshots,
  quarantined,
  plugins,
  activeSnapshotId,
  anyWriteInFlight = false,
  isRefreshing = false,
  isCreatingSnapshot = false,
  busySnapshotId = null,
  busyQuarantinePackage = null,
  busyQuarantinePackages,
  onClose,
  onCreateSnapshot,
  onRollback,
  onRestoreQuarantined,
  onCheckQuarantinedUpdates,
}: SnapshotDrawerProps): React.ReactElement | null {
  const [expandedManifestId, setExpandedManifestId] = React.useState<string | null>(null);
  const [confirmRollbackId, setConfirmRollbackId] = React.useState<string | null>(null);
  const [keptQuarantined, setKeptQuarantined] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const drawerRef = React.useRef<HTMLDialogElement | null>(null);
  const previousFocusRef = React.useRef<HTMLElement | null>(null);
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;
  const confirmRollbackIdRef = React.useRef<string | null>(confirmRollbackId);
  confirmRollbackIdRef.current = confirmRollbackId;
  const prevBusySnapshotRef = React.useRef<string | null>(busySnapshotId);

  const busyQuarantineSet = React.useMemo(() => {
    const next = new Set<string>(busyQuarantinePackages ?? []);
    if (busyQuarantinePackage) {
      next.add(busyQuarantinePackage);
    }
    return next;
  }, [busyQuarantinePackage, busyQuarantinePackages]);

  const isMutating =
    anyWriteInFlight || isCreatingSnapshot || busySnapshotId !== null || busyQuarantineSet.size > 0;

  // Clear rollback confirmation once an active rollback settles back to idle.
  React.useEffect(() => {
    if (prevBusySnapshotRef.current !== null && busySnapshotId === null) {
      setConfirmRollbackId(null);
    }
    prevBusySnapshotRef.current = busySnapshotId;
  }, [busySnapshotId]);

  // Manage focus entry, Tab focus trap, Escape precedence, and focus restoration.
  React.useEffect(() => {
    if (!open) {
      setConfirmRollbackId(null);
      return;
    }

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const drawerEl = drawerRef.current;
    if (drawerEl) {
      const focusables = drawerEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      const firstFocusable = focusables[0];
      if (firstFocusable) {
        firstFocusable.focus();
      } else {
        drawerEl.focus();
      }
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (confirmRollbackIdRef.current !== null) {
          event.preventDefault();
          setConfirmRollbackId(null);
          return;
        }
        event.preventDefault();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab' && drawerRef.current) {
        const focusables = Array.from(
          drawerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        );
        if (focusables.length === 0) {
          event.preventDefault();
          drawerRef.current.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !drawerRef.current.contains(active)) {
            event.preventDefault();
            last?.focus();
          }
        } else if (active === last || !drawerRef.current.contains(active)) {
          event.preventDefault();
          first?.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev?.isConnected) {
        prev.focus();
      }
    };
  }, [open]);

  const pluginByPkg = React.useMemo(() => {
    const map = new Map<string, PluginCompatibilityAssessment>();
    for (const plugin of plugins ?? []) {
      map.set(plugin.packageName, plugin);
    }
    return map;
  }, [plugins]);

  if (!open) {
    return null;
  }

  const upgradableQuarantinedCount = quarantined.filter((rec) =>
    Boolean(resolveQuarantineUpgradeVersion(pluginByPkg.get(rec.packageName), rec)),
  ).length;

  return (
    <div className="du-drawer-backdrop">
      <button
        type="button"
        className="du-drawer-scrim"
        tabIndex={-1}
        aria-label="关闭快照抽屉"
        onClick={onClose}
      />
      <dialog
        ref={drawerRef}
        open
        tabIndex={-1}
        aria-modal="true"
        className="du-drawer"
        aria-label="快照回滚与隔离恢复"
      >
        <div className="du-drawer-hd">
          <h3 className="du-drawer-title">快照回滚与隔离恢复</h3>
          <button type="button" className="du-btn du-btn--sm du-btn--ghost" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="du-drawer-body">
          {quarantined.length > 0 && (
            <section aria-label="已隔离插件恢复">
              <div className="du-dsec-title">
                <span>已隔离插件恢复（{quarantined.length}）</span>
                {upgradableQuarantinedCount > 0 && (
                  <span className="du-chip du-chip--ok">
                    <span className="du-chip-dot" aria-hidden="true" />
                    {upgradableQuarantinedCount} 个已有适配新版
                  </span>
                )}
              </div>

              <div className="du-plist">
                {quarantined.map((record, idx) => {
                  const isRecordBusy = busyQuarantineSet.has(record.packageName);
                  const isKept = keptQuarantined.has(record.packageName);
                  const upgradeVersion = resolveQuarantineUpgradeVersion(
                    pluginByPkg.get(record.packageName),
                    record,
                  );
                  const hasUpgrade = Boolean(upgradeVersion);

                  return (
                    <article key={`${record.packageName}-${idx}`} className="du-qcard">
                      <div className="du-phead">
                        <span className="du-pname">{record.packageName}</span>
                        <span className="du-pver">
                          {formatVersion(record.previousVersion)}
                          {upgradeVersion ? (
                            <>
                              {' → '}
                              <strong className="du-pver-next">
                                {formatVersion(upgradeVersion)}
                              </strong>
                            </>
                          ) : null}
                        </span>
                      </div>

                      <div className="du-pdesc">
                        {hasUpgrade
                          ? `检测到作者已发布 ${formatVersion(upgradeVersion ?? '')}，可升级并恢复启用（原配置已完整保留）。`
                          : `${localizePluginReason(record.reason)}（隔离目标 ${formatVersion(record.targetDshVersion)}）`}
                      </div>

                      <div className="du-status-acts" style={{ justifyContent: 'flex-end' }}>
                        {hasUpgrade ? (
                          <>
                            <button
                              type="button"
                              className="du-btn du-btn--sm du-btn--ghost"
                              disabled={isMutating}
                              onClick={() =>
                                setKeptQuarantined((prev) => {
                                  const next = new Set(prev);
                                  next.add(record.packageName);
                                  return next;
                                })
                              }
                            >
                              {isKept ? '已保持隔离' : '保持隔离'}
                            </button>
                            <button
                              type="button"
                              className="du-btn du-btn--sm du-btn--primary"
                              disabled={isMutating}
                              onClick={() =>
                                onRestoreQuarantined({
                                  packageNames: [record.packageName],
                                  upgradeBeforeRestore: true,
                                })
                              }
                            >
                              {isRecordBusy ? '恢复中…' : '升级并恢复启用'}
                            </button>
                          </>
                        ) : (
                          <>
                            {onCheckQuarantinedUpdates && (
                              <button
                                type="button"
                                className="du-btn du-btn--sm du-btn--ghost"
                                disabled={isMutating || isRefreshing}
                                onClick={() => onCheckQuarantinedUpdates(record)}
                              >
                                {isRefreshing ? '检查中…' : '检查新版'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="du-btn du-btn--sm"
                              disabled={isMutating}
                              onClick={() =>
                                onRestoreQuarantined({
                                  packageNames: [record.packageName],
                                  upgradeBeforeRestore: false,
                                })
                              }
                            >
                              {isRecordBusy ? '恢复中…' : '恢复启用'}
                            </button>
                          </>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          )}

          <section
            aria-label="历史快照列表"
            style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
          >
            <div className="du-dsec-title">
              <span>历史快照（{snapshots.length}）</span>
              <button
                type="button"
                className="du-btn du-btn--sm"
                disabled={isMutating}
                onClick={onCreateSnapshot}
              >
                {isCreatingSnapshot ? '创建中…' : '+ 手动快照'}
              </button>
            </div>

            {snapshots.length === 0 ? (
              <div className="du-empty">
                <span>暂无历史快照，点击上方「+ 手动快照」即可立即备份当前版本与配置。</span>
              </div>
            ) : (
              snapshots.map((snapshot, idx) => {
                const isCurrent = snapshot.snapshotId === activeSnapshotId;
                const isExpanded = expandedManifestId === snapshot.snapshotId;
                const isRollingBack = busySnapshotId === snapshot.snapshotId;
                const isConfirming = confirmRollbackId === snapshot.snapshotId || isRollingBack;

                return (
                  <article
                    key={`${snapshot.snapshotId}-${idx}`}
                    className={isCurrent ? 'du-snap-card du-snap-card--cur' : 'du-snap-card'}
                  >
                    <div className="du-snap-top">
                      <span className="du-snap-id">{snapshot.snapshotId}</span>
                      {isCurrent ? (
                        <span className="du-chip du-chip--info">本次升级前</span>
                      ) : (
                        <span className="du-chip du-chip--neutral">
                          {formatTriggerLabel(snapshot.trigger)}
                        </span>
                      )}
                      <span className="du-snap-time">{formatTimestamp(snapshot.createdAt)}</span>
                    </div>

                    <div className="du-tdesc">{localizeSnapshotNote(snapshot)}</div>

                    <div className="du-snap-acts">
                      <span className="du-pdesc">
                        DSH {formatVersion(snapshot.dshVersion)} · {snapshot.pluginCount} 个插件 ·{' '}
                        {formatSize(snapshot.totalSizeBytes)}
                      </span>
                      <div className="du-status-acts">
                        <button
                          type="button"
                          className="du-btn du-btn--sm du-btn--ghost"
                          aria-expanded={isExpanded}
                          onClick={() =>
                            setExpandedManifestId((prev) =>
                              prev === snapshot.snapshotId ? null : snapshot.snapshotId,
                            )
                          }
                        >
                          {isExpanded ? '收起清单' : '清单'}
                        </button>
                        <button
                          type="button"
                          className={
                            isCurrent ? 'du-btn du-btn--sm' : 'du-btn du-btn--sm du-btn--ghost'
                          }
                          disabled={isMutating}
                          onClick={() => setConfirmRollbackId(snapshot.snapshotId)}
                        >
                          回滚到此快照
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="du-hits-box">
                        <div className="du-pdesc">
                          已启用插件（{snapshot.enabledPlugins.length}）：
                          {snapshot.enabledPlugins.length > 0
                            ? snapshot.enabledPlugins.join('、')
                            : '无'}
                        </div>
                        {snapshot.files.map((file, fileIdx) => (
                          <div
                            key={`${file.relativePath}-${fileIdx}`}
                            className="du-hit-meta du-mono"
                          >
                            <span>{file.relativePath}</span>
                            <span>
                              {formatSize(file.sizeBytes)} · {file.sha256.slice(0, 10)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {isConfirming && (
                      <div className="du-confirm-box" role="alertdialog" aria-label="确认回滚快照">
                        <span>
                          确认回滚至 <code className="du-code">{snapshot.snapshotId}</code>（DSH{' '}
                          {formatVersion(snapshot.dshVersion)}）？回滚仅恢复 DSH
                          版本、插件版本与启停配置，绝不修改对话记录与本地工作区文件。
                        </span>
                        <div className="du-status-acts">
                          <button
                            type="button"
                            className="du-btn du-btn--sm du-btn--danger"
                            disabled={isMutating}
                            onClick={() => onRollback(snapshot.snapshotId)}
                          >
                            {isRollingBack ? '回滚中…' : '确认回滚'}
                          </button>
                          <button
                            type="button"
                            className="du-btn du-btn--sm"
                            disabled={isRollingBack}
                            onClick={() => setConfirmRollbackId(null)}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })
            )}
          </section>
        </div>

        <footer className="du-drawer-foot">
          回滚仅恢复 DSH 版本、插件版本与启停配置，绝不修改对话记录与本地工作区文件。
        </footer>
      </dialog>
    </div>
  );
}
