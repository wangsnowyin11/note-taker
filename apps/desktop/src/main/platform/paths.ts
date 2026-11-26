import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import type { PlatformPaths } from './types';

/**
 * Paths that follow Electron's per-OS conventions and so need no OS-specific
 * code beyond the helper's file name and build location.
 */
export function createPaths(helper: { packagedName: string; devPath: string }): PlatformPaths {
  const userData = (): string => app.getPath('userData');
  return {
    userData,
    database: () => join(userData(), 'note-taker.sqlite'),
    settingsFile: () => join(userData(), 'settings.json'),
    secretsFile: () => join(userData(), 'secrets.json'),
    meetingAudioDir: (meetingId) => join(userData(), 'audio', meetingId),
    audioHelperBinary: () => {
      const candidate = app.isPackaged
        ? join(process.resourcesPath, helper.packagedName)
        : join(app.getAppPath(), helper.devPath);
      return existsSync(candidate) ? candidate : null;
    },
  };
}
