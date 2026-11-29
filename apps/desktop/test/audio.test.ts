import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FRAME_BYTES,
  FileAudioSource,
  HelperAudioSource,
  LevelMeter,
  ProtocolError,
  RawAudioWriter,
  StreamDecoder,
  encodeEvent,
  encodeFrame,
  encodeWav,
  helperArgs,
  parseWav,
  wavHeader,
  type DecodedItem,
} from '../src/main/audio';
import { PipelineError, type AudioFrame, type AudioSourceEvent } from '../src/main/session';

const FAKE_HELPER = join(import.meta.dirname, 'fixtures/fake-helper.mjs');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nt-audio-test-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function tone(frames: number, value: number): Buffer {
  const buf = Buffer.alloc(frames * FRAME_BYTES);
  for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(value, i);
  return buf;
}

/** A realistic stream: started event, interleaved audio of two channels, an event in the middle, stopped. */
function sampleStream(): { bytes: Buffer; audioFrames: number } {
  const parts: Buffer[] = [encodeEvent(0, { event: 'started', mode: 'online', channels: 2 })];
  let audioFrames = 0;
  for (let i = 0; i < 40; i++) {
    parts.push(encodeFrame(0, i * 20, tone(1, i + 1)));
    parts.push(encodeFrame(1, i * 20 + 7, tone(1, -(i + 1))));
    audioFrames += 2;
    if (i === 17) parts.push(encodeEvent(i * 20, { event: 'device-changed', kind: 'input', device: 'AirPods (测试)' }));
  }
  parts.push(encodeFrame(7, 123, Buffer.from('unknown channel')));
  parts.push(encodeEvent(800, { event: 'stopped' }));
  return { bytes: Buffer.concat(parts), audioFrames };
}

function decodeIn(bytes: Buffer, sizes: (offset: number) => number): DecodedItem[] {
  const decoder = new StreamDecoder();
  const out: DecodedItem[] = [];
  for (let off = 0; off < bytes.length; ) {
    const n = Math.max(1, sizes(off));
    out.push(...decoder.push(bytes.subarray(off, off + n)));
    off += n;
  }
  expect(decoder.bufferedBytes).toBe(0);
  return out;
}

describe('stream protocol decoder', () => {
  const { bytes, audioFrames } = sampleStream();
  const whole = decodeIn(bytes, () => bytes.length);

  it('decodes audio frames and events, and skips unknown channels', () => {
    const audio = whole.filter((i) => i.kind === 'audio');
    const events = whole.filter((i) => i.kind === 'event');
    expect(audio).toHaveLength(audioFrames);
    expect(events.map((e) => e.event.event)).toEqual(['started', 'device-changed', 'stopped']);
    expect(events[1]!.event.device).toBe('AirPods (测试)');
    const first = audio[0]!.frame;
    expect(first).toMatchObject({ channel: 0, timestampMs: 0 });
    expect(first.pcm).toHaveLength(640);
    expect(first.pcm.readInt16LE(0)).toBe(1);
    expect(audio[1]!.frame).toMatchObject({ channel: 1, timestampMs: 7 });
    expect(audio[1]!.frame.pcm.readInt16LE(638)).toBe(-1);
  });

  it.each([
    ['one byte at a time', () => 1],
    ['11 bytes (never a whole header)', () => 11],
    ['13 bytes (header plus one byte)', () => 13],
    ['651 bytes (one byte short of a frame)', () => 651],
    ['1000 bytes', () => 1000],
    ['irregular sizes', (off: number) => 1 + ((off * 7919) % 1500)],
  ])('gives the same result when the stream arrives in chunks of %s', (_name, sizes) => {
    expect(decodeIn(bytes, sizes)).toEqual(whole);
  });

  it('holds an incomplete frame until the rest arrives', () => {
    const decoder = new StreamDecoder();
    const frame = encodeFrame(0, 40, tone(1, 5));
    expect(decoder.push(frame.subarray(0, 5))).toEqual([]);
    expect(decoder.push(frame.subarray(5, 300))).toEqual([]);
    expect(decoder.bufferedBytes).toBe(300);
    const out = decoder.push(frame.subarray(300));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'audio', frame: { channel: 0, timestampMs: 40 } });
  });

  it('does not alias the chunk it was given', () => {
    const decoder = new StreamDecoder();
    const chunk = Buffer.from(encodeFrame(0, 0, tone(1, 9)));
    const [item] = decoder.push(chunk);
    chunk.fill(0);
    expect(item?.kind === 'audio' && item.frame.pcm.readInt16LE(0)).toBe(9);
  });

  it('rejects a corrupt stream and survives a malformed event', () => {
    expect(() => new StreamDecoder().push(Buffer.from('XX_not_a_frame__'))).toThrow(ProtocolError);
    const badVersion = encodeFrame(0, 0, tone(1, 1));
    badVersion[2] = 9;
    expect(() => new StreamDecoder().push(badVersion)).toThrow('version');
    const huge = encodeFrame(0, 0, Buffer.alloc(0));
    huge.writeUInt32LE(0x7fffffff, 8);
    expect(() => new StreamDecoder().push(huge)).toThrow('payload length');
    const items = new StreamDecoder().push(Buffer.concat([encodeFrame(255, 0, Buffer.from('{not json')), encodeFrame(0, 0, tone(1, 1))]));
    expect(items.map((i) => i.kind)).toEqual(['audio']);
  });
});

