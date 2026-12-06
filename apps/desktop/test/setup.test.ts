/** Setup status, the capture test and the setup service (M4-A), with fakes for every state. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDLE_SESSION, type SessionSnapshot } from '@shared/domain';
import type { LlmStatus } from '@shared/llm';
import { STT_PROVIDER_IDS, STT_PROVIDERS } from '@shared/settings';
import { PERMISSION_STATES, setupStepForError, type PermissionState, type SetupItem, type SetupUiEvent } from '@shared/setup';
import { FRAME_BYTES } from '../src/main/audio/protocol';
import { parseWav } from '../src/main/audio/wav';
import { PipelineError, type AudioFrame, type AudioSource } from '../src/main/session/seams';
import { SettingsStore } from '../src/main/settings/settingsStore';
import {
  buildSetupStatus,
  ensureSpeechSample,
  ensureToneFile,
  runCaptureTest,
  SOUND_CHECK_LINES,
  SOUND_CHECK_TEXT,
  SpeechDetector,
  withSoundCheckDemo,
  sanitizeSetupState,
  SetupService,
  SetupStateFile,
  setupOptionsFromEnv,
  tonePcm,
  type SetupInputs,
  type SetupOptions,
} from '../src/main/setup';
import type { VerifySttResult } from '../src/main/stt/verify';
import { FakeSecureStore } from './helpers';

vi.mock('electron', () => ({ app: { getAppPath: () => '/Applications/Note Taker.app/Contents/Resources/app.asar' } }));
const { claudeBinaryPath, parseHelperPermissions, posixShellCommand, toPermissionState } = await import('../src/main/platform/onboarding');

const llm = (state: LlmStatus['state'], code?: NonNullable<LlmStatus['error']>['code'], backend: LlmStatus['backend'] = 'claude-subscription'): LlmStatus => ({
  backend,
  state,
  error: code ? { code, message: `Claude said: ${code}.` } : null,
  model: 'm',
});

const READY: SetupInputs = {
  now: 1000,
  helperPresent: true,
  recording: false,
  microphone: 'granted',
  systemAudioPermission: 'granted',
  systemAudioHeardAt: 900,
  provider: 'deepgram',
  keyStored: true,
  speechVerification: { provider: 'deepgram', ok: true, at: 800 },
  llm: llm('ready'),
  llmFake: false,
  claudeLastOk: null,
};
const status = (overrides: Partial<SetupInputs> = {}) => buildSetupStatus({ ...READY, ...overrides });
const item = (overrides: Partial<SetupInputs>, id: SetupItem['id']): SetupItem => status(overrides).items.find((i) => i.id === id)!;

describe('buildSetupStatus', () => {
  it('everything proven: every item ready, complete, can start', () => {
    const s = status();
    expect(s.items.map((i) => [i.id, i.state])).toEqual([
      ['capture', 'ready'],
      ['microphone', 'ready'],
      ['system-audio', 'ready'],
      ['speech', 'ready'],
      ['claude', 'ready'],
    ]);
    expect(s.complete).toBe(true);
    expect(s.canStart).toBe(true);
  });

  it('a first launch: nothing asked, no key, Claude not checked; nothing is called a problem and nothing is called ready that is not', () => {
    const s = status({ microphone: 'undetermined', systemAudioPermission: 'undetermined', systemAudioHeardAt: null, keyStored: false, speechVerification: null, llm: llm('unknown') });
    expect(Object.fromEntries(s.items.map((i) => [i.id, i.state]))).toEqual({
      capture: 'ready',
      microphone: 'not-set-up',
      'system-audio': 'not-set-up',
      speech: 'not-set-up',
      claude: 'unverified',
    });
    expect(s.complete).toBe(false);
    expect(s.canStart).toBe(false); // no speech service yet
  });

  it('the capture helper missing is a problem that blocks Start', () => {
    expect(item({ helperPresent: false }, 'capture').state).toBe('problem');
    expect(status({ helperPresent: false }).canStart).toBe(false);
  });

  it('microphone: one state per answer of the system', () => {
    const states: Record<PermissionState, SetupItem['state']> = { granted: 'ready', 'not-needed': 'ready', denied: 'problem', undetermined: 'not-set-up', unknown: 'unverified' };
    for (const permission of PERMISSION_STATES) expect(item({ microphone: permission }, 'microphone').state).toBe(states[permission]);
    expect(item({ microphone: 'denied' }, 'microphone').text).toMatch(/Privacy & Security > Microphone/);
    // Denied blocks Start; "not asked yet" does not, because Start is what makes macOS ask.
    expect(status({ microphone: 'denied' }).canStart).toBe(false);
    expect(status({ microphone: 'undetermined' }).canStart).toBe(true);
  });

  it('system audio is ready only when sound was actually captured: "allowed" reported by macOS is not proof', () => {
    expect(item({ systemAudioPermission: 'granted', systemAudioHeardAt: null }, 'system-audio')).toMatchObject({ state: 'unverified', text: expect.stringMatching(/Allowed, but not tested yet/) });
    expect(item({ systemAudioPermission: 'unknown', systemAudioHeardAt: null }, 'system-audio').state).toBe('unverified');
    expect(item({ systemAudioPermission: 'undetermined', systemAudioHeardAt: null }, 'system-audio').state).toBe('not-set-up');
    expect(item({ systemAudioPermission: 'unknown', systemAudioHeardAt: 5 }, 'system-audio').state).toBe('ready');
    expect(item({ systemAudioPermission: 'granted', systemAudioHeardAt: 5 }, 'system-audio').state).toBe('ready');
    expect(item({ systemAudioPermission: 'not-needed', systemAudioHeardAt: null }, 'system-audio').state).toBe('ready');
  });

  it('a denial reported now outweighs a capture that worked before (the permission was taken away)', () => {
    const denied = item({ systemAudioPermission: 'denied', systemAudioHeardAt: 5 }, 'system-audio');
    expect(denied.state).toBe('problem');
    expect(denied.text).toMatch(/Screen & System Audio Recording/);
    // System audio is not needed for a first caption (In room works without it).
    expect(status({ systemAudioPermission: 'denied' }).canStart).toBe(true);
  });

  it('speech: no key is "not set up", not an error; a stored key is unverified until checked', () => {
    expect(item({ keyStored: false, speechVerification: null }, 'speech')).toMatchObject({ state: 'not-set-up', text: 'No Deepgram key is saved yet. Captions need one.' });
    expect(item({ speechVerification: null }, 'speech').state).toBe('unverified');
    expect(status({ speechVerification: null }).canStart).toBe(true);
    expect(item({}, 'speech').state).toBe('ready');
  });

  it('speech: a refused key is a problem; an unreachable service leaves the key unverified', () => {
    const refused = item({ speechVerification: { provider: 'deepgram', ok: false, code: 'auth', message: 'Deepgram did not accept this key.', at: 1 } }, 'speech');
    expect(refused).toMatchObject({ state: 'problem', text: 'Deepgram did not accept this key.' });
    expect(status({ speechVerification: { provider: 'deepgram', ok: false, code: 'auth', message: 'x', at: 1 } }).canStart).toBe(false);
    expect(item({ speechVerification: { provider: 'deepgram', ok: false, code: 'network', message: 'Deepgram could not be reached.', at: 1 } }, 'speech').state).toBe('unverified');
    expect(item({ speechVerification: { provider: 'deepgram', ok: false, code: 'failed', message: 'x', at: 1 } }, 'speech').state).toBe('problem');
  });

  it('speech: a check of another provider says nothing about the selected one', () => {
    const s = status({ provider: 'soniox', speechVerification: { provider: 'deepgram', ok: true, at: 1 } });
    expect(s.speech.verification).toBeNull();
    expect(s.items.find((i) => i.id === 'speech')!.state).toBe('unverified');
  });

  it('the mock is a labelled stand-in: it can start, but setup is not "complete"', () => {
    const s = status({ provider: 'mock', keyStored: false, speechVerification: null });
    const speech = s.items.find((i) => i.id === 'speech')!;
    expect(speech.state).toBe('demo');
    expect(speech.text).toMatch(/^Demo mode: prepared sample text, not what is really said/);
    expect(s.canStart).toBe(true);
    expect(s.complete).toBe(false);
  });

  it('every provider has a status in every key state', () => {
    for (const provider of STT_PROVIDER_IDS) {
      for (const keyStored of [true, false]) expect(item({ provider, keyStored, speechVerification: null }, 'speech').text).not.toBe('');
    }
  });

  it('Claude: not signed in and no API key are "not set up"; other errors are problems with the message Claude gave', () => {
    expect(item({ llm: llm('error', 'not-logged-in') }, 'claude')).toMatchObject({ state: 'not-set-up', text: expect.stringMatching(/not signed in/) });
    expect(item({ llm: llm('error', 'no-api-key', 'anthropic-api') }, 'claude')).toMatchObject({ state: 'not-set-up', text: expect.stringMatching(/no Claude API key is saved/) });
    expect(item({ llm: llm('error', 'invalid-api-key', 'anthropic-api') }, 'claude')).toMatchObject({ state: 'problem', text: 'Claude said: invalid-api-key.' });
    expect(item({ llm: llm('error', 'usage-limit') }, 'claude').state).toBe('problem');
  });

  it('Claude: not tried in this run is unverified, unless the same connection worked before', () => {
    expect(item({ llm: llm('unknown') }, 'claude').state).toBe('unverified');
    expect(item({ llm: llm('unknown'), claudeLastOk: { backend: 'claude-subscription', at: 5 } }, 'claude')).toMatchObject({ state: 'ready', text: expect.stringMatching(/last time/) });
    expect(item({ llm: llm('unknown'), claudeLastOk: { backend: 'anthropic-api', at: 5 } }, 'claude').state).toBe('unverified');
    expect(status({ llm: llm('unknown'), claudeLastOk: { backend: 'anthropic-api', at: 5 } }).claude.lastOkAt).toBeNull();
  });

  it('Claude is never needed for a first caption', () => {
    expect(status({ llm: llm('error', 'not-logged-in') }).canStart).toBe(true);
  });

  it('development: a recording as input and the fake Claude are labelled stand-ins, and no permission is claimed', () => {
    const s = status({ recording: true, helperPresent: false, microphone: 'denied', systemAudioPermission: 'denied', llmFake: true });
    expect(Object.fromEntries(s.items.map((i) => [i.id, i.state]))).toMatchObject({ capture: 'demo', microphone: 'demo', 'system-audio': 'demo', claude: 'demo' });
    expect(s.microphone).toBe('not-needed');
    expect(s.canStart).toBe(true);
    expect(s.complete).toBe(false);
  });

  it('says nothing a reader cannot use: no model names, no "stand-in", no "mock"', () => {
    const variants: Partial<SetupInputs>[] = [
      {},
      { provider: 'mock', keyStored: false, speechVerification: null },
      { keyStored: false, speechVerification: null, llm: llm('unknown'), systemAudioHeardAt: null },
      { llm: llm('error', 'not-logged-in'), microphone: 'undetermined', systemAudioPermission: 'undetermined', systemAudioHeardAt: null },
      { llmFake: true, recording: true },
      ...STT_PROVIDER_IDS.map((provider) => ({ provider, speechVerification: null })),
    ];
    for (const variant of variants) {
      const text = status(variant).items.map((i) => `${i.label}: ${i.text}`).join(' ');
      expect(text).not.toMatch(/nova|stt-rt|realtime|enhanced|stand-in|mock|claude code/i);
    }
    for (const id of STT_PROVIDER_IDS) expect(`${STT_PROVIDERS[id].label} ${STT_PROVIDERS[id].description}`).not.toMatch(/nova|stt-rt|3\.7|enhanced|mock|beta/i);
    // Translation is named by what it does for the reader.
    expect(item({}, 'claude').label).toBe('Translation and summaries');
    expect(item({ llm: llm('unknown') }, 'claude').text).toMatch(/^Not turned on yet\. Captions work without it/);
  });

  it('every item names the onboarding step that fixes it', () => {
    expect(Object.fromEntries(status().items.map((i) => [i.id, i.step]))).toEqual({
      capture: 'permissions',
      microphone: 'permissions',
      'system-audio': 'permissions',
      speech: 'speech',
      claude: 'claude',
    });
  });
});

describe('setupStepForError', () => {
  it('sends a failed Start to the step that fixes it', () => {
    expect(setupStepForError('mic-permission', null)).toBe('permissions');
    expect(setupStepForError('system-audio-permission', null)).toBe('permissions');
    expect(setupStepForError('stt-auth', null)).toBe('speech');
    expect(setupStepForError('stt-failed', status())).toBeNull();
    expect(setupStepForError('internal', status())).toBeNull();
  });

  it('audio-failed leads to setup only when the status knows why', () => {
    expect(setupStepForError('audio-failed', null)).toBeNull();
    expect(setupStepForError('audio-failed', status())).toBeNull();
    expect(setupStepForError('audio-failed', status({ helperPresent: false }))).toBe('permissions');
    expect(setupStepForError('audio-failed', status({ microphone: 'denied' }))).toBe('permissions');
    expect(setupStepForError('audio-failed', status({ systemAudioPermission: 'denied' }))).toBe('permissions');
  });
});

describe('platform helpers', () => {
  it('reads the audio helper permission report, also when a line is missing or unexpected', () => {
    expect(parseHelperPermissions('microphone: granted\nsystem-audio: denied\n')).toEqual({ microphone: 'granted', systemAudio: 'denied' });
    expect(parseHelperPermissions('microphone: undetermined\nsystem-audio: undetermined')).toEqual({ microphone: 'undetermined', systemAudio: 'undetermined' });
    expect(parseHelperPermissions('system-audio: unknown')).toEqual({ microphone: 'unknown', systemAudio: 'unknown' });
    expect(parseHelperPermissions('')).toEqual({ microphone: 'unknown', systemAudio: 'unknown' });
  });

  it('maps the system microphone status, counting a device policy as a denial', () => {
    expect(['granted', 'denied', 'restricted', 'not-determined', 'unknown', 'weird'].map(toPermissionState)).toEqual(['granted', 'denied', 'denied', 'undetermined', 'unknown', 'unknown']);
  });

  it('quotes the sign-in command for a terminal', () => {
    expect(posixShellCommand('/opt/app/claude', ['auth', 'login'])).toBe('/opt/app/claude auth login');
    expect(posixShellCommand('/Applications/Note Taker.app/Contents/claude', ['auth', 'login'])).toBe("'/Applications/Note Taker.app/Contents/claude' auth login");
    expect(posixShellCommand("/Users/o'neil/claude", ['auth', 'login'])).toBe("'/Users/o'\\''neil/claude' auth login");
  });

  it('looks for the bundled Claude Code executable outside the app archive', () => {
    // Not on disk in a test run: null, and the caller falls back to plain `claude`.
    expect(claudeBinaryPath('claude')).toBeNull();
  });
});

describe('setup state file', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'nt-setup-state-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('starts at the first step, unfinished', () => {
    expect(new SetupStateFile(join(dir, 's.json')).get().onboarding).toEqual({ step: 'welcome', finishedAt: null, closedAt: null });
  });

  it('persists progress and what was proven across runs', () => {
    const file = join(dir, 'nested', 's.json');
    new SetupStateFile(file).update((s) => ({
      ...s,
      onboarding: { step: 'speech', finishedAt: null, closedAt: 5 },
      systemAudioHeardAt: 7,
      claudeLastOk: { backend: 'anthropic-api', at: 9 },
      speechVerified: { deepgram: { provider: 'deepgram', ok: true, at: 3 } },
      soundCheckMeetings: ['m1'],
    }));
    expect(new SetupStateFile(file).get()).toEqual({
      onboarding: { step: 'speech', finishedAt: null, closedAt: 5 },
      systemAudioHeardAt: 7,
      claudeLastOk: { backend: 'anthropic-api', at: 9 },
      speechVerified: { deepgram: { provider: 'deepgram', ok: true, at: 3 } },
      soundCheckMeetings: ['m1'],
    });
  });

  it('a corrupt or hand-edited file falls back field by field instead of failing', () => {
    writeFileSync(join(dir, 's.json'), '{ not json');
    expect(new SetupStateFile(join(dir, 's.json')).get().onboarding.step).toBe('welcome');
    expect(
      sanitizeSetupState({
        onboarding: { step: 'nonsense', finishedAt: 'yes', closedAt: 4 },
        speechVerified: { deepgram: { ok: true }, unknown: { ok: true, at: 1 }, soniox: { ok: false, code: 'auth', message: 'no', at: 2 } },
        claudeLastOk: { backend: 'gpt', at: 1 },
        systemAudioHeardAt: -1,
        soundCheckMeetings: ['a', 3, ''],
        extra: 'dropped',
      }),
    ).toEqual({
      onboarding: { step: 'welcome', finishedAt: null, closedAt: 4 },
      speechVerified: { soniox: { provider: 'soniox', ok: false, code: 'auth', message: 'no', at: 2 } },
      claudeLastOk: null,
      systemAudioHeardAt: null,
      soundCheckMeetings: ['a'],
    });
  });
});

/* ------------------------------------------------------------ capture test */

