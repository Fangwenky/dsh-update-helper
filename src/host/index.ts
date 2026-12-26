import type { DshHostContextLike } from '../core/contracts.js';
import { createDefaultHostServices } from './bootstrap.js';
import {
  type DshUpdateHelperPluginConfig,
  type DshUpdateHelperPluginHandle,
  apply as applyPlugin,
  inject,
  name,
} from './plugin.js';

export {
  type BootstrappedHostServices,
  type DefaultHostServicesOptions,
  createDefaultHostServices,
  resolveDefaultCliBinPath,
} from './bootstrap.js';
export {
  assertSameOriginRequest,
  buildUpgradeTargetInfo,
  createHostHttpRoutes,
  createHostRuntimeState,
  DEFAULT_BODY_READ_TIMEOUT_MS,
  dispatchHostHttpRequest,
  type HostHttpApiDependencies,
  type HostRuntimeState,
  HttpApiError,
  MAX_BODY_BYTES,
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  registerHostHttpApi,
  safeOptionalHttpsUrl,
  type SameOriginOptions,
  sanitizeErrorMessage,
} from './httpApi.js';
export {
  createModelTools,
  type ModelToolsDependencies,
  type PreflightToolCardPayload,
  registerModelTools,
  type RollbackDiffSummary,
  type ToolApprovalHook,
  type ToolApprovalRequest,
} from './modelTools.js';
export {
  createUpdateHelperPlugin,
  type DshUpdateHelperPluginConfig,
  type DshUpdateHelperPluginHandle,
  type DshUpdateHelperServices,
  inject,
  name,
  probeHostService,
  resolveOptionalHostAdapters,
} from './plugin.js';

/**
 * Cordis Host plugin entrypoint that automatically wires real Lane A (`PreflightEngine`) and
 * Lane B (`TransactionService`) services when `config?.services === undefined`, while strictly
 * preserving explicit `config.services` overrides (including `{ preflight: undefined, tx: undefined }`
 * for degraded-mode testing).
 */
export function apply(
  ctx: DshHostContextLike,
  config?: DshUpdateHelperPluginConfig,
): DshUpdateHelperPluginHandle {
  const resolvedConfig: DshUpdateHelperPluginConfig =
    config?.services !== undefined
      ? config
      : {
          ...config,
          services: createDefaultHostServices({ hostContext: ctx }),
        };
  return applyPlugin(ctx, resolvedConfig);
}

export default {
  name,
  inject,
  apply,
};
