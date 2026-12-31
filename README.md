# dsh-update-helper

English | [简体中文](./README_CN.md)

**Upgrade preflight guard, plugin compatibility radar, co-update orchestrator & out-of-band rollback rescue CLI for DeepSeek Harness (Desktop & Web/CLI).**

`dsh-update-helper` eliminates the anxiety of upgrading [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) by auditing host safety gates and installed plugins *before* any file is touched, orchestrating co-upgrades and config-preserving quarantine across both Electron Desktop and Web/CLI tracks, and providing a 100% offline emergency rescue CLI if an upgrade ever goes wrong.

---

## Why `dsh-update-helper`?

Upgrading a plugin-rich DeepSeek Harness installation can fail in subtle, hard-to-recover ways:

- **Silent breaking API changes (`0.2.x → 0.3.x → 0.4.0-alpha.1`)**: Plugins declaring `peerDependencies: { "@deepseek-ai/dsh": "*" }` bypass SemVer checks yet crash at boot on removed APIs such as `ctx.on(event, fn, true)`, `agentCarrier`, `@deepseek-ai/dsh-client-ui-rewind`, or dot-separated `remote.<service>` keys.
- **Lost plugins on failed upgrades (`#15803`)**: A mid-flight `pnpm`/`npm` failure (such as `ERR_PNPM_IGNORED_BUILDS` or a network timeout) can leave `package.json` and `pnpm-lock.yaml` half-mutated.
- **Windows install-dir data loss (`#16390`) & core package shadowing (`#13385`)**: Running inside a workspace nested in the DSH install directory or bundling a shadowed `@deepseek-ai/dsh-storage-domain` package can corrupt runtime state.
- **Code-signing boundaries on Electron Desktop**: Overwriting signed Electron Desktop binaries breaks OS signatures and auto-updaters, while active long connections (MCP/SSE/terminals) can stall restarts.
- **Dead-host recovery**: If a broken plugin prevents DSH from booting at all, an in-app Settings UI cannot help—you need an out-of-band CLI and double-click rescue scripts.

---

## Dual-Track Isolated Upgrade Architecture

`dsh-update-helper` automatically detects your DSH distribution (`electron-desktop`, `npm-global`, `pnpm-global`, `npx-ephemeral`, `git-source`) and routes upgrades through two strictly isolated transactional tracks:

- **Track A (Web / CLI — `npm-global` & `pnpm-global`)**: Takes a zero-secret control-plane snapshot (up to `512 KB` per standard file, `4 MiB` for `pnpm-lock.yaml`, `8 MiB` total), quarantines conflicting plugins without deleting user config, optionally waits for the parent host PID (`--wait-pid` + 500 ms Windows handle-settle buffer), co-upgrades compatible plugins transactionally, upgrades `@deepseek-ai/dsh`, and runs a 15–30 s health watchdog with automatic rollback on failure.
- **Track B (Electron Desktop)**: **Never touches signed Electron app binaries.** Creates the zero-secret control-plane snapshot, pre-quarantines conflicting plugins, writes `~/.dsh/update-helper/pending-plan.json`, reminds you to close active long connections, and bridges directly to Electron Desktop's `window.dshDesktop.updates` API so you can launch the official signed Desktop updater in one click from the panel with real-time download/install progress. On first boot of the new Desktop version, the plugin automatically resumes queued plugin co-upgrades and runs post-boot health verification.
- **Standalone Daily Plugin Updates (`v0.2.x`)**: Even when DeepSeek Harness itself is already up-to-date, `dsh-update-helper` automatically checks npm and GitHub for newer plugin releases compatible with your current DSH version (blocking incompatible releases that require a newer DSH), and executes single or batch safe plugin-only updates via `POST /dsh-update-helper/api/plugins/update` with **per-plugin fault isolation** (a single failed plugin never aborts or corrupts the rest of the batch and surfaces clear partial-success UX), mandatory pre-snapshots, deadlock-free automatic rollback on failure, and zero DSH host binary modification across Desktop, Web, and CLI.

