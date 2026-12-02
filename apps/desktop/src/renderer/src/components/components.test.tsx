// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS,
  IDLE_SESSION,
  STT_PROVIDER_IDS,
  type MenuAction,
  type AppEvent,
  type AskEntry,
  type LlmStatus,
  type LlmTestResult,
  type SetTurnDisplayLangRequest,
  type TranslateAllRequest,
  type TranslateTurnRequest,
  type MeetingDetail,
  type NoteTakerApi,
  type NotesEntry,
  type SearchResults,
  type SessionSnapshot,
  type SettingsView as SettingsData,
  type Speaker,
} from '@shared/index';
import { ApiProvider } from '../api';
import { App } from '../App';
import { ERROR_COPY } from '../lib/errors';
import { ErrorBanner } from './ErrorBanner';
import { MeetingsView } from './MeetingsView';
import { MeetingTranscript } from './MeetingTranscript';
import { ListeningIndicator } from './SessionBar';
import { SettingsView } from './SettingsView';
import { SpeakerLabel } from './SpeakerLabel';
import { AUTO_REQUEST_AFTER_MS } from './TurnRow';
import { fakeSetupApi } from './onboarding/testSupport'; // M4-A

const S1: Speaker = { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 };
const ME: Speaker = { speakerKey: 'ch0:0', displayName: null, isSelf: true, ordinal: 0 };

beforeAll(() => {
  // jsdom has no layout. Give every element a size so the virtualized list renders rows.
  class FakeResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}) };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect as DOMRect);
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 });
});
afterEach(cleanup);

describe('SpeakerLabel', () => {
  it('shows the default label and "Me" with their own colour classes', () => {
    render(
      <>
        <SpeakerLabel speaker={S1} fallback="ch1:0" onRename={() => {}} />
        <SpeakerLabel speaker={ME} fallback="ch0:0" onRename={() => {}} />
      </>,
    );
    expect(screen.getByText('Speaker 1').className).toContain('speaker-1');
    expect(screen.getByText('Me').className).toContain('speaker-self');
  });

  it('renames on Enter, trims, and resets with an empty name', () => {
    const onRename = vi.fn();
    const { rerender } = render(<SpeakerLabel speaker={S1} fallback="ch1:0" onRename={onRename} />);
    fireEvent.click(screen.getByRole('button'));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '  Sarah ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRename).toHaveBeenCalledWith('ch1:0', 'Sarah');
    expect(screen.queryByRole('textbox')).toBeNull();

    rerender(<SpeakerLabel speaker={{ ...S1, displayName: 'Sarah' }} fallback="ch1:0" onRename={onRename} />);
    fireEvent.click(screen.getByRole('button', { name: /Sarah/ }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onRename).toHaveBeenLastCalledWith('ch1:0', null);
  });

  it('cancels on Escape without renaming', () => {
    const onRename = vi.fn();
    render(<SpeakerLabel speaker={S1} fallback="ch1:0" onRename={onRename} />);
    fireEvent.click(screen.getByRole('button'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Nope' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(onRename).not.toHaveBeenCalled();
    expect(screen.getByRole('button').textContent).toBe('Speaker 1');
  });
});

describe('ErrorBanner', () => {
  it.each(Object.keys(ERROR_COPY) as (keyof typeof ERROR_COPY)[])('explains %s and offers its actions', (code) => {
    const handlers = { onRetry: vi.fn(), onOpenSettings: vi.fn(), onOpenPrivacy: vi.fn(), onDismiss: vi.fn() };
    const labels = {
      retry: 'Try again',
      'open-settings': 'Open Settings',
      'open-microphone-privacy': 'Open System Settings',
      'open-system-audio-privacy': 'Open System Settings',
    };
    render(<ErrorBanner error={{ code, message: "Error invoking remote method 'nt:cmd:session.start': Error: developer detail" }} {...handlers} />);
    const banner = screen.getByRole('alert');
    expect(banner.textContent).toContain(ERROR_COPY[code].title);
    expect(ERROR_COPY[code].body.length).toBeGreaterThan(40);
    expect(banner.textContent).toContain('developer detail');
    expect(banner.textContent).not.toContain('remote method'); // D-12
    for (const action of ERROR_COPY[code].actions) {
      fireEvent.click(within(banner).getByRole('button', { name: labels[action] }));
    }
    expect(handlers.onRetry).toHaveBeenCalledTimes(ERROR_COPY[code].actions.includes('retry') ? 1 : 0);
    expect(handlers.onOpenSettings).toHaveBeenCalledTimes(ERROR_COPY[code].actions.includes('open-settings') ? 1 : 0);
  });

  it('opens the matching macOS privacy pane from each permission error', () => {
    const onOpenPrivacy = vi.fn();
    const handlers = { onRetry: vi.fn(), onOpenSettings: vi.fn(), onOpenPrivacy, onDismiss: vi.fn() };
    const { unmount } = render(<ErrorBanner error={{ code: 'mic-permission', message: '' }} {...handlers} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open System Settings' }));
    expect(onOpenPrivacy).toHaveBeenLastCalledWith('microphone');
    unmount();
    render(<ErrorBanner error={{ code: 'system-audio-permission', message: '' }} {...handlers} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open System Settings' }));
    expect(onOpenPrivacy).toHaveBeenLastCalledWith('system-audio');
  });

  it('names the System Settings pane for both permission errors and sends a bad key to Settings', () => {
    expect(ERROR_COPY['mic-permission'].steps?.join(' ')).toContain('Microphone');
    expect(ERROR_COPY['system-audio-permission'].steps?.join(' ')).toContain('System Audio Recording');
    expect(ERROR_COPY['stt-auth'].actions).toContain('open-settings');
  });
});

describe('ListeningIndicator', () => {
  const show = (patch: Partial<SessionSnapshot>): HTMLElement => {
    render(<ListeningIndicator session={{ ...IDLE_SESSION, ...patch }} />);
    return screen.getByRole('status');
  };
  it('shows reconnecting as a badge next to "Listening"', () => {
    const el = show({ status: 'reconnecting', mode: 'live', meetingId: 'm', startedAt: Date.now() });
    expect(el.textContent).toContain('Reconnecting');
    expect(el.textContent).toContain('Listening');
  });
  it('says when raw audio is being kept', () => {
    expect(show({ status: 'listening', mode: 'live', keepingRawAudio: true }).textContent).toContain('Keeping audio');
  });
  it('says "Not listening" when idle', () => {
    expect(show({}).textContent).toBe('Not listening');
  });
});

function settingsView(patch: Partial<SettingsData> = {}): SettingsData {
  return { settings: { ...DEFAULT_SETTINGS }, providerKeys: {}, secureStorageAvailable: true, ...patch };
}

/** SettingsView's shortcut section reads the hotkey status through the API. */
function renderSettings(ui: React.ReactElement): void {
  render(<ApiProvider value={fakeApi().api}>{ui}</ApiProvider>);
}

describe('SettingsView', () => {
  it('renders key fields from the contract and the stored ids, and never a key value', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const view = settingsView({
      settings: { ...DEFAULT_SETTINGS, sttProvider: 'deepgram' } as SettingsData['settings'],
      providerKeys: { 'stt.acme': { isSet: true } },
    });
    renderSettings(<SettingsView view={view} onChange={onChange} onClose={() => {}} />);

    expect(screen.getByTestId('provider-key-stt.deepgram').textContent).toContain('No key');
    expect(screen.getByTestId('provider-key-anthropic').textContent).toContain('No key');
    const stored = screen.getByTestId('provider-key-stt.acme');
    expect(stored.textContent).toContain('Key saved');
    expect((within(stored).getByLabelText(/Acme/, { selector: 'input' }) as HTMLInputElement).value).toBe('');

    const field = screen.getByTestId('provider-key-stt.deepgram');
    const input = within(field).getByLabelText(/Deepgram/, { selector: 'input' }) as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: ' secret-123 ' } });
    await act(async () => {
      fireEvent.click(within(field).getByRole('button', { name: 'Save' }));
    });
    expect(onChange).toHaveBeenCalledWith({ providerKeys: { 'stt.deepgram': 'secret-123' } });
    expect(input.value).toBe(''); // cleared after saving

    // D-11: removing a key asks first, with the focus on Cancel.
    fireEvent.click(within(stored).getByRole('button', { name: /Remove/ }));
    const confirm = within(stored).getByRole('alertdialog');
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    fireEvent.click(within(stored).getByRole('button', { name: /Remove/ }));
    await act(async () => {
      fireEvent.click(within(stored).getByRole('button', { name: 'Remove key' }));
    });
    expect(onChange).toHaveBeenLastCalledWith({ providerKeys: { 'stt.acme': null } });
  });

  it('offers every speech service, and key fields only for those that need a key (D-04)', () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const view = settingsView({
      settings: { ...DEFAULT_SETTINGS, sttProvider: 'mock' },
      providerKeys: { 'stt.mock': { isSet: false }, 'stt.deepgram': { isSet: false } },
    });
    renderSettings(<SettingsView view={view} onChange={onChange} onClose={() => {}} />);
    const select = screen.getByLabelText('Speech service') as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual([...STT_PROVIDER_IDS]);
    expect(select.value).toBe('mock');
    // The mock needs no key and gets no field; the way back to Deepgram stays.
    expect(screen.queryByTestId('provider-key-stt.mock')).toBeNull();
    expect(screen.getByTestId('provider-key-stt.deepgram').textContent).not.toContain('In use');
    fireEvent.change(select, { target: { value: 'deepgram' } });
    expect(onChange).toHaveBeenLastCalledWith({ sttProvider: 'deepgram' });
  });

  it('marks the key of the selected service and says when it is missing', () => {
    renderSettings(<SettingsView view={settingsView()} onChange={vi.fn().mockResolvedValue(undefined)} onClose={() => {}} />);
    expect(screen.getByTestId('provider-key-stt.deepgram').textContent).toContain('In use');
    expect(screen.getByTestId('provider-help').textContent).toContain('No key is saved');
  });

  it('shows a plain message, never the transport text, when a change is rejected (D-12)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onChange = vi.fn().mockRejectedValue(new Error("Error invoking remote method 'nt:cmd:settings.set': Error: Invalid value for setting \"preferredLang\"."));
    renderSettings(<SettingsView view={settingsView()} onChange={onChange} onClose={() => {}} />);
    await act(async () => {
      fireEvent.change(screen.getByLabelText('My language'), { target: { value: 'ja' } });
    });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('Could not save the setting. The app did not accept that value.');
    warn.mockRestore();
  });

  it('offers the default preferred language first and keeps an unlisted stored value selectable', () => {
    const view = settingsView({ settings: { ...DEFAULT_SETTINGS, preferredLang: 'vi', meetingSourceLang: 'auto' } });
    renderSettings(<SettingsView view={view} onChange={vi.fn().mockResolvedValue(undefined)} onClose={() => {}} />);
    const preferred = screen.getByLabelText('My language') as HTMLSelectElement;
    expect(preferred.options[0]!.value).toBe('zh-Hans');
    expect(preferred.value).toBe('vi');
    const source = screen.getByLabelText('Meeting language') as HTMLSelectElement;
    expect([...source.options].map((o) => o.value)).toEqual(['en', 'auto']);
  });

  it('saves the raw-audio toggle and a language change', () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    renderSettings(<SettingsView view={settingsView()} onChange={onChange} onClose={() => {}} />);
    fireEvent.click(screen.getByLabelText('Keep raw audio for debugging'));
    expect(onChange).toHaveBeenCalledWith({ keepRawAudio: true });
    fireEvent.change(screen.getByLabelText('My language'), { target: { value: 'ja' } });
    expect(onChange).toHaveBeenLastCalledWith({ preferredLang: 'ja' });
  });
});

