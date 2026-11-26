import { resolve } from 'node:path';
import { app } from 'electron';
import type { StartReplayOptions } from './replay';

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
    file: resolve(file),
    speed,
    persist: !app.commandLine.hasSwitch('replay-no-persist'),
  };
}
