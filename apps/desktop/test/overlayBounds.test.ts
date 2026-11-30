import { describe, expect, it } from 'vitest';
import {
  clampToWorkArea,
  defaultOverlayBounds,
  displayKey,
  EMPTY_OVERLAY_STATE,
  OVERLAY_DEFAULT_SIZE,
  OVERLAY_MIN_SIZE,
  parseOverlayState,
  rememberOverlayBounds,
  resolveOverlayBounds,
  type DisplayInfo,
} from '../src/main/overlay/overlayBounds';

const LAPTOP: DisplayInfo = { id: 1, workArea: { x: 0, y: 33, width: 1728, height: 994 } };
const MONITOR: DisplayInfo = { id: 2, workArea: { x: 1728, y: 0, width: 2560, height: 1440 } };
const inside = (r: { x: number; y: number; width: number; height: number }, d: DisplayInfo): boolean =>
  r.x >= d.workArea.x && r.y >= d.workArea.y && r.x + r.width <= d.workArea.x + d.workArea.width && r.y + r.height <= d.workArea.y + d.workArea.height;

describe('overlay placement', () => {
  it('starts centred near the bottom of the primary display, like subtitles', () => {
    const resolved = resolveOverlayBounds(EMPTY_OVERLAY_STATE, [LAPTOP, MONITOR], 1)!;
    expect(resolved.display).toBe(LAPTOP);
    expect(resolved.bounds).toMatchObject(OVERLAY_DEFAULT_SIZE);
    expect(resolved.bounds.x + resolved.bounds.width / 2).toBe(LAPTOP.workArea.width / 2);
    expect(resolved.bounds.y).toBeGreaterThan(LAPTOP.workArea.y + LAPTOP.workArea.height / 2);
    expect(inside(resolved.bounds, LAPTOP)).toBe(true);
    expect(defaultOverlayBounds(LAPTOP.workArea)).toEqual(resolved.bounds);
  });

  it('remembers position and size per display, and the display it was last on', () => {
    let state = rememberOverlayBounds(EMPTY_OVERLAY_STATE, LAPTOP, { x: 100, y: 700, width: 600, height: 120 });
    state = rememberOverlayBounds(state, MONITOR, { x: 2000, y: 1200, width: 900, height: 200 });
    expect(resolveOverlayBounds(state, [LAPTOP, MONITOR], 1)).toEqual({ display: MONITOR, bounds: { x: 2000, y: 1200, width: 900, height: 200 } });
    // Monitor unplugged: back to the laptop, at the laptop's own remembered place.
    expect(resolveOverlayBounds(state, [LAPTOP], 1)).toEqual({ display: LAPTOP, bounds: { x: 100, y: 700, width: 600, height: 120 } });
    // Moving on the laptop does not disturb what the monitor remembers.
    state = rememberOverlayBounds(state, LAPTOP, { x: 300, y: 500, width: 600, height: 120 });
    expect(state.byDisplay[displayKey(MONITOR)]).toEqual({ x: 2000, y: 1200, width: 900, height: 200 });
    expect(state.lastDisplay).toBe(displayKey(LAPTOP));
  });

  it('treats a display whose resolution changed as new, and falls back to the default place', () => {
    const state = rememberOverlayBounds(EMPTY_OVERLAY_STATE, LAPTOP, { x: 1100, y: 800, width: 600, height: 120 });
    const scaled: DisplayInfo = { id: 1, workArea: { x: 0, y: 33, width: 1280, height: 720 } };
    const resolved = resolveOverlayBounds(state, [scaled], 1)!;
    expect(resolved.bounds).toEqual(defaultOverlayBounds(scaled.workArea));
    expect(inside(resolved.bounds, scaled)).toBe(true);
  });

  it('never returns bounds off-screen or below the minimum size', () => {
    expect(clampToWorkArea({ x: -500, y: 5000, width: 10, height: 10 }, LAPTOP.workArea)).toEqual({
      x: 0,
      y: 33 + 994 - OVERLAY_MIN_SIZE.height,
      ...OVERLAY_MIN_SIZE,
    });
    const huge = clampToWorkArea({ x: 0, y: 0, width: 9000, height: 9000 }, LAPTOP.workArea);
    expect(huge).toEqual(LAPTOP.workArea);
    const tiny: DisplayInfo = { id: 3, workArea: { x: 0, y: 0, width: 300, height: 60 } };
    expect(inside(resolveOverlayBounds(EMPTY_OVERLAY_STATE, [tiny], 3)!.bounds, tiny)).toBe(true);
  });

  it('has nowhere to go without a display', () => {
    expect(resolveOverlayBounds(EMPTY_OVERLAY_STATE, [], 1)).toBeNull();
  });

  it('reads a stored state defensively', () => {
    expect(parseOverlayState(null)).toEqual(EMPTY_OVERLAY_STATE);
    expect(parseOverlayState('x')).toEqual(EMPTY_OVERLAY_STATE);
    expect(
      parseOverlayState({ lastDisplay: 7, byDisplay: { good: { x: 1, y: 2, width: 3, height: 4, extra: 'dropped' }, bad: { x: 'one' }, worse: null } }),
    ).toEqual({ lastDisplay: null, byDisplay: { good: { x: 1, y: 2, width: 3, height: 4 } } });
    const state = rememberOverlayBounds(EMPTY_OVERLAY_STATE, LAPTOP, { x: 100, y: 700, width: 600, height: 120 });
    expect(parseOverlayState(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });
});
