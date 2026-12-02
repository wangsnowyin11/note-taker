/**
 * Speechmatics Real-Time, ported from the M0 bake-off adapter
 * (`scripts/bakeoff/src/providers/speechmatics.ts`).
 * https://docs.speechmatics.com/api-ref/realtime-transcription-websocket
 *
 * NOT YET RUN AGAINST THE LIVE SERVICE. Request and message shapes follow the
 * documentation as read on 2026-11-29. Points the documentation leaves open,
 * to check on the first live run:
 *  - what `last_seq_no` counts (assumed: audio messages sent);
 *  - whether `EndOfTranscript` follows when a two-channel session is ended
 *    with `EndOfChannel` for both channels (if not, `close` waits out its timeout);
 *  - Mandarin is requested as `cmn` (the code in Speechmatics' language table).
 *
 * Both channels go down one connection (`diarization: channel_and_speaker`);
 * speaker labels (`S1`, `S2`, ...) are per channel.
 */
import type WebSocket from 'ws';
import type { LangCode, SttSegment, SttStartOptions, SttWord } from '@shared/stt';
import { createLogger } from '../../log';
import {
  SttAuthError,
  SttFatalError,
  fallbackLanguage,
  segmentFromWords,
  type ConnectionHandlers,
  type ProviderConfig,
  type SttConnection,
  type SttConnector,
} from '../connection';
import { isOpen, openSocket, parseJson, waitForClose } from '../socket';

const log = createLogger('stt.speechmatics');

export const SPEECHMATICS_URL = 'wss://eu.rt.speechmatics.com/v2';
const LABEL = 'Speechmatics';
const CHANNEL_LABELS = ['ch0', 'ch1'] as const;

const LANGUAGES: readonly LangCode[] = [
  'en', 'zh', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'ja', 'ko', 'hi', 'ru', 'tr', 'vi', 'sv', 'da', 'fi',
];

/** Speechmatics names Mandarin `cmn`; the app uses `zh`. */
function toProviderLanguage(language: LangCode): string {
  return /^zh\b/i.test(language) ? 'cmn' : language;
}
function fromProviderLanguage(language: string): LangCode {
  return language === 'cmn' ? 'zh' : language;
}

export function speechmaticsStartMessage(opts: SttStartOptions): Record<string, unknown> {
  const auto = opts.language === 'auto';
  const transcription: Record<string, unknown> = {
    language: auto ? 'multi' : toProviderLanguage(opts.language),
    // Mixed-language needs Melia 1, which has no custom dictionary and no end-of-utterance trigger in real time.
    model: auto ? 'melia-1' : 'enhanced',
    enable_partials: true,
    diarization: opts.channels === 2 ? 'channel_and_speaker' : 'speaker',
  };
  if (opts.channels === 2) transcription.channel_diarization_labels = [...CHANNEL_LABELS];
  if (!auto) {
    transcription.max_delay = 2;
    transcription.conversation_config = { end_of_utterance_silence_trigger: 0.7 };
    // Items longer than 6 words are dropped by the service.
    const fits = (text: string): boolean => text.trim() !== '' && text.trim().split(/\s+/).length <= 6;
    const vocab = opts.keyterms.filter(fits).map((content) => {
      // The same six-word limit applies to each pronunciation.
      const sounds = (opts.soundsLike?.[content] ?? []).filter(fits);
      return sounds.length > 0 ? { content, sounds_like: sounds } : { content };
    });
    if (vocab.length > 0) transcription.additional_vocab = vocab;
  }
  return {
    message: 'StartRecognition',
    audio_format: { type: 'raw', encoding: 'pcm_s16le', sample_rate: 16000 },
    transcription_config: transcription,
  };
}

type SmAlternative = { content?: unknown; speaker?: unknown; language?: unknown };
type SmResult = { type?: string; start_time?: number; end_time?: number; attaches_to?: string; alternatives?: SmAlternative[] };
type SmMessage = {
  message?: string;
  type?: string;
  reason?: string;
  channel?: unknown;
  metadata?: { start_time?: number; end_time?: number };
  results?: unknown;
};

