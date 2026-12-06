/**
 * User settings. Provider API keys are NOT part of `Settings`: they live in the
 * platform's secure storage and never travel to the renderer. The renderer can
 * only see whether a key is set, and can only write or clear one.
 */
import { DEFAULT_CATCH_UP_MINUTES, type Scenario } from './domain';
import { DEFAULT_HOTKEYS, type HotkeySettings } from './hotkeys';
import {
  DEFAULT_MEETING_SOURCE_LANG,
  DEFAULT_PREFERRED_LANG,
  type LangCode,
  type SourceLangSetting,
} from './lang';

export type Settings = {
  /** "My language": target of translation, language of summaries. */
  preferredLang: LangCode;
  /** Source language new meetings start with. */
  meetingSourceLang: SourceLangSetting;
  /** Debug: keep raw PCM under the user-data directory (PRD decision 3). */
  keepRawAudio: boolean;
  /** Scenario pre-selected for a new meeting. */
  defaultScenario: Scenario;
  /**
   * Which speech-to-text provider live sessions use. Its API key is the
   * provider key `sttProviderKeyId(sttProvider)`. Added in M1-D.
   */
  sttProvider: SttProviderId;
  /**
   * How the app reaches Claude for translation (and later summaries): the
   * user's Claude subscription through the Claude Code login on this computer,
   * or a Claude API key (provider key `anthropic`). Added in M2-F.
   */
  llmBackend: LlmBackendId;

  /* ---- M2 workstream G: compact overlay and global hotkeys ---- */
  /** Opacity of the overlay's background, 0.3 (faint) to 1 (solid). Caption text keeps its own, nearly solid backing. */
  overlayOpacity: number;
  /** Caption text size in the overlay, relative to the full window's normal size (0.8 to 2). */
  overlayTextScale: number;
  /** Mouse clicks pass through the overlay to the window behind it, except on its controls. */
  overlayClickThrough: boolean;
  /** Keep the overlay out of screen sharing, recordings and screenshots (OS content protection). */
  overlayHideFromCapture: boolean;
  /** Global shortcuts; see `hotkeys.ts`. Always a complete table. */
  hotkeys: HotkeySettings;
  /* ---- end workstream G ---- */

  /* ---- M3-H: key points and "Catch me up" ---- */
  /**
   * Keep a meeting's key points up to date even while no window shows the
   * key-points panel. Off by default: every update is a request to Claude.
   */
  keyPointsBackground: boolean;
  /** How many minutes "Catch me up" looks back on (`CATCH_UP_MINUTES_RANGE`). */
  catchUpMinutes: number;
  /* ---- end M3-H ---- */
  /* ---- M3 "After the meeting": meeting notes ---- */
  /** Write meeting notes by themselves when a live meeting ends. Each run uses the Claude plan or key. */
  autoNotes: boolean;
  /** Also write the notes in the language the meeting was held in, when that is not "my language". */
  notesAlsoInMeetingLang: boolean;
  /* ---- end "After the meeting" ---- */
};

/** Claude access backends behind the one `LlmClient` interface (TECH_DESIGN, "Claude access"). Added in M2-F. */
export const LLM_BACKEND_IDS = ['claude-subscription', 'anthropic-api'] as const;
export type LlmBackendId = (typeof LLM_BACKEND_IDS)[number];
export const DEFAULT_LLM_BACKEND: LlmBackendId = 'claude-subscription';
export function isLlmBackendId(value: unknown): value is LlmBackendId {
  return typeof value === 'string' && (LLM_BACKEND_IDS as readonly string[]).includes(value);
}
export type LlmBackendInfo = { label: string; description: string; needsKey: boolean };
export const LLM_BACKENDS: Record<LlmBackendId, LlmBackendInfo> = {
  'claude-subscription': {
    label: 'Claude subscription',
    description: 'Uses the Claude Code sign-in on this Mac. No API key. Usage counts against your Claude plan limits.',
    needsKey: false,
  },
  'anthropic-api': {
    label: 'Claude API key',
    description: 'Uses the Anthropic API key saved below. Billed per use to that key.',
    needsKey: true,
  },
};

