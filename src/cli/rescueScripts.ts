import path from 'node:path';
import { resolveDshHomeDir, resolveUpdateHelperPaths } from '../core/paths.js';
import { atomicWriteFile } from '../core/security.js';
import { CONTROL_CHARS_RE, SecurityValidationError } from '../core/validators.js';

export const MIN_SYSTEM_NODE_MAJOR = 20 as const;
export const DSH_DESKTOP_BUNDLED_NODE_VERSION = '24.22.3' as const;

export interface RescueScriptTemplateOptions {
  readonly cliBinPath?: string;
  readonly defaultProfile?: string;
}

export interface GenerateRescueScriptsOptions extends RescueScriptTemplateOptions {
  readonly dshHomeDir?: string;
}

export interface GeneratedRescueScripts {
  readonly dshHomeDir: string;
  readonly paths: {
    readonly sh: string;
    readonly command: string;
    readonly bat: string;
  };
}

function sanitizeEmbeddedPath(rawPath: string | undefined, label: string): string {
  if (rawPath === undefined || rawPath.trim().length === 0) {
    return '';
  }
  if (CONTROL_CHARS_RE.test(rawPath) || rawPath.includes('\0')) {
    throw new SecurityValidationError(
      'INVALID_TARGET_PATH',
      `${label} contains forbidden control characters.`,
    );
  }
  return rawPath.trim();
}

