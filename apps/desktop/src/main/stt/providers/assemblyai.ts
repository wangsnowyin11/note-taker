/**
 * AssemblyAI streaming v3, ported from the M0 bake-off adapter
 * (`scripts/bakeoff/src/providers/assemblyai.ts`).
 * https://www.assemblyai.com/docs/streaming/api-spec/streaming-websocket.md
 *
 * NOT YET RUN AGAINST THE LIVE SERVICE. Request and message shapes follow the
 * documentation as read on 2026-11-29. Its pages disagree in two places, and
 * the adapter accepts both readings:
 *  - the placeholder speaker label is `PENDING` in the guide and `UNKNOWN` in
 *    the schema: both mean "no speaker yet";
 *  - whether an unformatted end-of-turn message precedes the formatted one:
 *    a turn is final on the message where `end_of_turn` is true and
 *    `turn_is_formatted` is not false; an unformatted one is kept and used
 *    if no formatted one follows.
 *
 * One session carries one channel (the documentation recommends a session
 * per channel); the registry wraps this in `perChannelConnector`.
 *
 * BILLING: a session is billed for as long as the connection is open, up to
 * 3 hours if abandoned. Every way out of a connection here sends `Terminate`.
 * Live speaker labels are in beta at AssemblyAI.
 */
import type WebSocket from 'ws';
import type { LangCode, SttSegment, SttStartOptions, SttWord } from '@shared/stt';
import { FRAME_BYTES } from '../../audio/protocol';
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

const log = createLogger('stt.assemblyai');

export const ASSEMBLYAI_URL = 'wss://streaming.assemblyai.com/v3/ws';
const LABEL = 'AssemblyAI';
const MODEL = 'assemblyai-stt-3-7-realtime';
/** Chunks must be 20-1000 ms; 50-100 ms is recommended: three 20 ms frames at a time. */
const SEND_BYTES = FRAME_BYTES * 3;
const PLACEHOLDER_SPEAKERS = new Set(['PENDING', 'UNKNOWN', '']);

/** Streaming languages (https://www.assemblyai.com/docs/streaming/multilingual-transcription.md). */
const LANGUAGES: readonly LangCode[] = [
  'af', 'ar', 'yue', 'ca', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'gl', 'de', 'he', 'hi', 'it', 'ja', 'ko', 'zh',
  'mr', 'no', 'nn', 'fa', 'pt', 'ro', 'ru', 'es', 'sv', 'tr', 'ur', 'vi', 'xh', 'zu',
];

/** Builds the request URL. It never contains the API key (that goes in a header). */
export function assemblyaiUrl(base: string, opts: SttStartOptions): string {
  const q = new URLSearchParams({
    sample_rate: '16000',
    encoding: 'pcm_s16le',
    speech_model: MODEL,
    speaker_labels: 'true',
  });
  if (opts.language === 'auto') q.set('language_detection', 'true');
  else q.set('language_codes', JSON.stringify([opts.language.split('-')[0]]));
  // At most 100 terms of at most 50 characters; more than 100 is an error.
  const terms = opts.keyterms.filter((t) => t.trim() && t.length <= 50).slice(0, 100);
  if (terms.length > 0) q.set('keyterms_prompt', JSON.stringify(terms));
  return `${base}?${q.toString()}`;
}

function cleanSpeaker(value: unknown): string | undefined {
  return typeof value === 'string' && !PLACEHOLDER_SPEAKERS.has(value.toUpperCase()) ? value : undefined;
}

type AaiWord = { text?: unknown; start?: number; end?: number; speaker?: unknown };
type AaiMessage = {
  type?: string;
  turn_order?: number;
  turn_is_formatted?: boolean;
  end_of_turn?: boolean;
  transcript?: unknown;
  words?: unknown;
  language_code?: unknown;
  speaker_label?: unknown;
  error_code?: number;
  error?: unknown;
  configuration?: { model?: unknown };
};

/**
 * Converts a `Turn` message to a segment, or null when it is empty.
 * `isFinal` is set when the turn has ended, whether or not it is formatted;
 * the connection decides which end-of-turn message to pass on.
 */
export function parseAssemblyaiTurn(input: unknown, requested: LangCode | 'auto'): SttSegment | null {
  const msg = input as AaiMessage | null;
  if (!msg || msg.type !== 'Turn') return null;
  const rawWords: AaiWord[] = Array.isArray(msg.words) ? (msg.words as AaiWord[]) : [];
  const turnSpeaker = cleanSpeaker(msg.speaker_label);
  const words: SttWord[] = rawWords
    .filter((w) => typeof w?.text === 'string' && w.text.length > 0)
    .map((w) => {
      // Word times are milliseconds from the start of the stream.
      const word: SttWord = { text: w.text as string, start: Math.round(w.start ?? 0), end: Math.round(w.end ?? 0) };
      const speaker = cleanSpeaker(w.speaker) ?? turnSpeaker;
      if (speaker !== undefined) word.speaker = speaker;
      return word;
    });
  const transcript = typeof msg.transcript === 'string' ? msg.transcript.trim() : '';
  if (!transcript && words.length === 0) return null;
  return segmentFromWords({
    channel: 0,
    words,
    isFinal: msg.end_of_turn === true,
    language: typeof msg.language_code === 'string' && msg.language_code ? msg.language_code : fallbackLanguage(requested),
    text: transcript || undefined,
    // The turn's own label when it has one; otherwise whoever said most of the words.
    speaker: turnSpeaker,
  });
}

