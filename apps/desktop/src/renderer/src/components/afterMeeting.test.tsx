// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS,
  IDLE_SESSION,
  type AppEvent,
  type MeetingDetail,
  type NoteTakerApi,
  type NotesEntry,
  type NotesView,
  type SearchResults,
  type SessionSnapshot,
  type SettingsView as SettingsData,
  type Speaker,
  type StoredBookmark,
  type UiEvent,
} from '@shared/index';
import { ApiProvider } from '../api';
import { App } from '../App';
import { BookmarkButton, BookmarkList } from './Bookmarks';
import { Markdown } from './Markdown';
import { MeetingsView } from './MeetingsView';
import { MeetingTranscript } from './MeetingTranscript';
import { NotesPanel } from './NotesPanel';
import { NotesSettings } from './NotesSettings';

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
  HTMLElement.prototype.scrollTo = () => {};
});
afterEach(cleanup);

const SARAH: Speaker = { speakerKey: 'ch1:0', displayName: 'Sarah', isSelf: false, ordinal: 1 };
const MEETING: MeetingDetail['meeting'] = {
  id: 'm1',
  title: 'Launch sync',
  scenario: 'online',
  startedAt: Date.UTC(2026, 10, 29, 10, 0),
  endedAt: Date.UTC(2026, 10, 29, 10, 30),
  sourceLang: 'en',
  preferredLang: 'zh-Hans',
  audioDir: null,
  mode: 'live',
};
const DETAIL: MeetingDetail = {
  meeting: MEETING,
  speakers: [SARAH],
  turns: [
    { id: 't1', meetingId: 'm1', speakerKey: SARAH.speakerKey, sourceLang: 'en', startMs: 0, endMs: 4_000, displayLang: 'source', utterances: [{ id: 'u1', turnId: 't1', startMs: 0, endMs: 4_000, text: 'We need to move the launch.' }] },
    { id: 't2', meetingId: 'm1', speakerKey: SARAH.speakerKey, sourceLang: 'en', startMs: 40_000, endMs: 44_000, displayLang: 'source', utterances: [{ id: 'u2', turnId: 't2', startMs: 40_000, endMs: 44_000, text: 'The vendor contract is not signed.' }] },
  ],
  translations: [],
  bookmarks: [{ meetingId: 'm1', atMs: 41_000, label: 'contract', id: 7 }],
};
const NOTES = '## 总结\n\n会议决定推迟发布。\n\n## 行动项\n\n- **Sarah**：通知销售团队 [0:40](#u-u2)';

