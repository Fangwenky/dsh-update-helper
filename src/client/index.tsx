import React from 'react';
import {
  DSH_SLOT_IDS,
  type DshHostContextLike,
  type DshSlotsLike,
  safeGetOptionalService,
} from '../core/contracts.js';
import {
  DU_NAVIGATE_EVENT,
  UpdateHelperApiError,
  clearPendingNavigationIntent,
  consumePendingNavigationIntent,
  createApiClient,
  defaultApiClient,
  dispatchOpenPreflightView,
  isAbortLikeError,
  isValidExecutionState,
  registerHostSettingsOpener,
  resolveDefaultApiBasePath,
  toSafeHttpsUrl,
} from './api.js';
import { DashboardView } from './components/DashboardView.js';
import { PreflightToolCard, type PreflightToolCardProps } from './components/PreflightToolCard.js';
import { PreflightView } from './components/PreflightView.js';
import { SnapshotDrawer } from './components/SnapshotDrawer.js';
import { UpgradeProgressView } from './components/UpgradeProgressView.js';
import { SettingsPanel } from './SettingsPanel.js';
import { DU_STYLES, DU_STYLE_ATTRIBUTE, mountDuStyles, useDuStyles } from './styles.js';

export const SETTINGS_SECTION_TITLE = 'DSH 更新助手' as const;
export const PLUGINS_TAB_TITLE = '更新助手' as const;

export const inject = ['slots'] as const;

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
  try {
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
  } catch {
    // Teardown errors from a single host slot handle must not abort remaining cleanups.
  }
}

function resolveHostSettingsOpener(ctx: DshHostContextLike): (() => void) | null {
  try {
    const settings = safeGetOptionalService<HostNavigationLike['settings']>(ctx, 'settings');
    if (typeof settings?.openSection === 'function') {
      return () => settings.openSection?.(DSH_SLOT_IDS.SETTINGS_SECTION_ID);
    }
    if (typeof settings?.open === 'function') {
      return () => settings.open?.(DSH_SLOT_IDS.SETTINGS_SECTION_ID);
    }
    const navigation = safeGetOptionalService<HostNavigationLike['navigation']>(ctx, 'navigation');
    if (typeof navigation?.openSettings === 'function') {
      return () => navigation.openSettings?.(DSH_SLOT_IDS.SETTINGS_SECTION_ID);
    }
    const router = safeGetOptionalService<HostNavigationLike['router']>(ctx, 'router');
    if (typeof router?.push === 'function') {
      return () => router.push?.(`/settings/${DSH_SLOT_IDS.SETTINGS_SECTION_ID}`);
    }
  } catch {
    // Optional navigation lookup must never throw or block slot registration.
  }
  return null;
}

function resolveSlotsService(ctx: DshHostContextLike): DshSlotsLike | undefined {
  const fromOptional = safeGetOptionalService<DshSlotsLike>(ctx, 'slots');
  if (fromOptional) {
    return fromOptional;
  }
  try {
    return ctx.slots;
  } catch {
    return undefined;
  }
}

