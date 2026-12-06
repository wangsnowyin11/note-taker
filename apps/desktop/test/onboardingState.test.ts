/** The onboarding reducer and its reading of the setup status (M4-A). */
import { describe, expect, it } from 'vitest';
import { ONBOARDING_PATH, ONBOARDING_STEP_IDS, type CaptureOutcome, type CaptureTestResult, type SetupItem, type SetupStatus, type SetupView, type SoundCheckState } from '@shared/index';
import { appReducer, INITIAL_APP_STATE } from '../src/renderer/src/state/app';
import {
  captureCopy,
  ITEM_STATE_LABEL,
  visibleItems,
  initialOnboarding,
  nextStep,
  onboardingReducer,
  previousStep,
  splitReady,
  stepDone,
  stepMark,
  STEP_TITLES,
  type OnboardingAction,
  type OnboardingUi,
} from '../src/renderer/src/state/onboarding';
import { emptyTranscript } from '../src/renderer/src/state/transcript';

const run = (actions: OnboardingAction[], from: OnboardingUi = initialOnboarding()): OnboardingUi => actions.reduce(onboardingReducer, from);

function status(states: Partial<Record<SetupItem['id'], SetupItem['state']>> = {}): SetupStatus {
  const steps = { capture: 'permissions', microphone: 'permissions', 'system-audio': 'permissions', speech: 'speech', claude: 'claude' } as const;
  const items = (Object.keys(steps) as SetupItem['id'][]).map((id) => ({ id, label: id, state: states[id] ?? 'ready', text: `${id} text`, step: steps[id] }));
  return {
    checkedAt: 1,
    capture: { helperPresent: true, recording: false },
    microphone: 'granted',
    systemAudio: { permission: 'granted', heardAt: 1 },
    speech: { provider: 'deepgram', label: 'Deepgram', needsKey: true, keyStored: true, verification: null },
    claude: { status: { backend: 'claude-subscription', state: 'ready', error: null, model: 'm' }, lastOkAt: null, fake: false },
    items,
    canStart: true,
    complete: items.every((i) => i.state === 'ready'),
  };
}
const view = (s: SetupStatus): SetupView => ({ status: s, onboarding: { step: 'welcome', finishedAt: null, closedAt: null }, autoShow: true, claudeSignInCommand: 'claude auth login' });
const captureResult = (mic: CaptureOutcome, system: CaptureOutcome | null): CaptureTestResult => ({
  microphone: { outcome: mic, peak: 0.1 },
  systemAudio: system ? { outcome: system, peak: 0.1 } : null,
  error: null,
  view: view(status()),
});
const check = (overrides: Partial<SoundCheckState> = {}): SoundCheckState => ({ running: true, meetingId: 'check', sample: 'speech', sampleText: 'Hello.', durationMs: 5000, error: null, ...overrides });

describe('steps', () => {
  it('four screens lead to a first caption; translation is a fifth that is not on that path', () => {
    expect(ONBOARDING_PATH).toEqual(['welcome', 'speech', 'permissions', 'done']);
    expect(ONBOARDING_STEP_IDS).toEqual([...ONBOARDING_PATH, 'claude']);
    for (const step of ONBOARDING_STEP_IDS) expect(STEP_TITLES[step]).not.toBe('');
    expect(STEP_TITLES.claude).toBe('Translation and summaries');
    expect(nextStep('welcome')).toBe('speech');
    expect(nextStep('permissions')).toBe('done');
    expect(nextStep('done')).toBe('done');
    expect(previousStep('welcome')).toBe('welcome');
    expect(previousStep('done')).toBe('permissions');
    // Translation is opened from Ready and leads back to it.
    expect(previousStep('claude')).toBe('done');
    expect(nextStep('claude')).toBe('done');
  });

  it('next, back and goto move through them; every step can be left without doing it', () => {
    let ui = initialOnboarding();
    const visited = [ui.step];
    for (let i = 0; i < 10; i++) visited.push((ui = onboardingReducer(ui, { type: 'next' })).step);
    expect(visited.slice(0, 4)).toEqual([...ONBOARDING_PATH]);
    expect(ui.step).toBe('done');
    expect(run([{ type: 'back' }, { type: 'back' }], ui).step).toBe('speech');
    expect(run([{ type: 'goto', step: 'speech' }]).step).toBe('speech');
    const same = initialOnboarding('speech');
    expect(onboardingReducer(same, { type: 'goto', step: 'speech' })).toBe(same);
  });

  it('opens where asked (a failed Start, a line of the summary)', () => {
    expect(initialOnboarding('permissions').step).toBe('permissions');
  });
});

