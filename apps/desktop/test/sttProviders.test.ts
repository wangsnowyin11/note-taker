/**
 * Speechmatics, Soniox and AssemblyAI adapters against local stand-ins for
 * their streaming endpoints. Nothing leaves the machine and no key is real.
 * The stand-ins speak the message shapes from each provider's documentation;
 * none of this proves the adapters against the live services.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { STT_PROVIDER_IDS, STT_PROVIDERS as PROVIDER_INFO, sttProviderKeyId } from '@shared/settings';
import type { SttSegment, SttStartOptions } from '@shared/stt';
import { PipelineError } from '../src/main/session';
import {
  ResilientSttProvider,
  STT_PROVIDERS,
  SegmentLog,
  SonioxStream,
  SttAuthError,
  SttFatalError,
  assemblyaiCloseError,
  assemblyaiUrl,
  createAssemblyAiConnector,
  createSonioxConnector,
  createSpeechmaticsConnector,
  createSttProvider,
  parseAssemblyaiTurn,
  parseSpeechmaticsTranscript,
  perChannelConnector,
  sonioxError,
  sonioxStartMessage,
  sonioxTokensToWords,
  speechmaticsError,
  speechmaticsStartMessage,
  type SttConnector,
} from '../src/main/stt';

const SECRET = 'sk-SECRET-KEY-0123456789';
const OPTS: SttStartOptions = { channels: 1, language: 'en', keyterms: [] };
const TWO: SttStartOptions = { channels: 2, language: 'en', keyterms: [] };

/** 20 ms of audio whose samples all equal `value`, so a server can tell the channels apart. */
const frame = (value: number): Buffer => {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(value, i);
  return buf;
};
const pushMs = (p: { pushAudio(channel: number, pcm: Buffer): void }, ms: number, channel = 0): void => {
  for (let t = 0; t < ms; t += 20) p.pushAudio(channel, frame(channel + 1));
};
const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 2));
  }
};

type Conn = {
  ws: WebSocket;
  url: string;
  auth: string | undefined;
  /** Text frames, in order. */
  texts: string[];
  /** Binary frames, in order. */
  chunks: Buffer[];
  closed: boolean;
  /** Which audio channel this connection carries, read from the audio itself (-1 until audio arrived). */
  channel(): number;
};

/** A scriptable WebSocket server. `onText` plays the provider's side of the protocol. */
class FakeServer {
  readonly wss: WebSocketServer;
  readonly connections: Conn[] = [];
  /** HTTP statuses to answer the next handshakes with, instead of accepting. */
  reject: number[] = [];
  onConnection: (conn: Conn) => void = () => {};
  onText: (conn: Conn, text: string) => void = () => {};
  readonly ready: Promise<void>;

  constructor() {
    this.wss = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      verifyClient: (_info: { req: IncomingMessage }, done: (ok: boolean, code?: number, message?: string) => void) => {
        const status = this.reject.shift();
        if (status) done(false, status, 'rejected');
        else done(true);
      },
    });
    this.ready = new Promise((resolve) => this.wss.once('listening', () => resolve()));
    this.wss.on('connection', (ws, req) => {
      const conn: Conn = {
        ws,
        url: req.url ?? '',
        auth: req.headers.authorization,
        texts: [],
        chunks: [],
        closed: false,
        channel: () => (conn.chunks[0] ? conn.chunks[0].readInt16LE(0) - 1 : -1),
      };
      this.connections.push(conn);
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          conn.chunks.push(Buffer.from(data as Buffer));
        } else {
          const text = data.toString();
          conn.texts.push(text);
          this.onText(conn, text);
        }
      });
      ws.on('close', () => (conn.closed = true));
      ws.on('error', () => {});
      this.onConnection(conn);
    });
  }
  get url(): string {
    return `ws://127.0.0.1:${(this.wss.address() as AddressInfo).port}/`;
  }
  /** The open connection carrying `channel` (per-channel providers). */
  forChannel(channel: number): Conn {
    const conn = this.connections.findLast((c) => !c.closed && c.channel() === channel);
    if (!conn) throw new Error(`no open connection carries channel ${channel}`);
    return conn;
  }
  async close(): Promise<void> {
    for (const c of this.connections) c.ws.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}

let server: FakeServer;
let logged: string[];
beforeEach(async () => {
  server = new FakeServer();
  await server.ready;
  logged = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
  }
});
afterEach(async () => {
  await server.close();
  vi.restoreAllMocks();
  // The key never reaches a log line, whatever happened.
  expect(logged.join('\n')).not.toContain(SECRET);
});

