// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS,
  IDLE_SESSION,
  type AppEvent,
  type AskEntry,
  type HotkeyStatus,
  type MeetingDetail,
  type NoteTakerApi,
  type NotesEntry,
  type SearchResults,
  type SessionSnapshot,
  type SettingsPatch,
  type SettingsView as SettingsData,
  type Speaker,
  type UiEvent,
} from '@shared/index';
import { ApiProvider } from '../api';
import { App } from '../App';
import { HotkeySettings, OverlaySettings } from '../components/OverlaySettings';
import { OverlayApp, OVERLAY_TURNS, TEXT_BACKING_MIN_ALPHA } from './OverlayApp';
import { planOverlayFit } from './overlayFit';
import { fakeSetupApi } from '../components/onboarding/testSupport'; // M4-A

afterEach(cleanup);

const S1: Speaker = { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 };
const ME: Speaker = { speakerKey: 'ch0:0', displayName: null, isSelf: true, ordinal: 0 };
const M = 'm1';
const LISTENING: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: M, startedAt: 1_000 };

function settingsView(patch: Partial<SettingsData['settings']> = {}): SettingsData {
  return { settings: { ...DEFAULT_SETTINGS, ...patch }, providerKeys: {}, secureStorageAvailable: true };
}

function fakeApi(options: { session?: SessionSnapshot; detail?: MeetingDetail | null; settings?: SettingsData; status?: HotkeyStatus[] } = {}) {
  const listeners = new Set<(event: AppEvent) => void>();
  const uiListeners = new Set<(event: UiEvent) => void>();
  const api = {
    session: {
      start: vi.fn(async () => IDLE_SESSION),
      stop: vi.fn(async () => IDLE_SESSION),
      getState: vi.fn(async () => options.session ?? IDLE_SESSION),
    },
    speakers: { rename: vi.fn(async () => undefined), setSelf: vi.fn(async (_req: { meetingId: string; speakerKey: string; isSelf: boolean }) => undefined) },
    // M4 glossary: empty unless a test fills it.
    glossary: {
      get: vi.fn(async (_req?: { meetingId?: string | null }) => ({ entries: [], meetingEntries: [], suggestions: [] })),
      add: vi.fn(async (req: { term: string; note?: string }) => ({ id: 'g-new', term: req.term, note: req.note ?? '' })),
      update: vi.fn(async (req: { id: string; term: string; note: string }) => req),
      remove: vi.fn(async (_id: string) => undefined),
      import: vi.fn(async () => ({ added: 0, updated: 0, skipped: 0, view: { entries: [], meetingEntries: [], suggestions: [] } })),
    },
    meetings: {
      list: vi.fn(async () => []),
      get: vi.fn(async () => options.detail ?? null),
      delete: vi.fn(async () => undefined),
      rename: vi.fn(async () => {
        throw new Error('not used');
      }),
    },
    settings: {
      get: vi.fn(async () => options.settings ?? settingsView()),
      set: vi.fn(async (_patch: SettingsPatch) => options.settings ?? settingsView()),
    },
    events: {
      subscribe: (listener: (event: AppEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    system: { openPrivacySettings: vi.fn(async () => undefined) },
    bookmarks: {
      add: vi.fn(async () => ({ meetingId: 'm1', atMs: 1000, label: '', id: 1 })),
      update: vi.fn(async (req: { meetingId: string; id: number; label: string }) => ({ meetingId: req.meetingId, atMs: 1000, label: req.label, id: req.id })),
      remove: vi.fn(async () => undefined),
    },
    notes: {
      get: vi.fn(async (meetingId: string) => ({ meetingId, entries: [] as NotesEntry[] })),
      generate: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      copy: vi.fn(async () => undefined),
      export: vi.fn(async () => ({ saved: true, path: '/tmp/x.md' })),
    },
    ...fakeSetupApi(), // M4-A
    search: { meetings: vi.fn(async (req: { query: string }): Promise<SearchResults> => ({ query: req.query, groups: [], truncated: false })) },
    menu: { subscribe: () => () => undefined },
    overlay: {
      getState: vi.fn(async () => ({ visible: false })),
      setVisible: vi.fn(async (visible: boolean) => ({ visible })),
      expand: vi.fn(async () => ({ visible: false })),
      setInteractive: vi.fn(async (_interactive: boolean) => undefined),
      showMainWindow: vi.fn(async (_view: 'live' | 'settings') => undefined),
    },
    hotkeys: {
      getStatus: vi.fn(async () => options.status ?? []),
      setSuspended: vi.fn(async (_suspended: boolean) => options.status ?? []),
    },
    translation: {
      request: vi.fn(async (_req: unknown) => undefined),
      setDisplayLang: vi.fn(async (_req: unknown) => undefined),
      translateAll: vi.fn(async (_req: unknown) => ({ total: 0 })),
      cancelAll: vi.fn(async (_id: string) => undefined),
    },
    assistant: {
      explain: vi.fn(async (_req: unknown): Promise<{ cached: string | null }> => ({ cached: null })),
      ask: vi.fn(async (_req: unknown) => undefined),
      cancel: vi.fn(async (_id: string) => undefined),
      askHistory: vi.fn(async (_id: string): Promise<AskEntry[]> => []),
    },
    llm: {
      getStatus: vi.fn(async () => ({ backend: 'claude-subscription' as const, state: 'unknown' as const, error: null, model: 'claude-haiku-5-5' })),
      test: vi.fn(async () => ({ ok: true as const, backend: 'claude-subscription' as const, model: 'claude-haiku-5-5', firstTextMs: 1, totalMs: 2 })),
    },
    ui: {
      subscribe: (listener: (event: UiEvent) => void) => {
        uiListeners.add(listener);
        return () => uiListeners.delete(listener);
      },
    },
    insights: {
      openKeyPoints: vi.fn(async (_id: string) => null),
      closeKeyPoints: vi.fn(async (_id: string) => undefined),
      refreshKeyPoints: vi.fn(async (_id: string) => undefined),
      setKeyPointsView: vi.fn(async (_req: { meetingId: string; view: 'preferred' | 'meeting' }) => null),
      catchUp: vi.fn(async (_req: { meetingId: string; minutes?: number }) => ({ requestId: 'c1' })),
      cancelCatchUp: vi.fn(async (_id: string) => undefined),
      setOverlayCardHeight: vi.fn(async (_height: number) => undefined),
    },
  } satisfies NoteTakerApi;
  const emit = (event: AppEvent): void => act(() => listeners.forEach((listener) => listener(event)));
  const emitUi = (event: UiEvent): void => act(() => uiListeners.forEach((listener) => listener(event)));
  return { api, emit, emitUi };
}

async function mountOverlay(api: NoteTakerApi): Promise<void> {
  await act(async () => {
    render(
      <ApiProvider value={api}>
        <OverlayApp />
      </ApiProvider>,
    );
  });
}

const started = (id: string, speaker: Speaker, startMs: number, sourceLang = 'en'): AppEvent => ({
  type: 'turn.started',
  meetingId: M,
  turn: { id, meetingId: M, speakerKey: speaker.speakerKey, sourceLang, startMs, endMs: null, displayLang: 'source' },
  speaker,
});
const partial = (turnId: string, text: string): AppEvent => ({ type: 'utterance.partial', meetingId: M, turnId, text, startMs: 0, endMs: 1 });
const final = (turnId: string, id: string, text: string): AppEvent => ({
  type: 'utterance.final',
  meetingId: M,
  turnId,
  utterance: { id, turnId, startMs: 0, endMs: 1, text },
});
const turnTexts = (): string[] => [...document.querySelectorAll('.turn-text')].map((el) => el.textContent ?? '');

describe('OverlayApp', () => {
  it('shows the listening state on its own, so the indicator holds when only the overlay is visible', async () => {
    const { api, emit } = fakeApi({ session: LISTENING });
    await mountOverlay(api);
    expect(screen.getByRole('status').textContent).toContain('Listening');
    expect(screen.getByRole('log').textContent).toContain('Captions appear here');
    emit({ type: 'session.state', session: { ...LISTENING, status: 'reconnecting', keepingRawAudio: true } });
    expect(screen.getByRole('status').textContent).toContain('Reconnecting');
    expect(screen.getByRole('status').textContent).toContain('Keeping audio');
    emit({ type: 'session.state', session: IDLE_SESSION });
    expect(screen.getByRole('status').textContent).toBe('Not listening');
  });

  it('follows the same event stream as the full window: speaker labels, finalized text and the in-progress line', async () => {
    const { api, emit } = fakeApi({ session: LISTENING });
    await mountOverlay(api);
    emit(started('t1', S1, 0));
    emit(partial('t1', 'We need to move'));
    expect(document.querySelector('.partial')?.textContent).toBe('We need to move');
    emit(final('t1', 'u1', 'We need to move the launch.'));
    emit(partial('t1', 'Because the vendor'));
    emit(started('t2', ME, 2_000, 'zh-Hans'));
    emit(partial('t2', '我同意'));
    expect(turnTexts()).toEqual(['We need to move the launch. Because the vendor', '我同意']);
    expect([...document.querySelectorAll('.speaker-label')].map((el) => el.textContent)).toEqual(['Speaker 1', 'Me']);
    // The turn row is the shared one: language tag, sentence spans and the reserved translate slot are all there.
    expect(document.querySelector('.turn-text[lang="zh-Hans"]')).toBeTruthy();
    expect(document.querySelectorAll('[data-slot=translate]')).toHaveLength(2);
    expect(document.querySelector('.sentence')?.getAttribute('data-utterance-id')).toBe('u1');
  });

  it('is idempotent: re-delivered events and hydration do not duplicate text', async () => {
    const detail: MeetingDetail = {
      meeting: { id: M, title: 'Sync', scenario: 'online', startedAt: 1_000, endedAt: null, sourceLang: 'en', preferredLang: 'zh-Hans', audioDir: null },
      speakers: [{ ...S1, displayName: 'Sarah' }],
      turns: [
        { id: 't1', meetingId: M, speakerKey: S1.speakerKey, sourceLang: 'en', startMs: 0, endMs: 900, displayLang: 'source', utterances: [{ id: 'u1', turnId: 't1', startMs: 0, endMs: 900, text: 'Hello there.' }] },
      ],
      translations: [],
    };
    const { api, emit } = fakeApi({ session: LISTENING, detail });
    await mountOverlay(api);
    expect(api.meetings.get).toHaveBeenCalledWith(M);
    emit(started('t1', S1, 0));
    emit(final('t1', 'u1', 'Hello there.'));
    emit(final('t1', 'u1', 'Hello there.'));
    expect(turnTexts()).toEqual(['Hello there.']);
    expect(document.querySelector('.speaker-label')?.textContent).toBe('Sarah'); // the stored name wins
    emit({ type: 'speaker.renamed', meetingId: M, speakerKey: S1.speakerKey, displayName: 'Priya' });
    expect(document.querySelector('.speaker-label')?.textContent).toBe('Priya');
  });

  it(`keeps only the last ${OVERLAY_TURNS} turns that have text`, async () => {
    const { api, emit } = fakeApi({ session: LISTENING });
    await mountOverlay(api);
    for (let i = 1; i <= 5; i++) {
      emit(started(`t${i}`, i % 2 ? S1 : ME, i * 1_000));
      emit(final(`t${i}`, `u${i}`, `Sentence ${i}.`));
    }
    emit(started('t6', S1, 6_000)); // a turn with no text yet is not shown
    expect(turnTexts()).toEqual(['Sentence 3.', 'Sentence 4.', 'Sentence 5.']);
  });

  it('pause freezes the lines on screen without touching the session; resume jumps to the latest', async () => {
    const { api, emit } = fakeApi({ session: LISTENING });
    await mountOverlay(api);
    emit(started('t1', S1, 0));
    emit(final('t1', 'u1', 'First.'));
    fireEvent.click(screen.getByRole('button', { name: 'Pause captions' }));
    emit(final('t1', 'u2', 'Second.'));
    emit(started('t2', ME, 2_000));
    emit(final('t2', 'u3', 'Third.'));
    expect(turnTexts()).toEqual(['First.']);
    expect(screen.getByText('Captions paused')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Listening');
    expect(api.session.stop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Resume captions' }));
    expect(turnTexts()).toEqual(['First. Second.', 'Third.']);
    expect(screen.queryByText('Captions paused')).toBeNull();
  });

  it('ends a pause when the session ends', async () => {
    const { api, emit } = fakeApi({ session: LISTENING });
    await mountOverlay(api);
    emit(started('t1', S1, 0));
    emit(final('t1', 'u1', 'First.'));
    fireEvent.click(screen.getByRole('button', { name: 'Pause captions' }));
    emit(final('t1', 'u2', 'Second.'));
    emit({ type: 'session.state', session: IDLE_SESSION });
    expect(turnTexts()).toEqual(['First. Second.']);
    expect(screen.getByRole('button', { name: 'Pause captions' })).toBeTruthy();
  });

  it('has the expand and hide controls, and "Catch me up" in its slot (M3-H)', async () => {
    const { api } = fakeApi({ session: LISTENING });
    await mountOverlay(api);
    fireEvent.click(screen.getByRole('button', { name: 'Open the full window' }));
    expect(api.overlay.expand).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Hide the overlay' }));
    expect(api.overlay.setVisible).toHaveBeenCalledExactlyOnceWith(false);
    const slot = document.querySelector('[data-slot=catch-up]');
    expect(slot?.querySelector('button')?.textContent).toBe('Catch me up');
  });

  it('takes its text size from the settings and follows a change made in another window', async () => {
    const { api, emitUi } = fakeApi({ session: LISTENING, settings: settingsView({ overlayTextScale: 1.5 }) });
    await mountOverlay(api);
    const root = screen.getByTestId('overlay');
    expect(root.style.getPropertyValue('--caption-size')).toBe('25.5px');
    expect(root.style.getPropertyValue('--caption-line')).toBe('42px');
    emitUi({ type: 'settings.changed', view: settingsView({ overlayTextScale: 1 }) });
    expect(root.style.getPropertyValue('--caption-size')).toBe('17px');
  });

  it('with click-through on, takes the mouse only while the pointer is on the bar or a button', async () => {
    const { api, emitUi } = fakeApi({ session: LISTENING, settings: settingsView({ overlayClickThrough: true }) });
    await mountOverlay(api);
    const bar = document.querySelector('.overlay-bar') as HTMLElement;
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 26, left: 0, right: 760 } as DOMRect);
    fireEvent.mouseMove(screen.getByRole('log'), { clientX: 300, clientY: 90 });
    expect(api.overlay.setInteractive).not.toHaveBeenCalled(); // already click-through
    fireEvent.mouseMove(bar, { clientX: 300, clientY: 10 });
    expect(api.overlay.setInteractive).toHaveBeenLastCalledWith(true);
    fireEvent.mouseMove(screen.getByRole('log'), { clientX: 300, clientY: 90 });
    expect(api.overlay.setInteractive).toHaveBeenLastCalledWith(false);
    fireEvent.mouseMove(screen.getByRole('button', { name: 'Pause captions' }), { clientX: 700, clientY: 12 });
    expect(api.overlay.setInteractive).toHaveBeenLastCalledWith(true);
    fireEvent.mouseLeave(document.documentElement);
    expect(api.overlay.setInteractive).toHaveBeenLastCalledWith(false);
    expect(api.overlay.setInteractive).toHaveBeenCalledTimes(4);
    // Turned off in Settings: the page stops reporting.
    fireEvent.mouseMove(bar, { clientX: 300, clientY: 10 });
    emitUi({ type: 'settings.changed', view: settingsView({ overlayClickThrough: false }) });
    expect(api.overlay.setInteractive).toHaveBeenLastCalledWith(false);
    const calls = api.overlay.setInteractive.mock.calls.length;
    fireEvent.mouseMove(bar, { clientX: 300, clientY: 10 });
    expect(api.overlay.setInteractive).toHaveBeenCalledTimes(calls);
  });
});

describe('OverlayApp: defects from the M2 test report', () => {
  const failed = (code: 'stt-auth' | 'mic-permission'): SessionSnapshot => ({ ...IDLE_SESSION, status: 'error', mode: 'live', error: { code, message: 'developer detail' } });

  it('says why a start failed and opens the full window on Settings for a key problem (M2-D-02)', async () => {
    const { api } = fakeApi({ session: failed('stt-auth') });
    await mountOverlay(api);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('The speech service key is missing or was not accepted');
    expect(alert.textContent).not.toContain('developer detail');
    fireEvent.click(within(alert).getByRole('button', { name: 'Open Settings' }));
    expect(api.overlay.showMainWindow).toHaveBeenCalledExactlyOnceWith('settings');
    expect(api.overlay.expand).not.toHaveBeenCalled(); // the overlay stays
  });

  it('sends a permission problem to the full window, where the steps and the System Settings button are', async () => {
    const { api, emit } = fakeApi({ session: failed('mic-permission') });
    await mountOverlay(api);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('not allowed to use the microphone');
    fireEvent.click(within(alert).getByRole('button', { name: 'Show details' }));
    expect(api.overlay.showMainWindow).toHaveBeenCalledExactlyOnceWith('live');
    // Dismissed, it stays away for that error; a new session clears it anyway.
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss this message' }));
    expect(screen.queryByRole('alert')).toBeNull();
    emit({ type: 'session.state', session: LISTENING });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('fades only the background: the text backing never goes below its minimum (M2-D-10)', async () => {
    const { api, emitUi } = fakeApi({ session: LISTENING, settings: settingsView({ overlayOpacity: 0.3 }) });
    await mountOverlay(api);
    const root = screen.getByTestId('overlay');
    expect(root.style.getPropertyValue('--overlay-bg-alpha')).toBe('0.3');
    expect(root.style.getPropertyValue('--overlay-backing-alpha')).toBe(String(TEXT_BACKING_MIN_ALPHA));
    emitUi({ type: 'settings.changed', view: settingsView({ overlayOpacity: 0.95 }) });
    expect(root.style.getPropertyValue('--overlay-bg-alpha')).toBe('0.95');
    expect(root.style.getPropertyValue('--overlay-backing-alpha')).toBe('0.95');
  });
});

describe('overlay fit (M2-D-11, M3-D-09)', () => {
  /** A turn: a 22 px header, `lines` lines of text, 2 px under the text. */
  const row = (lines: number, lineHeight = 28) => ({ height: 22 + lines * lineHeight + 2, lineHeight, textHeight: lines * lineHeight, belowText: 2 });
  it('shows every turn when all fit', () => {
    expect(planOverlayFit([row(1), row(1)], 122)).toEqual({ hidden: 0, topInset: 0 });
    expect(planOverlayFit([], 122)).toEqual({ hidden: 0, topInset: 0 });
  });
  it('fills the room above the newest turns with the last whole lines of the turn before them', () => {
    // 52 px for the newest turn; 70 px left: 2 px under the text, two lines (56 px), 12 px clipped.
    expect(planOverlayFit([row(1), row(4), row(1)], 122)).toEqual({ hidden: 1, topInset: 12 });
    // Never more lines than the turn has: the cut then falls at the top of its text, not in its header.
    expect(planOverlayFit([row(1), row(2), row(1)], 122)).toEqual({ hidden: 1, topInset: 12 });
    expect(planOverlayFit([row(3), row(1)], 151)).toEqual({ hidden: 0, topInset: 13 });
  });
  it('shows nothing of a turn when not even one of its lines fits', () => {
    // 52 px used, 20 px left: less than a line.
    expect(planOverlayFit([row(1), row(4), row(1)], 72)).toEqual({ hidden: 2, topInset: 0 });
    expect(planOverlayFit([{ ...row(4), lineHeight: 0 }, row(1)], 122)).toEqual({ hidden: 1, topInset: 0 });
  });
  it('cuts a newest turn that is taller than the strip exactly between two lines', () => {
    // 122 px of room, 2 px under the text: 4 whole lines (112 px) fit, 8 px are clipped off the top.
    expect(planOverlayFit([row(1), row(1), row(8)], 122)).toEqual({ hidden: 2, topInset: 8 });
    expect(planOverlayFit([row(8)], 58)).toEqual({ hidden: 0, topInset: 0 });
    // Always at least one line, even in a strip shorter than a line.
    expect(planOverlayFit([row(8)], 20)).toEqual({ hidden: 0, topInset: 0 });
    expect(planOverlayFit([row(8, 42)], 122)).toEqual({ hidden: 0, topInset: 36 });
  });
});

describe('full window: overlay switch', () => {
  it('shows and hides the overlay from the top bar and follows changes made elsewhere', async () => {
    const { api, emitUi } = fakeApi();
    await act(async () => {
      render(
        <ApiProvider value={api}>
          <App />
        </ApiProvider>,
      );
    });
    const button = screen.getByRole('button', { name: 'Overlay' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      fireEvent.click(button);
    });
    expect(api.overlay.setVisible).toHaveBeenLastCalledWith(true);
    emitUi({ type: 'overlay.state', state: { visible: true } }); // e.g. shown by the hotkey or the tray
    expect(button.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      fireEvent.click(button);
    });
    expect(api.overlay.setVisible).toHaveBeenLastCalledWith(false);
  });
});

describe('Settings: overlay and shortcuts', () => {
  const renderSection = (ui: React.ReactElement, api: NoteTakerApi): void => {
    render(<ApiProvider value={api}>{ui}</ApiProvider>);
  };

  it('saves opacity, text size, capture exclusion and click-through', () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    renderSection(<OverlaySettings view={settingsView()} onChange={onChange} />, fakeApi().api);
    fireEvent.change(screen.getByLabelText('Background opacity'), { target: { value: '0.6' } });
    expect(onChange).toHaveBeenLastCalledWith({ overlayOpacity: 0.6 });
    fireEvent.change(screen.getByLabelText('Text size'), { target: { value: '1.4' } });
    expect(onChange).toHaveBeenLastCalledWith({ overlayTextScale: 1.4 });
    expect((screen.getByLabelText('Hide from screen sharing') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText('Hide from screen sharing'));
    expect(onChange).toHaveBeenLastCalledWith({ overlayHideFromCapture: false });
    fireEvent.click(screen.getByLabelText('Let clicks pass through'));
    expect(onChange).toHaveBeenLastCalledWith({ overlayClickThrough: true });
  });

  it('lists every shortcut, the bookmark one included', async () => {
    const { api } = fakeApi();
    await act(async () => renderSection(<HotkeySettings view={settingsView()} onChange={vi.fn().mockResolvedValue(undefined)} />, api));
    const keys = (action: string): string => within(screen.getByTestId(`hotkey-${action}`)).getByTestId('hotkey-keys').textContent ?? '';
    expect(keys('toggleSession')).toMatch(/S$/);
    expect(keys('toggleOverlay')).toMatch(/O$/);
    expect(keys('translateLatest')).toMatch(/T$/);
    expect(keys('bookmark')).toMatch(/B$/);
    expect((screen.getByRole('button', { name: 'Change the shortcut for Bookmark this moment' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('records a new shortcut with the hotkeys switched off meanwhile, and saves the whole table', async () => {
    const { api } = fakeApi();
    const onChange = vi.fn().mockResolvedValue(undefined);
    await act(async () => renderSection(<HotkeySettings view={settingsView()} onChange={onChange} />, api));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Change the shortcut for Show or hide the overlay' }));
    });
    expect(api.hotkeys.setSuspended).toHaveBeenLastCalledWith(true);
    const recorder = screen.getByRole('button', { name: /^Press the new shortcut for Show or hide the overlay/ });
    expect(document.activeElement).toBe(recorder);
    fireEvent.keyDown(recorder, { key: 'Control', code: 'ControlLeft', ctrlKey: true }); // only a modifier so far
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.keyDown(recorder, { key: 'π', code: 'KeyP', ctrlKey: true, altKey: true });
    });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ hotkeys: { ...DEFAULT_SETTINGS.hotkeys, toggleOverlay: 'Control+Alt+P' } });
    expect(api.hotkeys.setSuspended).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole('button', { name: /^Press the new shortcut/ })).toBeNull();
  });

  it('Escape cancels a recording without saving and without leaving Settings; Clear removes a shortcut', async () => {
    const { api } = fakeApi();
    const onChange = vi.fn().mockResolvedValue(undefined);
    const onWindowKey = vi.fn();
    window.addEventListener('keydown', onWindowKey);
    await act(async () => renderSection(<HotkeySettings view={settingsView()} onChange={onChange} />, api));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Change the shortcut for Start or stop listening' }));
    });
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('button', { name: /^Press the new shortcut/ }), { key: 'Escape', code: 'Escape' });
    });
    window.removeEventListener('keydown', onWindowKey);
    expect(onChange).not.toHaveBeenCalled();
    expect(onWindowKey).not.toHaveBeenCalled(); // the page's own Escape handling never saw it
    expect(api.hotkeys.setSuspended).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'Remove the shortcut for Translate the latest turn' }));
    expect(onChange).toHaveBeenLastCalledWith({ hotkeys: { ...DEFAULT_SETTINGS.hotkeys, translateLatest: null } });
  });

  it('shows why a shortcut was refused next to that shortcut', async () => {
    const { api } = fakeApi();
    const onChange = vi.fn().mockRejectedValue(new Error('Shortcut ⌃⌥S is already used for "Start or stop listening".'));
    await act(async () => renderSection(<HotkeySettings view={settingsView()} onChange={onChange} />, api));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Change the shortcut for Translate the latest turn' }));
    });
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('button', { name: /^Press the new shortcut/ }), { key: 's', code: 'KeyS', ctrlKey: true, altKey: true });
    });
    const row = screen.getByTestId('hotkey-translateLatest');
    expect(within(row).getByRole('alert').textContent).toBe('Shortcut ⌃⌥S is already used for "Start or stop listening".');
    expect(within(row).getByTestId('hotkey-keys').textContent).toMatch(/T$/); // unchanged
  });

  it('restores the default shortcuts in one step, and offers it only when something differs', async () => {
    const { api } = fakeApi();
    const onChange = vi.fn().mockResolvedValue(undefined);
    const changed = settingsView({ hotkeys: { ...DEFAULT_SETTINGS.hotkeys, toggleOverlay: 'Control+Alt+P', translateLatest: null } });
    await act(async () => renderSection(<HotkeySettings view={changed} onChange={onChange} />, api));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }));
    });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ hotkeys: DEFAULT_SETTINGS.hotkeys });
    cleanup();
    await act(async () => renderSection(<HotkeySettings view={settingsView()} onChange={onChange} />, api));
    expect((screen.getByRole('button', { name: 'Restore defaults' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says when another app already holds a shortcut', async () => {
    const status: HotkeyStatus[] = [
      { action: 'toggleSession', accelerator: 'Control+Alt+S', state: 'registered' },
      { action: 'toggleOverlay', accelerator: 'Control+Alt+O', state: 'unavailable' },
    ];
    const { api } = fakeApi({ status });
    await act(async () => renderSection(<HotkeySettings view={settingsView()} onChange={vi.fn().mockResolvedValue(undefined)} />, api));
    const taken = screen.getByTestId('hotkey-toggleOverlay');
    expect(within(taken).getByTestId('hotkey-status').textContent).toBe('Taken by another app');
    expect(taken.textContent).toContain('choose another');
    expect(within(screen.getByTestId('hotkey-toggleSession')).queryByTestId('hotkey-status')).toBeNull();
  });
});

