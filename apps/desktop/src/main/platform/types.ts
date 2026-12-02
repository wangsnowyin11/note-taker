/**
 * Everything OS-specific that the main process needs, outside the audio
 * helper. macOS is implemented in `darwin.ts`; Windows adds `win32.ts`
 * implementing the same interface (TECH_DESIGN section 8). No other file in
 * `src/main` may branch on `process.platform` or call a Mac-only API.
 */
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';
import type { MeetingId } from '@shared/domain';
import type { ProviderKeyId } from '@shared/settings';

export type PrivacyPane = 'microphone' | 'systemAudio';

export interface PlatformPaths {
  /** Per-user application data directory. */
  userData(): string;
  /** The SQLite database file. */
  database(): string;
  /** `settings.json`. */
  settingsFile(): string;
  /** Encrypted provider keys. */
  secretsFile(): string;
  /** Directory holding kept raw audio of one meeting (`ch0.wav`, `ch1.wav`). */
  meetingAudioDir(meetingId: MeetingId): string;
  /** The native capture helper for this OS, or null if it has not been built / bundled. */
  audioHelperBinary(): string | null;
}

/**
 * Secure storage for provider API keys. Values are returned only to main-process
 * callers; they must never be logged, written to settings, or sent to a renderer.
 */
export interface SecureStore {
  /** False when the OS offers no encryption backend; `set` then throws. */
  isAvailable(): boolean;
  has(id: ProviderKeyId): boolean;
  /** Names of the stored keys (not their values). */
  list(): ProviderKeyId[];
  get(id: ProviderKeyId): string | null;
  set(id: ProviderKeyId, value: string): void;
  delete(id: ProviderKeyId): void;
}

/**
 * What differs per OS about the compact overlay window: how it is made to
 * float above other apps (including full-screen ones), and how it is kept out
 * of screen sharing.
 */
export interface OverlayPlatform {
  /** Extra window options (window type, behaviour in the OS window switcher). */
  windowOptions(): BrowserWindowConstructorOptions;
  /** Called each time the overlay is shown: puts it above everything the OS allows. */
  raise(win: BrowserWindow): void;
  /** Excludes the window from (or returns it to) screen sharing, recordings and screenshots. */
  setCaptureExcluded(win: BrowserWindow, excluded: boolean): void;
}

/* ---- M4-A: what onboarding needs from the OS ---- */
/** Same values as `PermissionState` in `@shared/setup`. */
export type OsPermissionState = 'granted' | 'denied' | 'undetermined' | 'unknown' | 'not-needed';

/** Reading capture permissions. Reading never shows a prompt; only starting capture does. */
export interface PermissionsPlatform {
  /** The microphone permission of this app, from the OS's public API. */
  microphone(): OsPermissionState;
  /**
   * The system-audio permission, as far as the OS tells. `unknown` when it offers no way to read
   * it; `not-needed` where capturing the computer's own output needs no permission.
   */
  systemAudio(): Promise<OsPermissionState>;
}

/** A sound that is playing; `done` resolves when it ended or was stopped. */
export type Playback = { done: Promise<void>; stop(): void };

export interface SoundPlatform {
  /** Plays a WAV file through the default output device. */
  play(file: string): Playback;
  /**
   * Writes `text`, spoken by an English system voice, to `file` as WAV. Resolves false when this
   * system has no usable voice (the caller then falls back to a tone).
   */
  synthesizeSpeech(text: string, file: string): Promise<boolean>;
}
/* ---- end M4-A ---- */

export interface Platform {
  readonly id: NodeJS.Platform;
  readonly paths: PlatformPaths;
  readonly secureStore: SecureStore;
  /** Opens the OS settings page where the user grants the given permission. */
  openPrivacySettings(pane: PrivacyPane): Promise<void>;
  readonly overlay: OverlayPlatform;
  /* ---- M4-A ---- */
  readonly permissions: PermissionsPlatform;
  readonly sound: SoundPlatform;
  /**
   * The Claude Code executable bundled with the app (the one the subscription connection starts),
   * or null when it is not on disk. Shown to the user as the one-time sign-in command.
   */
  claudeBinary(): string | null;
  /** How `claudeBinary()` is run with arguments from this OS's usual terminal. */
  shellCommand(executable: string, args: readonly string[]): string;
  /* ---- end M4-A ---- */
}
