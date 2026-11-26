// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS,
  IDLE_SESSION,
  type AppEvent,
  type MeetingDetail,
  type NoteTakerApi,
  type SessionSnapshot,
  type SettingsView as SettingsData,
  type Speaker,
} from '@shared/index';
import { ApiProvider } from '../api';
import { App } from '../App';
import { ERROR_COPY } from '../lib/errors';
import { ErrorBanner } from './ErrorBanner';
import { MeetingsView } from './MeetingsView';
import { ListeningIndicator } from './SessionBar';
import { SettingsView } from './SettingsView';
import { SpeakerLabel } from './SpeakerLabel';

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
    const handlers = { onRetry: vi.fn(), onOpenSettings: vi.fn(), onDismiss: vi.fn() };
    render(<ErrorBanner error={{ code, message: 'developer detail' }} {...handlers} />);
    const banner = screen.getByRole('alert');
    expect(banner.textContent).toContain(ERROR_COPY[code].title);
    expect(ERROR_COPY[code].body.length).toBeGreaterThan(40);
    expect(banner.textContent).toContain('developer detail');
    for (const action of ERROR_COPY[code].actions) {
      fireEvent.click(within(banner).getByRole('button', { name: action === 'retry' ? 'Try again' : 'Open Settings' }));
    }
    expect(handlers.onRetry).toHaveBeenCalledTimes(ERROR_COPY[code].actions.includes('retry') ? 1 : 0);
    expect(handlers.onOpenSettings).toHaveBeenCalledTimes(ERROR_COPY[code].actions.includes('open-settings') ? 1 : 0);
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

describe('SettingsView', () => {
  it('renders key fields from the contract and the stored ids, and never a key value', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const view = settingsView({
      settings: { ...DEFAULT_SETTINGS, sttProvider: 'deepgram' } as SettingsData['settings'],
      providerKeys: { 'stt.acme': { isSet: true } },
    });
    render(<SettingsView view={view} onChange={onChange} onClose={() => {}} />);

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

    await act(async () => {
      fireEvent.click(within(stored).getByRole('button', { name: /Remove/ }));
    });
    expect(onChange).toHaveBeenLastCalledWith({ providerKeys: { 'stt.acme': null } });
  });

  it('offers the default preferred language first and keeps an unlisted stored value selectable', () => {
    const view = settingsView({ settings: { ...DEFAULT_SETTINGS, preferredLang: 'vi', meetingSourceLang: 'auto' } });
    render(<SettingsView view={view} onChange={vi.fn().mockResolvedValue(undefined)} onClose={() => {}} />);
    const preferred = screen.getByLabelText('My language') as HTMLSelectElement;
    expect(preferred.options[0]!.value).toBe('zh-Hans');
    expect(preferred.value).toBe('vi');
    const source = screen.getByLabelText('Meeting language') as HTMLSelectElement;
    expect([...source.options].map((o) => o.value)).toEqual(['en', 'auto']);
  });

  it('saves the raw-audio toggle and a language change', () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<SettingsView view={settingsView()} onChange={onChange} onClose={() => {}} />);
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

function fakeApi(options: { session?: SessionSnapshot; detail?: MeetingDetail | null } = {}) {
  const listeners = new Set<(event: AppEvent) => void>();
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
    speakers: { rename: vi.fn(async () => undefined) },
    meetings: {
      list: vi.fn(async () => [{ ...MEETING, endedAt: MEETING.startedAt + 65 * 60_000 }]),
      get: vi.fn(async () => options.detail ?? null),
      delete: vi.fn(async () => undefined),
    },
    settings: { get: vi.fn(async () => settingsView()), set: vi.fn(async () => settingsView()) },
    events: {
      subscribe: (listener: (event: AppEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } satisfies NoteTakerApi;
  const emit = (event: AppEvent): void => act(() => listeners.forEach((listener) => listener(event)));
  return { api, emit };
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

describe('MeetingsView', () => {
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
