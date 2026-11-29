/**
 * The `SttProvider` the session talks to. Wraps a provider adapter
 * (`SttConnector`) and adds what TECH_DESIGN section 5 asks for:
 *
 *  - reconnect with backoff when the connection drops;
 *  - a buffer of up to 30 s of audio that the provider has not finalized yet,
 *    replayed on the new connection, so words spoken while the socket was
 *    down are still transcribed;
 *  - `onStatus('reconnecting' | 'connected')` for the UI badge;
 *  - `onError`: `stt-auth` when the key is refused, `stt-failed` when the
 *    provider cannot be reached for too long.
 *
 * It also keeps every segment on the session timeline: a provider counts time
 * from the first audio of each connection, so segments of a later connection
 * are shifted by where that connection's audio started.
 */
import type { SttEvent, SttProvider, SttSegment, SttStartOptions } from '@shared/stt';
import { BYTES_PER_MS } from '../audio/protocol';
import { createLogger } from '../log';
import { PipelineError, type SttProviderHooks } from '../session/seams';
import { SttAuthError, SttFatalError, type ConnectionHandlers, type SttConnection, type SttConnector } from './connection';

const log = createLogger('stt');

export type ResilientOptions = {
  /** Used in log and error messages. */
  label?: string;
  /** Most audio kept for replay. Default 30 000 ms. */
  maxBufferMs?: number;
  /** Delay before reconnect attempt 1, 2, ...; the last value repeats. */
  backoffMs?: readonly number[];
  /** Give up (`stt-failed`) after this long without a connection. Default 120 000 ms. */
  giveUpAfterMs?: number;
};

const DEFAULT_BACKOFF_MS = [250, 500, 1000, 2000, 4000, 8000] as const;

type Buffered = { channel: number; pcm: Buffer; startMs: number; endMs: number };
type State = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'stopping' | 'stopped' | 'failed';

export class ResilientSttProvider implements SttProvider, SttProviderHooks {
  readonly supportedLanguages;
  readonly supportsAutoDetect;

  private readonly label: string;
  private readonly maxBufferMs: number;
  private readonly backoffMs: readonly number[];
  private readonly giveUpAfterMs: number;

  private readonly segmentListeners: Record<SttEvent, ((seg: SttSegment) => void)[]> = { partial: [], final: [] };
  private readonly statusListeners: ((status: 'connected' | 'reconnecting') => void)[] = [];
  private readonly errorListeners: ((err: PipelineError) => void)[] = [];

  private state: State = 'idle';
  private opts: SttStartOptions = { channels: 1, language: 'und', keyterms: [] };
  private conn: SttConnection | null = null;
  /** Bumped for every connection, so callbacks of an old one are ignored. */
  private generation = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private downSince = 0;
  private attempts = 0;

  /** Audio not yet known to be finalized, oldest first. */
  private buffer: Buffered[] = [];
  private bufferedBytes = 0;
  /** Per channel: milliseconds of audio pushed so far (the session timeline). */
  private position: number[] = [0, 0];
  /** Per channel: audio before this needs no replay. */
  private acked: number[] = [0, 0];
  /** Per channel: session time of the current connection's first audio. */
  private offset: number[] = [0, 0];
  /** Per channel: end of the last final emitted. */
  private lastFinalEnd: number[] = [0, 0];
  /** Per channel: results before this were already delivered by an earlier connection. */
  private replayedUntil: number[] = [0, 0];

  constructor(
    private readonly connector: SttConnector,
    options: ResilientOptions = {},
  ) {
    this.supportedLanguages = connector.supportedLanguages;
    this.supportsAutoDetect = connector.supportsAutoDetect;
    this.label = options.label ?? 'Speech-to-text';
    this.maxBufferMs = options.maxBufferMs ?? 30_000;
    this.backoffMs = options.backoffMs?.length ? options.backoffMs : DEFAULT_BACKOFF_MS;
    this.giveUpAfterMs = options.giveUpAfterMs ?? 120_000;
  }