/* ------------------------------------------------------------ helper client */

function helperSource(behaviour: string, killAfterMs = 2000): HelperAudioSource {
  return new HelperAudioSource({
    binary: () => FAKE_HELPER,
    spawn: (command, args) =>
      spawn(process.execPath, [command, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, FAKE_HELPER: behaviour },
      }),
    killAfterMs,
    levelLogMs: 0,
  });
}

const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe('HelperAudioSource', () => {
  it('maps the scenario to the helper mode', () => {
    expect(helperArgs('online')).toEqual(['stream', '--mode', 'online']);
    expect(helperArgs('room')).toEqual(['stream', '--mode', 'room']);
    expect(helperArgs('hybrid')).toEqual(['stream', '--mode', 'hybrid']);
  });

  it('starts, delivers aligned gap-free frames and events, and stops cleanly', async () => {
    const source = helperSource('ok');
    const frames: AudioFrame[] = [];
    const events: AudioSourceEvent[] = [];
    const errors: PipelineError[] = [];
    source.onFrame((f) => frames.push(f));
    source.onEvent((e) => events.push(e));
    source.onError((e) => errors.push(e));
    await source.start({ scenario: 'online' });
    expect(events[0]).toMatchObject({ event: 'started', mode: 'online', channels: 2 });
    await until(() => frames.filter((f) => f.channel === 1).length >= 10);
    await source.stop();
    await source.stop();

    expect(errors).toEqual([]);
    expect(events.at(-1)).toEqual({ event: 'stopped' });
    for (const channel of [0, 1]) {
      const mine = frames.filter((f) => f.channel === channel);
      // Each channel starts at 0 and advances by exactly 20 ms.
      expect(mine.map((f) => f.timestampMs)).toEqual(mine.map((_, i) => i * 20));
      expect(mine.every((f) => f.pcm.length === 640)).toBe(true);
    }
    // The system channel began 60 ms late: three frames of silence were inserted before its audio.
    const system = frames.filter((f) => f.channel === 1);
    expect(system.slice(0, 4).map((f) => f.pcm.readInt16LE(0))).toEqual([0, 0, 0, 2000]);
    expect(frames.find((f) => f.channel === 0)!.pcm.readInt16LE(0)).toBe(1000);
  });

  it('captures only the microphone in room mode', async () => {
    const source = helperSource('ok');
    const channels = new Set<number>();
    source.onFrame((f) => channels.add(f.channel));
    await source.start({ scenario: 'room' });
    await until(() => channels.size > 0);
    await source.stop();
    expect([...channels]).toEqual([0]);
  });

  it.each([
    ['exit10', 'mic-permission'],
    ['exit11', 'system-audio-permission'],
  ])('rejects start with a permission error when the helper exits (%s)', async (behaviour, code) => {
    const source = helperSource(behaviour);
    const err = await source.start({ scenario: 'online' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect((err as PipelineError).code).toBe(code);
    // One short sentence; what the helper printed stays in the app log.
    expect((err as PipelineError).message).toMatch(/^[^.|]+ permission is missing\.$/);
    await source.stop();
  });

  it('reports the helper dying after a successful start', async () => {
    const source = helperSource('die');
    const errors: PipelineError[] = [];
    source.onError((e) => errors.push(e));
    await source.start({ scenario: 'online' });
    await until(() => errors.length > 0);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.code).toBe('audio-failed');
    // A short sentence for the user: no exit code, no helper log.
    expect(errors[0]!.message).toBe('Audio capture stopped unexpectedly.');
    await source.stop();
  });

  it('reports a corrupt stream once and takes the helper down', async () => {
    const source = helperSource('corrupt');
    const errors: PipelineError[] = [];
    source.onError((e) => errors.push(e));
    await source.start({ scenario: 'online' });
    await until(() => errors.length > 0);
    await source.stop();
    expect(errors.map((e) => e.code)).toEqual(['audio-failed']);
    expect(errors[0]!.message).toBe('Audio capture stopped because of an internal error.');
  });

  it('can be stopped before capture started, even if the helper ignores SIGTERM', async () => {
    const source = helperSource('deaf', 100);
    const errors: PipelineError[] = [];
    source.onError((e) => errors.push(e));
    const starting = source.start({ scenario: 'online' }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 150));
    await source.stop();
    const err = await starting;
    expect(err).toBeInstanceOf(PipelineError);
    expect((err as PipelineError).message).toContain('stopped before it started');
    expect(errors).toEqual([]);
  });

  it('fails clearly when the helper was not built or cannot run', async () => {
    const missing = new HelperAudioSource({ binary: () => null });
    await expect(missing.start({ scenario: 'online' })).rejects.toMatchObject({ code: 'audio-failed' });
    await expect(missing.start({ scenario: 'online' })).rejects.toThrow('build:helper');
    const broken = new HelperAudioSource({ binary: () => join(dir, 'no-such-binary'), levelLogMs: 0 });
    await expect(broken.start({ scenario: 'online' })).rejects.toMatchObject({ code: 'audio-failed' });
    await broken.stop();
  });

  it('meters levels without keeping audio', () => {
    const meter = new LevelMeter();
    meter.add({ channel: 0, pcm: tone(1, 16384) });
    meter.add({ channel: 1, pcm: tone(1, 0) });
    expect(meter.report()).toBe('ch0 1 frames, -6 dBFS peak; ch1 1 frames, silent');
    expect(meter.report()).toBe('ch0 0 frames, silent; ch1 0 frames, silent');
  });
});

