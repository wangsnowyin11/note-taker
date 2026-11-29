import { useSyncExternalStore } from 'react';
import type { MenuAction } from '@shared/index';
import { CAPTION_FONT_PX, CAPTION_LINE_PX } from './text';

/**
 * Caption text size (View > Zoom In / Zoom Out / Actual Size). Only the
 * captions scale; the controls around them keep their size, so the window's
 * layout holds at any zoom. The choice is remembered on this Mac.
 */
export const CAPTION_ZOOM_STEPS = [0.85, 1, 1.15, 1.3, 1.5, 1.75, 2] as const;
const STORAGE_KEY = 'noteTaker.captionZoom';

function nearestStep(value: number): number {
  return CAPTION_ZOOM_STEPS.reduce((best, step) => (Math.abs(step - value) < Math.abs(best - value) ? step : best), 1);
}

function load(): number {
  try {
    const stored = Number(globalThis.localStorage?.getItem(STORAGE_KEY));
    return Number.isFinite(stored) && stored > 0 ? nearestStep(stored) : 1;
  } catch {
    return 1;
  }
}

let zoom = load();
const listeners = new Set<() => void>();

function applyToDocument(): void {
  if (typeof document === 'undefined') return;
  const style = document.documentElement.style;
  style.setProperty('--caption-size', `${Math.round(CAPTION_FONT_PX * zoom * 10) / 10}px`);
  style.setProperty('--caption-line', `${Math.round(CAPTION_LINE_PX * zoom)}px`);
}
applyToDocument();

export function getCaptionZoom(): number {
  return zoom;
}

export function setCaptionZoom(value: number): void {
  const next = nearestStep(value);
  if (next === zoom) return;
  zoom = next;
  applyToDocument();
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, String(zoom));
  } catch {
    // Not remembered; the size still applies until the window closes.
  }
  listeners.forEach((listener) => listener());
}

/** Applies a View-menu zoom item. Other menu actions are ignored. */
export function applyZoomAction(action: MenuAction): void {
  const index = CAPTION_ZOOM_STEPS.indexOf(zoom as (typeof CAPTION_ZOOM_STEPS)[number]);
  if (action === 'caption-zoom-in') setCaptionZoom(CAPTION_ZOOM_STEPS[Math.min(index + 1, CAPTION_ZOOM_STEPS.length - 1)]!);
  else if (action === 'caption-zoom-out') setCaptionZoom(CAPTION_ZOOM_STEPS[Math.max(index - 1, 0)]!);
  else if (action === 'caption-zoom-reset') setCaptionZoom(1);
}

export function useCaptionZoom(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getCaptionZoom,
    getCaptionZoom,
  );
}
