/**
 * Cordis entry point for the dsh-xhs-digest bundle.
 *
 * The core service is implemented separately in lib/index.mjs. This initial
 * scaffold deliberately registers no background jobs or network operations.
 */

/** @param {object} _ctx Cordis plugin context. */
export function apply(_ctx) {
  // TODO: connect lib/index.mjs after the core service is integrated.
}

export const name = 'dsh-xhs-digest';
