import breakingRulesJson from '../../data/breaking-rules.json' with { type: 'json' };
import type {
  BreakingRule,
  HostGateFinding,
  PluginCoUpgradeCandidate,
  PluginCompatibilityAssessment,
  PluginRiskLevel,
  PluginUpdateInfo,
  QuarantineRecord,
  SnapshotManifest,
  StaticScanHit,
  UpgradeExecutionState,
  UpgradeStepId,
  UpgradeStepState,
} from '../core/types.js';

const CJK_RE = /[\u4e00-\u9fff]/;

export function hasCjk(text: string): boolean {
  return CJK_RE.test(text);
}

function formatVersionPrefix(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) {
    return trimmed;
  }
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

interface RuleLookupEntry {
  readonly id: string;
  readonly title: string;
  readonly titleZh: string;
  readonly remediation: string;
  readonly remediationZh?: string;
}

const RULES_LIST: readonly BreakingRule[] = Array.isArray(breakingRulesJson.rules)
  ? (breakingRulesJson.rules as readonly BreakingRule[])
  : [];

const RULE_BY_ID = new Map<string, RuleLookupEntry>();
const RULE_BY_EN_TITLE = new Map<string, RuleLookupEntry>();

for (const rule of RULES_LIST) {
  const entry: RuleLookupEntry = {
    id: rule.id,
    title: rule.title,
    titleZh: rule.titleZh ?? rule.title,
    remediation: rule.remediation,
    ...(rule.remediationZh ? { remediationZh: rule.remediationZh } : {}),
  };
  RULE_BY_ID.set(rule.id, entry);
  RULE_BY_EN_TITLE.set(rule.title.trim().toLowerCase(), entry);
}

export function localizeBreakingRuleById(
  ruleId: string,
): { readonly titleZh: string; readonly remediationZh?: string } | null {
  const found = RULE_BY_ID.get(ruleId);
  if (!found) {
    return null;
  }
  return {
    titleZh: found.titleZh,
    ...(found.remediationZh ? { remediationZh: found.remediationZh } : {}),
  };
}

/**
 * Localizes a breaking-change summary line from `PreflightReport.breakingChangesSummary`
 * by preferring `breaking-rules.json`'s `titleZh`, while preserving already-Chinese lines.
 */
export function localizeBreakingChangeLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed || hasCjk(trimmed)) {
    return trimmed;
  }

  // Pattern: "[v0.4.0-alpha.1] <rule.title>"
  const versionedMatch = /^(\[v[^\]]+\])\s+(.+)$/.exec(trimmed);
  if (versionedMatch) {
    const prefix = versionedMatch[1] ?? '';
    const rest = (versionedMatch[2] ?? '').trim();
    const byTitle = RULE_BY_EN_TITLE.get(rest.toLowerCase());
    if (byTitle) {
      return `${prefix} ${byTitle.titleZh}`;
    }
  }

  // Pattern: "Profile cordis.patch.yml:12 matched removed-profile-config-keys (...)"
  const patchMatch =
    /^Profile\s+cordis\.patch\.yml:(\d+)\s+matched\s+([a-zA-Z0-9._-]+)(?:\s+\(([^)]+)\))?/.exec(
      trimmed,
    );
  if (patchMatch) {
    const lineNo = patchMatch[1] ?? '1';
    const ruleId = patchMatch[2] ?? '';
    const ruleEntry = RULE_BY_ID.get(ruleId);
    const label = ruleEntry ? ruleEntry.titleZh : ruleId;
    return `当前 Profile 的 cordis.patch.yml 第 ${lineNo} 行命中「${label}」`;
  }

  // Pattern: "Active profile \"desktop\" cordis.patch.yml has 2 custom entry(ies)."
  const activeProfilePatchMatch =
    /^Active\s+profile\s+"([^"]+)"\s+cordis\.patch\.yml\s+has\s+(\d+)\s+custom\s+entr(?:y|ies)/i.exec(
      trimmed,
    );
  if (activeProfilePatchMatch) {
    return `当前 Profile「${activeProfilePatchMatch[1]}」的 cordis.patch.yml 包含 ${activeProfilePatchMatch[2]} 条自定义配置`;
  }

  // Pattern: "<text> (<ruleId>)" where <ruleId> is a known breaking rule
  const trailingRuleIdMatch = /\(([a-z0-9-]+)\)\s*$/.exec(trimmed);
  if (trailingRuleIdMatch?.[1]) {
    const byId = RULE_BY_ID.get(trailingRuleIdMatch[1]);
    if (byId) {
      return byId.titleZh;
    }
  }

  const directTitle = RULE_BY_EN_TITLE.get(trimmed.toLowerCase());
  if (directTitle) {
    return directTitle.titleZh;
  }

  return trimmed;
}

const POSITIVE_REASON_PATTERNS: readonly RegExp[] = [
  /^All\s+\d+\s+@deepseek-ai\/dsh\*\s+peerDependencies\s+satisfy\s+target\s+DSH\b/i,
  /^(?:Declared\s+)?engines\.dsh\s+\([^)]+\)\s+satisfies\s+target\s+DSH\b/i,
  /^(?:Declared\s+)?peerDependencies\.[^\s(]+\s+\([^)]+\)\s+satisfies\s+target\s+DSH\b/i,
  /^Compatible\s+update\s+v?[^\s]+/i,
  /^Built-in\s+cross-version\s+compatibility\s+layer/i,
  /^Exemption\s+for\s+\S+\s+remains\s+valid\s+for\s+DSH\b/i,
  /^全部\s*\d+\s*项\s*DSH\s*核心\s*peerDependencies\s*均满足/,
  /^(?:engines\.dsh|peerDependencies\.[^\s（]+)（[^）]+）满足目标版本/,
  /^已检测到兼容\s*DSH/,
  /^内置跨版本兼容层/,
  /^已验证兼容/,
];

