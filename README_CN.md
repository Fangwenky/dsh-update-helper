# dsh-update-helper

[English](./README.md) | 简体中文

**DeepSeek Harness（DSH）安全升级安检官、插件兼容性预警雷达、协同升级编排器与局外原子回滚急救 CLI（全面适配 Desktop 与 Web/CLI 双端）。**

`dsh-update-helper` 致力于消除升级 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 时「怕弄坏插件、怕升级失败回不去」的焦虑：在改动任何文件之前先完成主机安检与 4 级插件兼容性体检，按 Electron Desktop / Web CLI 双轨隔离执行快照、保配置隔离与协同升级，并提供 100% 离线的局外急救 CLI 与双击救援脚本。

---

## 核心解决的痛点

插件丰富的 DeepSeek Harness 环境在跨版本升级时常见以下高危痛点：

- **隐蔽的破坏性 API 变更（`0.2.x → 0.3.x → 0.4.0-alpha.1`）**：不少插件把 `peerDependencies` 写成 `"*"` 从而绕过 SemVer 检查，但在新版本启动时因调用已移除 API（如 `ctx.on(event, fn, true)`、`agentCarrier`、`@deepseek-ai/dsh-client-ui-rewind` 或点号分隔的 `remote.<service>`）直接崩溃。
- **插件更新失败导致旧包凭空消失（`#15803`）**：`pnpm`/`npm` 升级途中遇到 `ERR_PNPM_IGNORED_BUILDS` 或网络超时退出时，容易把 `package.json` 与 `pnpm-lock.yaml` 留在半损坏状态。
- **Windows 安装目录工作区误删风险（`#16390`）与核心包遮蔽（`#13385`）**：当用户工作区位于 DSH 安装目录内，或插件私自打包遮蔽 `@deepseek-ai/dsh-storage-domain` 等核心包时，升级可能引发灾难性故障。
- **Electron Desktop 代码签名边界**：强行用包管理器覆写已签名的 Electron 应用二进制会破坏系统签名与官方自动更新器；同时活跃长连接（MCP/SSE/终端会话）会阻塞桌面重启。
- **宿主彻底起不来时的局外自救**：一旦冲突插件导致 DSH 无法启动，应用内设置页本身也无法打开，必须依赖独立于宿主的局外 CLI 与双击急救脚本。

---

## Desktop + Web/CLI 双轨隔离升级架构

`dsh-update-helper` 会自动识别当前 DSH 发行形态（`electron-desktop`、`npm-global`、`pnpm-global`、`npx-ephemeral`、`git-source`），并将升级路由到两条严格隔离的事务轨道：

- **轨道 A（Web / CLI — `npm-global` 与 `pnpm-global`）**：创建零密钥控制面原子快照（常规文件单文件上限 `512 KB`，`pnpm-lock.yaml` 上限 `4 MiB`，单份快照总上限 `8 MiB`）→ 隔离冲突插件（完整保留用户 `cordis.yml` 配置）→ 脱离父进程等待宿主释放句柄（`--wait-pid` + Windows 500 ms `.node` 句柄释放缓冲）→ 事务性协同更新适配插件 → 升级 `@deepseek-ai/dsh` → 启动 15–30 秒健康看门狗，异常即自动回滚。
- **轨道 B（Electron Desktop）**：**绝对不修改已签名的 Electron 应用本体二进制。**先完成零密钥控制面快照与冲突插件预隔离，写入 `~/.dsh/update-helper/pending-plan.json`，提醒关闭长连接后通过 Electron Desktop 官方 `window.dshDesktop.updates` 桥接能力在面板内**一键拉起官方签名更新器并实时展示下载/安装进度**；新版 Desktop 首次启动时，插件自动检测到 `pending-plan.json` 并续跑待协同升级插件与健康自检。
- **日常独立插件更新（`v0.2.x`）**：即使 DeepSeek Harness 本体已是最新版本，也会自动并发检测全部 npm / GitHub 插件面向当前 DSH 版本的兼容更新（自动拦截需更高 DSH 版本的不兼容新版），并通过 `POST /dsh-update-helper/api/plugins/update` 支持单个与一键批量「安全更新插件」——批量更新具备**单插件故障隔离**能力（单个插件失败不会中断或连累同批其余健康插件，清晰呈现部分成功状态），且每次更新均带强制前置快照、失败免死锁自动回滚与零 DSH 本体二进制修改（Desktop / Web / CLI 行为完全一致）。

