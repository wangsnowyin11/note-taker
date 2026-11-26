import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameDueMs, pace } from '../src/audio/pacer.ts';
import { FRAME_BYTES } from '../src/audio/wav.ts';
import { fakeClock } from './helpers.ts';

test('frameDueMs: 20 ms apart at 1x, closer at higher speed', () => {
  assert.equal(frameDueMs(0), 0);
  assert.equal(frameDueMs(50), 1000);
  assert.equal(frameDueMs(50, 20, 4), 250);
});

test('pace sends every frame of every channel, in order, on a 20 ms schedule', async () => {
  const clock = fakeClock();
  const ch0 = Buffer.alloc(FRAME_BYTES * 5, 1);
  const ch1 = Buffer.alloc(FRAME_BYTES * 5, 2);
  const seen: [number, number, number][] = [];
  const sentAt: number[] = [];
  const t0 = clock.now();
  const res = await pace({
    channels: [ch0, ch1],
    clock,
    onFrame: (ch, pcm, i) => {
      seen.push([ch, i, pcm[0]!]);
      if (ch === 0) sentAt.push(clock.now() - t0);
    },
  });
  assert.equal(res.framesSent, 5);
  assert.equal(res.audioMs, 100);
  assert.deepEqual(sentAt, [0, 20, 40, 60, 80]);
  assert.deepEqual(seen.slice(0, 4), [[0, 0, 1], [1, 0, 2], [0, 1, 1], [1, 1, 2]]);
  assert.equal(res.maxLateMs, 0);
});

test('pace does not accumulate drift when a frame handler is slow', async () => {
  const clock = fakeClock();
  const sentAt: number[] = [];
  const t0 = clock.now();
  const res = await pace({
    channels: [Buffer.alloc(FRAME_BYTES * 4)],
    clock,
    onFrame: (_ch, _pcm, i) => {
      sentAt.push(clock.now() - t0);
      if (i === 0) void clock.sleep(50); // the handler stalls for 50 ms
    },
  });
  // Frames 1 and 2 were overdue and go out at once; frame 3 is back on schedule.
  assert.deepEqual(sentAt, [0, 50, 50, 60]);
  assert.equal(res.maxLateMs, 30);
});

test('pace pads a short last frame and honours speed', async () => {
  const clock = fakeClock();
  const sizes: number[] = [];
  const res = await pace({
    channels: [Buffer.alloc(FRAME_BYTES + 10)],
    clock,
    speed: 2,
    onFrame: (_c, pcm) => sizes.push(pcm.length),
  });
  assert.deepEqual(sizes, [FRAME_BYTES, FRAME_BYTES]);
  assert.equal(res.elapsedMs, 10);
});

test('pace rejects channels of different lengths', async () => {
  await assert.rejects(pace({ channels: [Buffer.alloc(640), Buffer.alloc(1280)], onFrame: () => {} }), /equal length/);
});