/* ------------------------------------------------------------------ App */

const MEETING: MeetingDetail['meeting'] = {
  id: 'm1',
  title: 'Weekly sync',
  scenario: 'online',
  startedAt: Date.UTC(2026, 10, 26, 10, 0),
  endedAt: null,
  sourceLang: 'en',
  preferredLang: 'zh-Hans',
  audioDir: null,
};

function fakeApi(options: { session?: SessionSnapshot; detail?: MeetingDetail | null; llmStatus?: LlmStatus; llmTest?: LlmTestResult } = {}) {
  const listeners = new Set<(event: AppEvent) => void>();
  const menuListeners = new Set<(action: MenuAction) => void>();
  const api = {
    session: {
      start: vi.fn(async () => ({
        ...IDLE_SESSION,
        status: 'error' as const,
        mode: 'live' as const,
        error: { code: 'pipeline-unavailable' as const, message: 'not built' },
      })),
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
      list: vi.fn(async () => [{ ...MEETING, endedAt: MEETING.startedAt + 65 * 60_000 }]),
      get: vi.fn(async () => options.detail ?? null),
      delete: vi.fn(async () => undefined),
      rename: vi.fn(async (req: { meetingId: string; title: string }) => ({ ...MEETING, title: req.title })),
    },
    settings: { get: vi.fn(async () => settingsView()), set: vi.fn(async () => settingsView()) },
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
    translation: {
      request: vi.fn(async (_req: TranslateTurnRequest) => undefined),
      setDisplayLang: vi.fn(async (_req: SetTurnDisplayLangRequest) => undefined),
      translateAll: vi.fn(async (_req: TranslateAllRequest) => ({ total: 3 })),
      cancelAll: vi.fn(async (_id: string) => undefined),
    },
    assistant: {
      explain: vi.fn(async (_req: unknown): Promise<{ cached: string | null }> => ({ cached: null })),
      ask: vi.fn(async (_req: unknown) => undefined),
      cancel: vi.fn(async (_id: string) => undefined),
      askHistory: vi.fn(async (_id: string): Promise<AskEntry[]> => []),
    },
    llm: {
      getStatus: vi.fn(async (): Promise<LlmStatus> => options.llmStatus ?? { backend: 'claude-subscription', state: 'unknown', error: null, model: 'claude-haiku-5-5' }),
      test: vi.fn(async (): Promise<LlmTestResult> => options.llmTest ?? { ok: true, backend: 'claude-subscription', model: 'claude-haiku-5-5', firstTextMs: 640, totalMs: 900 }),
    },
    overlay: {
      getState: vi.fn(async () => ({ visible: false })),
      setVisible: vi.fn(async (visible: boolean) => ({ visible })),
      expand: vi.fn(async () => ({ visible: false })),
      setInteractive: vi.fn(async () => undefined),
      showMainWindow: vi.fn(async (_view: 'live' | 'settings') => undefined),
    },
    hotkeys: { getStatus: vi.fn(async () => []), setSuspended: vi.fn(async () => []) },
    ui: { subscribe: () => () => undefined },
    menu: {
      subscribe: (listener: (action: MenuAction) => void) => {
        menuListeners.add(listener);
        return () => menuListeners.delete(listener);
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
  const menu = (action: MenuAction): void => act(() => menuListeners.forEach((listener) => listener(action)));
  return { api, emit, menu };
}

async function mount(api: NoteTakerApi): Promise<void> {
  await act(async () => {
    render(
      <ApiProvider value={api}>
        <App />
      </ApiProvider>,
    );
  });
}

describe('App', () => {
  const listening: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: 'm1', startedAt: MEETING.startedAt };
  const turn = { id: 't1', meetingId: 'm1', speakerKey: S1.speakerKey, sourceLang: 'en', startMs: 0, endMs: 1000, displayLang: 'source' as const };

  it('catches up on mount from getState and meetings.get, then applies live events once', async () => {
    const detail: MeetingDetail = {
      meeting: MEETING,
      speakers: [{ ...S1, displayName: 'Sarah' }],
      turns: [{ ...turn, utterances: [{ id: 'u1', turnId: 't1', startMs: 0, endMs: 1000, text: 'Hello everyone.' }] }],
      translations: [],
    };
    const { api, emit } = fakeApi({ session: listening, detail });
    await mount(api);

    expect(api.meetings.get).toHaveBeenCalledWith('m1');
    expect(screen.getByTestId('meeting-title').textContent).toBe('Weekly sync');
    expect(screen.getByText('Hello everyone.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Sarah/ })).toBeTruthy();

    // Re-delivered final: still one sentence. Then a partial and a new final.
    emit({ type: 'utterance.final', meetingId: 'm1', turnId: 't1', utterance: detail.turns[0]!.utterances[0]! });
    expect(screen.getAllByText('Hello everyone.')).toHaveLength(1);
    emit({ type: 'utterance.partial', meetingId: 'm1', turnId: 't1', text: 'Let us', startMs: 1500, endMs: 2000 });
    expect(screen.getByTestId('partial').textContent).toBe(' Let us');
    emit({
      type: 'utterance.final',
      meetingId: 'm1',
      turnId: 't1',
      utterance: { id: 'u2', turnId: 't1', startMs: 1500, endMs: 2500, text: 'Let us start.' },
    });
    expect(screen.queryByTestId('partial')).toBeNull();
    expect(screen.getByTestId('turn').querySelector('.turn-text')!.textContent).toBe('Hello everyone. Let us start.');

    // A turn with no text is not shown.
    emit({ type: 'turn.started', meetingId: 'm1', turn: { ...turn, id: 't2', speakerKey: ME.speakerKey, endMs: null }, speaker: ME });
    expect(screen.getAllByTestId('turn')).toHaveLength(1);

    emit({ type: 'speaker.renamed', meetingId: 'm1', speakerKey: S1.speakerKey, displayName: null });
    expect(screen.getByRole('button', { name: /Speaker 1/ })).toBeTruthy();
  });

  it('renames through the command and waits for the event', async () => {
    const detail: MeetingDetail = {
      meeting: MEETING,
      speakers: [S1],
      turns: [{ ...turn, utterances: [{ id: 'u1', turnId: 't1', startMs: 0, endMs: 1000, text: 'Hi.' }] }],
      translations: [],
    };
    const { api } = fakeApi({ session: listening, detail });
    await mount(api);
    fireEvent.click(screen.getByRole('button', { name: /Speaker 1/ }));
    fireEvent.change(screen.getByRole('textbox', { name: /Name for/ }), { target: { value: 'Sarah' } });
    fireEvent.keyDown(screen.getByRole('textbox', { name: /Name for/ }), { key: 'Enter' });
    expect(api.speakers.rename).toHaveBeenCalledWith({ meetingId: 'm1', speakerKey: 'ch1:0', displayName: 'Sarah' });
  });

  it('starts with the chosen scenario and title, and explains pipeline-unavailable', async () => {
    const { api } = fakeApi();
    await mount(api);
    fireEvent.click(screen.getByLabelText('Hybrid'));
    fireEvent.change(screen.getByLabelText('Meeting title (optional)'), { target: { value: 'Board prep' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    });
    expect(api.session.start).toHaveBeenCalledWith({ scenario: 'hybrid', title: 'Board prep' });
    const banner = screen.getByTestId('session-error');
    expect(banner.dataset.errorCode).toBe('pipeline-unavailable');
    expect(banner.textContent).toContain('Developer > Replay');
    fireEvent.click(within(banner).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('session-error')).toBeNull();
  });

  it('shows Stop while listening and opens Settings with Cmd+,', async () => {
    const { api } = fakeApi({ session: listening });
    await mount(api);
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
    await act(async () => {
      fireEvent.keyDown(window, { key: ',', metaKey: true });
    });
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(screen.queryByRole('heading', { name: 'Settings' })).toBeNull();
  });
});

describe('App: defects from the M1 test report', () => {
  const listening: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: 'm1', startedAt: MEETING.startedAt };

  it('leaves Settings on Escape even when a field has the focus (D-10)', async () => {
    const { api } = fakeApi();
    await mount(api);
    await act(async () => {
      fireEvent.keyDown(window, { key: ',', metaKey: true });
    });
    const field = screen.getByLabelText(/Anthropic/, { selector: 'input' });
    field.focus();
    await act(async () => {
      fireEvent.keyDown(field, { key: 'Escape' });
    });
    expect(screen.queryByRole('heading', { name: 'Settings' })).toBeNull();
  });

  it('keeps a half-typed speaker name when Escape is pressed in another field of a transcript', async () => {
    const detail: MeetingDetail = {
      meeting: { ...MEETING, endedAt: MEETING.startedAt + 60_000 },
      speakers: [S1],
      turns: [
        {
          id: 't1', meetingId: 'm1', speakerKey: S1.speakerKey, sourceLang: 'en', startMs: 0, endMs: 900, displayLang: 'source',
          utterances: [{ id: 'u1', turnId: 't1', startMs: 0, endMs: 900, text: 'Hello there.' }],
        },
      ],
      translations: [],
    };
    const { api } = fakeApi({ detail });
    await mount(api);
    fireEvent.click(screen.getByRole('button', { name: 'Meetings' }));
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Weekly sync/ }));
    });
    fireEvent.click(screen.getByRole('button', { name: /Speaker 1/ }));
    const input = screen.getByLabelText(/^Name for Speaker 1/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Sar' } });
    // Escape in the rename field cancels the rename only; the transcript stays open.
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getByRole('heading', { name: /^Weekly sync/ })).toBeTruthy();
  });

  it('opens Settings from the application menu and changes the caption size from View > Zoom (D-13)', async () => {
    const { api, menu } = fakeApi();
    await mount(api);
    menu('open-settings');
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy();
    const size = (): string => document.documentElement.style.getPropertyValue('--caption-size');
    menu('caption-zoom-reset');
    expect(size()).toBe('17px');
    menu('caption-zoom-in');
    expect(parseFloat(size())).toBeGreaterThan(17);
    menu('caption-zoom-out');
    menu('caption-zoom-out');
    expect(parseFloat(size())).toBeLessThan(17);
    menu('caption-zoom-reset');
    expect(size()).toBe('17px');
  });

  it('returns the focus to Start after Stop (D-16)', async () => {
    const { api, emit } = fakeApi({ session: listening });
    await mount(api);
    const stop = screen.getByRole('button', { name: 'Stop' });
    stop.focus();
    await act(async () => {
      fireEvent.click(stop);
    });
    emit({ type: 'session.state', session: IDLE_SESSION });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Start' }));
  });

  it('keeps the participants reminder reachable during a session (PRD 7)', async () => {
    const { api, emit } = fakeApi({ session: listening });
    await mount(api);
    emit({ type: 'turn.started', meetingId: 'm1', turn: { id: 't1', meetingId: 'm1', speakerKey: S1.speakerKey, sourceLang: 'en', startMs: 0, endMs: null, displayLang: 'source' }, speaker: S1 });
    emit({ type: 'utterance.partial', meetingId: 'm1', turnId: 't1', text: 'Hello', startMs: 0, endMs: 500 });
    const note = screen.getByTestId('privacy-reminder');
    expect(note.hidden).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Privacy/ }));
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain('tell the other participants');
  });

  it('lays out a turn with dir="auto" so right-to-left text starts from the right (D-15)', async () => {
    const { api, emit } = fakeApi({ session: listening });
    await mount(api);
    emit({ type: 'turn.started', meetingId: 'm1', turn: { id: 't1', meetingId: 'm1', speakerKey: S1.speakerKey, sourceLang: 'ar', startMs: 0, endMs: null, displayLang: 'source' }, speaker: S1 });
    emit({ type: 'utterance.partial', meetingId: 'm1', turnId: 't1', text: 'مرحبا بالجميع.', startMs: 0, endMs: 500 });
    expect(document.querySelector('.turn-text')?.getAttribute('dir')).toBe('auto');
  });

  it('explains a rejected Start in plain words (D-12)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api } = fakeApi();
    api.session.start.mockRejectedValueOnce(new Error("Error invoking remote method 'nt:cmd:session.start': Error: A session is already running."));
    await mount(api);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    });
    const banner = screen.getByTestId('session-error');
    expect(banner.textContent).toContain('Could not start the session. A session is already running. Stop it first.');
    expect(banner.textContent).not.toContain('remote method');
    warn.mockRestore();
  });
});

