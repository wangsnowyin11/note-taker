// @vitest-environment jsdom
/** Guided setup, the Setup summary, the level meter and the silent-input hint (M4-A). */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS,
  IDLE_SESSION,
  type AppEvent,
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
import { ErrorBanner } from '../ErrorBanner';
import { AudioHintNotice, HINT_COPY, LevelMeter, levelFraction } from '../LevelMeter';
import { SettingsView } from '../SettingsView';
import { SetupSummary } from '../SetupSummary';
import { Onboarding } from './Onboarding';
import { PRIVACY_POINTS } from './steps';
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
  it('starts with the privacy statement of PRD 7 in plain words', () => {
    renderOnboarding();
    expect(step()).toBe('welcome');
    const statement = screen.getByTestId('privacy-statement').textContent!;
    expect(PRIVACY_POINTS).toHaveLength(5);
    expect(statement).toMatch(/audio is sent to the speech service you choose/);
    expect(statement).toMatch(/text of the meeting is sent to Claude/);
    expect(statement).toMatch(/stored on this Mac only/);
    expect(statement).toMatch(/audio itself is not kept/);
    expect(statement).toMatch(/tell the other people/);
  });

  it('lists the seven steps; every one can be opened directly and left without doing it', async () => {
    const { api } = renderOnboarding({ view: fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'not-set-up' }, 'system-audio': { state: 'unverified' } } }) }) });
    const nav = screen.getByRole('navigation', { name: 'Setup steps' });
    expect(within(nav).getAllByRole('button').map((b) => b.textContent!.replace(/^[\d✓!]+/, '').replace(/,.*$/, ''))).toEqual([
      'Welcome', 'Languages', 'Microphone and sound', 'Speech service', 'Claude', 'Sound check', 'Ready',
    ]);
    const visited: string[] = [];
    for (let i = 0; i < 6; i++) {
      fireEvent.click(screen.getByTestId('onboarding-next'));
      visited.push(step()!);
    }
    expect(visited).toEqual(['language', 'permissions', 'speech', 'claude', 'sound-check', 'done']);
    // Each step visited is saved, so closing the window continues there.
    await waitFor(() => expect(api.setup.setProgress).toHaveBeenCalledWith({ step: 'done' }));
    fireEvent.click(within(nav).getByRole('button', { name: /Speech service/ }));
    expect(step()).toBe('speech');
  });

  it('the button offers to skip a step that is not done, and says Continue when it is', () => {
    renderOnboarding({ initialStep: 'speech', view: fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'not-set-up', text: 'No key is saved for Deepgram.' } } }) }) });
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Skip for now');
    cleanup();
    renderOnboarding({ initialStep: 'speech' });
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Continue');
  });

  it('opens on the step it is sent to (a failed Start), otherwise where the user left off', () => {
    renderOnboarding({ initialStep: 'permissions' });
    expect(step()).toBe('permissions');
    cleanup();
    renderOnboarding({ view: fakeSetupView({ onboarding: { step: 'claude', finishedAt: null, closedAt: null } }) });
    expect(step()).toBe('claude');
  });

  it('marks steps from the status: done, needs attention, to do', () => {
    renderOnboarding({ view: fakeSetupView({ status: fakeSetupStatus({ items: { microphone: { state: 'problem' }, claude: { state: 'not-set-up' } } }) }) });
    const marks = Object.fromEntries(screen.getAllByRole('button').filter((b) => b.classList.contains('onboarding-step')).map((b) => [b.querySelector('.onboarding-step-title')!.textContent, b.dataset.mark]));
    expect(marks).toMatchObject({ 'Microphone and sound': 'problem', 'Speech service': 'ok', Claude: 'todo', Welcome: 'none', Ready: 'none' });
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
});

describe('Onboarding: languages', () => {
  it('"My language" defaults to Simplified Chinese; both choices are saved as settings', () => {
    const { onChangeSettings } = renderOnboarding({ initialStep: 'language' });
    const mine = screen.getByLabelText('My language') as HTMLSelectElement;
    expect(mine.value).toBe('zh-Hans');
    fireEvent.change(mine, { target: { value: 'ja' } });
    expect(onChangeSettings).toHaveBeenCalledWith({ preferredLang: 'ja' });
    expect((screen.getByLabelText('Meeting language') as HTMLSelectElement).value).toBe('en');
  });
});

