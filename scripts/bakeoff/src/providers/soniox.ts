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
 * Soniox real-time (single channel per session).
 * https://docs.soniox.com/api-reference/stt/websocket-api
 */
const DEFAULT_URL = 'wss://stt-rt.soniox.com/transcribe-websocket';
const MODEL = 'stt-rt-v6';

export const SONIOX_INFO: ProviderInfo = {
  id: 'soniox',
  label: 'Soniox stt-rt-v6',
  envVar: 'SONIOX_API_KEY',
  model: MODEL,
  usdPerHourPerStream: 0.12,
  twoChannelBilling: 'per-channel',
  nativeMultichannel: false,
  pricingNote: 'about $0.12/h (token-priced), diarization and language id included; one session per channel',
  pricingSource: 'https://soniox.com/pricing',
};

export function sonioxStartMessage(opts: SttStartOptions): Record<string, unknown> {
  const msg: Record<string, unknown> = {
    model: MODEL,
    audio_format: 'pcm_s16le',
    sample_rate: 16000,
    num_channels: 1,
    enable_speaker_diarization: true,
    enable_language_identification: true,
    enable_endpoint_detection: true,
  };
  if (opts.language !== 'auto') msg.language_hints = [opts.language];
  if (opts.keyterms.length > 0) msg.context = { terms: opts.keyterms };
  return msg;
}

export type SonioxToken = {
  text: string;
  start_ms?: number;
  end_ms?: number;
  is_final?: boolean;
  speaker?: string | number;
  language?: string;
  translation_status?: string;
};

const isMarker = (t: SonioxToken) => t.text === '<end>' || t.text === '<fin>';

/** Joins sub-word tokens into words: a token that starts with whitespace starts a new word. */
export function sonioxTokensToWords(tokens: SonioxToken[]): SttWord[] {
  const words: SttWord[] = [];
  let newWord = true;
  for (const t of tokens) {
    if (isMarker(t) || t.translation_status === 'translation') continue;
    const startsWithSpace = /^\s/.test(t.text);
    const text = t.text.trim();
    const speaker = t.speaker !== undefined ? String(t.speaker) : undefined;
    const last = words[words.length - 1];
    if (text && last && !newWord && !startsWithSpace && last.speaker === speaker) {
      last.text += text;
      if (t.end_ms !== undefined) last.end = t.end_ms;
    } else if (text) {
      const word: SttWord = { text, start: t.start_ms ?? last?.end ?? 0, end: t.end_ms ?? t.start_ms ?? last?.end ?? 0 };
      if (speaker !== undefined) word.speaker = speaker;
      words.push(word);
    }
    newWord = /\s$/.test(t.text);
  }
  return words;
}

/**
 * Turns Soniox's token stream into partial/final segments.
 * Final tokens are sent once and accumulate; non-final tokens are replaced by
 * every response. An utterance is closed (emitted as final) at an `<end>` /
 * `<fin>` marker, when the speaker changes, or when the stream finishes.
 */
export class SonioxAssembler {
  private finals: SonioxToken[] = [];
  private readonly requested: LangCode | 'auto';

  constructor(requested: LangCode | 'auto') {
    this.requested = requested;
  }

  push(response: { tokens?: SonioxToken[]; finished?: boolean }): SttSegment[] {
    const out: SttSegment[] = [];
    const nonFinal: SonioxToken[] = [];
    for (const t of response.tokens ?? []) {
      if (typeof t?.text !== 'string') continue;
      if (!t.is_final) {
        nonFinal.push(t);
        continue;
      }
      if (isMarker(t)) {
        this.close(out);
        continue;
      }
      const prev = this.finals[this.finals.length - 1];
      if (prev && prev.speaker !== undefined && t.speaker !== undefined && String(prev.speaker) !== String(t.speaker)) {
        this.close(out);
      }
      this.finals.push(t);
    }
    if (response.finished) {
      this.close(out);
    } else if (this.finals.length + nonFinal.length > 0) {
      const seg = this.build([...this.finals, ...nonFinal], false);
      if (seg) out.push(seg);
    }
    return out;
  }

  private close(out: SttSegment[]): void {
    const seg = this.build(this.finals, true);
    this.finals = [];
    if (seg) out.push(seg);
  }

  private build(tokens: SonioxToken[], isFinal: boolean): SttSegment | null {
    const words = sonioxTokensToWords(tokens);
    if (words.length === 0) return null;
    const language = tokens.find((t) => t.language)?.language ?? fallbackLanguage(this.requested);
    return segmentFromWords({ channel: 0, words, isFinal, language });
  }
}

export class SonioxProvider extends BaseProvider {
  readonly info = SONIOX_INFO;
  readonly supportedLanguages = COMMON_LANGUAGES;
  readonly supportsAutoDetect = true;

  private ws: WebSocket | null = null;
  private readonly cfg: ProviderConfig;

  constructor(cfg: ProviderConfig) {
    super();
    this.cfg = cfg;
  }

  async start(opts: SttStartOptions): Promise<void> {
    if (opts.channels !== 1) throw new Error(`${this.info.label}: one session per channel (wrap in PerChannelProvider)`);
    const assembler = new SonioxAssembler(opts.language);
    const ws = await openSocket(
      this.cfg.url ?? process.env.SONIOX_RT_URL ?? DEFAULT_URL,
      { Authorization: `Bearer ${this.cfg.apiKey}` },
      this.info.label,
      (ws, data, isBinary) => {
      if (isBinary) return;
      const msg = parseJson(data) as any;
      if (!msg) return;
      this.emitRaw(msg);
      if (msg.error_code !== undefined || msg.error_type !== undefined) {
        // Auth failures arrive here (after the socket opens), not as a failed handshake.
        this.emitError(new Error(`${this.info.label}: ${msg.error_type ?? msg.error_code}: ${msg.error_message ?? ''}`));
        // Errors end the stream; do not wait for the server to hang up.
        ws.close();
        return;
      }
      for (const seg of assembler.push(msg)) this.emitSegment(seg);
      },
    );
    this.ws = ws;
    ws.on('error', (err) => this.emitError(new Error(`${this.info.label}: ${err.message}`)));
    ws.send(JSON.stringify(sonioxStartMessage(opts)));
  }

  pushAudio(_channel: number, pcm: Buffer): void {
    if (isOpen(this.ws)) this.ws.send(pcm);
  }

  async stop(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    // An empty *text* frame ends the stream; the server sends `finished` and closes.
    if (isOpen(ws)) ws.send('');
    await waitForClose(ws, 15_000);
    this.ws = null;
  }
}