type FakeSourceScript = {
  /** Rejects `start` with this error (the helper exited before capturing). */
  startError?: PipelineError;
  /** `start` never settles (the microphone prompt is still open). */
  hang?: boolean;
  /** Sample value per channel for each frame; a function gets the time since start. */
  values?: Record<number, number | ((ms: number) => number)>;
  /** Capture dies this long after start. */
  dieAfterMs?: number;
};

/** A clock the capture test sleeps on, and an audio source that produces a frame per channel every 20 ms of it. */
function captureRig(script: FakeSourceScript) {
  let now = 0;
  let frameListeners: ((f: AudioFrame) => void)[] = [];
  let errorListeners: ((e: PipelineError) => void)[] = [];
  let startedAt: number | null = null;
  let stopped = 0;
  let lastFrameAt = 0;
  const scenarios: string[] = [];
  const tones: number[] = [];
  const pump = (): void => {
    if (startedAt === null || stopped) return;
    for (; lastFrameAt + 20 <= now; lastFrameAt += 20) {
      const since = lastFrameAt - startedAt;
      if (script.dieAfterMs !== undefined && since >= script.dieAfterMs) {
        errorListeners.forEach((cb) => cb(new PipelineError('audio-failed', 'Audio capture stopped unexpectedly.')));
        startedAt = null;
        return;
      }
      for (const [channel, value] of Object.entries(script.values ?? {})) {
        const pcm = Buffer.alloc(FRAME_BYTES);
        const v = typeof value === 'function' ? value(since) : value;
        for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(v, i);
        frameListeners.forEach((cb) => cb({ channel: Number(channel), timestampMs: since, pcm }));
      }
    }
  };
  const source: AudioSource = {
    onFrame: (cb) => void frameListeners.push(cb),
    onEvent: () => {},
    onError: (cb) => void errorListeners.push(cb),
    start: () => {
      if (script.hang) return new Promise(() => {});
      if (script.startError) return Promise.reject(script.startError);
      startedAt = now;
      lastFrameAt = now;
      return Promise.resolve();
    },
    stop: async () => {
      stopped++;
    },
  };
  return {
    deps: {
      createSource: (scenario: 'online' | 'room') => {
        scenarios.push(scenario);
        frameListeners = [];
        errorListeners = [];
        return source;
      },
      playTone: () => {
        tones.push(now);
        return { done: new Promise<void>((resolve) => setTimeout(resolve, 0)), stop: () => {} };
      },
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
        pump();
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    },
    scenarios,
    tones,
    stopped: () => stopped,
    elapsed: () => now,
  };
}

