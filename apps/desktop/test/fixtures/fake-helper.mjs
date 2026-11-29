// Stand-in for native/audio-helper in tests: speaks stream protocol v1 on stdout.
// Behaviour is chosen with FAKE_HELPER: ok | exit10 | exit11 | die | corrupt | deaf
const behaviour = process.env.FAKE_HELPER ?? 'ok';
const mode = process.argv[process.argv.indexOf('--mode') + 1] ?? 'online';

function frame(channel, timestampMs, payload) {
  const header = Buffer.alloc(12);
  header.write('AH', 0, 'ascii');
  header[2] = 1;
  header[3] = channel;
  header.writeUInt32LE(timestampMs, 4);
  header.writeUInt32LE(payload.length, 8);
  return Buffer.concat([header, payload]);
}
const event = (ts, obj) => frame(255, ts, Buffer.from(JSON.stringify(obj)));
const pcm = (value) => {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < 640; i += 2) buf.writeInt16LE(value, i);
  return buf;
};

if (behaviour === 'exit10') {
  console.error('error: microphone permission missing');
  process.exit(10);
}
if (behaviour === 'exit11') {
  console.error('error: system audio recording permission missing');
  process.exit(11);
}
if (behaviour === 'deaf') {
  // Never starts and ignores SIGTERM: only SIGKILL ends it.
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
} else {
  const channels = mode === 'room' ? [0] : [0, 1];
  process.stdout.write(event(0, { event: 'started', mode, channels: channels.length, sampleRate: 16000, frameMs: 20 }));
  if (behaviour === 'corrupt') {
    process.stdout.write(Buffer.from('this is not a frame at all'));
    setInterval(() => {}, 1000);
  } else {
    let n = 0;
    // The system channel starts 60 ms after the microphone, as with the real helper.
    const tick = () => {
      for (const ch of channels) process.stdout.write(frame(ch, (ch === 1 ? 60 : 0) + n * 20, pcm(ch === 0 ? 1000 : 2000)));
      n++;
      if (behaviour === 'die' && n === 5) {
        console.error('error: tap could not be started');
        process.exit(13);
      }
    };
    const timer = setInterval(tick, 2);
    process.on('SIGTERM', () => {
      clearInterval(timer);
      process.stdout.write(event(n * 20, { event: 'stopped' }), () => process.exit(0));
    });
  }
}
