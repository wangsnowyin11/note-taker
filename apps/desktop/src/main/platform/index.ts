/**
 * The one place that selects OS-specific behaviour. Add `win32.ts` and a
 * branch here for Windows; nothing else in `src/main` should need to change.
 */
import { createDarwinPlatform } from './darwin';
import { createGenericPlatform } from './generic';
import type { Platform } from './types';

export type { OverlayPlatform, Platform, PlatformPaths, PrivacyPane, SecureStore } from './types';
export type { OsPermissionState, PermissionsPlatform, Playback, SoundPlatform } from './types'; // M4-A

let instance: Platform | null = null;

export function getPlatform(): Platform {
  instance ??= process.platform === 'darwin' ? createDarwinPlatform() : createGenericPlatform();
  return instance;
}
