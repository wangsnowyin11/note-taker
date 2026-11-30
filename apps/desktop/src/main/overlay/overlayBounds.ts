/**
 * Where the compact overlay goes. Pure: no Electron import, so the rules are
 * unit-tested with made-up displays.
 *
 * The position and size are remembered per display (a laptop screen and an
 * external monitor each keep their own), together with the display the
 * overlay was last on.
 */
export type Rect = { x: number; y: number; width: number; height: number };
export type DisplayInfo = { id: number; workArea: Rect };

export type OverlayWindowState = {
  /** `displayKey` of the display the overlay was last on. */
  lastDisplay: string | null;
  byDisplay: Record<string, Rect>;
};

export const EMPTY_OVERLAY_STATE: OverlayWindowState = { lastDisplay: null, byDisplay: {} };
export const OVERLAY_MIN_SIZE = { width: 360, height: 84 } as const;
export const OVERLAY_DEFAULT_SIZE = { width: 760, height: 148 } as const;
const DEFAULT_BOTTOM_MARGIN = 56;

/** A display is "the same" when it has the same id and the same usable size (a resolution change resets it). */
export function displayKey(display: DisplayInfo): string {
  return `${display.id}:${display.workArea.width}x${display.workArea.height}`;
}

/** Like subtitles: centred, near the bottom of the screen. */
export function defaultOverlayBounds(workArea: Rect): Rect {
  const width = Math.min(OVERLAY_DEFAULT_SIZE.width, workArea.width);
  const height = Math.min(OVERLAY_DEFAULT_SIZE.height, workArea.height);
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + workArea.height - height - Math.min(DEFAULT_BOTTOM_MARGIN, workArea.height - height)),
    width,
    height,
  };
}

/** Fits a rectangle inside a work area: never smaller than the minimum, never off-screen. */
export function clampToWorkArea(rect: Rect, workArea: Rect): Rect {
  const width = Math.round(Math.min(Math.max(rect.width, OVERLAY_MIN_SIZE.width), workArea.width));
  const height = Math.round(Math.min(Math.max(rect.height, OVERLAY_MIN_SIZE.height), workArea.height));
  const x = Math.round(Math.min(Math.max(rect.x, workArea.x), workArea.x + workArea.width - width));
  const y = Math.round(Math.min(Math.max(rect.y, workArea.y), workArea.y + workArea.height - height));
  return { x, y, width, height };
}

/**
 * The display and bounds to show the overlay at: the display it was last on
 * if that display is still connected (otherwise the primary one), at the
 * bounds remembered for that display (otherwise the default place).
 */
export function resolveOverlayBounds(
  state: OverlayWindowState,
  displays: readonly DisplayInfo[],
  primaryId: number,
): { display: DisplayInfo; bounds: Rect } | null {
  const display =
    displays.find((d) => displayKey(d) === state.lastDisplay) ?? displays.find((d) => d.id === primaryId) ?? displays[0];
  if (!display) return null;
  const saved = state.byDisplay[displayKey(display)];
  return { display, bounds: saved ? clampToWorkArea(saved, display.workArea) : defaultOverlayBounds(display.workArea) };
}

export function rememberOverlayBounds(state: OverlayWindowState, display: DisplayInfo, bounds: Rect): OverlayWindowState {
  const key = displayKey(display);
  return { lastDisplay: key, byDisplay: { ...state.byDisplay, [key]: clampToWorkArea(bounds, display.workArea) } };
}

function isRect(value: unknown): value is Rect {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return ['x', 'y', 'width', 'height'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]));
}

/** Reads a stored state defensively: anything malformed is dropped. */
export function parseOverlayState(value: unknown): OverlayWindowState {
  if (typeof value !== 'object' || value === null) return EMPTY_OVERLAY_STATE;
  const input = value as Record<string, unknown>;
  const byDisplay: Record<string, Rect> = {};
  if (typeof input.byDisplay === 'object' && input.byDisplay !== null) {
    for (const [key, rect] of Object.entries(input.byDisplay)) {
      if (isRect(rect)) byDisplay[key] = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }
  }
  return { lastDisplay: typeof input.lastDisplay === 'string' ? input.lastDisplay : null, byDisplay };
}
