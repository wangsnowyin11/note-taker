import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  encodeWav,
  FRAME_BYTES,
  frameCount,
  frames,
  loadRecording,
  parseWav,
  readBakeoffWav,
  resolveRecordings,
  WavFormatError,
} from '../src/audio/wav.ts';
import { tempDir, tone, writeTone } from './helpers.ts';

test('frame size is 20 ms of 16 kHz mono 16-bit', () => {
  assert.equal(FRAME_BYTES, 640);
});

test('parseWav round-trips a generated file', () => {
  const samples = tone(250);
  const pcm = parseWav(encodeWav(samples));
  assert.deepEqual(pcm.info, { format: 1, channels: 1, sampleRate: 16000, bitsPerSample: 16 });
  assert.equal(pcm.data.length, samples.length * 2);
  assert.equal(pcm.durationMs, 250);
  assert.equal(pcm.data.readInt16LE(2), samples[1]);
});

test('parseWav skips unknown chunks before data', () => {
  const wav = encodeWav(tone(100));
  const list = Buffer.alloc(8 + 5 + 1); // odd-sized chunk plus pad byte
  list.write('LIST', 0, 'ascii');
  list.writeUInt32LE(5, 4);
  const withList = Buffer.concat([wav.subarray(0, 36), list, wav.subarray(36)]);
  assert.equal(parseWav(withList).durationMs, 100);
});

test('parseWav rejects non-WAV data', () => {
  assert.throws(() => parseWav(Buffer.from('not a wav file at all')), WavFormatError);
});

test('readBakeoffWav rejects the wrong sample rate with a conversion hint', () => {
  const dir = tempDir();
  const path = join(dir, 'bad.wav');
  writeFileSync(path, encodeWav(tone(100), 44100));
  assert.throws(() => readBakeoffWav(path), /expected 16 kHz mono 16-bit PCM.*ffmpeg/s);
});

test('frames are fixed size and the last one is zero-padded', () => {
  const data = Buffer.alloc(FRAME_BYTES * 2 + 100, 1);
  const out = [...frames(data)];
  assert.equal(out.length, 3);
  assert.equal(frameCount(data.length), 3);
  assert.ok(out.every((f) => f.length === FRAME_BYTES));
  assert.equal(out[2]![99], 1);
  assert.equal(out[2]![100], 0);
});

test('resolveRecordings: single file, channel pair, and a folder of recordings', () => {
  const dir = tempDir();
  writeTone(join(dir, 'solo.wav'), 100);
  mkdirSync(join(dir, 'standup'));
  writeTone(join(dir, 'standup', 'ch0.wav'), 200);
  writeTone(join(dir, 'standup', 'ch1.wav'), 120);

  const solo = resolveRecordings(join(dir, 'solo.wav'));
  assert.equal(solo[0]!.name, 'solo');
  assert.equal(solo[0]!.channelPaths.length, 1);

  const pair = resolveRecordings(join(dir, 'standup'));
  assert.equal(pair[0]!.name, 'standup');
  assert.equal(pair[0]!.channelPaths.length, 2);

  assert.deepEqual(resolveRecordings(dir).map((r) => r.name), ['solo', 'standup']);
  assert.throws(() => resolveRecordings(join(dir, 'missing')), /no such file/);
});

test('loadRecording pads the shorter channel with silence', () => {
  const dir = tempDir();
  writeTone(join(dir, 'ch0.wav'), 200);
  writeTone(join(dir, 'ch1.wav'), 120);
  const rec = loadRecording(resolveRecordings(dir)[0]!);
  assert.equal(rec.durationMs, 200);
  assert.equal(rec.channels[0]!.length, rec.channels[1]!.length);
  assert.equal(rec.channels[1]!.readInt16LE(rec.channels[1]!.length - 2), 0);
});
