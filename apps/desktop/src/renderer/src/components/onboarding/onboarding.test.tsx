// @vitest-environment jsdom
/** Guided setup, the Setup summary, the level meter and the silent-input hint (M4-A). */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS,
  IDLE_SESSION,
  type AppEvent,
  type CaptureTestResult,
  type LlmTestResult,
  type MenuAction,
  type NoteTakerApi,
  type SessionSnapshot,
  type SettingsPatch,
  type SettingsView as SettingsData,
  type SetupView,
  type SoundCheckState,
  type UiEvent,
} from '@shared/index';
import { ApiProvider } from '../../api';
import { App } from '../../App';
import { appReducer, INITIAL_APP_STATE } from '../../state/app';
import type { AudioLevels } from '../../state/useSetup';
import { errorCopy, isMissingKey, MISSING_KEY_COPY } from '../../lib/errors';
import { ErrorBanner } from '../ErrorBanner';
import { AudioHintNotice, HINT_COPY, LevelMeter, levelFraction } from '../LevelMeter';
import { SettingsView } from '../SettingsView';
import { SetupSummary } from '../SetupSummary';
import { Onboarding } from './Onboarding';
import { PRIVACY_POINTS, RECOMMENDED_LINKS } from './steps';
import { fakeSetupApi, fakeSetupStatus, fakeSetupView } from './testSupport';

beforeAll(() => {
  class FakeResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});
afterEach(cleanup);

const settings = (patch: Partial<SettingsData['settings']> = {}, keys: SettingsData['providerKeys'] = {}): SettingsData => ({
  settings: { ...DEFAULT_SETTINGS, ...patch },
  providerKeys: keys,
  secureStorageAvailable: true,
});
const NO_LEVELS: AudioLevels = { channels: null, meetingId: null, hint: null };

/**
 * A whole `NoteTakerApi` for mounting `App`: the groups a test cares about are given, every other
 * method resolves to nothing, and the three subscriptions hand their listeners to the test.
 */
function fakeApi(overrides: { [G in keyof NoteTakerApi]?: Partial<NoteTakerApi[G]> } = {}, view: SetupView = fakeSetupView(), session: SessionSnapshot = IDLE_SESSION) {
  const listeners = { events: new Set<(e: AppEvent) => void>(), ui: new Set<(e: UiEvent) => void>(), menu: new Set<(a: MenuAction) => void>() };
  const subscribe = <T,>(set: Set<(value: T) => void>) => (listener: (value: T) => void) => {
    set.add(listener);
    return () => void set.delete(listener);
  };
  const base: { [G in keyof NoteTakerApi]?: Partial<NoteTakerApi[G]> } = {
    ...fakeSetupApi(view),
    session: { getState: vi.fn(async () => session), start: vi.fn(async () => ({ ...IDLE_SESSION, status: 'listening' as const, mode: 'live' as const, meetingId: 'm1', startedAt: 1 })), stop: vi.fn(async () => IDLE_SESSION) },
    settings: { get: vi.fn(async () => settings()), set: vi.fn(async (patch: SettingsPatch) => settings(patch as Partial<SettingsData['settings']>)) },
    overlay: { getState: vi.fn(async () => ({ visible: false })) },
    hotkeys: { getStatus: vi.fn(async () => []), setSuspended: vi.fn(async () => []) },
    llm: {
      getStatus: vi.fn(async () => view.status.claude.status),
      test: vi.fn(async (): Promise<LlmTestResult> => ({ ok: true, backend: 'claude-subscription', model: 'm', firstTextMs: 900, totalMs: 1000 })),
    },
    meetings: { list: vi.fn(async () => []), get: vi.fn(async () => null) },
    assistant: { askHistory: vi.fn(async () => []) },
    glossary: { get: vi.fn(async () => ({ entries: [], meetingEntries: [], suggestions: [] })) },
    insights: { openKeyPoints: vi.fn(async () => null) },
    notes: { get: vi.fn(async () => ({ meetingId: 'm1', entries: [] }) as never) },
    events: { subscribe: subscribe(listeners.events) },
    ui: { subscribe: subscribe(listeners.ui) },
    menu: { subscribe: subscribe(listeners.menu) },
  };
  const groups = new Map<string, Record<string, unknown>>();
  const api = new Proxy({} as NoteTakerApi, {
    get: (_target, group: string) => {
      let members = groups.get(group);
      if (!members) {
        const given = { ...(base as Record<string, object>)[group], ...(overrides as Record<string, object>)[group] } as Record<string, unknown>;
        members = new Proxy(given, { get: (target, name: string) => (target[name] ??= vi.fn(async () => undefined)) });
        groups.set(group, members);
      }
      return members;
    },
  });
  return {
    api,
    emitUi: (event: UiEvent) => act(() => listeners.ui.forEach((l) => l(event))),
    emit: (event: AppEvent) => act(() => listeners.events.forEach((l) => l(event))),
    menu: (action: MenuAction) => act(() => listeners.menu.forEach((l) => l(action))),
  };
}

type OnboardingProps = Parameters<typeof Onboarding>[0];
function renderOnboarding(props: Partial<OnboardingProps> = {}, apiOverrides: Parameters<typeof fakeApi>[0] = {}) {
  const view = props.view === undefined ? fakeSetupView({ onboarding: { step: 'welcome', finishedAt: null, closedAt: null } }) : props.view;
  const fake = fakeApi(apiOverrides, view ?? fakeSetupView());
  const handlers = {
    onChangeSettings: vi.fn(async (_patch: SettingsPatch) => undefined),
    onRefresh: vi.fn(),
    onClose: vi.fn(),
    onFinish: vi.fn(),
    onForgetMeeting: vi.fn(),
  };
  const all: OnboardingProps = { view, settings: settings(), session: IDLE_SESSION, live: INITIAL_APP_STATE.live, levels: NO_LEVELS, ...handlers, ...props };
  const utils = render(
    <ApiProvider value={fake.api}>
      <Onboarding {...all} />
    </ApiProvider>,
  );
  const rerender = (next: Partial<OnboardingProps>): void =>
    utils.rerender(
      <ApiProvider value={fake.api}>
        <Onboarding {...all} {...next} />
      </ApiProvider>,
    );
  return { ...fake, ...handlers, rerender };
}
const step = (): string | undefined => screen.getByTestId('onboarding').dataset.step;