function harness(connector: SttConnector, resilience: object = {}) {
  const provider = new ResilientSttProvider(connector, { label: 'Test', backoffMs: [10, 20], giveUpAfterMs: 1500, ...resilience });
  const segments: SttSegment[] = [];
  const statuses: string[] = [];
  const errors: PipelineError[] = [];
  provider.on('partial', (s) => segments.push(s));
  provider.on('final', (s) => segments.push(s));
  provider.onStatus((s) => statuses.push(s));
  provider.onError((e) => errors.push(e));
  return {
    provider,
    segments,
    statuses,
    errors,
    finals: () => segments.filter((s) => s.isFinal),
    partials: () => segments.filter((s) => !s.isFinal),
  };
}
const startError = async (p: { start(o: SttStartOptions): Promise<void> }, opts = OPTS): Promise<PipelineError> => {
  const err = await p.start(opts).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(PipelineError);
  return err as PipelineError;
};
const json = (text: string): Record<string, unknown> => JSON.parse(text) as Record<string, unknown>;
const types = (conn: Conn, field: string): unknown[] => conn.texts.filter(Boolean).map((t) => json(t)[field]);

/* ------------------------------------------------------------ the registry */

describe('provider registry', () => {
  it('offers every provider the settings screen lists, each with its own key', () => {
    expect([...STT_PROVIDER_IDS]).toEqual(['deepgram', 'speechmatics', 'soniox', 'assemblyai', 'mock']);
    for (const id of STT_PROVIDER_IDS) {
      expect(STT_PROVIDERS[id].id).toBe(id);
      expect(STT_PROVIDERS[id].requiresKey).toBe(PROVIDER_INFO[id].needsKey);
      expect(PROVIDER_INFO[id].label).toBeTruthy();
    }
    expect(STT_PROVIDER_IDS.filter((id) => PROVIDER_INFO[id].needsKey).map(sttProviderKeyId)).toEqual([
      'stt.deepgram', 'stt.speechmatics', 'stt.soniox', 'stt.assemblyai',
    ]);
  });

  it.each(['speechmatics', 'soniox', 'assemblyai'] as const)('%s: no stored key is an stt-auth error, and no connection is made', (id) => {
    const seen: string[] = [];
    const make = (): unknown => createSttProvider(id, { getProviderKey: (k) => (seen.push(k), null), url: server.url });
    expect(make).toThrowError(expect.objectContaining({ code: 'stt-auth' }));
    expect(seen).toEqual([`stt.${id}`]);
    expect(server.connections).toHaveLength(0);
  });

  it('builds each provider with the key stored under its own id', async () => {
    assemblyServer();
    const provider = createSttProvider('assemblyai', { getProviderKey: (k) => (k === 'stt.assemblyai' ? SECRET : 'wrong'), url: server.url });
    await provider.start(OPTS);
    expect(server.connections[0]!.auth).toBe(SECRET);
    await provider.stop();
  });
});

/* ------------------------------------------------------------ Speechmatics */

/** Plays Speechmatics: acknowledges the start, and ends the transcript when asked. */
function speechmaticsServer(): void {
  server.onText = (conn, text) => {
    const msg = json(text);
    if (msg.message === 'StartRecognition') conn.ws.send(JSON.stringify({ message: 'RecognitionStarted', id: 'x' }));
    const ended = types(conn, 'message').filter((m) => m === 'EndOfChannel').length;
    if (msg.message === 'EndOfStream' || (msg.message === 'EndOfChannel' && ended === 2)) {
      conn.ws.send(JSON.stringify({ message: 'EndOfTranscript' }));
    }
  };
}
const smWord = (content: string, start: number, speaker?: string, language?: string) => ({
  type: 'word',
  start_time: start,
  end_time: start + 0.3,
  alternatives: [{ content, confidence: 0.9, ...(speaker ? { speaker } : {}), ...(language ? { language } : {}) }],
});
const smPunct = (content: string, at: number) => ({ type: 'punctuation', start_time: at, end_time: at, attaches_to: 'previous', alternatives: [{ content }] });
const smTranscript = (results: unknown[], extra: object = {}, message = 'AddTranscript') =>
  JSON.stringify({ message, metadata: { start_time: 0, end_time: 9, transcript: '' }, results, ...extra });