```mermaid
flowchart TD
  Start["Preflight Audit (Tier 1 SemVer + Tier 2 Static AST/Regex + Tier 3 Catalog + 6 Host Gates)"]
  Plan["Generate Dry-Run UpgradePlan (planId + Explicit User Approval)"]
  Snap["Step 1: Atomic Zero-Secret Snapshot (SHA-256 Verified, <=4 MiB Lockfile / 8 MiB Cap)"]
  Quar["Step 2: Quarantine Blocking Plugins (Preserves cordis.yml & !!js Guards)"]

  TrackA["Track A: Web / CLI (npm-global / pnpm-global)"]
  WaitPid["Detached Supervisor (--wait-pid + 500ms Windows Handle Buffer)"]
  CoUpA["Step 3: Transactional Plugin Co-Upgrades (Anti-#15803 Restore)"]
  HostUpA["Step 4: Upgrade @deepseek-ai/dsh@target & Restart Host"]

  TrackB["Track B: Electron Desktop (Signed Binary Immutable)"]
  Pending["Write pending-plan.json & Launch Official Desktop Updater (dshDesktop.updates)"]
  FirstBoot["First Boot on Target Version Auto-Detects pending-plan.json"]
  CoUpB["Step 3: Resume Queued Plugin Co-Upgrades"]

  Watchdog["Step 5: Post-Upgrade Health Watchdog (PID + HTTP + pluginInventory)"]
  Commit["Committed: Clean State + Quarantined Restore List"]
  Rollback["Failed: Auto / One-Click Rollback to Verified Snapshot"]

  Start --> Plan --> Snap --> Quar
  Quar --> TrackA
  Quar --> TrackB
  TrackA --> WaitPid --> CoUpA --> HostUpA --> Watchdog
  TrackB --> Pending --> FirstBoot --> CoUpB --> Watchdog
  Watchdog -->|"Healthy"| Commit
  Watchdog -->|"Crash / Timeout / Failed Plugin"| Rollback
```

---

## UI Preview

Native dual-theme Settings panel (**`Settings → DSH 更新助手`** in the bottom-left Settings nav, or the **`更新助手`** tab under **`Settings → Plugins`** — powered by DSH `--dsw-alias-*` tokens) and main-chat preflight tool card (`tool.call.toolview`):

### Dual-Theme Update & Plugin Dashboard (Dark & Light)