function fakeApi(options: { session?: SessionSnapshot; detail?: MeetingDetail | null; notes?: NotesEntry[]; search?: SearchResults } = {}) {
  const listeners = new Set<(event: AppEvent) => void>();
  const uiListeners = new Set<(event: UiEvent) => void>();
  const settings: SettingsData = { settings: { ...DEFAULT_SETTINGS }, providerKeys: {}, secureStorageAvailable: true };
  const api = {
    session: { start: vi.fn(async () => IDLE_SESSION), stop: vi.fn(async () => IDLE_SESSION), getState: vi.fn(async () => options.session ?? IDLE_SESSION) },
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
      list: vi.fn(async () => [MEETING]),
      get: vi.fn(async () => (options.detail === undefined ? DETAIL : options.detail)),
      delete: vi.fn(async () => undefined),
      rename: vi.fn(async () => MEETING),
    },
    settings: { get: vi.fn(async () => settings), set: vi.fn(async () => settings) },
    events: {
      subscribe: (listener: (event: AppEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    system: { openPrivacySettings: vi.fn(async () => undefined) },
    menu: { subscribe: () => () => undefined },
    translation: {
      request: vi.fn(async () => undefined),
      setDisplayLang: vi.fn(async () => undefined),
      translateAll: vi.fn(async () => ({ total: 0 })),
      cancelAll: vi.fn(async () => undefined),
    },
    llm: { getStatus: vi.fn(async () => ({ backend: 'claude-subscription' as const, state: 'unknown' as const, error: null, model: 'x' })), test: vi.fn() },
    overlay: {
      getState: vi.fn(async () => ({ visible: false })),
      setVisible: vi.fn(async (visible: boolean) => ({ visible })),
      expand: vi.fn(async () => ({ visible: false })),
      setInteractive: vi.fn(async () => undefined),
      showMainWindow: vi.fn(async () => undefined),
    },
    hotkeys: { getStatus: vi.fn(async () => []), setSuspended: vi.fn(async () => []) },
    ui: {
      subscribe: (listener: (event: UiEvent) => void) => {
        uiListeners.add(listener);
        return () => uiListeners.delete(listener);
      },
    },
    bookmarks: {
      add: vi.fn(async (): Promise<StoredBookmark> => ({ meetingId: 'm1', atMs: 1_000, label: '', id: 1 })),
      update: vi.fn(async (req: { meetingId: string; id: number; label: string }): Promise<StoredBookmark> => ({ meetingId: req.meetingId, atMs: 1_000, label: req.label, id: req.id })),
      remove: vi.fn(async () => undefined),
    },
    notes: {
      get: vi.fn(async (meetingId: string): Promise<NotesView> => ({ meetingId, entries: options.notes ?? [] })),
      generate: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      copy: vi.fn(async () => undefined),
      export: vi.fn(async () => ({ saved: true, path: '/tmp/Launch sync.md' })),
    },
    search: { meetings: vi.fn(async (req: { query: string }): Promise<SearchResults> => options.search ?? { query: req.query, groups: [], truncated: false }) },
    // The other M3 workstreams' API groups; these tests do not use them.
    assistant: {
      explain: vi.fn(async () => ({ cached: null })),
      ask: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      askHistory: vi.fn(async () => []),
    },
    insights: {
      openKeyPoints: vi.fn(async () => null),
      closeKeyPoints: vi.fn(async () => undefined),
      refreshKeyPoints: vi.fn(async () => undefined),
      setKeyPointsView: vi.fn(async (_req: { meetingId: string; view: 'preferred' | 'meeting' }) => null),
      catchUp: vi.fn(async () => ({ requestId: 'c1' })),
      cancelCatchUp: vi.fn(async () => undefined),
      setOverlayCardHeight: vi.fn(async () => undefined),
    },
  } as unknown as NoteTakerApi & {
    notes: { get: ReturnType<typeof vi.fn>; generate: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn>; copy: ReturnType<typeof vi.fn>; export: ReturnType<typeof vi.fn> };
    bookmarks: { add: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
    search: { meetings: ReturnType<typeof vi.fn> };
  };
  const emit = (event: AppEvent): void => act(() => listeners.forEach((listener) => listener(event)));
  const emitUi = (event: UiEvent): void => act(() => uiListeners.forEach((listener) => listener(event)));
  return { api, emit, emitUi };
}

const mount = async (api: NoteTakerApi, ui: React.ReactElement): Promise<void> => {
  await act(async () => {
    render(<ApiProvider value={api}>{ui}</ApiProvider>);
  });
};
const progress = (entry: Partial<NotesEntry>): UiEvent => ({ type: 'notes.progress', meetingId: 'm1', entry: { lang: 'zh-Hans', state: 'generating', markdown: '', updatedAt: null, ...entry } });

describe('Markdown', () => {
  it('renders notes without ever producing markup from their text, and makes a citation a button', () => {
    const onCite = vi.fn();
    render(<Markdown source={`${NOTES}\n\n<img src=x onerror=alert(1)> [site](https://example.com) [bad](javascript:alert(1))`} onCite={onCite} />);
    expect(screen.getByRole('heading', { name: '总结' }).tagName).toBe('H3');
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByText(/<img src=x/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'site' }).getAttribute('href')).toBe('https://example.com');
    expect(screen.queryByRole('link', { name: 'bad' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '0:40' }));
    expect(onCite).toHaveBeenCalledExactlyOnceWith('u2');
  });
});

describe('NotesPanel', () => {
  const panel = (onCite = vi.fn()) => <NotesPanel meetingId="m1" preferredLang="zh-Hans" meetingLang="en" hasTranscript onCite={onCite} />;

  it('offers to write notes when there are none, in my language first, and says it calls Claude', async () => {
    const { api } = fakeApi();
    await mount(api, panel());
    expect(screen.getByTestId('notes').dataset.state).toBe('none');
    expect(screen.getByRole('group', { name: 'Language of the notes' }).textContent).toMatch(/Chinese.*English/);
    const write = screen.getByRole('button', { name: /^Write notes in / });
    expect(write.getAttribute('title')).toMatch(/Claude/);
    await act(async () => {
      fireEvent.click(write);
    });
    expect(api.notes.generate).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', lang: 'zh-Hans' });
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
  });

  it('shows the notes while they are written, then offers copy, export and writing again', async () => {
    const { api, emitUi } = fakeApi();
    await mount(api, panel());
    emitUi(progress({}));
    expect(screen.getByRole('status').textContent).toBe('Writing the notes…');
    expect(screen.getByText('Reading the transcript…')).toBeTruthy();
    emitUi(progress({ markdown: '## 总结\n\n会议决定' }));
    expect(screen.getByRole('heading', { name: '总结' })).toBeTruthy();
    expect(screen.getByText('会议决定')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(api.notes.cancel).toHaveBeenCalledWith({ meetingId: 'm1', lang: 'zh-Hans' });

    emitUi(progress({ state: 'done', markdown: NOTES, updatedAt: Date.UTC(2026, 10, 29, 10, 31) }));
    expect(screen.getByTestId('notes').dataset.state).toBe('done');
    expect(screen.getByRole('button', { name: 'Write again' })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    });
    expect(api.notes.copy).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', lang: 'zh-Hans', includeTranscript: false });
    expect(screen.getByText('Copied to the clipboard.')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('with the full transcript'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Export…' }));
    });
    expect(api.notes.export).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', lang: 'zh-Hans', includeTranscript: true });
    expect(screen.getByText('Saved.')).toBeTruthy();
  });

  it('leads from a citation to the transcript', async () => {
    const onCite = vi.fn();
    const { api } = fakeApi({ notes: [{ lang: 'zh-Hans', state: 'done', markdown: NOTES, updatedAt: 1 }] });
    await mount(api, panel(onCite));
    fireEvent.click(screen.getByRole('button', { name: '0:40' }));
    expect(onCite).toHaveBeenCalledExactlyOnceWith('u2');
  });

  it('keeps each language apart: the meeting language has its own notes', async () => {
    const { api } = fakeApi({ notes: [{ lang: 'zh-Hans', state: 'done', markdown: NOTES, updatedAt: 1 }] });
    await mount(api, panel());
    fireEvent.click(screen.getByRole('button', { name: /English/ }));
    expect(screen.getByTestId('notes').dataset.lang).toBe('en');
    expect(screen.queryByRole('heading', { name: '总结' })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Write notes in English/ }));
    });
    expect(api.notes.generate).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', lang: 'en' });
  });

  it('says why writing failed, in the words of the Claude error, and keeps the older notes', async () => {
    const { api, emitUi } = fakeApi({ notes: [{ lang: 'zh-Hans', state: 'done', markdown: NOTES, updatedAt: 1 }] });
    await mount(api, panel());
    emitUi(progress({ state: 'failed', markdown: NOTES, updatedAt: 1, error: { code: 'usage-limit', message: 'Your Claude plan has reached its usage limit.' } }));
    expect(screen.getByTestId('notes-error').textContent).toBe('The notes could not be written. Your Claude plan has reached its usage limit.');
    expect(screen.getByRole('heading', { name: '总结' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Write notes in / })).toBeTruthy();
  });

  it('does not offer to write notes for a meeting with no captions', async () => {
    const { api } = fakeApi();
    await mount(api, <NotesPanel meetingId="m1" preferredLang="zh-Hans" meetingLang={null} hasTranscript={false} onCite={() => {}} />);
    expect((screen.getByRole('button', { name: /^Write notes in / }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Nothing was captioned/)).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Language of the notes' })).toBeNull();
  });
});

