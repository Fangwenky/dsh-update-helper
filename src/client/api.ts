import {
  API_BASE_PATH,
  API_ROUTES,
  type ApiErrorResponse,
  type ApplyPlanRequestDto,
  type CancelPendingDesktopHandoffResult,
  type CancelPendingPlanRequestDto,
  type CreatePlanRequestDto,
  type CreateSnapshotRequestDto,
  type PluginPinRequestDto,
  type PluginToggleRequestDto,
  type PreflightRequestDto,
  type QuarantineRestoreRequestDto,
  type RestoreQuarantinedResult,
  type RollbackRequestDto,
  type StatusResponseDto,
  type UpdatePluginsRequestDto,
} from '../core/contracts.js';
import type {
  PreflightReport,
  RollbackResult,
  SnapshotManifest,
  UpdatePluginsResult,
  UpgradeExecutionState,
  UpgradePlan,
} from '../core/types.js';
import { sanitizeHttpsUrl } from '../core/validators.js';
import { localizeApiErrorMessage } from './localize.js';

export interface ApiCallOptions {
  readonly signal?: AbortSignal;
}

export type ApiRequestOptions = ApiCallOptions;

export interface UpdateHelperApiClient {
  getStatus(
    options?: ApiCallOptions & { readonly profile?: string; readonly forceRefresh?: boolean },
  ): Promise<StatusResponseDto>;
  runPreflight(input?: PreflightRequestDto, options?: ApiCallOptions): Promise<PreflightReport>;
  togglePlugin(
    input: PluginToggleRequestDto,
    options?: ApiCallOptions,
  ): Promise<{ readonly packageName: string; readonly enabled: boolean }>;
  setPluginPinned(
    input: PluginPinRequestDto,
    options?: ApiCallOptions,
  ): Promise<{ readonly packageName: string; readonly pinned: boolean }>;
  updatePlugins(
    input: UpdatePluginsRequestDto,
    options?: ApiRequestOptions,
  ): Promise<UpdatePluginsResult>;
  restoreQuarantined(
    input: QuarantineRestoreRequestDto,
    options?: ApiCallOptions,
  ): Promise<RestoreQuarantinedResult>;
  listSnapshots(
    options?: ApiCallOptions & { readonly profile?: string },
  ): Promise<readonly SnapshotManifest[]>;
  createSnapshot(
    input?: CreateSnapshotRequestDto,
    options?: ApiCallOptions,
  ): Promise<SnapshotManifest>;
  rollback(input: RollbackRequestDto, options?: ApiCallOptions): Promise<RollbackResult>;
  createPlan(input: CreatePlanRequestDto, options?: ApiCallOptions): Promise<UpgradePlan>;
  applyPlan(input: ApplyPlanRequestDto, options?: ApiCallOptions): Promise<UpgradeExecutionState>;
  getExecutionState(options?: ApiCallOptions): Promise<UpgradeExecutionState | null>;
  cancelPendingDesktopHandoff?(
    input?: CancelPendingPlanRequestDto,
    options?: ApiCallOptions,
  ): Promise<CancelPendingDesktopHandoffResult>;
}

export interface CreateApiClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly basePath?: string;
  readonly baseUrl?: string;
}

export class UpdateHelperApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'UpdateHelperApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isApiErrorResponse(value: unknown): value is ApiErrorResponse {
  if (!isRecord(value) || value.ok !== false || !isRecord(value.error)) {
    return false;
  }
  return typeof value.error.code === 'string' && typeof value.error.message === 'string';
}

