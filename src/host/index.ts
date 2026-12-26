import type { DshHostContextLike } from '../core/contracts.js';

export const name = 'dsh-update-helper';

/**
 * Stage 0 placeholder host entrypoint.
 * Stage 1 Lane C replaces this with the full Cordis plugin, HTTP API, and Model Tools.
 */
export function apply(_ctx: DshHostContextLike): void {
  // Intentionally minimal in Stage 0 contract-freeze milestone.
}

export default {
  name,
  apply,
};
