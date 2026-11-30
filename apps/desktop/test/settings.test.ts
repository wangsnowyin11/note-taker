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
    expect(view.settings).toEqual({ preferredLang: 'zh-Hans', meetingSourceLang: 'en', keepRawAudio: false, defaultScenario: 'online', sttProvider: 'deepgram', llmBackend: 'claude-subscription' });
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