describe('Onboarding: moving through it', () => {
  it('four screens lead to a first caption; translation is offered beside them, not among them', async () => {
    const { api } = renderOnboarding({ view: fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'not-set-up' }, 'system-audio': { state: 'unverified' } } }) }) });
    const nav = screen.getByRole('navigation', { name: 'Setup steps' });
    const titles = within(nav).getAllByRole('button').map((b) => b.querySelector('.onboarding-step-title')!.textContent);
    expect(titles).toEqual(['Welcome', 'Speech service', 'Sound', 'Ready', 'Translation and summaries']);
    expect(within(nav).getByRole('button', { name: /Translation and summaries, optional/ })).toBeTruthy();
    const visited: string[] = [step()!];
    for (let i = 0; i < 3; i++) {
      fireEvent.click(screen.getByTestId('onboarding-next'));
      visited.push(step()!);
    }
    // Three presses of the same button from the first screen to Ready: every screen can be left without doing it.
    expect(visited).toEqual(['welcome', 'speech', 'permissions', 'done']);
    expect(screen.queryByTestId('onboarding-next')).toBeNull();
    await waitFor(() => expect(api.setup.setProgress).toHaveBeenCalledWith({ step: 'done' }));
    fireEvent.click(within(nav).getByRole('button', { name: /Speech service/ }));
    expect(step()).toBe('speech');
  });

  it('the first screen holds the welcome, both languages and the privacy statement of PRD 7', () => {
    const { onChangeSettings } = renderOnboarding();
    expect(step()).toBe('welcome');
    const mine = screen.getByLabelText('My language') as HTMLSelectElement;
    expect(mine.value).toBe('zh-Hans');
    fireEvent.change(mine, { target: { value: 'ja' } });
    expect(onChangeSettings).toHaveBeenCalledWith({ preferredLang: 'ja' });
    expect((screen.getByLabelText('Meeting language') as HTMLSelectElement).value).toBe('en');
    const statement = screen.getByTestId('privacy-statement').textContent!;
    expect(PRIVACY_POINTS).toHaveLength(5);
    expect(statement).toMatch(/goes to the speech service you choose/);
    expect(statement).toMatch(/the text goes to Claude/);
    expect(statement).toMatch(/stay on this Mac/);
    expect(statement).toMatch(/sound itself is not kept/);
    expect(statement).toMatch(/tell the other people/);
  });

  it('the button offers to skip a screen that is not done, and says Continue when it is', () => {
    renderOnboarding({ initialStep: 'speech', view: fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'not-set-up', text: 'No Deepgram key is saved yet. Captions need one.' } } }) }) });
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Skip for now');
    cleanup();
    renderOnboarding({ initialStep: 'speech' });
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Continue');
  });

  it('opens on the screen it is sent to (a failed Start), otherwise where the user left off', () => {
    renderOnboarding({ initialStep: 'permissions' });
    expect(step()).toBe('permissions');
    cleanup();
    renderOnboarding({ view: fakeSetupView({ onboarding: { step: 'speech', finishedAt: null, closedAt: null } }) });
    expect(step()).toBe('speech');
  });

  it('marks screens from the status: done, needs attention, to do', () => {
    renderOnboarding({ view: fakeSetupView({ status: fakeSetupStatus({ items: { microphone: { state: 'problem' }, claude: { state: 'not-set-up' } } }) }) });
    const marks = Object.fromEntries(screen.getAllByRole('button').filter((b) => b.classList.contains('onboarding-step')).map((b) => [b.querySelector('.onboarding-step-title')!.textContent, b.dataset.mark]));
    expect(marks).toMatchObject({ Sound: 'problem', 'Speech service': 'ok', 'Translation and summaries': 'todo', Welcome: 'none', Ready: 'none' });
  });

  it('"Close setup" leaves without finishing', () => {
    const { onClose, onFinish } = renderOnboarding();
    fireEvent.click(screen.getByRole('button', { name: 'Close setup' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onFinish).not.toHaveBeenCalled();
  });

  it('shows "Checking…" while the status is still loading, never a guess', () => {
    renderOnboarding({ view: null, initialStep: 'permissions' });
    expect(screen.getByTestId('onboarding-permissions').textContent).toBe('Checking…');
  });

  it('uses four badge words, and never "stand-in", a model name or "Claude Code"', () => {
    const view = fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'demo', text: 'Demo mode: prepared sample text.' }, claude: { state: 'unverified', text: 'Not turned on yet.' }, microphone: { state: 'not-set-up', text: 'Not asked yet.' }, 'system-audio': { state: 'problem', text: 'Not allowed.' } } }) });
    const seen: string[] = [];
    for (const at of ['welcome', 'speech', 'permissions', 'done', 'claude'] as const) {
      renderOnboarding({ initialStep: at, view });
      seen.push(screen.getByTestId('onboarding').textContent!);
      cleanup();
    }
    const all = seen.join(' ');
    expect(all).not.toMatch(/stand-in|nova|stt-rt|realtime|claude code|\bmock\b/i);
    renderOnboarding({ initialStep: 'done', view });
    const badges = new Set([...document.querySelectorAll('.badge')].map((b) => b.textContent));
    expect([...badges].every((b) => ['Ready', 'Demo', 'To do', 'Needs attention'].includes(b!))).toBe(true);
  });
});

