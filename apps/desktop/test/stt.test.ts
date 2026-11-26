import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { DEFAULT_SETTINGS, STT_PROVIDER_IDS, sttProviderKeyId } from '@shared/settings';
import type { SttSegment, SttStartOptions } from '@shared/stt';
import { PipelineError } from '../src/main/session';
import {
  DEFAULT_MOCK_SCRIPT,
  MockSttProvider,
  STT_PROVIDERS,
  createSttProvider,
  deepgramProgress,
  deepgramUrl,
  interleave,
  parseDeepgramResults,
  scriptToEvents,
} from '../src/main/stt';

const SECRET = 'dg-SECRET-KEY-0123456789';
const BYTES_PER_MS = 32;
const audio = (ms: number, value = 1): Buffer => {
  const buf = Buffer.alloc(ms * BYTES_PER_MS);
  for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(value, i);
  return buf;
};

/** Pushes audio the way the app does: one 20 ms frame at a time. */
const pushMs = (provider: { pushAudio(channel: number, pcm: Buffer): void }, ms: number, value = 1, channel = 0): void => {
  for (let t = 0; t < ms; t += 20) provider.pushAudio(channel, audio(20, value));
};

const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 2));
  }
};

/** What Deepgram sends for a piece of speech (the shape documented for `Results`). */
function results(o: { start: number; duration: number; text: string; isFinal: boolean; channel?: number; speaker?: number }): string {
  const tokens = o.text.split(/\s+/).filter(Boolean);
  const step = tokens.length ? o.duration / tokens.length : 0;
  return JSON.stringify({
    type: 'Results',
    channel_index: [o.channel ?? 0, 1],
    start: o.start,
    duration: o.duration,
    is_final: o.isFinal,
    speech_final: o.isFinal,
    channel: {
      alternatives: [
        {
          transcript: o.text,
          words: tokens.map((t, i) => ({
            word: t.toLowerCase().replace(/[.,?!]/g, ''),
            punctuated_word: t,
            start: o.start + i * step,
            end: o.start + (i + 1) * step,
            speaker: o.speaker ?? 0,
          })),
        },
      ],
    },
  });
}

/** A local stand-in for the provider's streaming endpoint. No network leaves the machine. */
class FakeSttServer {
  readonly wss: WebSocketServer;
  /** One entry per accepted connection. */
  readonly connections: { ws: WebSocket; bytes: number; chunks: Buffer[]; url: string; auth: string | undefined; texts: string[] }[] = [];
  handshakes = 0;
  /** HTTP status to answer the next handshakes with, instead of accepting. */
  reject: number[] = [];
  /** Sent just before the server closes after a CloseStream. */
  onCloseStream: (ws: WebSocket) => void = () => {};
  readonly ready: Promise<void>;

  constructor() {
    this.wss = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      verifyClient: (_info, done) => {
        this.handshakes++;
        const status = this.reject.shift();
        if (status) done(false, status, 'rejected');
        else done(true);
      },
    });
    this.ready = new Promise((resolve) => this.wss.once('listening', () => resolve()));
    this.wss.on('connection', (ws, req) => {
      const conn = { ws, bytes: 0, chunks: [] as Buffer[], url: req.url ?? '', auth: req.headers.authorization, texts: [] as string[] };
      this.connections.push(conn);
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const buf = data as Buffer;
          conn.bytes += buf.length;
          conn.chunks.push(Buffer.from(buf));
        } else {
          const text = data.toString();
          conn.texts.push(text);
          if (text.includes('CloseStream')) {
            this.onCloseStream(ws);
            ws.close(1000);
          }
        }
      });
      ws.on('error', () => {});
    });
  }
  get url(): string {
    return `ws://127.0.0.1:${(this.wss.address() as AddressInfo).port}/v1/listen`;
  }
  get last() {
    return this.connections.at(-1)!;
  }
  async close(): Promise<void> {
    for (const c of this.connections) c.ws.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}