export function isAbortLikeError(error: unknown): boolean {
  if (error instanceof UpdateHelperApiError) {
    return error.code === 'ABORTED';
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

function normalizeError(error: unknown, fallbackStatus = 0): UpdateHelperApiError {
  if (error instanceof UpdateHelperApiError) {
    return error;
  }
  if (isAbortLikeError(error)) {
    return new UpdateHelperApiError('ABORTED', '请求已取消', fallbackStatus);
  }
  if (error instanceof Error) {
    return new UpdateHelperApiError(
      'NETWORK_ERROR',
      error.message || '网络请求失败',
      fallbackStatus,
    );
  }
  return new UpdateHelperApiError('UNKNOWN_ERROR', String(error), fallbackStatus);
}

const SUPPORTED_BASE_URI_PROTOCOLS = new Set(['http:', 'https:', 'dsh-app:', 'app:']);

/**
 * Resolves the default API base path for subpath-hosted DSH Web (when an explicit `<base href>`
 * or `baseUri` argument is present) and custom-protocol Electron (`dsh-app://`, `app://`)
 * deployments, while keeping root-relative `/dsh-update-helper/api` on SPA deep routes without
 * `<base href>`, `about:blank`, non-hierarchical URIs, or missing DOM.
 */
export function resolveDefaultApiBasePath(baseUri?: string, locationOrigin?: string): string {
  const hasExplicitBaseUri = baseUri !== undefined;
  const hasDocumentBaseElement =
    !hasExplicitBaseUri &&
    typeof document !== 'undefined' &&
    typeof document.querySelector === 'function' &&
    document.querySelector('base[href]') !== null;

  const rawBaseUri =
    baseUri ??
    (typeof document !== 'undefined' && typeof document.baseURI === 'string'
      ? document.baseURI
      : '');
  if (!rawBaseUri || rawBaseUri.trim().length === 0) {
    return API_BASE_PATH;
  }

  let baseParsed: URL;
  try {
    baseParsed = new URL(rawBaseUri);
  } catch {
    return API_BASE_PATH;
  }

  const protocol = baseParsed.protocol.toLowerCase();
  if (!SUPPORTED_BASE_URI_PROTOCOLS.has(protocol) || !baseParsed.host) {
    return API_BASE_PATH;
  }

  // Without an explicit caller `baseUri` or a DOM `<base href>` element, never inherit SPA deep
  // route path segments (e.g. `/settings/dsh-update-helper` -> `/settings/dsh-update-helper/api`).
  if (!hasExplicitBaseUri && !hasDocumentBaseElement) {
    if (protocol === 'http:' || protocol === 'https:') {
      return API_BASE_PATH;
    }
    try {
      return new URL(API_BASE_PATH, baseParsed).toString().replace(/\/+$/, '');
    } catch {
      return API_BASE_PATH;
    }
  }

  let resolved: URL;
  try {
    resolved = new URL('dsh-update-helper/api', baseParsed);
  } catch {
    return API_BASE_PATH;
  }

  const effectiveLocationOrigin =
    locationOrigin ??
    (typeof window !== 'undefined' && typeof window.location?.origin === 'string'
      ? window.location.origin
      : undefined);

  if (
    (protocol === 'http:' || protocol === 'https:') &&
    resolved.pathname === API_BASE_PATH &&
    effectiveLocationOrigin !== undefined &&
    resolved.origin.toLowerCase() === effectiveLocationOrigin.toLowerCase()
  ) {
    return API_BASE_PATH;
  }

  return resolved.toString().replace(/\/+$/, '');
}

function resolveRoute(route: string, explicitBase?: string): string {
  const effectiveBase = explicitBase ?? resolveDefaultApiBasePath();
  if (!effectiveBase || effectiveBase === API_BASE_PATH) {
    return route;
  }
  const trimmedBase = effectiveBase.replace(/\/+$/, '');
  const suffix = route.startsWith(API_BASE_PATH) ? route.slice(API_BASE_PATH.length) : route;
  return `${trimmedBase}${suffix}`;
}

function appendQuery(url: string, params: Record<string, string | undefined>): string {
  const entries = Object.entries(params).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0,
  );
  if (entries.length === 0) {
    return url;
  }
  const search = new URLSearchParams(entries);
  return `${url}?${search.toString()}`;
}

function unwrapPayload<T>(payload: unknown): T {
  if (isRecord(payload) && payload.ok === true && 'data' in payload) {
    return payload.data as T;
  }
  return payload as T;
}

export function isValidExecutionState(value: unknown): value is UpgradeExecutionState {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.executionId === 'string' &&
    typeof value.planId === 'string' &&
    typeof value.phase === 'string' &&
    Array.isArray(value.steps)
  );
}

function unwrapExecutionStatePayload(payload: unknown): UpgradeExecutionState | null {
  if (payload === null || payload === undefined) {
    return null;
  }
  if (isRecord(payload) && 'executionState' in payload) {
    const inner = payload.executionState;
    return isValidExecutionState(inner) ? inner : null;
  }
  return isValidExecutionState(payload) ? payload : null;
}

