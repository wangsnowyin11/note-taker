/**
 * Which windows must stay on screen. Pure rules, shared by the close guard of
 * the full window, by hiding the overlay, and by starting a session from the
 * tray or a hotkey. They keep PRD section 7 true with two windows: while a
 * session is running, at least one window shows the listening indicator.
 */
import type { SessionStatus } from '@shared/domain';

/** True while the app is, or is about to be, capturing audio. */
export function sessionIsRunning(status: SessionStatus): boolean {
  return status !== 'idle' && status !== 'error';
}

export type WindowsOnScreen = {
  /** The full window exists (minimized counts: it is in the Dock and one click away, as before the overlay existed). */
  mainOpen: boolean;
  overlayVisible: boolean;
};

/**
 * Closing the full window: is it the last window showing the session? If the
 * overlay is visible it is not, and the window closes without a question.
 */
export function isLastSessionWindow(closing: 'main' | 'overlay', windows: WindowsOnScreen): boolean {
  return closing === 'main' ? !windows.overlayVisible : !windows.mainOpen;
}

/**
 * Hiding the overlay. While a session runs and no full window is open, the
 * full window is opened first, so the indicator moves there instead of vanishing.
 */
export function planOverlayHide(status: SessionStatus, windows: WindowsOnScreen): 'hide' | 'open-main-then-hide' {
  return sessionIsRunning(status) && !windows.mainOpen ? 'open-main-then-hide' : 'hide';
}

/**
 * Starting a session from the tray or a hotkey with nothing on screen: the
 * overlay is shown first (PRD 6.3: the overlay is the default view in a call).
 */
export function planSessionStart(windows: WindowsOnScreen & { mainVisible: boolean }): 'none' | 'show-overlay' {
  return windows.overlayVisible || (windows.mainOpen && windows.mainVisible) ? 'none' : 'show-overlay';
}
