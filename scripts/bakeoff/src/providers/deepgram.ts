import type WebSocket from 'ws';
import type { LangCode, SttSegment, SttStartOptions, SttWord } from '../stt/types.ts';
import {
  BaseProvider,
  COMMON_LANGUAGES,
  fallbackLanguage,
  isOpen,
  openSocket,
  parseJson,
  segmentFromWords,
  waitForClose,
  type ProviderConfig,
  type ProviderInfo,
} from './base.ts';

/**
 * Deepgram Nova-3 live streaming.
 * https://developers.deepgram.com/reference/speech-to-text/listen-streaming
 */
const DEFAULT_URL = 'wss://api.deepgram.com/v1/listen';

export const DEEPGRAM_INFO: ProviderInfo = {
  id: 'deepgram',
  label: 'Deepgram Nova-3',
  envVar: 'DEEPGRAM_API_KEY',
  model: 'nova-3',
  // $0.0048/min Nova-3 + $0.0020 diarization + $0.0013 keyterm prompting
  usdPerHourPerStream: (0.0048 + 0.002 + 0.0013) * 60,
  twoChannelBilling: 'per-channel',
  nativeMultichannel: true,
  pricingNote: 'Nova-3 monolingual promo $0.29/h + diarization $0.12/h + keyterms $0.08/h; multichannel billed per channel',
  pricingSource: 'https://deepgram.com/pricing',
};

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

/** Converts a Deepgram `Results` message to a segment, or null when it carries no text. */
export function parseDeepgramResults(msg: any, requested: LangCode | 'auto'): SttSegment | null {
  if (!msg || msg.type !== 'Results') return null;
  const alt = msg.channel?.alternatives?.[0];
  if (!alt) return null;
  const dgWords: DgWord[] = Array.isArray(alt.words) ? alt.words : [];
  const transcript: string = typeof alt.transcript === 'string' ? alt.transcript : '';
  if (!transcript.trim() && dgWords.length === 0) return null;
  const words: SttWord[] = dgWords.map((w) => {
    const word: SttWord = {
      text: w.punctuated_word ?? w.word ?? '',
      start: Math.round((w.start ?? 0) * 1000),
      end: Math.round((w.end ?? 0) * 1000),
    };
    if (w.speaker !== undefined) word.speaker = String(w.speaker);
    return word;
  });
  const language: LangCode =
    dgWords.find((w) => w.language)?.language ??
    (Array.isArray(alt.languages) && typeof alt.languages[0] === 'string' ? alt.languages[0] : fallbackLanguage(requested));
  const seg = segmentFromWords({
    channel: Array.isArray(msg.channel_index) ? Number(msg.channel_index[0]) || 0 : 0,
    words,
    isFinal: msg.is_final === true,
    language,
    text: transcript,
  });
  if (words.length === 0) {
    seg.startMs = Math.round((msg.start ?? 0) * 1000);
    seg.endMs = Math.round(((msg.start ?? 0) + (msg.duration ?? 0)) * 1000);
  }
  return seg;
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

export class DeepgramProvider extends BaseProvider {
  readonly info = DEEPGRAM_INFO;
  readonly supportedLanguages = COMMON_LANGUAGES;
  /** `language=multi` (Nova-3 Multilingual). */
  readonly supportsAutoDetect = true;

  private ws: WebSocket | null = null;
  private channels: 1 | 2 = 1;
  private language: LangCode | 'auto' = 'en';
  private pending: [Buffer[], Buffer[]] = [[], []];
  private readonly cfg: ProviderConfig;

  constructor(cfg: ProviderConfig) {
    super();
    this.cfg = cfg;
  }

  async start(opts: SttStartOptions): Promise<void> {
    this.channels = opts.channels;
    this.language = opts.language;
    this.pending = [[], []];
    const ws = await openSocket(
      deepgramUrl(this.cfg.url ?? DEFAULT_URL, opts),
      { Authorization: `Token ${this.cfg.apiKey}` },
      this.info.label,
      (_ws, data, isBinary) => {
        if (isBinary) return;
        const msg = parseJson(data) as any;
        if (!msg) return;
        this.emitRaw(msg);
        if (msg.type === 'Error') {
          this.emitError(new Error(`${this.info.label}: ${msg.description ?? msg.message ?? 'error'}`));
          return;
        }
        const seg = parseDeepgramResults(msg, this.language);
        if (seg) this.emitSegment(seg);
      },
    );
    this.ws = ws;
    ws.on('error', (err) => this.emitError(new Error(`${this.info.label}: ${err.message}`)));
    ws.on('close', (code, reason) => {
      if (code !== 1000 && code !== 1005) {
        this.emitError(new Error(`${this.info.label}: socket closed with code ${code} ${reason.toString()}`));
      }
    });
  }

  pushAudio(channel: number, pcm: Buffer): void {
    if (!isOpen(this.ws)) return;
    if (this.channels === 1) {
      this.ws.send(pcm);
      return;
    }
    // Two channels go down one socket as interleaved stereo; pair frames up as they arrive.
    this.pending[channel === 1 ? 1 : 0].push(pcm);
    while (this.pending[0].length > 0 && this.pending[1].length > 0) {
      this.ws.send(interleave(this.pending[0].shift()!, this.pending[1].shift()!));
    }
  }

  async stop(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    if (isOpen(ws)) ws.send(JSON.stringify({ type: 'CloseStream' }));
    await waitForClose(ws, 10_000);
    this.ws = null;
  }
}