/* ---- M2 workstream G ---- */
export const OVERLAY_OPACITY_RANGE = { min: 0.3, max: 1, step: 0.05 } as const;
export const OVERLAY_TEXT_SCALE_RANGE = { min: 0.8, max: 2, step: 0.1 } as const;
export function isInRange(value: unknown, range: { min: number; max: number }): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= range.min && value <= range.max;
}
/* ---- end workstream G ---- */

/**
 * Providers this build can use. The final choice is still open (M0 bake-off),
 * so this list may grow. `mock` needs no key and produces scripted captions.
 */
export const STT_PROVIDER_IDS = ['deepgram', 'speechmatics', 'soniox', 'assemblyai', 'mock'] as const;
export type SttProviderId = (typeof STT_PROVIDER_IDS)[number];
export const DEFAULT_STT_PROVIDER: SttProviderId = 'deepgram';
export function isSttProviderId(value: unknown): value is SttProviderId {
  return typeof value === 'string' && (STT_PROVIDER_IDS as readonly string[]).includes(value);
}

/**
 * What the UI needs to know about each provider: its name, and whether it
 * needs an API key (stored as `sttProviderKeyId(id)`). Added after M1.
 */
export type SttProviderInfo = {
  label: string;
  /** One line for the settings screen. */
  description: string;
  needsKey: boolean;
};
export const STT_PROVIDERS: Record<SttProviderId, SttProviderInfo> = {
  deepgram: { label: 'Deepgram', description: 'Online speech service. Recommended: the one Note Taker has been used with in real meetings. Needs an API key.', needsKey: true },
  speechmatics: {
    label: 'Speechmatics',
    description: 'Online speech service. Needs an API key. Not yet used with Note Taker in a real meeting.',
    needsKey: true,
  },
  soniox: {
    label: 'Soniox',
    description: 'Online speech service. Needs an API key. Not yet used with Note Taker in a real meeting.',
    needsKey: true,
  },
  assemblyai: {
    label: 'AssemblyAI',
    description: 'Online speech service. Needs an API key. Telling speakers apart is still experimental there. Not yet used with Note Taker in a real meeting.',
    needsKey: true,
  },
  mock: { label: 'Demo (no account)', description: 'Prepared sample text instead of what is really said. Sends no sound anywhere and needs no key.', needsKey: false },
};

export const DEFAULT_SETTINGS: Settings = {
  preferredLang: DEFAULT_PREFERRED_LANG,
  meetingSourceLang: DEFAULT_MEETING_SOURCE_LANG,
  keepRawAudio: false,
  defaultScenario: 'online',
  sttProvider: DEFAULT_STT_PROVIDER,
  llmBackend: DEFAULT_LLM_BACKEND,
  /* ---- M2 workstream G ---- */
  overlayOpacity: 0.9,
  overlayTextScale: 1,
  overlayClickThrough: false,
  overlayHideFromCapture: true,
  hotkeys: DEFAULT_HOTKEYS,
  /* ---- end workstream G ---- */
  /* ---- M3-H ---- */
  keyPointsBackground: false,
  catchUpMinutes: DEFAULT_CATCH_UP_MINUTES,
  /* ---- end M3-H ---- */
  /* ---- M3 "After the meeting" ---- */
  autoNotes: true,
  notesAlsoInMeetingLang: false,
  /* ---- end "After the meeting" ---- */
};

/**
 * Name of a provider credential in secure storage: `anthropic`, or
 * `stt.<providerId>` (e.g. `stt.deepgram`). Lowercase letters, digits, `.`, `-`, `_`.
 */
export type ProviderKeyId = string;
export const PROVIDER_KEY_ANTHROPIC: ProviderKeyId = 'anthropic';
export function sttProviderKeyId(providerId: string): ProviderKeyId {
  return `stt.${providerId}`;
}
export function isProviderKeyId(value: unknown): value is ProviderKeyId {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);
}

/** What `settings.get` returns. */
export type SettingsView = {
  settings: Settings;
  /** Which provider keys are currently stored. Values are never exposed. */
  providerKeys: Record<ProviderKeyId, { isSet: boolean }>;
  /** False when the OS offers no secure storage; keys cannot be saved then. */
  secureStorageAvailable: boolean;
};

/** What `settings.set` accepts. Omitted fields are left unchanged. */
export type SettingsPatch = Partial<Settings> & {
  /** Write-only. A string stores the key; null deletes it. */
  providerKeys?: Record<ProviderKeyId, string | null>;
};
