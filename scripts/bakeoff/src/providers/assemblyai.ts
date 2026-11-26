import type WebSocket from 'ws';
import type { LangCode, SttSegment, SttStartOptions, SttWord } from '../stt/types.ts';
import {
  BaseProvider,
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
 * AssemblyAI streaming v3 (single channel per session).
 * https://www.assemblyai.com/docs/streaming/api-spec/streaming-websocket.md
 */
const DEFAULT_URL = 'wss://streaming.assemblyai.com/v3/ws';
const MODEL = 'assemblyai-stt-3-7-realtime';
/** Docs recommend 50-100 ms chunks (20 ms is the minimum allowed): send 3 x 20 ms frames at a time. */
const SEND_BYTES = 640 * 3;
const PLACEHOLDER_SPEAKERS = new Set(['PENDING', 'UNKNOWN', '']);

export const ASSEMBLYAI_INFO: ProviderInfo = {
  id: 'assemblyai',
  label: 'AssemblyAI STT 3.7 Realtime',
  envVar: 'ASSEMBLYAI_API_KEY',
  model: MODEL,
  usdPerHourPerStream: 0.3 + 0.12,
  twoChannelBilling: 'per-channel',
  nativeMultichannel: false,
  pricingNote: '$0.30/h + streaming diarization $0.12/h, key terms included; billed on session (connection) time; one session per channel',
  pricingSource: 'https://www.assemblyai.com/pricing',
};

/** Streaming languages (https://www.assemblyai.com/docs/streaming/multilingual-transcription.md). */
export const ASSEMBLYAI_LANGUAGES: readonly LangCode[] = [
  'af', 'ar', 'yue', 'ca', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'gl', 'de', 'he', 'hi', 'it', 'ja', 'ko', 'zh',
  'mr', 'no', 'nn', 'fa', 'pt', 'ro', 'ru', 'es', 'sv', 'tr', 'ur', 'vi', 'xh', 'zu',
];

export function assemblyaiUrl(base: string, opts: SttStartOptions): string {
  const q = new URLSearchParams({
    sample_rate: '16000',
    encoding: 'pcm_s16le',
    speech_model: MODEL,
    speaker_labels: 'true',
  });
  if (opts.language === 'auto') q.set('language_detection', 'true');
  else q.set('language_codes', JSON.stringify([opts.language]));
  // Max 100 terms of at most 50 characters; more than 100 is an error.
  const terms = opts.keyterms.filter((t) => t.length <= 50).slice(0, 100);
  if (terms.length > 0) q.set('keyterms_prompt', JSON.stringify(terms));
  return `${base}?${q.toString()}`;
}

function cleanSpeaker(s: unknown): string | undefined {
  return typeof s === 'string' && !PLACEHOLDER_SPEAKERS.has(s.toUpperCase()) ? s : undefined;
}

/** Converts a `Turn` message to a segment (final when `end_of_turn`), or null when empty. */
export function parseAssemblyaiTurn(msg: any, requested: LangCode | 'auto'): SttSegment | null {
  if (!msg || msg.type !== 'Turn') return null;
  const rawWords: any[] = Array.isArray(msg.words) ? msg.words : [];
  const turnSpeaker = cleanSpeaker(msg.speaker_label);
  const words: SttWord[] = rawWords
    .filter((w) => typeof w?.text === 'string' && w.text.length > 0)
    .map((w) => {
      const word: SttWord = { text: w.text, start: Math.round(w.start ?? 0), end: Math.round(w.end ?? 0) };
      const sp = cleanSpeaker(w.speaker) ?? turnSpeaker;
      if (sp !== undefined) word.speaker = sp;
      return word;
    });
  const transcript = typeof msg.transcript === 'string' ? msg.transcript : '';
  if (!transcript.trim() && words.length === 0) return null;
  return segmentFromWords({
    channel: 0,
    words,
    isFinal: msg.end_of_turn === true,
    language: typeof msg.language_code === 'string' && msg.language_code ? msg.language_code : fallbackLanguage(requested),
    text: transcript.trim() ? transcript : undefined,
    speaker: turnSpeaker ?? undefined,
  });
}

export class AssemblyAiProvider extends BaseProvider {
  readonly info = ASSEMBLYAI_INFO;
  readonly supportedLanguages = ASSEMBLYAI_LANGUAGES;
  readonly supportsAutoDetect = true;

  private ws: WebSocket | null = null;
  private language: LangCode | 'auto' = 'en';
  private buffered: Buffer[] = [];
  private bufferedBytes = 0;
  private finalizedTurns = new Set<number>();
  private readonly cfg: ProviderConfig;

  constructor(cfg: ProviderConfig) {
    super();
    this.cfg = cfg;
  }

  async start(opts: SttStartOptions): Promise<void> {
    if (opts.channels !== 1) throw new Error(`${this.info.label}: one session per channel (wrap in PerChannelProvider)`);
    this.language = opts.language;
    this.buffered = [];
    this.bufferedBytes = 0;
    this.finalizedTurns = new Set();
    const ws = await openSocket(
      assemblyaiUrl(this.cfg.url ?? process.env.ASSEMBLYAI_STREAMING_URL ?? DEFAULT_URL, opts),
      { Authorization: this.cfg.apiKey },
      this.info.label,
      (_ws, data, isBinary) => this.onMessage(data, isBinary),
    );
    this.ws = ws;
    ws.on('error', (err) => this.emitError(new Error(`${this.info.label}: ${err.message}`)));
    ws.on('close', (code, reason) => {
      if (code !== 1000 && code !== 1005) {
        this.emitError(new Error(`${this.info.label}: socket closed with code ${code} ${reason.toString()}`));
      }
    });
  }

  private onMessage(data: WebSocket.RawData, isBinary: boolean): void {
    {
      if (isBinary) return;
      const msg = parseJson(data) as any;
      if (!msg) return;
      this.emitRaw(msg);
      if (msg.type === 'Begin') {
        // Unknown parameters are silently ignored, so confirm the model we asked for is the one running.
        const model = msg.configuration?.model;
        if (typeof model === 'string' && model !== MODEL) {
          this.emitError(new Error(`${this.info.label}: session is running model "${model}", not "${MODEL}"`));
        }
        return;
      }
      if (msg.type === 'Error') {
        this.emitError(new Error(`${this.info.label}: ${msg.error_code ?? ''} ${msg.error ?? 'error'}`.trim()));
        return;
      }
      const seg = parseAssemblyaiTurn(msg, this.language);
      if (!seg) return;
      const order = typeof msg.turn_order === 'number' ? msg.turn_order : -1;
      // A finished turn must never change; ignore any repeat for the same turn.
      if (this.finalizedTurns.has(order)) return;
      if (seg.isFinal) this.finalizedTurns.add(order);
      this.emitSegment(seg);
    }
  }

  pushAudio(_channel: number, pcm: Buffer): void {
    this.buffered.push(pcm);
    this.bufferedBytes += pcm.length;
    if (this.bufferedBytes >= SEND_BYTES) this.flush();
  }

  private flush(): void {
    if (this.bufferedBytes === 0) return;
    const chunk = Buffer.concat(this.buffered);
    this.buffered = [];
    this.bufferedBytes = 0;
    if (isOpen(this.ws)) this.ws.send(chunk);
  }

  async stop(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    // Chunks under 20 ms are rejected; the pacer always sends whole 20 ms frames.
    this.flush();
    // Sessions bill on connection time: always terminate explicitly.
    if (isOpen(ws)) ws.send(JSON.stringify({ type: 'Terminate' }));
    await waitForClose(ws, 10_000);
    this.ws = null;
  }
}
