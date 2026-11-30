import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/settings';
import { SettingsStore } from '../src/main/settings/settingsStore';
import { FakeSecureStore } from './helpers';

let dir: string;
let file: string;
let secrets: FakeSecureStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nt-settings-'));
  file = join(dir, 'nested', 'settings.json');
  secrets = new FakeSecureStore();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('SettingsStore', () => {
  it('starts with the documented defaults', () => {
    const view = new SettingsStore(file, secrets).view();
    expect(view.settings).toMatchObject({ preferredLang: 'zh-Hans', meetingSourceLang: 'en', keepRawAudio: false, defaultScenario: 'online', sttProvider: 'deepgram', llmBackend: 'claude-subscription' });
    expect(view.settings).toEqual(DEFAULT_SETTINGS);
    expect(view.providerKeys).toEqual({});
    expect(view.secureStorageAvailable).toBe(true);
  });

  it('persists changes across instances', () => {
    new SettingsStore(file, secrets).apply({ preferredLang: 'ja', keepRawAudio: true, meetingSourceLang: 'auto' });
    expect(new SettingsStore(file, secrets).get()).toEqual({ ...DEFAULT_SETTINGS, preferredLang: 'ja', keepRawAudio: true, meetingSourceLang: 'auto' });
  });

  it('keeps provider keys out of the settings file and out of the view', () => {
    const store = new SettingsStore(file, secrets);
    const view = store.apply({ keepRawAudio: true, providerKeys: { anthropic: '  sk-test-SECRET-123  ', 'stt.deepgram': 'dg-SECRET-456' } });

    expect(view.providerKeys).toEqual({ anthropic: { isSet: true }, 'stt.deepgram': { isSet: true } });
    expect(JSON.stringify(view)).not.toContain('SECRET');
    expect(readFileSync(file, 'utf8')).not.toContain('SECRET');
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')) as object).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
    // Main-process code can still read the key, trimmed.
    expect(store.getProviderKey('anthropic')).toBe('sk-test-SECRET-123');
  });

  it('deletes a key with null', () => {
    const store = new SettingsStore(file, secrets);
    store.apply({ providerKeys: { anthropic: 'k1' } });
    expect(store.apply({ providerKeys: { anthropic: null } }).providerKeys).toEqual({});
    expect(store.getProviderKey('anthropic')).toBeNull();
  });

  it.each([
    [{ preferredLang: 'not a language' }],
    [{ preferredLang: '' }],
    [{ meetingSourceLang: 42 }],
    [{ keepRawAudio: 'yes' }],
    [{ defaultScenario: 'underwater' }],
    [{ sttProvider: 'not-a-provider' }],
    [{ llmBackend: 'openai' }],
    [{ providerKeys: { 'Bad Name!': 'x' } }],
    [{ providerKeys: { anthropic: '   ' } }],
    [{ providerKeys: { anthropic: 7 } }],
  ])('rejects %j and changes nothing', (patch) => {
    const store = new SettingsStore(file, secrets);
    expect(() => store.apply({ keepRawAudio: true, ...(patch as object) })).toThrow();
    expect(store.get()).toEqual(DEFAULT_SETTINGS);
    expect(secrets.values.size).toBe(0);
  });

  it('ignores unknown fields in a patch and in the file', () => {
    const store = new SettingsStore(file, secrets);
    store.apply({ preferredLang: 'fr', apiKey: 'SECRET' } as never);
    expect(readFileSync(file, 'utf8')).not.toContain('SECRET');
    writeFileSync(file, JSON.stringify({ preferredLang: 'de', keepRawAudio: 'broken', extra: 1 }));
    expect(new SettingsStore(file, secrets).get()).toEqual({ ...DEFAULT_SETTINGS, preferredLang: 'de' });
  });

  it('falls back to defaults when the file is corrupt', () => {
    new SettingsStore(file, secrets).apply({ preferredLang: 'fr' });
    writeFileSync(file, '{ not json');
    expect(new SettingsStore(file, secrets).get()).toEqual(DEFAULT_SETTINGS);
  });

  it('reports unavailable secure storage and refuses to store a key then', () => {
    secrets.available = false;
    const store = new SettingsStore(file, secrets);
    expect(store.view().secureStorageAvailable).toBe(false);
    expect(() => store.apply({ providerKeys: { anthropic: 'k' } })).toThrow('not available');
  });
});

