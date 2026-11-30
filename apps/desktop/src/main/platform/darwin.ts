import { shell, systemPreferences } from 'electron';
import { claudeBinaryPath, parseHelperPermissions, playWithCommand, posixShellCommand, runFile, toPermissionState } from './onboarding'; // M4-A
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
    /* ---- M4-A ---- */
    permissions: {
      // AVCaptureDevice.authorizationStatus(for: .audio): public, and answers for this app.
      microphone: () => toPermissionState(systemPreferences.getMediaAccessStatus('microphone')),
      // macOS has no public way to read "System Audio Recording Only". The helper asks the private
      // TCC preflight on the app's behalf (docs/m0/audio-capture-findings.md); the answer is a hint.
      systemAudio: async () => {
        const helper = paths.audioHelperBinary();
        if (!helper) return 'unknown';
        const out = await runFile(helper, ['check-permissions'], 5_000);
        return out === null ? 'unknown' : parseHelperPermissions(out).systemAudio;
      },
    },
    sound: {
      play: (file) => playWithCommand('/usr/bin/afplay', [file]),
      // `say` with an English voice by name: the default voice follows the system language and may not be English.
      synthesizeSpeech: async (text, file) => {
        const format = ['--file-format=WAVE', '--data-format=LEI16@22050'];
        for (const voice of [['-v', 'Samantha'], ['-v', 'Alex'], ['-v', 'Daniel']]) {
          if ((await runFile('/usr/bin/say', [...voice, '-o', file, ...format, text], 30_000)) !== null) return true;
        }
        return false;
      },
    },
    claudeBinary: () => claudeBinaryPath('claude'),
    shellCommand: posixShellCommand,
    /* ---- end M4-A ---- */
  };
}