describe('Onboarding: speech service (M4-D-02)', () => {
  const noKey = fakeSetupView({
    status: fakeSetupStatus({
      speech: { provider: 'deepgram', label: 'Deepgram', needsKey: true, keyStored: false, verification: null },
      items: { speech: { state: 'not-set-up', text: 'No Deepgram key is saved yet. Captions need one.' } },
    }),
  });

  it('recommends one service, links to its sign-up page, explains what an API key is, and is honest about cost without quoting a price', () => {
    renderOnboarding({ initialStep: 'speech', view: noKey });
    const recommended = screen.getByTestId('speech-choice-deepgram');
    expect(recommended.textContent).toMatch(/Deepgram \(recommended\)/);
    expect((within(recommended).getByRole('radio') as HTMLInputElement).checked).toBe(true);
    const card = screen.getByTestId('speech-recommended');
    const signUp = within(card).getByTestId('speech-sign-up') as HTMLAnchorElement;
    expect(signUp.href).toBe(RECOMMENDED_LINKS.signUp);
    expect(signUp.target).toBe('_blank'); // opens in the browser (the app never navigates)
    expect(card.textContent).toMatch(/an "API key": a long code, like a password, that lets Note Taker use your account/);
    expect(card.textContent).toMatch(/Paste it below/);
    const cost = screen.getByTestId('speech-cost');
    expect(cost.textContent).toMatch(/offers free starting credit/);
    expect(cost.textContent).not.toMatch(/[$€¥£]|\d/); // no number that will go stale
    expect((within(cost).getByRole('link') as HTMLAnchorElement).href).toBe(RECOMMENDED_LINKS.pricing);
  });

  it('the other services are behind "Other services", closed until one of them is chosen', () => {
    const { onChangeSettings } = renderOnboarding({ initialStep: 'speech', view: noKey });
    const more = screen.getByTestId('speech-other-services') as HTMLDetailsElement;
    expect(more.open).toBe(false);
    expect(within(more).getAllByRole('radio', { hidden: true })).toHaveLength(3);
    fireEvent.click(within(screen.getByTestId('speech-choice-soniox')).getByRole('radio', { hidden: true }));
    expect(onChangeSettings).toHaveBeenCalledWith({ sttProvider: 'soniox' });
    cleanup();
    const soniox = fakeSetupView({ status: fakeSetupStatus({ speech: { provider: 'soniox', label: 'Soniox', needsKey: true, keyStored: false, verification: null }, items: { speech: { state: 'not-set-up', text: 'No Soniox key is saved yet. Captions need one.' } } }) });
    renderOnboarding({ initialStep: 'speech', view: soniox, settings: settings({ sttProvider: 'soniox' }) });
    expect((screen.getByTestId('speech-other-services') as HTMLDetailsElement).open).toBe(true);
    expect(screen.queryByTestId('speech-recommended')).toBeNull();
    expect(within(screen.getByTestId('speech-key')).getByLabelText('Soniox API key')).toBeTruthy();
  });

  it('a service without a key is "to do", not an error; the demo is offered, clearly as a demo with sample text', () => {
    const { onChangeSettings } = renderOnboarding({ initialStep: 'speech', view: noKey });
    const item = screen.getByTestId('setup-item-speech');
    expect(item.dataset.state).toBe('not-set-up');
    expect(item.textContent).toBe('To do No Deepgram key is saved yet. Captions need one.');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('verify-speech')).toBeNull(); // nothing to check yet
    const demo = screen.getByTestId('speech-choice-mock');
    expect(demo.textContent).toMatch(/Try without an account \(demo\)/);
    expect(demo.textContent).toMatch(/prepared sample text, not what is really said/);
    expect(demo.textContent).toMatch(/For a first look only/);
    fireEvent.click(within(demo).getByRole('radio'));
    expect(onChangeSettings).toHaveBeenCalledWith({ sttProvider: 'mock' });
  });

  it('pasting a key saves it (write-only) and checks it with the service', async () => {
    const { api, onChangeSettings } = renderOnboarding({ initialStep: 'speech', view: noKey });
    const input = within(screen.getByTestId('speech-key')).getByLabelText('Deepgram API key') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: '  dg-SECRET  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save and check' }));
    await waitFor(() => expect(api.setup.verifySpeech).toHaveBeenCalledTimes(1));
    expect(onChangeSettings).toHaveBeenCalledWith({ providerKeys: { 'stt.deepgram': 'dg-SECRET' } });
    await waitFor(() => expect(input.value).toBe(''));
    expect(document.body.textContent).not.toContain('SECRET');
  });

  it('with a key saved, "Check the key" asks the service, and a refusal is shown as the service said it', async () => {
    const refused = fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'problem', text: 'Deepgram did not accept this key. Check that it was copied completely and is still active.' } } }) });
    let resolve: (view: SetupView) => void = () => {};
    const verifySpeech = vi.fn(() => new Promise<SetupView>((r) => (resolve = r)));
    const { rerender } = renderOnboarding({ initialStep: 'speech', view: fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'unverified', text: 'A Deepgram key is saved. Press "Check the key" to see that it works.' } } }) }) }, { setup: { verifySpeech } });
    fireEvent.click(screen.getByTestId('verify-speech'));
    expect(screen.getByTestId('setup-item-speech').dataset.state).toBe('checking');
    await act(async () => resolve(refused));
    rerender({ view: refused });
    expect(screen.getByTestId('setup-item-speech').dataset.state).toBe('problem');
    expect(screen.getByTestId('setup-item-speech').textContent).toMatch(/^Needs attention Deepgram did not accept this key/);
  });

  it('the demo is labelled "Demo" and needs no key field', () => {
    const demo = fakeSetupView({
      status: fakeSetupStatus({ speech: { provider: 'mock', label: 'Demo (no account)', needsKey: false, keyStored: false, verification: null }, items: { speech: { state: 'demo', text: 'Demo mode: prepared sample text, not what is really said.' } } }),
    });
    renderOnboarding({ initialStep: 'speech', view: demo, settings: settings({ sttProvider: 'mock' }) });
    expect(screen.getByTestId('setup-item-speech').textContent).toMatch(/^Demo Demo mode: prepared sample text/);
    expect(screen.queryByTestId('speech-key')).toBeNull();
    expect(screen.queryByTestId('speech-recommended')).toBeNull();
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Continue');
  });
});

