import { shell } from 'electron';
import { createPaths } from './paths';
import { SafeStorageStore } from './safeStorageStore';
import type { Platform, PrivacyPane } from './types';

/**
 * System Settings deep links. System audio ("System Audio Recording Only")
 * is listed on the Screen & System Audio Recording pane.
 */
const PRIVACY_URLS: Record<PrivacyPane, string> = {
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  systemAudio: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
};

export function createDarwinPlatform(): Platform {
  const paths = createPaths({
    packagedName: 'audio-helper',
    // apps/desktop -> repo root -> Swift build output
    devPath: '../../native/audio-helper/.build/release/audio-helper',
  });
  return {
    id: 'darwin',
    paths,
    secureStore: new SafeStorageStore(paths.secretsFile),
    openPrivacySettings: (pane) => shell.openExternal(PRIVACY_URLS[pane]),
  };
}
