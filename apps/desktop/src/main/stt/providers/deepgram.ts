/**
 * Deepgram Nova-3 live streaming, ported from the M0 bake-off adapter
 * (`scripts/bakeoff/src/providers/deepgram.ts`).
 * https://developers.deepgram.com/reference/speech-to-text/listen-streaming
 *
 * Not yet run against the live service: request parameters and message
 * shapes follow Deepgram's documentation as read on 2026-11-26.
 */
import type WebSocket from 'ws';
import type { LangCode, SttSegment, SttStartOptions, SttWord } from '@shared/stt';
import { FRAME_BYTES } from '../../audio/protocol';
import { createLogger } from '../../log';
import {
  fallbackLanguage,
  type ConnectionHandlers,
  type ProviderConfig,
  type SttConnection,
  type SttConnector,
} from '../connection';
import { isOpen, openSocket, parseJson, waitForClose } from '../socket';

const log = createLogger('stt.deepgram');

export const DEEPGRAM_URL = 'wss://api.deepgram.com/v1/listen';
const LABEL = 'Deepgram';

/** A small, widely supported set; Deepgram's full Nova-3 list is in docs/m0/stt-provider-research.md. */
const LANGUAGES: readonly LangCode[] = [
  'en', 'zh', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'ja', 'ko', 'hi', 'ru', 'tr', 'vi', 'sv', 'da', 'fi',
];

/** Builds the request URL. It never contains the API key (that goes in a header). */
export function deepgramUrl(base: string, opts: SttStartOptions): string {
  const q = new URLSearchParams({
    model: 'nova-3',
    language: opts.language === 'auto' ? 'multi' : opts.language,
    encoding: 'linear16',
    sample_rate: '16000',
    channels: String(opts.channels),
    interim_results: 'true',
    smart_format: 'true',
    diarize_model: 'latest',
    // 10 ms (the default) cuts finals mid-sentence; 300 ms gives sentence-like finals.
    endpointing: '300',
    // Opt out of the Model Improvement Program: no retention of meeting audio.
    mip_opt_out: 'true',
  });
  if (opts.channels === 2) q.set('multichannel', 'true');
  for (const term of opts.keyterms) q.append('keyterm', term);
  return `${base}?${q.toString()}`;
}

type DgWord = {
  word?: string;
  punctuated_word?: string;
  start?: number;
  end?: number;
  speaker?: number;
  language?: string;
};

type DgResults = {
  type?: string;
  is_final?: boolean;
  start?: number;
  duration?: number;
  channel_index?: unknown;
  channel?: { alternatives?: { transcript?: unknown; words?: unknown; languages?: unknown }[] };
};

function channelOf(msg: DgResults): number {
  return Array.isArray(msg.channel_index) ? Number(msg.channel_index[0]) || 0 : 0;
}

/** Converts a Deepgram `Results` message to a segment, or null when it carries no text. */
export function parseDeepgramResults(input: unknown, requested: LangCode | 'auto'): SttSegment | null {
  const msg = input as DgResults | null;
  if (!msg || msg.type !== 'Results') return null;
  const alt = msg.channel?.alternatives?.[0];
  if (!alt) return null;
  const dgWords: DgWord[] = Array.isArray(alt.words) ? (alt.words as DgWord[]) : [];
  const transcript = typeof alt.transcript === 'string' ? alt.transcript.trim() : '';
  if (!transcript && dgWords.length === 0) return null;

  const words: SttWord[] = dgWords.map((w) => {
    const word: SttWord = {
      text: w.punctuated_word ?? w.word ?? '',
      start: Math.round((w.start ?? 0) * 1000),
      end: Math.round((w.end ?? 0) * 1000),
    };
    if (w.speaker !== undefined) word.speaker = String(w.speaker);
    if (typeof w.language === 'string' && w.language) word.language = w.language;
    return word;
  });

  const languages = Array.isArray(alt.languages) ? alt.languages : [];
  const language: LangCode =
    words.find((w) => w.language)?.language ??
    (typeof languages[0] === 'string' ? languages[0] : fallbackLanguage(requested));

  // The segment's speaker is the one who said most of its words.
  const counts = new Map<string, number>();
  for (const w of words) if (w.speaker !== undefined) counts.set(w.speaker, (counts.get(w.speaker) ?? 0) + 1);
  let speaker: string | null = null;
  let best = 0;
  for (const [id, n] of counts) {
    if (n > best) {
      best = n;
      speaker = id;
    }
  }

  const startMs = words.length > 0 ? words[0]!.start : Math.round((msg.start ?? 0) * 1000);
  const endMs =
    words.length > 0 ? words[words.length - 1]!.end : Math.round(((msg.start ?? 0) + (msg.duration ?? 0)) * 1000);
  return {
    channel: channelOf(msg),
    speaker,
    language,
    text: transcript || words.map((w) => w.text).join(' '),
    words,
    isFinal: msg.is_final === true,
    startMs,
    endMs,
  };
}