describe('Speechmatics adapter', () => {
  it('asks for the Enhanced model with speaker labels, partials and the custom dictionary', () => {
    const one = speechmaticsStartMessage({ channels: 1, language: 'en', keyterms: ['Kubernetes', 'a b c d e f g', ' '] });
    expect(one).toEqual({
      message: 'StartRecognition',
      audio_format: { type: 'raw', encoding: 'pcm_s16le', sample_rate: 16000 },
      transcription_config: {
        language: 'en',
        model: 'enhanced',
        enable_partials: true,
        diarization: 'speaker',
        max_delay: 2,
        conversation_config: { end_of_utterance_silence_trigger: 0.7 },
        // Longer than six words: the service would drop it.
        additional_vocab: [{ content: 'Kubernetes' }],
      },
    });
    const two = speechmaticsStartMessage({ channels: 2, language: 'zh-Hans', keyterms: [] }).transcription_config as Record<string, unknown>;
    expect(two).toMatchObject({ language: 'cmn', diarization: 'channel_and_speaker', channel_diarization_labels: ['ch0', 'ch1'] });
    // Mixed languages need the model that has no custom dictionary.
    const auto = speechmaticsStartMessage({ channels: 1, language: 'auto', keyterms: ['x'] }).transcription_config as Record<string, unknown>;
    expect(auto).toMatchObject({ language: 'multi', model: 'melia-1' });
    expect(auto).not.toHaveProperty('additional_vocab');
    expect(auto).not.toHaveProperty('max_delay');
  });

  it('parses words, attached punctuation, per-word speakers, the channel label and the language', () => {
    const seg = parseSpeechmaticsTranscript(
      JSON.parse(smTranscript([smWord('Hello', 1, 'S1'), smPunct(',', 1.3), smWord('there', 1.4, 'S1'), smPunct('.', 1.7), smWord('Hi', 2, 'S2'), smWord('um', 2.4, 'UU')], { channel: 'ch1' })),
      'en',
    )!;
    expect(seg).toMatchObject({ channel: 1, isFinal: true, speaker: 'S1', language: 'en', text: 'Hello, there. Hi um', startMs: 1000, endMs: 2700 });
    // "UU" (speaker unknown) is no speaker at all, not a speaker called UU.
    expect(seg.words.map((w) => [w.text, w.speaker])).toEqual([['Hello,', 'S1'], ['there.', 'S1'], ['Hi', 'S2'], ['um', undefined]]);
    const partial = parseSpeechmaticsTranscript(JSON.parse(smTranscript([smWord('你好', 0, 'S1', 'cmn')], {}, 'AddPartialTranscript')), 'auto')!;
    expect(partial).toMatchObject({ channel: 0, isFinal: false, language: 'zh' });
    expect(parseSpeechmaticsTranscript(JSON.parse(smTranscript([])), 'en')).toBeNull();
    expect(parseSpeechmaticsTranscript({ message: 'AudioAdded' }, 'en')).toBeNull();
  });

  it('one channel: sends the key as a bearer header and audio as binary, and ends with EndOfStream', async () => {
    speechmaticsServer();
    const h = harness(createSpeechmaticsConnector({ apiKey: SECRET, url: server.url }));
    await h.provider.start({ ...OPTS, keyterms: ['Kubernetes'] });
    const conn = server.connections[0]!;
    expect(conn.auth).toBe(`Bearer ${SECRET}`);
    expect(conn.url).not.toContain(SECRET);
    expect(json(conn.texts[0]!)).toMatchObject({ message: 'StartRecognition', transcription_config: { model: 'enhanced', diarization: 'speaker' } });
    pushMs(h.provider, 100);
    await until(() => conn.chunks.length === 5);
    conn.ws.send(smTranscript([smWord('We', 0.1, 'S1'), smWord('ship', 0.5, 'S1')], {}, 'AddPartialTranscript'));
    conn.ws.send(smTranscript([smWord('We', 0.1, 'S1'), smWord('ship', 0.5, 'S1'), smPunct('.', 0.8), smWord('Good', 1, 'S2'), smPunct('.', 1.3)]));
    await until(() => h.finals().length === 1);
    expect(h.partials()[0]).toMatchObject({ text: 'We ship', speaker: 'S1' });
    expect(h.finals()[0]!.words.map((w) => w.speaker)).toEqual(['S1', 'S1', 'S2']);
    await h.provider.stop();
    expect(json(conn.texts.at(-1)!)).toEqual({ message: 'EndOfStream', last_seq_no: 5 });
    await until(() => conn.closed);
  });

  it('two channels: one connection, audio as AddChannelAudio per channel, results mapped back to channels', async () => {
    speechmaticsServer();
    const h = harness(createSpeechmaticsConnector({ apiKey: SECRET, url: server.url }));
    await h.provider.start(TWO);
    pushMs(h.provider, 40, 0);
    pushMs(h.provider, 60, 1);
    const conn = server.connections[0]!;
    await until(() => conn.texts.length === 6);
    expect(server.connections).toHaveLength(1);
    const audio = conn.texts.slice(1).map(json);
    expect(audio.map((m) => [m.message, m.channel])).toEqual([
      ['AddChannelAudio', 'ch0'], ['AddChannelAudio', 'ch0'], ['AddChannelAudio', 'ch1'], ['AddChannelAudio', 'ch1'], ['AddChannelAudio', 'ch1'],
    ]);
    expect(Buffer.from(audio[0]!.data as string, 'base64').equals(frame(1))).toBe(true);
    expect(Buffer.from(audio[4]!.data as string, 'base64').equals(frame(2))).toBe(true);

    // The same label on both channels is two different people.
    conn.ws.send(smTranscript([smWord('Mine', 0.1, 'S1'), smPunct('.', 0.4)], { channel: 'ch0' }));
    conn.ws.send(smTranscript([smWord('Theirs', 0.2, 'S1'), smPunct('.', 0.5), smWord('Also', 0.9, 'S2'), smPunct('.', 1.2)], { channel: 'ch1' }));
    await until(() => h.finals().length === 2);
    expect(h.finals().map((s) => [s.channel, s.words.map((w) => w.speaker)])).toEqual([[0, ['S1']], [1, ['S1', 'S2']]]);

    await h.provider.stop();
    expect(conn.texts.slice(-2).map(json)).toEqual([
      { message: 'EndOfChannel', channel: 'ch0', last_seq_no: 2 },
      { message: 'EndOfChannel', channel: 'ch1', last_seq_no: 3 },
    ]);
  });

  it('a refused key is stt-auth, whether refused in the handshake or in a message', async () => {
    server.reject = [401];
    const first = harness(createSpeechmaticsConnector({ apiKey: SECRET, url: server.url }));
    expect((await startError(first.provider)).code).toBe('stt-auth');

    server.onText = (conn) => {
      conn.ws.send(JSON.stringify({ message: 'Error', type: 'not_authorised', reason: 'Invalid key' }));
      conn.ws.close(4001);
    };
    const second = harness(createSpeechmaticsConnector({ apiKey: SECRET, url: server.url }));
    const err = await startError(second.provider);
    expect(err.code).toBe('stt-auth');
    expect(err.message).not.toContain(SECRET);
    expect(speechmaticsError('invalid_model', 'x')).toBeInstanceOf(SttFatalError);
    expect(speechmaticsError('quota_exceeded', 'x')).not.toBeInstanceOf(SttFatalError);
  });

  it('a key revoked mid-session ends the session at once; a server fault reconnects', async () => {
    speechmaticsServer();
    const h = harness(createSpeechmaticsConnector({ apiKey: SECRET, url: server.url }));
    await h.provider.start(OPTS);
    pushMs(h.provider, 40);
    server.connections[0]!.ws.close(1011, 'internal');
    await until(() => h.statuses.join() === 'reconnecting,connected');
    expect(server.connections).toHaveLength(2);
    // The audio that was never finalized is replayed on the new connection.
    await until(() => server.connections[1]!.chunks.length === 2);

    server.connections[1]!.ws.send(JSON.stringify({ message: 'Error', type: 'not_authorised', reason: 'revoked' }));
    server.connections[1]!.ws.close(4001);
    await until(() => h.errors.length === 1);
    expect(h.errors[0]!.code).toBe('stt-auth');
    await new Promise((r) => setTimeout(r, 60));
    expect(server.connections).toHaveLength(2); // no reconnect attempts with a dead key
  });
});

