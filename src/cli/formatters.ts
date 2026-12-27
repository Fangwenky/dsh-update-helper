import type { RestoreQuarantinedResult } from '../core/contracts.js';
import type {
  DoctorReport,
  PreflightReport,
  RollbackResult,
  SnapshotManifest,
  UpgradeExecutionState,
  UpgradePlan,
} from '../core/types.js';

export const CLI_VERSION = '0.1.5' as const;

const ESC = '\u001b';
const BEL = '\u0007';
const CSI_C1 = '\u009b';
const ANSI_ESCAPE_RE = new RegExp(
  `(?:${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}[@-_]|${CSI_C1}[0-?]*[ -/]*[@-~])`,
  'g',
);
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of ASCII control chars (except \t) in single-line terminal values
const TERMINAL_CONTROL_RE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g;

/**
 * Strips ANSI escape sequences (CSI/OSC/C1) and ASCII control characters from dynamic text
 * before printing to a terminal, preventing log/terminal spoofing.
 */
export function stripTerminalControlChars(value: string): string {
  return value.replace(ANSI_ESCAPE_RE, '').replace(TERMINAL_CONTROL_RE, ' ');
}

function clean(value: string): string {
  return stripTerminalControlChars(value);
}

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
    `Preflight Report (${clean(report.reportId)})`,
    `  Distribution : ${clean(report.env.distribution)} (${clean(report.env.platform)}/${clean(report.env.arch)})`,
    `  Profile      : ${clean(report.env.activeProfile)}`,
    `  DSH Version  : ${clean(report.env.dshVersion)} -> ${clean(report.targetDshVersion)}${report.isDowngrade ? ' (DOWNGRADE)' : ''}`,
    `  Node Runtime : ${clean(report.env.nodeRuntime.version)} (${clean(report.env.nodeRuntime.source)})`,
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
      lines.push(
        `  [${clean(gate.severity).toUpperCase()}] ${clean(gate.code)}: ${clean(gate.title)}`,
      );
      lines.push(`    Detail     : ${clean(gate.detail)}`);
      lines.push(`    Remediation: ${clean(gate.remediation)}`);
    }
  }

  if (report.breakingChangesSummary.length > 0) {
    lines.push('');
    lines.push('Breaking Changes:');
    for (const item of report.breakingChangesSummary) {
      lines.push(`  - ${clean(item)}`);
    }
  }

  const noteworthy = report.plugins.filter((plugin) => plugin.risk !== 'compatible');
  if (noteworthy.length > 0) {
    lines.push('');
    lines.push('Plugins Requiring Attention:');
    for (const plugin of noteworthy) {
      const targetSuffix = plugin.coUpgradeCandidate
        ? ` -> ${clean(plugin.coUpgradeCandidate.version)} (${clean(plugin.coUpgradeCandidate.source)})`
        : '';
      lines.push(
        `  [${clean(plugin.risk)}] ${clean(plugin.packageName)}@${clean(plugin.currentVersion)}${targetSuffix} -> action: ${clean(plugin.recommendedAction)}`,
      );
      for (const reason of plugin.reasons) {
        lines.push(`    - ${clean(reason)}`);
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
      `Result: BLOCKED by ${report.counts.blocking} incompatible plugin(s). Generate a plan with: dsh-update-helper plan --target ${clean(report.targetDshVersion)}`,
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
    `Upgrade Plan (${clean(plan.planId)})`,
    `  Report ID      : ${clean(plan.reportId)}`,
    `  Profile        : ${clean(plan.profile)}`,
    `  Track          : ${clean(plan.track)}`,
    `  Target         : ${clean(plan.fromDshVersion)} -> ${clean(plan.targetDshVersion)}${plan.isDowngrade ? ' (DOWNGRADE)' : ''}`,
    `  Snapshot       : ${plan.createSnapshot ? 'enabled' : 'disabled'}`,
    `  Auto-Rollback  : ${plan.autoRollback ? 'enabled' : 'disabled'}`,
    `  Plugin Actions : co-upgrade=${counts.coUpgrade}, quarantine=${counts.quarantine}, keep=${counts.keep}, skip-pinned=${counts.skipPinned}`,
  ];

  if (plan.actions.length > 0) {
    lines.push('');
    lines.push('Planned Actions:');
    for (const action of plan.actions) {
      const ver = action.targetVersion
        ? `${clean(action.currentVersion)} -> ${clean(action.targetVersion)}`
        : clean(action.currentVersion);
      lines.push(`  - [${clean(action.action)}] ${clean(action.packageName)} (${ver})`);
    }
  }

  if (outPath) {
    lines.push('');
    lines.push(`Saved plan to: ${clean(outPath)}`);
    lines.push(`Apply with   : dsh-update-helper apply --plan "${clean(outPath)}"`);
  } else {
    lines.push('');
    lines.push(`Apply with   : dsh-update-helper apply --plan ${clean(plan.planId)}`);
  }

  return `${lines.join('\n')}\n`;
}

export function formatExecutionState(state: UpgradeExecutionState): string {
  const lines: string[] = [
    `Upgrade Execution (${clean(state.executionId)})`,
    `  Plan ID     : ${clean(state.planId)}`,
    `  Track       : ${clean(state.track)}`,
    `  Profile     : ${clean(state.profile)}`,
    `  Target      : ${clean(state.fromDshVersion)} -> ${clean(state.targetDshVersion)}`,
    `  Phase       : ${clean(state.phase)} (${state.progressPercent}%)`,
  ];

  if (state.snapshotId) {
    lines.push(`  Snapshot ID : ${clean(state.snapshotId)}`);
  }
  if (state.steps.length > 0) {
    lines.push('');
    lines.push('Steps:');
    for (const step of state.steps) {
      const summary = step.summary ? ` - ${clean(step.summary)}` : '';
      const err = step.error ? ` [error: ${clean(step.error)}]` : '';
      lines.push(`  [${clean(step.status)}] ${clean(step.title)}${summary}${err}`);
    }
  }
  if (state.failedPlugins && state.failedPlugins.length > 0) {
    lines.push(`  Failed Plugins: ${state.failedPlugins.map(clean).join(', ')}`);
  }
  if (state.error) {
    lines.push(`  Error       : ${clean(state.error)}`);
  }

  return `${lines.join('\n')}\n`;
}

export function formatRollbackResult(result: RollbackResult): string {
  const lines: string[] = [
    `Rollback ${result.success ? 'SUCCEEDED' : 'FAILED'}`,
    `  Snapshot ID      : ${clean(result.snapshotId)}`,
    `  Profile          : ${clean(result.profile)}`,
    `  Restored DSH     : ${clean(result.restoredDshVersion)}`,
    `  Host Downgraded  : ${result.hostDowngraded ? 'yes' : 'no'}`,
    `  Restored Files   : ${result.restoredFiles.length}`,
    `  Restored Plugins : ${result.restoredPlugins.length}`,
  ];

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const warning of result.warnings) {
      lines.push(`  - ${clean(warning)}`);
    }
  }
  if (result.error) {
    lines.push(`  Error            : ${clean(result.error)}`);
  }

  return `${lines.join('\n')}\n`;
}