/** For a final `Results` message (with or without text): the audio it covers up to, per channel. */
export function deepgramProgress(input: unknown): { channel: number; upToMs: number } | null {
  const msg = input as DgResults | null;
  if (!msg || msg.type !== 'Results' || msg.is_final !== true) return null;
  if (typeof msg.start !== 'number' || typeof msg.duration !== 'number') return null;
  return { channel: channelOf(msg), upToMs: Math.round((msg.start + msg.duration) * 1000) };
}

/** Interleaves two equal-length mono 16-bit buffers into one stereo buffer. */
export function interleave(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.allocUnsafe(a.length * 2);
  for (let i = 0, o = 0; i + 1 < a.length; i += 2, o += 4) {
    out[o] = a[i]!;
    out[o + 1] = a[i + 1]!;
    out[o + 2] = b[i]!;
    out[o + 3] = b[i + 1]!;
  }
  return out;
}

/** If one channel is this many frames ahead of the other, the missing side is sent as silence. */
const MAX_UNPAIRED_FRAMES = 100;

class DeepgramConnection implements SttConnection {
  private pending: [Buffer[], Buffer[]] = [[], []];
  private closing = false;

  constructor(
    private readonly ws: WebSocket,
    private readonly channels: 1 | 2,
  ) {}

  /** True once `close()` or `abort()` was called: a socket close is then expected. */
  get expectedToClose(): boolean {
    return this.closing;
  }

  send(channel: number, pcm: Buffer): void {
    if (!isOpen(this.ws)) return;
    if (this.channels === 1) {
      this.ws.send(pcm);
      return;
    }
    // Two channels go down one socket as interleaved stereo; pair frames up as they arrive.
    const mine = this.pending[channel === 1 ? 1 : 0];
    const other = this.pending[channel === 1 ? 0 : 1];
    mine.push(pcm);
    if (other.length === 0 && mine.length > MAX_UNPAIRED_FRAMES) other.push(Buffer.alloc(pcm.length || FRAME_BYTES));
    while (this.pending[0].length > 0 && this.pending[1].length > 0) {
      const a = this.pending[0].shift()!;
      const b = this.pending[1].shift()!;
      this.ws.send(a.length === b.length ? interleave(a, b) : interleave(a, fit(b, a.length)));
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    if (isOpen(this.ws)) this.ws.send(JSON.stringify({ type: 'CloseStream' }));
    await waitForClose(this.ws, 5_000);
  }

  abort(): void {
    this.closing = true;
    try {
      this.ws.terminate();
    } catch {
      // Already closed.
    }
  }
}

function fit(buf: Buffer, length: number): Buffer {
  if (buf.length >= length) return buf.subarray(0, length);
  const out = Buffer.alloc(length);
  buf.copy(out);
  return out;
}

export function createDeepgramConnector(cfg: ProviderConfig): SttConnector {
  return {
    supportedLanguages: LANGUAGES,
    /** `language=multi` (Nova-3 Multilingual). */
    supportsAutoDetect: true,
    async connect(opts: SttStartOptions, handlers: ConnectionHandlers): Promise<SttConnection> {
      const ws = await openSocket(
        deepgramUrl(cfg.url ?? DEEPGRAM_URL, opts),
        { Authorization: `Token ${cfg.apiKey}` },
        LABEL,
        (data, isBinary) => {
          if (isBinary) return;
          const msg = parseJson(data) as { type?: string; description?: unknown; message?: unknown } | null;
          if (!msg) return;
          if (msg.type === 'Error') {
            log.warn(`provider error: ${String(msg.description ?? msg.message ?? 'unknown')}`);
            return;
          }
          const segment = parseDeepgramResults(msg, opts.language);
          const progress = deepgramProgress(msg);
          if (segment) {
            handlers.onSegment(segment);
          } else if (progress) {
            // A final with no text: whatever was shown as in progress for this stretch was retracted.
            const startMs = Math.round(((msg as DgResults).start ?? 0) * 1000);
            handlers.onSegment({
              channel: progress.channel,
              speaker: null,
              language: fallbackLanguage(opts.language),
              text: '',
              words: [],
              isFinal: true,
              startMs,
              endMs: progress.upToMs,
            });
          }
          // After the segment, so its audio is released only once its text was delivered.
          if (progress) handlers.onProgress(progress.channel, progress.upToMs);
        },
      );
      const conn = new DeepgramConnection(ws, opts.channels);
      let lastError: Error | null = null;
      ws.on('error', (err) => {
        lastError = err;
      });
      ws.on('close', (code, reason) => {
        if (conn.expectedToClose) return;
        const why = reason.toString() || lastError?.message || 'no reason given';
        handlers.onClose(new Error(`socket closed with code ${code}: ${why}`));
      });
      return conn;
    },
  };
}