export function apply(ctx: DshHostContextLike): () => void {
  const disposables: unknown[] = [];
  let disposed = false;
  let slotsRegistered = false;
  let cleanupHostOpener: () => void = () => undefined;

  const rollbackDisposables = (): void => {
    const handles = disposables.splice(0, disposables.length);
    for (const handle of handles) {
      disposeHandle(handle);
    }
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    cleanupHostOpener();
    clearPendingNavigationIntent();
    rollbackDisposables();
  };

  const registerSlots = (slots: DshSlotsLike): void => {
    if (disposed || slotsRegistered) {
      return;
    }
    slotsRegistered = true;

    try {
      if (typeof slots.register === 'function') {
        const registerSlot = slots.register.bind(slots);

        const settingsHandle = slots.inject('settings.section', () => {
          if (disposed) {
            return undefined;
          }
          return registerSlot(
            {
              name: 'settings.section',
              id: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
              order: DSH_SLOT_IDS.SETTINGS_SECTION_ORDER,
              label: () => SETTINGS_SECTION_TITLE,
            },
            () => React.createElement(SettingsPanel),
          );
        });
        disposables.push(settingsHandle);

        const settingsIconHandle = slots.inject('settings.section.icon', () => {
          if (disposed) {
            return undefined;
          }
          return registerSlot(
            {
              name: 'settings.section.icon',
              id: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
            },
            () =>
              React.createElement(
                'svg',
                {
                  width: 16,
                  height: 16,
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 2,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                  'aria-hidden': 'true',
                },
                React.createElement('path', {
                  d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
                }),
                React.createElement('path', {
                  d: 'M12 16V8',
                }),
                React.createElement('path', {
                  d: 'M9 11l3-3 3 3',
                }),
              ),
          );
        });
        disposables.push(settingsIconHandle);

        const pluginsTabHandle = slots.inject('plugins.tab', () => {
          if (disposed) {
            return undefined;
          }
          return registerSlot(
            {
              name: 'plugins.tab',
              id: DSH_SLOT_IDS.PLUGINS_TAB_ID,
              order: DSH_SLOT_IDS.PLUGINS_TAB_ORDER,
              label: () => PLUGINS_TAB_TITLE,
            },
            () => React.createElement(SettingsPanel),
          );
        });
        disposables.push(pluginsTabHandle);

        const toolHandle = slots.inject('tool.call.toolview', () => {
          if (disposed) {
            return undefined;
          }
          return registerSlot(
            {
              name: 'tool.call.toolview',
              key: DSH_SLOT_IDS.TOOLVIEW_KEY,
              registrant: DSH_SLOT_IDS.REGISTRANT,
            },
            (props: PreflightToolCardProps) => React.createElement(PreflightToolCard, props),
          );
        });
        disposables.push(toolHandle);
      } else {
        const settingsHandle = slots.inject('settings.section', {
          id: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
          group: DSH_SLOT_IDS.SETTINGS_SECTION_GROUP,
          order: DSH_SLOT_IDS.SETTINGS_SECTION_ORDER,
          registrant: DSH_SLOT_IDS.REGISTRANT,
          title: SETTINGS_SECTION_TITLE,
          component: SettingsPanel,
        });
        disposables.push(settingsHandle);

        const toolHandle = slots.inject('tool.call.toolview', {
          key: DSH_SLOT_IDS.TOOLVIEW_KEY,
          registrant: DSH_SLOT_IDS.REGISTRANT,
          component: PreflightToolCard,
        });
        disposables.push(toolHandle);
      }
    } catch (error) {
      slotsRegistered = false;
      rollbackDisposables();
      cleanupHostOpener();
      throw error;
    }
  };

  try {
    try {
      cleanupHostOpener = registerHostSettingsOpener(resolveHostSettingsOpener(ctx));
    } catch {
      cleanupHostOpener = () => undefined;
    }

    const immediateSlots = resolveSlotsService(ctx);
    if (immediateSlots) {
      registerSlots(immediateSlots);
    } else if (typeof ctx.inject === 'function') {
      const injectHandle = ctx.inject(['slots'], (injectedCtx) => {
        if (disposed) {
          return;
        }
        const injectedSlots = resolveSlotsService(injectedCtx);
        if (injectedSlots) {
          try {
            registerSlots(injectedSlots);
          } catch (err) {
            console.error('[dsh-update-helper] client apply failed:', err);
          }
        }
      });
      if (injectHandle !== undefined) {
        disposables.push(injectHandle);
      }
    }
    if (typeof ctx.effect === 'function') {
      const effectHandle = ctx.effect(() => dispose);
      if (effectHandle !== undefined) {
        disposables.push(effectHandle);
      }
    } else if (typeof ctx.on === 'function') {
      const offDispose = ctx.on('dispose', dispose, { prepend: false });
      if (offDispose !== undefined) {
        disposables.push(offDispose);
      }
    }
  } catch (err) {
    console.error('[dsh-update-helper] client apply failed:', err);
    rollbackDisposables();
    cleanupHostOpener();
  }

  return dispose;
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
  isAbortLikeError,
  isValidExecutionState,
  mountDuStyles,
  registerHostSettingsOpener,
  resolveDefaultApiBasePath,
  toSafeHttpsUrl,
  useDuStyles,
};

export default {
  name: DSH_SLOT_IDS.REGISTRANT,
  inject,
  apply,
};
