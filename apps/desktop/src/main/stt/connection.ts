/**
 * What a provider adapter implements: ONE connection's lifetime. Everything
 * that is the same for every provider (reconnect with backoff, the 30 s audio
 * buffer and its replay, the status and error hooks, keeping segment times on
 * the session timeline across reconnects) lives in `ResilientSttProvider`.
 *
 * To add a provider: write one file in `providers/` exporting an
 * `SttConnector` factory, and add one entry to `registry.ts`.
 */
import type { LangCode, SttSegment, SttStartOptions } from '@shared/stt';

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
  /** The connection ended without `close()` or `abort()` having been called. */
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
