import React from 'react';
import type { QuarantineRestoreRequestDto } from '../../core/contracts.js';
import type { QuarantineRecord, SnapshotManifest, SnapshotTrigger } from '../../core/types.js';

export interface SnapshotDrawerProps {
  readonly open: boolean;
  readonly snapshots: readonly SnapshotManifest[];
  readonly quarantined: readonly QuarantineRecord[];
  readonly activeSnapshotId?: string;
  readonly isCreatingSnapshot?: boolean;
  readonly busySnapshotId?: string | null;
  readonly busyQuarantinePackage?: string | null;
  readonly onClose: () => void;
  readonly onCreateSnapshot: () => void;
  readonly onRollback: (snapshotId: string) => void;
  readonly onRestoreQuarantined: (input: QuarantineRestoreRequestDto) => void;
}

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
  activeSnapshotId,
  isCreatingSnapshot = false,
  busySnapshotId = null,
  busyQuarantinePackage = null,
  onClose,
  onCreateSnapshot,
  onRollback,
  onRestoreQuarantined,
}: SnapshotDrawerProps): React.ReactElement | null {
  const [expandedManifestId, setExpandedManifestId] = React.useState<string | null>(null);
  const [confirmRollbackId, setConfirmRollbackId] = React.useState<string | null>(null);
  const [keptQuarantined, setKeptQuarantined] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );

  React.useEffect(() => {
    if (!open) {
      setConfirmRollbackId(null);
      return;
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  const upgradableQuarantinedCount = quarantined.filter((rec) =>
    Boolean(rec.availableUpgradeVersion),
  ).length;

  return (
    <div className="du-drawer-backdrop">
      <button
        type="button"
        className="du-drawer-scrim"
        aria-label="关闭快照抽屉"
        onClick={onClose}
      />
      <dialog open className="du-drawer" aria-label="快照回滚与隔离恢复">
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
                {quarantined.map((record) => {
                  const isBusy = busyQuarantinePackage === record.packageName;
                  const isKept = keptQuarantined.has(record.packageName);
                  const hasUpgrade = Boolean(record.availableUpgradeVersion);

                  return (
                    <article key={record.packageName} className="du-qcard">
                      <div className="du-phead">
                        <span className="du-pname">{record.packageName}</span>
                        <span className="du-pver">
                          {formatVersion(record.previousVersion)}
                          {record.availableUpgradeVersion ? (
                            <>
                              {' → '}
                              <strong className="du-pver-next">
                                {formatVersion(record.availableUpgradeVersion)}
                              </strong>
                            </>
                          ) : null}
                        </span>
                      </div>

                      <div className="du-pdesc">
                        {hasUpgrade
                          ? `检测到作者已发布 ${formatVersion(record.availableUpgradeVersion ?? '')}，可升级并恢复启用（原配置已完整保留）。`
                          : `${record.reason}（隔离目标 ${formatVersion(record.targetDshVersion)}）`}
                      </div>

                      <div className="du-status-acts" style={{ justifyContent: 'flex-end' }}>
                        {hasUpgrade ? (
                          <>
                            <button
                              type="button"
                              className="du-btn du-btn--sm du-btn--ghost"
                              disabled={isBusy}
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
                              disabled={isBusy}
                              onClick={() =>
                                onRestoreQuarantined({
                                  packageNames: [record.packageName],
                                  upgradeBeforeRestore: true,
                                })
                              }
                            >
                              {isBusy ? '恢复中…' : '升级并恢复启用'}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="du-btn du-btn--sm"
                            disabled={isBusy}
                            onClick={() =>
                              onRestoreQuarantined({
                                packageNames: [record.packageName],
                                upgradeBeforeRestore: false,
                              })
                            }
                          >
                            {isBusy ? '恢复中…' : '恢复启用'}
                          </button>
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
                disabled={isCreatingSnapshot}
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
              snapshots.map((snapshot) => {
                const isCurrent = snapshot.snapshotId === activeSnapshotId;
                const isExpanded = expandedManifestId === snapshot.snapshotId;
                const isConfirming = confirmRollbackId === snapshot.snapshotId;
                const isRollingBack = busySnapshotId === snapshot.snapshotId;

                return (
                  <article
                    key={snapshot.snapshotId}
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

                    <div className="du-tdesc">
                      {snapshot.note ??
                        (snapshot.targetDshVersion
                          ? `升级 ${formatVersion(snapshot.dshVersion)} → ${formatVersion(snapshot.targetDshVersion)} 前自动创建`
                          : `${formatTriggerLabel(snapshot.trigger)}（DSH ${formatVersion(snapshot.dshVersion)}）`)}
                    </div>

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
                          disabled={isRollingBack}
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
                        {snapshot.files.map((file) => (
                          <div key={file.relativePath} className="du-hit-meta du-mono">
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
                            disabled={isRollingBack}
                            onClick={() => {
                              setConfirmRollbackId(null);
                              onRollback(snapshot.snapshotId);
                            }}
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