/* ------------------------------------------------------------------ Soniox */

const tok = (text: string, start: number, speaker: string | undefined, isFinal: boolean, language?: string) => ({
  text,
  start_ms: start,
  end_ms: start + 100,
  is_final: isFinal,
  ...(speaker ? { speaker } : {}),
  ...(language ? { language } : {}),
});
const sonioxConnector = (): SttConnector => perChannelConnector(() => createSonioxConnector({ apiKey: SECRET, url: server.url }, { refusalWaitMs: 40 }));
/** Plays Soniox: after the empty text frame, sends `finished` and closes. */
function sonioxServer(): void {
  server.onText = (conn, text) => {
    if (text !== '') return;
    conn.ws.send(JSON.stringify({ tokens: [], final_audio_proc_ms: 0, total_audio_proc_ms: 0, finished: true }));
    conn.ws.close(1000);
  };
}

describe('Soniox adapter', () => {
  it('asks for speaker labels and language identification, without endpoint detection', () => {
    expect(sonioxStartMessage({ channels: 1, language: 'en', keyterms: ['Kubernetes'] })).toEqual({
      model: 'stt-rt-v6',
      audio_format: 'pcm_s16le',
      sample_rate: 16000,
      num_channels: 1,
      enable_speaker_diarization: true,
      enable_language_identification: true,
      // Soniox's documentation: endpoint detection lowers speaker-separation accuracy.
      enable_endpoint_detection: false,
      language_hints: ['en'],
      context: { terms: ['Kubernetes'] },
    });
    const auto = sonioxStartMessage({ channels: 1, language: 'auto', keyterms: [] });
    expect(auto).not.toHaveProperty('language_hints');
    expect(auto).not.toHaveProperty('context');
    // The key is never part of the first message (deprecated, and refused from 2027-01-15).
    expect(JSON.stringify(auto)).not.toContain('api_key');
  });

  it('joins sub-word tokens into words and keeps each word’s speaker and language', () => {
    const words = sonioxTokensToWords([
      tok('Trans', 0, '1', true, 'en'), tok('crip', 100, '1', true, 'en'), tok('tion', 200, '1', true, 'en'), tok(' works', 300, '1', true, 'en'),
      tok('.', 400, '1', true, 'en'), tok(' Yes', 600, '2', true, 'en'), tok('<end>', 700, undefined, true),
      tok('你', 800, '2', true, 'zh'), tok('好', 900, '2', true, 'zh'),
    ]);
    expect(words.map((w) => [w.text, w.start, w.end, w.speaker, w.language])).toEqual([
      ['Transcription', 0, 300, '1', 'en'],
      ['works.', 300, 500, '1', 'en'],
      ['Yes', 600, 700, '2', 'en'],
      // No spaces in Chinese: every token is a word.
      ['你', 800, 900, '2', 'zh'],
      ['好', 900, 1000, '2', 'zh'],
    ]);
  });

  it('passes final tokens on as they arrive, holding back only a word that may still grow', () => {
    const s = new SonioxStream('en');
    // "Trans" is final, but the non-final "crip" continues the same word.
    let out = s.push({ tokens: [tok('Hello', 0, '1', true), tok(' Trans', 200, '1', true), tok('crip', 300, '1', false)] });
    expect(out.map((x) => [x.isFinal, x.text])).toEqual([[true, 'Hello'], [false, 'Transcrip']]);
    expect(s.heldFromMs).toBe(200);
    // The next token starts a new word, so everything final is complete.
    out = s.push({ tokens: [tok('crip', 300, '1', true), tok('tion', 400, '1', true), tok(' is', 500, '1', false)] });
    expect(out.map((x) => [x.isFinal, x.text])).toEqual([[true, 'Transcription'], [false, 'is']]);
    expect(s.heldFromMs).toBeNull();
    // Nothing non-final left: the model has nothing more to add.
    out = s.push({ tokens: [tok(' is', 500, '1', true), tok(' fun', 600, '1', true), tok('.', 700, '1', true)] });
    expect(out.map((x) => [x.isFinal, x.text])).toEqual([[true, 'is fun.']]);
    // Two speakers in one batch stay apart, word by word.
    out = s.push({ tokens: [tok('Really', 900, '1', true), tok('?', 1000, '1', true), tok(' Yes', 1200, '2', true), tok('.', 1300, '2', true)] });
    expect(out[0]!.words.map((w) => [w.text, w.speaker])).toEqual([['Really?', '1'], ['Yes.', '2']]);
  });

  it('clears in-progress text the model withdrew, and releases everything at the end', () => {
    const s = new SonioxStream('auto');
    expect(s.push({ tokens: [tok('Um', 0, '1', false)] }).map((x) => [x.isFinal, x.text])).toEqual([[false, 'Um']]);
    expect(s.push({ tokens: [], total_audio_proc_ms: 500 })).toMatchObject([{ isFinal: false, text: '', startMs: 500 }]);
    expect(s.push({ tokens: [] })).toEqual([]);
    s.push({ tokens: [tok('Half', 600, '1', true), tok('wa', 700, '1', false)] });
    expect(s.push({ tokens: [], finished: true }).map((x) => [x.isFinal, x.text, x.language])).toEqual([[true, 'Half', 'und']]);
    // A manual-finalization marker also completes what came before it.
    const m = new SonioxStream('en');
    expect(m.push({ tokens: [tok('Done', 0, '1', true), tok('<fin>', 100, undefined, true), tok('ne', 100, '1', false)] }).map((x) => [x.isFinal, x.text])).toEqual([
      [true, 'Done'], [false, 'ne'],
    ]);
  });

  it('two channels: one connection each, results tagged with the channel they came from', async () => {
    sonioxServer();
    const h = harness(sonioxConnector());
    await h.provider.start({ ...TWO, keyterms: ['Kubernetes'] });
    expect(server.connections).toHaveLength(2);
    for (const conn of server.connections) {
      expect(conn.auth).toBe(`Bearer ${SECRET}`);
      expect(conn.texts).toHaveLength(1);
      expect(json(conn.texts[0]!)).toMatchObject({ model: 'stt-rt-v6', num_channels: 1, enable_speaker_diarization: true });
      expect(conn.texts[0]).not.toContain(SECRET);
    }
    pushMs(h.provider, 60, 0);
    pushMs(h.provider, 40, 1);
    await until(() => server.connections.every((c) => c.chunks.length > 0));
    const mic = server.forChannel(0);
    const system = server.forChannel(1);
    await until(() => mic.chunks.length === 3 && system.chunks.length === 2);
    expect(mic.chunks.every((c) => c.equals(frame(1)))).toBe(true);
    expect(system.chunks.every((c) => c.equals(frame(2)))).toBe(true);

    // Speaker "1" on each connection is a different person.
    system.ws.send(JSON.stringify({ tokens: [tok('Hello', 0, '1', true), tok('.', 100, '1', true), tok(' Hi', 300, '2', true), tok('.', 400, '2', true)], final_audio_proc_ms: 500 }));
    mic.ws.send(JSON.stringify({ tokens: [tok('Me', 100, '1', true), tok('.', 200, '1', true), tok(' and', 400, '1', false)], final_audio_proc_ms: 300 }));
    await until(() => h.finals().length === 2 && h.partials().length === 1);
    expect(h.finals().map((s) => [s.channel, s.text, s.words.map((w) => w.speaker)])).toEqual([
      [1, 'Hello. Hi.', ['1', '2']],
      [0, 'Me.', ['1']],
    ]);
    expect(h.partials()[0]).toMatchObject({ channel: 0, text: 'and' });
    // Audio the provider finalized needs no replay; channel 1 was finalized past its 40 ms.
    expect(h.provider.bufferedMs).toBeLessThan(50);

    await h.provider.stop();
    // An empty TEXT frame ends each stream.
    for (const conn of [mic, system]) {
      expect(conn.texts.at(-1)).toBe('');
      await until(() => conn.closed);
    }
  });

  it('a refused key arrives as a message after the socket opened: stt-auth, and both connections end', async () => {
    server.onText = (conn) => {
      conn.ws.send(JSON.stringify({ tokens: [], error_code: 401, error_type: 'unauthenticated', error_message: 'Incorrect API key provided.' }));
      conn.ws.close();
    };
    const h = harness(sonioxConnector());
    const err = await startError(h.provider, TWO);
    expect(err.code).toBe('stt-auth');
    expect(err.message).not.toContain(SECRET);
    await until(() => server.connections.length === 2 && server.connections.every((c) => c.closed));
    expect(sonioxError({ error_code: 402, error_type: 'organization_balance_exhausted' })).toBeInstanceOf(SttFatalError);
    expect(sonioxError({ error_code: 503, error_type: 'service_unavailable' })).not.toBeInstanceOf(SttFatalError);
    expect(sonioxError({ error_code: 401 })).toBeInstanceOf(SttAuthError);
  });

  it('when one channel’s connection drops, both are replaced and each channel’s audio is replayed to its own', async () => {
    sonioxServer();
    const h = harness(sonioxConnector());
    await h.provider.start(TWO);
    pushMs(h.provider, 40, 0);
    pushMs(h.provider, 40, 1);
    await until(() => server.connections.every((c) => c.chunks.length === 2));
    const first = [...server.connections];
    server.forChannel(1).ws.terminate();
    await until(() => h.statuses.join() === 'reconnecting,connected');
    await until(() => first.every((c) => c.closed));
    expect(server.connections).toHaveLength(4);
    const replaced = server.connections.slice(2);
    await until(() => replaced.every((c) => c.chunks.length === 2));
    expect(replaced.map((c) => c.channel()).sort()).toEqual([0, 1]);
    for (const conn of replaced) expect(conn.chunks.every((c) => c.equals(frame(conn.channel() + 1)))).toBe(true);
    await h.provider.stop();
  });

  it('running out of credit mid-session ends the session instead of reconnecting forever', async () => {
    sonioxServer();
    const h = harness(sonioxConnector());
    await h.provider.start(OPTS);
    const conn = server.connections[0]!;
    conn.ws.send(JSON.stringify({ tokens: [], error_code: 402, error_type: 'organization_balance_exhausted', error_message: 'Add credits.' }));
    await until(() => h.errors.length === 1);
    expect(h.errors[0]!.code).toBe('stt-failed');
    expect(h.errors[0]!.message).toContain('organization_balance_exhausted');
    await new Promise((r) => setTimeout(r, 60));
    expect(server.connections).toHaveLength(1);
  });
});

