/**
 * End to end, with no network and no microphone:
 *
 *   FileAudioSource -> mock STT provider -> TranscriptAssembler -> SessionController -> store
 *
 * through the real `createPipelineFactory` and the real `LiveSource` wiring.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppEvent } from '@shared/index';
import { encodeWav, parseWav } from '../src/main/audio';
import { createPipelineFactory, recordReplayLog, type PipelineOptions } from '../src/main/pipeline';
import type { Platform } from '../src/main/platform';
import { parseReplayLog, ReplaySource } from '../src/main/replay';
import { SessionController } from '../src/main/session';
import { SettingsStore } from '../src/main/settings/settingsStore';
import { Store } from '../src/main/store';
import { MockSttProvider } from '../src/main/stt';
import { FakeSecureStore } from './helpers';

const SECONDS = 46;
let dir: string;
let recording: string;
let store: Store;
let settings: SettingsStore;
let secrets: FakeSecureStore;
let events: AppEvent[];

/** 46 s of quiet noise on two channels; each channel recognisable by its sample values. */
function writeRecording(): void {
  recording = join(dir, 'recording');
  mkdirSync(recording);
  for (const [name, value] of [['ch0.wav', 300], ['ch1.wav', -700]] as const) {
    const pcm = Buffer.alloc(SECONDS * 32_000);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(value, i);
    writeFileSync(join(recording, name), encodeWav(pcm));
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nt-live-'));
  writeRecording();
  store = new Store(':memory:');
  secrets = new FakeSecureStore();
  settings = new SettingsStore(join(dir, 'settings.json'), secrets);
  events = [];
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function platform(helper: string | null = null): Platform {
  return {
    id: 'darwin',
    paths: {
      userData: () => dir,
      database: () => ':memory:',
      settingsFile: () => join(dir, 'settings.json'),
      secretsFile: () => join(dir, 'secrets.json'),
      meetingAudioDir: (id) => join(dir, 'audio', id),
      audioHelperBinary: () => helper,
    },
    secureStore: secrets,
    openPrivacySettings: async () => {},
    overlay: { windowOptions: () => ({}), raise: () => {}, setCaptureExcluded: () => {} },
    // M4-A
    permissions: { microphone: () => 'granted', systemAudio: async () => 'granted' },
    sound: { play: () => ({ done: Promise.resolve(), stop: () => {} }), synthesizeSpeech: async () => false },
    claudeBinary: () => null,
    shellCommand: (executable, args) => [executable, ...args].join(' '),
  };
}

function controller(options: PipelineOptions): SessionController {
  const p = platform();
  return new SessionController({
    store,
    getSettings: () => settings.get(),
    broadcast: (event) => events.push(event),
    pipeline: createPipelineFactory({ platform: p, settings, store }, options),
    meetingAudioDir: p.paths.meetingAudioDir,
  });
}

const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};
const sawFinal = (text: string): boolean => events.some((e) => e.type === 'utterance.final' && e.utterance.text === text);

const EXPECTED = [
  ['ch1:0', 'en', ['Good morning everyone, let us review the Kubernetes migration before we talk about the launch date.', 'The staging cluster moved last week.', 'Production is planned for Thursday.']],
  ['ch0:_', 'en', ['Sorry, could you say which Thursday you mean?']],
  ['ch1:1', 'en', ['This Thursday, the twelfth.', 'We need a rollback plan first.']],
  // "Okay." finalized while the next line was still being spoken, so that line continues below it.
  ['ch0:_', 'en', ['Okay.']],
  ['ch1:0', 'en', ['I can write that today.']],
  ['ch1:1', 'en', ['Great, thank you.']],
  ['ch1:1', 'en', ['One more thing about the budget review.']],
  ['ch1:1', 'zh', ['我们下周再讨论预算。']],
  ['ch0:_', 'en', ['Sounds good, I will send the notes after the meeting.']],
];

describe('live pipeline end to end (recorded audio, mock provider)', () => {
  it('runs a session and persists the turns, sentences and speakers', async () => {
    const c = controller({ audioFile: recording, audioFileSpeed: Infinity, sttProvider: 'mock' });
    const started = await c.startLive({ scenario: 'online', title: 'E2E' });
    expect(started).toMatchObject({ status: 'listening', mode: 'live', scenario: 'online', keepingRawAudio: false, error: null });
    await until(() => sawFinal('Sounds good, I will send the notes after the meeting.'));
    const stopped = await c.stop();
    expect(stopped.status).toBe('idle');

    const detail = store.getMeetingDetail(started.meetingId!)!;
    expect(detail.meeting).toMatchObject({ title: 'E2E', scenario: 'online', sourceLang: 'en', audioDir: null });
    expect(detail.meeting.endedAt).not.toBeNull();
    const withText = detail.turns.filter((t) => t.utterances.length > 0);
    // The store's order (by start time) is the order the turns were shown in.
    expect(withText.map((t) => [t.speakerKey, t.sourceLang, t.utterances.map((u) => u.text)])).toEqual(EXPECTED);
    // One empty turn: the one whose in-progress line moved below "Okay.".
    expect(detail.turns.filter((t) => t.utterances.length === 0).map((t) => t.speakerKey)).toEqual(['ch1:0']);
    expect(detail.speakers.map((s) => [s.speakerKey, s.isSelf, s.ordinal, s.displayName]).sort()).toEqual([
      ['ch0:_', true, 0, null],
      ['ch1:0', false, 1, null],
      ['ch1:1', false, 2, null],
    ]);
    for (const turn of detail.turns) {
      for (const u of turn.utterances) expect(u.endMs).toBeGreaterThanOrEqual(u.startMs);
    }
    // Turn start times give the display order (a moved turn starts no earlier than the turn above it).
    expect(detail.turns.every((t, i) => i === 0 || t.startMs >= detail.turns[i - 1]!.startMs)).toBe(true);

    // What the windows were told matches what was saved, in the contract's order.
    const statuses = events.flatMap((e) => (e.type === 'session.state' ? [e.session.status] : []));
    expect(statuses).toEqual(['starting', 'listening', 'stopping', 'idle']);
    const started_ = new Set<string>();
    const finals: string[] = [];
    for (const e of events) {
      if (e.type === 'turn.started') started_.add(e.turn.id);
      if (e.type === 'utterance.partial') expect(started_.has(e.turnId)).toBe(true);
      if (e.type === 'utterance.final') {
        expect(started_.has(e.turnId)).toBe(true);
        finals.push(e.utterance.id);
      }
    }
    expect(new Set(finals).size).toBe(finals.length);
    expect(finals).toHaveLength(EXPECTED.flatMap((t) => t[2]).length);
    expect(events.some((e) => e.type === 'utterance.partial' && e.text !== '')).toBe(true);
    // Nothing was written to disk: keepRawAudio is off.
    expect(existsSync(join(dir, 'audio'))).toBe(false);
  });

  it('saves what was already final when the session is stopped mid-sentence', async () => {
    // 12 s of audio: stops while the second remote line is being spoken.
    const short = join(dir, 'short.wav');
    writeFileSync(short, encodeWav(Buffer.alloc(12 * 32_000)));
    const c = controller({ audioFile: short, audioFileSpeed: Infinity, sttProvider: 'mock' });
    const { meetingId } = await c.startLive({ scenario: 'online' });
    await until(() => sawFinal('Good morning everyone, let us review the Kubernetes migration before we talk about the launch date.'));
    await until(() => events.some((e) => e.type === 'utterance.partial' && e.text.startsWith('The staging')));
    await c.stop();
    const texts = store.getMeetingDetail(meetingId!)!.turns.flatMap((t) => t.utterances.map((u) => u.text));
    expect(texts[0]).toBe('Good morning everyone, let us review the Kubernetes migration before we talk about the launch date.');
    // Every in-progress line was cleared at the end.
    const open = new Map<string, string>();
    for (const e of events) {
      if (e.type === 'utterance.partial') open.set(e.turnId, e.text);
      if (e.type === 'utterance.final') open.set(e.turnId, '');
    }
    expect([...open.values()].every((text) => text === '')).toBe(true);
  });

  it('keeps raw audio only when the setting is on, as valid WAV files equal to the input', async () => {
    settings.apply({ keepRawAudio: true });
    const c = controller({ audioFile: recording, audioFileSpeed: Infinity, sttProvider: 'mock' });
    const started = await c.startLive({ scenario: 'online' });
    expect(started.keepingRawAudio).toBe(true);
    await until(() => sawFinal('Sounds good, I will send the notes after the meeting.'));
    await c.stop();

    const audioDir = store.getMeeting(started.meetingId!)!.audioDir!;
    expect(audioDir).toBe(join(dir, 'audio', started.meetingId!));
    for (const [name, value] of [['ch0.wav', 300], ['ch1.wav', -700]] as const) {
      const buf = readFileSync(join(audioDir, name));
      const wav = parseWav(buf);
      expect(wav.info).toEqual({ format: 1, channels: 1, sampleRate: 16000, bitsPerSample: 16 });
      expect(buf.readUInt32LE(40)).toBe(buf.length - 44);
      // Everything up to the moment the session was stopped (after the last sentence, at about 43 s).
      expect(wav.data.length).toBeGreaterThanOrEqual(43 * 32_000);
      expect(wav.data.length % 640).toBe(0);
      expect(wav.data.readInt16LE(0)).toBe(value);
      expect(wav.data.readInt16LE(43 * 32_000 - 2)).toBe(value);
    }
    // The same debug setting keeps what the provider sent, with the speaker id of every word.
    const logged = readFileSync(join(audioDir, 'stt-segments.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { ch: number; final: boolean; words: [string, number, number, string | null][] });
    expect(logged.some((l) => !l.final)).toBe(true);
    expect(new Set(logged.filter((l) => l.final && l.ch === 1).flatMap((l) => l.words.map((w) => w[3])))).toEqual(new Set(['0', '1']));
    // Deleting the meeting deletes its audio.
    await c.deleteMeeting(started.meetingId!);
    expect(existsSync(audioDir)).toBe(false);
  });

  it('uses one channel in room mode and labels nobody as the user', async () => {
    const c = controller({ audioFile: recording, audioFileSpeed: Infinity, sttProvider: 'mock' });
    const { meetingId } = await c.startLive({ scenario: 'room' });
    await until(() => sawFinal('Sounds good, I will send the notes after the meeting.'));
    await c.stop();
    const detail = store.getMeetingDetail(meetingId!)!;
    expect(new Set(detail.turns.map((t) => t.speakerKey))).toEqual(new Set(['ch0:0', 'ch0:1', 'ch0:2']));
    expect(detail.speakers.every((s) => !s.isSelf)).toBe(true);
    expect(detail.speakers.map((s) => s.ordinal).sort()).toEqual([1, 2, 3]);
  });

  it('ends in stt-auth when the configured provider has no key, and starts no capture', async () => {
    const c = controller({ audioFile: recording, audioFileSpeed: Infinity });
    expect(settings.get().sttProvider).toBe('deepgram');
    const state = await c.startLive();
    expect(state).toMatchObject({ status: 'error', error: { code: 'stt-auth' } });
    expect(state.error!.message).toContain('No API key');
    expect(events.some((e) => e.type === 'turn.started')).toBe(false);
    // The next attempt can start once a provider is usable.
    settings.apply({ sttProvider: 'mock' });
    expect((await c.startLive()).status).toBe('listening');
    await c.stop();
  });

  it('ends in audio-failed when the helper has not been built', async () => {
    const c = controller({ sttProvider: 'mock' });
    const state = await c.startLive();
    expect(state).toMatchObject({ status: 'error', error: { code: 'audio-failed' } });
    expect(state.error!.message).toContain('build:helper');
  });
});

describe('replay log recorded from a pipeline run', () => {
  it('is a valid log that replays into the same transcript', async () => {
    const result = await recordReplayLog({
      provider: new MockSttProvider(),
      scenario: 'online',
      sourceLang: 'en',
      title: 'Recorded run',
      audioPath: recording,
    });
    const log = parseReplayLog(result.text);
    expect(log.header).toEqual({ replay: 1, title: 'Recorded run', scenario: 'online', sourceLang: 'en' });
    expect(log.records).toEqual(result.records);
    expect(log.records.every((r, i) => i === 0 || r.atMs >= log.records[i - 1]!.atMs)).toBe(true);
    expect(log.records.filter((r) => r.event.type === 'turn.started').map((r) => r.event.type === 'turn.started' && r.event.turn.id)).toEqual(
      ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10'],
    );
    // An event is never recorded before the audio that caused it.
    for (const r of log.records) {
      if (r.event.type === 'utterance.final') expect(r.atMs).toBeGreaterThanOrEqual(r.event.utterance.endMs);
    }

    const c = new SessionController({
      store,
      getSettings: () => settings.get(),
      broadcast: (event) => events.push(event),
      pipeline: null,
      meetingAudioDir: (id) => join(dir, 'audio', id),
    });
    const { meetingId } = await c.run(new ReplaySource(log, { speed: 1000 }), { mode: 'replay', title: 'Replay', scenario: 'online', sourceLang: 'en' });
    await until(() => c.getState().status === 'idle');
    const turns = store.getMeetingDetail(meetingId!)!.turns;
    expect(turns.flatMap((t) => t.utterances.map((u) => u.text))).toHaveLength(EXPECTED.flatMap((t) => t[2]).length);
    expect(turns.map((t) => t.sourceLang)).toContain('zh');
  });

  it('is deterministic', async () => {
    const run = (): Promise<{ text: string }> =>
      recordReplayLog({ provider: new MockSttProvider(), scenario: 'hybrid', sourceLang: 'auto', durationMs: 46_000 });
    expect((await run()).text).toBe((await run()).text);
  });
});
