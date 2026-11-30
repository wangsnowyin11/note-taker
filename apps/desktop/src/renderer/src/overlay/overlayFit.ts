/**
 * Which of the overlay's turns are shown. The strip is bottom-anchored and
 * short, so the oldest turn often does not fit. It is then left out as a whole
 * rather than cut through its header (M2-D-11). Only when the newest turn alone
 * is taller than the strip is text cut, and then exactly between two lines.
 * Pure, so it is unit-tested without a layout engine.
 */
export type OverlayFit = {
  /** How many of the oldest turns are not shown. */
  hidden: number;
  /** Pixels to clip off the top of the caption area, so the cut falls between two lines. */
  topInset: number;
};

export const NO_FIT: OverlayFit = { hidden: 0, topInset: 0 };

/**
 * @param heights    height of each turn, oldest first
 * @param available  height of the caption area
 * @param lastTurn   for the newest turn: its line height, and the space between the bottom of its text and the bottom of the area
 */
export function planOverlayFit(heights: readonly number[], available: number, lastTurn: { lineHeight: number; belowText: number }): OverlayFit {
  if (heights.length === 0 || available <= 0) return NO_FIT;
  let total = 0;
  let fits = 0;
  for (let i = heights.length - 1; i >= 0; i--) {
    if (total + heights[i]! > available + 0.5) break;
    total += heights[i]!;
    fits++;
  }
  if (fits > 0) return { hidden: heights.length - fits, topInset: 0 };
  // Even the newest turn is too tall: show as many whole lines of it as fit, newest at the bottom.
  const { lineHeight, belowText } = lastTurn;
  if (!(lineHeight > 0)) return { hidden: heights.length - 1, topInset: 0 };
  const room = available - belowText;
  const lines = Math.max(1, Math.floor((room + 0.5) / lineHeight));
  return { hidden: heights.length - 1, topInset: Math.max(0, Math.round(room - lines * lineHeight)) };
}
