import type { RestoreQuarantinedResult } from '../core/contracts.js';
import type {
  DoctorReport,
  PreflightReport,
  RollbackResult,
  SnapshotManifest,
  UpgradeExecutionState,
  UpgradePlan,
} from '../core/types.js';

export const CLI_VERSION = '0.1.0' as const;

export function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function formatHelpText(): string {
  return [
    `dsh-update-helper v${CLI_VERSION} - DeepSeek Harness preflight guard & out-of-band rescue CLI`,
    '',
    'Usage:',
    '  dsh-update-helper <command> [options]',
    '',
    'Commands:',
    '  check [--target <ver>] [--profile <name>] [--channel <ch>] [--force-refresh] [--offline] [--json]',
    '      Run upgrade compatibility preflight check and host safety gates.',
    '  plan --target <ver> [--profile <name>] [--out <file>] [--no-snapshot] [--no-auto-rollback] [--json]',
    '      Generate a dry-run UpgradePlan based on preflight results.',
    '  apply --plan <file|planId> [--wait-pid <pid>] [--auto-rollback | --no-auto-rollback] [--json]',
    '      Execute a previously generated UpgradePlan with rollback protection.',
    '  rollback [snapshot-id] [--profile <name>] [--restore-host-binary] [--json]',
    '      Restore control-plane files (and optionally host binary) from a snapshot.',
    '  safe-mode [--profile <name>] [--json]',
    '      Snapshot current state and temporarily disable all non-essential plugins.',
    '  restore-quarantined [--profile <name>] [--all | <pkg>...] [--upgrade-first] [--json]',
    '      Restore quarantined plugin(s) to enabled state.',
    '  doctor [--profile <name>] [--fix] [--generate-rescue-scripts] [--json]',
    '      Diagnose locks, pending Desktop plans, .bak-* recovery files, and profile integrity.',
    '',
    'Global Options:',
    '  --json       Emit machine-readable JSON output.',
    '  -v, --version  Show CLI version.',
    '  -h, --help     Show this help message.',
    '',
    'Exit Codes:',
    '  0  Success / all plugins compatible',
    '  1  Runtime or validation error',
    '  2  Preflight found blocking plugin(s) or a hard host blocker',
    '  3  Concurrent lock held by another process or host exit wait timed out',
    '  4  Upgrade failed and automatic rollback succeeded',
    '  5  Upgrade failed and rollback also failed (manual recovery required)',
    '',
  ].join('\n');
}

export function formatPreflightReport(report: PreflightReport): string {
  const lines: string[] = [
    `Preflight Report (${report.reportId})`,
    `  Distribution : ${report.env.distribution} (${report.env.platform}/${report.env.arch})`,
    `  Profile      : ${report.env.activeProfile}`,
    `  DSH Version  : ${report.env.dshVersion} -> ${report.targetDshVersion}${report.isDowngrade ? ' (DOWNGRADE)' : ''}`,
    `  Node Runtime : ${report.env.nodeRuntime.version} (${report.env.nodeRuntime.source})`,
    `  Summary      : total=${report.counts.total}, blocking=${report.counts.blocking}, co-upgrade=${report.counts.coUpgradeAvailable}, unknown=${report.counts.unknown}, compatible=${report.counts.compatible}, quarantined=${report.counts.quarantined}`,
  ];

  if (report.catalogDegraded) {
    lines.push(
      '  Notice       : Community catalog offline/cache-degraded; local checks completed.',
    );
  }

  if (report.hostGates.length > 0) {
    lines.push('');
    lines.push('Host Safety Gates:');
    for (const gate of report.hostGates) {
      lines.push(`  [${gate.severity.toUpperCase()}] ${gate.code}: ${gate.title}`);
      lines.push(`    Detail     : ${gate.detail}`);
      lines.push(`    Remediation: ${gate.remediation}`);
    }
  }

  if (report.breakingChangesSummary.length > 0) {
    lines.push('');
    lines.push('Breaking Changes:');
    for (const item of report.breakingChangesSummary) {
      lines.push(`  - ${item}`);
    }
  }

  const noteworthy = report.plugins.filter((plugin) => plugin.risk !== 'compatible');
  if (noteworthy.length > 0) {
    lines.push('');
    lines.push('Plugins Requiring Attention:');
    for (const plugin of noteworthy) {
      const targetSuffix = plugin.coUpgradeCandidate
        ? ` -> ${plugin.coUpgradeCandidate.version} (${plugin.coUpgradeCandidate.source})`
        : '';
      lines.push(
        `  [${plugin.risk}] ${plugin.packageName}@${plugin.currentVersion}${targetSuffix} -> action: ${plugin.recommendedAction}`,
      );
      for (const reason of plugin.reasons) {
        lines.push(`    - ${reason}`);
      }
    }
  }

  lines.push('');
  if (report.hasHardHostBlocker) {
    lines.push(
      'Result: BLOCKED by hard host safety gate(s). Resolve blockers above before upgrading.',
    );
  } else if (report.counts.blocking > 0) {
    lines.push(
      `Result: BLOCKED by ${report.counts.blocking} incompatible plugin(s). Generate a plan with: dsh-update-helper plan --target ${report.targetDshVersion}`,
    );
  } else {
    lines.push('Result: READY. No blocking host gates or incompatible plugins detected.');
  }

  return `${lines.join('\n')}\n`;
}