export function isPositiveCompatibilityReason(reason: string): boolean {
  const trimmed = reason.trim();
  return POSITIVE_REASON_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function formatStaticHitChinese(
  severityLabel: '静态扫描命中' | '静态警告',
  ruleId: string,
  file: string,
  line: number | string,
  symbolOrPattern?: string,
): string {
  const rule = RULE_BY_ID.get(ruleId);
  if (rule) {
    return `${severityLabel}「${rule.titleZh}」（${file}:${line}）`;
  }
  const detail = symbolOrPattern ? `${file}:${line} · ${symbolOrPattern}` : `${file}:${line}`;
  return `${severityLabel} [${ruleId}]（${detail}）`;
}

/**
 * Localizes backend English plugin compatibility reasons into natural Chinese,
 * while preserving already-Chinese reasons verbatim.
 */
export function localizePluginReason(
  reason: string,
  staticHits?: readonly StaticScanHit[],
): string {
  const trimmed = reason.trim();
  if (!trimmed || hasCjk(trimmed)) {
    return trimmed;
  }

  // 1. Static scan / warning hits
  const staticMatch =
    /^Static\s+(scan|warning)\s+\[([^\]]+)\]\s+at\s+([^:\n]+?):(\d+)(?:\s+\((.+)\))?\.?$/.exec(
      trimmed,
    );
  if (staticMatch) {
    const kind = staticMatch[1] === 'warning' ? '静态警告' : '静态扫描命中';
    return formatStaticHitChinese(
      kind,
      staticMatch[2] ?? '',
      staticMatch[3] ?? '',
      staticMatch[4] ?? '1',
      staticMatch[5],
    );
  }

  // 2. All N @deepseek-ai/dsh* peerDependencies satisfy target DSH X.
  const allPeerMatch =
    /^All\s+(\d+)\s+@deepseek-ai\/dsh\*\s+peerDependencies\s+satisfy\s+target\s+DSH\s+([^\s.]+(?:\.[^\s.]+)*)\.?$/i.exec(
      trimmed,
    );
  if (allPeerMatch) {
    return `全部 ${allPeerMatch[1]} 项 DSH 核心 peerDependencies 均满足目标版本 ${formatVersionPrefix(allPeerMatch[2] ?? '')}`;
  }

  // 3. [Declared ]engines.dsh ("RANGE") satisfies / does not satisfy target DSH X.
  const enginesMatch =
    /^(?:Declared\s+)?engines\.dsh\s+\("?([^")]+)"?\)\s+(satisfies|does not satisfy)\s+target\s+DSH\s+([^\s.]+(?:\.[^\s.]+)*)\.?$/i.exec(
      trimmed,
    );
  if (enginesMatch) {
    const range = enginesMatch[1] ?? '';
    const ok = enginesMatch[2]?.toLowerCase() === 'satisfies';
    const target = formatVersionPrefix(enginesMatch[3] ?? '');
    return ok
      ? `engines.dsh（${range}）满足目标版本 ${target}`
      : `engines.dsh（${range}）不兼容目标版本 ${target}`;
  }

  // 4. [Declared ]peerDependencies.<pkg> ("RANGE") satisfies / does not satisfy target DSH X.
  const peerMatch =
    /^(?:Declared\s+)?peerDependencies\.([^\s(]+)\s+\("?([^")]+)"?\)\s+(satisfies|does not satisfy)\s+target\s+DSH\s+([^\s.]+(?:\.[^\s.]+)*)\.?$/i.exec(
      trimmed,
    );
  if (peerMatch) {
    const pkg = peerMatch[1] ?? '';
    const range = peerMatch[2] ?? '';
    const ok = peerMatch[3]?.toLowerCase() === 'satisfies';
    const target = formatVersionPrefix(peerMatch[4] ?? '');
    return ok
      ? `peerDependencies.${pkg}（${range}）满足目标版本 ${target}`
      : `peerDependencies.${pkg}（${range}）不兼容目标版本 ${target}`;
  }

  // 5. Invalid/malformed engines.dsh or peerDependencies SemVer range
  const invalidRangeMatch =
    /^Invalid\s+(engines\.dsh|peerDependencies\.[^\s]+)\s+(?:SemVer\s+)?range(?::\s*|\s+)(?:"((?:[^"\\]|\\.)*)"|([^.]+?))\.?$/i.exec(
      trimmed,
    );
  if (invalidRangeMatch) {
    const rawRange = (invalidRangeMatch[2] ?? invalidRangeMatch[3] ?? '').replace(/\\"/g, '"');
    return `${invalidRangeMatch[1]} 声明了无效的版本区间「${rawRange}」`;
  }

  // 6. Undeclared metadata
  if (
    /^No\s+engines\.dsh\b.*declared\.?$/i.test(trimmed) ||
    /^Plugin\s+does\s+not\s+declare\s+engines\.dsh\b.*$/i.test(trimmed)
  ) {
    return '未声明 engines.dsh 或 DSH 核心 peerDependencies 兼容范围';
  }

  // 7. Self-package cross-version layer
  if (/^Built-in\s+cross-version\s+compatibility\s+layer/i.test(trimmed)) {
    return '内置跨版本兼容层，已适配 DSH 0.2.x / 0.3.x / 0.4.x';
  }

  // 8. Double-mount / Preset or Projection warnings
  if (/Cordis\s+double-mount\s+risk/i.test(trimmed)) {
    return '检测到 cordis.patch.yml 存在潜在的 Cordis 重复挂载风险';
  }
  if (/overrides\s+or\s+registers\s+Preset\/Projection/i.test(trimmed)) {
    return '插件覆写或注册了 Preset / Projection 扩展，建议升级后核对表现';
  }

  // 9. Compatible co-upgrade candidate available
  const coUpgradeMatch =
    /^Compatible\s+update\s+v?([^\s(]+)\s+\(([^)]+)\)\s+is\s+available\s+for\s+DSH\s+([^\s.]+(?:\.[^\s.]+)*)\.?$/i.exec(
      trimmed,
    );
  if (coUpgradeMatch) {
    return `已检测到兼容 DSH ${formatVersionPrefix(coUpgradeMatch[3] ?? '')} 的新版 ${formatVersionPrefix(coUpgradeMatch[1] ?? '')}（${coUpgradeMatch[2]}）`;
  }

  // 10. "vX.Y.Z requires DSH <range> (current DSH: <cur>)." / "vX.Y.Z requires dsh <range>" / "Requires dsh <range>"
  const reqMatch =
    /^(?:v?(\d+\.\d+\.\d+[^\s]*)\s+)?requires\s+dsh\s+(.+?)(?:\s*\(current\s+DSH:\s*([^)]+)\))?\.?$/i.exec(
      trimmed,
    );
  if (reqMatch) {
    const verPart = reqMatch[1] ? `${formatVersionPrefix(reqMatch[1])} ` : '';
    const rangePart = (reqMatch[2] ?? '').trim();
    const currentDsh = reqMatch[3]?.trim();
    return currentDsh
      ? `${verPart}要求 DSH 版本满足 ${rangePart}（当前 DSH：${formatVersionPrefix(currentDsh)}）`
      : `${verPart}要求 DSH 版本满足 ${rangePart}`;
  }

  // 11. "vX.Y.Z is incompatible with current DSH Y."
  const verIncompatMatch =
    /^v?(\d+\.\d+\.\d+[^\s]*)\s+is\s+incompatible\s+with\s+(?:current\s+|target\s+)?DSH\s+v?([^\s.]+(?:\.[^\s.]+)*)\.?$/i.exec(
      trimmed,
    );
  if (verIncompatMatch) {
    return `${formatVersionPrefix(verIncompatMatch[1] ?? '')} 与当前 DSH ${formatVersionPrefix(verIncompatMatch[2] ?? '')} 不兼容`;
  }

  // 12. Latest version incompatibility reason
  const latestIncompatMatch =
    /^Latest(?:\s+version)?(?:\s+v?(\d+\.\d+\.\d+[^\s]*))?\s+(?:still\s+)?requires\s+DSH\s+(.+?)\.?$/i.exec(
      trimmed,
    );
  if (latestIncompatMatch) {
    const verPart = latestIncompatMatch[1]
      ? ` ${formatVersionPrefix(latestIncompatMatch[1])} `
      : '';
    return `最新上游版本${verPart}要求 DSH ${latestIncompatMatch[2]}`;
  }

  // 13. Quarantine fallback reasons from desktopHandoff.ts / cliSupervisor.ts
  const preQuarantineDesktopMatch =
    /^Pre-quarantined\s+before\s+Desktop\s+upgrade\s+to\s+v?([^\s.]+(?:\.[^\s.]+)*)\.?$/i.exec(
      trimmed,
    );
  if (preQuarantineDesktopMatch) {
    return `升级 Desktop 至 ${formatVersionPrefix(preQuarantineDesktopMatch[1] ?? '')} 前已自动预隔离`;
  }

  const genericIncompatDshMatch =
    /^Incompatible\s+with\s+(?:target\s+|current\s+)?DSH\s+v?([^\s.]+(?:\.[^\s.]+)*)\.?$/i.exec(
      trimmed,
    );
  if (genericIncompatDshMatch) {
    return `与目标版本 DSH ${formatVersionPrefix(genericIncompatDshMatch[1] ?? '')} 不兼容`;
  }

  if (/^Incompatible\.?$/i.test(trimmed)) {
    return '与目标 DSH 版本不兼容';
  }

  // 14. Compatibility exemption reasons from semverCompat.ts
  const validExemptionMatch =
    /^Exemption\s+for\s+([^\s]+)\s+remains\s+valid\s+for\s+DSH\s+v?([^\s.]+(?:\.[^\s.]+)*)\.?$/i.exec(
      trimmed,
    );
  if (validExemptionMatch) {
    return `${validExemptionMatch[1]} 的兼容豁免在目标版本 DSH ${formatVersionPrefix(validExemptionMatch[2] ?? '')} 下仍然有效`;
  }

  const expiringExemptionMatch =
    /^Exact-version\s+exemption\s+for\s+([^\s]+)\s+\(DSH\s+([^)]+)\)\s+expires\s+at\s+DSH\s+v?([^\s.]+(?:\.[^\s.]+)*)\.?$/i.exec(
      trimmed,
    );
  if (expiringExemptionMatch) {
    return `${expiringExemptionMatch[1]} 的精确版本豁免（DSH ${formatVersionPrefix(expiringExemptionMatch[2] ?? '')}）将在升级至 ${formatVersionPrefix(expiringExemptionMatch[3] ?? '')} 后失效`;
  }

  // 15. Fallback to high static hit if reason mentions a known ruleId
  if (staticHits && staticHits.length > 0) {
    for (const hit of staticHits) {
      if (trimmed.includes(hit.ruleId)) {
        return formatStaticHitChinese(
          hit.severity === 'medium' ? '静态警告' : '静态扫描命中',
          hit.ruleId,
          hit.file,
          hit.line,
          hit.symbolOrPattern,
        );
      }
    }
  }

  return trimmed;
}

