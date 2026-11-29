/**
 * Soniox real-time, ported from the M0 bake-off adapter
 * (`scripts/bakeoff/src/providers/soniox.ts`).
 * https://docs.soniox.com/api-reference/stt/websocket-api
 *
 * NOT YET RUN AGAINST THE LIVE SERVICE. Request and message shapes follow the
 * documentation as read on 2026-11-29.
 *
 * One connection carries one channel (per-channel output for two-channel
 * audio is not documented); the registry wraps this in `perChannelConnector`.
 *
 * Differences from the bake-off adapter:
 *  - Endpoint detection is OFF. Soniox's documentation says it lowers
 *    speaker-separation accuracy because it forces earlier finalization, and
 *    speaker separation is why this provider is offered.
 *  - Final tokens are passed on as they arrive instead of being collected
 *    until the end of an utterance. Sentences are the assembler's job. Only
 *    the last word is held back while the model may still be extending it.
 *  - The key is refused in a message after the socket opens, not in the
 *    handshake, so `connect` waits briefly for that message.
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

const log = createLogger('stt.soniox');

export const SONIOX_URL = 'wss://stt-rt.soniox.com/transcribe-websocket';
const LABEL = 'Soniox';
const MODEL = 'stt-rt-v6';

const LANGUAGES: readonly LangCode[] = [
  'en', 'zh', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'ja', 'ko', 'hi', 'ru', 'tr', 'vi', 'sv', 'da', 'fi',
];

export function sonioxStartMessage(opts: SttStartOptions): Record<string, unknown> {
  const msg: Record<string, unknown> = {
    model: MODEL,
    audio_format: 'pcm_s16le',
    sample_rate: 16000,
    num_channels: 1,
    enable_speaker_diarization: true,
    enable_language_identification: true,
    enable_endpoint_detection: false,
  };
  if (opts.language !== 'auto') msg.language_hints = [opts.language];
  if (opts.keyterms.length > 0) msg.context = { terms: [...opts.keyterms] };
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
export type SonioxResponse = {
  tokens?: SonioxToken[];
  final_audio_proc_ms?: number;
  total_audio_proc_ms?: number;
  finished?: boolean;
  error_code?: number;
  error_type?: string;
  error_message?: string;
};

/** `<end>` (endpoint detection) and `<fin>` (manual finalization): everything before them is complete. */
const isMarker = (t: SonioxToken): boolean => t.text === '<end>' || t.text === '<fin>';
/** Scripts written without spaces: every token is its own word. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Tokens are words or pieces of words; a piece continues the word before it unless one of these holds. */
function startsWord(token: SonioxToken, previous: SonioxToken | undefined): boolean {
  if (!previous) return true;
  if (/^\s/.test(token.text) || /\s$/.test(previous.text)) return true;
  const first = [...token.text.trim()][0] ?? '';
  const last = [...previous.text.trim()].pop() ?? '';
  return UNSPACED.test(first) || UNSPACED.test(last);
}

/** Joins sub-word tokens into words, keeping each word's speaker and language. */
export function sonioxTokensToWords(tokens: readonly SonioxToken[]): SttWord[] {
  const words: SttWord[] = [];
  let previous: SonioxToken | undefined;
  for (const t of tokens) {
    if (isMarker(t) || t.translation_status === 'translation') continue;
    const text = t.text.trim();
    if (!text) {
      previous = t;
      continue;
    }
    const speaker = t.speaker !== undefined ? String(t.speaker) : undefined;
    const last = words[words.length - 1];
    if (last && !startsWord(t, previous) && last.speaker === speaker) {
      last.text += text;
      if (t.end_ms !== undefined) last.end = t.end_ms;
    } else {
      const start = t.start_ms ?? last?.end ?? 0;
      const word: SttWord = { text, start, end: t.end_ms ?? start };
      if (speaker !== undefined) word.speaker = speaker;
      if (t.language) word.language = t.language;
      words.push(word);
    }
    previous = t;
  }
  return words;
}

/**
 * Turns Soniox's token stream into partial and final segments.
 *
 * Final tokens arrive once and never change; non-final tokens are replaced by
 * every response. Each response's new final tokens become a final segment,
 * except the last word while a non-final token may still continue it. What is
 * held back plus the non-final tokens is the partial.
 */
export class SonioxStream {
  private held: SonioxToken[] = [];
  private showing = false;

  constructor(private readonly requested: LangCode | 'auto') {}

  /** Start of the oldest text not yet passed on as final, or null when nothing is held. */
  get heldFromMs(): number | null {
    return this.held[0]?.start_ms ?? null;
  }

