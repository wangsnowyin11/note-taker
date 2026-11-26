/**
 * Replay log format: JSON Lines.
 *
 *   line 1 (optional header):  {"replay":1,"title":"...","scenario":"online","sourceLang":"en"}
 *   every other line:          {"atMs":1250,"event":{"type":"utterance.partial", ...}}
 *
 * `atMs` is milliseconds from the start of the replay and must not decrease.
 * `event` is any contract event except `session.state` (the SessionController
 * produces those itself, exactly as in a live session). Blank lines and lines
 * starting with `//` are ignored.
 *
 * Ids in a log are local to the log. On replay every meeting, turn and
 * utterance id is rewritten to be unique to that run, so the same log can be
 * replayed many times into one store.
 */
import type { Scenario } from './domain';
import type { TranscriptEvent } from './events';
import type { SourceLangSetting } from './lang';

export const REPLAY_FORMAT_VERSION = 1;

export type ReplayHeader = {
  replay: typeof REPLAY_FORMAT_VERSION;
  title?: string;
  scenario?: Scenario;
  sourceLang?: SourceLangSetting;
};

export type ReplayRecord = {
  atMs: number;
  event: TranscriptEvent;
};
