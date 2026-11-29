/**
 * What a provider adapter implements: ONE connection's lifetime. Everything
 * that is the same for every provider (reconnect with backoff, the 30 s audio
 * buffer and its replay, the status and error hooks, keeping segment times on
 * the session timeline across reconnects) lives in `ResilientSttProvider`.
 *
 * To add a provider: write one file in `providers/` exporting an
 * `SttConnector` factory, and add one entry to `registry.ts`.
 */
import type { LangCode, SttSegment, SttStartOptions, SttWord } from '@shared/stt';

export type ConnectionHandlers = {
  /**
   * A partial or final segment. Times are milliseconds from the first audio
   * sent on THIS connection (which is what every provider reports).
   */
  onSegment(segment: SttSegment): void;
  /**
   * Optional: the provider will send no more results for this channel's audio
   * before `upToMs` (connection time). Lets the buffer drop audio that needs no
   * replay. Without it, the end of each final segment is used.
   */
  onProgress(channel: number, upToMs: number): void;
  /**
   * The connection ended without `close()` or `abort()` having been called.
   * Pass an `SttAuthError` or `SttFatalError` when the provider said why and a
   * reconnect cannot help; any other error is followed by a reconnect.
   */
  onClose(reason: Error): void;
};

export interface SttConnection {
  /** 16 kHz mono s16le for one channel. Frames of the channels arrive interleaved in time order. */
  send(channel: number, pcm: Buffer): void;
  /** Asks the provider for its remaining finals and resolves when the connection has closed. */
  close(): Promise<void>;
  /** Drops the connection now. No handler is called afterwards. */
  abort(): void;
}

export interface SttConnector {
  readonly supportedLanguages: readonly LangCode[];
  readonly supportsAutoDetect: boolean;
  /**
   * Opens a connection. Rejects with `SttAuthError` when the key is refused,
   * `SttFatalError` when retrying cannot help, and any other error for
   * failures worth retrying (network down, server busy).
   */
  connect(opts: SttStartOptions, handlers: ConnectionHandlers): Promise<SttConnection>;
}

/** The provider refused the API key. Never carries the key. */
export class SttAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SttAuthError';
  }
}

/** A failure that a retry cannot fix (bad request, no credit left). */
export class SttFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SttFatalError';
  }
}

/** What an adapter is given. `apiKey` comes from secure storage and must never be logged. */
export type ProviderConfig = {
  apiKey: string;
  /** Overrides the provider's WebSocket URL (tests, regional endpoints). */
  url?: string;
};

/** Language to stamp on segments when the provider does not report one. */
export function fallbackLanguage(requested: LangCode | 'auto'): LangCode {
  return requested === 'auto' ? 'und' : requested;
}

/** Builds a segment from words. Unless given, the speaker is whoever said most of the words. */
export function segmentFromWords(args: {
  channel: number;
  words: SttWord[];
  isFinal: boolean;
  language: LangCode;
  text?: string;
  speaker?: string | null;
}): SttSegment {
  const { words } = args;
  let speaker = args.speaker ?? null;
  if (args.speaker === undefined) {
    const counts = new Map<string, number>();
    for (const w of words) if (w.speaker !== undefined) counts.set(w.speaker, (counts.get(w.speaker) ?? 0) + 1);
    let best = 0;
    for (const [id, n] of counts) {
      if (n > best) {
        best = n;
        speaker = id;
      }
    }
  }
  return {
    channel: args.channel,
    speaker,
    language: args.language,
    text: (args.text ?? words.map((w) => w.text).join(' ')).trim(),
    words,
    isFinal: args.isFinal,
    startMs: words[0]?.start ?? 0,
    endMs: words[words.length - 1]?.end ?? 0,
  };
}

/** Most severe first: a refused key, then a failure a retry cannot fix, then anything else. */
export function worstError(errors: readonly unknown[]): Error {
  const all = errors.map((e) => (e instanceof Error ? e : new Error(String(e))));
  return all.find((e) => e instanceof SttAuthError) ?? all.find((e) => e instanceof SttFatalError) ?? all[0] ?? new Error('unknown error');
}
