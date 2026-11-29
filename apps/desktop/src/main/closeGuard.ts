/**
 * Closing the last window must never leave a session capturing audio with
 * nothing on screen (PRD section 7: the listening indicator is persistent).
 * While a session is running, closing the last window asks first: confirming
 * stops the session (the meeting is saved with its end time) and then closes
 * the window; cancelling keeps the window and the session.
 *
 * No Electron import here, so the rule is unit-tested without a window.
 */
import type { SessionStatus } from '@shared/domain';

/** The part of a BrowserWindow the guard needs. */
export type ClosableWindow = {
  on(event: 'close', listener: (event: { preventDefault(): void }) => void): unknown;
  close(): void;
  isDestroyed(): boolean;
};

export type CloseGuardDeps<W extends ClosableWindow> = {
  sessionStatus: () => SessionStatus;
  /** The app is quitting: quit stops the session itself, so windows close without a question. */
  isQuitting: () => boolean;
  /** No other window would keep showing the session. */
  isLastWindow: (win: W) => boolean;
  /** Asks "Stop listening and close?". Resolves true to stop and close. */
  confirm: (win: W) => Promise<boolean>;
  /** Stops the session; resolves when it has fully stopped. */
  stop: () => Promise<unknown>;
  onError?: (err: unknown) => void;
};

export function guardClose<W extends ClosableWindow>(win: W, deps: CloseGuardDeps<W>): void {
  let allowed = false;
  let asking = false;
  win.on('close', (event) => {
    if (allowed || deps.isQuitting() || !deps.isLastWindow(win)) return;
    const status = deps.sessionStatus();
    if (status === 'idle' || status === 'error') return;
    event.preventDefault();
    if (asking) return; // one question at a time
    asking = true;
    void (async () => {
      try {
        // Already stopping: nothing to ask, just let it finish first.
        if (status !== 'stopping' && !(await deps.confirm(win))) return;
        await deps.stop();
        allowed = true;
        if (!win.isDestroyed()) win.close();
      } catch (err) {
        deps.onError?.(err);
      } finally {
        asking = false;
      }
    })();
  });
}