describe('runCaptureTest', () => {
  const quick = { startTimeoutMs: 50, listenMs: 2_000, promptListenMs: 6_000, minRunMs: 400, toneGapMs: 300 };

  it('granted: the tone is played and captured; the test ends as soon as it has heard it', async () => {
    const rig = captureRig({ values: { 0: 60, 1: (ms) => (ms >= 500 ? 4000 : 0) } });
    const result = await runCaptureTest(rig.deps, { ...quick, systemAudio: true, expectPrompt: false });
    expect(result.microphone.outcome).toBe('captured');
    expect(result.systemAudio).toMatchObject({ outcome: 'captured' });
    expect(result.systemAudio!.peak).toBeCloseTo(4000 / 32768, 3);
    expect(result.error).toBeNull();
    expect(rig.scenarios).toEqual(['online']);
    expect(rig.tones.length).toBeGreaterThanOrEqual(1);
    expect(rig.elapsed()).toBeLessThan(1_000);
    expect(rig.stopped()).toBe(1);
  });

  it('system audio delivers only zeros although the tone played: silent, never "working"', async () => {
    const rig = captureRig({ values: { 0: 60, 1: 0 } });
    const result = await runCaptureTest(rig.deps, { ...quick, systemAudio: true, expectPrompt: false });
    expect(result.systemAudio).toEqual({ outcome: 'silent', peak: 0 });
    expect(result.microphone.outcome).toBe('captured');
    expect(rig.elapsed()).toBeGreaterThanOrEqual(2_000);
    expect(rig.tones.length).toBeGreaterThan(1); // repeated while listening
  });

  it('undetermined: keeps playing the tone while the system prompt may be open, and catches the sound once it is allowed', async () => {
    const rig = captureRig({ values: { 0: 60, 1: (ms) => (ms >= 4_000 ? 3000 : 0) } });
    const result = await runCaptureTest(rig.deps, { ...quick, systemAudio: true, expectPrompt: true });
    expect(result.systemAudio!.outcome).toBe('captured');
    expect(rig.elapsed()).toBeGreaterThanOrEqual(4_000);
    expect(rig.elapsed()).toBeLessThan(6_000);
  });

  it('microphone denied: the helper exits before capturing', async () => {
    const rig = captureRig({ startError: new PipelineError('mic-permission', 'Microphone permission is missing.') });
    const result = await runCaptureTest(rig.deps, { ...quick, systemAudio: false, expectPrompt: false });
    expect(result.microphone.outcome).toBe('denied');
    expect(result.systemAudio).toBeNull();
    expect(result.error).toEqual({ code: 'mic-permission', message: 'Microphone permission is missing.' });
    expect(rig.scenarios).toEqual(['room']);
    expect(rig.tones).toEqual([]);
    expect(rig.stopped()).toBe(1);
  });

  it('system audio denied (reported at the next start of the helper)', async () => {
    const rig = captureRig({ startError: new PipelineError('system-audio-permission', 'System audio recording permission is missing.') });
    const result = await runCaptureTest(rig.deps, { ...quick, systemAudio: true, expectPrompt: false });
    expect(result.systemAudio!.outcome).toBe('denied');
    expect(result.microphone.outcome).not.toBe('captured'); // nothing was captured, so nothing is claimed
    expect(result.error?.code).toBe('system-audio-permission');
  });

  it('the microphone prompt is not answered in time: waiting, not a failure', async () => {
    const rig = captureRig({ hang: true });
    const result = await runCaptureTest(rig.deps, { ...quick, systemAudio: true, expectPrompt: true });
    expect(result.microphone.outcome).toBe('waiting');
    expect(result.systemAudio!.outcome).toBe('waiting');
    expect(rig.stopped()).toBe(1);
  });

  it('M4-D-09: asked to speak, a quiet room does not pass; a voice above the room\'s noise does', async () => {
    // Room noise only, for the whole time given to speak.
    const quietRoom = captureRig({ values: { 0: 60 } });
    const unheard = await runCaptureTest(quietRoom.deps, { ...quick, systemAudio: false, expectPrompt: false, requireSpeech: true, speechTimeoutMs: 3_000 });
    expect(unheard.microphone.outcome).toBe('unheard');
    expect(quietRoom.elapsed()).toBeGreaterThanOrEqual(3_000);

    // The same room, and the user speaks after a second: passes at once, well before the timeout.
    const spoken = captureRig({ values: { 0: (ms) => (ms >= 1_000 && ms < 1_800 ? 3000 : 60) } });
    const heard = await runCaptureTest(spoken.deps, { ...quick, systemAudio: false, expectPrompt: false, requireSpeech: true, speechTimeoutMs: 8_000 });
    expect(heard.microphone.outcome).toBe('captured');
    expect(spoken.elapsed()).toBeLessThan(2_000);

    // A loud but steady hum is the room, not a voice.
    const hum = captureRig({ values: { 0: 5000 } });
    expect((await runCaptureTest(hum.deps, { ...quick, systemAudio: false, expectPrompt: false, requireSpeech: true, speechTimeoutMs: 2_000 })).microphone.outcome).toBe('unheard');

    // Without the request to speak, anything that is not silence still passes (the system-audio tone test).
    const plain = captureRig({ values: { 0: 60 } });
    expect((await runCaptureTest(plain.deps, { ...quick, systemAudio: false, expectPrompt: false })).microphone.outcome).toBe('captured');
  });

  it('SpeechDetector: needs a rise of about 12 dB over the floor, a minimum loudness, and several frames', () => {
    const feed = (peaks: number[]): boolean => {
      const d = new SpeechDetector();
      peaks.forEach((p) => d.add(p));
      return d.heard();
    };
    const room = (n: number, level = 0.002): number[] => Array.from({ length: n }, () => level);
    expect(feed(room(100))).toBe(false);
    expect(feed([...room(90), ...Array.from({ length: 20 }, () => 0.1)])).toBe(true);
    // Start-up is not the room: padded silence and the first 0.3 s of the device are left out of the floor.
    expect(feed([0, 0, 0, 0.4, 0.4, 0.4, ...room(120)])).toBe(false);
    // A few key presses or a short knock are not a voice.
    expect(feed([...room(90), 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, ...room(10)])).toBe(false);
    // One click or cough of two frames is not a voice.
    expect(feed([...room(60), 0.5, 0.5, ...room(20)])).toBe(false);
    // Louder than the floor, but too faint to be someone speaking to the microphone.
    expect(feed([...room(90, 0.0005), ...Array.from({ length: 20 }, () => 0.02)])).toBe(false);
    // In a noisy room the bar rises with the room.
    expect(feed([...room(90, 0.02), ...Array.from({ length: 20 }, () => 0.05)])).toBe(false);
    expect(feed([...room(90, 0.02), ...Array.from({ length: 20 }, () => 0.2)])).toBe(true);
    // Too little heard to know the floor yet.
    expect(feed(Array.from({ length: 10 }, () => 0.3))).toBe(false);
  });

  it('a microphone that delivers only zeros is silent (muted or wrong input)', async () => {
    const rig = captureRig({ values: { 0: 0 } });
    const result = await runCaptureTest(rig.deps, { ...quick, systemAudio: false, expectPrompt: false });
    expect(result.microphone).toEqual({ outcome: 'silent', peak: 0 });
  });

  it('the helper missing, or capture dying mid-test, is a failure with the reason', async () => {
    const missing = captureRig({ startError: new PipelineError('audio-failed', 'The audio helper has not been built.') });
    expect(await runCaptureTest(missing.deps, { ...quick, systemAudio: true, expectPrompt: false })).toMatchObject({
      microphone: { outcome: 'failed' },
      systemAudio: { outcome: 'failed' },
      error: { code: 'audio-failed' },
    });
    const dies = captureRig({ values: { 0: 60, 1: 0 }, dieAfterMs: 200 });
    const result = await runCaptureTest(dies.deps, { ...quick, systemAudio: true, expectPrompt: false });
    expect(result.error?.code).toBe('audio-failed');
    expect(result.systemAudio!.outcome).toBe('failed');
  });
});

