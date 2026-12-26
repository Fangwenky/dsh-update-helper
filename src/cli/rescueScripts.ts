import path from 'node:path';
import { resolveDshHomeDir, resolveUpdateHelperPaths } from '../core/paths.js';
import { atomicWriteFile } from '../core/security.js';
import {
  CONTROL_CHARS_RE,
  SecurityValidationError,
  validateSafeIdentifier,
} from '../core/validators.js';

export const MIN_SYSTEM_NODE_MAJOR = 20 as const;
export const DSH_DESKTOP_BUNDLED_NODE_VERSION = '24.22.3' as const;

export interface RescueScriptTemplateOptions {
  readonly cliBinPath?: string;
  readonly defaultProfile?: string;
  readonly dshHomeDir?: string;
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

function validateEmbeddedPath(rawPath: string | undefined, label: string): string {
  if (rawPath === undefined) {
    return '';
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (CONTROL_CHARS_RE.test(rawPath) || rawPath.includes('\0') || rawPath.includes('"')) {
    throw new SecurityValidationError(
      'INVALID_TARGET_PATH',
      `${label} contains forbidden control characters or double quotes.`,
    );
  }
  return trimmed;
}

function validateOptionalDefaultProfile(rawProfile: string | undefined): string {
  if (rawProfile === undefined) {
    return '';
  }
  const trimmed = rawProfile.trim();
  if (trimmed.length === 0) {
    return '';
  }
  return validateSafeIdentifier(trimmed, 'defaultProfile');
}

function escapePosixSingleQuoted(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function escapeBatchLiteral(value: string): string {
  // Double quotes and control characters are already rejected by validateEmbeddedPath.
  // Escaping `%` -> `%%` prevents batch environment variable expansion in literal assignments.
  return value.replace(/%/g, '%%');
}

/**
 * Builds the Linux out-of-band rescue script (`~/.dsh/update-helper/rescue.sh`).
 * Strictly prefers system Node >= 20 and falls back to DSH Desktop bundled Node 24.22.3.
 */
export function buildLinuxRescueScript(options: RescueScriptTemplateOptions = {}): string {
  const embeddedCliPath = escapePosixSingleQuoted(
    validateEmbeddedPath(options.cliBinPath, 'cliBinPath'),
  );
  const embeddedDshHome = escapePosixSingleQuoted(
    validateEmbeddedPath(options.dshHomeDir, 'dshHomeDir'),
  );
  const embeddedProfile = escapePosixSingleQuoted(
    validateOptionalDefaultProfile(options.defaultProfile),
  );

  return [
    '#!/usr/bin/env bash',
    '# dsh-update-helper Linux out-of-band rescue script',
    `# Node discovery: system Node >= ${MIN_SYSTEM_NODE_MAJOR} first, fallback to DSH Desktop bundled Node ${DSH_DESKTOP_BUNDLED_NODE_VERSION}.`,
    'set -euo pipefail',
    '',
    'SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"',
    'DERIVED_DSH_HOME="$(cd "$SCRIPT_DIR/.." && pwd)"',
    `EMBEDDED_DSH_HOME='${embeddedDshHome}'`,
    'DSH_HOME_DIR="${DSH_HOME:-${EMBEDDED_DSH_HOME:-${DERIVED_DSH_HOME:-$HOME/.dsh}}}"',
    `EMBEDDED_CLI_BIN='${embeddedCliPath}'`,
    `DEFAULT_PROFILE='${embeddedProfile}'`,
    '',
    'is_node_ge_20() {',
    '  local bin="$1"',
    '  [ -f "$bin" ] && [ -x "$bin" ] || return 1',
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
    validateEmbeddedPath(options.cliBinPath, 'cliBinPath'),
  );
  const embeddedDshHome = escapePosixSingleQuoted(
    validateEmbeddedPath(options.dshHomeDir, 'dshHomeDir'),
  );
  const embeddedProfile = escapePosixSingleQuoted(
    validateOptionalDefaultProfile(options.defaultProfile),
  );

  return [
    '#!/usr/bin/env bash',
    '# dsh-update-helper macOS out-of-band rescue script (.command)',
    `# Node discovery: system Node >= ${MIN_SYSTEM_NODE_MAJOR} first, fallback to DSH Desktop bundled Node ${DSH_DESKTOP_BUNDLED_NODE_VERSION}.`,
    'set -euo pipefail',
    '',
    'export PATH="/opt/homebrew/bin:/usr/local/bin:${PATH:-}"',
    'SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"',
    'DERIVED_DSH_HOME="$(cd "$SCRIPT_DIR/.." && pwd)"',
    `EMBEDDED_DSH_HOME='${embeddedDshHome}'`,
    'DSH_HOME_DIR="${DSH_HOME:-${EMBEDDED_DSH_HOME:-${DERIVED_DSH_HOME:-$HOME/.dsh}}}"',
    `EMBEDDED_CLI_BIN='${embeddedCliPath}'`,
    `DEFAULT_PROFILE='${embeddedProfile}'`,
    '',
    'is_node_ge_20() {',
    '  local bin="$1"',
    '  [ -f "$bin" ] && [ -x "$bin" ] || return 1',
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
    '    *) echo "Invalid selection." >&2; read -r -p "Press Enter to close..." _ || true; exit 1 ;;',
    '  esac',
    '  if [ -n "$DEFAULT_PROFILE" ]; then',
    '    set -- "$@" --profile "$DEFAULT_PROFILE"',
    '  fi',
    '  set +e',
    '  "$NODE_BIN" "$CLI_BIN" "$@"',
    '  STATUS=$?',
    '  set -e',
    '  echo ""',
    '  read -r -p "Press Enter to close..." _ || true',
    '  exit "$STATUS"',
    'fi',
    '',
    'exec "$NODE_BIN" "$CLI_BIN" "$@"',
    '',
  ].join('\n');
}

/**
 * Builds the Windows out-of-band rescue batch script (`~/.dsh/update-helper/rescue.bat`).
 * Uses CRLF line endings, avoids `enabledelayedexpansion` (safe for NTFS paths with `!`),
 * escapes `%` literals, prefers `where node.exe` >= 20, and validates Desktop bundled Node >= 20.
 */
export function buildWindowsRescueScript(options: RescueScriptTemplateOptions = {}): string {
  const embeddedCliPath = escapeBatchLiteral(
    validateEmbeddedPath(options.cliBinPath, 'cliBinPath'),
  );
  const embeddedDshHome = escapeBatchLiteral(
    validateEmbeddedPath(options.dshHomeDir, 'dshHomeDir'),
  );
  const embeddedProfile = escapeBatchLiteral(
    validateOptionalDefaultProfile(options.defaultProfile),
  );

  const lines = [
    '@echo off',
    'setlocal',
    'rem dsh-update-helper Windows out-of-band rescue script',
    `rem Node discovery: system node.exe >= ${MIN_SYSTEM_NODE_MAJOR} first, fallback to DSH Desktop bundled Node ${DSH_DESKTOP_BUNDLED_NODE_VERSION}.`,
    '',
    'set "NODE_BIN="',
    'set "CLI_BIN="',
    'set "RESCUE_CMD="',
    'set "DSH_HOME_DIR="',
    `set "EMBEDDED_DSH_HOME=${embeddedDshHome}"`,
    `set "EMBEDDED_CLI_BIN=${embeddedCliPath}"`,
    `set "DEFAULT_PROFILE=${embeddedProfile}"`,
    '',
    'if defined DSH_HOME set "DSH_HOME_DIR=%DSH_HOME%"',
    'if not defined DSH_HOME_DIR if defined EMBEDDED_DSH_HOME set "DSH_HOME_DIR=%EMBEDDED_DSH_HOME%"',
    'if not defined DSH_HOME_DIR for %%I in ("%~dp0..") do set "DSH_HOME_DIR=%%~fI"',
    'if not defined DSH_HOME_DIR set "DSH_HOME_DIR=%USERPROFILE%\\.dsh"',
    '',
    'rem 1. Prefer system node.exe >= 20 on PATH (avoid .cmd/.bat shims)',
    'for /f "delims=" %%N in (\'where node.exe 2^>nul\') do call :check_node "%%N"',
    '',
    `rem 2. Fallback to DSH Desktop bundled Node.js (v${DSH_DESKTOP_BUNDLED_NODE_VERSION}) with >= ${MIN_SYSTEM_NODE_MAJOR} check`,
    'if not defined NODE_BIN if defined DSH_NODE_BIN call :check_node "%DSH_NODE_BIN%"',
    'if not defined NODE_BIN call :check_node "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\node\\node.exe"',
    `if not defined NODE_BIN call :check_node "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\node-${DSH_DESKTOP_BUNDLED_NODE_VERSION}\\node.exe"`,
    'if not defined NODE_BIN call :check_node "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\app.asar.unpacked\\node\\node.exe"',
    'if not defined NODE_BIN call :check_node "%ProgramFiles%\\DeepSeek Harness\\resources\\node\\node.exe"',
    '',
    'if not defined NODE_BIN goto :no_node',
    '',
    'if defined DSH_UPDATE_HELPER_CLI if exist "%DSH_UPDATE_HELPER_CLI%" if not exist "%DSH_UPDATE_HELPER_CLI%\\*" set "CLI_BIN=%DSH_UPDATE_HELPER_CLI%"',
    'if not defined CLI_BIN if defined EMBEDDED_CLI_BIN if exist "%EMBEDDED_CLI_BIN%" if not exist "%EMBEDDED_CLI_BIN%\\*" set "CLI_BIN=%EMBEDDED_CLI_BIN%"',
    'if not defined CLI_BIN for /d %%P in ("%DSH_HOME_DIR%\\profiles\\*") do call :check_cli "%%~fP\\node_modules\\dsh-update-helper\\lib\\cli\\bin.js"',
    '',
    'if not defined CLI_BIN goto :no_cli',
    '',
    'if "%~1"=="" goto :interactive_menu',
    '"%NODE_BIN%" "%CLI_BIN%" %*',
    'exit /b %ERRORLEVEL%',
    '',
    ':interactive_menu',
    'set "RESCUE_CMD="',
    'set "CHOICE="',
    'echo DeepSeek Harness Windows Rescue Utility',
    'echo   1^) doctor    - Diagnose locks, pending plan, and .bak-* files',
    'echo   2^) safe-mode - Snapshot and disable third-party plugins',
    'echo   3^) rollback  - Restore latest snapshot',
    'set /p "CHOICE=Select action [1-3] (default 1): "',
    'if not defined CHOICE set "CHOICE=1"',
    'set "CHOICE=%CHOICE:"=%"',
    'if "%CHOICE%"=="1" set "RESCUE_CMD=doctor"',
    'if "%CHOICE%"=="2" set "RESCUE_CMD=safe-mode"',
    'if "%CHOICE%"=="3" set "RESCUE_CMD=rollback"',
    'if not defined RESCUE_CMD goto :invalid_choice',
    'if defined DEFAULT_PROFILE goto :run_interactive_profile',
    '"%NODE_BIN%" "%CLI_BIN%" %RESCUE_CMD%',
    'goto :interactive_done',
    '',
    ':run_interactive_profile',
    '"%NODE_BIN%" "%CLI_BIN%" %RESCUE_CMD% --profile "%DEFAULT_PROFILE%"',
    'goto :interactive_done',
    '',
    ':invalid_choice',
    'echo Invalid selection. 1>&2',
    'pause',
    'exit /b 1',
    '',
    ':interactive_done',
    'set "EXIT_CODE=%ERRORLEVEL%"',
    'echo.',
    'pause',
    'exit /b %EXIT_CODE%',
    '',
    ':no_node',
    `echo [dsh-update-helper] ERROR: Could not find Node.js ^>= ${MIN_SYSTEM_NODE_MAJOR} or DSH Desktop bundled Node ${DSH_DESKTOP_BUNDLED_NODE_VERSION}. 1>&2`,
    'exit /b 1',
    '',
    ':no_cli',
    'echo [dsh-update-helper] ERROR: Could not locate dsh-update-helper CLI entrypoint. 1>&2',
    'exit /b 1',
    '',
    ':check_node',
    'if defined NODE_BIN goto :eof',
    'if "%~1"=="" goto :eof',
    'if not exist "%~1" goto :eof',
    'if exist "%~1\\*" goto :eof',
    `"%~1" -e "process.exit(Number(process.versions.node.split('.')[0]) >= ${MIN_SYSTEM_NODE_MAJOR} ? 0 : 1)" >nul 2>nul`,
    'if errorlevel 1 goto :eof',
    'set "NODE_BIN=%~1"',
    'goto :eof',
    '',
    ':check_cli',
    'if defined CLI_BIN goto :eof',
    'if "%~1"=="" goto :eof',
    'if not exist "%~1" goto :eof',
    'if exist "%~1\\*" goto :eof',
    'set "CLI_BIN=%~1"',
    'goto :eof',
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
    dshHomeDir: options.dshHomeDir ? dshHomeDir : undefined,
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