describe('Onboarding: sound (one test for sound in and out)', () => {
  const check: SoundCheckState = { running: true, meetingId: 'check', sample: 'speech', sampleText: 'Welcome to Note Taker.', durationMs: 5000, error: null };
  const running: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: 'check', scenario: 'online', startedAt: 1 };
  const unproven = fakeSetupView({
    status: fakeSetupStatus({ systemAudio: { permission: 'granted', heardAt: null }, items: { 'system-audio': { state: 'unverified', text: 'Allowed, but not tested yet. Press "Test sound" to see that sound really arrives.' } } }),
  });
  const micResult = (outcome: CaptureTestResult['microphone']['outcome'], view: SetupView = unproven): CaptureTestResult => ({ microphone: { outcome, peak: 0.2 }, systemAudio: null, error: null, view });
  /** The live state after the check's session produced one English turn. */
  function liveWithCaption() {
    const events: AppEvent[] = [
      { type: 'session.state', session: running },
      { type: 'turn.started', meetingId: 'check', turn: { id: 't1', meetingId: 'check', speakerKey: 'ch1:0', sourceLang: 'en', startMs: 0, endMs: null, displayLang: 'source' }, speaker: { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 } },
      { type: 'utterance.final', meetingId: 'check', turnId: 't1', utterance: { id: 'u1', turnId: 't1', startMs: 0, endMs: 900, text: 'Welcome to Note Taker.' } },
    ];
    return events.reduce((state, event) => appReducer(state, { kind: 'event', event }), INITIAL_APP_STATE).live;
  }

  it('one press: asks for a few words, then plays the sentence; the microphone passes only when the user was heard (M4-D-09)', async () => {
    let finishMic: (result: CaptureTestResult) => void = () => {};
    const testCapture = vi.fn(() => new Promise<CaptureTestResult>((r) => (finishMic = r)));
    const soundCheck = vi.fn(async (action: 'start' | 'stop') => (action === 'start' ? check : { ...check, running: false, meetingId: null }));
    const { rerender, onForgetMeeting } = renderOnboarding({ initialStep: 'permissions', view: unproven }, { setup: { testCapture, soundCheck } });
    expect(screen.getByTestId('onboarding-permissions').textContent).toMatch(/other people in an online meeting/);
    const button = screen.getByTestId('test-sound');
    expect(button.textContent).toBe('Test sound');
    fireEvent.click(button);
    expect(testCapture).toHaveBeenCalledWith({ systemAudio: false, speak: true });
    expect(button.textContent).toBe('Say a few words now…');
    expect(screen.getByTestId('speak-now').textContent).toMatch(/Please say a few words now/);
    rerender({ levels: { meetingId: null, hint: null, channels: [{ channel: 0, peak: 0.3, flat: false }] } });
    expect(screen.getByTestId('level-meter').textContent).toMatch(/Microphone.*sound/);

    await act(async () => finishMic(micResult('captured')));
    expect(screen.getByTestId('capture-result-microphone').textContent).toBe('Working: Note Taker heard you.');
    await waitFor(() => expect(soundCheck).toHaveBeenCalledWith('start'));
    await waitFor(() => expect(button.textContent).toBe('Playing a sentence…'));

    const live = liveWithCaption();
    rerender({ session: running, live, levels: { meetingId: 'check', hint: null, channels: [{ channel: 0, peak: 0.02, flat: false }, { channel: 1, peak: 0.4, flat: false }] } });
    expect(screen.getByTestId('level-meter').textContent).toMatch(/This Mac's sound.*sound/);
    expect(screen.getByTestId('onboarding-permissions').textContent).toMatch(/The sentence that is played: Welcome to Note Taker\./);
    expect(screen.getByTestId('sound-check-captions').dataset.count).toBe('1');

    // The session ends by itself; the main process has heard the Mac's sound, so the status says ready.
    rerender({ session: IDLE_SESSION, live, view: fakeSetupView() });
    expect((await screen.findByTestId('sound-check-result')).textContent).toBe('Captions are working: the sentence was heard and written as text.');
    expect(screen.getByTestId('setup-item-system-audio').dataset.state).toBe('ready');
    expect(screen.queryByTestId('capture-result-system-audio')).toBeNull();
    expect(button.textContent).toBe('Test again');
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Continue');

    // Leaving the screen throws the check's meeting away.
    fireEvent.click(screen.getByTestId('onboarding-next'));
    await waitFor(() => expect(soundCheck).toHaveBeenCalledWith('stop'));
    await waitFor(() => expect(onForgetMeeting).toHaveBeenCalledWith('check'));
  });

  it('not heard: says what to check and never "working"; the played sentence is still tested', async () => {
    const soundCheck = vi.fn(async () => check);
    renderOnboarding({ initialStep: 'permissions', view: unproven }, { setup: { testCapture: vi.fn(async () => micResult('unheard')), soundCheck } });
    fireEvent.click(screen.getByTestId('test-sound'));
    const result = await screen.findByTestId('capture-result-microphone');
    expect(result.dataset.tone).toBe('warn');
    expect(result.textContent).toMatch(/did not hear you/);
    expect(result.textContent).toMatch(/Sound > Input/);
    expect(result.textContent).not.toMatch(/Working/);
    await waitFor(() => expect(soundCheck).toHaveBeenCalledWith('start'));
  });

  it('a refused microphone stops the test there, says where to allow it and opens exactly that pane', async () => {
    const denied = fakeSetupView({
      status: fakeSetupStatus({ microphone: 'denied', items: { microphone: { state: 'problem', text: 'Note Taker is not allowed to use the microphone.' } } }),
    });
    const soundCheck = vi.fn(async () => check);
    const { api } = renderOnboarding({ initialStep: 'permissions', view: denied }, { setup: { testCapture: vi.fn(async () => micResult('denied', denied)), soundCheck } });
    fireEvent.click(screen.getByTestId('test-sound'));
    const result = await screen.findByTestId('capture-result-microphone');
    expect(result.textContent).toMatch(/Privacy & Security > Microphone/);
    expect(soundCheck).not.toHaveBeenCalledWith('start');
    fireEvent.click(within(result.closest('section')!).getByRole('button', { name: 'Open System Settings' }));
    expect(api.system.openPrivacySettings).toHaveBeenCalledWith('microphone');
    expect(screen.getByTestId('test-sound').textContent).toBe('Test sound');
  });

  it('the sentence was played but no sound of this Mac arrived: never shown as working; likely cause and the way to the pane', async () => {
    const { api, rerender } = renderOnboarding({ initialStep: 'permissions', view: unproven }, { setup: { testCapture: vi.fn(async () => micResult('captured')), soundCheck: vi.fn(async () => check) } });
    fireEvent.click(screen.getByTestId('test-sound'));
    await waitFor(() => expect(screen.getByTestId('test-sound').textContent).toBe('Playing a sentence…'));
    rerender({ session: running });
    rerender({ session: IDLE_SESSION });
    const system = await screen.findByTestId('capture-result-system-audio');
    expect(system.dataset.tone).toBe('warn');
    expect(system.textContent).toMatch(/it did not arrive/);
    expect(system.textContent).toMatch(/System Audio Recording Only/);
    expect(screen.getByTestId('setup-item-system-audio').dataset.state).toBe('unverified');
    expect(screen.getByTestId('sound-check-result').textContent).toMatch(/No text appeared/);
    fireEvent.click(within(system.closest('section')!).getByRole('button', { name: 'Open System Settings' }));
    expect(api.system.openPrivacySettings).toHaveBeenCalledWith('system-audio');
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Skip for now');
  });

  it('M4-D-03: in demo mode nothing claims that live captioning works', async () => {
    const view = fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'demo', text: 'Demo mode: prepared sample text.' }, claude: { state: 'not-set-up', text: 'Not turned on yet.' } } }) });
    const { rerender } = renderOnboarding({ initialStep: 'permissions', view }, { setup: { testCapture: vi.fn(async () => micResult('captured', view)), soundCheck: vi.fn(async () => check) } });
    expect(screen.getByTestId('sound-check-mock').textContent).toMatch(/prepared in advance.*not written from the sound/);
    fireEvent.click(screen.getByTestId('test-sound'));
    await waitFor(() => expect(screen.getByTestId('test-sound').textContent).toBe('Playing a sentence…'));
    const live = liveWithCaption();
    rerender({ session: running, live });
    rerender({ session: IDLE_SESSION, live });
    const result = await screen.findByTestId('sound-check-result');
    expect(result.textContent).toBe('The sound of this Mac arrives, and text appears. In a real meeting, a speech service writes the text from the sound.');
    expect(result.textContent).not.toMatch(/captions are working/i);
    // The text on screen is the sentence that is played, not another conversation.
    expect(screen.getByTestId('sound-check-captions').textContent).toMatch(/Welcome to Note Taker\./);
    // Translation is not offered here while it is not turned on.
    expect(screen.queryByTestId('sound-check-translate')).toBeNull();
  });

  it('translates the caption with one click when translation is on', async () => {
    const { api, rerender } = renderOnboarding({ initialStep: 'permissions' }, { setup: { testCapture: vi.fn(async () => micResult('captured', fakeSetupView())), soundCheck: vi.fn(async () => check) } });
    fireEvent.click(screen.getByTestId('test-sound'));
    await waitFor(() => expect(screen.getByTestId('test-sound').textContent).toBe('Playing a sentence…'));
    rerender({ session: running, live: liveWithCaption() });
    fireEvent.click(screen.getByTestId('sound-check-translate'));
    expect(api.translation.setDisplayLang).toHaveBeenCalledWith({ meetingId: 'check', turnIds: ['t1'], displayLang: 'preferred', targetLang: 'zh-Hans' });
  });

  it('with no speech service the sentence cannot become text: says so in plain words and leads to that screen', async () => {
    const failed: SoundCheckState = { ...check, running: false, meetingId: null, error: { code: 'stt-auth', message: 'No API key is stored for Deepgram Nova-3. Add one in Settings.' } };
    renderOnboarding({ initialStep: 'permissions' }, { setup: { testCapture: vi.fn(async () => micResult('captured', fakeSetupView())), soundCheck: vi.fn(async () => failed) } });
    fireEvent.click(screen.getByTestId('test-sound'));
    const error = await screen.findByTestId('sound-check-error');
    expect(error.textContent).toMatch(/only appear as text when a speech service is set up/);
    expect(error.textContent).not.toMatch(/Nova|API key is stored/);
    fireEvent.click(within(error).getByRole('button', { name: 'Go to Speech service' }));
    expect(step()).toBe('speech');
  });

  it('a refused system-audio permission says where to allow it', async () => {
    const failed: SoundCheckState = { ...check, running: false, meetingId: null, error: { code: 'system-audio-permission', message: 'System audio recording permission is missing.' } };
    const { api } = renderOnboarding({ initialStep: 'permissions' }, { setup: { testCapture: vi.fn(async () => micResult('captured', fakeSetupView())), soundCheck: vi.fn(async () => failed) } });
    fireEvent.click(screen.getByTestId('test-sound'));
    const error = await screen.findByTestId('sound-check-error');
    expect(error.textContent).toMatch(/Screen & System Audio Recording/);
    fireEvent.click(within(error).getByRole('button', { name: 'Open System Settings' }));
    expect(api.system.openPrivacySettings).toHaveBeenCalledWith('system-audio');
  });

  it('a meeting in progress switches the test off and says why; a refused test command is said in words', async () => {
    renderOnboarding({ initialStep: 'permissions', session: { ...IDLE_SESSION, status: 'listening', meetingId: 'real' } });
    expect((screen.getByTestId('test-sound') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('onboarding-permissions').textContent).toMatch(/A meeting is running\. Stop it first, then test\./);
    cleanup();
    renderOnboarding({ initialStep: 'permissions' }, { setup: { testCapture: vi.fn(async () => Promise.reject(new Error('A session is already running. Stop it first.'))) } });
    fireEvent.click(screen.getByTestId('test-sound'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/The test could not run\. A session is already running/);
  });

  it('"Check again" re-reads the status after a change in System Settings', () => {
    const { onRefresh } = renderOnboarding({ initialStep: 'permissions' });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(onRefresh).toHaveBeenCalled();
  });
});

