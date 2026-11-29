#!/usr/bin/env node
/**
 * Records a run of the real pipeline as a replay log for the UI.
 *
 *   npm run replay:record -- [--out <file.jsonl>] [--scenario online|room|hybrid]
 *                            [--audio <dir with ch0.wav[, ch1.wav] | file.wav>]
 *                            [--seconds <n>] [--title <text>] [--lang <code|auto>]
 *                            [--script default|overlap]
 *
 * Audio frames go through the mock STT provider and the real
 * TranscriptAssembler; every event the assembler emits is written with the
 * audio time at which it was produced. No network, no microphone. Without
 * --audio the run is fed silence (the mock's captions are scripted, so the
 * audio content does not matter); --seconds defaults to one pass of the script.
 * --script overlap plays the overlapping-speech script and writes
 * fixtures/replay/overlap-continue.jsonl unless --out is given.
 *
 * Play the result with:  npm run dev -- -- --replay=<file.jsonl>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    script: { type: 'string', default: 'default' },
    scenario: { type: 'string', default: 'online' },
    audio: { type: 'string' },
    seconds: { type: 'string' },
    title: { type: 'string' },
    lang: { type: 'string', default: 'en' },
  },
});
if (!['online', 'room', 'hybrid'].includes(values.scenario)) {
  console.error(`Unknown scenario "${values.scenario}".`);
  process.exit(2);
}

if (!['default', 'overlap'].includes(values.script)) {
  console.error(`Unknown script "${values.script}".`);
  process.exit(2);
}
const overlap = values.script === 'overlap';
values.out ??= overlap ? 'fixtures/replay/overlap-continue.jsonl' : 'fixtures/replay/pipeline-mock.jsonl';

// Vite loads the app's TypeScript (with its "@shared" alias) straight from source.
const vite = await createServer({
  root,
  configFile: false,
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@shared': resolve(root, 'src/shared') } },
});
try {
  const { recordReplayLog } = await vite.ssrLoadModule('/src/main/pipeline/recordReplay.ts');
  const mock = await vite.ssrLoadModule('/src/main/stt/providers/mock.ts');
  const { MockSttProvider } = mock;
  const loopMs = overlap ? mock.OVERLAP_MOCK_LOOP_MS : mock.DEFAULT_MOCK_LOOP_MS;
  const durationMs = values.seconds ? Number(values.seconds) * 1000 : values.audio ? undefined : loopMs;
  const result = await recordReplayLog({
    provider: new MockSttProvider({ loopMs, events: overlap ? mock.scriptToEvents(mock.OVERLAP_MOCK_SCRIPT) : undefined }),
    scenario: values.scenario,
    sourceLang: values.lang,
    title: values.title ?? (overlap ? 'Sample: overlapping speech (assembler output)' : `Pipeline run: mock provider, ${values.scenario}`),
    audioPath: values.audio ? resolve(values.audio) : undefined,
    durationMs,
  });
  const out = resolve(root, values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, result.text);
  const count = (type) => result.records.filter((r) => r.event.type === type).length;
  console.log(
    `${out}\n${result.records.length} events: ${count('turn.started')} turns, ${count('utterance.final')} sentences, ` +
      `${count('utterance.partial')} partials, ${Math.round((result.records.at(-1)?.atMs ?? 0) / 1000)} s`,
  );
} finally {
  await vite.close();
}