/* -------------------------------------------------------------- AssemblyAI */

const aaiWord = (text: string, start: number, speaker?: string) => ({ text, start, end: start + 200, confidence: 0.9, word_is_final: true, ...(speaker ? { speaker } : {}) });
const turn = (o: { order: number; text: string; end?: boolean; formatted?: boolean; speaker?: string; words?: unknown[]; language?: string }) =>
  JSON.stringify({
    type: 'Turn',
    turn_order: o.order,
    turn_is_formatted: o.formatted ?? o.end ?? false,
    end_of_turn: o.end ?? false,
    transcript: o.text,
    words: o.words ?? o.text.split(' ').map((t, i) => aaiWord(t, 1000 + i * 250, o.speaker)),
    ...(o.speaker ? { speaker_label: o.speaker } : {}),
    ...(o.language ? { language_code: o.language } : {}),
  });
const assemblyConnector = (): SttConnector => perChannelConnector(() => createAssemblyAiConnector({ apiKey: SECRET, url: server.url }));
/** Plays AssemblyAI: `Begin` on connect; `Termination` and a normal close after `Terminate`. */
function assemblyServer(): void {
  server.onConnection = (conn) => conn.ws.send(JSON.stringify({ type: 'Begin', id: 'sess', expires_at: 0, configuration: { model: 'assemblyai-stt-3-7-realtime' } }));
  server.onText = (conn, text) => {
    if (json(text).type !== 'Terminate') return;
    conn.ws.send(JSON.stringify({ type: 'Termination', audio_duration_seconds: 1, session_duration_seconds: 1 }));
    conn.ws.close(1000);
  };
}
const terminated = (conn: Conn): boolean => types(conn, 'type').includes('Terminate');

