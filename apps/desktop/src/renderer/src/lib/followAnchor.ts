/**
 * What keeps still when the caption list changes height. Pure rules, used by
 * `CaptionList` and unit-tested on their own.
 *
 * Two kinds of change reach the list:
 *  - a CAPTION change: a new turn, a new sentence, a new in-progress line. While
 *    following, the view scrolls so the newest text stays at the bottom;
 *  - a DISPLAY change: a turn switches between its original and its translation,
 *    or a translation streams in. The text of an existing turn is swapped, so the
 *    turns ABOVE it must not move (TECH_DESIGN 3.8), also at the live edge.
 *
 * At the live edge the two pull against each other: pinning to the bottom after
 * a display change would move every turn above the changed one. So after a
 * display change the scroll position is HELD instead of pinned:
 *  - the turn got shorter: the space it gave up stays as empty room under the
 *    last line ("slack"), and the next caption text fills it before anything scrolls;
 *  - a turn above the last one got longer: the turns below it move down, the
 *    newest line may leave the view, and the next caption brings it back;
 *  - the LAST turn got longer: it is the live edge itself, so the view follows
 *    it, exactly as it does for new caption text.
 */
import type { TurnView } from '../state/transcript';

export type TurnsChange = {
  kind: 'none' | 'caption' | 'display';
  /** The last turn is among those that changed. */
  lastTurnChanged: boolean;
};

/** Compares two renders of the list by identity: a `TurnView` keeps its object until that turn changes. */
export function classifyTurnsChange(prev: readonly TurnView[], next: readonly TurnView[]): TurnsChange {
  if (prev === next) return { kind: 'none', lastTurnChanged: false };
  const lastTurnChanged = prev.length !== next.length || prev.at(-1) !== next.at(-1);
  if (prev.length !== next.length) return { kind: 'caption', lastTurnChanged };
  let display = false;
  for (let i = 0; i < next.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a === b) continue;
    if (a.turn.id !== b.turn.id || a.utterances !== b.utterances || a.partial !== b.partial) return { kind: 'caption', lastTurnChanged };
    display = true;
  }
  return { kind: display ? 'display' : 'none', lastTurnChanged: display && lastTurnChanged };
}

export type AnchorInput = {
  /** The list is following the live edge. */
  following: boolean;
  /** `pin`: the last change was a caption (or a jump, a resize, a new meeting). `hold`: it was a display change. */
  mode: 'pin' | 'hold';
  /** In `hold`: the display change was on the last turn. */
  holdOnLastTurn: boolean;
  /** Scroll position before the change (where the user, or the last pin, left it). */
  lastTop: number;
  /** Largest scroll position the content itself allows (content height minus viewport height, never negative). */
  maxTop: number;
  /** Empty room currently kept under the last line. */
  slack: number;
};

export type AnchorResult = {
  /**
   * Scroll position to set, or null to leave it alone. It is left alone whenever
   * nothing forces a move, so a scroll the user is in the middle of is never fought.
   */
  top: number | null;
  /** Empty room to keep under the last line so that `top` stays reachable. */
  slack: number;
};

export function resolveAnchor(input: AnchorInput): AnchorResult {
  const { following, mode, holdOnLastTurn, lastTop, maxTop, slack } = input;
  if (following && mode === 'pin') {
    // New caption text first fills the room a shortened turn left behind; only then does the view scroll.
    if (slack > 0 && maxTop < lastTop) return { top: lastTop, slack: lastTop - maxTop };
    return { top: maxTop, slack: 0 };
  }
  // Held (or not following at all): the position stays. If the content can no longer
  // reach it, room is added below instead of letting the turns above slide down.
  if (maxTop < lastTop) return { top: lastTop, slack: lastTop - maxTop };
  if (following && mode === 'hold' && holdOnLastTurn && maxTop > lastTop) return { top: maxTop, slack: 0 };
  return { top: null, slack: 0 };
}