function channelOf(msg: SmMessage): number {
  const index = typeof msg.channel === 'string' ? CHANNEL_LABELS.indexOf(msg.channel as 'ch0') : 0;
  return index < 0 ? 0 : index;
}

/** Converts `AddTranscript` / `AddPartialTranscript` to a segment, or null when it has no words. */
export function parseSpeechmaticsTranscript(input: unknown, requested: LangCode | 'auto'): SttSegment | null {
  const msg = input as SmMessage | null;
  if (!msg || (msg.message !== 'AddTranscript' && msg.message !== 'AddPartialTranscript')) return null;
  const results: SmResult[] = Array.isArray(msg.results) ? (msg.results as SmResult[]) : [];
  const words: SttWord[] = [];
  let pendingPrefix = '';
  for (const r of results) {
    const alt = r?.alternatives?.[0];
    if (!alt || typeof alt.content !== 'string') continue;
    if (r.type === 'punctuation') {
      // Punctuation attaches to the previous word ("Hello" + "," -> "Hello,") unless it says otherwise.
      const last = words[words.length - 1];
      if (r.attaches_to === 'next') pendingPrefix += alt.content;
      else if (last) last.text += alt.content;
      continue;
    }
    const word: SttWord = {
      text: pendingPrefix + alt.content,
      start: Math.round((r.start_time ?? 0) * 1000),
      end: Math.round((r.end_time ?? 0) * 1000),
    };
    pendingPrefix = '';
    // "UU": the speaker could not be identified.
    if (typeof alt.speaker === 'string' && alt.speaker && alt.speaker !== 'UU') word.speaker = alt.speaker;
    if (typeof alt.language === 'string' && alt.language) word.language = fromProviderLanguage(alt.language);
    words.push(word);
  }
  if (words.length === 0) return null;
  return segmentFromWords({
    channel: channelOf(msg),
    words,
    isFinal: msg.message === 'AddTranscript',
    language: words.find((w) => w.language)?.language ?? fallbackLanguage(requested),
  });
}

/** For an `AddTranscript` (with or without words): the audio it covers up to. */
export function speechmaticsProgress(input: unknown): { channel: number; upToMs: number } | null {
  const msg = input as SmMessage | null;
  if (!msg || msg.message !== 'AddTranscript' || typeof msg.metadata?.end_time !== 'number') return null;
  return { channel: channelOf(msg), upToMs: Math.round(msg.metadata.end_time * 1000) };
}

/** Error `type` values after which connecting again cannot help. */
const FATAL_TYPES = new Set([
  'invalid_message', 'invalid_model', 'invalid_language', 'invalid_config', 'invalid_audio_type',
  'invalid_output_format', 'not_allowed', 'protocol_error',
]);

export function speechmaticsError(type: string | undefined, reason: string | undefined): Error {
  const text = `${LABEL}: ${type ?? 'error'}${reason ? `: ${reason}` : ''}`;
  if (type === 'not_authorised') return new SttAuthError(`${LABEL}: the API key was not accepted`);
  if (type && FATAL_TYPES.has(type)) return new SttFatalError(text);
  return new Error(text);
}

function errorForCloseCode(code: number): Error | null {
  if (code === 4001) return new SttAuthError(`${LABEL}: the API key was not accepted`);
  if (code === 4003 || code === 4004) return new SttFatalError(`${LABEL}: connection closed with code ${code}`);
  return null;
}

class SpeechmaticsConnection implements SttConnection {
  private closing = false;
  private seq = 0;
  private seqPerChannel = [0, 0];
  private resolveEnded: () => void = () => {};
  /** Resolves when the server said `EndOfTranscript`. */
  private readonly ended = new Promise<void>((resolve) => (this.resolveEnded = resolve));

  constructor(
    private readonly ws: WebSocket,
    private readonly channels: 1 | 2,
  ) {}

  get expectedToClose(): boolean {
    return this.closing;
  }
  markEnded(): void {
    this.resolveEnded();
  }

  send(channel: number, pcm: Buffer): void {
    if (!isOpen(this.ws) || this.closing) return;
    this.seq++;
    if (this.channels === 1) {
      this.ws.send(pcm);
      return;
    }
    const ch = channel === 1 ? 1 : 0;
    this.seqPerChannel[ch]!++;
    this.ws.send(JSON.stringify({ message: 'AddChannelAudio', channel: CHANNEL_LABELS[ch], data: pcm.toString('base64') }));
  }