export function formatSafeModeResult(result: {
  readonly snapshot: SnapshotManifest;
  readonly disabledPlugins: readonly string[];
}): string {
  const lines: string[] = [
    'Safe Mode Enabled',
    `  Snapshot ID      : ${clean(result.snapshot.snapshotId)}`,
    `  Profile          : ${clean(result.snapshot.profile)}`,
    `  Disabled Plugins : ${result.disabledPlugins.length}`,
  ];

  for (const pkg of result.disabledPlugins) {
    lines.push(`    - ${clean(pkg)}`);
  }

  lines.push('');
  lines.push(
    `Restore previous state with: dsh-update-helper rollback ${clean(result.snapshot.snapshotId)} --profile ${clean(result.snapshot.profile)}`,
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
    lines.push(`  [OK] ${clean(pkg)}`);
  }
  for (const item of result.failed) {
    lines.push(`  [FAILED] ${clean(item.packageName)}: ${clean(item.error)}`);
  }

  return `${lines.join('\n')}\n`;
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `Doctor Report (${clean(report.profile)}) - ${report.healthy ? 'HEALTHY' : 'ISSUES DETECTED'}`,
    `  Checked At      : ${clean(report.checkedAt)}`,
    `  Pending Plan    : ${report.pendingPlanPresent ? 'present' : 'none'}`,
    `  Stale Lock      : ${report.staleLockDetected ? 'detected' : 'none'}`,
    `  .bak-* Files    : ${report.detectedBakFiles.length}`,
  ];

  if (report.detectedBakFiles.length > 0) {
    for (const file of report.detectedBakFiles) {
      lines.push(`    - ${clean(file)}`);
    }
  }

  if (report.issues.length > 0) {
    lines.push('');
    lines.push('Issues:');
    for (const issue of report.issues) {
      const fixedLabel = issue.fixed ? ' [FIXED]' : issue.fixable ? ' [fixable]' : '';
      lines.push(
        `  [${clean(issue.severity).toUpperCase()}] ${clean(issue.code)}${fixedLabel}: ${clean(issue.message)}`,
      );
      lines.push(`    Remediation: ${clean(issue.remediation)}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function formatManualRecoveryGuidance(options: {
  readonly dshHomeDir?: string;
  readonly profile?: string;
  readonly snapshotId?: string;
  readonly error?: string;
  readonly exitCode?: number;
}): string {
  const home = clean(options.dshHomeDir ?? '~/.dsh');
  const profileFlag = options.profile ? ` --profile ${clean(options.profile)}` : '';
  const snapshotArg = options.snapshotId ? ` ${clean(options.snapshotId)}` : '';
  const codeSuffix = options.exitCode !== undefined ? ` (Exit Code ${options.exitCode})` : '';

  const lines: string[] = [
    `!!! MANUAL RECOVERY REQUIRED${codeSuffix} !!!`,
    options.error
      ? `Cause: ${clean(options.error)}`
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