describe('overlay and hotkey settings (workstream G)', () => {
  it('has the documented defaults', () => {
    expect(new SettingsStore(file, secrets).get()).toMatchObject({
      overlayOpacity: 0.9,
      overlayTextScale: 1,
      overlayClickThrough: false,
      overlayHideFromCapture: true,
      hotkeys: { toggleSession: 'Control+Alt+S', toggleOverlay: 'Control+Alt+O', translateLatest: 'Control+Alt+T', bookmark: 'Control+Alt+B' },
    });
  });

  it('M3-H: background key points are off by default; the catch-up span is 1 to 5 whole minutes; both persist', () => {
    const store = new SettingsStore(file, secrets);
    expect(store.get()).toMatchObject({ keyPointsBackground: false, catchUpMinutes: 2 });
    store.apply({ keyPointsBackground: true, catchUpMinutes: 5 });
    expect(new SettingsStore(file, secrets).get()).toMatchObject({ keyPointsBackground: true, catchUpMinutes: 5 });
    for (const bad of [0, 6, 2.5, '3']) expect(() => store.apply({ catchUpMinutes: bad as number })).toThrow(/catchUpMinutes/);
    expect(() => store.apply({ keyPointsBackground: 'yes' as unknown as boolean })).toThrow(/keyPointsBackground/);
    expect(store.get()).toMatchObject({ keyPointsBackground: true, catchUpMinutes: 5 });
  });

  it('persists overlay settings and a changed, cleared and re-spelled hotkey', () => {
    const store = new SettingsStore(file, secrets);
    store.apply({ overlayOpacity: 0.5, overlayTextScale: 1.4, overlayClickThrough: true, overlayHideFromCapture: false });
    store.apply({ hotkeys: { ...store.get().hotkeys, toggleOverlay: 'cmd+shift+o', translateLatest: null } });
    const reread = new SettingsStore(file, secrets).get();
    expect(reread).toMatchObject({ overlayOpacity: 0.5, overlayTextScale: 1.4, overlayClickThrough: true, overlayHideFromCapture: false });
    expect(reread.hotkeys).toEqual({ toggleSession: 'Control+Alt+S', toggleOverlay: 'Shift+Command+O', translateLatest: null, bookmark: 'Control+Alt+B', catchUp: 'Control+Alt+C', explainLatest: null });
  });

  it.each([
    [{ overlayOpacity: 0.1 }, 'overlayOpacity'],
    [{ overlayOpacity: '0.5' }, 'overlayOpacity'],
    [{ overlayTextScale: 5 }, 'overlayTextScale'],
    [{ overlayClickThrough: 'yes' }, 'overlayClickThrough'],
  ])('rejects %j and changes nothing', (patch, name) => {
    const store = new SettingsStore(file, secrets);
    expect(() => store.apply(patch as never)).toThrow(name);
    expect(store.get()).toEqual(DEFAULT_SETTINGS);
  });

  it('rejects a hotkey conflict, a reserved shortcut and a malformed one with a sentence for the user', () => {
    const store = new SettingsStore(file, secrets);
    const hotkeys = store.get().hotkeys;
    expect(() => store.apply({ hotkeys: { ...hotkeys, toggleOverlay: 'Control+Alt+S' } })).toThrow(/^Shortcut \S+ is already used for "Start or stop listening"\.$/);
    expect(() => store.apply({ hotkeys: { ...hotkeys, toggleOverlay: 'Command+C' } })).toThrow(/^Shortcut \S+ cannot be used/);
    expect(() => store.apply({ hotkeys: { ...hotkeys, toggleOverlay: 'S' } })).toThrow(/^Shortcut for "Show or hide the overlay" is not valid/);
    expect(() => store.apply({ hotkeys: 'Control+Alt+S' } as never)).toThrow('Shortcut settings are not valid.');
    expect(store.get().hotkeys).toEqual(hotkeys);
  });

  it('falls back to the default hotkeys when the file holds a conflicting table', () => {
    new SettingsStore(file, secrets).apply({ keepRawAudio: true });
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...raw, overlayOpacity: 7, hotkeys: { toggleSession: 'Control+Alt+X', toggleOverlay: 'Control+Alt+X' } }));
    const store = new SettingsStore(file, secrets);
    expect(store.get().hotkeys).toEqual(DEFAULT_SETTINGS.hotkeys);
    expect(store.get().overlayOpacity).toBe(DEFAULT_SETTINGS.overlayOpacity);
    expect(store.get().keepRawAudio).toBe(true);
  });
});

describe('notes settings (M3 "After the meeting")', () => {
  it('writes notes automatically by default, in my language only, and persists a change', () => {
    const store = new SettingsStore(file, secrets);
    expect(store.get()).toMatchObject({ autoNotes: true, notesAlsoInMeetingLang: false });
    store.apply({ autoNotes: false, notesAlsoInMeetingLang: true });
    expect(new SettingsStore(file, secrets).get()).toMatchObject({ autoNotes: false, notesAlsoInMeetingLang: true });
    expect(() => store.apply({ autoNotes: 'yes' } as never)).toThrow('autoNotes');
  });
});
