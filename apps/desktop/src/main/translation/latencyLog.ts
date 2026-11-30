/**
 * Latency record of every translation the user asked for (TECH_DESIGN 3.4).
 * This is how "is translate-on-click fast enough" gets judged: one line per
 * click in the app log and in `translation-latency.jsonl` in the user-data
 * directory. Numbers and flags only: never transcript text, never a credential.
 *
 * Summary: `npm run latency:summary` (scripts/translation-latency.mjs).
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { LlmErrorCode } from '@shared/llm';
import { createLogger } from '../log';

const log = createLogger('translation-latency');

export const LATENCY_FILE_NAME = 'translation-latency.jsonl';

export type LatencyEntry = {
  /** Wall-clock time of the click (epoch ms). */
  at: number;
  /** What started it: the button, a retry, the UI filling a gap, a new sentence of a followed turn, "Translate all". */
  reason: 'click' | 'retry' | 'auto' | 'follow' | 'batch';
  backend: string;
  model: string;
  sourceLang: string;
  targetLang: string;
  /** Turn length: sentences and characters that needed translating. 0 when everything was stored already. */
  sentences: number;
  chars: number;
  /** True when nothing had to be translated: the turn switched from stored text. */
  cached: boolean;
  /** Milliseconds from the request reaching the main process to the first translated text being sent to the window. */
  firstTextMs: number | null;
  /** Milliseconds until the last sentence was complete. */
  completeMs: number | null;
  outcome: 'ok' | 'cancelled' | LlmErrorCode;
  /** Time spent waiting for a free request slot. */
  queuedMs: number;
  /** Model requests made. */
  requests: number;
  /** Measurements of the first request, from the backend (e.g. `warm`, `helperStartMs`, token counts). */
  llm: Record<string, number | boolean | string | null>;
};

export interface LatencySink {
  record(entry: LatencyEntry): void;
}

export class LatencyLog implements LatencySink {
  private queue: Promise<void> = Promise.resolve();

  /** @param file null: app log only. */
  constructor(private readonly file: string | null) {}

  record(entry: LatencyEntry): void {
    const ms = (value: number | null): string => (value === null ? '-' : `${Math.round(value)} ms`);
    log.info(
      `${entry.reason} ${entry.backend} ${entry.model} ${entry.sourceLang}->${entry.targetLang} ` +
        `${entry.sentences} sentences/${entry.chars} chars: first text ${ms(entry.firstTextMs)}, complete ${ms(entry.completeMs)}` +
        `${entry.cached ? ' (stored)' : ''}${entry.llm.warm === true ? ' (warm)' : entry.llm.warm === false ? ' (cold)' : ''} [${entry.outcome}]`,
    );
    const file = this.file;
    if (!file) return;
    const line = `${JSON.stringify(entry)}\n`;
    this.queue = this.queue
      .then(async () => {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, line);
      })
      .catch((err: unknown) => log.warn('could not write the latency file', err));
  }

  /** Resolves when everything recorded so far is on disk. */
  flush(): Promise<void> {
    return this.queue;
  }
}