function unwrapSnapshotsPayload(payload: unknown): readonly SnapshotManifest[] {
  if (Array.isArray(payload)) {
    return payload as readonly SnapshotManifest[];
  }
  if (isRecord(payload) && Array.isArray(payload.snapshots)) {
    return payload.snapshots as readonly SnapshotManifest[];
  }
  return [];
}

export function createApiClient(options: CreateApiClientOptions = {}): UpdateHelperApiClient {
  const explicitFetch = options.fetchImpl;
  const basePath = options.baseUrl ?? options.basePath;

  async function requestJson<T>(
    method: 'GET' | 'POST',
    route: string,
    body?: unknown,
    callOptions?: ApiCallOptions,
    query?: Record<string, string | undefined>,
    allowNoContent = false,
  ): Promise<T> {
    const fetchFn = explicitFetch ?? globalThis.fetch?.bind(globalThis);
    if (typeof fetchFn !== 'function') {
      throw new UpdateHelperApiError('FETCH_UNAVAILABLE', '当前环境不支持网络请求', 0);
    }

    const url = appendQuery(resolveRoute(route, basePath), query ?? {});
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    const init: RequestInit = {
      method,
      credentials: 'same-origin',
      headers,
      signal: callOptions?.signal,
    };

    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }

    let response: Response;
    try {
      response = await fetchFn(url, init);
    } catch (error) {
      throw normalizeError(error, 0);
    }

    if (response.status === 204) {
      if (allowNoContent) {
        return null as T;
      }
      throw new UpdateHelperApiError('INVALID_JSON', '服务端返回了空响应体（HTTP 204）', 204);
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch (error) {
      throw normalizeError(error, response.status);
    }

    if (rawText.trim().length === 0) {
      if (!response.ok) {
        throw new UpdateHelperApiError(
          `HTTP_${response.status}`,
          `请求失败（HTTP ${response.status}）`,
          response.status,
        );
      }
      throw new UpdateHelperApiError('INVALID_JSON', '服务端返回了空响应体', response.status);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      if (!response.ok) {
        throw new UpdateHelperApiError(
          'HTTP_ERROR',
          rawText.slice(0, 200) || `请求失败（HTTP ${response.status}）`,
          response.status,
        );
      }
      throw new UpdateHelperApiError(
        'INVALID_JSON',
        '服务端返回了无法解析的响应格式',
        response.status,
      );
    }

    if (isApiErrorResponse(parsed)) {
      throw new UpdateHelperApiError(
        parsed.error.code,
        parsed.error.message,
        response.status,
        parsed.error.details,
      );
    }

    if (!response.ok) {
      const message =
        isRecord(parsed) && typeof parsed.message === 'string'
          ? parsed.message
          : isRecord(parsed) && typeof parsed.error === 'string'
            ? parsed.error
            : `请求失败（HTTP ${response.status}）`;
      throw new UpdateHelperApiError(`HTTP_${response.status}`, message, response.status, parsed);
    }

    return unwrapPayload<T>(parsed);
  }

  return {
    getStatus(callOptions) {
      return requestJson<StatusResponseDto>('GET', API_ROUTES.STATUS, undefined, callOptions, {
        profile: callOptions?.profile,
        forceRefresh: callOptions?.forceRefresh ? 'true' : undefined,
      });
    },
    runPreflight(input, callOptions) {
      return requestJson<PreflightReport>('POST', API_ROUTES.PREFLIGHT, input ?? {}, callOptions);
    },
    togglePlugin(input, callOptions) {
      return requestJson<{ readonly packageName: string; readonly enabled: boolean }>(
        'POST',
        API_ROUTES.PLUGIN_TOGGLE,
        input,
        callOptions,
      );
    },
    setPluginPinned(input, callOptions) {
      return requestJson<{ readonly packageName: string; readonly pinned: boolean }>(
        'POST',
        API_ROUTES.PLUGIN_PIN,
        input,
        callOptions,
      );
    },
    updatePlugins(input, callOptions) {
      return requestJson<UpdatePluginsResult>('POST', API_ROUTES.PLUGIN_UPDATE, input, callOptions);
    },
    restoreQuarantined(input, callOptions) {
      return requestJson<RestoreQuarantinedResult>(
        'POST',
        API_ROUTES.QUARANTINE_RESTORE,
        input,
        callOptions,
      );
    },
    async listSnapshots(callOptions) {
      const payload = await requestJson<unknown>(
        'GET',
        API_ROUTES.SNAPSHOTS,
        undefined,
        callOptions,
        {
          profile: callOptions?.profile,
        },
      );
      return unwrapSnapshotsPayload(payload);
    },
    createSnapshot(input, callOptions) {
      return requestJson<SnapshotManifest>('POST', API_ROUTES.SNAPSHOTS, input ?? {}, callOptions);
    },
    rollback(input, callOptions) {
      return requestJson<RollbackResult>('POST', API_ROUTES.ROLLBACK, input, callOptions);
    },
    createPlan(input, callOptions) {
      return requestJson<UpgradePlan>('POST', API_ROUTES.PLAN, input, callOptions);
    },
    applyPlan(input, callOptions) {
      return requestJson<UpgradeExecutionState>('POST', API_ROUTES.APPLY, input, callOptions);
    },
    async getExecutionState(callOptions) {
      const payload = await requestJson<unknown>(
        'GET',
        API_ROUTES.EXECUTION_STATE,
        undefined,
        callOptions,
        undefined,
        true,
      );
      return unwrapExecutionStatePayload(payload);
    },
    cancelPendingDesktopHandoff(input, callOptions) {
      return requestJson<CancelPendingDesktopHandoffResult>(
        'POST',
        API_ROUTES.PENDING_PLAN_CANCEL,
        input ?? {},
        callOptions,
      );
    },
  };
}