/**
 * [P0-1] Unified causal primary reason selector (defense-in-depth alongside backend sorting).
 * For `blocking` plugins, strictly prioritizes non-positive reasons / high-severity static hits
 * so a passing SemVer peerDependencies message is NEVER displayed as the blocking root cause.
 */
export function selectPrimaryReason(plugin: {
  readonly risk: PluginRiskLevel;
  readonly reasons: readonly string[];
  readonly staticHits?: readonly StaticScanHit[];
  readonly declaredDshRange?: string | null;
  readonly availableUpdate?: PluginUpdateInfo;
  readonly coUpgradeCandidate?: PluginCoUpgradeCandidate;
}): string {
  const reasons = plugin.reasons ?? [];
  const staticHits = plugin.staticHits ?? [];

  if (plugin.risk === 'blocking') {
    const blockingReason = reasons.find(
      (r) => r.trim().length > 0 && !isPositiveCompatibilityReason(r),
    );
    const highHit = staticHits.find((h) => h.severity === 'high') ?? staticHits[0];
    if (blockingReason) {
      const localized = localizePluginReason(blockingReason, staticHits);
      if (hasCjk(localized) || !highHit) {
        return localized;
      }
      return formatStaticHitChinese(
        highHit.severity === 'medium' ? '静态警告' : '静态扫描命中',
        highHit.ruleId,
        highHit.file,
        highHit.line,
        highHit.symbolOrPattern,
      );
    }
    if (highHit) {
      return formatStaticHitChinese(
        highHit.severity === 'medium' ? '静态警告' : '静态扫描命中',
        highHit.ruleId,
        highHit.file,
        highHit.line,
        highHit.symbolOrPattern,
      );
    }
    return '存在明确不兼容风险，建议升级时临时隔离（保留配置）';
  }

  if (reasons.length > 0 && reasons[0]) {
    return localizePluginReason(reasons[0], staticHits);
  }

  if (plugin.declaredDshRange) {
    return `声明兼容范围 ${plugin.declaredDshRange}`;
  }
  return '未声明 engines.dsh 兼容区间';
}