let server: FakeSttServer;
let logged: string[];
beforeEach(async () => {
  server = new FakeSttServer();
  await server.ready;
  logged = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
  }
});
afterEach(async () => {
  await server.close();
  vi.restoreAllMocks();
});

function deepgram(resilience: object = {}, key: string | null = SECRET) {
  const provider = createSttProvider('deepgram', {
    getProviderKey: (id) => (id === 'stt.deepgram' ? key : null),
    url: server.url,
    resilience: { backoffMs: [10, 20, 40], giveUpAfterMs: 2000, ...resilience },
  });
  const segments: SttSegment[] = [];
  const statuses: string[] = [];
  const errors: PipelineError[] = [];
  provider.on('partial', (s) => segments.push(s));
  provider.on('final', (s) => segments.push(s));
  provider.onStatus?.((s) => statuses.push(s));
  provider.onError?.((e) => errors.push(e));
  return { provider, segments, statuses, errors };
}
const START: SttStartOptions = { channels: 1, language: 'en', keyterms: [] };

describe('provider registry and settings', () => {
  it('defaults to deepgram and keeps the provider a setting', () => {
    expect(DEFAULT_SETTINGS.sttProvider).toBe('deepgram');
    expect(Object.keys(STT_PROVIDERS).sort()).toEqual([...STT_PROVIDER_IDS].sort());
    for (const id of STT_PROVIDER_IDS) expect(STT_PROVIDERS[id].id).toBe(id);
  });

  it('fails with stt-auth when the key is missing or blank, without touching the network', () => {
    for (const key of [null, '', '   ']) {
      const attempt = (): unknown => createSttProvider('deepgram', { getProviderKey: () => key, url: server.url });
      expect(attempt).toThrow(PipelineError);
      expect(attempt).toThrow(expect.objectContaining({ code: 'stt-auth' }));
    }
    expect(server.handshakes).toBe(0);
  });

  it('asks secure storage for exactly the provider’s key id', () => {
    const asked: string[] = [];
    createSttProvider('deepgram', { getProviderKey: (id) => (asked.push(id), SECRET), url: server.url });
    expect(asked).toEqual([sttProviderKeyId('deepgram')]);
  });

  it('needs no key for the mock, and rejects an unknown provider', () => {
    expect(createSttProvider('mock', { getProviderKey: () => null })).toBeInstanceOf(MockSttProvider);
    expect(() => createSttProvider('nope', { getProviderKey: () => 'x' })).toThrow(expect.objectContaining({ code: 'stt-failed' }));
  });
});