describe('meeting title rename', () => {
  const listening: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: 'm1', startedAt: MEETING.startedAt };
  const detail: MeetingDetail = { meeting: MEETING, speakers: [S1], turns: [], translations: [] };
  const renamedTo = (title: string): AppEvent => ({ type: 'meeting.renamed', meetingId: 'm1', title });

  it('renames from the top bar during a session: Enter saves, the event updates, Escape cancels', async () => {
    const { api, emit } = fakeApi({ session: listening, detail });
    await mount(api);
    fireEvent.click(screen.getByRole('button', { name: 'Weekly sync. Rename meeting' }));
    const input = screen.getByLabelText(/^Meeting title\. Enter/) as HTMLInputElement;
    expect(input.value).toBe('Weekly sync');
    expect(input.maxLength).toBe(120);
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '  Design review ' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(api.meetings.rename).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', title: 'Design review' });
    // The title shown is the stored one: it changes when the event arrives.
    expect(screen.getByTestId('meeting-title').textContent).toBe('Weekly sync');
    emit(renamedTo('Design review'));
    expect(screen.getByTestId('meeting-title').textContent).toBe('Design review');

    fireEvent.click(screen.getByRole('button', { name: 'Design review. Rename meeting' }));
    const again = screen.getByLabelText(/^Meeting title\. Enter/) as HTMLInputElement;
    fireEvent.change(again, { target: { value: 'Half typed' } });
    fireEvent.keyDown(again, { key: 'Escape' });
    expect(api.meetings.rename).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('meeting-title').textContent).toBe('Design review');
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy(); // still the live view
  });

  it('sends an empty title as a reset, and does nothing when the text is unchanged', async () => {
    const { api } = fakeApi({ session: listening, detail });
    await mount(api);
    fireEvent.click(screen.getByRole('button', { name: 'Weekly sync. Rename meeting' }));
    fireEvent.keyDown(screen.getByLabelText(/^Meeting title\. Enter/), { key: 'Enter' });
    expect(api.meetings.rename).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Weekly sync. Rename meeting' }));
    const input = screen.getByLabelText(/^Meeting title\. Enter/);
    fireEvent.change(input, { target: { value: '   ' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(api.meetings.rename).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', title: '' });
  });

  it('renames an ended meeting from the list and from its opened transcript', async () => {
    const ended: MeetingDetail = { ...detail, meeting: { ...MEETING, endedAt: MEETING.startedAt + 60_000 } };
    const { api, emit } = fakeApi({ detail: ended });
    await mount(api);
    fireEvent.click(screen.getByRole('button', { name: 'Meetings' }));
    await act(async () => {});
    const item = screen.getByTestId('meeting-item');
    fireEvent.click(within(item).getByRole('button', { name: 'Rename Weekly sync' }));
    const input = within(item).getByLabelText(/^Meeting title\. Enter/);
    fireEvent.change(input, { target: { value: 'Retro' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(api.meetings.rename).toHaveBeenLastCalledWith({ meetingId: 'm1', title: 'Retro' });
    emit(renamedTo('Retro'));
    expect(within(screen.getByTestId('meeting-item')).getByRole('button', { name: /^Retro/ })).toBeTruthy();

    await act(async () => {
      fireEvent.click(within(screen.getByTestId('meeting-item')).getByRole('button', { name: /^Retro/ }));
    });
    emit(renamedTo('Retro')); // the transcript was loaded from the fake's old detail; the event brings the title
    fireEvent.click(screen.getByRole('button', { name: 'Retro. Rename meeting' }));
    const header = screen.getByLabelText(/^Meeting title\. Enter/);
    fireEvent.change(header, { target: { value: 'Retro 2' } });
    await act(async () => {
      fireEvent.keyDown(header, { key: 'Enter' });
    });
    expect(api.meetings.rename).toHaveBeenLastCalledWith({ meetingId: 'm1', title: 'Retro 2' });
    emit(renamedTo('Retro 2'));
    expect(screen.getByRole('heading', { name: /^Retro 2/ })).toBeTruthy();
  });

  it('says so in plain words when the rename is rejected', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api } = fakeApi({ session: listening, detail });
    api.meetings.rename.mockRejectedValueOnce(new Error('Unknown meeting.'));
    await mount(api);
    fireEvent.click(screen.getByRole('button', { name: 'Weekly sync. Rename meeting' }));
    const input = screen.getByLabelText(/^Meeting title\. Enter/);
    fireEvent.change(input, { target: { value: 'X' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(screen.getByTestId('session-error').textContent).toContain('Could not rename the meeting. That meeting no longer exists.');
    warn.mockRestore();
  });
});

describe('MeetingsView', () => {
  it('says what kind of meeting each entry is (D-14)', async () => {
    const { api } = fakeApi();
    api.meetings.list.mockResolvedValueOnce([
      { ...MEETING, id: 'a', title: 'Hybrid with audio', scenario: 'hybrid', endedAt: MEETING.startedAt + 1000, audioDir: '/tmp/a' },
      { ...MEETING, id: 'b', title: 'A replay', scenario: 'room', endedAt: MEETING.startedAt + 1000, mode: 'replay' },
      { ...MEETING, id: 'c', title: 'Plain', endedAt: MEETING.startedAt + 1000 },
    ] as never);
    await act(async () => {
      render(
        <ApiProvider value={api}>
          <MeetingsView activeMeetingId={null} onOpen={() => {}} />
        </ApiProvider>,
      );
    });
    const [a, b, c] = screen.getAllByTestId('meeting-item').map((item) => item.textContent ?? '');
    expect(a).toContain('Hybrid');
    expect(a).toContain('Audio kept');
    expect(a).not.toContain('Replay');
    expect(b).toContain('In room');
    expect(b).toContain('Replay');
    expect(c).toContain('Online');
    expect(c).not.toContain('Audio kept');
  });

  it('lists meetings with duration and deletes only after confirmation', async () => {
    const { api } = fakeApi();
    const onOpen = vi.fn();
    await act(async () => {
      render(
        <ApiProvider value={api}>
          <MeetingsView activeMeetingId={null} onOpen={onOpen} />
        </ApiProvider>,
      );
    });
    const item = screen.getByTestId('meeting-item');
    expect(item.textContent).toContain('Weekly sync');
    expect(item.textContent).toContain('1 h 05 min');

    fireEvent.click(within(item).getByRole('button', { name: /^Weekly sync/ }));
    expect(onOpen).toHaveBeenCalledWith('m1');

    fireEvent.click(within(item).getByRole('button', { name: 'Delete Weekly sync' }));
    expect(api.meetings.delete).not.toHaveBeenCalled();
    // D-11: the confirmation opens with the focus on Cancel, so Enter does not delete.
    expect(document.activeElement).toBe(within(item).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(item).getByRole('button', { name: 'Cancel' }));
    expect(api.meetings.delete).not.toHaveBeenCalled();

    fireEvent.click(within(item).getByRole('button', { name: 'Delete Weekly sync' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    });
    expect(api.meetings.delete).toHaveBeenCalledWith('m1');
    expect(screen.queryByTestId('meeting-item')).toBeNull();
  });
});

/* ------------------------------------------------- translation (M2-F) */

describe('translate button and in-place translation', () => {
  const ZH = 'zh-Hans';
  const enTurn = { id: 't1', meetingId: 'm1', speakerKey: S1.speakerKey, sourceLang: 'en', startMs: 0, endMs: 2000, displayLang: 'source' as const };
  const zhTurn = { id: 't2', meetingId: 'm1', speakerKey: ME.speakerKey, sourceLang: 'zh-Hans', startMs: 3000, endMs: 4000, displayLang: 'source' as const };
  const detail = (patch: Partial<MeetingDetail> = {}): MeetingDetail => ({
    meeting: MEETING,
    speakers: [S1, ME],
    turns: [
      { ...enTurn, utterances: [{ id: 'u1', turnId: 't1', startMs: 0, endMs: 1000, text: 'We need to move the launch.' }, { id: 'u2', turnId: 't1', startMs: 1000, endMs: 2000, text: 'The contract is not signed.' }] },
      { ...zhTurn, utterances: [{ id: 'u3', turnId: 't2', startMs: 3000, endMs: 4000, text: '我同意。' }] },
    ],
    translations: [],
    ...patch,
  });
  const listening: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: 'm1', startedAt: MEETING.startedAt };
  const turnEl = (id: string): HTMLElement => document.querySelector<HTMLElement>(`[data-turn-id="${id}"]`)!;
  const turnText = (id: string): string => turnEl(id).querySelector('.turn-text')!.textContent ?? '';
  const button = (id: string): HTMLButtonElement | null => turnEl(id).querySelector<HTMLButtonElement>('[data-testid=translate-button]');
  const shown = (displayLang: 'source' | 'preferred'): AppEvent => ({ type: 'turn.displayLang', meetingId: 'm1', turnIds: ['t1'], displayLang });
  const done = (utteranceId: string, text: string): AppEvent => ({ type: 'translation.delta', meetingId: 'm1', turnId: 't1', utteranceId, lang: ZH, delta: '', done: true, offset: text.length, text });

  it('shows the button on a turn in another language, labelled with the language it switches to; not on a turn already in my language', async () => {
    const { api } = fakeApi({ session: listening, detail: detail() });
    await mount(api);
    expect(button('t1')!.textContent).toBe('中');
    expect(button('t1')!.getAttribute('aria-label')).toBe('Show this turn in Simplified Chinese');
    expect(button('t1')!.getAttribute('aria-pressed')).toBe('false');
    expect(button('t2')).toBeNull();
    // The slot is there either way, so the headers line up.
    expect(turnEl('t2').querySelector('[data-slot=translate]')).toBeTruthy();
  });

  it('click asks main to show the turn in my language; the text swaps in place as it streams, and a second click swaps back', async () => {
    const { api, emit } = fakeApi({ session: listening, detail: detail() });
    await mount(api);
    fireEvent.click(button('t1')!);
    expect(api.translation.setDisplayLang).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', turnIds: ['t1'], displayLang: 'preferred', targetLang: ZH });
    // Nothing changes until main answers.
    expect(turnText('t1')).toBe('We need to move the launch. The contract is not signed.');

    emit(shown('preferred'));
    emit({ type: 'translation.requested', meetingId: 'm1', turnId: 't1', utteranceIds: ['u1', 'u2'], sourceLang: 'en', targetLang: ZH });
    // Loading: the original is still there (dimmed), the button says it is working and now offers the way back.
    expect(turnText('t1')).toBe('We need to move the launch. The contract is not signed.');
    expect(turnEl('t1').querySelectorAll('.sentence-waiting')).toHaveLength(2);
    expect(button('t1')!.dataset.busy).toBe('true');
    expect(button('t1')!.textContent).toBe('EN');
    expect(button('t1')!.getAttribute('aria-pressed')).toBe('true');
    expect(button('t1')!.getAttribute('aria-label')).toBe('Show the original (English). Translating…');
    expect(turnEl('t1').querySelector('.turn-text')!.getAttribute('aria-busy')).toBe('true');

    emit({ type: 'translation.delta', meetingId: 'm1', turnId: 't1', utteranceId: 'u1', lang: ZH, delta: '我们需要', done: false, offset: 0 });
    expect(turnText('t1')).toBe('我们需要The contract is not signed.');
    emit(done('u1', '我们需要推迟上线。'));
    emit(done('u2', '合同还没签。'));
    // Translation only, never under or next to the original; no space between Chinese sentences.
    expect(turnText('t1')).toBe('我们需要推迟上线。合同还没签。');
    expect(turnEl('t1').querySelectorAll('.sentence')).toHaveLength(2);
    expect(turnEl('t1').querySelector('.sentence')!.getAttribute('lang')).toBe(ZH);
    expect(button('t1')!.dataset.busy).toBeUndefined();
    expect(turnEl('t1').dataset.display).toBe('preferred');
    // The other turn was not touched.
    expect(turnText('t2')).toBe('我同意。');

    fireEvent.click(button('t1')!);
    expect(api.translation.setDisplayLang).toHaveBeenLastCalledWith({ meetingId: 'm1', turnIds: ['t1'], displayLang: 'source', targetLang: ZH });
    emit(shown('source'));
    expect(turnText('t1')).toBe('We need to move the launch. The contract is not signed.');
    expect(button('t1')!.textContent).toBe('中');
    // No request was needed from the row itself: main translated on the display command.
    expect(api.translation.request).not.toHaveBeenCalled();
  });

  it('a turn still being spoken stays translated: new sentences arrive translated, the grey line stays in the source language', async () => {
    const { api, emit } = fakeApi({ session: listening, detail: detail() });
    await mount(api);
    emit(shown('preferred'));
    emit(done('u1', '我们需要推迟上线。'));
    emit(done('u2', '合同还没签。'));
    emit({ type: 'utterance.partial', meetingId: 'm1', turnId: 't1', text: 'One more', startMs: 2000, endMs: 2500 });
    expect(screen.getByTestId('partial').textContent).toBe('One more');
    expect(screen.getByTestId('partial').getAttribute('lang')).toBe('en');
    emit({ type: 'utterance.final', meetingId: 'm1', turnId: 't1', utterance: { id: 'u9', turnId: 't1', startMs: 2000, endMs: 3000, text: 'One more thing.' } });
    emit({ type: 'translation.requested', meetingId: 'm1', turnId: 't1', utteranceIds: ['u9'], sourceLang: 'en', targetLang: ZH });
    expect(turnText('t1')).toBe('我们需要推迟上线。合同还没签。One more thing.');
    emit(done('u9', '还有一件事。'));
    expect(turnText('t1')).toBe('我们需要推迟上线。合同还没签。还有一件事。');
  });

  it('a failure shows inside the turn with a retry, and the retry asks again', async () => {
    const { api, emit } = fakeApi({ session: listening, detail: detail() });
    await mount(api);
    emit(shown('preferred'));
    emit({ type: 'translation.requested', meetingId: 'm1', turnId: 't1', utteranceIds: ['u1', 'u2'], sourceLang: 'en', targetLang: ZH });
    emit({ type: 'translation.failed', meetingId: 'm1', turnId: 't1', utteranceIds: ['u1', 'u2'], lang: ZH, error: { code: 'usage-limit', message: 'Your Claude plan has reached its usage limit.' } });

    const error = within(turnEl('t1')).getByTestId('translation-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('Your Claude plan has reached its usage limit.');
    // The original is readable again (not dimmed), and nothing is retried by itself.
    expect(turnText('t1')).toBe('We need to move the launch. The contract is not signed.');
    expect(turnEl('t1').querySelectorAll('.sentence-waiting')).toHaveLength(0);
    expect(api.translation.request).not.toHaveBeenCalled();
    expect(within(turnEl('t2')).queryByTestId('translation-error')).toBeNull();

    fireEvent.click(within(error).getByRole('button', { name: 'Try again' }));
    expect(api.translation.request).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', turnId: 't1', targetLang: ZH, reason: 'retry' });
    emit({ type: 'translation.requested', meetingId: 'm1', turnId: 't1', utteranceIds: ['u1', 'u2'], sourceLang: 'en', targetLang: ZH });
    expect(within(turnEl('t1')).queryByTestId('translation-error')).toBeNull();
  });

  it('M2-D-03: a sentence on its way to translation is drawn like the in-progress line, never as finished source text', async () => {
    const { api, emit } = fakeApi({ session: listening, detail: detail() });
    await mount(api);
    emit(shown('preferred'));
    emit(done('u1', '我们需要推迟上线。'));
    emit(done('u2', '合同还没签。'));
    emit({ type: 'utterance.final', meetingId: 'm1', turnId: 't1', utterance: { id: 'u9', turnId: 't1', startMs: 2000, endMs: 3000, text: 'One more thing.' } });
    // Before any request is announced: already grey.
    const fresh = turnEl('t1').querySelector<HTMLElement>('[data-utterance-id=u9]')!;
    expect(fresh.dataset.state).toBe('waiting');
    expect(fresh.className).toBe('sentence sentence-waiting');
    expect(turnEl('t1').querySelectorAll('.sentence:not(.sentence-waiting)')).toHaveLength(2);
    emit({ type: 'translation.failed', meetingId: 'm1', turnId: 't1', utteranceIds: ['u9'], lang: ZH, error: { code: 'overloaded', message: 'Claude is busy.' } });
    // Failed: finished source text, with the retry.
    const failedSentence = turnEl('t1').querySelector<HTMLElement>('[data-utterance-id=u9]')!;
    expect(failedSentence.dataset.state).toBe('failed');
    expect(failedSentence.className).toBe('sentence');
    expect(within(turnEl('t1')).getByTestId('translation-error').textContent).toContain('Claude is busy.');
    // Part of the turn is translated, so the button still says so.
    expect(button('t1')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('M2-D-06: after a translation failed completely the button does not say "translated", and a click tries again', async () => {
    const { api, emit } = fakeApi({ session: listening, detail: detail() });
    await mount(api);
    emit(shown('preferred'));
    emit({ type: 'translation.requested', meetingId: 'm1', turnId: 't1', utteranceIds: ['u1', 'u2'], sourceLang: 'en', targetLang: ZH });
    expect(button('t1')!.textContent).toBe('EN');
    emit({ type: 'translation.failed', meetingId: 'm1', turnId: 't1', utteranceIds: ['u1', 'u2'], lang: ZH, error: { code: 'no-api-key', message: 'No Claude API key is saved.' } });
    // The turn shows its original, so the button offers the translation, unpressed.
    expect(turnText('t1')).toBe('We need to move the launch. The contract is not signed.');
    expect(button('t1')!.textContent).toBe('中');
    expect(button('t1')!.getAttribute('aria-pressed')).toBe('false');
    expect(button('t1')!.getAttribute('aria-label')).toBe('Show this turn in Simplified Chinese');
    expect(button('t1')!.dataset.busy).toBeUndefined();
    fireEvent.click(button('t1')!);
    expect(api.translation.request).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', turnId: 't1', targetLang: ZH, reason: 'retry' });
    expect(api.translation.setDisplayLang).not.toHaveBeenCalled();
  });

  it('a command main rejects is explained in the turn, without transport text', async () => {
    const { api } = fakeApi({ session: listening, detail: detail() });
    api.translation.setDisplayLang.mockRejectedValueOnce(new Error("Error invoking remote method 'nt:cmd:turn.setDisplayLang': Error: Unknown turn."));
    await mount(api);
    await act(async () => {
      fireEvent.click(button('t1')!);
    });
    // The switch did not happen; the turn says why.
    expect(turnEl('t1').dataset.display).toBe('source');
    const error = within(turnEl('t1')).getByTestId('translation-error');
    expect(error.textContent).toContain('Could not translate this turn. This part of the meeting is not saved, so it cannot be translated.');
    expect(error.textContent).not.toContain('nt:cmd');
  });

  it('a saved turn left in translated view with sentences missing asks for them once when it is shown', async () => {
    const saved = detail({
      meeting: { ...MEETING, endedAt: MEETING.startedAt + 60_000 },
      turns: detail().turns.map((t) => (t.id === 't1' ? { ...t, displayLang: 'preferred' as const } : t)),
      translations: [{ utteranceId: 'u1', lang: ZH, text: '我们需要推迟上线。' }],
    });
    const { api, emit } = fakeApi({ detail: saved });
    await act(async () => {
      render(
        <ApiProvider value={api}>
          <MeetingTranscript meetingId="m1" preferredLang={ZH} onBack={() => {}} />
        </ApiProvider>,
      );
    });
    // Stored text shows at once, with no request for it.
    expect(turnText('t1')).toBe('我们需要推迟上线。The contract is not signed.');
    expect(api.translation.request).not.toHaveBeenCalled();
    // Nobody announces a translation for the missing sentence, so the row asks.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, AUTO_REQUEST_AFTER_MS + 40));
    });
    expect(api.translation.request).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', turnId: 't1', targetLang: ZH, reason: 'auto' });
    emit({ type: 'translation.requested', meetingId: 'm1', turnId: 't1', utteranceIds: ['u2'], sourceLang: 'en', targetLang: ZH });
    emit(done('u2', '合同还没签。'));
    expect(turnText('t1')).toBe('我们需要推迟上线。合同还没签。');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, AUTO_REQUEST_AFTER_MS + 40));
    });
    expect(api.translation.request).toHaveBeenCalledTimes(1);
  });

  it('with another preferred language the button follows: it is about languages differing, not about English', async () => {
    const { api } = fakeApi({ detail: detail({ meeting: { ...MEETING, endedAt: MEETING.startedAt + 60_000 } }) });
    await act(async () => {
      render(
        <ApiProvider value={api}>
          <MeetingTranscript meetingId="m1" preferredLang="en" onBack={() => {}} />
        </ApiProvider>,
      );
    });
    expect(button('t1')).toBeNull();
    expect(button('t2')!.textContent).toBe('EN');
    fireEvent.click(button('t2')!);
    expect(api.translation.setDisplayLang).toHaveBeenCalledWith({ meetingId: 'm1', turnIds: ['t2'], displayLang: 'preferred', targetLang: 'en' });
  });

  describe('Translate all (saved transcript)', () => {
    const savedDetail = (): MeetingDetail => detail({ meeting: { ...MEETING, endedAt: MEETING.startedAt + 60_000 } });
    async function open(d: MeetingDetail = savedDetail()) {
      const fake = fakeApi({ detail: d });
      await act(async () => {
        render(
          <ApiProvider value={fake.api}>
            <MeetingTranscript meetingId="m1" preferredLang={ZH} onBack={() => {}} />
          </ApiProvider>,
        );
      });
      return fake;
    }
    const progress = (state: 'running' | 'done' | 'cancelled' | 'failed', doneCount: number, extra: Partial<AppEvent> = {}): AppEvent =>
      ({ type: 'translation.progress', meetingId: 'm1', lang: ZH, state, done: doneCount, total: 2, failed: 0, ...extra }) as AppEvent;

    it('starts the run, shows progress with Cancel, and offers the way back when done', async () => {
      const { api, emit } = await open();
      const bar = screen.getByTestId('translate-all');
      fireEvent.click(within(bar).getByRole('button', { name: 'Translate all to Simplified Chinese' }));
      expect(api.translation.translateAll).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', targetLang: ZH });

      emit(progress('running', 1));
      expect(within(bar).getByRole('status').textContent).toBe('Translating to Simplified Chinese… 1 of 2 sentences');
      expect((within(bar).getByRole('progressbar') as HTMLProgressElement).value).toBe(1);
      expect(within(bar).queryByRole('button', { name: /Translate all/ })).toBeNull();
      fireEvent.click(within(bar).getByRole('button', { name: 'Cancel' }));
      expect(api.translation.cancelAll).toHaveBeenCalledExactlyOnceWith('m1');

      emit(shown('preferred'));
      emit(done('u1', '一。'));
      emit(done('u2', '二。'));
      emit(progress('done', 2));
      expect(within(bar).queryByRole('progressbar')).toBeNull();
      // Every translatable turn is translated: only the way back is offered.
      expect(within(bar).queryByRole('button', { name: /Translate all/ })).toBeNull();
      fireEvent.click(within(bar).getByRole('button', { name: 'Show original' }));
      expect(api.translation.setDisplayLang).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', turnIds: ['t1'], displayLang: 'source' });
    });

    it('says what happened when the run was cancelled or failed, and can be started again', async () => {
      const { emit } = await open();
      const bar = screen.getByTestId('translate-all');
      emit(progress('cancelled', 1));
      expect(bar.textContent).toContain('Stopped after 1 of 2 sentences. What was translated is kept.');
      expect(within(bar).getByRole('button', { name: /Translate all/ })).toBeTruthy();
      emit(progress('failed', 1, { error: { code: 'not-logged-in', message: 'Claude is not signed in on this Mac.' } } as Partial<AppEvent>));
      expect(within(bar).getByRole('alert').textContent).toBe('Claude is not signed in on this Mac.');
      emit(progress('done', 1, { failed: 1, error: { code: 'overloaded', message: 'Claude is busy.' } } as Partial<AppEvent>));
      expect(within(bar).getByRole('alert').textContent).toBe('1 sentence was not translated. Claude is busy.');
    });

    it('is absent when every turn is already in my language', async () => {
      await open(detail({ meeting: { ...MEETING, endedAt: 1 }, turns: detail().turns.filter((t) => t.id === 't2') }));
      expect(screen.queryByTestId('translate-all')).toBeNull();
    });
  });
});

describe('SettingsView: Claude connection', () => {
  // Settings also holds the overlay and shortcut sections, which read the API from context.
  const withApi = (ui: React.ReactElement): React.ReactElement => <ApiProvider value={fakeApi().api}>{ui}</ApiProvider>;
  const llmApi = (status: LlmStatus, test: LlmTestResult) => ({ getStatus: vi.fn(async () => status), test: vi.fn(async () => test) });
  const unknown: LlmStatus = { backend: 'claude-subscription', state: 'unknown', error: null, model: 'claude-haiku-5-5' };

  it('offers the subscription (default) and the API key, and saves the choice', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      render(withApi(<SettingsView view={settingsView()} onChange={onChange} onClose={() => {}} llm={llmApi(unknown, { ok: false, backend: 'claude-subscription', error: { code: 'failed', message: 'x' } })} />));
    });
    const select = screen.getByLabelText('Claude connection') as HTMLSelectElement;
    expect(select.value).toBe('claude-subscription');
    expect([...select.options].map((o) => o.textContent)).toEqual(['Claude subscription', 'Claude API key']);
    expect(screen.getByTestId('llm-connection').textContent).toContain('No API key');
    expect(screen.getByTestId('llm-status').textContent).toBe('Not tested yet. Press Test connection to check the sign-in.');
    fireEvent.change(select, { target: { value: 'anthropic-api' } });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ llmBackend: 'anthropic-api' });
  });

  it('Test connection makes one request and shows that it works, with the time to the first text', async () => {
    const llm = llmApi(unknown, { ok: true, backend: 'claude-subscription', model: 'claude-haiku-5-5', firstTextMs: 640, totalMs: 900 });
    await act(async () => {
      render(withApi(<SettingsView view={settingsView()} onChange={vi.fn()} onClose={() => {}} llm={llm} />));
    });
    llm.getStatus.mockResolvedValue({ ...unknown, state: 'ready' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    });
    expect(llm.test).toHaveBeenCalledTimes(1);
    const status = screen.getByTestId('llm-status');
    expect(status.textContent).toBe('Working. First text after 0.6 s (claude-haiku-5-5).');
    expect(status.dataset.state).toBe('ready');
    expect(status.className).toContain('badge-ok');
  });

  it('says how to sign in when the subscription is not signed in, and tells a usage limit apart from it', async () => {
    const notLoggedIn: LlmStatus = { ...unknown, state: 'error', error: { code: 'not-logged-in', message: 'Claude is not signed in on this Mac.' } };
    const { unmount } = await act(async () =>
      render(withApi(<SettingsView view={settingsView()} onChange={vi.fn()} onClose={() => {}} llm={llmApi(notLoggedIn, { ok: false, backend: 'claude-subscription', error: notLoggedIn.error! })} />)),
    );
    expect(screen.getByTestId('llm-status').textContent).toBe('Claude Code is not signed in on this Mac.');
    expect(screen.getByTestId('llm-status').className).toContain('badge-warn');
    expect(screen.getByTestId('llm-connection').textContent).toContain('claude auth login');
    unmount();

    const limit: LlmStatus = { ...unknown, state: 'error', error: { code: 'usage-limit', message: 'Your Claude plan has reached its usage limit. It resets at 17:00.' } };
    await act(async () => {
      render(withApi(<SettingsView view={settingsView()} onChange={vi.fn()} onClose={() => {}} llm={llmApi(limit, { ok: false, backend: 'claude-subscription', error: limit.error! })} />));
    });
    expect(screen.getByTestId('llm-status').textContent).toContain('usage limit');
    expect(screen.getByTestId('llm-connection').textContent).not.toContain('claude auth login');
  });

  it('the API key only matters for the API-key choice: it is marked in use then, and its absence is pointed out', async () => {
    const api: SettingsData['settings'] = { ...DEFAULT_SETTINGS, llmBackend: 'anthropic-api' };
    const noKey: LlmStatus = { backend: 'anthropic-api', state: 'error', error: { code: 'no-api-key', message: 'No Claude API key is saved.' }, model: 'claude-haiku-5-5' };
    const { unmount } = await act(async () => render(withApi(<SettingsView view={settingsView({ settings: api })} onChange={vi.fn()} onClose={() => {}} llm={llmApi(noKey, { ok: false, backend: 'anthropic-api', error: noKey.error! })} />)));
    expect(screen.getByTestId('llm-connection').textContent).toContain('No key is saved yet: add one under API keys below.');
    expect(screen.getByTestId('llm-status').textContent).toBe('No Claude API key is saved.');
    expect(screen.getByTestId('provider-key-anthropic').textContent).toContain('In use');
    unmount();

    render(withApi(<SettingsView view={settingsView({ providerKeys: { anthropic: { isSet: true } } })} onChange={vi.fn()} onClose={() => {}} />));
    // Subscription selected: the stored key is there but not in use; without `llm` there is no status line.
    expect(screen.getByTestId('provider-key-anthropic').textContent).not.toContain('In use');
    expect(screen.getByTestId('provider-key-anthropic').textContent).toContain('Only used when the Claude connection above is set to "Claude API key"');
    expect(screen.queryByTestId('llm-status')).toBeNull();
  });
});