/**
 * Returns causally ordered, localized reasons for a plugin card/detail view.
 */
export function localizePluginReasons(plugin: {
  readonly risk: PluginRiskLevel;
  readonly reasons: readonly string[];
  readonly staticHits?: readonly StaticScanHit[];
}): readonly string[] {
  const raw = plugin.reasons ?? [];
  const staticHits = plugin.staticHits ?? [];
  const ordered =
    plugin.risk === 'blocking'
      ? [
          ...raw.filter((r) => !isPositiveCompatibilityReason(r)),
          ...raw.filter((r) => isPositiveCompatibilityReason(r)),
        ]
      : raw;

  const localized = ordered
    .map((r) => localizePluginReason(r, staticHits))
    .filter((r) => r.length > 0);

  if (localized.length === 0 && plugin.risk === 'blocking') {
    const highHit = staticHits.find((h) => h.severity === 'high');
    if (highHit) {
      return [
        formatStaticHitChinese(
          '静态扫描命中',
          highHit.ruleId,
          highHit.file,
          highHit.line,
          highHit.symbolOrPattern,
        ),
      ];
    }
  }

  return localized;
}

/**
 * [P0-4] Unified helper resolving whether a quarantined plugin has a verified compatible upgrade
 * across `availableUpdate`, `coUpgradeCandidate`, and persisted `QuarantineRecord`.
 */
export function resolveQuarantineUpgradeVersion(
  plugin?: Pick<PluginCompatibilityAssessment, 'availableUpdate' | 'coUpgradeCandidate'>,
  record?: QuarantineRecord,
): string | undefined {
  if (plugin?.availableUpdate?.compatibleWithCurrentDsh === false) {
    return undefined;
  }
  if (
    plugin?.availableUpdate?.compatibleWithCurrentDsh &&
    plugin.availableUpdate.latestCompatibleVersion
  ) {
    return plugin.availableUpdate.latestCompatibleVersion;
  }
  if (plugin?.coUpgradeCandidate?.version) {
    return plugin.coUpgradeCandidate.version;
  }
  if (record?.availableUpgradeVersion) {
    return record.availableUpgradeVersion;
  }
  return undefined;
}

/**
 * Localizes a `HostGateFinding` (`title`, `detail`, `remediation`) based on `gate.code`,
 * preserving already-Chinese copy and keeping `evidencePaths` verbatim for technical diagnosis.
 */