  on(event: SttEvent, cb: (seg: SttSegment) => void): void {
    this.segmentListeners[event].push(cb);
  }
  onStatus(cb: (status: 'connected' | 'reconnecting') => void): void {
    this.statusListeners.push(cb);
  }
  onError(cb: (err: PipelineError) => void): void {
    this.errorListeners.push(cb);
  }

  /** Audio currently held for replay, in milliseconds per channel (for tests and diagnostics). */
  get bufferedMs(): number {
    return this.bufferedBytes / BYTES_PER_MS / this.opts.channels;
  }

  async start(opts: SttStartOptions): Promise<void> {
    if (this.state !== 'idle') throw new PipelineError('stt-failed', `${this.label}: already started.`);
    this.opts = opts;
    this.state = 'connecting';
    const generation = ++this.generation;
    let conn: SttConnection;
    try {
      conn = await this.connector.connect(opts, this.handlersFor(generation));
    } catch (err) {
      this.state = 'failed';
      throw toPipelineError(err);
    }
    if (this.state !== 'connecting') {
      // stop() was called while connecting.
      conn.abort();
      return;
    }
    this.conn = conn;
    this.state = 'connected';
    log.info(`${this.label}: connected`);
  }

  pushAudio(channel: number, pcm: Buffer): void {
    if (this.state !== 'connected' && this.state !== 'reconnecting') return;
    if (channel < 0 || channel >= this.opts.channels || pcm.length === 0) return;
    const startMs = this.position[channel]!;
    const endMs = startMs + pcm.length / BYTES_PER_MS;
    this.position[channel] = endMs;
    this.buffer.push({ channel, pcm, startMs, endMs });
    this.bufferedBytes += pcm.length;
    this.trim();
    if (this.state === 'connected') this.conn?.send(channel, pcm);
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped' || this.state === 'stopping') return;
    const wasConnected = this.state === 'connected';
    this.state = 'stopping';
    this.clearRetry();
    const conn = this.conn;
    if (conn && wasConnected) {
      // The provider flushes its last finals before it closes; they are still emitted.
      await conn.close().catch(() => {});
    } else {
      conn?.abort();
    }
    this.conn = null;
    this.generation++;
    this.buffer = [];
    this.bufferedBytes = 0;
    this.state = 'stopped';
  }

  private handlersFor(generation: number): ConnectionHandlers {
    const current = (): boolean => generation === this.generation;
    return {
      onSegment: (segment) => {
        if (current()) this.handleSegment(segment);
      },
      onProgress: (channel, upToMs) => {
        if (!current()) return;
        this.ack(channel, upToMs + (this.offset[channel] ?? 0));
      },
      onClose: (reason) => {
        if (current()) this.handleDrop(reason);
      },
    };
  }

  private handleSegment(raw: SttSegment): void {
    const channel = raw.channel;
    const shift = this.offset[channel] ?? 0;
    let segment: SttSegment =
      shift === 0
        ? raw
        : {
            ...raw,
            startMs: raw.startMs + shift,
            endMs: raw.endMs + shift,
            words: raw.words.map((w) => ({ ...w, start: w.start + shift, end: w.end + shift })),
          };

    // After a reconnect the replayed audio can overlap what the previous
    // connection already finalized. Finals never repeat: drop that part.
    const boundary = this.replayedUntil[channel] ?? 0;
    if (segment.startMs < boundary) {
      if (segment.endMs <= boundary) return;
      if (segment.words.length > 0) {
        const words = segment.words.filter((w) => (w.start + w.end) / 2 >= boundary);
        if (words.length === 0) return;
        if (words.length < segment.words.length) {
          segment = {
            ...segment,
            words,
            text: words.map((w) => w.text).join(' '),
            startMs: words[0]!.start,
          };
        }
      }
    }

    if (segment.isFinal) {
      this.lastFinalEnd[channel] = Math.max(this.lastFinalEnd[channel] ?? 0, segment.endMs);
      this.ack(channel, segment.endMs);
    }
    for (const cb of this.segmentListeners[segment.isFinal ? 'final' : 'partial']) cb(segment);
  }

