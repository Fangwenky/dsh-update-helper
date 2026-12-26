import { apply, inject, name } from './plugin.js';

export {
  assertSameOriginRequest,
  buildUpgradeTargetInfo,
  createHostHttpRoutes,
  createHostRuntimeState,
  dispatchHostHttpRequest,
  type HostHttpApiDependencies,
  type HostRuntimeState,
  HttpApiError,
  MAX_BODY_BYTES,
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  registerHostHttpApi,
  safeOptionalHttpsUrl,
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
  apply,
  createUpdateHelperPlugin,
  type DshUpdateHelperPluginConfig,
  type DshUpdateHelperPluginHandle,
  type DshUpdateHelperServices,
  inject,
  name,
  probeHostService,
  resolveOptionalHostAdapters,
} from './plugin.js';

export default {
  name,
  inject,
  apply,
};
