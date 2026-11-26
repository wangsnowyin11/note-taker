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
 * ElevenLabs Scribe v3 Live (single channel per session).
 * https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime
 *
 * Least certain adapter: the URL encoding of `keyterms` and the presence of
 * draft `words` on partials are not pinned down by the reference. Check the
 * raw log on the first live run.
 */
const DEFAULT_URL = 'wss://api.elevenlabs.io/v1/speech-to-text/realtime';
const MODEL = 'scribe_v3_live';

export const ELEVENLABS_INFO: ProviderInfo = {
  id: 'elevenlabs',
  label: 'ElevenLabs Scribe v3 Live',
  envVar: 'ELEVENLABS_API_KEY',
  model: MODEL,
  usdPerHourPerStream: 0.22 + 0.05,
  twoChannelBilling: 'per-channel',
  nativeMultichannel: false,
  pricingNote: '$0.22/h + key terms $0.05/h; one session per channel',
  pricingSource: 'https://elevenlabs.io/pricing/api',
};

export function elevenlabsUrl(base: string, opts: SttStartOptions): string {
  const q = new URLSearchParams({
    model_id: MODEL,
    audio_format: 'pcm_16000',
    diarize: 'true',
    include_timestamps: 'true',
    include_language_detection: 'true',
    commit_strategy: 'vad',
  });
  if (opts.language === 'auto') q.set('multilang_mode', 'true');
  else q.set('language_code', opts.language);
  for (const term of opts.keyterms) q.append('keyterms', term);
  return `${base}?${q.toString()}`;
}

export function elevenlabsWords(raw: unknown, renames: Map<string, string>): SttWord[] {
  if (!Array.isArray(raw)) return [];
  const words: SttWord[] = [];
  for (const w of raw) {
    if (!w || typeof w.text !== 'string' || (w.type !== undefined && w.type !== 'word') || !w.text.trim()) continue;
    const word: SttWord = {
      text: w.text.trim(),
      start: Math.round((w.start ?? 0) * 1000),
      end: Math.round((w.end ?? 0) * 1000),
    };
    if (typeof w.speaker_id === 'string') word.speaker = renames.get(w.speaker_id) ?? w.speaker_id;
    words.push(word);
  }
  return words;
}

type Pending = { index: number | null; text: string; words: SttWord[]; language: LangCode };

/**
 * Message handling, separated from the socket for testing.
 *
 * With diarization on, a segment arrives as committed text first and as a
 * `diarized_transcript` (with speaker ids) afterwards. The diarized message
 * is reported as the final; committed segments are held until it arrives and
 * flushed without speakers at the end of the stream if it never does.
 */
export class ElevenLabsAssembler {
  private pending: Pending[] = [];
  private lastEndMs = 0;
  private readonly renames = new Map<string, string>();
  private readonly requested: LangCode | 'auto';

  constructor(requested: LangCode | 'auto') {
    this.requested = requested;
  }

  push(msg: any): SttSegment[] {
    const language: LangCode =
      typeof msg?.language_code === 'string' && msg.language_code ? msg.language_code : fallbackLanguage(this.requested);
    switch (msg?.message_type) {
      case 'partial_transcript': {
        const text = typeof msg.text === 'string' ? msg.text : '';
        if (!text.trim()) return [];
        const words = elevenlabsWords(msg.words, this.renames);
        const seg = segmentFromWords({ channel: 0, words, isFinal: false, language, text });
        if (words.length === 0) seg.startMs = seg.endMs = this.lastEndMs;
        return [seg];
      }
      case 'committed_transcript':
      case 'committed_transcript_with_timestamps': {
        const text = typeof msg.text === 'string' ? msg.text : '';
        if (!text.trim()) return [];
        const index = typeof msg.segment_index === 'number' ? msg.segment_index : null;
        const words = elevenlabsWords(msg.words, this.renames);
        // The plain and timestamped variants describe the same segment: keep the richer one.
        const existing = this.pending.find((p) => (index !== null ? p.index === index : p.text === text));
        if (existing) {
          if (words.length > 0) existing.words = words;
          existing.language = language;
        } else {
          this.pending.push({ index, text, words, language });
        }
        return [];
      }
      case 'diarized_transcript': {
        const index = typeof msg.segment_index === 'number' ? msg.segment_index : null;
        let at = index !== null ? this.pending.findIndex((p) => p.index === index) : -1;
        if (at < 0 && this.pending.length > 0) at = 0;
        const held = at >= 0 ? this.pending.splice(at, 1)[0]! : null;
        const words = elevenlabsWords(msg.words, this.renames);
        const text = typeof msg.text === 'string' && msg.text.trim() ? msg.text : (held?.text ?? '');
        if (!text.trim()) return [];
        return [this.finalize({ index, text, words: words.length > 0 ? words : (held?.words ?? []), language: held?.language ?? language })];
      }
      case 'speakers_merged':
        // Finals already emitted never change; apply the merge to everything that follows.
        if (typeof msg.from_speaker_id === 'string' && typeof msg.to_speaker_id === 'string') {
          this.renames.set(msg.from_speaker_id, msg.to_speaker_id);
        }
        return [];
      default:
        return [];
    }
  }