describe('Onboarding: translation and summaries (the Claude screen)', () => {
  const claudeView = (state: 'ready' | 'unknown' | 'error', code?: 'not-logged-in' | 'no-api-key' | 'invalid-api-key', backend: 'claude-subscription' | 'anthropic-api' = 'claude-subscription'): SetupView =>
    fakeSetupView({
      claudeSignInCommand: "'/Applications/Note Taker.app/Contents/Resources/claude' auth login",
      status: fakeSetupStatus({
        claude: { status: { backend, state, error: code ? { code, message: `Claude: ${code}` } : null, model: 'm' }, lastOkAt: null, fake: false },
        items: { claude: state === 'ready' ? {} : { state: code === 'invalid-api-key' ? 'problem' : state === 'unknown' ? 'unverified' : 'not-set-up', text: code ? `Claude: ${code}` : 'Not turned on yet.' } },
      }),
    });

  it('says what it is for, what the reader needs and that captions work without it', () => {
    const { api } = renderOnboarding({ initialStep: 'claude', view: claudeView('ready') });
    const text = screen.getByTestId('onboarding-claude').textContent!;
    expect(text).toMatch(/Claude, an AI assistant, to translate captions into your language and to write summaries/);
    expect(text).toMatch(/Captions\s+work without it/);
    expect(text).toMatch(/a paid Claude plan, or an API key for Claude/);
    expect(text).not.toMatch(/Claude Code/);
    expect(screen.getByTestId('claude-choice-claude-subscription').textContent).toMatch(/^Use my Claude subscription/);
    expect((within(screen.getByTestId('claude-choice-claude-subscription')).getByRole('radio') as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByTestId('claude-sign-in')).toBeNull();
    expect(api.llm.test).not.toHaveBeenCalled(); // known to work: no request is spent
    expect(screen.getByTestId('onboarding-back').textContent).toBe('Back to Ready');
    expect(screen.queryByTestId('onboarding-next')).toBeNull();
  });

  it('a connection not checked in this run is checked once, with one tiny request', async () => {
    const { api, onRefresh } = renderOnboarding({ initialStep: 'claude', view: claudeView('unknown') });
    await waitFor(() => expect(api.llm.test).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(api.llm.test).toHaveBeenCalledTimes(1);
  });

  it('not signed in: numbered steps a non-technical reader can follow, the exact command with Copy, and "Check again"; the app runs nothing itself', async () => {
    const { api } = renderOnboarding({ initialStep: 'claude', view: claudeView('error', 'not-logged-in') });
    const box = screen.getByTestId('claude-sign-in');
    expect(screen.getByTestId('claude-command').textContent).toBe("'/Applications/Note Taker.app/Contents/Resources/claude' auth login");
    expect(within(box).getAllByRole('listitem')).toHaveLength(5);
    expect(box.textContent).toMatch(/Terminal, an app that is already on every Mac/);
    expect(box.textContent).toMatch(/never sees your\s+password/);
    expect(api.llm.test).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('copy-claude-command'));
    await waitFor(() => expect(screen.getByTestId('copy-claude-command').textContent).toBe('Copied'));
    expect(api.setup.copySignInCommand).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('test-claude'));
    expect(screen.getByTestId('setup-item-claude').dataset.state).toBe('checking');
    await waitFor(() => expect(api.llm.test).toHaveBeenCalledTimes(1));
    // Nothing here asks for a password or a token.
    expect(document.querySelector('input[type=password]')).toBeNull();
  });

  it('API key: the key field, saved write-only and tested', async () => {
    const { api, onChangeSettings } = renderOnboarding({ initialStep: 'claude', view: claudeView('error', 'no-api-key', 'anthropic-api'), settings: settings({ llmBackend: 'anthropic-api' }) });
    expect(screen.queryByTestId('claude-sign-in')).toBeNull();
    expect(screen.getByTestId('setup-item-claude').dataset.state).toBe('not-set-up');
    const input = within(screen.getByTestId('claude-key')).getByLabelText('Claude API key');
    fireEvent.change(input, { target: { value: 'sk-SECRET' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save and test' }));
    await waitFor(() => expect(api.llm.test).toHaveBeenCalledTimes(1));
    expect(onChangeSettings).toHaveBeenCalledWith({ providerKeys: { anthropic: 'sk-SECRET' } });
  });

  it('switching the connection is a setting', () => {
    const { onChangeSettings } = renderOnboarding({ initialStep: 'claude', view: claudeView('ready') });
    fireEvent.click(within(screen.getByTestId('claude-choice-anthropic-api')).getByRole('radio'));
    expect(onChangeSettings).toHaveBeenCalledWith({ llmBackend: 'anthropic-api' });
  });
});

describe('Onboarding: ready', () => {
  it('says what is ready, what is in demo mode and what is still to do; translation is offered apart, not listed as missing', () => {
    const view = fakeSetupView({
      status: fakeSetupStatus({ items: { speech: { state: 'demo', text: 'Demo mode: prepared sample text.' }, claude: { state: 'not-set-up', text: 'Not turned on yet: this Mac is not signed in to Claude.' }, 'system-audio': { state: 'unverified', text: 'Not tested yet.' } } }),
    });
    const { onFinish } = renderOnboarding({ initialStep: 'done', view });
    expect(screen.getByTestId('done-title').textContent).toBe('Ready to start');
    // "Audio capture" is not something a user can act on: it is not listed.
    expect(within(screen.getByTestId('done-ready')).getAllByRole('listitem').map((li) => li.querySelector('strong')!.textContent)).toEqual(['Microphone']);
    expect(screen.getByTestId('done-stand-ins').textContent).toMatch(/Speech service.*Demo.*Demo mode/);
    const todo = screen.getByTestId('done-not-ready');
    expect(within(todo).getAllByRole('listitem').map((li) => li.querySelector('strong')!.textContent)).toEqual(['Sound from this Mac']);
    fireEvent.click(screen.getByTestId('onboarding-start'));
    expect(onFinish).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByTestId('onboarding-finish'));
    expect(onFinish).toHaveBeenLastCalledWith(false);
    const translation = screen.getByTestId('done-translation');
    expect(translation.textContent).toMatch(/Not turned on yet/);
    fireEvent.click(within(translation).getByRole('button', { name: 'Turn on translation and summaries' }));
    expect(step()).toBe('claude');
    fireEvent.click(screen.getByTestId('onboarding-back'));
    expect(step()).toBe('done');
  });

  it('with translation on, nothing more is asked about it', () => {
    renderOnboarding({ initialStep: 'done' });
    expect(screen.getByTestId('done-title').textContent).toBe('You are ready');
    expect(screen.getByTestId('done-translation').dataset.state).toBe('ready');
    expect(screen.queryByTestId('open-translation')).toBeNull();
  });

  it('mentions the glossary as something optional for later, with a link, not as a step', () => {
    const onOpenGlossary = vi.fn();
    renderOnboarding({ initialStep: 'done', onOpenGlossary });
    expect(screen.getByRole('navigation', { name: 'Setup steps' }).textContent).not.toMatch(/glossary/i);
    const note = screen.getByTestId('onboarding-glossary');
    expect(note.textContent).toMatch(/^Optional, for later/);
    fireEvent.click(within(note).getByRole('button', { name: 'Open the glossary in Settings' }));
    expect(onOpenGlossary).toHaveBeenCalledTimes(1);
    cleanup();
    renderOnboarding({ initialStep: 'done' });
    expect(screen.queryByTestId('onboarding-glossary')).toBeNull();
  });

  it('Start is offered even when something blocks it', () => {
    renderOnboarding({ initialStep: 'done', view: fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'not-set-up', text: 'No Deepgram key is saved yet. Captions need one.' } } }) }) });
    expect(screen.getByTestId('done-title').textContent).toBe('Almost there');
    expect(screen.getByTestId('onboarding-done').textContent).toMatch(/You can press Start anyway/);
    expect((screen.getByTestId('onboarding-start') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('App: when setup shows', () => {
  const fresh = fakeSetupView({
    autoShow: true,
    onboarding: { step: 'welcome', finishedAt: null, closedAt: null },
    status: fakeSetupStatus({ items: { speech: { state: 'not-set-up', text: 'No Deepgram key is saved yet. Captions need one.' } } }),
  });
  const mount = (view: SetupView, overrides: Parameters<typeof fakeApi>[0] = {}) => {
    const fake = fakeApi(overrides, view);
    render(
      <ApiProvider value={fake.api}>
        <App />
      </ApiProvider>,
    );
    return fake;
  };

  it('a first launch opens setup by itself, without hiding the rest of the app', async () => {
    mount(fresh);
    expect(await screen.findByTestId('onboarding')).toBeTruthy();
    // Never blocked: the tabs and Start are still there.
    expect(screen.getByRole('button', { name: 'Start' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Meetings' }));
    expect(screen.queryByTestId('onboarding')).toBeNull();
  });

  it('a returning user with everything working sees nothing of it', async () => {
    const { api } = mount(fakeSetupView());
    await waitFor(() => expect(api.setup.getStatus).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('onboarding')).toBeNull();
    expect(screen.queryByTestId('setup-unfinished')).toBeNull();
    expect(screen.getByText('Press Start to caption a meeting.')).toBeTruthy();
  });

  it('closing it is remembered, and the start screen keeps one quiet line while Start cannot work yet', async () => {
    const { api } = mount(fresh);
    fireEvent.click(await screen.findByRole('button', { name: 'Close setup' }));
    expect(api.setup.setProgress).toHaveBeenCalledWith({ closed: true });
    expect(screen.queryByTestId('onboarding')).toBeNull();
    fireEvent.click(within(screen.getByTestId('setup-unfinished')).getByRole('button', { name: 'Continue setup' }));
    expect(screen.getByTestId('onboarding')).toBeTruthy();
  });

  it('the application menu and "Set up again" in Settings reopen it', async () => {
    const { api, menu } = mount(fakeSetupView());
    await waitFor(() => expect(api.setup.getStatus).toHaveBeenCalled());
    menu('open-onboarding');
    expect(screen.getByTestId('onboarding')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const summary = await screen.findByTestId('setup-summary');
    fireEvent.click(within(summary).getByTestId('setup-again'));
    await waitFor(() => expect(screen.getByTestId('onboarding').dataset.step).toBe('welcome'));
    expect(api.setup.setProgress).toHaveBeenCalledWith({ restart: true });
  });

  it('the glossary link on the last step finishes setup and opens Settings', async () => {
    const { api } = mount({ ...fresh, onboarding: { step: 'done', finishedAt: null, closedAt: null } });
    fireEvent.click(within(await screen.findByTestId('onboarding-glossary')).getByRole('button'));
    expect(api.setup.setProgress).toHaveBeenCalledWith({ finished: true });
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy();
    expect(screen.queryByTestId('onboarding')).toBeNull();
  });

  it('finishing with "Start a meeting now" marks setup finished and starts a session', async () => {
    const { api } = mount({ ...fresh, onboarding: { step: 'done', finishedAt: null, closedAt: null } });
    fireEvent.click(await screen.findByTestId('onboarding-start'));
    expect(api.setup.setProgress).toHaveBeenCalledWith({ finished: true });
    await waitFor(() => expect(api.session.start).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('onboarding')).toBeNull();
  });

  it('M4-D-06: a Start with no key says a key is needed and leads to the speech screen; it never says a key was refused', async () => {
    const error: SessionSnapshot = { ...IDLE_SESSION, status: 'error', mode: 'live', error: { code: 'stt-auth', message: 'No API key is stored for Deepgram Nova-3. Add one in Settings.' } };
    const fake = fakeApi({}, fakeSetupView(), error);
    render(
      <ApiProvider value={fake.api}>
        <App />
      </ApiProvider>,
    );
    const banner = await screen.findByTestId('session-error');
    expect(within(banner).getByRole('heading').textContent).toBe('Captions need a speech service');
    expect(banner.textContent).toMatch(/no key for one is saved yet/);
    expect(banner.textContent).not.toMatch(/did not accept|Nova/);
    const button = within(banner).getByTestId('error-open-setup');
    expect(button.textContent).toBe('Set up a speech service');
    fireEvent.click(button);
    expect(screen.getByTestId('onboarding').dataset.step).toBe('speech');
  });

  it('a key that the service refused is still said as refused', () => {
    const props = { onRetry: () => {}, onOpenSettings: () => {}, onOpenPrivacy: () => {}, onDismiss: () => {}, onOpenSetup: () => {} };
    render(<ErrorBanner error={{ code: 'stt-auth', message: 'Deepgram: connection rejected with HTTP 401 (the API key was not accepted)' }} setupStep="speech" {...props} />);
    expect(screen.getByRole('heading').textContent).toBe('The speech service did not accept the API key');
    expect(screen.getByTestId('error-open-setup').textContent).toBe('Check setup');
    expect(isMissingKey({ code: 'stt-auth', message: 'No API key is stored for Soniox. Add one in Settings.' })).toBe(true);
    expect(isMissingKey({ code: 'stt-failed', message: 'No API key is stored' })).toBe(false);
    expect(errorCopy({ code: 'stt-auth', message: 'No API key is stored for X.' })).toBe(MISSING_KEY_COPY);
  });

  it('after setup, with captions possible, the start screen quietly offers to turn on translation and summaries', async () => {
    const view = fakeSetupView({ status: fakeSetupStatus({ items: { claude: { state: 'not-set-up', text: 'Not turned on yet.' } } }) });
    mount(view);
    const offer = await screen.findByTestId('translation-off');
    expect(offer.textContent).toMatch(/Translation and summaries are not turned on yet/);
    fireEvent.click(within(offer).getByRole('button', { name: 'Turn on' }));
    expect(screen.getByTestId('onboarding').dataset.step).toBe('claude');
  });

  it('during a session: the level meter sits next to the listening indicator, and a silent input shows a hint outside the captions', async () => {
    const listening: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: 'm1', scenario: 'online', startedAt: Date.now() };
    const fake = fakeApi({}, fakeSetupView(), listening);
    render(
      <ApiProvider value={fake.api}>
        <App />
      </ApiProvider>,
    );
    await screen.findByText('Listening');
    expect(screen.queryByTestId('level-meter')).toBeNull();
    fake.emitUi({ type: 'audio.levels', meetingId: 'm1', channels: [{ channel: 0, peak: 0.2, flat: false }, { channel: 1, peak: 0, flat: true }] });
    const meter = screen.getByTestId('level-meter');
    expect(meter.closest('.indicator-group')).not.toBeNull();
    expect(meter.getAttribute('aria-label')).toMatch(/Microphone: sound\. This Mac's sound: no signal/);

    fake.emitUi({ type: 'audio.hint', hint: { code: 'system-audio-zeros', meetingId: 'm1' } });
    const hint = screen.getByTestId('audio-hint');
    expect(hint.textContent).toMatch(/not allowed to record system audio/);
    // In the side region's notice strip: not in the caption column, not over it.
    expect(hint.closest('.top-notice')).not.toBeNull(); // the top bar's notice slot (M4-D-07: the side region is not there until asked for)
    expect(hint.closest('.live-captions')).toBeNull();
    fake.emitUi({ type: 'audio.hint', hint: null });
    expect(screen.queryByTestId('audio-hint')).toBeNull();

    // Levels of a capture test in setup (no meeting) are not this session's.
    fake.emitUi({ type: 'audio.levels', meetingId: null, channels: [{ channel: 0, peak: 0.9, flat: false }] });
    expect(screen.queryByTestId('level-meter')).toBeNull();
  });
});

describe('SetupSummary (Settings)', () => {
  it('lists every item with its state, and leads to the step that fixes what is not ready', () => {
    const onOpenSetup = vi.fn();
    const view = fakeSetupView({ status: fakeSetupStatus({ items: { 'system-audio': { state: 'unverified', text: 'Not confirmed yet.' }, speech: { state: 'demo', text: 'Mock captions.' } } }) });
    render(<SetupSummary view={view} onOpenSetup={onOpenSetup} />);
    const rows = within(screen.getByTestId('setup-summary')).getAllByRole('listitem');
    // "Audio capture" is not listed while it works.
    expect(rows.map((li) => li.querySelector('strong')!.textContent)).toEqual(['Microphone', 'Sound from this Mac', 'Speech service', 'Translation and summaries']);
    expect(rows.map((li) => li.dataset.state)).toEqual(['ready', 'unverified', 'demo', 'ready']);
    expect(within(rows[0]!).queryByRole('button')).toBeNull();
    fireEvent.click(within(rows[1]!).getByRole('button', { name: 'Set up' }));
    expect(onOpenSetup).toHaveBeenCalledWith('permissions');
    fireEvent.click(within(rows[2]!).getByRole('button', { name: 'Change' }));
    expect(onOpenSetup).toHaveBeenLastCalledWith('speech');
    fireEvent.click(screen.getByTestId('setup-again'));
    expect(onOpenSetup).toHaveBeenLastCalledWith('restart');
  });

  it('is at the top of Settings, and absent where no way into setup is given', () => {
    const fake = fakeApi();
    const { rerender } = render(
      <ApiProvider value={fake.api}>
        <SettingsView view={settings()} onChange={async () => {}} onClose={() => {}} setup={fakeSetupView()} onOpenSetup={() => {}} />
      </ApiProvider>,
    );
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings[0]).toBe('Setup');
    rerender(
      <ApiProvider value={fake.api}>
        <SettingsView view={settings()} onChange={async () => {}} onClose={() => {}} />
      </ApiProvider>,
    );
    expect(screen.queryByTestId('setup-summary')).toBeNull();
  });
});

describe('ErrorBanner', () => {
  it('offers "Check setup" only when a step deals with the error', () => {
    const onOpenSetup = vi.fn();
    const props = { onRetry: () => {}, onOpenSettings: () => {}, onOpenPrivacy: () => {}, onDismiss: () => {}, onOpenSetup };
    const { rerender } = render(<ErrorBanner error={{ code: 'mic-permission', message: 'Microphone permission is missing.' }} setupStep="permissions" {...props} />);
    fireEvent.click(screen.getByTestId('error-open-setup'));
    expect(onOpenSetup).toHaveBeenCalledWith('permissions');
    rerender(<ErrorBanner error={{ code: 'stt-failed', message: 'x' }} setupStep={null} {...props} />);
    expect(screen.queryByTestId('error-open-setup')).toBeNull();
  });
});

describe('LevelMeter and the hint', () => {
  it('renders nothing when nothing is capturing, and one bar per channel otherwise', () => {
    const { container, rerender } = render(<LevelMeter channels={null} />);
    expect(container.firstChild).toBeNull();
    rerender(<LevelMeter channels={[{ channel: 0, peak: 0.5, flat: false }, { channel: 1, peak: 0, flat: true }]} />);
    const rows = [...container.querySelectorAll<HTMLElement>('.level-row')];
    expect(rows.map((row) => [row.dataset.channel, row.dataset.flat])).toEqual([['0', 'false'], ['1', 'true']]);
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe("Input levels. Microphone: sound. This Mac's sound: no signal");
  });

  it('scales the bar in decibels: silence is empty, speech levels are clearly visible, full scale is full', () => {
    expect(levelFraction(0)).toBe(0);
    expect(levelFraction(0.001)).toBe(0); // -60 dBFS
    expect(levelFraction(0.01)).toBeCloseTo(1 / 3, 2); // -40 dBFS
    expect(levelFraction(0.1)).toBeCloseTo(2 / 3, 2); // -20 dBFS
    expect(levelFraction(1)).toBe(1);
    expect(levelFraction(4)).toBe(1);
  });

  it('every hint names a likely cause and the fix; the ones setup can fix lead there', () => {
    for (const copy of Object.values(HINT_COPY)) {
      expect(copy.short.length).toBeLessThan(40);
      expect(copy.long.length).toBeGreaterThan(80);
    }
    const onFix = vi.fn();
    const { rerender } = render(<AudioHintNotice hint={{ code: 'mic-zeros', meetingId: 'm1' }} onFix={onFix} />);
    expect(screen.getByTestId('audio-hint').textContent).toMatch(/input device is selected and not muted/);
    fireEvent.click(screen.getByRole('button', { name: 'Check setup' }));
    expect(onFix).toHaveBeenCalledWith('permissions');
    rerender(<AudioHintNotice hint={{ code: 'no-sound', meetingId: 'm1' }} onFix={onFix} />);
    expect(screen.getByTestId('audio-hint').textContent).toMatch(/check the meeting type/);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<AudioHintNotice hint={null} onFix={onFix} />);
    expect(screen.queryByTestId('audio-hint')).toBeNull();
  });
});