describe('Deepgram adapter: wire format', () => {
  it('builds the request URL without the key', () => {
    const url = new URL(deepgramUrl('wss://api.deepgram.com/v1/listen', { channels: 2, language: 'auto', keyterms: ['Kubernetes', 'Q4 OKR'] }));
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      model: 'nova-3',
      language: 'multi',
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '2',
      multichannel: 'true',
      interim_results: 'true',
      mip_opt_out: 'true',
    });
    expect(url.searchParams.getAll('keyterm')).toEqual(['Kubernetes', 'Q4 OKR']);
    const mono = new URL(deepgramUrl('wss://x/v1/listen', { channels: 1, language: 'ja', keyterms: [] }));
    expect(mono.searchParams.get('language')).toBe('ja');
    expect(mono.searchParams.has('multichannel')).toBe(false);
  });

  it('parses a Results message into a segment with word speakers and languages', () => {
    const msg = JSON.parse(results({ start: 1.5, duration: 1, text: 'Hello there.', isFinal: true, channel: 1, speaker: 2 }));
    msg.channel.alternatives[0].words[1].language = 'en';
    const seg = parseDeepgramResults(msg, 'auto')!;
    expect(seg).toMatchObject({ channel: 1, speaker: '2', language: 'en', text: 'Hello there.', isFinal: true, startMs: 1500, endMs: 2500 });
    expect(seg.words).toEqual([
      { text: 'Hello', start: 1500, end: 2000, speaker: '2' },
      { text: 'there.', start: 2000, end: 2500, speaker: '2', language: 'en' },
    ]);
    expect(deepgramProgress(msg)).toEqual({ channel: 1, upToMs: 2500 });
  });

  it('falls back to the requested language, and to "und" for auto, never to a fixed one', () => {
    const msg = JSON.parse(results({ start: 0, duration: 1, text: 'Bonjour', isFinal: false }));
    expect(parseDeepgramResults(msg, 'fr')!.language).toBe('fr');
    expect(parseDeepgramResults(msg, 'auto')!.language).toBe('und');
    msg.channel.alternatives[0].languages = ['fr'];
    expect(parseDeepgramResults(msg, 'auto')!.language).toBe('fr');
  });

  it('treats silence as progress, not as text', () => {
    const silence = JSON.parse(results({ start: 4, duration: 1, text: '', isFinal: true }));
    expect(parseDeepgramResults(silence, 'en')).toBeNull();
    expect(deepgramProgress(silence)).toEqual({ channel: 0, upToMs: 5000 });
    expect(deepgramProgress({ ...silence, is_final: false })).toBeNull();
    expect(parseDeepgramResults({ type: 'Metadata' }, 'en')).toBeNull();
    expect(parseDeepgramResults(null, 'en')).toBeNull();
  });

  it('interleaves two channels sample by sample', () => {
    expect([...interleave(Buffer.from([1, 2, 3, 4]), Buffer.from([9, 8, 7, 6]))]).toEqual([1, 2, 9, 8, 3, 4, 7, 6]);
  });
});

