import { claudeBinaryPath, posixShellCommand } from './onboarding'; // M4-A
import { createPaths } from './paths';
import { SafeStorageStore } from './safeStorageStore';
import type { Platform } from './types';

/**
 * Fallback so the app shell still starts on an OS without its own module yet
 * (Windows until M5, Linux for CI). There is no audio helper and no privacy
 * deep link.
 */
export function createGenericPlatform(): Platform {
  const paths = { ...createPaths({ packagedName: 'audio-helper', devPath: '' }), audioHelperBinary: () => null };
  return {
    id: process.platform,
    paths,
    secureStore: new SafeStorageStore(paths.secretsFile),
    openPrivacySettings: async () => {},
    overlay: {
      windowOptions: () => ({}),
      raise: (win) => win.setAlwaysOnTop(true, 'screen-saver'),
      // Windows: SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)
      setCaptureExcluded: (win, excluded) => win.setContentProtection(excluded),
    },
    /* ---- M4-A: nothing can be read or played here yet; docs/m4/onboarding-notes.md lists the Windows counterparts ---- */
    permissions: { microphone: () => 'unknown', systemAudio: async () => 'unknown' },
    sound: {
      play: () => ({ done: Promise.resolve(), stop: () => {} }),
      synthesizeSpeech: async () => false,
    },
    claudeBinary: () => claudeBinaryPath(process.platform === 'win32' ? 'claude.exe' : 'claude'),
    shellCommand: posixShellCommand,
    /* ---- end M4-A ---- */
  };
}
