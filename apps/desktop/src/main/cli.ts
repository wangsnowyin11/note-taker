import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { app } from 'electron';
import { DEFAULT_MEETING_SOURCE_LANG } from '@shared/lang';
import { startReplay, type StartReplayOptions } from './replay';
import type { SessionController } from './session/sessionController';
import { PipelineError } from './session/seams';

/**
 * Where a replay file named at launch is. A relative path is looked up from the
 * working directory first and then from the app directory (`apps/desktop`):
 * launchers such as `npm run dev:app` start the app with `/` as its working
 * directory, where a path like `fixtures/replay/x.jsonl` means nothing.
 * If it is in neither place, the app-directory path is returned so the error names it.
 */
export function resolveReplayPath(file: string, cwd: string, appDir: string, exists: (path: string) => boolean = existsSync): string {
  if (isAbsolute(file)) return file;
  const fromCwd = resolve(cwd, file);
  return exists(fromCwd) ? fromCwd : resolve(appDir, file);
}

/**
 * Replay requested at launch, or null.
 *
 *   --replay=<file.jsonl>     (or env NOTE_TAKER_REPLAY)
 *   --replay-speed=<number>   (or env NOTE_TAKER_REPLAY_SPEED; default 1)
 *   --replay-no-persist       do not write the replayed meeting to the store
 *
 * Honoured only in unpackaged (dev) runs.
 */
export function replayFromCommandLine(): StartReplayOptions | null {
  if (app.isPackaged) return null;
  const file = app.commandLine.getSwitchValue('replay') || process.env.NOTE_TAKER_REPLAY;
  if (!file) return null;
  const speedText = app.commandLine.getSwitchValue('replay-speed') || process.env.NOTE_TAKER_REPLAY_SPEED;
  const speed = speedText ? Number(speedText) : 1;
  if (!(speed > 0)) throw new Error(`Invalid replay speed "${speedText}".`);
  return {
    file: resolveReplayPath(file, process.cwd(), app.getAppPath()),
    speed,
    persist: !app.commandLine.hasSwitch('replay-no-persist'),
  };
}

type ReplayController = Pick<SessionController, 'run'>;

/**
 * Starts the replay requested at launch. A log that cannot be read or is not a
 * replay log ends in the session's `replay-failed` error, which the window
 * explains in its banner, instead of only a line in the log (M2-D-08).
 */
export async function startLaunchReplay(
  controller: ReplayController,
  options: StartReplayOptions,
  start: (controller: ReplayController, options: StartReplayOptions) => Promise<unknown> = (c, o) => startReplay(c as SessionController, o),
): Promise<void> {
  try {
    await start(controller, options);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // A session that fails at once, without a meeting: it only carries the error to every window.
    await controller.run(
      {
        start: async () => {
          throw new PipelineError('replay-failed', `${options.file}: ${reason}`);
        },
        stop: async () => {},
      },
      { mode: 'replay', title: 'Replay', scenario: 'online', sourceLang: DEFAULT_MEETING_SOURCE_LANG, persist: false },
    );
    throw err;
  }
}