```mermaid
flowchart TD
  Start["更新前体检 (Tier 1 精确 SemVer + Tier 2 静态扫描 + Tier 3 生态缓存 + 6 项主机安检)"]
  Plan["生成 Dry-Run 升级计划 UpgradePlan (绑定 planId + 显式用户审批)"]
  Snap["Step 1: 创建零密钥控制面快照 (SHA-256 校验, Lockfile <=4 MiB / 总上限 8 MiB)"]
  Quar["Step 2: 临时隔离阻塞插件 (保留 cordis.yml 与 !!js 防双挂载守卫)"]

  TrackA["轨道 A: Web / CLI (npm-global / pnpm-global)"]
  WaitPid["脱离父进程 Supervisor (--wait-pid + Windows 500ms 句柄缓冲)"]
  CoUpA["Step 3: 事务性协同升级适配插件 (防 #15803 自动还原)"]
  HostUpA["Step 4: 升级 @deepseek-ai/dsh@target 并拉起新宿主"]

  TrackB["轨道 B: Electron Desktop (签名二进制不可变)"]
  Pending["写入 pending-plan.json 并通过 dshDesktop.updates 拉起官方更新器"]
  FirstBoot["新版 Desktop 首启自动识别 pending-plan.json"]
  CoUpB["Step 3: 自动续跑队列中的插件协同升级"]

  Watchdog["Step 5: 首启健康看门狗 (进程存活 + HTTP 探活 + pluginInventory 校验)"]
  Commit["升级提交完成: 输出待恢复隔离插件清单"]
  Rollback["异常触发: 自动或一键回滚至已校验快照"]

  Start --> Plan --> Snap --> Quar
  Quar --> TrackA
  Quar --> TrackB
  TrackA --> WaitPid --> CoUpA --> HostUpA --> Watchdog
  TrackB --> Pending --> FirstBoot --> CoUpB --> Watchdog
  Watchdog -->|"全绿健康"| Commit
  Watchdog -->|"崩溃 / 超时 / 插件加载失败"| Rollback
```

---

## 界面预览

原生双主题设置面板（设置页左下角 **`设置 → DSH 更新助手`** 独立导航，或 **`设置 → 插件 → 更新助手`** 标签页，100% 消费 DSH `--dsw-alias-*` 语义变量）与主对话体检摘要卡（`tool.call.toolview`）：

### 双主题更新与插件管理面板（暗色 / 亮色）

