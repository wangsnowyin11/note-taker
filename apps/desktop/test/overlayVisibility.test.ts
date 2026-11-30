import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionStatus } from '@shared/domain';
import { guardClose } from '../src/main/closeGuard';
import { EMPTY_OVERLAY_STATE } from '../src/main/overlay/overlayBounds';
import { isLastSessionWindow, planOverlayHide, planSessionStart, sessionIsRunning } from '../src/main/overlay/visibility';
import { OverlayStateFile } from '../src/main/overlay/windowStateFile';

const RUNNING: SessionStatus[] = ['starting', 'listening', 'reconnecting', 'stopping'];

describe('which window must stay on screen', () => {
  it('counts a session as running from Start until it has stopped', () => {
    for (const status of RUNNING) expect(sessionIsRunning(status)).toBe(true);
    expect(sessionIsRunning('idle')).toBe(false);
    expect(sessionIsRunning('error')).toBe(false);
  });

  it('hiding the overlay opens the full window first when it is the only thing showing a running session', () => {
    for (const status of RUNNING) {
      expect(planOverlayHide(status, { mainOpen: false, overlayVisible: true })).toBe('open-main-then-hide');
      expect(planOverlayHide(status, { mainOpen: true, overlayVisible: true })).toBe('hide');
    }
    expect(planOverlayHide('idle', { mainOpen: false, overlayVisible: true })).toBe('hide');
    expect(planOverlayHide('error', { mainOpen: false, overlayVisible: true })).toBe('hide');
  });

  it('a session started from the tray or a hotkey shows the overlay unless a window is already visible', () => {
    expect(planSessionStart({ mainOpen: false, mainVisible: false, overlayVisible: false })).toBe('show-overlay');
    expect(planSessionStart({ mainOpen: true, mainVisible: false, overlayVisible: false })).toBe('show-overlay'); // minimized
    expect(planSessionStart({ mainOpen: true, mainVisible: true, overlayVisible: false })).toBe('none');
    expect(planSessionStart({ mainOpen: false, mainVisible: false, overlayVisible: true })).toBe('none');
  });
});

/** The full window's close guard (defect D-02) wired the way shell.ts wires it, with the overlay as the second window. */
function fullWindow(status: SessionStatus, overlayVisible: boolean) {
  const state = { status, overlayVisible, asked: 0, stops: 0, closed: false };
  let listener: (event: { preventDefault(): void }) => void = () => {};
  const win = {
    on: (_event: 'close', l: typeof listener) => void (listener = l),
    close(): void {
      let prevented = false;
      listener({ preventDefault: () => (prevented = true) });
      if (!prevented) state.closed = true;
    },
    isDestroyed: () => state.closed,
  };
  guardClose(win, {
    sessionStatus: () => state.status,
    isQuitting: () => false,
    isLastWindow: () => isLastSessionWindow('main', { mainOpen: true, overlayVisible: state.overlayVisible }),
    confirm: async () => {
      state.asked++;
      return true;
    },
    stop: async () => {
      state.stops++;
      state.status = 'idle';
    },
  });
  return { state, win, settle: (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0)) };
}

describe('close guard with the overlay', () => {
  it('closes the full window without a question while the overlay shows the session, and the session keeps running', async () => {
    const { state, win, settle } = fullWindow('listening', true);
    win.close();
    await settle();
    expect(state).toMatchObject({ closed: true, asked: 0, stops: 0, status: 'listening' });
  });

  it('still asks when the overlay is hidden: the full window is then the last one', async () => {
    const { state, win, settle } = fullWindow('listening', false);
    win.close();
    expect(state.closed).toBe(false);
    await settle();
    expect(state).toMatchObject({ asked: 1, stops: 1, closed: true, status: 'idle' });
  });

  it('asks again once the overlay has been hidden after an earlier close attempt', async () => {
    const { state, win, settle } = fullWindow('listening', false);
    state.overlayVisible = true;
    expect(isLastSessionWindow('main', { mainOpen: true, overlayVisible: true })).toBe(false);
    state.overlayVisible = false;
    win.close();
    await settle();
    expect(state.asked).toBe(1);
  });

  it('after the full window closed, the overlay is the last window, so hiding it brings the full window back', () => {
    expect(isLastSessionWindow('overlay', { mainOpen: false, overlayVisible: true })).toBe(true);
    expect(planOverlayHide('listening', { mainOpen: false, overlayVisible: true })).toBe('open-main-then-hide');
  });
});

describe('overlay window state file', () => {
  it('round-trips, and survives a missing or corrupt file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nt-overlay-'));
    try {
      const path = join(dir, 'nested', 'overlay-window.json');
      const file = new OverlayStateFile(path);
      expect(file.read()).toEqual(EMPTY_OVERLAY_STATE);
      const state = { lastDisplay: '1:1728x994', byDisplay: { '1:1728x994': { x: 10, y: 20, width: 600, height: 120 } } };
      file.write(state);
      expect(new OverlayStateFile(path).read()).toEqual(state);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(state);
      writeFileSync(path, '{ not json');
      expect(file.read()).toEqual(EMPTY_OVERLAY_STATE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
