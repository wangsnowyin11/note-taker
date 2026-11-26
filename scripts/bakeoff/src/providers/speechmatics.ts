import type WebSocket from 'ws';
import type { LangCode, SttSegment, SttStartOptions, SttWord } from '../stt/types.ts';
import {
  BaseProvider,
  COMMON_LANGUAGES,
  fallbackLanguage,
  isOpen,
  openBufferedSocket,
  parseJson,
  segmentFromWords,
  waitForClose,
  type ProviderConfig,
  type ProviderInfo,
} from './base.ts';

/**
 * Speechmatics Real-Time.
 * https://docs.speechmatics.com/api-ref/realtime-transcription-websocket
 */
const DEFAULT_URL = 'wss://eu.rt.speechmatics.com/v2';
const CHANNEL_LABELS = ['ch0', 'ch1'] as const;

export const SPEECHMATICS_INFO: ProviderInfo = {
  id: 'speechmatics',
  label: 'Speechmatics Enhanced',
  envVar: 'SPEECHMATICS_API_KEY',
  model: 'enhanced',
  usdPerHourPerStream: 0.8,
  twoChannelBilling: 'unknown',
  nativeMultichannel: true,
  pricingNote: 'Enhanced real-time $0.80/h, diarization included; whether two channels bill twice is unconfirmed',
  pricingSource: 'https://www.speechmatics.com/pricing',
};

export function speechmaticsStartMessage(opts: SttStartOptions): Record<string, unknown> {
  const auto = opts.language === 'auto';
  const transcription: Record<string, unknown> = {
    language: auto ? 'multi' : opts.language,
    // Mixed-language needs Melia 1, which has no custom dictionary or max_delay in real time.
    model: auto ? 'melia-1' : 'enhanced',
    enable_partials: true,
    diarization: opts.channels === 2 ? 'channel_and_speaker' : 'speaker',
  };
  if (opts.channels === 2) transcription.channel_diarization_labels = [...CHANNEL_LABELS];
  if (!auto) {
    transcription.max_delay = 2;
    transcription.conversation_config = { end_of_utterance_silence_trigger: 0.7 };
    // Items longer than 6 words are dropped by the service; drop them here so it is visible.
    const vocab = opts.keyterms.filter((t) => t.trim().split(/\s+/).length <= 6).map((content) => ({ content }));
    if (vocab.length > 0) transcription.additional_vocab = vocab;
  }
  return {
    message: 'StartRecognition',
    audio_format: { type: 'raw', encoding: 'pcm_s16le', sample_rate: 16000 },
    transcription_config: transcription,
  };
}

/** Converts `AddTranscript` / `AddPartialTranscript` to a segment, or null when it has no words. */
export function parseSpeechmaticsTranscript(msg: any, requested: LangCode | 'auto'): SttSegment | null {
  if (!msg || (msg.message !== 'AddTranscript' && msg.message !== 'AddPartialTranscript')) return null;
  const results: any[] = Array.isArray(msg.results) ? msg.results : [];
  const words: SttWord[] = [];
  let language: LangCode | undefined;
  for (const r of results) {
    const alt = r?.alternatives?.[0];
    if (!alt || typeof alt.content !== 'string') continue;
    if (r.type === 'punctuation') {
      // Punctuation attaches to the previous word ("Hello" + "," -> "Hello,").
      const last = words[words.length - 1];
      if (last && r.attaches_to !== 'next') last.text += alt.content;
      continue;
    }
    const word: SttWord = {
      text: alt.content,
      start: Math.round((r.start_time ?? 0) * 1000),
      end: Math.round((r.end_time ?? 0) * 1000),
    };
    if (typeof alt.speaker === 'string' && alt.speaker !== 'UU') word.speaker = alt.speaker;
    if (!language && typeof alt.language === 'string') language = alt.language;
    words.push(word);
  }
  if (words.length === 0) return null;
  const channelIndex = typeof msg.channel === 'string' ? CHANNEL_LABELS.indexOf(msg.channel as 'ch0') : 0;
  return segmentFromWords({
    channel: channelIndex < 0 ? 0 : channelIndex,
    words,
    isFinal: msg.message === 'AddTranscript',
    language: language ?? fallbackLanguage(requested),
  });
}

