import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CATCH_UP_MINUTES_RANGE, SCENARIOS, type Scenario } from '@shared/domain';
import { validateHotkeys } from '@shared/hotkeys';
import { isLangCode } from '@shared/lang';
import {
  DEFAULT_SETTINGS,
  isLlmBackendId,
  isProviderKeyId,
  isInRange,
  isSttProviderId,
  OVERLAY_OPACITY_RANGE,
  OVERLAY_TEXT_SCALE_RANGE,
  type ProviderKeyId,
  type Settings,
  type SettingsPatch,
  type SettingsView,
} from '@shared/settings';
import type { SecureStore } from '../platform/types';

/**
 * Plain settings in a JSON file; provider keys in the platform's secure store.
 * The two never mix: a key cannot end up in `settings.json`, and `view()`
 * reports only whether a key is set.
 */
export class SettingsStore {
  private settings: Settings;

  constructor(
    private readonly file: string,
    private readonly secureStore: SecureStore,
  ) {
    this.settings = this.read();
  }

  get(): Settings {
    return { ...this.settings };
  }

  /** For the renderer: settings plus which keys exist. No key values. */
  view(): SettingsView {
    const providerKeys: SettingsView['providerKeys'] = {};
    for (const id of this.secureStore.list()) providerKeys[id] = { isSet: true };
    return {
      settings: this.get(),
      providerKeys,
      secureStorageAvailable: this.secureStore.isAvailable(),
    };
  }

  /** Validates and applies a patch. Throws on an invalid value; nothing is applied then. */
  apply(patch: SettingsPatch): SettingsView {
    const { providerKeys, ...rest } = patch;
    const next = sanitize({ ...this.settings, ...definedOnly(rest) }, 'throw');

    const keyChanges: [ProviderKeyId, string | null][] = [];
    for (const [id, value] of Object.entries(providerKeys ?? {})) {
      if (!isProviderKeyId(id)) throw new Error('Invalid provider key name.');
      if (value !== null && (typeof value !== 'string' || value.trim() === '')) {
        throw new Error(`Provider key "${id}" must be a non-empty string or null.`);
      }
      keyChanges.push([id, value === null ? null : value.trim()]);
    }

    for (const [id, value] of keyChanges) {
      if (value === null) this.secureStore.delete(id);
      else this.secureStore.set(id, value);
    }
    if (JSON.stringify(next) !== JSON.stringify(this.settings)) {
      this.settings = next;
      this.write();
    }
    return this.view();
  }

  /** Main-process access to a provider key (for STT / LLM clients). Never log the result. */
  getProviderKey(id: ProviderKeyId): string | null {
    return this.secureStore.get(id);
  }

  private read(): Settings {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, unknown>;
      return sanitize({ ...DEFAULT_SETTINGS, ...parsed }, 'default');
    } catch {
      // Missing or corrupt file: start from defaults; the file is rewritten on the next change.
      return { ...DEFAULT_SETTINGS };
    }
  }

  private write(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.settings, null, 2));
    renameSync(tmp, this.file);
  }
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * Returns a Settings object containing only known fields with valid values.
 * `onInvalid: 'default'` replaces a bad value (reading a file); `'throw'` rejects it (a patch).
 */
function sanitize(input: Record<string, unknown>, onInvalid: 'default' | 'throw'): Settings {
  const pick = <K extends keyof Settings>(key: K, valid: (value: unknown) => boolean): Settings[K] => {
    const value = input[key];
    if (valid(value)) return value as Settings[K];
    if (onInvalid === 'throw') throw new Error(`Invalid value for setting "${key}".`);
    return DEFAULT_SETTINGS[key];
  };
  return {
    preferredLang: pick('preferredLang', isLangCode),
    meetingSourceLang: pick('meetingSourceLang', (v) => v === 'auto' || isLangCode(v)),
    keepRawAudio: pick('keepRawAudio', (v) => typeof v === 'boolean'),
    defaultScenario: pick('defaultScenario', (v) => SCENARIOS.includes(v as Scenario)),
    sttProvider: pick('sttProvider', isSttProviderId),
    llmBackend: pick('llmBackend', isLlmBackendId),
    /* ---- M2 workstream G ---- */
    overlayOpacity: pick('overlayOpacity', (v) => isInRange(v, OVERLAY_OPACITY_RANGE)),
    overlayTextScale: pick('overlayTextScale', (v) => isInRange(v, OVERLAY_TEXT_SCALE_RANGE)),
    overlayClickThrough: pick('overlayClickThrough', (v) => typeof v === 'boolean'),
    overlayHideFromCapture: pick('overlayHideFromCapture', (v) => typeof v === 'boolean'),
    hotkeys: sanitizeHotkeys(input.hotkeys, onInvalid),
    /* ---- end workstream G ---- */
    /* ---- M3-H ---- */
    keyPointsBackground: pick('keyPointsBackground', (v) => typeof v === 'boolean'),
    catchUpMinutes: pick('catchUpMinutes', (v) => Number.isInteger(v) && isInRange(v, CATCH_UP_MINUTES_RANGE)),
    /* ---- end M3-H ---- */
    /* ---- M3 "After the meeting" ---- */
    autoNotes: pick('autoNotes', (v) => typeof v === 'boolean'),
    notesAlsoInMeetingLang: pick('notesAlsoInMeetingLang', (v) => typeof v === 'boolean'),
    /* ---- end "After the meeting" ---- */
  };
}

/* ---- M2 workstream G ---- */
/** A patch with a bad or conflicting shortcut is rejected with a sentence for the user; a bad file falls back to the defaults. */
function sanitizeHotkeys(value: unknown, onInvalid: 'default' | 'throw'): Settings['hotkeys'] {
  const result = validateHotkeys(value ?? DEFAULT_SETTINGS.hotkeys, process.platform === 'darwin');
  if (result.ok) return result.hotkeys;
  if (onInvalid === 'throw') throw new Error(result.reason);
  return { ...DEFAULT_SETTINGS.hotkeys };
}
/* ---- end workstream G ---- */