export const defaultApiClient: UpdateHelperApiClient = createApiClient();

/**
 * Safely validates an external URL via `sanitizeHttpsUrl`.
 * Returns `null` for non-https, malformed, javascript:, or credentialed URLs.
 */
export function toSafeHttpsUrl(rawUrl: string | undefined | null): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return null;
  }
  try {
    return sanitizeHttpsUrl(rawUrl);
  } catch {
    return null;
  }
}

export const DU_NAVIGATE_EVENT = 'dsh-update-helper:navigate';

export interface DuNavigationIntent {
  readonly view: 'preflight' | 'dashboard' | 'progress';
  readonly report?: PreflightReport;
  readonly targetDshVersion?: string;
  readonly profile?: string;
  readonly focusIncompatible?: boolean;
}

let pendingNavigationIntent: DuNavigationIntent | null = null;
let hostSettingsOpener: (() => void) | null = null;

/**
 * Registers a host settings opener and returns a scoped cleanup closure that
 * only clears the opener if it is still the active registration.
 */
export function registerHostSettingsOpener(opener: (() => void) | null): () => void {
  hostSettingsOpener = opener;
  return () => {
    if (opener !== null && hostSettingsOpener === opener) {
      hostSettingsOpener = null;
    }
  };
}

export function dispatchOpenPreflightView(
  report?: PreflightReport,
  options?: {
    readonly focusIncompatible?: boolean;
    readonly targetDshVersion?: string;
    readonly profile?: string;
  },
): void {
  const intent: DuNavigationIntent = {
    view: 'preflight',
    ...(report ? { report } : {}),
    ...(options?.targetDshVersion ? { targetDshVersion: options.targetDshVersion } : {}),
    ...(options?.profile ? { profile: options.profile } : {}),
    ...(options?.focusIncompatible !== undefined
      ? { focusIncompatible: options.focusIncompatible }
      : {}),
  };
  pendingNavigationIntent = intent;

  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent<DuNavigationIntent>(DU_NAVIGATE_EVENT, { detail: intent }),
    );
  }

  if (hostSettingsOpener) {
    try {
      hostSettingsOpener();
    } catch {
      // Host navigation hook errors must never break the chat toolview card.
    }
  }
}

export function consumePendingNavigationIntent(): DuNavigationIntent | null {
  const current = pendingNavigationIntent;
  pendingNavigationIntent = null;
  return current;
}

export function clearPendingNavigationIntent(): void {
  pendingNavigationIntent = null;
}

export function formatErrorMessage(error: unknown, fallback = '操作失败，请稍后重试'): string {
  if (error instanceof UpdateHelperApiError) {
    return localizeApiErrorMessage(error.code, error.message, error.status) || fallback;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}
