import { basename } from 'node:path';
import type { SessionSnapshot } from '@shared/domain';
import { DEFAULT_MEETING_SOURCE_LANG } from '@shared/lang';
import type { SessionController } from '../session/sessionController';
import { loadReplayLog } from './replayLog';
import { ReplaySource } from './replaySource';

export { loadReplayLog, parseReplayLog, rebaseEvent } from './replayLog';
export type { ReplayLog } from './replayLog';
export { ReplaySource } from './replaySource';
export type { ReplayOptions, ReplayTimers } from './replaySource';

export type StartReplayOptions = {
  file: string;
  speed?: number;
  /** false: do not write the replayed meeting to the store. Default true. */
  persist?: boolean;
};

/** Loads a log and runs it as a session. Used by the Developer menu and the `--replay` flag. */
export async function startReplay(controller: SessionController, options: StartReplayOptions): Promise<SessionSnapshot> {
  const log = await loadReplayLog(options.file);
  return controller.run(new ReplaySource(log, { speed: options.speed }), {
    mode: 'replay',
    title: log.header.title ?? `Replay: ${basename(options.file)}`,
    scenario: log.header.scenario ?? 'online',
    sourceLang: log.header.sourceLang ?? DEFAULT_MEETING_SOURCE_LANG,
    persist: options.persist,
  });
}