function escapePosixSingleQuoted(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function escapeBatchValue(value: string): string {
  return value.replace(/["\r\n]/g, '');
}

/**
 * Builds the Linux out-of-band rescue script (`~/.dsh/update-helper/rescue.sh`).
 * Strictly prefers system Node >= 20 and falls back to DSH Desktop bundled Node 24.22.3.
 */
export function buildLinuxRescueScript(options: RescueScriptTemplateOptions = {}): string {
  const embeddedCliPath = escapePosixSingleQuoted(
    sanitizeEmbeddedPath(options.cliBinPath, 'cliBinPath'),
  );
  const embeddedProfile = escapePosixSingleQuoted(
    sanitizeEmbeddedPath(options.defaultProfile, 'defaultProfile'),
  );

  return [
    '#!/usr/bin/env bash',
    '# dsh-update-helper Linux out-of-band rescue script',
    `# Node discovery: system Node >= ${MIN_SYSTEM_NODE_MAJOR} first, fallback to DSH Desktop bundled Node ${DSH_DESKTOP_BUNDLED_NODE_VERSION}.`,
    'set -euo pipefail',
    '',
    'DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"',
    `EMBEDDED_CLI_BIN='${embeddedCliPath}'`,
    `DEFAULT_PROFILE='${embeddedProfile}'`,
    '',
    'is_node_ge_20() {',
    '  local bin="$1"',
    '  [ -x "$bin" ] || return 1',
    `  "$bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= ${MIN_SYSTEM_NODE_MAJOR} ? 0 : 1)' >/dev/null 2>&1`,
    '}',
    '',
    'find_node_bin() {',
    '  if command -v node >/dev/null 2>&1; then',
    '    local sys_node',
    '    sys_node="$(command -v node)"',
    '    if is_node_ge_20 "$sys_node"; then',
    '      printf "%s" "$sys_node"',
    '      return 0',
    '    fi',
    '  fi',
    '',
    `  # Fallback: locate DSH Desktop bundled Node (v${DSH_DESKTOP_BUNDLED_NODE_VERSION})`,
    '  local candidates=(',
    '    "${DSH_NODE_BIN:-}"',
    '    "/opt/DeepSeek Harness/resources/node/bin/node"',
    '    "/opt/DeepSeek Harness/resources/node/node"',
    `    "/opt/DeepSeek Harness/resources/node-${DSH_DESKTOP_BUNDLED_NODE_VERSION}/bin/node"`,
    '    "/opt/DeepSeek Harness/resources/app.asar.unpacked/node/bin/node"',
    '    "$HOME/.local/share/DeepSeek Harness/resources/node/bin/node"',
    '    "/usr/lib/deepseek-harness/resources/node/bin/node"',
    '  )',
    '  local candidate',
    '  for candidate in "${candidates[@]}"; do',
    '    if [ -n "$candidate" ] && is_node_ge_20 "$candidate"; then',
    '      printf "%s" "$candidate"',
    '      return 0',
    '    fi',
    '  done',
    '',
    '  return 1',
    '}',
    '',
    'find_cli_bin() {',
    '  if [ -n "${DSH_UPDATE_HELPER_CLI:-}" ] && [ -f "$DSH_UPDATE_HELPER_CLI" ]; then',
    '    printf "%s" "$DSH_UPDATE_HELPER_CLI"',
    '    return 0',
    '  fi',
    '  if [ -n "$EMBEDDED_CLI_BIN" ] && [ -f "$EMBEDDED_CLI_BIN" ]; then',
    '    printf "%s" "$EMBEDDED_CLI_BIN"',
    '    return 0',
    '  fi',
    '  local profile_dir',
    '  for profile_dir in "$DSH_HOME_DIR"/profiles/*; do',
    '    local candidate="$profile_dir/node_modules/dsh-update-helper/lib/cli/bin.js"',
    '    if [ -f "$candidate" ]; then',
    '      printf "%s" "$candidate"',
    '      return 0',
    '    fi',
    '  done',
    '  return 1',
    '}',
    '',
    'NODE_BIN="$(find_node_bin || true)"',
    'if [ -z "$NODE_BIN" ]; then',
    `  echo "[dsh-update-helper] ERROR: Could not find Node.js >= ${MIN_SYSTEM_NODE_MAJOR} or DSH Desktop bundled Node ${DSH_DESKTOP_BUNDLED_NODE_VERSION}." >&2`,
    '  exit 1',
    'fi',
    '',
    'CLI_BIN="$(find_cli_bin || true)"',
    'if [ -z "$CLI_BIN" ]; then',
    '  echo "[dsh-update-helper] ERROR: Could not locate dsh-update-helper CLI entrypoint." >&2',
    '  exit 1',
    'fi',
    '',
    'if [ "$#" -eq 0 ]; then',
    '  echo "DeepSeek Harness Out-of-Band Rescue Menu"',
    '  echo "  1) doctor    - Inspect locks, .bak-* files, and profile health"',
    '  echo "  2) safe-mode - Snapshot and disable third-party plugins"',
    '  echo "  3) rollback  - Restore latest snapshot"',
    '  read -r -p "Select action [1-3] (default 1): " choice',
    '  case "${choice:-1}" in',
    '    1) set -- doctor ;;',
    '    2) set -- safe-mode ;;',
    '    3) set -- rollback ;;',
    '    *) echo "Invalid selection." >&2; exit 1 ;;',
    '  esac',
    '  if [ -n "$DEFAULT_PROFILE" ]; then',
    '    set -- "$@" --profile "$DEFAULT_PROFILE"',
    '  fi',
    'fi',
    '',
    'exec "$NODE_BIN" "$CLI_BIN" "$@"',
    '',
  ].join('\n');
}

/**
 * Builds the macOS double-clickable rescue script (`~/.dsh/update-helper/rescue.command`).
 * Strictly prefers system Node >= 20 and falls back to DSH Desktop bundled Node 24.22.3.
 */
export function buildMacOsRescueScript(options: RescueScriptTemplateOptions = {}): string {
  const embeddedCliPath = escapePosixSingleQuoted(
    sanitizeEmbeddedPath(options.cliBinPath, 'cliBinPath'),
  );
  const embeddedProfile = escapePosixSingleQuoted(
    sanitizeEmbeddedPath(options.defaultProfile, 'defaultProfile'),
  );

  return [
    '#!/usr/bin/env bash',
    '# dsh-update-helper macOS out-of-band rescue script (.command)',
    `# Node discovery: system Node >= ${MIN_SYSTEM_NODE_MAJOR} first, fallback to DSH Desktop bundled Node ${DSH_DESKTOP_BUNDLED_NODE_VERSION}.`,
    'set -euo pipefail',
    '',
    'export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"',
    'DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"',
    `EMBEDDED_CLI_BIN='${embeddedCliPath}'`,
    `DEFAULT_PROFILE='${embeddedProfile}'`,
    '',
    'is_node_ge_20() {',
    '  local bin="$1"',
    '  [ -x "$bin" ] || return 1',
    `  "$bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= ${MIN_SYSTEM_NODE_MAJOR} ? 0 : 1)' >/dev/null 2>&1`,
    '}',
    '',
    'find_node_bin() {',
    '  if command -v node >/dev/null 2>&1; then',
    '    local sys_node',
    '    sys_node="$(command -v node)"',
    '    if is_node_ge_20 "$sys_node"; then',
    '      printf "%s" "$sys_node"',
    '      return 0',
    '    fi',
    '  fi',
    '',
    `  # Fallback: locate DSH Desktop.app bundled Node (v${DSH_DESKTOP_BUNDLED_NODE_VERSION})`,
    '  local candidates=(',
    '    "${DSH_NODE_BIN:-}"',
    '    "/Applications/DeepSeek Harness.app/Contents/Resources/node/bin/node"',
    '    "/Applications/DeepSeek Harness.app/Contents/Resources/node/node"',
    `    "/Applications/DeepSeek Harness.app/Contents/Resources/node-${DSH_DESKTOP_BUNDLED_NODE_VERSION}/bin/node"`,
    '    "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/node/bin/node"',
    '    "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/node/bin/node"',
    '    "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/node/bin/node"',
    '  )',
    '  local candidate',
    '  for candidate in "${candidates[@]}"; do',
    '    if [ -n "$candidate" ] && is_node_ge_20 "$candidate"; then',
    '      printf "%s" "$candidate"',
    '      return 0',
    '    fi',
    '  done',
    '',
    '  return 1',
    '}',
    '',
    'find_cli_bin() {',
    '  if [ -n "${DSH_UPDATE_HELPER_CLI:-}" ] && [ -f "$DSH_UPDATE_HELPER_CLI" ]; then',
    '    printf "%s" "$DSH_UPDATE_HELPER_CLI"',
    '    return 0',
    '  fi',
    '  if [ -n "$EMBEDDED_CLI_BIN" ] && [ -f "$EMBEDDED_CLI_BIN" ]; then',
    '    printf "%s" "$EMBEDDED_CLI_BIN"',
    '    return 0',
    '  fi',
    '  local profile_dir',
    '  for profile_dir in "$DSH_HOME_DIR"/profiles/*; do',
    '    local candidate="$profile_dir/node_modules/dsh-update-helper/lib/cli/bin.js"',
    '    if [ -f "$candidate" ]; then',
    '      printf "%s" "$candidate"',
    '      return 0',
    '    fi',
    '  done',
    '  return 1',
    '}',
    '',
    'NODE_BIN="$(find_node_bin || true)"',
    'if [ -z "$NODE_BIN" ]; then',
    `  echo "[dsh-update-helper] ERROR: Could not find Node.js >= ${MIN_SYSTEM_NODE_MAJOR} or DSH Desktop bundled Node ${DSH_DESKTOP_BUNDLED_NODE_VERSION}." >&2`,
    '  exit 1',
    'fi',
    '',
    'CLI_BIN="$(find_cli_bin || true)"',
    'if [ -z "$CLI_BIN" ]; then',
    '  echo "[dsh-update-helper] ERROR: Could not locate dsh-update-helper CLI entrypoint." >&2',
    '  exit 1',
    'fi',
    '',
    'if [ "$#" -eq 0 ]; then',
    '  echo "DeepSeek Harness macOS Rescue Utility"',
    '  echo "  1) doctor    - Diagnose locks, pending plan, and .bak-* files"',
    '  echo "  2) safe-mode - Snapshot and disable third-party plugins"',
    '  echo "  3) rollback  - Restore latest snapshot"',
    '  read -r -p "Select action [1-3] (default 1): " choice',
    '  case "${choice:-1}" in',
    '    1) set -- doctor ;;',
    '    2) set -- safe-mode ;;',
    '    3) set -- rollback ;;',
    '    *) echo "Invalid selection." >&2; exit 1 ;;',
    '  esac',
    '  if [ -n "$DEFAULT_PROFILE" ]; then',
    '    set -- "$@" --profile "$DEFAULT_PROFILE"',
    '  fi',
    'fi',
    '',
    'exec "$NODE_BIN" "$CLI_BIN" "$@"',
    '',
  ].join('\n');
}

/**
 * Builds the Windows out-of-band rescue batch script (`~/.dsh/update-helper/rescue.bat`).
 * Uses CRLF line endings, prefers system Node >= 20, and falls back to DSH Desktop bundled Node 24.22.3.
 */
export function buildWindowsRescueScript(options: RescueScriptTemplateOptions = {}): string {
  const embeddedCliPath = escapeBatchValue(sanitizeEmbeddedPath(options.cliBinPath, 'cliBinPath'));
  const embeddedProfile = escapeBatchValue(
    sanitizeEmbeddedPath(options.defaultProfile, 'defaultProfile'),
  );

  const lines = [
    '@echo off',
    'setlocal enabledelayedexpansion',
    'rem dsh-update-helper Windows out-of-band rescue script',
    `rem Node discovery: system Node >= ${MIN_SYSTEM_NODE_MAJOR} first, fallback to DSH Desktop bundled Node ${DSH_DESKTOP_BUNDLED_NODE_VERSION}.`,
    '',
    'if defined DSH_HOME (',
    '  set "DSH_HOME_DIR=%DSH_HOME%"',
    ') else (',
    '  set "DSH_HOME_DIR=%USERPROFILE%\\.dsh"',
    ')',
    `set "EMBEDDED_CLI_BIN=${embeddedCliPath}"`,
    `set "DEFAULT_PROFILE=${embeddedProfile}"`,
    'set "NODE_BIN="',
    '',
    'rem 1. Prefer system Node.js >= 20 on PATH',
    'for /f "delims=" %%N in (\'where node 2^>nul\') do (',
    '  if not defined NODE_BIN (',
    `    "%%N" -e "process.exit(Number(process.versions.node.split('.')[0]) >= ${MIN_SYSTEM_NODE_MAJOR} ? 0 : 1)" >nul 2>nul`,
    '    if not errorlevel 1 set "NODE_BIN=%%N"',
    '  )',
    ')',
    '',
    `rem 2. Fallback to DSH Desktop bundled Node.js (v${DSH_DESKTOP_BUNDLED_NODE_VERSION})`,
    'if not defined NODE_BIN if defined DSH_NODE_BIN if exist "%DSH_NODE_BIN%" set "NODE_BIN=%DSH_NODE_BIN%"',
    'if not defined NODE_BIN if exist "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\node\\node.exe" set "NODE_BIN=%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\node\\node.exe"',
    `if not defined NODE_BIN if exist "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\node-${DSH_DESKTOP_BUNDLED_NODE_VERSION}\\node.exe" set "NODE_BIN=%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\node-${DSH_DESKTOP_BUNDLED_NODE_VERSION}\\node.exe"`,
    'if not defined NODE_BIN if exist "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\app.asar.unpacked\\node\\node.exe" set "NODE_BIN=%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\app.asar.unpacked\\node\\node.exe"',
    'if not defined NODE_BIN if exist "%ProgramFiles%\\DeepSeek Harness\\resources\\node\\node.exe" set "NODE_BIN=%ProgramFiles%\\DeepSeek Harness\\resources\\node\\node.exe"',
    '',
    'if not defined NODE_BIN (',
    `  echo [dsh-update-helper] ERROR: Could not find Node.js ^>= ${MIN_SYSTEM_NODE_MAJOR} or DSH Desktop bundled Node ${DSH_DESKTOP_BUNDLED_NODE_VERSION}. 1>&2`,
    '  exit /b 1',
    ')',
    '',
    'set "CLI_BIN="',
    'if defined DSH_UPDATE_HELPER_CLI if exist "%DSH_UPDATE_HELPER_CLI%" set "CLI_BIN=%DSH_UPDATE_HELPER_CLI%"',
    'if not defined CLI_BIN if not "%EMBEDDED_CLI_BIN%"=="" if exist "%EMBEDDED_CLI_BIN%" set "CLI_BIN=%EMBEDDED_CLI_BIN%"',
    'if not defined CLI_BIN (',
    '  for /d %%P in ("%DSH_HOME_DIR%\\profiles\\*") do (',
    '    if not defined CLI_BIN if exist "%%~fP\\node_modules\\dsh-update-helper\\lib\\cli\\bin.js" set "CLI_BIN=%%~fP\\node_modules\\dsh-update-helper\\lib\\cli\\bin.js"',
    '  )',
    ')',
    '',
    'if not defined CLI_BIN (',
    '  echo [dsh-update-helper] ERROR: Could not locate dsh-update-helper CLI entrypoint. 1>&2',
    '  exit /b 1',
    ')',
    '',
    'if "%~1"=="" (',
    '  echo DeepSeek Harness Windows Rescue Utility',
    '  echo   1^) doctor    - Diagnose locks, pending plan, and .bak-* files',
    '  echo   2^) safe-mode - Snapshot and disable third-party plugins',
    '  echo   3^) rollback  - Restore latest snapshot',
    '  set /p "CHOICE=Select action [1-3] (default 1): "',
    '  if "!CHOICE!"=="" set "CHOICE=1"',
    '  if "!CHOICE!"=="1" set "RESCUE_CMD=doctor"',
    '  if "!CHOICE!"=="2" set "RESCUE_CMD=safe-mode"',
    '  if "!CHOICE!"=="3" set "RESCUE_CMD=rollback"',
    '  if not defined RESCUE_CMD (',
    '    echo Invalid selection. 1>&2',
    '    exit /b 1',
    '  )',
    '  if not "%DEFAULT_PROFILE%"=="" (',
    '    "%NODE_BIN%" "%CLI_BIN%" !RESCUE_CMD! --profile "%DEFAULT_PROFILE%"',
    '  ) else (',
    '    "%NODE_BIN%" "%CLI_BIN%" !RESCUE_CMD!',
    '  )',
    '  exit /b !ERRORLEVEL!',
    ')',
    '',
    '"%NODE_BIN%" "%CLI_BIN%" %*',
    'exit /b %ERRORLEVEL%',
    '',
  ];

  return lines.join('\r\n');
}

/**
 * Generates and atomically writes `rescue.sh`, `rescue.command`, and `rescue.bat`
 * under `<dshHomeDir>/update-helper/` with owner-only directory permissions (`0o700`).
 */
export async function generateRescueScripts(
  options: GenerateRescueScriptsOptions = {},
): Promise<GeneratedRescueScripts> {
  const dshHomeDir = resolveDshHomeDir(options.dshHomeDir);
  const { rescueScripts } = resolveUpdateHelperPaths(dshHomeDir);
  const resolvedCliBinPath = options.cliBinPath ? path.resolve(options.cliBinPath) : undefined;
  const templateOptions: RescueScriptTemplateOptions = {
    cliBinPath: resolvedCliBinPath,
    defaultProfile: options.defaultProfile,
  };

  await Promise.all([
    atomicWriteFile(rescueScripts.sh, buildLinuxRescueScript(templateOptions), {
      dirMode: 0o700,
      fileMode: 0o700,
    }),
    atomicWriteFile(rescueScripts.command, buildMacOsRescueScript(templateOptions), {
      dirMode: 0o700,
      fileMode: 0o700,
    }),
    atomicWriteFile(rescueScripts.bat, buildWindowsRescueScript(templateOptions), {
      dirMode: 0o700,
      fileMode: 0o600,
    }),
  ]);

  return {
    dshHomeDir,
    paths: rescueScripts,
  };
}