export function formatUpgradePlan(plan: UpgradePlan, outPath?: string): string {
  const counts = {
    coUpgrade: 0,
    quarantine: 0,
    keep: 0,
    skipPinned: 0,
  };
  for (const action of plan.actions) {
    if (action.action === 'co-upgrade') counts.coUpgrade += 1;
    else if (action.action === 'quarantine') counts.quarantine += 1;
    else if (action.action === 'skip-pinned') counts.skipPinned += 1;
    else counts.keep += 1;
  }

  const lines: string[] = [
    `Upgrade Plan (${plan.planId})`,
    `  Report ID      : ${plan.reportId}`,
    `  Profile        : ${plan.profile}`,
    `  Track          : ${plan.track}`,
    `  Target         : ${plan.fromDshVersion} -> ${plan.targetDshVersion}${plan.isDowngrade ? ' (DOWNGRADE)' : ''}`,
    `  Snapshot       : ${plan.createSnapshot ? 'enabled' : 'disabled'}`,
    `  Auto-Rollback  : ${plan.autoRollback ? 'enabled' : 'disabled'}`,
    `  Plugin Actions : co-upgrade=${counts.coUpgrade}, quarantine=${counts.quarantine}, keep=${counts.keep}, skip-pinned=${counts.skipPinned}`,
  ];

  if (plan.actions.length > 0) {
    lines.push('');
    lines.push('Planned Actions:');
    for (const action of plan.actions) {
      const ver = action.targetVersion
        ? `${action.currentVersion} -> ${action.targetVersion}`
        : action.currentVersion;
      lines.push(`  - [${action.action}] ${action.packageName} (${ver})`);
    }
  }

  if (outPath) {
    lines.push('');
    lines.push(`Saved plan to: ${outPath}`);
    lines.push(`Apply with   : dsh-update-helper apply --plan "${outPath}"`);
  } else {
    lines.push('');
    lines.push(`Apply with   : dsh-update-helper apply --plan ${plan.planId}`);
  }

  return `${lines.join('\n')}\n`;
}

export function formatExecutionState(state: UpgradeExecutionState): string {
  const lines: string[] = [
    `Upgrade Execution (${state.executionId})`,
    `  Plan ID     : ${state.planId}`,
    `  Track       : ${state.track}`,
    `  Profile     : ${state.profile}`,
    `  Target      : ${state.fromDshVersion} -> ${state.targetDshVersion}`,
    `  Phase       : ${state.phase} (${state.progressPercent}%)`,
  ];

  if (state.snapshotId) {
    lines.push(`  Snapshot ID : ${state.snapshotId}`);
  }
  if (state.steps.length > 0) {
    lines.push('');
    lines.push('Steps:');
    for (const step of state.steps) {
      const summary = step.summary ? ` - ${step.summary}` : '';
      const err = step.error ? ` [error: ${step.error}]` : '';
      lines.push(`  [${step.status}] ${step.title}${summary}${err}`);
    }
  }
  if (state.failedPlugins && state.failedPlugins.length > 0) {
    lines.push(`  Failed Plugins: ${state.failedPlugins.join(', ')}`);
  }
  if (state.error) {
    lines.push(`  Error       : ${state.error}`);
  }

  return `${lines.join('\n')}\n`;
}

