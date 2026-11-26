/**
 * Everything OS-specific that the main process needs, outside the audio
 * helper. macOS is implemented in `darwin.ts`; Windows adds `win32.ts`
 * implementing the same interface (TECH_DESIGN section 8). No other file in
 * `src/main` may branch on `process.platform` or call a Mac-only API.
 */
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

export interface Platform {
  readonly id: NodeJS.Platform;
  readonly paths: PlatformPaths;
  readonly secureStore: SecureStore;
  /** Opens the OS settings page where the user grants the given permission. */
  openPrivacySettings(pane: PrivacyPane): Promise<void>;
}