describe('Onboarding: microphone and sound', () => {
  const undecided = fakeSetupView({
    status: fakeSetupStatus({
      microphone: 'undetermined',
      systemAudio: { permission: 'undetermined', heardAt: null },
      items: {
        microphone: { state: 'not-set-up', text: 'Not asked yet. Your Mac asks the first time Note Taker listens.' },
        'system-audio': { state: 'not-set-up', text: 'Not asked yet.' },
      },
    }),
  });

  it('undetermined: explains why, and "Allow and test" runs a real capture test', async () => {
    const view = fakeSetupView();
    const testCapture = vi.fn(async () => ({ microphone: { outcome: 'captured' as const, peak: 0.2 }, systemAudio: { outcome: 'captured' as const, peak: 0.3 }, error: null, view }));
    renderOnboarding({ initialStep: 'permissions', view: undecided }, { setup: { testCapture } });
    expect(screen.getByTestId('onboarding-permissions').textContent).toMatch(/other people's voices come out of this Mac/);
    expect(screen.getByTestId('setup-item-microphone').dataset.state).toBe('not-set-up');
    const button = screen.getByTestId('test-system-audio');
    expect(button.textContent).toBe('Allow and test');
    fireEvent.click(button);
    expect(button.textContent).toMatch(/Testing… a short tone plays/);
    expect(testCapture).toHaveBeenCalledWith({ systemAudio: true });
    await waitFor(() => expect(screen.getByTestId('capture-result-system-audio').textContent).toMatch(/test tone played on this Mac was captured/));
    expect(screen.getByTestId('capture-result-microphone').dataset.tone).toBe('ok');
  });

  it('the status shown is the one from the main process, also after a test', async () => {
    const { rerender } = renderOnboarding({ initialStep: 'permissions', view: undecided });
    fireEvent.click(screen.getByTestId('test-microphone'));
    await waitFor(() => expect(screen.getByTestId('capture-result-microphone')).toBeTruthy());
    // The test said "captured", but the item only changes when the status does.
    expect(screen.getByTestId('setup-item-microphone').dataset.state).toBe('not-set-up');
    rerender({ view: fakeSetupView() });
    expect(screen.getByTestId('setup-item-microphone').dataset.state).toBe('ready');
  });

  it('denied: says where to allow it and opens exactly that System Settings pane', async () => {
    const denied = fakeSetupView({
      status: fakeSetupStatus({
        microphone: 'denied',
        systemAudio: { permission: 'denied', heardAt: null },
        items: { microphone: { state: 'problem', text: 'Note Taker is not allowed to use the microphone.' }, 'system-audio': { state: 'problem', text: 'Note Taker is not allowed to record system audio.' } },
      }),
    });
    const { api } = renderOnboarding({ initialStep: 'permissions', view: denied });
    const mic = screen.getByTestId('setup-item-microphone').closest('section')!;
    fireEvent.click(within(mic).getByRole('button', { name: 'Open System Settings' }));
    expect(api.system.openPrivacySettings).toHaveBeenCalledWith('microphone');
    const system = screen.getByTestId('setup-item-system-audio').closest('section')!;
    fireEvent.click(within(system).getByRole('button', { name: 'Open System Settings' }));
    expect(api.system.openPrivacySettings).toHaveBeenLastCalledWith('system-audio');
  });

  it('a tone that was played but not captured is never shown as working: likely cause, and the way to the pane', async () => {
    const view = fakeSetupView({ status: fakeSetupStatus({ systemAudio: { permission: 'granted', heardAt: null }, items: { 'system-audio': { state: 'unverified', text: 'Your Mac reports it as allowed. Not confirmed yet.' } } }) });
    const testCapture = vi.fn(async () => ({ microphone: { outcome: 'captured' as const, peak: 0.2 }, systemAudio: { outcome: 'silent' as const, peak: 0 }, error: null, view }));
    renderOnboarding({ initialStep: 'permissions', view }, { setup: { testCapture } });
    fireEvent.click(screen.getByTestId('test-system-audio'));
    const result = await screen.findByTestId('capture-result-system-audio');
    expect(result.dataset.tone).toBe('warn');
    expect(result.textContent).toMatch(/no sound arrived/);
    expect(result.textContent).toMatch(/System Audio Recording Only/);
    expect(screen.getByTestId('setup-item-system-audio').dataset.state).toBe('unverified');
    expect(within(result.closest('section')!).getByRole('button', { name: 'Open System Settings' })).toBeTruthy();
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Skip for now');
  });

  it('shows the levels of the running test, and "Check again" re-reads the status', () => {
    const { onRefresh, rerender } = renderOnboarding({ initialStep: 'permissions' }, { setup: { testCapture: vi.fn(() => new Promise<never>(() => {})) } });
    expect(screen.queryByTestId('level-meter')).toBeNull();
    fireEvent.click(screen.getByTestId('test-microphone'));
    rerender({ levels: { meetingId: null, hint: null, channels: [{ channel: 0, peak: 0.3, flat: false }] } });
    expect(screen.getByTestId('level-meter').textContent).toMatch(/Microphone.*sound/);
    // While a test runs the other test and the step buttons wait.
    expect((screen.getByTestId('test-system-audio') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(onRefresh).toHaveBeenCalled();
  });

  it('a meeting in progress switches the tests off and says why', () => {
    renderOnboarding({ initialStep: 'permissions', session: { ...IDLE_SESSION, status: 'listening', meetingId: 'm1' } });
    expect((screen.getByTestId('test-microphone') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('onboarding-permissions').textContent).toMatch(/A meeting is running/);
  });

  it('a refused test command is said in words', async () => {
    renderOnboarding({ initialStep: 'permissions' }, { setup: { testCapture: vi.fn(async () => Promise.reject(new Error('A session is already running. Stop it first.'))) } });
    fireEvent.click(screen.getByTestId('test-microphone'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/The test could not run\. A session is already running/);
  });
});

describe('Onboarding: speech service', () => {
  const noKey = fakeSetupView({
    status: fakeSetupStatus({
      speech: { provider: 'deepgram', label: 'Deepgram', needsKey: true, keyStored: false, verification: null },
      items: { speech: { state: 'not-set-up', text: 'No key is saved for Deepgram.' } },
    }),
  });

  it('a provider without a key is "not set up", not an error; the mock is offered as "Try without an account"', () => {
    const { onChangeSettings } = renderOnboarding({ initialStep: 'speech', view: noKey });
    const item = screen.getByTestId('setup-item-speech');
    expect(item.dataset.state).toBe('not-set-up');
    expect(item.textContent).toBe('Not set up No key is saved for Deepgram.');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('verify-speech')).toBeNull(); // nothing to check yet
    const mock = screen.getByTestId('speech-choice-mock');
    expect(mock.textContent).toMatch(/Try without an account/);
    expect(mock.textContent).toMatch(/Sends no audio anywhere/);
    fireEvent.click(within(mock).getByRole('radio'));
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
    const { rerender } = renderOnboarding({ initialStep: 'speech', view: fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'unverified', text: 'A key is saved for Deepgram. It has not been checked yet.' } } }) }) }, { setup: { verifySpeech } });
    fireEvent.click(screen.getByTestId('verify-speech'));
    expect(screen.getByTestId('setup-item-speech').dataset.state).toBe('checking');
    await act(async () => resolve(refused));
    rerender({ view: refused });
    expect(screen.getByTestId('setup-item-speech')).toMatchObject({ dataset: { state: 'problem' } });
    expect(screen.getByTestId('setup-item-speech').textContent).toMatch(/did not accept this key/);
  });

  it('the mock is labelled as a stand-in and needs no key field', () => {
    const mock = fakeSetupView({
      status: fakeSetupStatus({ speech: { provider: 'mock', label: 'Mock', needsKey: false, keyStored: false, verification: null }, items: { speech: { state: 'demo', text: 'Mock: scripted sample captions, not what is actually said.' } } }),
    });
    renderOnboarding({ initialStep: 'speech', view: mock, settings: settings({ sttProvider: 'mock' }) });
    expect(screen.getByTestId('setup-item-speech').textContent).toMatch(/^Stand-in Mock: scripted sample captions/);
    expect(screen.queryByTestId('speech-key')).toBeNull();
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Continue');
  });
});