/* ------------------------------------------------------------- raw audio */

describe('RawAudioWriter', () => {
  it('writes valid ch0.wav and ch1.wav with finalized headers', () => {
    const out = join(dir, 'audio', 'meeting-1');
    const writer = new RawAudioWriter(out);
    for (let i = 0; i < 130; i++) {
      writer.write({ channel: 0, pcm: tone(1, 100 + i) });
      if (i < 100) writer.write({ channel: 1, pcm: tone(1, -100 - i) });
    }
    writer.write({ channel: 7, pcm: tone(1, 1) });
    writer.close();
    writer.close();
    writer.write({ channel: 0, pcm: tone(1, 1) });

    for (const [file, frames, firstSample] of [['ch0.wav', 130, 100], ['ch1.wav', 100, -100]] as const) {
      const buf = readFileSync(join(out, file));
      expect(buf.length).toBe(44 + frames * FRAME_BYTES);
      // Header fields say exactly what is in the file.
      expect(buf.readUInt32LE(4)).toBe(buf.length - 8);
      expect(buf.readUInt32LE(40)).toBe(frames * FRAME_BYTES);
      const wav = parseWav(buf);
      expect(wav.info).toEqual({ format: 1, channels: 1, sampleRate: 16000, bitsPerSample: 16 });
      expect(wav.data.readInt16LE(0)).toBe(firstSample);
      expect(wav.data.readInt16LE(wav.data.length - 2)).toBe(firstSample < 0 ? -199 : 229);
    }
    expect(existsSync(join(out, 'ch7.wav'))).toBe(false);
  });

  it('creates nothing until a frame arrives, and only the channels that have audio', () => {
    const out = join(dir, 'none');
    const writer = new RawAudioWriter(out);
    expect(existsSync(out)).toBe(false);
    writer.close();
    expect(existsSync(out)).toBe(false);
    const room = new RawAudioWriter(out);
    room.write({ channel: 0, pcm: tone(1, 3) });
    room.close();
    expect(existsSync(join(out, 'ch0.wav'))).toBe(true);
    expect(existsSync(join(out, 'ch1.wav'))).toBe(false);
  });

  it('leaves a valid file on disk if the app dies mid-session', () => {
    const out = join(dir, 'crash');
    const writer = new RawAudioWriter(out, { syncEveryMs: 200 });
    // 0.5 s written, never closed: what is on disk now is what a crash leaves behind.
    for (let i = 0; i < 25; i++) writer.write({ channel: 0, pcm: tone(1, 7) });
    const buf = readFileSync(join(out, 'ch0.wav'));
    const declared = buf.readUInt32LE(40);
    // Synced every 200 ms: at most 200 ms (10 frames) is missing, and the header matches the file.
    expect(declared).toBeGreaterThanOrEqual(15 * FRAME_BYTES);
    expect(buf.length).toBe(44 + declared);
    expect(buf.readUInt32LE(4)).toBe(36 + declared);
    expect(parseWav(buf).data.length).toBe(declared);
    writer.close();
    expect(parseWav(readFileSync(join(out, 'ch0.wav'))).data.length).toBe(25 * FRAME_BYTES);
  });

  it('never throws into the audio path when the disk fails', () => {
    writeFileSync(join(dir, 'blocker'), 'a file where the directory should be');
    const writer = new RawAudioWriter(join(dir, 'blocker', 'sub'));
    expect(() => writer.write({ channel: 0, pcm: tone(1, 1) })).not.toThrow();
    expect(() => writer.write({ channel: 0, pcm: tone(1, 1) })).not.toThrow();
    expect(() => writer.close()).not.toThrow();
  });

  it('reads back a header that was never finalized', () => {
    const streamed = Buffer.concat([wavHeader(0), tone(3, 4)]);
    expect(parseWav(streamed).data.length).toBe(3 * FRAME_BYTES);
  });
});

