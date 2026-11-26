import WebSocket from 'ws';
import type { LangCode, SttEvent, SttProvider, SttSegment, SttStartOptions, SttWord } from '../stt/types.ts';

/** What the bake-off needs to know about a provider beyond the app's SttProvider contract. */
export type ProviderInfo = {
  id: string;
  label: string;
  /** Environment variable holding the API key; null for providers that need none. */
  envVar: string | null;
  model: string;
  /** List price in USD per audio hour for one stream, with the options the adapter turns on. */
  usdPerHourPerStream: number;
  /**
   * How a two-channel recording is billed: 'per-channel' doubles the cost,
   * 'per-session' does not, 'unknown' is reported as a range.
   */
  twoChannelBilling: 'per-channel' | 'per-session' | 'unknown';
  /** True when both channels go down one connection; false when the harness opens one per channel. */
  nativeMultichannel: boolean;
  pricingNote: string;
  pricingSource: string;
};

export interface BakeoffProvider extends SttProvider {
  readonly info: ProviderInfo;
  /** Non-fatal and fatal provider errors. Never contains the API key. */
  onError(cb: (err: Error) => void): void;
  /** Every message received from the provider, as sent, for the raw debug log. */
  onRaw(cb: (msg: unknown) => void): void;
}

export type ProviderConfig = {
  apiKey: string;
  /** Overrides the provider's WebSocket URL (tests, regional endpoints). */
  url?: string;
};

export abstract class BaseProvider implements BakeoffProvider {
  abstract readonly info: ProviderInfo;
  abstract readonly supportedLanguages: readonly LangCode[];
  abstract readonly supportsAutoDetect: boolean;

  private readonly segListeners: Record<SttEvent, ((seg: SttSegment) => void)[]> = { partial: [], final: [] };
  private readonly errListeners: ((err: Error) => void)[] = [];
  private readonly rawListeners: ((msg: unknown) => void)[] = [];

  abstract start(opts: SttStartOptions): Promise<void>;
  abstract pushAudio(channel: number, pcm: Buffer): void;
  abstract stop(): Promise<void>;

  on(event: SttEvent, cb: (seg: SttSegment) => void): void {
    this.segListeners[event].push(cb);
  }
  onError(cb: (err: Error) => void): void {
    this.errListeners.push(cb);
  }
  onRaw(cb: (msg: unknown) => void): void {
    this.rawListeners.push(cb);
  }

  protected emitSegment(seg: SttSegment): void {
    for (const cb of this.segListeners[seg.isFinal ? 'final' : 'partial']) cb(seg);
  }
  protected emitError(err: Error): void {
    for (const cb of this.errListeners) cb(err);
  }
  protected emitRaw(msg: unknown): void {
    for (const cb of this.rawListeners) cb(msg);
  }
}

/** Builds a segment from words, deriving text, times and the dominant speaker. */
export function segmentFromWords(args: {
  channel: number;
  words: SttWord[];
  isFinal: boolean;
  language: LangCode;
  text?: string;
  speaker?: string | null;
}): SttSegment {
  const { words } = args;
  const text = args.text ?? words.map((w) => w.text).join(' ');
  let speaker = args.speaker ?? null;
  if (args.speaker === undefined) {
    const counts = new Map<string, number>();
    for (const w of words) if (w.speaker !== undefined) counts.set(w.speaker, (counts.get(w.speaker) ?? 0) + 1);
    let best = 0;
    for (const [s, n] of counts) {
      if (n > best) {
        best = n;
        speaker = s;
      }
    }
  }
  return {
    channel: args.channel,
    speaker,
    language: args.language,
    text: text.trim(),
    words,
    isFinal: args.isFinal,
    startMs: words[0]?.start ?? 0,
    endMs: words[words.length - 1]?.end ?? 0,
  };
}

/** Language to stamp on segments when the provider does not report one. */
export function fallbackLanguage(requested: LangCode | 'auto'): LangCode {
  return requested === 'auto' ? 'und' : requested;
}

/**
 * Opens a WebSocket and resolves once it is open. Handshake failures become
 * an Error carrying the HTTP status but never the request headers.
 */
export function openSocket(
  url: string,
  headers: Record<string, string>,
  label: string,
  /**
   * Attached before the connection opens: some providers send their first
   * message in the same packet as the handshake response, and a listener
   * added after `open` would miss it.
   */
  onMessage: (ws: WebSocket, data: WebSocket.RawData, isBinary: boolean) => void,
): Promise<WebSocket> {
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: 15_000, perMessageDeflate: false });
    ws.on('message', (data, isBinary) => onMessage(ws, data, isBinary));
    const fail = (err: Error) => {
      ws.removeAllListeners();
      ws.on('error', () => {});
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
      reject(err);
    };
    ws.once('open', () => {
      ws.removeAllListeners('error');
      ws.removeAllListeners('unexpected-response');
      resolvePromise(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      const hint = res.statusCode === 401 || res.statusCode === 403 ? ' (check the API key)' : '';
      fail(new Error(`${label}: WebSocket handshake rejected with HTTP ${res.statusCode}${hint}`));
    });
    ws.once('error', (err) => fail(new Error(`${label}: WebSocket connection failed: ${err.message}`)));
  });
}

/**
 * Like `openSocket`, for adapters that set their handler up after connecting:
 * messages that arrive before `onMessage` is called are held and replayed.
 */
export async function openBufferedSocket(
  url: string,
  headers: Record<string, string>,
  label: string,
): Promise<{ ws: WebSocket; onMessage(cb: (data: WebSocket.RawData, isBinary: boolean) => void): void }> {
  let handler: ((data: WebSocket.RawData, isBinary: boolean) => void) | null = null;
  const early: [WebSocket.RawData, boolean][] = [];
  const ws = await openSocket(url, headers, label, (_ws, data, isBinary) => {
    if (handler) handler(data, isBinary);
    else early.push([data, isBinary]);
  });
  return {
    ws,
    onMessage(cb) {
      handler = cb;
      for (const [data, isBinary] of early.splice(0)) cb(data, isBinary);
    },
  };
}

/** Resolves when the socket closes, or after `timeoutMs` (then terminates it). */
export function waitForClose(ws: WebSocket, timeoutMs: number): Promise<void> {
  return new Promise((resolvePromise) => {
    if (ws.readyState === WebSocket.CLOSED) return resolvePromise();
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      resolvePromise();
    }, timeoutMs);
    ws.once('close', () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

export function parseJson(data: WebSocket.RawData): unknown {
  try {
    return JSON.parse(data.toString());
  } catch {
    return null;
  }
}

export function isOpen(ws: WebSocket | null): ws is WebSocket {
  return ws !== null && ws.readyState === WebSocket.OPEN;
}

/** A small, widely supported set used where a provider's full list is long; see the research doc for the full lists. */
export const COMMON_LANGUAGES: readonly LangCode[] = [
  'en', 'zh', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'ja', 'ko', 'hi', 'ru', 'tr', 'vi', 'sv', 'da', 'fi',
];