describe('step marks follow the status, never the clicks', () => {
  it('a step is done only when every item of it is proven or a labelled stand-in', () => {
    expect(stepMark('permissions', status())).toBe('ok');
    expect(stepMark('permissions', status({ 'system-audio': 'unverified' }))).toBe('todo');
    expect(stepMark('permissions', status({ microphone: 'not-set-up' }))).toBe('todo');
    expect(stepMark('permissions', status({ microphone: 'problem', 'system-audio': 'unverified' }))).toBe('problem');
    expect(stepMark('speech', status({ speech: 'demo' }))).toBe('ok');
    expect(stepMark('claude', status({ claude: 'not-set-up' }))).toBe('todo');
    expect(stepMark('welcome', status())).toBe('none');
    expect(stepMark('speech', null)).toBe('none');
  });

  it('the button says Continue when the step is done and offers to skip otherwise', () => {
    const ui = initialOnboarding();
    expect(stepDone('welcome', null, ui, 0)).toBe(true);
    expect(stepDone('permissions', status({ 'system-audio': 'unverified' }), ui, 0)).toBe(false);
    expect(stepDone('permissions', status(), ui, 0)).toBe(true);
    expect(stepDone('speech', status({ speech: 'not-set-up' }), ui, 0)).toBe(false);
    // Running a test is not enough: only the status of the main process counts.
    const tested = run([{ type: 'capture.started', what: 'system-audio' }, { type: 'capture.finished', result: captureResult('captured', 'silent') }]);
    expect(stepDone('permissions', status({ 'system-audio': 'unverified' }), tested, 0)).toBe(false);
  });

  it('the sound screen is done when the sentence has played AND text arrived, or when both lines are proven already', () => {
    const unproven = status({ 'system-audio': 'unverified' });
    const playing = run([{ type: 'soundCheck.starting' }, { type: 'soundCheck.started', check: check() }]);
    expect(stepDone('permissions', unproven, playing, 2)).toBe(false);
    const finished = onboardingReducer(playing, { type: 'soundCheck.sessionEnded' });
    expect(stepDone('permissions', unproven, finished, 0)).toBe(false);
    expect(stepDone('permissions', unproven, finished, 2)).toBe(true);
    expect(stepDone('permissions', status(), initialOnboarding(), 0)).toBe(true);
  });

  it('"Audio capture" is listed only when it is broken; the badges are four words a user can act on', () => {
    expect(visibleItems(status()).map((i) => i.id)).toEqual(['microphone', 'system-audio', 'speech', 'claude']);
    expect(visibleItems(status({ capture: 'problem' })).map((i) => i.id)).toContain('capture');
    expect(stepMark('permissions', status({ capture: 'demo' }))).toBe('ok');
    expect(new Set(Object.values(ITEM_STATE_LABEL))).toEqual(new Set(['Ready', 'Demo', 'To do', 'Needs attention']));
    expect(ITEM_STATE_LABEL.unverified).toBe(ITEM_STATE_LABEL['not-set-up']);
  });

  it('the last step separates what is proven, what is a stand-in and what is missing', () => {
    const split = splitReady(status({ speech: 'demo', claude: 'not-set-up', 'system-audio': 'unverified' }));
    expect(split.ready.map((i) => i.id)).toEqual(['microphone']);
    expect(split.standIns.map((i) => i.id)).toEqual(['speech']);
    expect(split.notReady.map((i) => i.id)).toEqual(['system-audio', 'claude']);
  });
});

describe('capture test', () => {
  it('running, then a result; a refused command is an error and leaves the earlier result', () => {
    const running = run([{ type: 'capture.started', what: 'system-audio' }]);
    expect(running.capture).toEqual({ running: 'system-audio', result: null, error: null });
    const done = onboardingReducer(running, { type: 'capture.finished', result: captureResult('captured', 'captured') });
    expect(done.capture.running).toBeNull();
    expect(done.capture.result?.systemAudio?.outcome).toBe('captured');
    const refused = run([{ type: 'capture.started', what: 'microphone' }, { type: 'capture.failed', message: 'A session is already running.' }], done);
    expect(refused.capture).toMatchObject({ running: null, error: 'A session is already running.' });
    expect(refused.capture.result?.systemAudio?.outcome).toBe('captured');
  });

  it('a microphone-only test keeps what is known about system audio', () => {
    const ui = run([
      { type: 'capture.finished', result: captureResult('captured', 'silent') },
      { type: 'capture.finished', result: captureResult('silent', null) },
    ]);
    expect(ui.capture.result?.microphone.outcome).toBe('silent');
    expect(ui.capture.result?.systemAudio?.outcome).toBe('silent');
  });

  it('every outcome has words; a denial and silent system audio lead to System Settings', () => {
    const outcomes: CaptureOutcome[] = ['captured', 'unheard', 'silent', 'denied', 'waiting', 'failed'];
    for (const kind of ['microphone', 'system-audio'] as const) {
      for (const outcome of outcomes) expect(captureCopy(kind, outcome, 'unknown').text.length).toBeGreaterThan(20);
    }
    expect(captureCopy('microphone', 'captured', 'granted')).toMatchObject({ tone: 'ok', openSettings: false, text: 'Working: Note Taker heard you.' });
    // M4-D-09: not heard is a warning that says what to check, never "working".
    const unheard = captureCopy('microphone', 'unheard', 'granted');
    expect(unheard.tone).toBe('warn');
    expect(unheard.text).toMatch(/did not hear you/);
    expect(unheard.text).toMatch(/Sound > Input/);
    expect(captureCopy('microphone', 'denied', 'denied')).toMatchObject({ tone: 'bad', openSettings: true });
    expect(captureCopy('microphone', 'silent', 'granted')).toMatchObject({ tone: 'warn', openSettings: false });
    expect(captureCopy('system-audio', 'captured', 'granted').tone).toBe('ok');
    expect(captureCopy('system-audio', 'denied', 'denied')).toMatchObject({ tone: 'bad', openSettings: true });
    // Silence with a tone playing is most likely the permission; it is never reported as working.
    expect(captureCopy('system-audio', 'silent', 'granted')).toMatchObject({ tone: 'warn', openSettings: true });
    expect(captureCopy('system-audio', 'silent', 'denied').tone).toBe('bad');
    expect(captureCopy('system-audio', 'failed', 'unknown', 'The helper is missing.').text).toMatch(/The helper is missing\./);
  });
});