describe('Deepgram through the resilient provider, against a local fake server', () => {
  it('connects with the key in a header, streams audio and emits segments', async () => {
    const { provider, segments } = deepgram();
    await provider.start({ channels: 1, language: 'en', keyterms: ['Kubernetes'] });
    expect(server.last.auth).toBe(`Token ${SECRET}`);
    expect(server.last.url).toContain('keyterm=Kubernetes');
    expect(server.last.url).not.toContain(SECRET);
    provider.pushAudio(0, audio(100));
    await until(() => server.last.bytes === 100 * BYTES_PER_MS);
    server.last.ws.send(results({ start: 0, duration: 0.1, text: 'Hi', isFinal: false }));
    server.last.ws.send(results({ start: 0, duration: 0.1, text: 'Hi.', isFinal: true }));
    await until(() => segments.length === 2);
    expect(segments.map((s) => [s.isFinal, s.text, s.startMs, s.endMs])).toEqual([[false, 'Hi', 0, 100], [true, 'Hi.', 0, 100]]);
    await provider.stop();
  });

  it('sends two channels as interleaved stereo and tags segments with their channel', async () => {
    const { provider, segments } = deepgram();
    await provider.start({ channels: 2, language: 'en', keyterms: [] });
    expect(server.last.url).toContain('multichannel=true');
    // Frames arrive in bursts per channel, as from the helper.
    provider.pushAudio(0, audio(20, 5));
    provider.pushAudio(0, audio(20, 5));
    provider.pushAudio(1, audio(20, -5));
    provider.pushAudio(1, audio(20, -5));
    await until(() => server.last.bytes === 2 * 40 * BYTES_PER_MS);
    const stereo = Buffer.concat(server.last.chunks);
    expect([stereo.readInt16LE(0), stereo.readInt16LE(2), stereo.readInt16LE(4), stereo.readInt16LE(6)]).toEqual([5, -5, 5, -5]);
    server.last.ws.send(results({ start: 0, duration: 0.04, text: 'Remote.', isFinal: true, channel: 1 }));
    await until(() => segments.length === 1);
    expect(segments[0]).toMatchObject({ channel: 1, text: 'Remote.' });
    await provider.stop();
  });

  it('rejects start with stt-auth on a bad key and never logs or reports the key', async () => {
    server.reject = [401];
    const { provider } = deepgram();
    const err = await provider.start(START).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect((err as PipelineError).code).toBe('stt-auth');
    expect((err as PipelineError).message).toContain('401');
    expect(JSON.stringify([(err as Error).message, (err as Error).stack, logged])).not.toContain(SECRET);
  });

  it('rejects start with stt-failed when the provider refuses for another reason or is unreachable', async () => {
    server.reject = [402];
    await expect(deepgram().provider.start(START)).rejects.toMatchObject({ code: 'stt-failed' });
    const unreachable = createSttProvider('deepgram', { getProviderKey: () => SECRET, url: 'ws://127.0.0.1:9/' });
    await expect(unreachable.start(START)).rejects.toMatchObject({ code: 'stt-failed' });
    expect(JSON.stringify(logged)).not.toContain(SECRET);
  });

  it('on stop, asks for the last finals and delivers them before stop resolves', async () => {
    const { provider, segments } = deepgram();
    await provider.start(START);
    provider.pushAudio(0, audio(500));
    server.onCloseStream = (ws) => ws.send(results({ start: 0, duration: 0.5, text: 'Last words.', isFinal: true }));
    await provider.stop();
    expect(server.last.texts.some((t) => t.includes('CloseStream'))).toBe(true);
    expect(segments.map((s) => s.text)).toEqual(['Last words.']);
    // Stopped is final: no reconnect, audio goes nowhere.
    provider.pushAudio(0, audio(100));
    await new Promise((r) => setTimeout(r, 80));
    expect(server.handshakes).toBe(1);
    await provider.stop();
  });

  it('reconnects with backoff, buffers audio while down, replays it, and keeps the timeline', async () => {
    const { provider, segments, statuses, errors } = deepgram();
    await provider.start(START);
    pushMs(provider, 1000, 1);
    await until(() => server.last.bytes === 1000 * BYTES_PER_MS);
    // The provider finalized the first 600 ms; 400 ms were sent but never finalized.
    server.last.ws.send(results({ start: 0, duration: 0.6, text: 'Before the drop.', isFinal: true }));
    await until(() => segments.length === 1);

    // The connection dies, and the next two attempts fail too.
    server.reject = [503, 503];
    server.last.ws.terminate();
    await until(() => statuses.includes('reconnecting'));
    pushMs(provider, 700, 2);
    await until(() => statuses.includes('connected'), 5000);
    expect(statuses).toEqual(['reconnecting', 'connected']);
    expect(server.handshakes).toBe(4);
    expect(server.connections).toHaveLength(2);

    // Replayed: the 400 ms that were never finalized plus the 700 ms pushed while down, in order.
    const second = server.last;
    await until(() => second.bytes === 1100 * BYTES_PER_MS);
    const replay = Buffer.concat(second.chunks);
    expect(replay.readInt16LE(0)).toBe(1);
    expect(replay.readInt16LE(400 * BYTES_PER_MS - 2)).toBe(1);
    expect(replay.readInt16LE(400 * BYTES_PER_MS)).toBe(2);

    // Live audio continues on the new connection.
    pushMs(provider, 100, 3);
    await until(() => second.bytes === 1200 * BYTES_PER_MS);

    // The new connection counts time from its own first audio (session time 600 ms).
    second.ws.send(results({ start: 0.5, duration: 0.5, text: 'After the drop.', isFinal: true }));
    await until(() => segments.length === 2);
    expect(segments[1]).toMatchObject({ text: 'After the drop.', startMs: 1100, endMs: 1600 });
    expect(segments[1]!.words[0]).toMatchObject({ start: 1100 });
    expect(errors).toEqual([]);
    await provider.stop();
  });

  it('keeps at most the configured amount of audio and drops the oldest', async () => {
    const { provider, statuses } = deepgram({ maxBufferMs: 500 });
    await provider.start(START);
    server.reject = [503];
    server.last.ws.terminate();
    await until(() => statuses.includes('reconnecting'));
    for (let i = 0; i < 20; i++) pushMs(provider, 100, i + 1);
    expect((provider as unknown as { bufferedMs: number }).bufferedMs).toBe(500);
    await until(() => statuses.includes('connected'), 5000);
    const second = server.last;
    await until(() => second.bytes === 500 * BYTES_PER_MS);
    // The last 500 ms of the 2 s: values 16..20.
    expect(Buffer.concat(second.chunks).readInt16LE(0)).toBe(16);
    // That connection's clock starts at session time 1500 ms.
    const segments: SttSegment[] = [];
    provider.on('final', (s) => segments.push(s));
    second.ws.send(results({ start: 0.1, duration: 0.2, text: 'Late.', isFinal: true }));
    await until(() => segments.length === 1);
    expect(segments[0]).toMatchObject({ startMs: 1600, endMs: 1800 });
    await provider.stop();
  });

  it('releases buffered audio as the provider reports progress, including through silence', async () => {
    const { provider } = deepgram();
    const buffered = (): number => (provider as unknown as { bufferedMs: number }).bufferedMs;
    await provider.start(START);
    pushMs(provider, 1000);
    expect(buffered()).toBe(1000);
    const segments: SttSegment[] = [];
    provider.on('final', (s) => segments.push(s));
    server.last.ws.send(results({ start: 0, duration: 0.8, text: '', isFinal: true }));
    await until(() => buffered() === 200);
    // The empty final is passed on, so an in-progress line the provider retracted can be cleared.
    expect(segments).toEqual([{ channel: 0, speaker: null, language: 'en', text: '', words: [], isFinal: true, startMs: 0, endMs: 800 }]);
    await provider.stop();
  });

  it('does not repeat text that was already final when the replay overlaps it', async () => {
    const { provider, segments, statuses } = deepgram();
    await provider.start({ channels: 2, language: 'en', keyterms: [] });
    for (let t = 0; t < 1000; t += 20) {
      provider.pushAudio(0, audio(20));
      provider.pushAudio(1, audio(20));
    }
    // Channel 0 gets a final up to 900 ms. Channel 1 is never reported on (as can happen),
    // so its audio, and the channel-0 audio queued behind it, stays buffered.
    const msg = JSON.parse(results({ start: 0, duration: 0.9, text: 'Already said this.', isFinal: true }));
    delete msg.duration;
    server.last.ws.send(JSON.stringify(msg));
    await until(() => segments.length === 1);
    server.last.ws.terminate();
    await until(() => statuses.includes('connected'), 5000);
    // Nearly the whole second is replayed, so the provider transcribes the old words again.
    const second = server.last;
    await until(() => second.bytes >= 49 * 1280);
    // Channel 0 of the new connection starts at session time 20 ms.
    second.ws.send(results({ start: 0, duration: 0.6, text: 'Already said', isFinal: true }));
    // One result straddles the boundary: only its new words may come through.
    second.ws.send(results({ start: 0.68, duration: 0.6, text: 'this. Something new.', isFinal: true }));
    await until(() => segments.length === 2);
    expect(segments.map((s) => s.text)).toEqual(['Already said this.', 'Something new.']);
    expect(segments[1]).toMatchObject({ channel: 0, startMs: 900, endMs: 1300 });
    await provider.stop();
  });

  it('reports stt-auth if the key stops being accepted during a reconnect', async () => {
    const { provider, statuses, errors } = deepgram();
    await provider.start(START);
    server.reject = [503, 401];
    server.last.ws.terminate();
    await until(() => errors.length > 0, 5000);
    expect(errors.map((e) => e.code)).toEqual(['stt-auth']);
    expect(statuses).toEqual(['reconnecting']);
    expect(JSON.stringify([errors.map((e) => e.message), logged])).not.toContain(SECRET);
    // Given up: no further attempts.
    const attempts = server.handshakes;
    await new Promise((r) => setTimeout(r, 150));
    expect(server.handshakes).toBe(attempts);
    await provider.stop();
  });

  it('gives up with stt-failed when the provider stays unreachable', async () => {
    const { provider, errors } = deepgram({ backoffMs: [10], giveUpAfterMs: 150 });
    await provider.start(START);
    server.reject = Array.from({ length: 200 }, () => 503);
    server.last.ws.terminate();
    await until(() => errors.length > 0, 5000);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.code).toBe('stt-failed');
    expect(server.handshakes).toBeGreaterThan(3);
    await provider.stop();
  });

  it('stops quietly while reconnecting', async () => {
    const { provider, statuses, errors } = deepgram({ backoffMs: [50] });
    await provider.start(START);
    server.reject = Array.from({ length: 50 }, () => 503);
    server.last.ws.terminate();
    await until(() => statuses.includes('reconnecting'));
    await provider.stop();
    const attempts = server.handshakes;
    await new Promise((r) => setTimeout(r, 200));
    expect(server.handshakes).toBe(attempts);
    expect(errors).toEqual([]);
    expect(statuses).toEqual(['reconnecting']);
  });
});

