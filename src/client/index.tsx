import React from 'react';
import { DSH_SLOT_IDS, type DshHostContextLike } from '../core/contracts.js';

/**
 * Stage 0 placeholder client entrypoint.
 * Stage 1 Lane D replaces this with the full DSH native React Settings UI and toolview card.
 */
export function PlaceholderPanel(): React.ReactElement {
  return React.createElement(
    'div',
    {
      className: 'du-root',
      style: {
        color: 'var(--dsw-alias-label-primary)',
        backgroundColor: 'var(--dsw-alias-bg-base)',
      },
    },
    'dsh-update-helper',
  );
}

export function apply(ctx: DshHostContextLike): void {
  ctx.slots?.inject('settings.section', {
    id: DSH_SLOT_IDS.SETTINGS_SECTION_ID,
    group: DSH_SLOT_IDS.SETTINGS_SECTION_GROUP,
    order: DSH_SLOT_IDS.SETTINGS_SECTION_ORDER,
    registrant: DSH_SLOT_IDS.REGISTRANT,
    component: PlaceholderPanel,
  });
}

export default {
  name: DSH_SLOT_IDS.REGISTRANT,
  apply,
};