export function formatRollbackResult(result: RollbackResult): string {
  const lines: string[] = [
    `Rollback ${result.success ? 'SUCCEEDED' : 'FAILED'}`,
    `  Snapshot ID      : ${result.snapshotId}`,
    `  Profile          : ${result.profile}`,
    `  Restored DSH     : ${result.restoredDshVersion}`,
    `  Host Downgraded  : ${result.hostDowngraded ? 'yes' : 'no'}`,
    `  Restored Files   : ${result.restoredFiles.length}`,
    `  Restored Plugins : ${result.restoredPlugins.length}`,
  ];

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const warning of result.warnings) {
      lines.push(`  - ${warning}`);
    }
  }
  if (result.error) {
    lines.push(`  Error            : ${result.error}`);
  }

  return `${lines.join('\n')}\n`;
}

export function formatSafeModeResult(result: {
  readonly snapshot: SnapshotManifest;
  readonly disabledPlugins: readonly string[];
}): string {
  const lines: string[] = [
    'Safe Mode Enabled',
    `  Snapshot ID      : ${result.snapshot.snapshotId}`,
    `  Profile          : ${result.snapshot.profile}`,
    `  Disabled Plugins : ${result.disabledPlugins.length}`,
  ];

  for (const pkg of result.disabledPlugins) {
    lines.push(`    - ${pkg}`);
  }

  lines.push('');
  lines.push(
    `Restore previous state with: dsh-update-helper rollback ${result.snapshot.snapshotId} --profile ${result.snapshot.profile}`,
  );
  return `${lines.join('\n')}\n`;
}

export function formatRestoreQuarantinedResult(result: RestoreQuarantinedResult): string {
  const lines: string[] = [
    'Quarantine Restore Result',
    `  Restored : ${result.restored.length}`,
    `  Failed   : ${result.failed.length}`,
  ];

  for (const pkg of result.restored) {
    lines.push(`  [OK] ${pkg}`);
  }
  for (const item of result.failed) {
    lines.push(`  [FAILED] ${item.packageName}: ${item.error}`);
  }

  return `${lines.join('\n')}\n`;
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `Doctor Report (${report.profile}) - ${report.healthy ? 'HEALTHY' : 'ISSUES DETECTED'}`,
    `  Checked At      : ${report.checkedAt}`,
    `  Pending Plan    : ${report.pendingPlanPresent ? 'present' : 'none'}`,
    `  Stale Lock      : ${report.staleLockDetected ? 'detected' : 'none'}`,
    `  .bak-* Files    : ${report.detectedBakFiles.length}`,
  ];

  if (report.detectedBakFiles.length > 0) {
    for (const file of report.detectedBakFiles) {
      lines.push(`    - ${file}`);
    }
  }

  if (report.issues.length > 0) {
    lines.push('');
    lines.push('Issues:');
    for (const issue of report.issues) {
      const fixedLabel = issue.fixed ? ' [FIXED]' : issue.fixable ? ' [fixable]' : '';
      lines.push(
        `  [${issue.severity.toUpperCase()}] ${issue.code}${fixedLabel}: ${issue.message}`,
      );
      lines.push(`    Remediation: ${issue.remediation}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function formatManualRecoveryGuidance(options: {
  readonly dshHomeDir?: string;
  readonly profile?: string;
  readonly snapshotId?: string;
  readonly error?: string;
}): string {
  const home = options.dshHomeDir ?? '~/.dsh';
  const profileFlag = options.profile ? ` --profile ${options.profile}` : '';
  const snapshotArg = options.snapshotId ? ` ${options.snapshotId}` : '';

  const lines: string[] = [
    '!!! MANUAL RECOVERY REQUIRED (Exit Code 5) !!!',
    options.error
      ? `Cause: ${options.error}`
      : 'Cause: Upgrade failed and automatic rollback did not succeed.',
    '',
    'Follow these recovery steps:',
    `  1. Inspect locks and backup files: dsh-update-helper doctor${profileFlag} --fix`,
    `  2. Retry manual rollback from snapshot: dsh-update-helper rollback${snapshotArg}${profileFlag}`,
    `  3. Or boot DSH with third-party plugins disabled: dsh-update-helper safe-mode${profileFlag}`,
    `  4. Snapshot files are preserved under: ${home}/update-helper/snapshots/`,
    `  5. Offline rescue scripts are available in ${home}/update-helper/ (rescue.sh / rescue.command / rescue.bat).`,
  ];

  return `${lines.join('\n')}\n`;
}