| Dark Theme | Light Theme |
| --- | --- |
| ![Dark Mode Dashboard](https://cdn.jsdelivr.net/gh/Fangwenky/dsh-update-helper@main/docs/screenshots/01-dashboard-dark.png) | ![Light Mode Dashboard](https://cdn.jsdelivr.net/gh/Fangwenky/dsh-update-helper@main/docs/screenshots/02-dashboard-light.png) |
| *Native dark-theme dashboard displaying the detected Desktop release (`v0.3.2 → v0.4.0-alpha.1`), breaking API change count, snapshot entry point, filter tabs, and per-plugin compatibility badges.* | *Full light-theme parity driven strictly by `--dsw-alias-*` semantic design tokens with zero hardcoded colors.* |

### 4-Tier Preflight Compatibility & Static Scan

![4-Tier Preflight Compatibility & Static Scan](https://cdn.jsdelivr.net/gh/Fangwenky/dsh-update-helper@main/docs/screenshots/03-preflight-4tier-dark.png)

*Pre-upgrade safety plan surfacing host gates (`ACTIVE_LONG_CONNECTIONS`), release breaking-change summary, and 4-tier plugin classification—**Blocking** (with expandable static AST/regex file:line hits and migration links), **Co-Upgradeable**, **Unknown Risk**, and **Verified Compatible**—before any file is modified.*

### Desktop Handoff Progress & 436px Snapshot Drawer

![Desktop Handoff Progress & 436px Snapshot Drawer](https://cdn.jsdelivr.net/gh/Fangwenky/dsh-update-helper@main/docs/screenshots/04-snapshot-drawer-and-progress.png)

*Track B Electron Desktop step-by-step handoff (atomic snapshot → pre-quarantine → `pending-plan.json` first-boot resume → in-panel one-click official Desktop updater via `window.dshDesktop.updates` with live progress) alongside the 436px **Snapshot Rollback & Quarantine Restore** drawer listing quarantined plugins and zero-secret control-plane snapshots.*

### Main-Chat `update_helper_preflight` Tool Summary Card

![Main-Chat update_helper_preflight Tool Summary Card](https://cdn.jsdelivr.net/gh/Fangwenky/dsh-update-helper@main/docs/screenshots/05-chat-preflight-toolcard.png)

*Read-only `update_helper_preflight` invocation rendered inline in DeepSeek Harness chat via `tool.call.toolview`, summarizing 4-tier compatibility counts, static-scan hits, and a direct button to open the full preflight view in Settings.*

---

## Installation & Quick Start

### 1. Install as a DeepSeek Harness Plugin

```bash
# Install from npm (recommended — published via zero-token npm OIDC with Sigstore provenance)
dsh plugin add dsh-update-helper

# Or install the latest development build directly from GitHub
dsh plugin add github:Fangwenky/dsh-update-helper
```

Once enabled, open the native dual-theme panel in DeepSeek Harness via either entry point:

- **`Settings → DSH 更新助手`** (dedicated bottom-left Settings navigation entry)
- **`Settings → Plugins → 更新助手`** (embedded **`更新助手`** tab inside Plugins)

- Mounted natively via `settings.section` (`id: 'dsh-update-helper'`, `order: 120`, label `DSH 更新助手`), `settings.section.icon`, and `plugins.tab` (`order: 5`, label `更新助手`) using DSH `--dsw-alias-*` design tokens (zero hardcoded colors, full Light/Dark parity).
- Renders structured inline preflight summary cards in main chat via `tool.call.toolview` (`key: 'update_helper_preflight'`).

### 2. Install the Out-of-Band Emergency CLI

Install globally (or invoke via `npx`) so you can inspect, enter Safe Mode, or roll back even when DSH itself will not start:

```bash
# Global install
npm install -g dsh-update-helper

# Verify installation
dsh-update-helper --version
dsh-update-helper doctor
```

---

## Main-Chat Model Tools (7 Tools)

`dsh-update-helper` registers 7 canonical `update_helper_*` tools with a strict read/write safety boundary. AI agents **cannot** silently modify your host or plugins.

### Read-Only Tools (Zero Confirmation Required)

| Tool Name | Purpose |
| --- | --- |
| `update_helper_status` | Inspects detected DSH distribution/version, active profile, Node runtime, standalone daily plugin updates (`updatablePluginsCount` / `updatablePlugins`, even when DSH itself is already up-to-date), plugin summary, quarantined plugins, snapshots, and any pending Desktop handoff plan. |
| `update_helper_preflight` | Runs a read-only compatibility preflight against a target DSH version or release channel. Automatically renders the native **Preflight Summary Card** in chat (`tool.call.toolview`) with a direct jump to Settings. |
| `update_helper_explain_issue` | Explains why a specific plugin or breaking-change `ruleId` is flagged, returning source file/line hits, migration guidance, and sanitized `https://` upgrade guide links. |

### Write Tools (Approval-Gated, Fail-Closed)

| Tool Name | Safety Gate & Behavior |
| --- | --- |
| `update_helper_snapshot` | Creates a manual zero-secret control-plane snapshot (up to `512 KB` per standard file, `4 MiB` for `pnpm-lock.yaml`, `8 MiB` total). Strictly requires explicit host approval (`context.approved === true` or host approval hook). |
| `update_helper_apply_plan` | Executes a previously generated Dry-Run `UpgradePlan`. **Refuses execution if `planId` is missing/invalid or explicit user approval is absent.** |
| `update_helper_rollback` | Computes and displays a structured version + plugin diff against a target snapshot before requesting explicit user approval. **Hard-blocks `restoreHostBinary: true` on Electron Desktop.** |
| `update_helper_update_plugins` | Safely updates specific plugins (`plugins: string[]`) or batch-updates all compatible unpinned plugins (`all: true`) independently with per-plugin fault isolation and without touching DSH host binaries. Fail-closed: returns a structured confirmation preview (`fromVersion → toVersion`, skipped items, snapshot protection notice) until explicitly approved via host context (`context.approved === true`) or host approval hook, verifies current-DSH compatibility online, and auto-rolls back any failed plugin without aborting healthy ones. |

---

## Out-of-Band Emergency CLI Reference

All 7 commands respect `DSH_HOME` (default `~/.dsh`) and support `--json` for scripting and automation.

```bash
# 1. Run preflight compatibility audit (exits 0 if compatible, 2 if blocking issues exist)
dsh-update-helper check [--target <semver>] [--profile <name>] [--channel <latest|next|alpha|nightly|custom>] [--force-refresh] [--offline] [--json]

# 2. Generate a Dry-Run UpgradePlan JSON file without mutating the host
dsh-update-helper plan --target <semver> [--profile <name>] [--out <file>] [--no-snapshot] [--no-auto-rollback] [--json]

# 3. Apply a saved UpgradePlan (supports detached parent PID waiting & automatic rollback)
dsh-update-helper apply --plan <file|planId> [--wait-pid <pid>] [--auto-rollback | --no-auto-rollback] [--json]

# 4. Roll back control-plane files (and optionally npm/pnpm global CLI binary) to a verified snapshot
dsh-update-helper rollback [snapshot-id] [--profile <name>] [--restore-host-binary] [--json]

# 5. Emergency Safe Mode: snapshot first, then disable all non-core plugins (protects dsh-update-helper & @deepseek-ai/*)
dsh-update-helper safe-mode [--profile <name>] [--json]

# 6. Restore quarantined plugins (optionally upgrading to compatible versions first)
dsh-update-helper restore-quarantined [--profile <name>] (--all | <pkg...>) [--upgrade-first] [--json]

# 7. Diagnose stale locks, official fatal-recovery .bak-* files, YAML/JSON syntax & snapshot integrity
dsh-update-helper doctor [--profile <name>] [--fix] [--generate-rescue-scripts] [--json]
```

### Standard Exit Code Contract (`0–5`)

| Exit Code | Meaning |
| --- | --- |
| `0` | Success / all checked plugins compatible (or Desktop handoff ready). |
| `1` | Generic runtime, usage, or validation error. |
| `2` | Preflight detected `blocking` plugin(s) or a hard host safety gate blocker. |
| `3` | Concurrent transaction lock (`lock.json`) held by another live process, or `--wait-pid` timed out. |
| `4` | Upgrade failed and **automatic rollback succeeded** (host & control-plane restored). |
| `5` | Upgrade failed and **rollback also failed**; manual recovery instructions printed to `stderr`. |

### Double-Click Cross-Platform Rescue Scripts

Running `dsh-update-helper doctor --fix` or `dsh-update-helper doctor --generate-rescue-scripts` writes three owner-only rescue scripts inside `~/.dsh/update-helper/`:

- **Linux**: `~/.dsh/update-helper/rescue.sh`
- **macOS**: `~/.dsh/update-helper/rescue.command` (double-clickable in Finder)
- **Windows**: `%USERPROFILE%\.dsh\update-helper\rescue.bat` (double-clickable in Explorer, CRLF, safe for paths containing `!` or `%`)

Each script automatically locates a system `Node >= 20` runtime first, and if none is installed globally, falls back to the Node.js runtime (`24.22.3`) bundled inside DeepSeek Harness Desktop.

---

## Safety & Anti-Crash Guarantees

- **Zero-Secret Allowlist Snapshots (`512 KB` / `4 MiB` Lockfile / `8 MiB` Total Cap)**: `SnapshotStore` copies *only* 6 allowlisted control-plane files (`global-cordis.patch.yml`, `profile-package.json`, `profile-pnpm-lock.yaml`, `profile-cordis.patch.yml`, `profile-compatibility.json`, `profile-quarantine.json`), enforces hard caps of `512 KB` per standard control-plane file, up to `4 MiB` for `pnpm-lock.yaml`, and `8 MiB` total per snapshot with `0o700` / `0o600` permissions, computes SHA-256 checksums verified in-memory before rollback, retains the latest 10 snapshots, and **never** reads or copies `.env`, credentials, chat sessions, or user workspace files.
- **Signed Electron Binary Immutability & In-Panel Official Updater Bridge**: Desktop upgrades never invoke package managers against Electron binaries; instead, the panel bridges to Electron Desktop's `window.dshDesktop.updates` API for one-click official updater launch and real-time progress, while `rollback({ restoreHostBinary: true })` hard-rejects with `DESKTOP_HOST_BINARY_FORBIDDEN`.
- **Zero-Token npm OIDC Trusted Publishing & Sigstore Provenance**: Official npm releases are built and published from GitHub Actions on Node 24 LTS via least-privilege split-job workflows using npm OIDC Trusted Publishing (zero long-lived `NPM_TOKEN` secrets) with cryptographically verifiable Sigstore provenance attestations (`npm audit signatures`).
- **Zero `shell: true` & Strict Input Validation**: Every subprocess (`node`, `npm`, `pnpm`) runs via `execFile`/`spawn` with explicit argument arrays and zero Windows `.cmd`/`.bat` shims. All package names, SemVer versions, GitHub specs, profile/snapshot/plan identifiers, and containment paths are strictly validated against injection and path traversal.
- **Same-Origin & Anti-CSRF Host HTTP API**: All 12 routes under `/dsh-update-helper/api/*` (including `POST /dsh-update-helper/api/plugins/update` with `409 INCOMPATIBLE_PLUGIN_UPDATE` protection) declare `auth: 'required'`, enforce `Origin` / `Referer` / `Sec-Fetch-Site` same-origin validation, reject prototype pollution and oversized payloads, and sanitize host filesystem paths out of error responses.
- **Preserves `!!js` Anti-Double-Mount Guards & User Config**: Quarantine and safe-mode patches edit `cordis.patch.yml` via AST-preserving YAML serialization so existing comments and `!!js` guards (with `!e.disabled` ordered last to prevent Cordis getter recursion) remain intact, while user plugin settings in `cordis.yml` are never touched.
- **Upstream Anti-Crash Defenses**:
  - **`#15803` (Lost plugins on failed update)**: Captures exact pre-upgrade manifest bytes and atomically restores `package.json` + lockfile + offline sync on any non-zero exit.
  - **`#16390` (Windows workspace inside install dir)**: Raises a hard `WINDOWS_WORKSPACE_IN_INSTALL_DIR` blocker before any upgrade can proceed.
  - **`#13385` (Core package shadowing)**: Scans manifests and `node_modules` for shadowed `@deepseek-ai/dsh-*` core packages.
  - **Self-survival contract**: Zero native `.node` addons, wide `engines.dsh` (`>=0.2.1-rc.2 <0.5.0-0`), soft `ctx.inject` dependencies, `EventOptions` object listeners (`{ prepend: false }`), and cross-version `remote:` / `remote.` service probing for DSH `0.2.x` / `0.3.x` / `0.4.x`.

---

## Development

```bash
npm ci
npm run lint          # Biome lint (0 warnings)
npm run format:check  # Biome format verification
npm run typecheck     # Node + Client + Test TypeScript checks
npm test              # Unit + 5 cross-module E2E & runtime-compatibility integration suites
npm run build         # Compile host/CLI + wrap classic-script lib/client.js
npm run check:dist    # Manifest, classic-script, cordis.patch.yml & UI token gates
```

## License

[MIT](./LICENSE)
