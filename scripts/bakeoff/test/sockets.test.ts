import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { DeepgramProvider } from '../src/providers/deepgram.ts';
import { SpeechmaticsProvider } from '../src/providers/speechmatics.ts';
import { AssemblyAiProvider } from '../src/providers/assemblyai.ts';
import { SonioxProvider } from '../src/providers/soniox.ts';
import { ElevenLabsProvider } from '../src/providers/elevenlabs.ts';
import { PerChannelProvider } from '../src/providers/perChannel.ts';
import type { SttSegment } from '../src/stt/types.ts';

/**
 * Adapters are exercised against a local WebSocket server that speaks each
 * provider's documented protocol. No traffic leaves the machine.
 */
type Conn = { ws: WebSocket; req: IncomingMessage; text: any[]; binary: Buffer[] };

async function fakeServer(onConn: (c: Conn) => void): Promise<{ url: string; conns: Conn[]; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  const conns: Conn[] = [];
  wss.on('connection', (ws, req) => {
    const c: Conn = { ws, req, text: [], binary: [] };
    conns.push(c);
    onConn(c);
  });
  const { port } = wss.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/x`,
    conns,
    close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }),
  };
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const frame = (fill: number) => Buffer.alloc(640, fill);
const collect = (p: { on(e: 'partial' | 'final', cb: (s: SttSegment) => void): void }) => {
  const got: SttSegment[] = [];
  p.on('partial', (s) => got.push(s));
  p.on('final', (s) => got.push(s));
  return got;
};

test('deepgram: token auth header, interleaved stereo, CloseStream', async () => {
  const srv = await fakeServer((c) => {
    c.ws.on('message', (data, isBinary) => {
      if (isBinary) {
        c.binary.push(data as Buffer);
        if (c.binary.length === 1) {
          c.ws.send(JSON.stringify({ type: 'Results', channel_index: [1, 2], is_final: true, channel: { alternatives: [{ transcript: 'hi', words: [{ word: 'hi', start: 0.1, end: 0.3, speaker: 0 }] }] } }));
        }
      } else {
        const msg = JSON.parse(data.toString());
        c.text.push(msg);
        if (msg.type === 'CloseStream') c.ws.close(1000);
      }
    });
  });
  const p = new DeepgramProvider({ apiKey: 'k-test', url: srv.url });
  const got = collect(p);
  await p.start({ channels: 2, language: 'en', keyterms: ['Priya'] });
  p.pushAudio(0, frame(1));
  p.pushAudio(1, frame(2));
  await tick();
  await p.stop();
  const c = srv.conns[0]!;
  assert.equal(c.req.headers.authorization, 'Token k-test');
  assert.match(c.req.url!, /multichannel=true/);
  assert.equal(c.binary.length, 1);
  assert.equal(c.binary[0]!.length, 1280);
  assert.deepEqual([...c.binary[0]!.subarray(0, 4)], [1, 1, 2, 2]);
  assert.deepEqual(c.text, [{ type: 'CloseStream' }]);
  assert.deepEqual(got.map((s) => [s.channel, s.isFinal, s.text]), [[1, true, 'hi']]);
  await srv.close();
});

test('handshake rejection reports the HTTP status and never the key', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', verifyClient: (_info, cb) => cb(false, 401, 'Unauthorized') });
  await new Promise((r) => wss.once('listening', r));
  const p = new DeepgramProvider({ apiKey: 'super-secret-key', url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}` });
  await assert.rejects(p.start({ channels: 1, language: 'en', keyterms: [] }), (err: Error) => {
    assert.match(err.message, /HTTP 401.*check the API key/);
    assert.doesNotMatch(err.message, /super-secret-key/);
    return true;
  });
  await new Promise((r) => wss.close(r));
});

test('speechmatics: StartRecognition handshake, channel audio and EndOfStream', async () => {
  const srv = await fakeServer((c) => {
    c.ws.on('message', (data, isBinary) => {
      if (isBinary) return void c.binary.push(data as Buffer);
      const msg = JSON.parse(data.toString());
      c.text.push(msg);
      if (msg.message === 'StartRecognition') c.ws.send(JSON.stringify({ message: 'RecognitionStarted', id: 'x' }));
      if (msg.message === 'AddChannelAudio') {
        c.ws.send(JSON.stringify({ message: 'ChannelAudioAdded', seq_no: 1, channel: msg.channel }));
        if (msg.channel === 'ch1') {
          c.ws.send(JSON.stringify({ message: 'AddTranscript', channel: 'ch1', results: [{ type: 'word', start_time: 0, end_time: 0.2, alternatives: [{ content: 'yes', speaker: 'S2' }] }] }));
        }
      }
      if (msg.message === 'EndOfStream') c.ws.send(JSON.stringify({ message: 'EndOfTranscript' }));
    });
  });
  const p = new SpeechmaticsProvider({ apiKey: 'k-test', url: srv.url });
  const got = collect(p);
  await p.start({ channels: 2, language: 'en', keyterms: [] });
  p.pushAudio(0, frame(1));
  p.pushAudio(1, frame(2));
  await tick();
  await p.stop();
  const c = srv.conns[0]!;
  assert.equal(c.req.headers.authorization, 'Bearer k-test');
  assert.deepEqual(c.text.map((m) => m.message), ['StartRecognition', 'AddChannelAudio', 'AddChannelAudio', 'EndOfChannel', 'EndOfChannel', 'EndOfStream']);
  assert.equal(Buffer.from(c.text[2].data, 'base64')[0], 2);
  assert.equal(c.text[5].last_seq_no, 2);
  assert.deepEqual(got.map((s) => [s.channel, s.speaker, s.text]), [[1, 'S2', 'yes']]);
  await srv.close();
});