describe('bookmarks', () => {
  it('the button marks the moment and confirms it, also when the mark came from the hotkey', () => {
    vi.useFakeTimers();
    try {
      const onAdd = vi.fn();
      const { rerender } = render(<BookmarkButton count={0} onAdd={onAdd} shortcut="⌃⌥B" />);
      const button = screen.getByTestId('bookmark-button');
      expect(button.getAttribute('title')).toBe('Bookmark this moment (⌃⌥B)');
      fireEvent.click(button);
      expect(onAdd).toHaveBeenCalledTimes(1);
      expect(button.dataset.flash).toBe('false');
      rerender(<BookmarkButton count={1} onAdd={onAdd} shortcut="⌃⌥B" />);
      expect(button.dataset.flash).toBe('true');
      expect(button.textContent).toContain('Marked');
      expect(button.textContent).toContain('1');
      act(() => void vi.advanceTimersByTime(2_000));
      expect(button.dataset.flash).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the list shows each moment, lets its label be written afterwards, and leads to the transcript', () => {
    const handlers = { onShow: vi.fn(), onLabel: vi.fn(), onRemove: vi.fn() };
    const marks: StoredBookmark[] = [
      { meetingId: 'm1', atMs: 41_000, label: 'contract', id: 7 },
      { meetingId: 'm1', atMs: 754_000, label: '', id: 8 },
    ];
    render(<BookmarkList bookmarks={marks} {...handlers} />);
    const [first, second] = screen.getAllByTestId('bookmark-item');
    fireEvent.click(within(first!).getByRole('button', { name: '0:41' }));
    expect(handlers.onShow).toHaveBeenCalledExactlyOnceWith(marks[0]);
    const label = within(second!).getByLabelText('Label of the bookmark at 12:34') as HTMLInputElement;
    expect(label.maxLength).toBe(80);
    fireEvent.change(label, { target: { value: 'pricing risk' } });
    fireEvent.blur(label);
    expect(handlers.onLabel).toHaveBeenCalledExactlyOnceWith(marks[1], 'pricing risk');
    // Escape gives the text back and saves nothing.
    const other = within(first!).getByLabelText('Label of the bookmark at 0:41') as HTMLInputElement;
    fireEvent.change(other, { target: { value: 'half typed' } });
    fireEvent.keyDown(other, { key: 'Escape' });
    expect(other.value).toBe('contract');
    expect(handlers.onLabel).toHaveBeenCalledTimes(1);
    fireEvent.click(within(first!).getByRole('button', { name: 'Remove the bookmark at 0:41' }));
    expect(handlers.onRemove).toHaveBeenCalledExactlyOnceWith(marks[0]);
    cleanup();
    render(<BookmarkList bookmarks={[]} {...handlers} />);
    expect(screen.getByText(/No bookmarks in this meeting/)).toBeTruthy();
  });
});

describe('saved meeting: transcript, notes and bookmarks', () => {
  it('marks a bookmarked moment in the transcript, at the turn it falls in', async () => {
    const { api, emitUi } = fakeApi();
    await mount(api, <MeetingTranscript meetingId="m1" preferredLang="zh-Hans" onBack={() => {}} />);
    const markers = screen.getAllByTestId('bookmark-marker');
    expect(markers).toHaveLength(1);
    expect(markers[0]!.textContent).toContain('0:41');
    expect(markers[0]!.textContent).toContain('contract');
    // It sits in the row of the second turn (which starts at 0:40), in the margin: not a row of its own (M3-D-05).
    expect(markers[0]!.closest('.captions-row')!.textContent).toContain('The vendor contract is not signed.');
    expect(markers[0]!.parentElement!.className).toBe('bookmark-gutter');
    expect(screen.getByTestId('meeting-tab-bookmarks').textContent).toBe('Bookmarks (1)');
    emitUi({ type: 'bookmarks.changed', meetingId: 'm1', bookmarks: [] });
    expect(screen.queryByTestId('bookmark-marker')).toBeNull();
    expect(screen.getByTestId('meeting-tab-bookmarks').textContent).toBe('Bookmarks');
  });

  it('goes from a citation in the notes to that sentence in the transcript', async () => {
    const { api } = fakeApi({ notes: [{ lang: 'zh-Hans', state: 'done', markdown: NOTES, updatedAt: 1 }] });
    await mount(api, <MeetingTranscript meetingId="m1" preferredLang="zh-Hans" onBack={() => {}} initial={{ tab: 'notes' }} />);
    expect(screen.getByTestId('meeting-tab-notes').getAttribute('aria-current')).toBe('page');
    expect(screen.queryByRole('log')).toBeNull(); // the transcript is not shown under the notes
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '0:40' }));
    });
    expect(screen.getByTestId('meeting-tab-transcript').getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('log')).toBeTruthy();
    expect(document.querySelector('[data-utterance-id="u2"]')).toBeTruthy();
  });

  it('edits and removes bookmarks from their tab', async () => {
    const { api } = fakeApi();
    await mount(api, <MeetingTranscript meetingId="m1" preferredLang="zh-Hans" onBack={() => {}} initial={{ tab: 'bookmarks' }} />);
    const label = screen.getByLabelText('Label of the bookmark at 0:41');
    fireEvent.change(label, { target: { value: 'contract risk' } });
    fireEvent.blur(label);
    expect(api.bookmarks.update).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', id: 7, label: 'contract risk' });
    fireEvent.click(screen.getByRole('button', { name: 'Remove the bookmark at 0:41' }));
    expect(api.bookmarks.remove).toHaveBeenCalledExactlyOnceWith({ meetingId: 'm1', id: 7 });
  });
});

