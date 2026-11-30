/**
 * Which of the overlay's lines are shown. The strip is bottom-anchored and
 * short: it is filled from the bottom with whole lines of the newest turns
 * (PRD 6.3: "the last 2 to 3 lines"). A turn that does not fit whole is cut
 * from the top, exactly between two lines of its text, so what shows of it is
 * whole lines and never a sliver of its header (M2-D-11, M3-D-09). Turns above
 * that one are not shown. Pure, so it is unit-tested without a layout engine.
 */
export type OverlayFit = {
  /** How many of the oldest turns are not shown at all. */
  hidden: number;
  /** Pixels to clip off the top of the caption area, so the cut falls between two lines. */
  topInset: number;
};

export const NO_FIT: OverlayFit = { hidden: 0, topInset: 0 };

export type OverlayRow = {
  /** Height of the whole turn (header and text). */
  height: number;
  /** Line height of its text; 0 when it could not be measured. */
  lineHeight: number;
  /** Height of its text. */
  textHeight: number;
  /** Space between the bottom of its text and the bottom of the turn. */
  belowText: number;
};

/**
 * @param rows       the turns, oldest first
 * @param available  height of the caption area
 */
export function planOverlayFit(rows: readonly OverlayRow[], available: number): OverlayFit {
  if (rows.length === 0 || available <= 0) return NO_FIT;
  let total = 0;
  let index = rows.length - 1;
  for (; index >= 0; index--) {
    if (total + rows[index]!.height > available + 0.5) break;
    total += rows[index]!.height;
  }
  if (index < 0) return NO_FIT;
  // `rows[index]` does not fit whole: as many whole lines of its text as there is room for.
  const row = rows[index]!;
  const newest = index === rows.length - 1;
  if (!(row.lineHeight > 0)) return { hidden: newest ? index : index + 1, topInset: 0 };
  const room = available - total - row.belowText;
  const linesOfText = Math.max(1, Math.round(row.textHeight / row.lineHeight));
  let lines = Math.min(linesOfText, Math.floor((room + 0.5) / row.lineHeight));
  // The newest turn always shows its last line, however small the strip.
  if (newest) lines = Math.max(1, lines);
  if (lines <= 0) return { hidden: index + 1, topInset: 0 };
  return { hidden: index, topInset: Math.max(0, Math.round(room - lines * row.lineHeight)) };
}
