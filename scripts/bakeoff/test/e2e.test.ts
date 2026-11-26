import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRecording, resolveRecordings } from '../src/audio/wav.ts';
import { MockProvider } from '../src/providers/mock.ts';
import { runProvider } from '../src/run.ts';
import { parseLog, type MetaLine } from '../src/log.ts';
import { estimateCostPerHour, scoreLog, writeReport } from '../src/report.ts';
import { DEEPGRAM_INFO } from '../src/providers/deepgram.ts';
import { SPEECHMATICS_INFO } from '../src/providers/speechmatics.ts';
import { SONIOX_INFO } from '../src/providers/soniox.ts';
import { fakeClock, tempDir, writeTone } from './helpers.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

/** A 9 s synthetic recording with reference files, matching the mock provider's canned log. */
function fixture(): { audioDir: string; runDir: string; keytermsPath: string } {
  const root = tempDir();
  const audioDir = join(root, 'audio', 'standup');
  mkdirSync(audioDir, { recursive: true });
  writeTone(join(audioDir, 'ch0.wav'), 9000);
  writeFileSync(
    join(audioDir, 'standup.ref.txt'),
    ['Alex: Good morning everyone, let us review the Kubernetes migration.', 'Priya: Sure. The rollout is on track for Friday.', 'Alex: Great, thanks Priya.'].join('\n'),
  );
  writeFileSync(
    join(audioDir, 'standup.ref.rttm'),
    ['SPEAKER standup 1 0.20 3.20 <NA> <NA> alex <NA> <NA>', 'SPEAKER standup 1 4.00 2.20 <NA> <NA> priya <NA> <NA>', 'SPEAKER standup 1 6.80 1.30 <NA> <NA> alex <NA> <NA>'].join('\n'),
  );
  const keytermsPath = join(root, 'keyterms.txt');
  writeFileSync(keytermsPath, '# names and jargon\nKubernetes\nPriya\nTerraform\n');
  return { audioDir, runDir: join(root, 'run'), keytermsPath };
}

test('mock run: events are logged with audio-clock timestamps and scored', async () => {
  const { audioDir, runDir } = fixture();
  const recording = loadRecording(resolveRecordings(audioDir)[0]!);
  const outcome = await runProvider({
    provider: new MockProvider(),
    recording,
    outDir: join(runDir, recording.name),
    language: 'en',
    keyterms: ['Kubernetes', 'Priya', 'Terraform'],
    clock: fakeClock(),
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.finals, 3);
  assert.equal(outcome.partials, 7);

  const text = readFileSync(outcome.logPath, 'utf8');
  const lines = parseLog(text);
  assert.equal(lines[0]!.type, 'meta');
  assert.equal(lines[lines.length - 1]!.type, 'end');
  const firstPartial = lines.find((l) => l.type === 'partial');
  assert.ok(firstPartial && firstPartial.type === 'partial');
  // released at 1050 ms of audio -> first whole 20 ms frame at or after it
  assert.equal(firstPartial.audioSentMs, 1060);
  assert.equal(firstPartial.wallMs, 1040);
  assert.match(firstPartial.wallTime, /^\d{4}-\d\d-\d\dT/);

  const score = scoreLog(text)!;
  assert.equal(score.wer!.wer, 0);
  assert.equal(score.wer!.refWords, 20);
  assert.equal(score.keyterms!.recall, 1);
  assert.deepEqual(score.speakers, { speakers: 2, switches: 2 });
  assert.deepEqual(score.refSpeakers, { speakers: 2, switches: 2 });
  assert.equal(score.refSpeakersSource, 'rttm');
  assert.equal(score.speakerAgreement!.accuracy, 1);
  assert.equal(score.latency.finalMs.median, 600);
  assert.equal(score.latency.firstPartialMs.n, 3);
  assert.equal(score.latency.partialLagMs.median, 260);
  assert.equal(score.latencyValid, true);
});

test('cost per hour follows channel count and billing model', () => {
  const meta = (provider: typeof DEEPGRAM_INFO, channels: 1 | 2): MetaLine => ({
    type: 'meta', provider, channels, recording: 'r', refDirs: [], durationMs: 0, language: 'en', keyterms: [], speed: 1, startedAt: '',
  });
  assert.deepEqual(estimateCostPerHour(meta(SONIOX_INFO, 1)), { low: 0.12, high: 0.12 });
  assert.deepEqual(estimateCostPerHour(meta(SONIOX_INFO, 2)), { low: 0.24, high: 0.24 });
  assert.equal(estimateCostPerHour(meta(DEEPGRAM_INFO, 2)).low, DEEPGRAM_INFO.usdPerHourPerStream * 2);
  assert.deepEqual(estimateCostPerHour(meta(SPEECHMATICS_INFO, 2)), { low: 0.8, high: 1.6 });
});

test('CLI: run with the mock provider, then report', () => {
  const { audioDir, runDir, keytermsPath } = fixture();
  // A 9 s recording streamed in real time: this test takes about 11 s.
  const runOut = execFileSync(process.execPath, [CLI, 'run', '--audio', audioDir, '--providers', 'mock', '--keyterms', keytermsPath, '--out', runDir], { encoding: 'utf8' });
  assert.match(runOut, /ok\s+mock: 3 final, 7 partial/);
  const reportOut = execFileSync(process.execPath, [CLI, 'report', '--run', runDir], { encoding: 'utf8' });
  assert.match(reportOut, /Scored 1 provider log/);
  const report = readFileSync(join(runDir, 'report.md'), 'utf8');
  assert.match(report, /\| Mock \(canned replay\) \| ok \| 0\.0% \| 100\.0% \| 2 \(ref 2\) \| 2 \(ref 2\) \| 100\.0% \|/);
  assert.match(report, /\| Terraform \| 0 \| 0 \|/);
  assert.ok(existsSync(join(runDir, 'standup', 'mock.hyp.txt')));
  // Real-time pacing held: the measured final delay is the canned 600 ms, within timer jitter.
  const score = scoreLog(readFileSync(join(runDir, 'standup', 'mock.jsonl'), 'utf8'))!;
  assert.ok(Math.abs(score.latency.finalMs.median! - 600) <= 40, `final median ${score.latency.finalMs.median}`);
});

test('CLI: providers without keys are skipped with a message, not an error', () => {
  const { audioDir, runDir } = fixture();
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/_API_KEY$/.test(k)) delete env[k];
  const out = execFileSync(process.execPath, [CLI, 'run', '--audio', audioDir, '--out', runDir], { encoding: 'utf8', env });
  if (!existsSync(fileURLToPath(new URL('../.env', import.meta.url)))) {
    assert.match(out, /skip\s+deepgram: DEEPGRAM_API_KEY is not set/);
    assert.match(out, /skip\s+elevenlabs: ELEVENLABS_API_KEY is not set/);
    assert.match(out, /No provider has a key, so nothing was run/);
    assert.equal(existsSync(runDir), false);
  }
});

test('writeReport on an empty run directory says so', () => {
  const dir = tempDir();
  const { path, scores } = writeReport(dir, 'empty');
  assert.equal(scores.length, 0);
  assert.match(readFileSync(path, 'utf8'), /No provider logs found/);
});
