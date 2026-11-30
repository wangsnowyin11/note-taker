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
    overlay: {
      // An NSPanel: it can sit above another app's full-screen space, and clicking it
      // does not take the keyboard focus away from the meeting app.
      windowOptions: () => ({ type: 'panel', hiddenInMissionControl: true }),
      raise: (win) => {
        win.setAlwaysOnTop(true, 'screen-saver');
        // skipTransformProcessType: without it Electron briefly turns the app into a
        // Dock-less accessory app, which hides the Dock icon and the app menu.
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      },
      // NSWindow.sharingType = .none
      setCaptureExcluded: (win, excluded) => win.setContentProtection(excluded),
    },
  };
}
