import { describe, expect, it } from 'vitest';
import type { SessionStatus } from '@shared/domain';
import { guardClose } from '../src/main/closeGuard';

function setup(initial: SessionStatus) {
  const state = { status: initial, quitting: false, last: true, answer: true, asked: 0, stops: 0, closed: false };
  let listener: (event: { preventDefault(): void }) => void = () => {};
  const win = {
    on: (_event: 'close', l: typeof listener) => void (listener = l),
    /** Like BrowserWindow.close(): fires `close`, and closes unless prevented. */
    close(): void {
      let prevented = false;
      listener({ preventDefault: () => (prevented = true) });
      if (!prevented) state.closed = true;
    },
    isDestroyed: () => state.closed,
  };
  guardClose(win, {
    sessionStatus: () => state.status,
    isQuitting: () => state.quitting,
    isLastWindow: () => state.last,
    confirm: async () => {
      state.asked++;
      return state.answer;
    },
    stop: async () => {
      state.stops++;
      state.status = 'idle';
    },
  });
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  return { state, win, settle };
}

describe('closing the last window during a session', () => {
  it('closes at once when no session is running', () => {
    for (const status of ['idle', 'error'] as const) {
      const { state, win } = setup(status);
      win.close();
      expect(state).toMatchObject({ closed: true, asked: 0, stops: 0 });
    }
  });

  it.each(['starting', 'listening', 'reconnecting'] as const)('asks while %s; confirming stops the session, then closes', async (status) => {
    const { state, win, settle } = setup(status);
    win.close();
    expect(state.closed).toBe(false);
    await settle();
    expect(state).toMatchObject({ asked: 1, stops: 1, closed: true, status: 'idle' });
  });

  it('cancelling keeps the window and the session, and the next close asks again', async () => {
    const { state, win, settle } = setup('listening');
    state.answer = false;
    win.close();
    await settle();
    expect(state).toMatchObject({ asked: 1, stops: 0, closed: false, status: 'listening' });
    win.close();
    await settle();
    expect(state.asked).toBe(2);
  });

  it('asks only once while the question is open', async () => {
    const { state, win, settle } = setup('listening');
    win.close();
    win.close();
    await settle();
    expect(state).toMatchObject({ asked: 1, stops: 1, closed: true });
  });

  it('does not ask while the session is already stopping, but closes only after it stopped', async () => {
    const { state, win, settle } = setup('stopping');
    win.close();
    expect(state.closed).toBe(false);
    await settle();
    expect(state).toMatchObject({ asked: 0, stops: 1, closed: true });
  });

  it('does not ask when the app is quitting or another window stays open', () => {
    const quit = setup('listening');
    quit.state.quitting = true;
    quit.win.close();
    expect(quit.state).toMatchObject({ closed: true, asked: 0 });
    const other = setup('listening');
    other.state.last = false;
    other.win.close();
    expect(other.state).toMatchObject({ closed: true, asked: 0, stops: 0 });
  });
});