describe('Onboarding: Claude', () => {
  const claudeView = (state: 'ready' | 'unknown' | 'error', code?: 'not-logged-in' | 'no-api-key' | 'invalid-api-key', backend: 'claude-subscription' | 'anthropic-api' = 'claude-subscription'): SetupView =>
    fakeSetupView({
      claudeSignInCommand: "'/Applications/Note Taker.app/Contents/Resources/claude' auth login",
      status: fakeSetupStatus({
        claude: { status: { backend, state, error: code ? { code, message: `Claude: ${code}` } : null, model: 'm' }, lastOkAt: null, fake: false },
        items: { claude: state === 'ready' ? {} : { state: code === 'invalid-api-key' ? 'problem' : state === 'unknown' ? 'unverified' : 'not-set-up', text: code ? `Claude: ${code}` : 'Not checked yet.' } },
      }),
    });

  it('shows which connection is selected and its status', () => {
    const { api } = renderOnboarding({ initialStep: 'claude', view: claudeView('ready') });
    expect((within(screen.getByTestId('claude-choice-claude-subscription')).getByRole('radio') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('setup-item-claude').textContent).toBe('Ready Working (Claude subscription).');
    expect(screen.queryByTestId('claude-sign-in')).toBeNull();
    expect(api.llm.test).not.toHaveBeenCalled(); // known to work: no request is spent
  });

  it('a connection not checked in this run is checked once, with one tiny request', async () => {
    const { api, onRefresh } = renderOnboarding({ initialStep: 'claude', view: claudeView('unknown') });
    await waitFor(() => expect(api.llm.test).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(api.llm.test).toHaveBeenCalledTimes(1);
  });

  it('not signed in: the exact one-time command for the bundled binary, a copy button and "Check again"; the app runs nothing itself', async () => {
    const { api } = renderOnboarding({ initialStep: 'claude', view: claudeView('error', 'not-logged-in') });
    const box = screen.getByTestId('claude-sign-in');
    expect(screen.getByTestId('claude-command').textContent).toBe("'/Applications/Note Taker.app/Contents/Resources/claude' auth login");
    expect(box.textContent).toMatch(/never sees your password/);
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

describe('Onboarding: sound check', () => {
  const check: SoundCheckState = { running: true, meetingId: 'check', sample: 'speech', sampleText: 'Welcome to Note Taker.', durationMs: 5000, error: null };
  const running: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: 'check', scenario: 'online', startedAt: 1 };
  /** The live state after the check's session produced one English turn. */
  function liveWithCaption() {
    const events: AppEvent[] = [
      { type: 'session.state', session: running },
      { type: 'turn.started', meetingId: 'check', turn: { id: 't1', meetingId: 'check', speakerKey: 'ch1:0', sourceLang: 'en', startMs: 0, endMs: null, displayLang: 'source' }, speaker: { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 } },
      { type: 'utterance.final', meetingId: 'check', turnId: 't1', utterance: { id: 'u1', turnId: 't1', startMs: 0, endMs: 900, text: 'Welcome to Note Taker.' } },
    ];
    return events.reduce((state, event) => appReducer(state, { kind: 'event', event }), INITIAL_APP_STATE).live;
  }

  it('plays the sample through a real session, shows it captured and captioned, and translates with one click', async () => {
    const soundCheck = vi.fn(async (action: 'start' | 'stop') => (action === 'start' ? check : { ...check, running: false, meetingId: null }));
    const { api, rerender, onForgetMeeting } = renderOnboarding({ initialStep: 'sound-check' }, { setup: { soundCheck } });
    fireEvent.click(screen.getByTestId('sound-check-start'));
    expect(soundCheck).toHaveBeenCalledWith('start');
    await waitFor(() => expect(screen.getByTestId('sound-check-start').textContent).toBe('Playing…'));

    const live = liveWithCaption();
    rerender({ session: running, live, levels: { meetingId: 'check', hint: null, channels: [{ channel: 0, peak: 0.02, flat: false }, { channel: 1, peak: 0.4, flat: false }] } });
    expect(screen.getByTestId('level-meter').textContent).toMatch(/This Mac's sound.*sound/);
    expect(screen.getByTestId('onboarding-sound-check').textContent).toMatch(/The sample says: Welcome to Note Taker\./);
    const captions = screen.getByTestId('sound-check-captions');
    expect(captions.dataset.count).toBe('1');
    expect(captions.textContent).toMatch(/Welcome to Note Taker\./);

    fireEvent.click(screen.getByTestId('sound-check-translate'));
    expect(api.translation.setDisplayLang).toHaveBeenCalledWith({ meetingId: 'check', turnIds: ['t1'], displayLang: 'preferred', targetLang: 'zh-Hans' });

    // The session ends by itself: the captions stay, the result is said, the step counts as done.
    rerender({ session: IDLE_SESSION, live });
    expect((await screen.findByTestId('sound-check-result')).textContent).toBe('Captions are working.');
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Continue');
    expect(screen.getByTestId('sound-check-start').textContent).toBe('Play it again');

    // Leaving the step throws the check's meeting away.
    fireEvent.click(screen.getByTestId('onboarding-next'));
    await waitFor(() => expect(soundCheck).toHaveBeenCalledWith('stop'));
    await waitFor(() => expect(onForgetMeeting).toHaveBeenCalledWith('check'));
  });

  it('mock speech and a missing Claude are valid outcomes, clearly labelled', async () => {
    const view = fakeSetupView({
      status: fakeSetupStatus({ items: { speech: { state: 'demo', text: 'Mock: scripted sample captions.' }, claude: { state: 'not-set-up', text: 'Claude is not signed in on this Mac.' } } }),
    });
    const { rerender } = renderOnboarding({ initialStep: 'sound-check', view }, { setup: { soundCheck: vi.fn(async () => check) } });
    expect(screen.getByTestId('sound-check-mock').textContent).toMatch(/sample text, not the sentence you hear/);
    expect(screen.getByTestId('onboarding-sound-check').textContent).toMatch(/Claude is not set up or not checked yet/);
    fireEvent.click(screen.getByTestId('sound-check-start'));
    await waitFor(() => expect(screen.getByTestId('sound-check-start').textContent).toBe('Playing…'));
    const live = liveWithCaption();
    rerender({ session: running, live });
    rerender({ session: IDLE_SESSION, live });
    expect((await screen.findByTestId('sound-check-result')).textContent).toMatch(/With a real speech service they will be the words that are spoken/);
  });

  it('no captions: says so and points at the two steps that decide it', async () => {
    const { rerender } = renderOnboarding({ initialStep: 'sound-check' }, { setup: { soundCheck: vi.fn(async () => check) } });
    fireEvent.click(screen.getByTestId('sound-check-start'));
    await waitFor(() => expect(screen.getByTestId('sound-check-start').textContent).toBe('Playing…'));
    rerender({ session: running, levels: { meetingId: 'check', hint: null, channels: [{ channel: 0, peak: 0.02, flat: false }, { channel: 1, peak: 0, flat: true }] } });
    expect(screen.getByTestId('onboarding-sound-check').textContent).toMatch(/No sound from this Mac is arriving/);
    rerender({ session: IDLE_SESSION });
    const result = await screen.findByTestId('sound-check-result');
    expect(result.dataset.tone).toBe('warn');
    expect(result.textContent).toMatch(/No captions arrived/);
    expect(screen.getByTestId('onboarding-next').textContent).toBe('Skip for now');
  });

  it('a start that fails on a permission says why and leads to the step that fixes it', async () => {
    const failed: SoundCheckState = { ...check, running: false, meetingId: null, error: { code: 'system-audio-permission', message: 'System audio recording permission is missing.' } };
    renderOnboarding({ initialStep: 'sound-check' }, { setup: { soundCheck: vi.fn(async () => failed) } });
    fireEvent.click(screen.getByTestId('sound-check-start'));
    const error = await screen.findByTestId('sound-check-error');
    expect(error.textContent).toMatch(/System audio recording permission is missing/);
    fireEvent.click(within(error).getByRole('button', { name: 'Go to Microphone and sound' }));
    expect(step()).toBe('permissions');
  });

  it('cannot start while a meeting runs', () => {
    renderOnboarding({ initialStep: 'sound-check', session: { ...IDLE_SESSION, status: 'listening', meetingId: 'real' } });
    expect((screen.getByTestId('sound-check-start') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('onboarding-sound-check').textContent).toMatch(/A meeting is running\. Stop it first\./);
  });
});

describe('Onboarding: done', () => {
  it('says what is ready, what runs on a stand-in and what is not ready, with the way to each', () => {
    const view = fakeSetupView({
      status: fakeSetupStatus({ items: { speech: { state: 'demo', text: 'Mock captions.' }, claude: { state: 'not-set-up', text: 'Claude is not signed in on this Mac.' } } }),
    });
    const { onFinish } = renderOnboarding({ initialStep: 'done', view });
    expect(screen.getByTestId('done-title').textContent).toBe('Ready to start');
    expect(within(screen.getByTestId('done-ready')).getAllByRole('listitem').map((li) => li.querySelector('strong')!.textContent)).toEqual(['Audio capture', 'Microphone', 'System audio']);
    expect(screen.getByTestId('done-stand-ins').textContent).toMatch(/Speech service.*Mock captions/);
    const missing = screen.getByTestId('done-not-ready');
    expect(missing.textContent).toMatch(/Claude.*not signed in/);
    fireEvent.click(screen.getByTestId('onboarding-start'));
    expect(onFinish).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByTestId('onboarding-finish'));
    expect(onFinish).toHaveBeenLastCalledWith(false);
    fireEvent.click(within(missing).getByRole('button', { name: 'Set up' }));
    expect(step()).toBe('claude');
  });

  it('mentions the glossary as something optional for later, with a link, not as a step', () => {
    const onOpenGlossary = vi.fn();
    renderOnboarding({ initialStep: 'done', onOpenGlossary });
    expect(within(screen.getByRole('navigation', { name: 'Setup steps' })).getAllByRole('button')).toHaveLength(7);
    expect(screen.getByRole('navigation', { name: 'Setup steps' }).textContent).not.toMatch(/glossary/i);
    const note = screen.getByTestId('onboarding-glossary');
    expect(note.textContent).toMatch(/^Optional, for later/);
    fireEvent.click(within(note).getByRole('button', { name: 'Open the glossary in Settings' }));
    expect(onOpenGlossary).toHaveBeenCalledTimes(1);
    cleanup();
    renderOnboarding({ initialStep: 'done' });
    expect(screen.queryByTestId('onboarding-glossary')).toBeNull();
  });

  it('"Everything is ready" only when every item is proven; Start is offered even when something blocks it', () => {
    renderOnboarding({ initialStep: 'done' });
    expect(screen.getByTestId('done-title').textContent).toBe('Everything is ready');
    cleanup();
    renderOnboarding({ initialStep: 'done', view: fakeSetupView({ status: fakeSetupStatus({ items: { speech: { state: 'not-set-up', text: 'No key is saved for Deepgram.' } } }) }) });
    expect(screen.getByTestId('done-title').textContent).toBe('Almost there');
    expect(screen.getByTestId('onboarding-done').textContent).toMatch(/You can press Start anyway/);
    expect((screen.getByTestId('onboarding-start') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('App: when setup shows', () => {
  const fresh = fakeSetupView({
    autoShow: true,
    onboarding: { step: 'welcome', finishedAt: null, closedAt: null },
    status: fakeSetupStatus({ items: { speech: { state: 'not-set-up', text: 'No key is saved for Deepgram.' } } }),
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

  it('a failed Start links to the setup step that fixes it', async () => {
    const error: SessionSnapshot = { ...IDLE_SESSION, status: 'error', mode: 'live', error: { code: 'stt-auth', message: 'No API key is stored for Deepgram Nova-3.' } };
    const fake = fakeApi({}, fakeSetupView(), error);
    render(
      <ApiProvider value={fake.api}>
        <App />
      </ApiProvider>,
    );
    fireEvent.click(await screen.findByTestId('error-open-setup'));
    expect(screen.getByTestId('onboarding').dataset.step).toBe('speech');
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
    expect(rows.map((li) => li.dataset.state)).toEqual(['ready', 'ready', 'unverified', 'demo', 'ready']);
    expect(within(rows[0]!).queryByRole('button')).toBeNull();
    fireEvent.click(within(rows[2]!).getByRole('button', { name: 'Set up' }));
    expect(onOpenSetup).toHaveBeenCalledWith('permissions');
    fireEvent.click(within(rows[3]!).getByRole('button', { name: 'Change' }));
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
