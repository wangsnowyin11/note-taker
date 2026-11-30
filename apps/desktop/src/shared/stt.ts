/**
 * Speech-to-text provider contract (docs/TECH_DESIGN.md section 3.2 and 8.1).
 *
 * Copied from `scripts/bakeoff/src/stt/types.ts` with semantics unchanged; the
 * only difference is that `LangCode` is imported from `./lang` instead of
 * being declared here.
 *
 * MAIN PROCESS ONLY: `SttProvider.pushAudio` takes a Node `Buffer`, so this
 * file is excluded from the renderer's TypeScript project and is not
 * re-exported from `./index`. Import it as `@shared/stt`.
 */
import type { LangCode } from './lang';

export type { LangCode };

export type SttWord = {
  text: string;
  /** Milliseconds from the start of the stream. */
  start: number;
  /** Milliseconds from the start of the stream. */
  end: number;
  speaker?: string;
  /** Language of this word, when the provider reports it per word (mixed-language speech). Added in M1-D. */
  language?: LangCode;
};

export type SttSegment = {
  /** 0 = mic, 1 = system */
  channel: number;
  /** Provider's speaker id within the channel. */
  speaker: string | null;
  /** Language this segment was spoken in; always set. */
  language: LangCode;
  text: string;
  words: SttWord[];
  isFinal: boolean;
  /** Milliseconds from the start of the stream. */
  startMs: number;
  /** Milliseconds from the start of the stream. */
  endMs: number;
};

export type SttStartOptions = {
  channels: 1 | 2;
  /** 'en' in P0. Later: any single language code, or 'auto' for per-segment detection. */
  language: LangCode | 'auto';
  keyterms: string[];
  /** M4: how some key terms are pronounced (term -> spellings), for providers that can use it. */
  soundsLike?: Record<string, string[]>;
};

export type SttEvent = 'partial' | 'final';

export interface SttProvider {
  /**
   * Declared capabilities (section 8.1): languages this provider can be
   * started with, and whether `language: 'auto'` is accepted.
   */
  readonly supportedLanguages: readonly LangCode[];
  readonly supportsAutoDetect: boolean;

  start(opts: SttStartOptions): Promise<void>;
  /** 16 kHz mono 16-bit little-endian PCM for one channel. */
  pushAudio(channel: number, pcm: Buffer): void;
  /**
   * `partial`: the current in-progress text for a channel; each partial
   * replaces the previous one. `final`: text that will not change again.
   */
  on(event: SttEvent, cb: (seg: SttSegment) => void): void;
  stop(): Promise<void>;
}