describe('AssemblyAI adapter', () => {
  it('asks for the notetaker model with speaker labels; the key is never in the URL', () => {
    const q = new URL(assemblyaiUrl('wss://x/v3/ws', { channels: 1, language: 'zh-Hans', keyterms: ['Kubernetes', 'x'.repeat(51), ' '] })).searchParams;
    expect(Object.fromEntries(q)).toEqual({
      sample_rate: '16000',
      encoding: 'pcm_s16le',
      speech_model: 'assemblyai-stt-3-7-realtime',
      speaker_labels: 'true',
      language_codes: '["zh"]',
      // Terms over 50 characters are ignored by the service.
      keyterms_prompt: '["Kubernetes"]',
    });
    const auto = new URL(assemblyaiUrl('wss://x/v3/ws', { channels: 1, language: 'auto', keyterms: [] })).searchParams;
    expect(auto.get('language_detection')).toBe('true');
    expect(auto.has('language_codes')).toBe(false);
    const many = Array.from({ length: 150 }, (_, i) => `term${i}`);
    expect(JSON.parse(new URL(assemblyaiUrl('wss://x', { channels: 1, language: 'en', keyterms: many })).searchParams.get('keyterms_prompt')!)).toHaveLength(100);
  });

  it('parses a turn: word speakers, placeholder labels, language, millisecond times', () => {
    const seg = parseAssemblyaiTurn(
      JSON.parse(turn({ order: 3, text: 'Okay. Sure thing.', end: true, speaker: 'A', language: 'en', words: [aaiWord('Okay.', 1000, 'B'), aaiWord('Sure', 1400, 'PENDING'), aaiWord('thing.', 1700)] })),
      'auto',
    )!;
    expect(seg).toMatchObject({ channel: 0, isFinal: true, speaker: 'A', language: 'en', text: 'Okay. Sure thing.', startMs: 1000, endMs: 1900 });
    // A word's own label wins; a placeholder or a missing one falls back to the turn's.
    expect(seg.words.map((w) => w.speaker)).toEqual(['B', 'A', 'A']);
    // Short turns carry a placeholder (spelled two ways in the documentation): no speaker yet.
    for (const placeholder of ['PENDING', 'UNKNOWN']) {
      const short = parseAssemblyaiTurn(JSON.parse(turn({ order: 4, text: 'Yes', speaker: placeholder })), 'en')!;
      expect(short).toMatchObject({ isFinal: false, speaker: null, language: 'en' });
      expect(short.words[0]!.speaker).toBeUndefined();
    }
    expect(parseAssemblyaiTurn(JSON.parse(turn({ order: 5, text: '', words: [] })), 'en')).toBeNull();
    expect(parseAssemblyaiTurn({ type: 'Begin' }, 'en')).toBeNull();
  });

  it('two channels: a session each, audio in 60 ms chunks, turns tagged with their channel, and both terminated on stop', async () => {
    assemblyServer();
    const h = harness(assemblyConnector());
    await h.provider.start(TWO);
    expect(server.connections).toHaveLength(2);
    for (const conn of server.connections) {
      // The raw key, without "Bearer".
      expect(conn.auth).toBe(SECRET);
      expect(conn.url).toContain('speaker_labels=true');
      expect(conn.url).not.toContain(SECRET);
    }
    pushMs(h.provider, 140, 0);
    pushMs(h.provider, 60, 1);
    await until(() => server.connections.every((c) => c.chunks.length > 0));
    const mic = server.forChannel(0);
    const system = server.forChannel(1);
    await until(() => mic.chunks.length === 2 && system.chunks.length === 1);
    // Three 20 ms frames per message (20 ms is the minimum allowed, 50-100 ms recommended).
    expect([...mic.chunks, ...system.chunks].map((c) => c.length)).toEqual([1920, 1920, 1920]);

    system.ws.send(turn({ order: 0, text: 'so the plan', speaker: 'A' }));
    system.ws.send(turn({ order: 0, text: 'So the plan is simple.', end: true, speaker: 'A' }));
    system.ws.send(turn({ order: 0, text: 'So the plan is simple!!', end: true, speaker: 'B' })); // a repeat never changes a finished turn
    system.ws.send(turn({ order: 1, text: 'I agree.', end: true, speaker: 'B' }));
    mic.ws.send(turn({ order: 0, text: 'Right.', end: true, speaker: 'A' }));
    await until(() => h.finals().length === 3);
    expect(h.partials().map((s) => [s.channel, s.text])).toEqual([[1, 'so the plan']]);
    expect(h.finals().map((s) => [s.channel, s.speaker, s.text])).toEqual([
      [1, 'A', 'So the plan is simple.'],
      [1, 'B', 'I agree.'],
      [0, 'A', 'Right.'],
    ]);

    await h.provider.stop();
    for (const conn of [mic, system]) {
      // The 20 ms left over on the microphone channel is sent before the session is terminated.
      expect(terminated(conn)).toBe(true);
      await until(() => conn.closed);
    }
    expect(mic.chunks.map((c) => c.length)).toEqual([1920, 1920, 640]);
  });

  it('uses the formatted end of a turn when there is one, and the unformatted one when there is not', async () => {
    assemblyServer();
    const h = harness(createAssemblyAiConnector({ apiKey: SECRET, url: server.url }));
    await h.provider.start(OPTS);
    const conn = server.connections[0]!;
    conn.ws.send(turn({ order: 0, text: 'hello there', end: true, formatted: false, speaker: 'A' }));
    conn.ws.send(turn({ order: 0, text: 'Hello there.', end: true, formatted: true, speaker: 'A' }));
    // No formatted version of this one ever arrives; the next turn settles it.
    conn.ws.send(turn({ order: 1, text: 'second turn', end: true, formatted: false, speaker: 'B' }));
    conn.ws.send(turn({ order: 2, text: 'third', speaker: 'A' }));
    await until(() => h.finals().length === 2);
    expect(h.finals().map((s) => s.text)).toEqual(['Hello there.', 'second turn']);
    // And the last one is settled when the session ends.
    conn.ws.send(turn({ order: 2, text: 'third turn', end: true, formatted: false, speaker: 'A' }));
    await until(() => h.partials().some((s) => s.text === 'third turn'));
    await h.provider.stop();
    expect(h.finals().map((s) => s.text)).toEqual(['Hello there.', 'second turn', 'third turn']);
  });

  it('a refused key (close code 1008 before the session begins) is stt-auth', async () => {
    server.onConnection = (conn) => conn.ws.close(1008, 'Unauthorized Connection: Invalid API key');
    const h = harness(assemblyConnector());
    const err = await startError(h.provider, TWO);
    expect(err.code).toBe('stt-auth');
    expect(err.message).not.toContain(SECRET);
    expect(assemblyaiCloseError(1008, 'Missing Authorization header')).toBeInstanceOf(SttAuthError);
    expect(assemblyaiCloseError(1008, 'Insufficient funds')).toBeInstanceOf(SttFatalError);
    // A rate limit and a server fault are worth another attempt.
    expect(assemblyaiCloseError(1008, 'Too many concurrent sessions')).not.toBeInstanceOf(SttFatalError);
    expect(assemblyaiCloseError(3005, 'Session Cancelled')).not.toBeInstanceOf(SttFatalError);
  });

  it('never leaves a session open (it is billed by connection time): half-open pairs and dropped pairs are terminated', async () => {
    // The second channel's handshake fails: the first channel's session must not stay open.
    assemblyServer();
    server.reject = [0, 500];
    const failed = harness(assemblyConnector());
    expect((await startError(failed.provider, TWO)).code).toBe('stt-failed');
    await until(() => server.connections.length === 1 && server.connections[0]!.closed);
    expect(terminated(server.connections[0]!)).toBe(true);

    // Mid-session, one channel's session drops: the other is terminated before both are replaced.
    const h = harness(assemblyConnector());
    await h.provider.start(TWO);
    const pair = server.connections.slice(1);
    expect(pair).toHaveLength(2);
    pair[0]!.ws.close(3005, 'Session Cancelled: An error occurred');
    await until(() => h.statuses.join() === 'reconnecting,connected');
    await until(() => pair[1]!.closed);
    expect(terminated(pair[1]!)).toBe(true);
    expect(server.connections).toHaveLength(5);
    await h.provider.stop();
    for (const conn of server.connections.slice(3)) expect(terminated(conn)).toBe(true);
    await until(() => server.connections.every((c) => c.closed));
  });
});