export class SpeechmaticsProvider extends BaseProvider {
  readonly info = SPEECHMATICS_INFO;
  readonly supportedLanguages = COMMON_LANGUAGES;
  /** Via `model: melia-1` + `language: multi`; custom vocabulary is not available in that mode. */
  readonly supportsAutoDetect = true;

  private ws: WebSocket | null = null;
  private channels: 1 | 2 = 1;
  private language: LangCode | 'auto' = 'en';
  private seq = 0;
  private seqPerChannel = [0, 0];
  private ended: Promise<void> = Promise.resolve();
  private readonly cfg: ProviderConfig;

  constructor(cfg: ProviderConfig) {
    super();
    this.cfg = cfg;
  }

  async start(opts: SttStartOptions): Promise<void> {
    this.channels = opts.channels;
    this.language = opts.language;
    this.seq = 0;
    this.seqPerChannel = [0, 0];
    if (opts.language === 'auto' && opts.keyterms.length > 0) {
      this.emitError(new Error(`${this.info.label}: key terms are ignored in auto-language mode (Melia 1 has no custom dictionary)`));
    }
    const sock = await openBufferedSocket(
      this.cfg.url ?? process.env.SPEECHMATICS_RT_URL ?? DEFAULT_URL,
      { Authorization: `Bearer ${this.cfg.apiKey}` },
      this.info.label,
    );
    const ws = sock.ws;
    this.ws = ws;
    let markEnded: () => void = () => {};
    this.ended = new Promise((r) => (markEnded = r));

    const started = new Promise<void>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.info.label}: no RecognitionStarted within 15 s`)), 15_000);
      sock.onMessage((data, isBinary) => {
        if (isBinary) return;
        const msg = parseJson(data) as any;
        if (!msg) return;
        // Acks arrive once per audio message; keep them out of the raw log.
        if (msg.message === 'AudioAdded' || msg.message === 'ChannelAudioAdded') return;
        this.emitRaw(msg);
        switch (msg.message) {
          case 'RecognitionStarted':
            clearTimeout(timer);
            resolvePromise();
            break;
          case 'Error': {
            const err = new Error(`${this.info.label}: ${msg.type ?? 'error'}: ${msg.reason ?? ''}`);
            clearTimeout(timer);
            reject(err);
            this.emitError(err);
            break;
          }
          case 'Warning':
            this.emitError(new Error(`${this.info.label} warning: ${msg.type ?? ''}: ${msg.reason ?? ''}`));
            break;
          case 'EndOfTranscript':
            markEnded();
            break;
          default: {
            const seg = parseSpeechmaticsTranscript(msg, this.language);
            if (seg) this.emitSegment(seg);
          }
        }
      });
      ws.on('close', () => {
        clearTimeout(timer);
        reject(new Error(`${this.info.label}: socket closed before recognition started`));
        markEnded();
      });
    });
    ws.on('error', (err) => this.emitError(new Error(`${this.info.label}: ${err.message}`)));
    ws.send(JSON.stringify(speechmaticsStartMessage(opts)));
    try {
      await started;
    } catch (err) {
      ws.terminate();
      this.ws = null;
      throw err;
    }
  }

  pushAudio(channel: number, pcm: Buffer): void {
    if (!isOpen(this.ws)) return;
    this.seq++;
    if (this.channels === 1) {
      this.ws.send(pcm);
      return;
    }
    const ch = channel === 1 ? 1 : 0;
    this.seqPerChannel[ch] = (this.seqPerChannel[ch] ?? 0) + 1;
    this.ws.send(JSON.stringify({ message: 'AddChannelAudio', channel: CHANNEL_LABELS[ch], data: pcm.toString('base64') }));
  }

  async stop(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    if (isOpen(ws)) {
      if (this.channels === 2) {
        for (let ch = 0; ch < 2; ch++) {
          ws.send(JSON.stringify({ message: 'EndOfChannel', channel: CHANNEL_LABELS[ch], last_seq_no: this.seqPerChannel[ch] }));
        }
      }
      ws.send(JSON.stringify({ message: 'EndOfStream', last_seq_no: this.seq }));
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.ended, new Promise((r) => (timer = setTimeout(r, 15_000)))]);
      clearTimeout(timer);
      ws.close(1000);
    }
    await waitForClose(ws, 3_000);
    this.ws = null;
  }
}