/* ------------------------------------------------------------ file source */

async function playFile(path: string, scenario: 'online' | 'room' | 'hybrid', options: object = {}): Promise<AudioFrame[]> {
  const source = new FileAudioSource({ path, speed: Infinity, ...options });
  const frames: AudioFrame[] = [];
  source.onFrame((f) => frames.push(f));
  await source.start({ scenario });
  await source.finished;
  await source.stop();
  return frames;
}

describe('FileAudioSource', () => {
  it('plays ch0.wav and ch1.wav as two aligned channels, padding the shorter one', async () => {
    const rec = join(dir, 'rec');
    mkdirSync(rec);
    writeFileSync(join(rec, 'ch0.wav'), encodeWav(tone(10, 11)));
    writeFileSync(join(rec, 'ch1.wav'), encodeWav(Buffer.concat([tone(6, 22), Buffer.alloc(100, 1)])));
    const frames = await playFile(rec, 'online');
    const ch0 = frames.filter((f) => f.channel === 0);
    const ch1 = frames.filter((f) => f.channel === 1);
    expect(ch0).toHaveLength(10);
    expect(ch1).toHaveLength(10);
    expect(ch0.map((f) => f.timestampMs)).toEqual(ch0.map((_, i) => i * 20));
    expect(frames.every((f) => f.pcm.length === FRAME_BYTES)).toBe(true);
    expect(ch1[5]!.pcm.readInt16LE(0)).toBe(22);
    expect(ch1[9]!.pcm.readInt16LE(0)).toBe(0);
    // Channels alternate frame by frame, like live capture.
    expect(frames.slice(0, 4).map((f) => f.channel)).toEqual([0, 1, 0, 1]);
  });

  it('plays only the microphone in room mode', async () => {
    const rec = join(dir, 'rec');
    mkdirSync(rec);
    writeFileSync(join(rec, 'ch0.wav'), encodeWav(tone(3, 11)));
    writeFileSync(join(rec, 'ch1.wav'), encodeWav(tone(3, 22)));
    const frames = await playFile(rec, 'room');
    expect(frames.map((f) => f.channel)).toEqual([0, 0, 0]);
  });

  it('puts a single mono file on system audio (online) or the microphone (room)', async () => {
    const file = join(dir, 'one.wav');
    writeFileSync(file, encodeWav(tone(2, 33)));
    const online = await playFile(file, 'online');
    expect(online.filter((f) => f.channel === 1).every((f) => f.pcm.readInt16LE(0) === 33)).toBe(true);
    expect(online.filter((f) => f.channel === 0).every((f) => f.pcm.readInt16LE(0) === 0)).toBe(true);
    const room = await playFile(file, 'room');
    expect(room.map((f) => f.pcm.readInt16LE(0))).toEqual([33, 33]);
    const forced = await playFile(file, 'hybrid', { monoChannel: 0 });
    expect(forced.find((f) => f.channel === 0)!.pcm.readInt16LE(0)).toBe(33);
  });

  it('splits a stereo file into its two channels', async () => {
    const stereo = Buffer.alloc(FRAME_BYTES * 2);
    for (let i = 0; i < stereo.length; i += 4) {
      stereo.writeInt16LE(5, i);
      stereo.writeInt16LE(-5, i + 2);
    }
    const file = join(dir, 'stereo.wav');
    writeFileSync(file, encodeWav(stereo, 2));
    const frames = await playFile(file, 'online');
    expect(frames.map((f) => [f.channel, f.pcm.readInt16LE(0)])).toEqual([[0, 5], [1, -5]]);
  });

  it('paces frames in real time and stops on request', async () => {
    const file = join(dir, 'long.wav');
    writeFileSync(file, encodeWav(tone(500, 1)));
    const source = new FileAudioSource({ path: file, speed: 1 });
    let count = 0;
    source.onFrame((f) => {
      if (f.channel === 0) count++;
    });
    await source.start({ scenario: 'room' });
    await new Promise((r) => setTimeout(r, 200));
    await source.stop();
    const atStop = count;
    // 200 ms of wall time is about 10 frames; never the whole 10 s file.
    expect(atStop).toBeGreaterThanOrEqual(5);
    expect(atStop).toBeLessThanOrEqual(20);
    await new Promise((r) => setTimeout(r, 60));
    expect(count).toBe(atStop);
  });

  it('continues with silence after the recording when asked to', async () => {
    const file = join(dir, 'short.wav');
    writeFileSync(file, encodeWav(tone(2, 9)));
    const source = new FileAudioSource({ path: file, speed: Infinity, atEnd: 'silence' });
    const frames: AudioFrame[] = [];
    source.onFrame((f) => frames.push(f));
    await source.start({ scenario: 'room' });
    await source.finished;
    await new Promise((r) => setTimeout(r, 120));
    await source.stop();
    expect(frames.length).toBeGreaterThan(3);
    expect(frames.slice(2).every((f) => f.pcm.readInt16LE(0) === 0)).toBe(true);
    expect(frames.map((f) => f.timestampMs)).toEqual(frames.map((_, i) => i * 20));
  });

  it('rejects missing files and unsupported formats with audio-failed', async () => {
    await expect(new FileAudioSource({ path: join(dir, 'nope') }).start({ scenario: 'online' })).rejects.toMatchObject({ code: 'audio-failed' });
    const wrong = join(dir, 'wrong.wav');
    writeFileSync(wrong, encodeWav(tone(1, 1), 1, 44100));
    await expect(new FileAudioSource({ path: wrong }).start({ scenario: 'online' })).rejects.toThrow('16 kHz');
    mkdirSync(join(dir, 'empty'));
    await expect(new FileAudioSource({ path: join(dir, 'empty') }).start({ scenario: 'online' })).rejects.toThrow('ch0.wav');
  });
});
