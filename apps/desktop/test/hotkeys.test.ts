import { describe, expect, it, vi } from 'vitest';
import {
  acceleratorFromKeyEvent,
  DEFAULT_HOTKEYS,
  formatAccelerator,
  HOTKEY_ACTIONS,
  HOTKEY_INFO,
  normalizeAccelerator,
  reservedReason,
  validateHotkeys,
  type HotkeyAction,
} from '@shared/hotkeys';
import { HotkeyService } from '../src/main/hotkeys/hotkeyService';

/** Stands in for Electron's globalShortcut. `taken` are shortcuts another app holds. */
function fakeGlobalShortcut(taken: string[] = []) {
  const callbacks = new Map<string, () => void>();
  return {
    callbacks,
    register: vi.fn((accelerator: string, callback: () => void): boolean => {
      if (taken.includes(accelerator) || callbacks.has(accelerator)) return false;
      callbacks.set(accelerator, callback);
      return true;
    }),
    unregister: vi.fn((accelerator: string) => void callbacks.delete(accelerator)),
    press: (accelerator: string) => callbacks.get(accelerator)?.(),
  };
}

const key = (code: string, mods: Partial<Record<'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey', boolean>> = {}) => ({
  code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

describe('accelerators', () => {
  it('normalizes spelling and modifier order', () => {
    expect(normalizeAccelerator('alt+ctrl+s')).toBe('Control+Alt+S');
    expect(normalizeAccelerator('Cmd+Shift+option+f5')).toBe('Alt+Shift+Command+F5');
    expect(normalizeAccelerator('Control + Alt + Space')).toBe('Control+Alt+Space');
    expect(normalizeAccelerator('F9')).toBe('F9');
  });

  it.each(['', 'S', 'Shift+S', 'Control+Alt', 'Control+Alt+S+T', 'Control+Control+S', 'Control+Alt+Enter', 'Control++S', 'F25', 42, null])(
    'rejects %j',
    (text) => expect(normalizeAccelerator(text)).toBeNull(),
  );

  it('reads a key press by its physical key, so Option does not change the letter', () => {
    expect(acceleratorFromKeyEvent(key('KeyS', { ctrlKey: true, altKey: true }))).toBe('Control+Alt+S');
    expect(acceleratorFromKeyEvent(key('Digit2', { metaKey: true, shiftKey: true }))).toBe('Shift+Command+2');
    expect(acceleratorFromKeyEvent(key('ArrowUp', { ctrlKey: true, altKey: true }))).toBe('Control+Alt+Up');
    expect(acceleratorFromKeyEvent(key('F8'))).toBe('F8');
    // Only modifiers so far, a bare letter, or a key that cannot be a shortcut.
    expect(acceleratorFromKeyEvent(key('ControlLeft', { ctrlKey: true }))).toBeNull();
    expect(acceleratorFromKeyEvent(key('KeyS'))).toBeNull();
    expect(acceleratorFromKeyEvent(key('Enter', { ctrlKey: true }))).toBeNull();
  });

  it('formats for the Mac and for other systems', () => {
    expect(formatAccelerator('Control+Alt+S', true)).toBe('⌃⌥S');
    expect(formatAccelerator('Shift+Command+Up', true)).toBe('⇧⌘↑');
    expect(formatAccelerator('Control+Alt+S', false)).toBe('Ctrl+Alt+S');
  });

  it('keeps standard shortcuts and the app menu out of reach', () => {
    expect(reservedReason('Command+C')).toMatch(/standard shortcut/);
    expect(reservedReason('Control+V')).toMatch(/standard shortcut/);
    expect(reservedReason('Shift+Command+1')).toMatch(/menu item/);
    expect(reservedReason('Control+Alt+S')).toBeNull();
    expect(reservedReason('Shift+Command+O')).toBeNull();
  });
});

describe('hotkey table validation', () => {
  it('accepts the defaults, which are valid, distinct and not reserved', () => {
    expect(validateHotkeys(DEFAULT_HOTKEYS)).toEqual({ ok: true, hotkeys: DEFAULT_HOTKEYS });
    expect(DEFAULT_HOTKEYS.bookmark).toBe('Control+Alt+B'); // available since M3
    expect(HOTKEY_ACTIONS.every((action) => HOTKEY_INFO[action].available)).toBe(true);
  });

  it('fills a missing action with its default and keeps an explicit null', () => {
    const result = validateHotkeys({ toggleSession: 'ctrl+alt+l', translateLatest: null, unknown: 'F1' });
    expect(result).toEqual({ ok: true, hotkeys: { ...DEFAULT_HOTKEYS, toggleSession: 'Control+Alt+L', translateLatest: null } });
  });

  it('detects two actions on one shortcut, however it is spelled', () => {
    const result = validateHotkeys({ ...DEFAULT_HOTKEYS, toggleOverlay: 'alt+control+s' }, true);
    expect(result).toEqual({ ok: false, reason: 'Shortcut ⌃⌥S is already used for "Start or stop listening".' });
    const reserved = validateHotkeys({ ...DEFAULT_HOTKEYS, bookmark: 'Control+Alt+T' });
    expect(reserved.ok).toBe(false); // the bookmark shortcut counts like any other
  });

  it('refuses a reserved or malformed shortcut with a sentence', () => {
    expect(validateHotkeys({ ...DEFAULT_HOTKEYS, toggleSession: 'Command+Q' }, true)).toEqual({
      ok: false,
      reason: 'Shortcut ⌘Q cannot be used: it would replace a standard shortcut (such as copy, paste or quit) in every app.',
    });
    const bad = validateHotkeys({ ...DEFAULT_HOTKEYS, toggleSession: 'banana' });
    expect(bad.ok === false && bad.reason).toMatch(/^Shortcut for "Start or stop listening" is not valid/);
    expect(validateHotkeys(['Control+Alt+S']).ok).toBe(false);
  });
});

describe('HotkeyService', () => {
  const setup = (taken: string[] = []) => {
    const registry = fakeGlobalShortcut(taken);
    const run = vi.fn<(action: HotkeyAction) => void>();
    return { registry, run, service: new HotkeyService(registry, run) };
  };

  it('registers every available action and runs it when its shortcut is pressed', () => {
    const { registry, run, service } = setup();
    const status = service.apply(DEFAULT_HOTKEYS);
    expect(status).toEqual([
      { action: 'toggleSession', accelerator: 'Control+Alt+S', state: 'registered' },
      { action: 'toggleOverlay', accelerator: 'Control+Alt+O', state: 'registered' },
      { action: 'translateLatest', accelerator: 'Control+Alt+T', state: 'registered' },
      { action: 'bookmark', accelerator: 'Control+Alt+B', state: 'registered' },
      { action: 'catchUp', accelerator: 'Control+Alt+C', state: 'registered' }, // M3-H
      { action: 'explainLatest', accelerator: null, state: 'disabled' }, // M4: optional, no shortcut until the user sets one
    ]);
    registry.press('Control+Alt+O');
    registry.press('Control+Alt+T');
    expect(run.mock.calls).toEqual([['toggleOverlay'], ['translateLatest']]);
  });

  it('registers the bookmark shortcut (M3) and runs it', () => {
    const { registry, run, service } = setup();
    service.apply(DEFAULT_HOTKEYS);
    registry.press('Control+Alt+B');
    expect(run).toHaveBeenCalledExactlyOnceWith('bookmark');
    expect(service.apply({ ...DEFAULT_HOTKEYS, bookmark: null }).find((s) => s.action === 'bookmark')).toEqual({ action: 'bookmark', accelerator: null, state: 'disabled' });
    expect([...registry.callbacks.keys()]).not.toContain('Control+Alt+B');
  });

  it('reports a shortcut another app holds as unavailable and keeps the others working', () => {
    const { registry, run, service } = setup(['Control+Alt+O']);
    const status = service.apply(DEFAULT_HOTKEYS);
    expect(status.find((s) => s.action === 'toggleOverlay')?.state).toBe('unavailable');
    expect(status.filter((s) => s.state === 'registered').map((s) => s.action)).toEqual(['toggleSession', 'translateLatest', 'bookmark', 'catchUp']);
    registry.press('Control+Alt+S');
    expect(run).toHaveBeenCalledExactlyOnceWith('toggleSession');
  });

  it('treats a shortcut the OS cannot express (register throws) as unavailable', () => {
    const { registry, service } = setup();
    registry.register.mockImplementationOnce(() => {
      throw new TypeError('conversion failure');
    });
    expect(service.apply(DEFAULT_HOTKEYS)[0]?.state).toBe('unavailable');
  });

  it('replaces registrations when the table changes: the old shortcut stops working', () => {
    const { registry, run, service } = setup();
    service.apply(DEFAULT_HOTKEYS);
    service.apply({ ...DEFAULT_HOTKEYS, toggleOverlay: 'Control+Alt+P', translateLatest: null });
    expect([...registry.callbacks.keys()].sort()).toEqual(['Control+Alt+B', 'Control+Alt+C', 'Control+Alt+P', 'Control+Alt+S']);
    registry.press('Control+Alt+O');
    registry.press('Control+Alt+P');
    expect(run.mock.calls).toEqual([['toggleOverlay']]);
    expect(service.status().find((s) => s.action === 'translateLatest')?.state).toBe('disabled');
  });

  it('registers nothing while suspended (a shortcut is being recorded) and restores afterwards', () => {
    const { registry, run, service } = setup();
    service.apply(DEFAULT_HOTKEYS);
    expect(service.setSuspended(true).filter((s) => s.accelerator).every((s) => s.state === 'suspended')).toBe(true);
    expect(registry.callbacks.size).toBe(0);
    registry.press('Control+Alt+S');
    expect(run).not.toHaveBeenCalled();
    // A change made while suspended is applied when the hotkeys come back.
    service.apply({ ...DEFAULT_HOTKEYS, toggleSession: 'Control+Alt+L' });
    expect(registry.callbacks.size).toBe(0);
    expect(service.setSuspended(false)[0]).toEqual({ action: 'toggleSession', accelerator: 'Control+Alt+L', state: 'registered' });
    registry.press('Control+Alt+L');
    expect(run).toHaveBeenCalledExactlyOnceWith('toggleSession');
  });

  it('ends a suspension when its owner goes away, whatever it was doing (M2-D-01)', () => {
    const { registry, run, service } = setup();
    service.apply(DEFAULT_HOTKEYS);
    service.setSuspended(true, 7); // window 7 starts recording a shortcut
    expect(registry.callbacks.size).toBe(0);
    // The window closes, reloads or crashes without ever sending "false".
    expect(service.release(7).filter((s) => s.accelerator).every((s) => s.state === 'registered')).toBe(true);
    registry.press('Control+Alt+S');
    expect(run).toHaveBeenCalledExactlyOnceWith('toggleSession');
    // Releasing an owner that suspended nothing changes nothing.
    const registrations = registry.register.mock.calls.length;
    service.release(99);
    expect(registry.register.mock.calls.length).toBe(registrations);
  });

  it('stays suspended while any owner still records, and only that owner can lift its own request', () => {
    const { registry, service } = setup();
    service.apply(DEFAULT_HOTKEYS);
    service.setSuspended(true, 1);
    service.setSuspended(true, 2);
    service.setSuspended(false, 3); // someone who never asked
    service.release(1);
    expect(registry.callbacks.size).toBe(0);
    expect(service.status()[0]?.state).toBe('suspended');
    service.setSuspended(false, 2);
    expect(service.status()[0]?.state).toBe('registered');
    // Asking twice is still one request.
    service.setSuspended(true, 2);
    service.setSuspended(true, 2);
    expect(service.setSuspended(false, 2)[0]?.state).toBe('registered');
  });

  it('gives every shortcut back on dispose', () => {
    const { registry, service } = setup();
    service.apply(DEFAULT_HOTKEYS);
    service.dispose();
    expect(registry.callbacks.size).toBe(0);
    expect(service.status().map((s) => s.state)).toEqual(['disabled', 'disabled', 'disabled', 'disabled', 'disabled', 'disabled']);
    expect(HOTKEY_ACTIONS).toHaveLength(6);
  });
});