export function localizeHostGate(gate: HostGateFinding): {
  readonly title: string;
  readonly detail: string;
  readonly remediation: string;
} {
  if (hasCjk(gate.title) && hasCjk(gate.detail)) {
    return {
      title: gate.title,
      detail: gate.detail,
      remediation: gate.remediation,
    };
  }

  switch (gate.code) {
    case 'NODE_VERSION_TOO_LOW': {
      const verMatch =
        /Node\.js(?:\s+is)?\s+v?(\d+\.\d+\.\d+[^\s,]*).*?requires(?:\s+Node\.js)?\s+(.+?)\.?$/i.exec(
          gate.detail,
        );
      return {
        title: hasCjk(gate.title) ? gate.title : 'Node.js 运行时版本低于目标要求',
        detail: hasCjk(gate.detail)
          ? gate.detail
          : verMatch
            ? `当前 Node.js 为 v${verMatch[1]}，目标 DSH 要求 ${verMatch[2]}。`
            : '当前主机 Node.js 版本不满足目标 DSH 的最低版本要求。',
        remediation: hasCjk(gate.remediation)
          ? gate.remediation
          : '请先将主机 Node.js 升级至满足目标要求的版本后再执行 DSH 升级。',
      };
    }
    case 'WINDOWS_WORKSPACE_IN_INSTALL_DIR':
      return {
        title: hasCjk(gate.title) ? gate.title : '检测到工作区位于 DSH 安装目录内（Windows 风险）',
        detail: hasCjk(gate.detail)
          ? gate.detail
          : 'Windows 升级会覆盖或重建 DSH 安装目录，将工作区放在安装目录内可能导致文件被清理或触发文件锁失败。',
        remediation: hasCjk(gate.remediation)
          ? gate.remediation
          : '请先将工作区文件迁移至 DSH 安装目录之外的独立目录后再升级。',
      };
    case 'CORE_PACKAGE_SHADOWED': {
      const pkgs = gate.detail.match(/@deepseek-ai\/[a-z0-9-]+/g);
      const uniquePkgs = pkgs ? [...new Set(pkgs)].join('、') : '@deepseek-ai/dsh-*';
      return {
        title: hasCjk(gate.title) ? gate.title : '检测到核心 DSH 包被插件重复安装（包遮蔽风险）',
        detail: hasCjk(gate.detail)
          ? gate.detail
          : `插件或 Profile 依赖中直接安装了核心包（${uniquePkgs}），可能导致多实例冲突或宿主启动失败。`,
        remediation: hasCjk(gate.remediation)
          ? gate.remediation
          : '请移除重复安装的核心包或先隔离相关冲突插件，确保核心包仅由宿主提供单例。',
      };
    }
    case 'ACTIVE_PROCESS_LOCK': {
      const pidMatch = /PID\s*(\d+)/i.exec(gate.detail);
      return {
        title: hasCjk(gate.title) ? gate.title : '检测到其他升级或管理进程正在运行',
        detail: hasCjk(gate.detail)
          ? gate.detail
          : pidMatch
            ? `当前存在活跃事务锁（PID ${pidMatch[1]}），同时执行升级可能损坏配置文件。`
            : '当前存在活跃的更新事务锁，请等待其完成或确认进程已退出。',
        remediation: hasCjk(gate.remediation)
          ? gate.remediation
          : '请等待当前升级任务完成；若确认旧进程已异常退出，可运行 dsh-update-helper doctor --fix 清理过期锁。',
      };
    }
    case 'ACTIVE_LONG_CONNECTIONS': {
      const countMatch = /(\d+)\s+active/i.exec(gate.detail);
      return {
        title: hasCjk(gate.title) ? gate.title : '检测到活跃的长连接会话（MCP / SSE / 终端）',
        detail: hasCjk(gate.detail)
          ? gate.detail
          : countMatch
            ? `当前有 ${countMatch[1]} 个活跃长连接，升级重启将会中断正在进行的会话。`
            : '升级重启将会中断当前活跃的 MCP、SSE 或终端长连接。',
        remediation: hasCjk(gate.remediation)
          ? gate.remediation
          : '建议先保存当前工作并关闭活跃的长连接任务后再重启宿主。',
      };
    }
    case 'EXEMPTIONS_WILL_EXPIRE': {
      const countTargetMatch =
        /^(\d+)\s+exact-version\s+compatibility\s+exemption\(s\)\s+will\s+no\s+longer\s+apply\s+on\s+DSH\s+([^\s:]+)/i.exec(
          gate.detail,
        );
      return {
        title: hasCjk(gate.title) ? gate.title : '部分历史兼容豁免项将在升级后失效',
        detail: hasCjk(gate.detail)
          ? gate.detail
          : countTargetMatch
            ? `当前 Profile 的 compatibility.json 中有 ${countTargetMatch[1]} 项精确版本豁免将在升级至 ${formatVersionPrefix(countTargetMatch[2] ?? '')} 后失效。`
            : '当前 Profile 的 compatibility.json 中存在与目标 DSH 版本不匹配的兼容豁免记录，升级后将自动失效。',
        remediation: hasCjk(gate.remediation)
          ? gate.remediation
          : '建议在升级前确认受影响插件已更新至兼容新版，或在下方体检方案中勾选临时隔离。',
      };
    }
  }
}

export function localizeUpgradeStepTitle(stepId: UpgradeStepId, isDesktop: boolean): string {
  switch (stepId) {
    case 'snapshot':
      return '创建配置与版本快照';
    case 'quarantine':
      return '临时隔离不兼容插件';
    case 'co-upgrade':
      return '协同更新适配插件';
    case 'host-upgrade':
      return isDesktop ? '移交 Desktop 官方签名更新器' : '升级 DSH 本体并重启';
    case 'watchdog':
      return '首启健康自检';
  }
}