describe('speech and Claude checks', () => {
  it('checking, then done or a failure of the check itself', () => {
    expect(run([{ type: 'speech.checking' }]).speech).toEqual({ checking: true, error: null });
    expect(run([{ type: 'speech.checking' }, { type: 'speech.checked' }]).speech).toEqual({ checking: false, error: null });
    expect(run([{ type: 'speech.checking' }, { type: 'speech.failed', message: 'no' }]).speech).toEqual({ checking: false, error: 'no' });
  });

  it('a Claude test keeps its result; copying the command is remembered', () => {
    const tested = run([{ type: 'claude.testing' }, { type: 'claude.tested', result: { ok: true, backend: 'claude-subscription', model: 'm', firstTextMs: 900, totalMs: 1000 } }, { type: 'claude.copied' }]);
    expect(tested.claude).toMatchObject({ testing: false, copied: true, result: { ok: true, firstTextMs: 900 } });
    expect(run([{ type: 'claude.testing' }], tested).claude).toMatchObject({ testing: true, result: null, copied: true });
  });
});

describe('sound check', () => {
  it('starting, running, finished when its session ends; reset when the step is left', () => {
    const running = run([{ type: 'soundCheck.starting' }, { type: 'soundCheck.started', check: check() }]);
    expect(running.soundCheck).toMatchObject({ phase: 'running', check: { meetingId: 'check' }, error: null });
    const finished = onboardingReducer(running, { type: 'soundCheck.sessionEnded' });
    expect(finished.soundCheck.phase).toBe('finished');
    expect(finished.soundCheck.check?.meetingId).toBe('check');
    expect(onboardingReducer(finished, { type: 'soundCheck.reset' }).soundCheck).toEqual({ phase: 'idle', check: null, error: null });
    const idle = initialOnboarding();
    expect(onboardingReducer(idle, { type: 'soundCheck.reset' })).toBe(idle);
    expect(onboardingReducer(idle, { type: 'soundCheck.sessionEnded' })).toBe(idle);
  });

  it('a start that failed says why and can be tried again', () => {
    const failed = run([{ type: 'soundCheck.starting' }, { type: 'soundCheck.started', check: check({ running: false, meetingId: null, error: { code: 'system-audio-permission', message: 'System audio recording permission is missing.' } }) }]);
    expect(failed.soundCheck).toMatchObject({ phase: 'idle', error: 'System audio recording permission is missing.', check: { error: { code: 'system-audio-permission' } } });
    expect(run([{ type: 'soundCheck.starting' }, { type: 'soundCheck.failed', message: 'A session is already running.' }]).soundCheck).toEqual({ phase: 'idle', check: null, error: 'A session is already running.' });
    expect(run([{ type: 'soundCheck.starting' }], failed).soundCheck).toEqual({ phase: 'starting', check: null, error: null });
  });
});

describe('the sound check leaves nothing in the live view', () => {
  it('forgets the transcript of a deleted meeting, but never one that is in session', () => {
    const ended = { session: INITIAL_APP_STATE.session, live: emptyTranscript('check') };
    expect(appReducer(ended, { kind: 'forget', meetingId: 'check' }).live.meetingId).toBeNull();
    expect(appReducer(ended, { kind: 'forget', meetingId: 'other' })).toBe(ended);
    const running = { session: { ...INITIAL_APP_STATE.session, status: 'listening' as const, meetingId: 'check' }, live: emptyTranscript('check') };
    expect(appReducer(running, { kind: 'forget', meetingId: 'check' })).toBe(running);
  });
});