  private ack(channel: number, upToMs: number): void {
    if (upToMs > (this.acked[channel] ?? 0)) {
      this.acked[channel] = upToMs;
      this.trim();
    }
  }

  /** Drops audio that needs no replay, and the oldest audio beyond the buffer limit. */
  private trim(): void {
    const maxBytes = this.maxBufferMs * BYTES_PER_MS * this.opts.channels;
    let drop = 0;
    while (drop < this.buffer.length) {
      const head = this.buffer[drop]!;
      const finalized = head.endMs <= (this.acked[head.channel] ?? 0);
      if (!finalized && this.bufferedBytes <= maxBytes) break;
      this.bufferedBytes -= head.pcm.length;
      drop++;
    }
    if (drop > 0) this.buffer.splice(0, drop);
  }

  private handleDrop(reason: Error): void {
    if (this.state !== 'connected') return;
    if (reason instanceof SttAuthError || reason instanceof SttFatalError) {
      // The provider said why it hung up, and connecting again would get the same answer.
      this.fail(toPipelineError(reason));
      return;
    }
    this.conn = null;
    this.generation++;
    this.state = 'reconnecting';
    this.downSince = Date.now();
    this.attempts = 0;
    log.warn(`${this.label}: connection lost (${reason.message}); reconnecting`);
    for (const cb of this.statusListeners) cb('reconnecting');
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    const delay = this.backoffMs[Math.min(this.attempts, this.backoffMs.length - 1)]!;
    this.attempts++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.reconnect();
    }, delay);
  }

  private async reconnect(): Promise<void> {
    if (this.state !== 'reconnecting') return;
    const generation = ++this.generation;
    let conn: SttConnection;
    try {
      conn = await this.connector.connect(this.opts, this.handlersFor(generation));
    } catch (err) {
      if (this.state !== 'reconnecting' || generation !== this.generation) return;
      if (err instanceof SttAuthError || err instanceof SttFatalError) {
        this.fail(toPipelineError(err));
      } else if (Date.now() - this.downSince >= this.giveUpAfterMs) {
        this.fail(
          new PipelineError(
            'stt-failed',
            `${this.label}: could not reconnect for ${Math.round(this.giveUpAfterMs / 1000)} s (${messageOf(err)}).`,
          ),
        );
      } else {
        log.warn(`${this.label}: reconnect attempt ${this.attempts} failed (${messageOf(err)})`);
        this.scheduleRetry();
      }
      return;
    }
    if (this.state !== 'reconnecting' || generation !== this.generation) {
      conn.abort();
      return;
    }

    // The new connection's clock starts at the first audio it is sent.
    for (let ch = 0; ch < this.opts.channels; ch++) {
      const first = this.buffer.find((entry) => entry.channel === ch);
      this.offset[ch] = first ? first.startMs : this.position[ch]!;
      this.replayedUntil[ch] = this.lastFinalEnd[ch] ?? 0;
    }
    this.conn = conn;
    this.state = 'connected';
    const replayMs = Math.round(this.bufferedMs);
    // Everything pushed while the socket was down, plus what was sent but never finalized.
    for (const entry of this.buffer) conn.send(entry.channel, entry.pcm);
    log.info(`${this.label}: reconnected after ${Date.now() - this.downSince} ms, replayed ${replayMs} ms of audio`);
    for (const cb of this.statusListeners) cb('connected');
  }

  private fail(err: PipelineError): void {
    if (this.state === 'failed' || this.state === 'stopped' || this.state === 'stopping') return;
    this.state = 'failed';
    this.clearRetry();
    this.conn?.abort();
    this.conn = null;
    this.generation++;
    this.buffer = [];
    this.bufferedBytes = 0;
    log.error(`${this.label}: giving up: ${err.message}`);
    for (const cb of this.errorListeners) cb(err);
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}

export function toPipelineError(err: unknown): PipelineError {
  if (err instanceof PipelineError) return err;
  if (err instanceof SttAuthError) return new PipelineError('stt-auth', err.message);
  return new PipelineError('stt-failed', messageOf(err));
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