/**
 * Localizes 5-step upgrade summaries into concise Chinese using `step.id`, `step.status`,
 * and structured fields; raw English technical logs remain inside the collapsible detail panel.
 */
export function localizeUpgradeStepSummary(
  step: UpgradeStepState,
  state: UpgradeExecutionState,
  isDesktopHandoff: boolean,
): string | null {
  if (isDesktopHandoff && step.id === 'host-upgrade' && step.status === 'waiting-user') {
    return '已就绪，请点击上方按钮启动官方更新器';
  }

  const raw = step.summary?.trim();
  if (!raw) {
    return null;
  }
  if (hasCjk(raw)) {
    return raw;
  }

  // Snapshot step
  const createdSnapMatch = /^Created\s+snapshot\s+([^\s(]+)(?:\s+\((\d+)\s+files?)?/i.exec(raw);
  if (createdSnapMatch) {
    const snapId = createdSnapMatch[1] ?? state.snapshotId ?? '';
    const filesCount = createdSnapMatch[2];
    return filesCount
      ? `已创建回滚快照 ${snapId}（共保存 ${filesCount} 个配置文件）`
      : `已创建回滚快照 ${snapId}`;
  }
  const verifiedSnapMatch = /^Verified\s+pre-handoff\s+snapshot\s+([^\s.]+)/i.exec(raw);
  if (verifiedSnapMatch) {
    return `已校验交接前快照 ${verifiedSnapMatch[1]}`;
  }
  if (/^Snapshot(?:\s+creation)?\s+skipped/i.test(raw) || /^Skipped\s+snapshot/i.test(raw)) {
    return '已按配置跳过自动快照';
  }

  // Quarantine step
  const quarantinedMatch = /^(?:Pre-)?[Qq]uarantined\s+(\d+)\s+(?:incompatible\s+)?plugin/i.exec(
    raw,
  );
  if (quarantinedMatch) {
    return `已临时隔离 ${quarantinedMatch[1]} 个不兼容插件（配置已完整保留）`;
  }
  if (/^No\s+plugins?\s+(?:required|selected\s+for)\s+(?:pre-)?quarantine/i.test(raw)) {
    return '无需隔离不兼容插件';
  }

  // Co-upgrade step
  const queuedCoMatch = /^Queued\s+(\d+)\s+plugin\s+co-upgrade/i.exec(raw);
  if (queuedCoMatch) {
    return `已登记 ${queuedCoMatch[1]} 个适配插件，将在新版首启后自动完成协同升级`;
  }
  const doneCoMatch = /^Co-upgraded\s+(\d+)\s+plugin/i.exec(raw);
  if (doneCoMatch) {
    return `已完成 ${doneCoMatch[1]} 个插件的协同升级`;
  }
  if (
    /^No\s+plugins?\s+(?:co-upgrades?\s+(?:queued|required)|selected\s+for\s+co-upgrade)/i.test(raw)
  ) {
    return '无需协同升级插件';
  }

  // Host upgrade step
  const desktopUpdatedMatch =
    /^Official\s+Desktop\s+updated\s+to\s+v?([^\s.]+(?:\.[^\s.]+)*)/i.exec(raw);
  if (desktopUpdatedMatch) {
    return `Desktop 官方客户端已升级至 ${formatVersionPrefix(desktopUpdatedMatch[1] ?? state.targetDshVersion)}`;
  }
  const cliUpdatedMatch =
    /^(?:Upgraded|Installed)\s+@deepseek-ai\/dsh(?:\s+to|@)\s*v?([^\s.]+(?:\.[^\s.]+)*)/i.exec(raw);
  if (cliUpdatedMatch) {
    return `DSH 本体已升级至 ${formatVersionPrefix(cliUpdatedMatch[1] ?? state.targetDshVersion)}`;
  }
  if (/^Handoff\s+ready\s+for\s+DeepSeek\s+Harness\s+Desktop/i.test(raw)) {
    return '已就绪，请点击上方按钮启动官方更新器';
  }

  // Watchdog step
  const hostVerifiedMatch = /^Host\s+health\s+verified\s+after\s+(\d+)\s+probe/i.exec(raw);
  if (hostVerifiedMatch) {
    return `新版宿主健康自检已通过（共探测 ${hostVerifiedMatch[1]} 次）`;
  }
  if (
    /all\s+(?:active\s+)?plugins?\s+(?:healthy|active|verified)/i.test(raw) ||
    /watchdog\s+passed/i.test(raw)
  ) {
    return '新版宿主运行健康，所有活跃插件启动正常';
  }

  // Status-based clean fallback for any other English step summary
  if (step.status === 'skipped') {
    return '已跳过此步骤';
  }
  if (step.status === 'completed' && step.id === 'snapshot' && state.snapshotId) {
    return `已完成快照 ${state.snapshotId}`;
  }
  if (step.status === 'completed' && step.id === 'watchdog') {
    return '首启健康自检已通过';
  }

  return raw;
}

/**
 * Localizes automatic snapshot notes (such as Desktop handoff & pre-rollback backups)
 * into clean Chinese while keeping user-provided or already-Chinese notes intact.
 */
export function localizeSnapshotNote(snapshot: SnapshotManifest): string {
  const raw = snapshot.note?.trim();
  if (!raw) {
    if (snapshot.targetDshVersion) {
      return `升级 ${formatVersionPrefix(snapshot.dshVersion)} → ${formatVersionPrefix(snapshot.targetDshVersion)} 前自动创建`;
    }
    return `配置与版本快照（DSH ${formatVersionPrefix(snapshot.dshVersion)}）`;
  }
  if (hasCjk(raw)) {
    return raw;
  }

  const desktopHandoffMatch =
    /^Pre-handoff\s+Desktop\s+snapshot\s+for\s+plan\s+([^\s.(]+)(?:\s+\(([^)]+)\))?/i.exec(raw);
  if (desktopHandoffMatch) {
    const range = desktopHandoffMatch[2]?.replace(/\s*->\s*/, ' → ');
    return range
      ? `Desktop 升级交接前自动快照（计划 ${desktopHandoffMatch[1]}，${range}）`
      : `Desktop 升级交接前自动快照（计划 ${desktopHandoffMatch[1]}）`;
  }

  const preUpgradePlanMatch = /^Pre-upgrade\s+(?:CLI\s+)?snapshot\s+for\s+plan\s+([^\s.]+)/i.exec(
    raw,
  );
  if (preUpgradePlanMatch) {
    return `升级前自动快照（计划 ${preUpgradePlanMatch[1]}）`;
  }

  const preRollbackMatch =
    /^Automatic\s+pre-rollback\s+backup\s+before\s+restoring\s+snapshot\s+([^\s.]+)/i.exec(raw);
  if (preRollbackMatch) {
    return `回滚快照 ${preRollbackMatch[1]} 前自动保护备份`;
  }

  if (/^Automatic\s+snapshot\s+taken\s+before\s+entering\s+Safe\s+Mode/i.test(raw)) {
    return '进入安全模式前自动创建的配置快照';
  }

  return raw;
}

/**
 * Maps backend HTTP / TransactionService error codes into user-friendly Chinese messages,
 * preserving key diagnostic details (like package names or versions) when helpful.
 */
export function localizeApiErrorMessage(code: string, rawMessage: string, status?: number): string {
  const normalizedCode = code.trim().toUpperCase();
  const cleanRaw = rawMessage.trim();

  switch (normalizedCode) {
    case 'LOCK_CONFLICT':
    case 'LOCK_HELD':
    case 'ELOCKED':
    case 'CONCURRENT_OPERATION':
      return '当前有其他升级或插件操作正在执行，请等待完成后重试。';
    case 'INCOMPATIBLE_PLUGIN_UPDATE': {
      const pkgVerMatch = /Version\s+([^\s]+)\s+of\s+([^\s]+)/i.exec(cleanRaw);
      if (pkgVerMatch) {
        return `插件 ${pkgVerMatch[2]} 的 ${formatVersionPrefix(pkgVerMatch[1] ?? '')} 与当前 DSH 版本不兼容，已拦截该更新。`;
      }
      const noUpdateMatch = /Plugin\s+([^\s]+)\s+has\s+no\s+(?:compatible\s+)?update/i.exec(
        cleanRaw,
      );
      if (noUpdateMatch) {
        return `插件 ${noUpdateMatch[1]} 暂无适配当前 DSH 版本的兼容更新。`;
      }
      return '所选插件更新与当前 DSH 版本不兼容，已拦截不安全更新。';
    }
    case 'COMPATIBILITY_CHECK_UNAVAILABLE':
      return '当前无法在线校验插件兼容性（离线或源站不可达），为确保安全已拒绝未校验的更新。';
    case 'PLUGIN_QUARANTINED':
      return '该插件当前处于隔离状态，请先在「历史快照与隔离恢复」中恢复，或确认强制启用。';
    case 'PLUGIN_NOT_QUARANTINED':
      return '该插件当前未处于隔离状态，无需执行解除隔离。';
    case 'SNAPSHOT_FILE_TOO_LARGE':
      return '单个配置文件体积超过快照上限，无法创建快照。';
    case 'SNAPSHOT_TOTAL_TOO_LARGE':
      return '快照总体积超过安全上限，无法创建快照。';
    case 'SNAPSHOT_UNSAFE_SOURCE':
      return '检测到符号链接或非普通控制文件，为保障安全已拒绝写入快照。';
    case 'SNAPSHOT_INTEGRITY_FAILED':
      return '快照 SHA-256 完整性校验未通过，已拒绝回滚。';
    case 'SNAPSHOT_NOT_FOUND':
      return '未找到指定的快照记录，请刷新快照列表后重试。';
    case 'DESKTOP_HOST_BINARY_FORBIDDEN':
      return '为保护 Electron 代码签名完整，插件不会直接修改或回滚 Desktop 应用本体，请使用官方安装器。';
    case 'NON_SELF_UPGRADABLE_HOST':
      return '当前 DSH 安装方式不支持自动升级本体，请使用官方安装或更新渠道。';
    case 'FS_PERMISSION_DENIED':
    case 'EACCES':
    case 'EPERM':
      return '文件系统权限不足或文件正被占用，请关闭占用进程或检查目录权限后重试。';
    case 'PENDING_PLAN_NOT_FOUND':
    case 'NO_PENDING_DESKTOP_PLAN':
      return '当前没有待处理的 Desktop 升级交接计划。';
    case 'PENDING_PLAN_NOT_CANCELLABLE':
      return '当前交接计划正在恢复中或已结束，无法取消。';
    case 'INVALID_PLAN_ACTION':
      return '升级方案包含无效的插件操作项，请重新运行更新前体检后重试。';
    case 'HOST_BLOCKERS_NOT_ACKNOWLEDGED':
      return '当前存在未修复的主机安全阻塞项，请先修复后再执行安全升级。';
    case 'USER_APPROVAL_REQUIRED':
      return '该写入操作需要您的明确确认后方可执行。';
    case 'PLAN_NOT_FOUND':
      return '未找到对应的升级方案，请重新运行更新前体检生成新方案。';
    case 'SERVICE_UNAVAILABLE':
      return '更新助手后端服务暂不可用，请确认 DSH 宿主插件已正常加载。';
    case 'INVALID_YAML_SYNTAX':
    case 'UNSUPPORTED_YAML_ROOT':
      return 'cordis.patch.yml 语法异常，无法安全修改，请先通过快照回滚或 doctor 诊断修复。';
    case 'PREFERENCES_CORRUPT':
    case 'QUARANTINE_STORE_CORRUPT':
      return '本地元数据文件已损坏，请先运行 dsh-update-helper doctor --fix 诊断修复。';
    case 'PNPM_MINIMUM_RELEASE_AGE_VIOLATION':
    case 'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION':
      return 'pnpm 供应链冷却策略（minimum-release-age）拦截了新发布包的安装，自动定向放行重试后仍被策略拒绝，请检查本机 pnpm/npmrc 配置或稍后重试。';
    case 'PAYLOAD_TOO_LARGE':
      return '请求内容超出大小限制，请减少单次批量操作数量后重试。';
    case 'REQUEST_TIMEOUT':
      return '请求超时，请检查网络连接后重试。';
    case 'FORBIDDEN':
    case 'CSRF_REJECTED':
    case 'ORIGIN_FORBIDDEN':
    case 'CROSS_ORIGIN_FORBIDDEN':
      return '请求来源安全校验未通过，请在 DeepSeek Harness 应用内刷新重试。';
    case 'UNAUTHORIZED':
      return '当前会话未通过鉴权，请重新打开 DeepSeek Harness 设置页。';
    case 'ABORTED':
      return '请求已取消。';
    case 'NETWORK_ERROR':
      return '网络连接异常，请检查 DeepSeek Harness 宿主服务是否正常运行。';
    case 'FETCH_UNAVAILABLE':
      return '当前运行环境不支持网络请求。';
    case 'INVALID_JSON':
      return '服务端返回了无法解析的响应格式，请稍后重试。';
    case 'INVALID_REQUEST':
    case 'INVALID_PLUGIN_UPDATE_REQUEST':
    case 'INVALID_NPM_PACKAGE_NAME':
    case 'INVALID_SEMVER_VERSION':
    case 'INVALID_IDENTIFIER':
    case 'INVALID_GITHUB_SPEC':
      return hasCjk(cleanRaw) ? cleanRaw : '请求参数格式无效，请刷新页面后重试。';
    case 'INTERNAL_ERROR':
      return '宿主服务内部处理异常，请稍后重试或查看宿主日志。';
    default:
      if (hasCjk(cleanRaw)) {
        return cleanRaw;
      }
      if (
        /ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION|minimum[-_\s]?release[-_\s]?age\b/i.test(cleanRaw)
      ) {
        return 'pnpm 供应链冷却策略（minimum-release-age）拦截了新发布包的安装，自动定向放行重试后仍被策略拒绝，请检查本机 pnpm/npmrc 配置或稍后重试。';
      }
      if (status === 404) {
        return '请求的资源不存在，请刷新后重试。';
      }
      if (status === 409) {
        return '当前状态存在冲突，无法执行此操作，请刷新后重试。';
      }
      if (status === 503) {
        return '相关服务暂不可用，请稍后重试。';
      }
      return cleanRaw || '操作失败，请稍后重试。';
  }
}

/**
 * Localizes known execution/step error messages (such as pnpm minimum-release-age blocks)
 * while keeping already-Chinese messages and diagnostic errors intact.
 */
export function localizeExecutionError(rawError: string): string {
  const trimmed = rawError.trim();
  if (!trimmed || hasCjk(trimmed)) {
    return trimmed;
  }
  if (/ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION|minimum[-_\s]?release[-_\s]?age\b/i.test(trimmed)) {
    return 'pnpm 供应链冷却策略（minimum-release-age）拦截了新发布包的安装（自动定向放行重试后仍被策略拒绝或环境受限），请检查本机 pnpm/npmrc 配置或稍后重试。';
  }
  return trimmed;
}

/**
 * Localizes English compact tool-call summary notes for `PreflightToolCard`.
 */
export function localizeToolSummaryNote(note: string): string {
  const trimmed = note.trim();
  if (!trimmed || hasCjk(trimmed)) {
    return trimmed;
  }
  if (/Resolve\s+the\s+blocking\s+host\s+safety\s+gate/i.test(trimmed)) {
    return '请先修复上方阻塞性的主机安全门禁项，再生成并执行升级方案。';
  }
  if (
    /Review\s+the\s+compatibility\s+report/i.test(trimmed) ||
    /Open\s+(?:DSH\s+)?(?:Update\s+Helper\s+)?[Ss]ettings/i.test(trimmed) ||
    /review.*upgrade\s+plan/i.test(trimmed)
  ) {
    return '点击下方「打开更新体检详情」即可在 DSH 更新助手中确认插件处理策略并一键安全升级。';
  }
  if (/All\s+(?:checked\s+)?plugins?\s+(?:are|appear)\s+compatible/i.test(trimmed)) {
    return '全部已检测插件均已验证兼容，点击下方按钮即可一键安全升级。';
  }
  return trimmed;
}