/* ------------------------------------------------------------------ sounds */

describe('generated sounds', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'nt-sounds-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('the test tone is audible, short and never silent for long', () => {
    const pcm = tonePcm(600);
    expect(pcm.length).toBe(16_000 * 0.6 * 2);
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
    expect(peak).toBeGreaterThan(6000);
    expect(peak).toBeLessThan(10_000);
    const tone = ensureToneFile(dir);
    expect(tone).toMatchObject({ kind: 'tone', durationMs: 600 });
    expect(parseWav(readFileSync(tone.file)).info).toMatchObject({ channels: 1, sampleRate: 16_000, bitsPerSample: 16 });
  });

  it('the spoken sample is made once with the system voice, and reused', async () => {
    const synthesize = vi.fn(async (_text: string, file: string) => {
      const header = Buffer.alloc(44);
      header.write('RIFF', 0); header.writeUInt32LE(36 + 44_100 * 2, 4); header.write('WAVEfmt ', 8);
      header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
      header.writeUInt32LE(22_050, 24); header.writeUInt32LE(44_100, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
      header.write('data', 36); header.writeUInt32LE(44_100 * 2, 40);
      writeFileSync(file, Buffer.concat([header, Buffer.alloc(44_100 * 2, 1)])); // 2 s at 22.05 kHz
      return true;
    });
    const first = await ensureSpeechSample({ dir, synthesizeSpeech: synthesize });
    expect(first).toMatchObject({ kind: 'speech', durationMs: 2000 });
    expect(synthesize.mock.calls[0]![0]).toMatch(/sound check/);
    const again = await ensureSpeechSample({ dir, synthesizeSpeech: synthesize });
    expect(again.file).toBe(first.file);
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it('a system without a voice gets tones instead, and says so', async () => {
    const sample = await ensureSpeechSample({ dir, synthesizeSpeech: async () => false });
    expect(sample.kind).toBe('tone');
    expect(sample.durationMs).toBeGreaterThan(2000);
    expect(parseWav(readFileSync(sample.file)).data.length).toBeGreaterThan(0);
  });
});

/* --------------------------------------------------------------- the service */

function serviceRig(options: SetupOptions = {}, env: { mic?: PermissionState; system?: PermissionState; helper?: boolean; liveMeetings?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nt-setup-'));
  const secrets = new FakeSecureStore();
  const settings = new SettingsStore(join(dir, 'settings.json'), secrets);
  const stateFile = new SetupStateFile(join(dir, 'setup-state.json'));
  let now = 10_000;
  let session: SessionSnapshot = IDLE_SESSION;
  let llmStatus: LlmStatus = llm('unknown');
  const events: SetupUiEvent[] = [];
  const deleted: string[] = [];
  const played: string[] = [];
  const stopPlayback = vi.fn();
  const clipboard: string[] = [];
  let verifyResult: VerifySttResult = { ok: true };
  const verify = vi.fn(async () => verifyResult);
  let nextStart: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: 'check-1', scenario: 'online', startedAt: 1 };
  const controller = {
    getState: () => session,
    startLive: vi.fn(async () => (session = nextStart)),
    stop: vi.fn(async () => (session = IDLE_SESSION)),
  };
  const monitor = { end: vi.fn(), endFor: vi.fn() };
  let captureScript: FakeSourceScript = { values: { 0: 50, 1: 2000 } };
  let lastRig: ReturnType<typeof captureRig> | null = null;
  const service = new SetupService({
    stateFile,
    platform: {
      paths: { audioHelperBinary: () => (env.helper === false ? null : '/helper') } as never,
      permissions: { microphone: () => env.mic ?? 'granted', systemAudio: async () => env.system ?? 'granted' },
      sound: {
        play: (file) => {
          played.push(file);
          return { done: Promise.resolve(), stop: stopPlayback };
        },
        synthesizeSpeech: async () => false,
      },
      claudeBinary: () => '/Applications/Note Taker.app/x/claude',
      shellCommand: posixShellCommand,
    },
    settings,
    llm: { status: () => llmStatus },
    controller,
    createAudioSource: (scenario) => {
      lastRig = captureRig(captureScript);
      return lastRig.deps.createSource(scenario);
    },
    monitor,
    deleteMeeting: async (id) => {
      if (session.meetingId === id && session.status !== 'idle') throw new Error('Stop the session before deleting its meeting.');
      deleted.push(id);
    },
    hasLiveMeetings: () => env.liveMeetings === true,
    broadcast: (event) => events.push(event),
    writeClipboard: (text) => clipboard.push(text),
    verifySttKey: verify,
    soundDir: join(dir, 'sounds'),
    options,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      // The fake audio source runs on its own clock: keep it in step, so frames arrive as time passes.
      if (lastRig) await lastRig.deps.sleep(ms);
      else await new Promise((resolve) => setTimeout(resolve, 0));
    },
    captureTest: { startTimeoutMs: 50, listenMs: 600, promptListenMs: 600, minRunMs: 100, toneGapMs: 100 },
    soundCheckTailMs: 10,
  });
  return {
    service, settings, stateFile, events, deleted, played, stopPlayback, clipboard, verify, controller, monitor, secrets,
    setSession: (next: SessionSnapshot) => (session = next),
    setLlm: (next: LlmStatus) => (llmStatus = next),
    setVerify: (next: VerifySttResult) => (verifyResult = next),
    setNextStart: (next: SessionSnapshot) => (nextStart = next),
    setCapture: (next: FakeSourceScript) => (captureScript = next),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('SetupService', () => {
  let rig: ReturnType<typeof serviceRig>;
  afterEach(() => rig?.cleanup());
  const states = async (): Promise<Record<string, string>> => Object.fromEntries((await rig.service.view()).status.items.map((i) => [i.id, i.state]));

  it('a first launch: onboarding shows by itself; nothing is claimed ready that was not proven', async () => {
    rig = serviceRig({}, { mic: 'undetermined', system: 'undetermined' });
    const view = await rig.service.view();
    expect(view.autoShow).toBe(true);
    expect(view.onboarding).toEqual({ step: 'welcome', finishedAt: null, closedAt: null });
    expect(await states()).toEqual({ capture: 'ready', microphone: 'not-set-up', 'system-audio': 'not-set-up', speech: 'not-set-up', claude: 'unverified' });
  });

  it('a returning user sees nothing: finished, closed, or with meetings from before onboarding existed', async () => {
    rig = serviceRig();
    await rig.service.setProgress({ finished: true });
    expect((await rig.service.view()).autoShow).toBe(false);
    rig.cleanup();
    rig = serviceRig();
    await rig.service.setProgress({ closed: true });
    expect((await rig.service.view()).autoShow).toBe(false);
    rig.cleanup();
    rig = serviceRig({}, { liveMeetings: true });
    expect((await rig.service.view()).autoShow).toBe(false);
    rig.cleanup();
    rig = serviceRig({ autoShowOff: true });
    expect((await rig.service.view()).autoShow).toBe(false);
  });

  it('progress is saved and announced; "Set up again" starts over without touching what was proven', async () => {
    rig = serviceRig();
    await rig.service.setProgress({ step: 'speech' });
    expect(rig.stateFile.get().onboarding.step).toBe('speech');
    expect(rig.events.at(-1)).toMatchObject({ type: 'setup.changed', view: { onboarding: { step: 'speech' } } });
    await rig.service.setProgress({ finished: true });
    rig.service.systemAudioHeard();
    const again = await rig.service.setProgress({ restart: true });
    expect(again.onboarding).toEqual({ step: 'welcome', finishedAt: null, closedAt: null });
    expect(again.status.systemAudio.heardAt).not.toBeNull();
    // Closing after having finished does not turn "finished" into "closed".
    await rig.service.setProgress({ finished: true });
    expect((await rig.service.setProgress({ closed: true })).onboarding.closedAt).toBeNull();
  });

  it('reads permissions through the platform and survives a platform that throws', async () => {
    rig = serviceRig({}, { mic: 'denied', system: 'denied' });
    expect(await states()).toMatchObject({ microphone: 'problem', 'system-audio': 'problem' });
    rig.cleanup();
    rig = serviceRig();
    (rig.service as unknown as { deps: { platform: { permissions: { microphone: () => never; systemAudio: () => Promise<never> } } } }).deps.platform.permissions = {
      microphone: () => {
        throw new Error('no API');
      },
      systemAudio: async () => {
        throw new Error('helper crashed');
      },
    };
    expect(await states()).toMatchObject({ microphone: 'unverified', 'system-audio': 'unverified' });
  });

  it('the capture helper missing is reported', async () => {
    rig = serviceRig({}, { helper: false });
    expect((await states()).capture).toBe('problem');
  });

  it('the speech key check stores a real answer; a replaced or removed key is no longer "checked"', async () => {
    rig = serviceRig();
    rig.settings.apply({ providerKeys: { 'stt.deepgram': 'dg-SECRET' } });
    expect((await states()).speech).toBe('unverified');
    expect((await rig.service.verifySpeech()).status.speech.verification).toMatchObject({ provider: 'deepgram', ok: true });
    expect(rig.verify).toHaveBeenCalledWith('deepgram', expect.objectContaining({ url: undefined }));
    expect((await states()).speech).toBe('ready');
    expect(JSON.stringify(rig.stateFile.get())).not.toContain('SECRET');

    rig.settings.apply({ providerKeys: { 'stt.deepgram': 'dg-OTHER' } });
    rig.service.settingsChanged({ providerKeys: { 'stt.deepgram': 'dg-OTHER' } });
    expect((await states()).speech).toBe('unverified');

    rig.setVerify({ ok: false, code: 'auth', message: 'Deepgram did not accept this key.' });
    expect((await rig.service.verifySpeech()).status.items.find((i) => i.id === 'speech')).toMatchObject({ state: 'problem', text: 'Deepgram did not accept this key.' });
    // A key of another provider changing leaves this one's answer alone.
    rig.service.settingsChanged({ providerKeys: { 'stt.soniox': 'x' } });
    expect((await states()).speech).toBe('problem');
  });

  it('an unreachable service is shown now but not remembered as a verdict on the key', async () => {
    rig = serviceRig();
    rig.settings.apply({ providerKeys: { 'stt.deepgram': 'dg' } });
    rig.setVerify({ ok: false, code: 'network', message: 'Deepgram could not be reached.' });
    const view = await rig.service.verifySpeech();
    expect(view.status.items.find((i) => i.id === 'speech')).toMatchObject({ state: 'unverified', text: 'Deepgram could not be reached.' });
    expect(rig.stateFile.get().speechVerified).toEqual({});
  });

  it('the development provider override is what the status describes', async () => {
    rig = serviceRig({ sttProvider: 'mock' });
    expect((await rig.service.view()).status.speech.provider).toBe('mock');
    expect((await states()).speech).toBe('demo');
  });

  it('a Claude request that worked is remembered for the next run', async () => {
    rig = serviceRig();
    rig.setLlm(llm('ready'));
    await rig.service.view();
    expect(rig.stateFile.get().claudeLastOk).toEqual({ backend: 'claude-subscription', at: 10_000 });
    rig.setLlm(llm('unknown'));
    expect((await states()).claude).toBe('ready');
    rig.setLlm(llm('error', 'not-logged-in'));
    expect((await states()).claude).toBe('not-set-up');
  });

  it('shows and copies the one-time sign-in command for the bundled executable; it never runs it', async () => {
    rig = serviceRig();
    const command = "'/Applications/Note Taker.app/x/claude' auth login";
    expect((await rig.service.view()).claudeSignInCommand).toBe(command);
    rig.service.copySignInCommand();
    expect(rig.clipboard).toEqual([command]);
    rig.cleanup();
    rig = serviceRig({ claudePath: '/opt/claude' });
    expect(rig.service.signInCommand()).toBe('/opt/claude auth login');
  });

  it('capture test: captured system audio is recorded as proof, and the status follows', async () => {
    rig = serviceRig();
    expect((await states())['system-audio']).toBe('unverified');
    rig.setCapture({ values: { 0: 50, 1: (ms) => (ms >= 400 ? 2000 : 0) } }); // silent until the tone has played
    const result = await rig.service.testCapture({ systemAudio: true });
    expect(result.systemAudio).toMatchObject({ outcome: 'captured' });
    expect(result.view.status.systemAudio.heardAt).toBe(rig.stateFile.get().systemAudioHeardAt);
    expect(result.view.status.items.find((i) => i.id === 'system-audio')!.state).toBe('ready');
    expect(rig.played.length).toBeGreaterThanOrEqual(1);
    expect(rig.played[0]).toMatch(/test-tone\.wav$/);
    expect(rig.monitor.endFor).toHaveBeenCalledWith(null);
    expect(rig.events.at(-1)?.type).toBe('setup.changed');
  });

  it('capture test: silence proves nothing, so nothing is recorded', async () => {
    rig = serviceRig();
    rig.setCapture({ values: { 0: 50, 1: 0 } });
    const result = await rig.service.testCapture({ systemAudio: true });
    expect(result.systemAudio).toEqual({ outcome: 'silent', peak: 0 });
    expect(rig.stateFile.get().systemAudioHeardAt).toBeNull();
    expect(result.view.status.items.find((i) => i.id === 'system-audio')!.state).toBe('unverified');
  });

  it('capture test: a denied microphone is reported with the error of a failed Start', async () => {
    rig = serviceRig();
    rig.setCapture({ startError: new PipelineError('mic-permission', 'Microphone permission is missing.') });
    const result = await rig.service.testCapture({ systemAudio: false });
    expect(result.microphone.outcome).toBe('denied');
    expect(result.error?.code).toBe('mic-permission');
  });

  it('capture test: "say a few words" is passed on, except when the input is a recording', async () => {
    rig = serviceRig();
    rig.setCapture({ values: { 0: 60 } });
    expect((await rig.service.testCapture({ systemAudio: false, speak: true })).microphone.outcome).toBe('unheard');
    rig.cleanup();
    rig = serviceRig({ recording: true });
    rig.setCapture({ values: { 0: 60 } });
    expect((await rig.service.testCapture({ systemAudio: false, speak: true })).microphone.outcome).toBe('captured');
  });

  it('capture test: refused while a session runs', async () => {
    rig = serviceRig();
    rig.setSession({ ...IDLE_SESSION, status: 'listening', meetingId: 'm1' });
    await expect(rig.service.testCapture({ systemAudio: true })).rejects.toThrow(/already running/);
  });

  it('with a recording as input nothing is played through the speakers and nothing is recorded as proof', async () => {
    rig = serviceRig({ recording: true });
    const result = await rig.service.testCapture({ systemAudio: true });
    expect(result.systemAudio!.outcome).toBe('captured');
    expect(rig.played).toEqual([]);
    expect(rig.stateFile.get().systemAudioHeardAt).toBeNull();
  });

  it('sound check: a real session titled "Sound check" while the sample plays; it stops by itself and its meeting is thrown away', async () => {
    rig = serviceRig();
    const check = await rig.service.soundCheck('start');
    expect(rig.controller.startLive).toHaveBeenCalledWith({ title: 'Sound check', scenario: 'online' });
    expect(check).toMatchObject({ running: true, meetingId: 'check-1', error: null });
    // No English voice in this rig: tones, and the UI is told.
    expect(check.sample).toBe('tone');
    expect(rig.played).toHaveLength(1);
    expect(rig.service.isSoundCheck({ meetingId: 'check-1' })).toBe(true);
    expect(rig.service.isSoundCheck({ meetingId: 'a-real-meeting' })).toBe(false);
    expect(rig.stateFile.get().soundCheckMeetings).toEqual(['check-1']);

    await vi.waitFor(() => expect(rig.controller.stop).toHaveBeenCalledTimes(1));
    rig.service.sessionChanged(IDLE_SESSION);
    expect(rig.deleted).toEqual([]); // kept while the step shows its captions
    expect(await rig.service.soundCheck('stop')).toMatchObject({ running: false, meetingId: null });
    expect(rig.deleted).toEqual(['check-1']);
    expect(rig.stateFile.get().soundCheckMeetings).toEqual([]);
  });

  it('sound check: stopping mid-sample stops the sound and the session, then deletes the meeting', async () => {
    rig = serviceRig();
    await rig.service.soundCheck('start');
    await rig.service.soundCheck('stop');
    expect(rig.stopPlayback).toHaveBeenCalled();
    expect(rig.controller.stop).toHaveBeenCalled();
    expect(rig.deleted).toEqual(['check-1']);
  });

  it('sound check: a start that fails (a refused permission) comes back as that error, and leaves nothing behind', async () => {
    rig = serviceRig();
    rig.setNextStart({ ...IDLE_SESSION, status: 'error', mode: 'live', error: { code: 'system-audio-permission', message: 'System audio recording permission is missing.' } });
    const check = await rig.service.soundCheck('start');
    expect(check).toMatchObject({ running: false, meetingId: null, error: { code: 'system-audio-permission' } });
    expect(rig.played).toEqual([]);
    expect(rig.stateFile.get().soundCheckMeetings).toEqual([]);
  });

  it('sound check: refused while a meeting runs; a meeting left by a run that quit is deleted at the next chance', async () => {
    rig = serviceRig();
    rig.setSession({ ...IDLE_SESSION, status: 'listening', meetingId: 'real' });
    await expect(rig.service.soundCheck('start')).rejects.toThrow(/already running/);
    rig.setSession(IDLE_SESSION);
    rig.stateFile.update((s) => ({ ...s, soundCheckMeetings: ['left-over'] }));
    await rig.service.removeSoundCheckMeetings();
    expect(rig.deleted).toEqual(['left-over']);
  });

  it('a session that ends takes the level meter with it; one that fails refreshes the status', async () => {
    rig = serviceRig();
    rig.service.sessionChanged({ ...IDLE_SESSION, status: 'listening', meetingId: 'm1' });
    expect(rig.monitor.end).not.toHaveBeenCalled();
    rig.service.sessionChanged({ ...IDLE_SESSION, status: 'error', error: { code: 'mic-permission', message: 'x' } });
    expect(rig.monitor.end).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(rig.events.some((e) => e.type === 'setup.changed')).toBe(true));
  });

  it('reads its development switches from the environment', () => {
    expect(setupOptionsFromEnv({ NOTE_TAKER_AUDIO_FILE: '/x.wav', NOTE_TAKER_LLM_BACKEND: 'fake', NOTE_TAKER_ONBOARDING: 'off', NOTE_TAKER_STT_PROVIDER: 'mock' }, false)).toMatchObject({
      recording: true,
      llmFake: true,
      autoShowOff: true,
      sttProvider: 'mock',
    });
    // A packaged app never uses the fake Claude or another Claude executable.
    expect(setupOptionsFromEnv({ NOTE_TAKER_LLM_BACKEND: 'fake', NOTE_TAKER_CLAUDE_PATH: '/x' }, true)).toMatchObject({ llmFake: false, claudePath: null, autoShowOff: false });
  });
});

describe('sound check in demo mode (M4-D-03)', () => {
  it('the prepared text is the sample\'s own sentences, in order, on the system-audio channel', () => {
    expect(SOUND_CHECK_LINES.map((line) => line.text).join(' ')).toBe(SOUND_CHECK_TEXT);
    expect(SOUND_CHECK_LINES.length).toBe(3);
    expect(SOUND_CHECK_LINES.every((line) => line.channel === 1 && line.language === 'en')).toBe(true);
    const starts = SOUND_CHECK_LINES.map((line) => line.startMs);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    expect(starts.at(-1)!).toBeLessThan(8_000); // inside the spoken sample
  });

  it('only the demo service, and only while a sound check starts, gets that text; every other session is untouched', async () => {
    const real = { marker: 'the pipeline\'s own provider' } as never;
    const factory = { createSttProvider: () => real, createAudioSource: () => ({}) as never, createAssembler: () => ({}) as never };
    let starting = false;
    let provider = 'mock';
    const wrapped = withSoundCheckDemo(factory, { starting: () => starting, provider: () => provider });
    const ctx = {} as never;
    expect(wrapped.createSttProvider(ctx)).toBe(real); // an ordinary demo meeting keeps its long sample conversation
    starting = true;
    provider = 'deepgram';
    expect(wrapped.createSttProvider(ctx)).toBe(real); // a real service hears the sample itself
    provider = 'mock';
    const demo = wrapped.createSttProvider(ctx);
    expect(demo).not.toBe(real);
    const finals: string[] = [];
    demo.on('final', (segment) => finals.push(segment.text));
    await demo.start({ channels: 2, language: 'en', keyterms: [] });
    for (let i = 0; i < 600; i++) {
      // 12 s of audio on both channels, as a session delivers it
      demo.pushAudio(0, Buffer.alloc(FRAME_BYTES));
      demo.pushAudio(1, Buffer.alloc(FRAME_BYTES));
    }
    await demo.stop();
    expect(finals.join(' ')).toBe(SOUND_CHECK_TEXT);
  });
});
