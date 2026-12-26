import { DSH_SLOT_IDS, type DshHostContextLike } from '../core/contracts.js';
import {
  DU_NAVIGATE_EVENT,
  UpdateHelperApiError,
  clearPendingNavigationIntent,
  consumePendingNavigationIntent,
  createApiClient,
  defaultApiClient,
  dispatchOpenPreflightView,
  registerHostSettingsOpener,
  toSafeHttpsUrl,
} from './api.js';
import { DashboardView } from './components/DashboardView.js';
import { PreflightToolCard } from './components/PreflightToolCard.js';
import { PreflightView } from './components/PreflightView.js';
import { SnapshotDrawer } from './components/SnapshotDrawer.js';
import { UpgradeProgressView } from './components/UpgradeProgressView.js';
import { SettingsPanel } from './SettingsPanel.js';
import { DU_STYLES, DU_STYLE_ATTRIBUTE, mountDuStyles, useDuStyles } from './styles.js';

export const SETTINGS_SECTION_TITLE = '更新与插件管理' as const;

interface HostNavigationLike {
  readonly settings?: {
    readonly openSection?: (id: string) => void;
    readonly open?: (id?: string) => void;
  };
  readonly navigation?: {
    readonly openSettings?: (sectionId?: string) => void;
  };
  readonly router?: {
    readonly push?: (path: string) => void;
  };
}

function disposeHandle(handle: unknown): void {
  if (typeof handle === 'function') {
    (handle as () => void)();
  } else if (
    typeof handle === 'object' &&
    handle !== null &&
    'dispose' in handle &&
    typeof (handle as { dispose?: unknown }).dispose === 'function'
  ) {
    (handle as { dispose: () => void }).dispose();
  }
}

function resolveHostSettingsOpener(ctx: DshHostContextLike): (() => void) | null {
  const host = ctx as DshHostContextLike & HostNavigationLike;
  if (typeof host.settings?.openSection === 'function') {
    return () => host.settings?.openSection?.(DSH_SLOT_IDS.SETTINGS_SECTION_ID);
  }
  if (typeof host.settings?.open === 'function') {
    return () => host.settings?.open?.(DSH_SLOT_IDS.SETTINGS_SECTION_ID);
  }
  if (typeof host.navigation?.openSettings === 'function') {
    return () => host.navigation?.openSettings?.(DSH_SLOT_IDS.SETTINGS_SECTION_ID);
  }
  if (typeof host.router?.push === 'function') {
    return () => host.router?.push?.(`/settings/${DSH_SLOT_IDS.SETTINGS_SECTION_ID}`);
  }
  return null;
}

export function apply(ctx: DshHostContextLike): () => void {
  const disposables: unknown[] = [];

  registerHostSettingsOpener(resolveHostSettingsOpener(ctx));

  if (ctx.slots) {
    disposables.push(
      ctx.slots.inject('settings.section', {
        id: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
        group: DSH_SLOT_IDS.SETTINGS_SECTION_GROUP,
        order: DSH_SLOT_IDS.SETTINGS_SECTION_ORDER,
        registrant: DSH_SLOT_IDS.REGISTRANT,
        title: SETTINGS_SECTION_TITLE,
        component: SettingsPanel,
      }),
    );

    disposables.push(
      ctx.slots.inject('tool.call.toolview', {
        key: DSH_SLOT_IDS.TOOLVIEW_KEY,
        registrant: DSH_SLOT_IDS.REGISTRANT,
        component: PreflightToolCard,
      }),
    );
  }

  return () => {
    registerHostSettingsOpener(null);
    for (const handle of disposables) {
      disposeHandle(handle);
    }
  };
}

export {
  DU_NAVIGATE_EVENT,
  DU_STYLES,
  DU_STYLE_ATTRIBUTE,
  DashboardView,
  PreflightToolCard,
  PreflightView,
  SettingsPanel,
  SnapshotDrawer,
  UpdateHelperApiError,
  UpgradeProgressView,
  clearPendingNavigationIntent,
  consumePendingNavigationIntent,
  createApiClient,
  defaultApiClient,
  dispatchOpenPreflightView,
  mountDuStyles,
  toSafeHttpsUrl,
  useDuStyles,
};

export default {
  name: DSH_SLOT_IDS.REGISTRANT,
  apply,
};