  async close(): Promise<void> {
    this.closing = true;
    if (isOpen(this.ws)) {
      if (this.channels === 2) {
        // "When all channels are closed, the session ends."
        for (let ch = 0; ch < 2; ch++) {
          this.ws.send(JSON.stringify({ message: 'EndOfChannel', channel: CHANNEL_LABELS[ch], last_seq_no: this.seqPerChannel[ch] }));
        }
      } else {
        this.ws.send(JSON.stringify({ message: 'EndOfStream', last_seq_no: this.seq }));
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const closed = new Promise<void>((resolve) => this.ws.once('close', () => resolve()));
      await Promise.race([this.ended, closed, new Promise<void>((resolve) => (timer = setTimeout(resolve, 5_000)))]);
      clearTimeout(timer);
      if (isOpen(this.ws)) this.ws.close(1000);
    }
    await waitForClose(this.ws, 2_000);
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

export function createSpeechmaticsConnector(cfg: ProviderConfig): SttConnector {
  return {
    supportedLanguages: LANGUAGES,
    /** Via `model: melia-1` + `language: multi`; the custom dictionary is not available in that mode. */
    supportsAutoDetect: true,
    async connect(opts: SttStartOptions, handlers: ConnectionHandlers): Promise<SttConnection> {
      if (opts.language === 'auto' && opts.keyterms.length > 0) {
        log.warn('key terms are ignored in automatic-language mode (that model has no custom dictionary)');
      }
      let conn: SpeechmaticsConnection | null = null;
      /** What the provider said was wrong, reported when the socket closes. */
      let said: Error | null = null;
      let onStarted: () => void = () => {};
      let onFailed: (err: Error) => void = () => {};
      const started = new Promise<void>((resolve, reject) => {
        onStarted = resolve;
        onFailed = reject;
      });
      started.catch(() => {}); // rejections are consumed by the await below

      const ws = await openSocket(
        cfg.url ?? SPEECHMATICS_URL,
        { Authorization: `Bearer ${cfg.apiKey}` },
        LABEL,
        (data, isBinary) => {
          if (isBinary) return;
          const msg = parseJson(data) as SmMessage | null;
          if (!msg) return;
          switch (msg.message) {
            case 'AudioAdded':
            case 'ChannelAudioAdded':
              return;
            case 'RecognitionStarted':
              onStarted();
              return;
            case 'Error':
              said = speechmaticsError(msg.type, msg.reason);
              log.warn(`provider error: ${msg.type ?? 'unknown'}${msg.reason ? `: ${msg.reason}` : ''}`);
              onFailed(said);
              return;
            case 'Warning':
              log.warn(`provider warning: ${msg.type ?? ''}${msg.reason ? `: ${msg.reason}` : ''}`);
              return;
            case 'EndOfTranscript':
              conn?.markEnded();
              return;
            default: {
              const segment = parseSpeechmaticsTranscript(msg, opts.language);
              if (segment) handlers.onSegment(segment);
              // After the segment, so its audio is released only once its text was delivered.
              const progress = speechmaticsProgress(msg);
              if (progress) handlers.onProgress(progress.channel, progress.upToMs);
            }
          }
        },
      );

      let lastError: Error | null = null;
      ws.on('error', (err) => {
        lastError = err;
      });
      ws.on('close', (code, reason) => {
        const why = said ?? errorForCloseCode(code) ?? new Error(`socket closed with code ${code}: ${reason.toString() || lastError?.message || 'no reason given'}`);
        onFailed(why);
        if (conn && !conn.expectedToClose) handlers.onClose(why);
      });

      ws.send(JSON.stringify(speechmaticsStartMessage(opts)));
      const timer = setTimeout(() => onFailed(new Error(`${LABEL}: no RecognitionStarted within 15 s`)), 15_000);
      try {
        await started;
      } catch (err) {
        try {
          ws.terminate();
        } catch {
          // Already closed.
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
      conn = new SpeechmaticsConnection(ws, opts.channels);
      return conn;
    },
  };
}