  /** Emits committed segments whose diarized version never arrived. */
  flush(): SttSegment[] {
    const out = this.pending.map((p) => this.finalize(p));
    this.pending = [];
    return out;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  private finalize(p: Pending): SttSegment {
    const seg = segmentFromWords({ channel: 0, words: p.words, isFinal: true, language: p.language, text: p.text });
    if (p.words.length === 0) seg.startMs = seg.endMs = this.lastEndMs;
    this.lastEndMs = Math.max(this.lastEndMs, seg.endMs);
    return seg;
  }
}

const ERROR_TYPES = /error|invalid|rate_limited|exceeded|unauthorized|quota/i;

export class ElevenLabsProvider extends BaseProvider {
  readonly info = ELEVENLABS_INFO;
  readonly supportedLanguages = COMMON_LANGUAGES;
  readonly supportsAutoDetect = true;

  private ws: WebSocket | null = null;
  private assembler: ElevenLabsAssembler | null = null;
  private readonly cfg: ProviderConfig;

  constructor(cfg: ProviderConfig) {
    super();
    this.cfg = cfg;
  }

  async start(opts: SttStartOptions): Promise<void> {
    if (opts.channels !== 1) throw new Error(`${this.info.label}: one session per channel (wrap in PerChannelProvider)`);
    const assembler = new ElevenLabsAssembler(opts.language);
    this.assembler = assembler;
    const sock = await openBufferedSocket(
      elevenlabsUrl(this.cfg.url ?? process.env.ELEVENLABS_STT_URL ?? DEFAULT_URL, opts),
      { 'xi-api-key': this.cfg.apiKey },
      this.info.label,
    );
    const ws = sock.ws;
    this.ws = ws;
    const started = new Promise<void>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.info.label}: no session_started within 15 s`)), 15_000);
      sock.onMessage((data, isBinary) => {
        if (isBinary) return;
        const msg = parseJson(data) as any;
        if (!msg) return;
        this.emitRaw(msg);
        const type = String(msg.message_type ?? '');
        if (type === 'session_started') {
          clearTimeout(timer);
          resolvePromise();
          return;
        }
        if (ERROR_TYPES.test(type)) {
          const err = new Error(`${this.info.label}: ${type}: ${msg.error ?? ''}`);
          clearTimeout(timer);
          reject(err);
          this.emitError(err);
          return;
        }
        for (const seg of assembler.push(msg)) this.emitSegment(seg);
      });
      ws.on('close', () => {
        clearTimeout(timer);
        reject(new Error(`${this.info.label}: socket closed before the session started`));
      });
    });
    ws.on('error', (err) => this.emitError(new Error(`${this.info.label}: ${err.message}`)));
    try {
      await started;
    } catch (err) {
      ws.terminate();
      this.ws = null;
      throw err;
    }
  }

  pushAudio(_channel: number, pcm: Buffer): void {
    if (!isOpen(this.ws)) return;
    this.ws.send(
      JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: pcm.toString('base64'), commit: false, sample_rate: 16000 }),
    );
  }

  async stop(): Promise<void> {
    const ws = this.ws;
    const assembler = this.assembler;
    if (!ws) return;
    if (isOpen(ws)) {
      // Commit whatever is still open, then give the diarized versions time to arrive.
      ws.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: '', commit: true, sample_rate: 16000 }));
      const deadline = Date.now() + 8_000;
      await new Promise((r) => setTimeout(r, 1_500));
      while (assembler && assembler.pendingCount > 0 && Date.now() < deadline && isOpen(ws)) {
        await new Promise((r) => setTimeout(r, 200));
      }
      ws.close(1000);
    }
    await waitForClose(ws, 3_000);
    if (assembler) for (const seg of assembler.flush()) this.emitSegment(seg);
    this.ws = null;
  }
}
