/**
 * Later-phase features that already have a reserved place in the layout.
 * Turning a flag on shows the (inert) affordance in that place; the features
 * themselves are not implemented here.
 */
export const FEATURES = {
  /** M2: per-turn translate button, in the fixed-width slot at the right of each turn header. Built (M2-F). */
  translateButton: true,
  /** M3: rolling key points, in the collapsible panel to the right of the captions. Built (M3-H). */
  keyPointsPanel: true,
} as const;