test('speechmatics: an Error before RecognitionStarted fails start()', async () => {
  const srv = await fakeServer((c) => {
    c.ws.on('message', () => c.ws.send(JSON.stringify({ message: 'Error', type: 'not_authorised', reason: 'bad key' })));
  });
  const p = new SpeechmaticsProvider({ apiKey: 'k', url: srv.url });
  p.onError(() => {});
  await assert.rejects(p.start({ channels: 1, language: 'en', keyterms: [] }), /not_authorised/);
  await srv.close();
});

test('assemblyai via PerChannelProvider: one session per channel, 60 ms chunks, Terminate', async () => {
  const srv = await fakeServer((c) => {
    c.ws.send(JSON.stringify({ type: 'Begin', id: 's', configuration: { model: 'assemblyai-stt-3-7-realtime' } }));
    c.ws.on('message', (data, isBinary) => {
      if (isBinary) {
        c.binary.push(data as Buffer);
        const turn = { type: 'Turn', turn_order: 0, end_of_turn: true, transcript: `from ${(data as Buffer)[0]}`, words: [{ text: 'from', start: 0, end: 100 }], speaker_label: 'A' };
        c.ws.send(JSON.stringify(turn));
        c.ws.send(JSON.stringify(turn)); // a repeated final for the same turn must be ignored
      } else {
        c.text.push(JSON.parse(data.toString()));
        c.ws.close(1000);
      }
    });
  });
  const p = new PerChannelProvider(() => new AssemblyAiProvider({ apiKey: 'k-test', url: srv.url }));
  const got = collect(p);
  await p.start({ channels: 2, language: 'en', keyterms: [] });
  for (let i = 0; i < 4; i++) {
    p.pushAudio(0, frame(1));
    p.pushAudio(1, frame(2));
  }
  await tick();
  await p.stop();
  assert.equal(srv.conns.length, 2);
  for (const c of srv.conns) {
    assert.equal(c.req.headers.authorization, 'k-test');
    assert.deepEqual(c.binary.map((b) => b.length), [1920, 640]); // 3 frames, then the remainder at stop
    assert.deepEqual(c.text, [{ type: 'Terminate' }]);
  }
  assert.deepEqual(got.map((s) => [s.channel, s.text]).sort(), [[0, 'from 1'], [1, 'from 2']]);
  await srv.close();
});

test('soniox: bearer header, config first, empty text frame ends the stream', async () => {
  const srv = await fakeServer((c) => {
    c.ws.on('message', (data, isBinary) => {
      if (isBinary) return void c.binary.push(data as Buffer);
      const s = data.toString();
      c.text.push(s);
      if (s === '') {
        c.ws.send(JSON.stringify({ tokens: [{ text: 'Done', start_ms: 0, end_ms: 200, is_final: true, speaker: '1', language: 'en' }] }));
        c.ws.send(JSON.stringify({ tokens: [], finished: true }));
        c.ws.close(1000);
      }
    });
  });
  const p = new SonioxProvider({ apiKey: 'k-test', url: srv.url });
  const got = collect(p);
  await p.start({ channels: 1, language: 'en', keyterms: ['Priya'] });
  p.pushAudio(0, frame(1));
  await tick();
  await p.stop();
  const c = srv.conns[0]!;
  assert.equal(c.req.headers.authorization, 'Bearer k-test');
  assert.equal(JSON.parse(c.text[0]).model, 'stt-rt-v6');
  assert.doesNotMatch(c.text[0], /k-test/);
  assert.equal(c.text[1], '');
  assert.equal(c.binary.length, 1);
  assert.deepEqual(got.filter((s) => s.isFinal).map((s) => s.text), ['Done']);
  await srv.close();
});

test('soniox: an error message after open is surfaced', async () => {
  const srv = await fakeServer((c) => {
    c.ws.on('message', () => c.ws.send(JSON.stringify({ tokens: [], error_code: 401, error_type: 'unauthenticated', error_message: 'Invalid API key' })));
  });
  const p = new SonioxProvider({ apiKey: 'k', url: srv.url });
  const errors: string[] = [];
  p.onError((e) => errors.push(e.message));
  await p.start({ channels: 1, language: 'en', keyterms: [] });
  await tick();
  await p.stop();
  assert.match(errors[0]!, /unauthenticated: Invalid API key/);
  await srv.close();
});

test('elevenlabs: waits for session_started, sends base64 JSON audio, commits on stop', async () => {
  const srv = await fakeServer((c) => {
    c.ws.send(JSON.stringify({ message_type: 'session_started', session_id: 's' }));
    c.ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      c.text.push(msg);
      if (msg.commit) {
        c.ws.send(JSON.stringify({ message_type: 'committed_transcript', segment_index: 0, text: 'Hi.' }));
        c.ws.send(JSON.stringify({ message_type: 'diarized_transcript', segment_index: 0, text: 'Hi.', words: [{ text: 'Hi.', start: 0.1, end: 0.3, type: 'word', speaker_id: 'speaker_0' }] }));
      }
    });
  });
  const p = new ElevenLabsProvider({ apiKey: 'k-test', url: srv.url });
  const got = collect(p);
  await p.start({ channels: 1, language: 'en', keyterms: [] });
  p.pushAudio(0, frame(7));
  await tick();
  await p.stop();
  const c = srv.conns[0]!;
  assert.equal(c.req.headers['xi-api-key'], 'k-test');
  assert.equal(c.text[0].message_type, 'input_audio_chunk');
  assert.equal(Buffer.from(c.text[0].audio_base_64, 'base64').length, 640);
  assert.equal(c.text[1].commit, true);
  assert.deepEqual(got.map((s) => [s.isFinal, s.text, s.speaker, s.startMs]), [[true, 'Hi.', 'speaker_0', 100]]);
  await srv.close();
});