/* ------------------------------------------------ translation in the overlay (M2-F) */

describe('OverlayApp: translating a turn', () => {
  const ZH = 'zh-Hans';
  const button = (id: string): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>(`[data-turn-id="${id}"] [data-testid=translate-button]`);
  const shown = (turnId: string, displayLang: 'source' | 'preferred'): AppEvent => ({ type: 'turn.displayLang', meetingId: M, turnIds: [turnId], displayLang });
  const done = (turnId: string, utteranceId: string, text: string): AppEvent => ({ type: 'translation.delta', meetingId: M, turnId, utteranceId, lang: ZH, delta: '', done: true, offset: text.length, text });

  it('has the same translate button as the full window, and swaps the text in place', async () => {
    const { api, emit } = fakeApi({ session: LISTENING });
    await mountOverlay(api);
    emit(started('t1', S1, 0));
    emit(final('t1', 'u1', 'We need to move the launch.'));
    emit(started('t2', ME, 1_000, ZH));
    emit(final('t2', 'u2', '我同意。'));
    expect(button('t1')!.textContent).toBe('中');
    expect(button('t2')).toBeNull(); // already in my language

    fireEvent.click(button('t1')!);
    expect(api.translation.setDisplayLang).toHaveBeenCalledExactlyOnceWith({ meetingId: M, turnIds: ['t1'], displayLang: 'preferred', targetLang: ZH });
    emit(shown('t1', 'preferred'));
    emit(done('t1', 'u1', '我们需要推迟上线。'));
    expect(turnTexts()).toEqual(['我们需要推迟上线。', '我同意。']);
    expect(button('t1')!.textContent).toBe('EN');
  });

  it('follows a switch made elsewhere (the hotkey, or the button in the full window)', async () => {
    const { api, emit } = fakeApi({ session: LISTENING });
    await mountOverlay(api);
    emit(started('t1', S1, 0));
    emit(final('t1', 'u1', 'First.'));
    emit(shown('t1', 'preferred'));
    emit({ type: 'translation.requested', meetingId: M, turnId: 't1', utteranceIds: ['u1'], sourceLang: 'en', targetLang: ZH });
    emit(done('t1', 'u1', '第一。'));
    expect(turnTexts()).toEqual(['第一。']);
    emit(shown('t1', 'source'));
    expect(turnTexts()).toEqual(['First.']);
    expect(api.translation.setDisplayLang).not.toHaveBeenCalled();
  });

  it('while captions are paused the lines stay frozen, but a turn on screen can still be translated', async () => {
    const { api, emit } = fakeApi({ session: LISTENING });
    await mountOverlay(api);
    emit(started('t1', S1, 0));
    emit(final('t1', 'u1', 'First.'));
    fireEvent.click(screen.getByRole('button', { name: 'Pause captions' }));
    emit(final('t1', 'u2', 'Second.')); // arrives during the pause: not shown
    fireEvent.click(button('t1')!);
    emit(shown('t1', 'preferred'));
    emit(done('t1', 'u1', '第一。'));
    emit(done('t1', 'u2', '第二。'));
    // The frozen sentence is translated; the sentence that arrived during the pause stays off screen.
    expect(turnTexts()).toEqual(['第一。']);
    expect(button('t1')!.textContent).toBe('EN');
    fireEvent.click(screen.getByRole('button', { name: 'Resume captions' }));
    expect(turnTexts()).toEqual(['第一。第二。']);
  });
});