describe('mock provider', () => {
  const run = (channels: 1 | 2, ms: number, options: object = {}) => {
    const provider = new MockSttProvider(options);
    const segments: SttSegment[] = [];
    provider.on('partial', (s) => segments.push(s));
    provider.on('final', (s) => segments.push(s));
    return {
      provider,
      segments,
      play: async (): Promise<void> => {
        await provider.start({ channels, language: 'en', keyterms: [] });
        for (let t = 0; t < ms; t += 20) for (let ch = 0; ch < channels; ch++) provider.pushAudio(ch, audio(20));
      },
    };
  };

  it('releases scripted segments by the amount of audio pushed, never ahead of it', async () => {
    const { provider, segments, play } = run(2, 10_000);
    await play();
    const expected = scriptToEvents(DEFAULT_MOCK_SCRIPT).filter((e) => e.atMs <= 10_000);
    expect(segments).toEqual(expected.map((e) => e.seg));
    expect(segments.some((s) => !s.isFinal)).toBe(true);
    expect(segments.every((s) => s.endMs <= 10_000)).toBe(true);
    await provider.stop();
  });

  it('is deterministic', async () => {
    const a = run(2, 30_000);
    const b = run(2, 30_000);
    await a.play();
    await b.play();
    expect(a.segments).toEqual(b.segments);
  });

  it('finalizes what was being said when stopped', async () => {
    const { provider, segments, play } = run(2, 13_600);
    await play();
    const before = segments.length;
    await provider.stop();
    const flushed = segments.slice(before);
    expect(flushed.map((s) => [s.isFinal, s.text])).toEqual([[true, 'The staging cluster moved last week. Production is planned for Thursday.']]);
    await provider.stop();
    expect(segments).toHaveLength(before + 1);
  });

  it('loops with shifted times when asked to', async () => {
    const { segments, play } = run(2, 50_000, { loopMs: 46_000 });
    await play();
    const second = segments.filter((s) => s.startMs >= 46_000);
    expect(second[0]).toMatchObject({ text: 'Good morning everyone,', startMs: 47_000, isFinal: false });
    expect(second[0]!.words[0]!.start).toBe(47_000);
  });

  it('puts every speaker on the microphone when there is one channel', async () => {
    const { provider, segments, play } = run(1, 46_000);
    await play();
    await provider.stop();
    expect(new Set(segments.map((s) => s.channel))).toEqual(new Set([0]));
    // Microphone speaker 0 and the two remote speakers stay distinct.
    expect(new Set(segments.map((s) => s.speaker))).toEqual(new Set(['0', '1', '2']));
  });
});
