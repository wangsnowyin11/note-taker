import type { SttSegment } from './stt/types.ts';
import type { ProviderInfo } from './providers/base.ts';
import type { PaceResult } from './audio/pacer.ts';

/** First line of every `<provider>.jsonl` log. */
export type MetaLine = {
  type: 'meta';
  provider: ProviderInfo;
  recording: string;
  channels: 1 | 2;
  /** Directories to search for `<recording>.ref.txt` / `.ref.rttm`. */
  refDirs: string[];
  durationMs: number;
  language: string;
  keyterms: string[];
  speed: number;
  /** Wall-clock time the first audio frame was sent. */
  startedAt: string;
};

/** One provider event. */
export type EventLine = {
  type: 'partial' | 'final';
  /** Wall-clock time the event was received. */
  wallTime: string;
  /** Milliseconds of wall time since the first audio frame was sent. */
  wallMs: number;
  /** Milliseconds of audio that had been sent when the event was received. */
  audioSentMs: number;
  seg: SttSegment;
};

export type ErrorLine = { type: 'error'; wallTime: string; wallMs: number; message: string };

/** Last line: how the run ended. */
export type EndLine = {
  type: 'end';
  ok: boolean;
  pace: PaceResult | null;
  partials: number;
  finals: number;
  errors: number;
};

export type LogLine = MetaLine | EventLine | ErrorLine | EndLine;

export function parseLog(text: string): LogLine[] {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as LogLine);
}
