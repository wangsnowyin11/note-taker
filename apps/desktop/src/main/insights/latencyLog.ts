/**
 * One line per "Catch me up" and per key-points update: how long it took and
 * how much text went in and out. App log, plus `insights-latency.jsonl` in the
 * user-data directory. Numbers and flags only: never transcript or summary
 * text, never a credential.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { LlmErrorCode } from '@shared/llm';
import { createLogger } from '../log';

const log = createLogger('insights-latency');

export const INSIGHTS_LATENCY_FILE_NAME = 'insights-latency.jsonl';

export type InsightsLatencyEntry = {
  at: number;
  kind: 'catch-up' | 'key-points';
  /** catch-up: `button` or `hotkey`. key-points: what started the update. */
  reason: string;
  backend: string;
  model: string;
  lang: string;
  /** Transcript sent: sentences and characters. */
  sentences: number;
  chars: number;
  /** Characters of the whole prompt (system + user) and of the answer. */
  promptChars: number;
  answerChars: number;
  /** catch-up: milliseconds from the command reaching the main process to the first summary text being sent to the windows. */
  firstTextMs: number | null;
  /** Milliseconds until the answer was complete (and, for key points, stored). */
  completeMs: number | null;
  /** Model requests made (2 when an unusable answer was asked for again). */
  requests: number;
  outcome: 'ok' | 'empty' | 'cancelled' | LlmErrorCode;
  /** Measurements of the last request, from the backend (`warm`, `helperStartMs`, token counts). */
  llm: Record<string, number | boolean | string | null>;
};

export interface InsightsLatencySink {
  record(entry: InsightsLatencyEntry): void;
}

export class InsightsLatencyLog implements InsightsLatencySink {
  private queue: Promise<void> = Promise.resolve();

  /** @param file null: app log only. */
  constructor(private readonly file: string | null) {}

  record(entry: InsightsLatencyEntry): void {
    const ms = (value: number | null): string => (value === null ? '-' : `${Math.round(value)} ms`);
    log.info(
      `${entry.kind} (${entry.reason}) ${entry.backend} ${entry.model} ->${entry.lang} ${entry.sentences} sentences/${entry.chars} chars: ` +
        `${entry.kind === 'catch-up' ? `first text ${ms(entry.firstTextMs)}, ` : ''}complete ${ms(entry.completeMs)}, ${entry.requests} request(s)` +
        `${entry.llm.warm === true ? ' (warm)' : entry.llm.warm === false ? ' (cold)' : ''} [${entry.outcome}]`,
    );
    const file = this.file;
    if (!file) return;
    const line = `${JSON.stringify(entry)}\n`;
    this.queue = this.queue
      .then(async () => {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, line);
      })
      .catch((err: unknown) => log.warn('could not write the insights latency file', err));
  }

  flush(): Promise<void> {
    return this.queue;
  }
}
