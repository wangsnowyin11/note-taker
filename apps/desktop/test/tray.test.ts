import { describe, expect, it } from 'vitest';
import { IDLE_SESSION, type SessionSnapshot, type SessionStatus } from '@shared/domain';
import { trayIconBitmap } from '../src/main/tray/trayIcon';
import { trayModel, trayState, type TrayItem, type TrayState } from '../src/main/tray/trayModel';

const session = (patch: Partial<SessionSnapshot>): SessionSnapshot => ({ ...IDLE_SESSION, ...patch });
const item = (items: TrayItem[], id: string) => items.find((i) => i.kind === 'item' && i.id === id) as Extract<TrayItem, { kind: 'item' }>;

describe('menu-bar item', () => {
  it.each<[SessionStatus, TrayState, string]>([
    ['idle', 'idle', 'Not listening'],
    ['starting', 'working', 'Starting…'],
    ['listening', 'listening', 'Listening'],
    ['reconnecting', 'reconnecting', 'Listening (reconnecting to the speech service…)'],
    ['stopping', 'working', 'Stopping…'],
    ['error', 'error', 'Stopped: something went wrong'],
  ])('shows %s as %s: "%s"', (status, state, label) => {
    const model = trayModel(session({ status, mode: 'live' }), false);
    expect(trayState(status)).toBe(state);
    expect(model.state).toBe(state);
    expect(model.statusLabel).toBe(label);
    expect(model.tooltip).toBe(`Note Taker: ${label}`);
    expect(item(model.items, 'status')).toMatchObject({ label, enabled: false });
  });

  it('offers Start only when nothing runs and Stop only while something does', () => {
    const enabled = (status: SessionStatus): [boolean, boolean] => {
      const { items } = trayModel(session({ status }), false);
      return [item(items, 'start').enabled, item(items, 'stop').enabled];
    };
    expect(enabled('idle')).toEqual([true, false]);
    expect(enabled('error')).toEqual([true, false]);
    expect(enabled('starting')).toEqual([false, true]);
    expect(enabled('listening')).toEqual([false, true]);
    expect(enabled('reconnecting')).toEqual([false, true]);
    expect(enabled('stopping')).toEqual([false, false]);
  });

  it('always has Show Window, the overlay switch and Quit, in that order after Start and Stop', () => {
    const { items } = trayModel(session({ status: 'listening' }), true);
    expect(items.filter((i) => i.kind === 'item').map((i) => i.id)).toEqual(['status', 'start', 'stop', 'show-window', 'toggle-overlay', 'quit']);
    expect(item(items, 'toggle-overlay')).toMatchObject({ label: 'Show Overlay', checked: true, enabled: true });
    expect(item(trayModel(session({}), false).items, 'toggle-overlay').checked).toBe(false);
    expect(item(items, 'quit').enabled).toBe(true);
  });

  it('says when the session is a replay and when raw audio is being kept', () => {
    expect(trayModel(session({ status: 'listening', mode: 'replay' }), false).statusLabel).toBe('Listening (replay)');
    expect(trayModel(session({ status: 'listening', mode: 'live', keepingRawAudio: true }), false).statusLabel).toBe('Listening · keeping audio');
    expect(trayModel(session({ status: 'idle', keepingRawAudio: true }), false).statusLabel).toBe('Not listening');
  });
});

describe('menu-bar icon', () => {
  const STATES: TrayState[] = ['idle', 'working', 'listening', 'reconnecting', 'error'];
  const alphaSum = (pixels: Buffer): number => {
    let sum = 0;
    for (let i = 3; i < pixels.length; i += 4) sum += pixels[i]!;
    return sum;
  };

  it('has the right size and only black-with-alpha pixels (a macOS template image)', () => {
    for (const size of [16, 32]) {
      const pixels = trayIconBitmap('listening', size);
      expect(pixels).toHaveLength(size * size * 4);
      for (let i = 0; i < pixels.length; i += 4) expect(pixels[i]! + pixels[i + 1]! + pixels[i + 2]!).toBe(0);
    }
  });

  it('draws a different shape for every state, so they can be told apart without colour', () => {
    const drawn = STATES.map((state) => trayIconBitmap(state, 32).toString('base64'));
    expect(new Set(drawn).size).toBe(STATES.length);
    // Idle is a thin ring; listening is the full disc; the others lie between.
    const ink = Object.fromEntries(STATES.map((state) => [state, alphaSum(trayIconBitmap(state, 32))]));
    expect(ink.idle).toBeLessThan(ink.working!);
    expect(ink.reconnecting).toBeLessThan(ink.listening!);
    expect(ink.error).toBeLessThan(ink.listening!);
    // Nothing is drawn in the corners.
    expect(trayIconBitmap('listening', 16)[3]).toBe(0);
  });
});