  push(response: SonioxResponse): SttSegment[] {
    const out: SttSegment[] = [];
    const nonFinal: SonioxToken[] = [];
    for (const t of response.tokens ?? []) {
      if (typeof t?.text !== 'string' || t.translation_status === 'translation') continue;
      if (!t.is_final) {
        if (!isMarker(t)) nonFinal.push(t);
      } else if (isMarker(t)) {
        this.release(this.held.length, out);
      } else {
        this.held.push(t);
      }
    }

    const next = nonFinal[0];
    if (response.finished || !next || startsWord(next, this.held[this.held.length - 1])) {
      // Nothing can still be added to the last word.
      this.release(this.held.length, out);
    } else {
      let lastWordAt = this.held.length - 1;
      while (lastWordAt > 0 && !startsWord(this.held[lastWordAt]!, this.held[lastWordAt - 1])) lastWordAt--;
      this.release(Math.max(0, lastWordAt), out);
    }

    const pending = this.build([...this.held, ...nonFinal], false);
    if (pending) {
      out.push(pending);
      this.showing = true;
    } else if (this.showing) {
      this.showing = false;
      // The in-progress text was withdrawn without becoming final: clear it.
      if (!out.some((s) => s.isFinal)) {
        const at = response.total_audio_proc_ms ?? 0;
        out.push({ channel: 0, speaker: null, language: fallbackLanguage(this.requested), text: '', words: [], isFinal: false, startMs: at, endMs: at });
      }
    }
    return out;
  }

  private release(count: number, out: SttSegment[]): void {
    if (count <= 0) return;
    const segment = this.build(this.held.splice(0, count), true);
    if (segment) out.push(segment);
  }

  private build(tokens: readonly SonioxToken[], isFinal: boolean): SttSegment | null {
    const words = sonioxTokensToWords(tokens);
    if (words.length === 0) return null;
    return segmentFromWords({
      channel: 0,
      words,
      isFinal,
      language: words.find((w) => w.language)?.language ?? fallbackLanguage(this.requested),
      // The provider's own spacing, which is right for every script.
      text: tokens.map((t) => (isMarker(t) ? '' : t.text)).join(''),
    });
  }
}

export function sonioxError(msg: SonioxResponse): Error {
  const type = msg.error_type ?? String(msg.error_code ?? 'error');
  const code = msg.error_code;
  if (code === 401 || type === 'unauthenticated') return new SttAuthError(`${LABEL}: the API key was not accepted`);
  const text = `${LABEL}: ${type}${msg.error_message ? `: ${msg.error_message}` : ''}`;
  // 400 bad request, 402 out of credit, 403 not permitted: the same request would fail again.
  if (code === 400 || code === 402 || code === 403) return new SttFatalError(text);
  return new Error(text);
}

class SonioxConnection implements SttConnection {
  private closing = false;
  constructor(private readonly ws: WebSocket) {}

  get expectedToClose(): boolean {
    return this.closing;
  }

  send(_channel: number, pcm: Buffer): void {
    if (isOpen(this.ws) && !this.closing) this.ws.send(pcm);
  }

  async close(): Promise<void> {
    this.closing = true;
    // An empty TEXT frame ends the stream; the server sends its last tokens, `finished`, and closes.
    if (isOpen(this.ws)) this.ws.send('');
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

export type SonioxOptions = {
  /** How long `connect` waits for the provider to refuse the key (it does so in a message, not the handshake). Default 800 ms. */
  refusalWaitMs?: number;
};

export function createSonioxConnector(cfg: ProviderConfig, options: SonioxOptions = {}): SttConnector {
  return {
    supportedLanguages: LANGUAGES,
    supportsAutoDetect: true,
    async connect(opts: SttStartOptions, handlers: ConnectionHandlers): Promise<SttConnection> {
      if (opts.channels !== 1) throw new SttFatalError(`${LABEL}: one connection per channel (use perChannelConnector)`);
      const stream = new SonioxStream(opts.language);
      let conn: SonioxConnection | null = null;
      let said: Error | null = null;
      let onRefused: (err: Error) => void = () => {};
      const refused = new Promise<never>((_resolve, reject) => (onRefused = reject));
      refused.catch(() => {});

      const ws: WebSocket = await openSocket(
        cfg.url ?? SONIOX_URL,
        { Authorization: `Bearer ${cfg.apiKey}` },
        LABEL,
        (data, isBinary) => {
          if (isBinary) return;
          const msg = parseJson(data) as SonioxResponse | null;
          if (!msg) return;
          if (msg.error_code !== undefined || msg.error_type !== undefined) {
            said = sonioxError(msg);
            log.warn(`provider error: ${msg.error_type ?? msg.error_code}`);
            onRefused(said);
            // An error ends the stream; do not wait for the server to hang up.
            try {
              ws.close();
            } catch {
              // Already closing.
            }
            return;
          }
          for (const segment of stream.push(msg)) handlers.onSegment(segment);
          if (typeof msg.final_audio_proc_ms === 'number') {
            // Audio behind a word that is still held back must stay replayable.
            const held = stream.heldFromMs;
            handlers.onProgress(0, held === null ? msg.final_audio_proc_ms : Math.min(msg.final_audio_proc_ms, held));
          }
        },
      );

      let lastError: Error | null = null;
      ws.on('error', (err) => {
        lastError = err;
      });
      ws.on('close', (code, reason) => {
        const why = said ?? new Error(`socket closed with code ${code}: ${reason.toString() || lastError?.message || 'no reason given'}`);
        onRefused(why);
        if (conn && !conn.expectedToClose) handlers.onClose(why);
      });

      ws.send(JSON.stringify(sonioxStartMessage(opts)));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([refused, new Promise<void>((resolve) => (timer = setTimeout(resolve, options.refusalWaitMs ?? 800)))]);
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
      conn = new SonioxConnection(ws);
      return conn;
    },
  };
}