describe('meeting history: search', () => {
  const RESULTS: SearchResults = {
    query: 'vendor',
    truncated: false,
    groups: [
      {
        meeting: MEETING,
        titleMatch: false,
        titleRanges: [],
        totalHits: 7,
        snippets: [
          { utteranceId: 'u2', turnId: 't2', startMs: 40_000, kind: 'utterance', lang: 'en', speaker: 'Sarah', text: 'The vendor contract is not signed.', ranges: [[4, 10]] },
          { utteranceId: 'u9', turnId: 't9', startMs: 90_000, kind: 'translation', lang: 'zh-Hans', speaker: 'Speaker 2', text: '供应商 vendor 合同', ranges: [[4, 10]] },
        ],
      },
    ],
  };

  it('searches as the user types, groups matches by meeting, highlights them and opens the sentence', async () => {
    vi.useFakeTimers();
    try {
      const { api } = fakeApi({ search: RESULTS });
      const onOpen = vi.fn();
      await mount(api, <MeetingsView activeMeetingId={null} onOpen={onOpen} />);
      expect(screen.getAllByTestId('meeting-item')).toHaveLength(1);
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search in all meetings' }), { target: { value: 'vendor' } });
      expect(screen.getByText('Searching…')).toBeTruthy();
      expect(api.search.meetings).not.toHaveBeenCalled(); // a short pause first
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(api.search.meetings).toHaveBeenCalledExactlyOnceWith({ query: 'vendor' });
      expect(screen.queryByTestId('meeting-item')).toBeNull();
      const group = screen.getByTestId('search-group');
      expect(screen.getByRole('status').textContent).toBe('7 sentences in 1 meeting');
      expect(group.textContent).toContain('and 5 more in this meeting');
      const snippets = within(group).getAllByTestId('search-snippet');
      expect(snippets[0]!.querySelector('mark')!.textContent).toBe('vendor');
      expect(snippets[0]!.textContent).toContain('Sarah · 0:40');
      expect(snippets[1]!.textContent).toContain('translation (zh-Hans)');
      fireEvent.click(snippets[0]!);
      expect(onOpen).toHaveBeenLastCalledWith('m1', { utteranceId: 'u2' });
      fireEvent.click(within(group).getByRole('button', { name: /^Launch sync/ }));
      expect(onOpen).toHaveBeenLastCalledWith('m1');
      // Escape clears the search and brings the list back.
      fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' });
      expect(screen.getAllByTestId('meeting-item')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when nothing matches, and marks a replay in the list', async () => {
    vi.useFakeTimers();
    try {
      const { api } = fakeApi();
      api.meetings.list = vi.fn(async () => [{ ...MEETING, mode: 'replay' as const }]);
      await mount(api, <MeetingsView activeMeetingId={null} onOpen={() => {}} />);
      expect(screen.getByTestId('meeting-item').textContent).toContain('Replay');
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: '合同' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.getByTestId('search-empty').textContent).toBe('No meeting mentions “合同”.');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('App: bookmarks while listening, notes when the meeting has ended', () => {
  const listening: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: 'm1', startedAt: MEETING.startedAt };
  const live: MeetingDetail = { ...DETAIL, meeting: { ...MEETING, endedAt: null }, bookmarks: [] };

  it('bookmarks the moment from the bottom bar, and shows the marker when the mark arrives', async () => {
    const { api, emitUi } = fakeApi({ session: listening, detail: live });
    await mount(api, <App />);
    const button = screen.getByTestId('bookmark-button');
    await act(async () => {
      fireEvent.click(button);
    });
    expect(api.bookmarks.add).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('bookmark-marker')).toBeNull(); // shown when the main process says so
    emitUi({ type: 'bookmarks.changed', meetingId: 'm1', bookmarks: [{ meetingId: 'm1', atMs: 41_000, label: '', id: 3 }] });
    expect(screen.getByTestId('bookmark-marker').textContent).toContain('0:41');
    expect(button.dataset.flash).toBe('true');
    expect(screen.queryByTestId('notes-bar')).toBeNull(); // not while the meeting runs
  });

  it('after Stop, says the notes are being written and opens them', async () => {
    const { api, emit, emitUi } = fakeApi({ session: listening, detail: live });
    await mount(api, <App />);
    expect(screen.queryByTestId('bookmark-button')).toBeTruthy();
    emit({ type: 'session.state', session: IDLE_SESSION });
    await act(async () => {});
    expect(screen.queryByTestId('bookmark-button')).toBeNull();
    expect(screen.getByTestId('notes-bar').dataset.state).toBe('none');
    emitUi(progress({}));
    expect(screen.getByTestId('notes-bar').textContent).toContain('Writing the notes…');
    emitUi(progress({ state: 'done', markdown: NOTES, updatedAt: 5 }));
    expect(screen.getByTestId('notes-bar').dataset.state).toBe('done');
    // The notes page reads what is stored by now.
    api.notes.get.mockResolvedValue({ meetingId: 'm1', entries: [{ lang: 'zh-Hans', state: 'done', markdown: NOTES, updatedAt: 5 }] });
    await act(async () => {
      fireEvent.click(within(screen.getByTestId('notes-bar')).getByRole('button', { name: 'Open notes' }));
    });
    expect(screen.getByTestId('meeting-tab-notes').getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('heading', { name: '总结' })).toBeTruthy();
  });
});

describe('Settings: notes', () => {
  it('switches automatic notes and the second language', () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<NotesSettings view={{ settings: { ...DEFAULT_SETTINGS }, providerKeys: {}, secureStorageAvailable: true }} onChange={onChange} />);
    const auto = screen.getByLabelText('Write notes when a meeting ends') as HTMLInputElement;
    expect(auto.checked).toBe(true);
    fireEvent.click(auto);
    expect(onChange).toHaveBeenLastCalledWith({ autoNotes: false });
    fireEvent.click(screen.getByLabelText("Also in the meeting's language"));
    expect(onChange).toHaveBeenLastCalledWith({ notesAlsoInMeetingLang: true });
  });
});