/* ------------------------------------------------------- per-word speaker log */

describe('segment debug log', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'nt-seglog-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('records every segment with the speaker id the provider gave each word', () => {
    const target = join(dir, 'audio', 'm1');
    const log = new SegmentLog(target);
    log.write({
      channel: 1, speaker: '0', language: 'en', text: 'Hello there. Hi.', isFinal: true, startMs: 1200, endMs: 3000,
      words: [{ text: 'Hello', start: 1200, end: 1500, speaker: '0' }, { text: 'there.', start: 1600, end: 2000, speaker: '0' }, { text: 'Hi.', start: 2600, end: 3000 }],
    });
    log.write({ channel: 0, speaker: null, language: 'en', text: 'So', isFinal: false, startMs: 5000, endMs: 5200, words: [] });
    expect(existsSync(join(target, 'stt-segments.jsonl'))).toBe(false); // batched, not one write per segment
    log.close();
    const lines = readFileSync(join(target, 'stt-segments.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toEqual([
      { ch: 1, final: true, speaker: '0', lang: 'en', startMs: 1200, endMs: 3000, text: 'Hello there. Hi.', words: [['Hello', 1200, 1500, '0'], ['there.', 1600, 2000, '0'], ['Hi.', 2600, 3000, null]] },
      { ch: 0, final: false, speaker: null, lang: 'en', startMs: 5000, endMs: 5200, text: 'So', words: [] },
    ]);
  });

  it('never throws when the directory cannot be written', () => {
    const log = new SegmentLog(join('/dev/null', 'nope'));
    expect(() => {
      log.write({ channel: 0, speaker: null, language: 'en', text: 'x', isFinal: true, startMs: 0, endMs: 1, words: [] });
      log.close();
    }).not.toThrow();
  });
});