| 暗色主题（Dark） | 亮色主题（Light） |
| --- | --- |
| ![暗色主题更新与插件管理面板](https://cdn.jsdelivr.net/gh/Fangwenky/dsh-update-helper@main/docs/screenshots/01-dashboard-dark.png) | ![亮色主题更新与插件管理面板](https://cdn.jsdelivr.net/gh/Fangwenky/dsh-update-helper@main/docs/screenshots/02-dashboard-light.png) |
| *原生暗色面板：展示当前检测到的 Desktop 升级版本（`v0.3.2 → v0.4.0-alpha.1`）、破坏性 API 变更数量、历史快照入口、状态筛选栏及各插件兼容性徽标。* | *完整亮色主题适配：全部颜色均严格来自 DSH `--dsw-alias-*` 主题变量，零硬编码色值。* |

### 四级更新前兼容性体检与静态源码扫描

![四级更新前兼容性体检与静态源码扫描](https://cdn.jsdelivr.net/gh/Fangwenky/dsh-update-helper@main/docs/screenshots/03-preflight-4tier-dark.png)

*更新前安全升级方案视图：在修改任何文件前集中呈现主机安检门禁（如 `ACTIVE_LONG_CONNECTIONS`）、目标版本破坏性变更摘要与 4 级插件分类——**明确不兼容**（支持展开查看静态扫描源码文件/行号命中与迁移指南）、**有新版可协同升级**、**未知风险**与**已验证兼容**。*

### Desktop 交接进度与 436px 快照回滚/隔离恢复抽屉

![Desktop 交接进度与 436px 快照回滚抽屉](https://cdn.jsdelivr.net/gh/Fangwenky/dsh-update-helper@main/docs/screenshots/04-snapshot-drawer-and-progress.png)

*轨道 B Electron Desktop 分步交接进度（原子快照 → 冲突预隔离 → 写入 `pending-plan.json` 待新版首启续跑 → 通过 `window.dshDesktop.updates` 在面板内一键拉起官方签名更新器并展示实时进度），右侧叠加 436px **快照回滚与隔离恢复**抽屉，支持一键恢复已隔离插件及查看/回滚零密钥控制面快照。*

### 主对话 `update_helper_preflight` 工具体检摘要卡

![主对话 update_helper_preflight 工具体检摘要卡](https://cdn.jsdelivr.net/gh/Fangwenky/dsh-update-helper@main/docs/screenshots/05-chat-preflight-toolcard.png)

*在主对话中调用只读工具 `update_helper_preflight` 后通过 `tool.call.toolview` 原生渲染的结构化体检摘要卡，直观展示四级兼容计数、静态扫描风险命中详情，并提供一键直达设置页完整体检方案的入口。*

---

## 安装与快速上手

### 1. 作为 DeepSeek Harness 插件安装

```bash
# 从 npm 官方源安装（推荐 —— 零 NPM_TOKEN 的 OIDC 可信发布，附带 Sigstore provenance 溯源证明）
dsh plugin add dsh-update-helper

# 或直接从 GitHub 安装最新开发版
dsh plugin add github:Fangwenky/dsh-update-helper
```

启用后，可通过以下任意入口在 DeepSeek Harness 中打开原生双主题管理面板：

- **`设置 → DSH 更新助手`**（设置页左下角独立导航入口）
- **`设置 → 插件 → 更新助手`**（插件页内的「更新助手」标签页）

- 通过官方 `settings.section`（`id: 'dsh-update-helper'`、`order: 120`、导航标题「DSH 更新助手」）、`settings.section.icon` 与 `plugins.tab`（`order: 5`、标签标题「更新助手」）原生挂载，100% 消费 DSH `--dsw-alias-*` 主题变量，无缝适配明/暗双主题且零硬编码色值。
- 通过 `tool.call.toolview`（`key: 'update_helper_preflight'`）在主对话内渲染结构化体检摘要卡，点击即可直达设置页完整体检方案。

### 2. 安装局外急救 CLI

建议同时全局安装（或通过 `npx` 调用），即使 DSH 本体彻底崩溃无法启动，也能离线完成诊断、安全模式启动与快照回滚：

```bash
# 全局安装
npm install -g dsh-update-helper

# 验证安装与健康诊断
dsh-update-helper --version
dsh-update-helper doctor
```

---

## 主对话 AI 联动工具（7 个 Model Tools）

插件向主对话注册了 7 个统一命名的 `update_helper_*` 工具，严格区分只读诊断与写操作审批边界，**严禁 AI 绕过预检静默修改宿主或插件**。

### 只读工具（免确认）

| 工具名称 | 功能说明 |
| --- | --- |
| `update_helper_status` | 查看当前 DSH 发行形态/版本、激活 Profile、Node 运行时、日常独立插件可用更新摘要（`updatablePluginsCount` / `updatablePlugins`，即使 DSH 本体已是最新也能准确回答插件更新状态）、插件健康概览、隔离列表、历史快照与待续跑的 Desktop 计划。 |
| `update_helper_preflight` | 针对目标 DSH 版本或发布频道运行只读兼容性体检，自动在主对话中渲染原生**安全更新体检摘要卡**（`tool.call.toolview`）并提供一键跳转设置页入口。 |
| `update_helper_explain_issue` | 解释特定插件或破坏性规则 `ruleId` 被标红的具体原因，返回源码命中文件与行号、修复建议及经校验的 `https://` 迁移指南链接。 |

### 写操作工具（强制审批门禁、默认安全拒绝）

| 工具名称 | 安全门禁与行为 |
| --- | --- |
| `update_helper_snapshot` | 创建一份手动零密钥控制面快照（单文件常规上限 `512 KB`，`pnpm-lock.yaml` 上限 `4 MiB`，单份快照总上限 `8 MiB`）。必须经过宿主显式用户审批（`context.approved === true` 或审批钩子确认）。 |
| `update_helper_apply_plan` | 执行已生成的 Dry-Run `UpgradePlan`。**缺失/无效 `planId` 或未获用户显式审批时一律强制拒绝执行。** |
| `update_helper_rollback` | 在请求用户显式审批前先计算并展示目标快照与当前状态的版本及插件 diff。**在 Electron Desktop 环境下硬性拒绝 `restoreHostBinary: true`。** |
| `update_helper_update_plugins` | 独立安全更新指定插件（`plugins: string[]`）或一键批量更新全部兼容且未锁定插件（`all: true`），支持**批量单插件故障隔离**且绝不修改 DSH 本体二进制。未获宿主显式用户审批（`context.approved === true` 或审批钩子确认）前仅返回结构化变更预览（`fromVersion → toVersion`、跳过项及自动快照保护说明），审批后自动在线校验当前 DSH 兼容性，单个失败插件自动隔离回滚而不影响同批其余健康插件。 |

---

## 局外急救 CLI 速查（7 条命令）

全部 7 条命令均尊重 `DSH_HOME` 环境变量（默认 `~/.dsh`），并支持 `--json` 结构化输出。

```bash
# 1. 执行更新前兼容性体检（全兼容退出码 0；存在阻塞项退出码 2）
dsh-update-helper check [--target <semver>] [--profile <name>] [--channel <latest|next|alpha|nightly|custom>] [--force-refresh] [--offline] [--json]

# 2. 生成 Dry-Run 升级计划 JSON 文件（不修改任何宿主文件）
dsh-update-helper plan --target <semver> [--profile <name>] [--out <file>] [--no-snapshot] [--no-auto-rollback] [--json]

# 3. 执行已保存的升级计划（支持等待父宿主 PID 退出与失败自动回滚）
dsh-update-helper apply --plan <file|planId> [--wait-pid <pid>] [--auto-rollback | --no-auto-rollback] [--json]

# 4. 从已校验快照回滚控制面文件（Web/CLI 轨可选同步降级全局宿主包）
dsh-update-helper rollback [snapshot-id] [--profile <name>] [--restore-host-binary] [--json]

# 5. 一键安全模式：先自动快照，再禁用全部非核心插件（自动保护 dsh-update-helper 与 @deepseek-ai/* 核心包）
dsh-update-helper safe-mode [--profile <name>] [--json]

# 6. 恢复已隔离插件（支持 --upgrade-first 先升级至兼容新版再恢复启用）
dsh-update-helper restore-quarantined [--profile <name>] (--all | <pkg...>) [--upgrade-first] [--json]

# 7. 体检并修复僵尸锁、官方 fatal-recovery 生成的 .bak-* 备份、YAML/JSON 语法与快照完整性
dsh-update-helper doctor [--profile <name>] [--fix] [--generate-rescue-scripts] [--json]
```

### 标准退出码契约（`0–5`）

| 退出码 | 含义 |
| --- | --- |
| `0` | 执行成功 / 全部插件兼容（或 Desktop 交接就绪）。 |
| `1` | 通用运行时错误、参数错误或校验失败。 |
| `2` | 体检发现 `blocking` 冲突插件或主机硬阻塞门禁。 |
| `3` | 并发互斥锁（`lock.json`）被其他存活进程占用，或 `--wait-pid` 等待宿主退出超时。 |
| `4` | 升级失败且**已成功自动回滚**至升级前快照。 |
| `5` | 升级失败且**回滚亦失败**，已向 `stderr` 输出清晰的人工恢复指引。 |

### 跨平台双击急救脚本

执行 `dsh-update-helper doctor --fix` 或 `dsh-update-helper doctor --generate-rescue-scripts` 会在 `~/.dsh/update-helper/` 下生成仅当前用户可访问的跨平台一键急救脚本：

- **Linux**：`~/.dsh/update-helper/rescue.sh`
- **macOS**：`~/.dsh/update-helper/rescue.command`（访达中可直接双击运行）
- **Windows**：`%USERPROFILE%\.dsh\update-helper\rescue.bat`（资源管理器可直接双击，CRLF 换行，兼容含 `!` / `%` 的 NTFS 路径）

脚本均优先探测系统 `Node >= 20`；若用户未安装全局 Node，则自动回退到 DeepSeek Harness Desktop 内置的 Node.js（`24.22.3`）。

---

## 安全与防崩保障体系

- **零密钥白名单快照（常规文件 `512 KB` / `pnpm-lock.yaml` `4 MiB` / 单快照总上限 `8 MiB`）**：`SnapshotStore` 仅允许复制 6 个控制面白名单文件（`global-cordis.patch.yml`、`profile-package.json`、`profile-pnpm-lock.yaml`、`profile-cordis.patch.yml`、`profile-compatibility.json`、`profile-quarantine.json`），硬性限制常规控制面文件单文件上限 `512 KB`、`pnpm-lock.yaml` 最大支持 `4 MiB`、单份快照总上限 `8 MiB`，目录权限强制 `0o700`、文件 `0o600`，回滚前先在内存中完成全文件 SHA-256 校验，自动保留最近 10 份，**绝不触碰 `.env`、凭证库、对话记录或本地工作区项目文件**。
- **Electron 签名二进制绝对保护与面板内官方更新器桥接**：Desktop 轨绝不通过包管理器篡改应用二进制，而是通过 `window.dshDesktop.updates` 桥接在面板内一键拉起官方签名更新器并实时追踪下载/安装进度；调用 `rollback({ restoreHostBinary: true })` 会直接触发 `DESKTOP_HOST_BINARY_FORBIDDEN` 硬拦截。
- **零 `NPM_TOKEN` 的 npm OIDC Trusted Publishing 与 Sigstore Provenance**：官方 npm 包在 GitHub Actions Node 24 LTS 环境下通过最小权限双 Job 流水线以 npm OIDC Trusted Publishing 签发（零长期 `NPM_TOKEN` 密钥），并附带可密码学验证的 Sigstore provenance 溯源证明（`npm audit signatures`）。
- **零 `shell: true` 与严格输入校验**：所有 `node` / `npm` / `pnpm` 子进程统一使用参数数组调用（禁用 shell 与 Windows `.cmd`/`.bat` 包装脚本）；包名、SemVer 版本号、GitHub 规格、标识符及路径边界均执行严格白名单校验，杜绝命令注入与路径穿越。
- **同源鉴权与抗 CSRF Host HTTP API**：`/dsh-update-helper/api/*` 下全部 12 条路由（含支持 `409 INCOMPATIBLE_PLUGIN_UPDATE` 防护的 `POST /dsh-update-helper/api/plugins/update`）均声明 `auth: 'required'`，严格校验 `Origin` / `Referer` / `Sec-Fetch-Site` 同源头，拦截原型污染与超大请求体，并对错误消息自动脱敏主机路径。
- **完整保留 `!!js` 防双挂载守卫与用户配置**：隔离与安全模式通过 AST 级 YAML 补丁操作 `cordis.patch.yml`，完整保留注释与 `!!js` 守卫（且确保 `!e.disabled` 位于表达式末尾，杜绝 Cordis getter 递归栈溢出），绝不删除 `cordis.yml` 中的用户插件配置。
- **针对已知上游问题的主动防崩护栏**：
  - **防 `#15803`（插件升级失败丢包）**：协同更新前落盘原始清单字节，任何非零退出立即原子还原 `package.json` + 锁文件并执行离线同步。
  - **防 `#16390`（Windows 工作区位于安装目录内）**：命中即触发 `WINDOWS_WORKSPACE_IN_INSTALL_DIR` 红牌硬阻塞。
  - **防 `#13385`（核心包遮蔽）**：自动扫描清单与 `node_modules` 中遮蔽 `@deepseek-ai/dsh-*` 的高危依赖。
  - **自身零崩溃生存契约**：零原生 `.node` 二进制依赖、宽 `engines.dsh`（`>=0.2.1-rc.2 <0.5.0-0`）、全部宿主服务软依赖（`ctx.inject`）、事件订阅严格使用对象形式（`{ prepend: false }`）并兼容 `0.2.x` / `0.3.x` / `0.4.x` 的 `remote:` 与 `remote.` 服务键。

---

## 本地开发与验证

```bash
npm ci
npm run lint          # Biome 代码检查（0 warning）
npm run format:check  # Biome 格式化校验
npm run typecheck     # Node + Client + Test 三套 TypeScript 类型检查
npm test              # 全量单元测试 + 5 套跨模块端到端与真实宿主兼容集成测试
npm run build         # 编译 Host/CLI 并封装经典脚本 lib/client.js
npm run check:dist    # 校验产物清单、经典脚本无 ESM 泄漏、cordis.patch.yml 与零硬编码色值
```

## 开源协议

[MIT](./LICENSE)
