/**
 * Helpers of the platform modules for onboarding (M4-A): running a small OS
 * command, reading the audio helper's permission report, finding the bundled
 * Claude Code executable. Nothing here decides anything per OS; `darwin.ts`
 * and `generic.ts` choose what to call.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import type { OsPermissionState, Playback } from './types';

/** Runs a program and resolves to its stdout, or null when it could not run, timed out or wrote nothing useful. */
export function runFile(file: string, args: readonly string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(file, [...args], { timeout: timeoutMs, encoding: 'utf8' }, (err, stdout) => {
        // The audio helper reports a denied permission through its exit code AND its output: keep the output.
        if (err && !stdout) resolve(null);
        else resolve(stdout);
      });
    } catch {
      resolve(null);
    }
  });
}

/** Electron's `getMediaAccessStatus` values. `restricted` (a device policy forbids it) is a denial the user cannot lift. */
export function toPermissionState(status: string): OsPermissionState {
  if (status === 'granted') return 'granted';
  if (status === 'denied' || status === 'restricted') return 'denied';
  if (status === 'not-determined') return 'undetermined';
  return 'unknown';
}

/**
 * `audio-helper check-permissions` prints
 *   microphone: granted|denied|undetermined|unknown
 *   system-audio: granted|denied|undetermined|unknown
 */
export function parseHelperPermissions(output: string): { microphone: OsPermissionState; systemAudio: OsPermissionState } {
  const read = (name: string): OsPermissionState => {
    const value = new RegExp(`^${name}:\\s*(\\w+)\\s*$`, 'm').exec(output)?.[1];
    return value === 'granted' || value === 'denied' || value === 'undetermined' ? value : 'unknown';
  };
  return { microphone: read('microphone'), systemAudio: read('system-audio') };
}

/** Plays a file with a command-line player; `stop` ends it early. Never rejects. */
export function playWithCommand(command: string, args: readonly string[]): Playback {
  let stop = (): void => {};
  const done = new Promise<void>((resolve) => {
    try {
      const child = spawn(command, [...args], { stdio: 'ignore' });
      stop = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // Already gone.
        }
      };
      child.once('close', () => resolve());
      child.once('error', () => resolve());
    } catch {
      resolve();
    }
  });
  return { done, stop: () => stop() };
}

/**
 * The Claude Code executable the Agent SDK ships for this OS and CPU. In a packaged app the
 * executable must be outside the archive to be runnable from a terminal (`app.asar.unpacked`).
 */
export function claudeBinaryPath(fileName: string): string | null {
  const packageDir = `claude-agent-sdk-${process.platform}-${process.arch}`;
  const appPath = app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked');
  const candidate = join(appPath, 'node_modules', '@anthropic-ai', packageDir, fileName);
  return existsSync(candidate) ? candidate : null;
}

/** A command line for sh / zsh / bash: every part that needs it is single-quoted. */
export function posixShellCommand(executable: string, args: readonly string[]): string {
  const quote = (part: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`);
  return [executable, ...args].map(quote).join(' ');
}