/** Why the service closed the connection, from its close code and reason text. */
export function assemblyaiCloseError(code: number, reason: string): Error {
  const text = `${LABEL}: connection closed with code ${code}${reason ? `: ${reason}` : ''}`;
  if (code === 1008) {
    if (/api key|authorization|unauthori[sz]ed|signature/i.test(reason)) return new SttAuthError(`${LABEL}: the API key was not accepted`);
    // "Too many concurrent sessions" is a rate limit: worth retrying.
    if (/too many/i.test(reason)) return new Error(text);
    // Insufficient funds, disabled key, no account: the same request would fail again.
    return new SttFatalError(text);
  }
  return new Error(text);
}

class AssemblyAiConnection implements SttConnection {
  private closing = false;
  private buffered: Buffer[] = [];
  private bufferedBytes = 0;

  constructor(private readonly ws: WebSocket) {}

  get expectedToClose(): boolean {
    return this.closing;
  }

  send(_channel: number, pcm: Buffer): void {
    if (this.closing) return;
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

  async close(): Promise<void> {
    if (!this.closing) this.flush();
    this.closing = true;
    // The server flushes the last turn, sends `Termination` and closes with 1000.
    if (isOpen(this.ws)) this.ws.send(JSON.stringify({ type: 'Terminate' }));
    await waitForClose(this.ws, 5_000);
  }

  /** Drops the connection, but still says `Terminate` first so that billing stops now. */
  abort(): void {
    this.closing = true;
    const ws = this.ws;
    const kill = (): void => {
      try {
        ws.terminate();
      } catch {
        // Already closed.
      }
    };
    if (!isOpen(ws)) return kill();
    const timer = setTimeout(kill, 500);
    ws.send(JSON.stringify({ type: 'Terminate' }), () => {
      clearTimeout(timer);
      kill();
    });
  }
}

export function createAssemblyAiConnector(cfg: ProviderConfig): SttConnector {
  return {
    supportedLanguages: LANGUAGES,
    supportsAutoDetect: true,
    async connect(opts: SttStartOptions, handlers: ConnectionHandlers): Promise<SttConnection> {
      if (opts.channels !== 1) throw new SttFatalError(`${LABEL}: one session per channel (use perChannelConnector)`);
      let conn: AssemblyAiConnection | null = null;
      let said: Error | null = null;
      let onBegun: () => void = () => {};
      let onFailed: (err: Error) => void = () => {};
      const begun = new Promise<void>((resolve, reject) => {
        onBegun = resolve;
        onFailed = reject;
      });
      begun.catch(() => {});

      const finalized = new Set<number>();
      /** An ended turn that arrived unformatted: used if no formatted version follows. */
      let unformatted: { order: number; segment: SttSegment } | null = null;
      const emitFinal = (order: number, segment: SttSegment): void => {
        if (finalized.has(order)) return;
        finalized.add(order);
        handlers.onSegment(segment);
      };
      const settleUnformatted = (): void => {
        if (!unformatted) return;
        const { order, segment } = unformatted;
        unformatted = null;
        emitFinal(order, segment);
      };

      const ws = await openSocket(
        assemblyaiUrl(cfg.url ?? ASSEMBLYAI_URL, opts),
        // The raw key, no "Bearer".
        { Authorization: cfg.apiKey },
        LABEL,
        (data, isBinary) => {
          if (isBinary) return;
          const msg = parseJson(data) as AaiMessage | null;
          if (!msg) return;
          if (msg.type === 'Begin') {
            // Unknown parameters are silently ignored, so check the model that is actually running.
            const model = msg.configuration?.model;
            if (typeof model === 'string' && model !== MODEL) log.warn(`session is running model "${model}", not "${MODEL}"`);
            onBegun();
            return;
          }
          if (msg.type === 'Error') {
            log.warn(`provider error ${msg.error_code ?? ''}: ${String(msg.error ?? 'unknown')}`);
            said = assemblyaiCloseError(msg.error_code ?? 0, String(msg.error ?? ''));
            return;
          }
          if (msg.type === 'Termination') {
            settleUnformatted();
            return;
          }
          const segment = parseAssemblyaiTurn(msg, opts.language);
          const order = typeof msg.turn_order === 'number' ? msg.turn_order : -1;
          // A newer turn means the previous one will not be sent again.
          if (unformatted && unformatted.order !== order) settleUnformatted();
          // A finished turn never changes; ignore any repeat.
          if (!segment || finalized.has(order)) return;
          if (!segment.isFinal) {
            handlers.onSegment(segment);
          } else if (msg.turn_is_formatted === false) {
            unformatted = { order, segment };
            handlers.onSegment({ ...segment, isFinal: false });
          } else {
            unformatted = null;
            emitFinal(order, segment);
          }
        },
      );

      let lastError: Error | null = null;
      ws.on('error', (err) => {
        lastError = err;
      });
      ws.on('close', (code, reason) => {
        settleUnformatted();
        const text = reason.toString();
        const why = code === 1008 || !said ? assemblyaiCloseError(code, text || lastError?.message || '') : said;
        onFailed(why);
        if (conn && !conn.expectedToClose) handlers.onClose(why);
      });

      const timer = setTimeout(() => onFailed(new Error(`${LABEL}: no Begin message within 10 s`)), 10_000);
      try {
        await begun;
      } catch (err) {
        // Even a session that never began may be open on their side: end it explicitly.
        new AssemblyAiConnection(ws).abort();
        throw err;
      } finally {
        clearTimeout(timer);
      }
      conn = new AssemblyAiConnection(ws);
      return conn;
    },
  };
}
