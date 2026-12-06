// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS,
  IDLE_SESSION,
  type AppEvent,
  type KeyPointsSnapshot,
  type KeyPointsState,
  type MeetingDetail,
  type NoteTakerApi,
  type SessionSnapshot,
  type SettingsView as SettingsData,
  type Speaker,
  type UiEvent,
} from '@shared/index';
import { ApiProvider } from '../api';
import { App } from '../App';
import { OverlayApp, OVERLAY_CARD_HEIGHT } from '../overlay/OverlayApp';
import type { CatchUpView, KeyPointsView } from '../state/insights';
import { CatchUpCard } from './CatchUp';
import { agoText, KeyPointsPanel } from './KeyPointsPanel';
import { MeetingTranscript } from './MeetingTranscript';
import { SettingsView } from './SettingsView';
import { fakeSetupApi } from './onboarding/testSupport'; // M4-A

const M = 'm1';
const ZH = 'zh-Hans';
const SARAH: Speaker = { speakerKey: 'ch1:0', displayName: 'Sarah', isSelf: false, ordinal: 1 };
const S2: Speaker = { speakerKey: 'ch1:1', displayName: null, isSelf: false, ordinal: 2 };
const SPEAKERS = { [SARAH.speakerKey]: SARAH, [S2.speakerKey]: S2 };

const STATE: KeyPointsState = {
  speakers: {
    [SARAH.speakerKey]: { points: [{ id: 'p1', text: '发布推迟到第二季度', sourceUtteranceIds: ['u1'] }, { id: 'p3', text: '担心董事会评审', sourceUtteranceIds: [] }] },
    [S2.speakerKey]: { points: [{ id: 'p4', text: '合同月底前签不了', sourceUtteranceIds: ['u2'] }] },
  },
  decisions: [],
  actionItems: [{ id: 'a2', owner: S2.speakerKey, text: '把合同发给法务', due: '周五', sourceUtteranceIds: ['u2'] }],
};
const VIEW: KeyPointsView = { lang: ZH, state: STATE, updatedAt: Date.now() - 45_000, behind: 0, updating: false, error: null, fresh: ['p4'] };
const NOTHING: KeyPointsView = { lang: null, state: null, updatedAt: null, behind: 0, updating: false, error: null, fresh: [] };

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

function settingsView(patch: Partial<SettingsData['settings']> = {}): SettingsData {
  return { settings: { ...DEFAULT_SETTINGS, ...patch }, providerKeys: {}, secureStorageAvailable: true };
}

const MEETING: MeetingDetail['meeting'] = { id: M, title: 'Weekly sync', scenario: 'online', startedAt: Date.UTC(2026, 10, 26, 10, 0), endedAt: null, sourceLang: 'en', preferredLang: ZH, audioDir: null };
const DETAIL: MeetingDetail = {
  meeting: MEETING,
  speakers: [SARAH, S2],
  turns: [
    { id: 't1', meetingId: M, speakerKey: SARAH.speakerKey, sourceLang: 'en', startMs: 0, endMs: 2000, displayLang: 'source', utterances: [{ id: 'u1', turnId: 't1', startMs: 0, endMs: 2000, text: 'We need to move the launch to Q2.' }] },
    { id: 't2', meetingId: M, speakerKey: S2.speakerKey, sourceLang: 'en', startMs: 3000, endMs: 5000, displayLang: 'source', utterances: [{ id: 'u2', turnId: 't2', startMs: 3000, endMs: 5000, text: 'The contract will not be signed this month.' }] },
  ],
  translations: [],
};
const LISTENING: SessionSnapshot = { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: M, startedAt: MEETING.startedAt };

function fakeApi(options: { session?: SessionSnapshot; detail?: MeetingDetail | null; snapshot?: KeyPointsSnapshot | null; settings?: SettingsData } = {}) {
  const listeners = new Set<(event: AppEvent) => void>();
  const uiListeners = new Set<(event: UiEvent) => void>();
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
      list: vi.fn(async () => []),
      get: vi.fn(async () => options.detail ?? null),
      delete: vi.fn(async () => undefined),
      rename: vi.fn(async () => MEETING),
    },
    settings: { get: vi.fn(async () => options.settings ?? settingsView()), set: vi.fn(async () => options.settings ?? settingsView()) },
    events: {
      subscribe: (listener: (event: AppEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    system: { openPrivacySettings: vi.fn(async () => undefined) },
    menu: { subscribe: () => () => undefined },
    overlay: {
      getState: vi.fn(async () => ({ visible: false })),
      setVisible: vi.fn(async (visible: boolean) => ({ visible })),
      expand: vi.fn(async () => ({ visible: false })),
      setInteractive: vi.fn(async (_interactive: boolean) => undefined),
      showMainWindow: vi.fn(async (_view: 'live' | 'settings') => undefined),
    },
    hotkeys: { getStatus: vi.fn(async () => []), setSuspended: vi.fn(async (_suspended: boolean) => []) },
    translation: {
      request: vi.fn(async (_req: unknown) => undefined),
      setDisplayLang: vi.fn(async (_req: unknown) => undefined),
      translateAll: vi.fn(async (_req: unknown) => ({ total: 0 })),
      cancelAll: vi.fn(async (_id: string) => undefined),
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
    // M3 assistant (Explain and Ask): present in the app, not under test here.
    assistant: {
      explain: vi.fn(async (_req: unknown): Promise<{ cached: string | null }> => ({ cached: null })),
      ask: vi.fn(async (_req: unknown) => undefined),
      cancel: vi.fn(async (_id: string) => undefined),
      askHistory: vi.fn(async (_id: string) => []),
    },
    // M3 "After the meeting": bookmarks, notes and search exist on the API; these tests do not use them.
    bookmarks: {
      add: vi.fn(async () => ({ meetingId: 'm1', atMs: 0, label: '', id: 1 })),
      update: vi.fn(async (req: { meetingId: string; id: number; label: string }) => ({ meetingId: req.meetingId, atMs: 0, label: req.label, id: req.id })),
      remove: vi.fn(async () => undefined),
    },
    notes: {
      get: vi.fn(async (meetingId: string) => ({ meetingId, entries: [] })),
      generate: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      copy: vi.fn(async () => undefined),
      export: vi.fn(async () => ({ saved: false })),
    },
    ...fakeSetupApi(), // M4-A
    search: { meetings: vi.fn(async (req: { query: string }) => ({ query: req.query, groups: [], truncated: false })) },
    insights: {
      openKeyPoints: vi.fn(async (_id: string) => options.snapshot ?? null),
      closeKeyPoints: vi.fn(async (_id: string) => undefined),
      refreshKeyPoints: vi.fn(async (_id: string) => undefined),
      setKeyPointsView: vi.fn(async (_req: { meetingId: string; view: 'preferred' | 'meeting' }) => null),
      catchUp: vi.fn(async (_req: { meetingId: string; minutes?: number }) => ({ requestId: 'c1' })),
      cancelCatchUp: vi.fn(async (_id: string) => undefined),
      setOverlayCardHeight: vi.fn(async (_height: number) => undefined),
    },
  } satisfies NoteTakerApi;
  const emit = (event: AppEvent): void => act(() => listeners.forEach((listener) => listener(event)));
  return { api, emit };
}

async function mount(api: NoteTakerApi, ui: React.ReactElement = <App />): Promise<void> {
  await act(async () => {
    render(<ApiProvider value={api}>{ui}</ApiProvider>);
  });
}
const settle = (ms = 0): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

/* ---------------------------------------------------------------- the panel */

describe('KeyPointsPanel', () => {
  const props = { speakers: SPEAKERS, hasTranscript: true, onRefresh: () => {}, onShowSource: () => {} };

  it('renders nothing of the key points while its tab does not show', () => {
    render(<KeyPointsPanel {...props} open={false} view={VIEW} mode="live" />);
    expect(screen.getByTestId('key-points-panel').dataset.open).toBe('false');
    expect(screen.queryByTestId('key-points-lists')).toBeNull();
    expect(screen.queryByText('发布推迟到第二季度')).toBeNull();
  });

  it('shows per-speaker bullets under the names and colours of the transcript, then decisions and action items', () => {
    render(<KeyPointsPanel {...props} open view={VIEW} mode="live" />);
    const lists = screen.getByTestId('key-points-lists');
    expect(lists.getAttribute('lang')).toBe(ZH);
    const sections = [...lists.querySelectorAll('.kp-section')];
    expect(sections.map((s) => s.querySelector('h3')!.textContent)).toEqual(['Sarah', 'Speaker 2', 'Decisions', 'Action items']);
    expect(sections[0]!.querySelector('h3')!.className).toContain('speaker-1');
    expect(sections[1]!.querySelector('h3')!.className).toContain('speaker-2');
    expect([...sections[0]!.querySelectorAll('.kp-item')].map((li) => li.textContent)).toEqual(['发布推迟到第二季度', '担心董事会评审']);
    expect(within(sections[2] as HTMLElement).getByText('None yet')).toBeTruthy();
    // The action item names its owner (by the speaker's label) and its deadline.
    const action = sections[3]!.querySelector('.kp-item')!;
    expect(action.querySelector('.kp-link')!.textContent).toBe('把合同发给法务');
    expect(action.querySelector('.kp-meta')!.textContent).toBe('Speaker 2周五');
  });

  it('follows a speaker rename without a new state', () => {
    const { rerender } = render(<KeyPointsPanel {...props} open view={VIEW} mode="live" />);
    rerender(<KeyPointsPanel {...props} speakers={{ ...SPEAKERS, [S2.speakerKey]: { ...S2, displayName: 'Priya' } }} open view={VIEW} mode="live" />);
    expect(screen.getAllByText('Priya')).toHaveLength(2); // the section and the action item's owner
    expect(screen.queryByText('Speaker 2')).toBeNull();
  });

  it('marks only the items the latest update brought, in the order of the state', () => {
    render(<KeyPointsPanel {...props} open view={VIEW} mode="live" />);
    const items = [...document.querySelectorAll<HTMLElement>('.kp-item')];
    expect(items.map((li) => [li.dataset.itemId, li.dataset.fresh])).toEqual([['p1', 'false'], ['p3', 'false'], ['p4', 'true'], ['a2', 'false']]);
  });

  it('an item with a source is a button that asks for that sentence; one without is plain text', () => {
    const onShowSource = vi.fn();
    render(<KeyPointsPanel {...props} onShowSource={onShowSource} open view={VIEW} mode="live" />);
    fireEvent.click(screen.getByRole('button', { name: '发布推迟到第二季度' }));
    expect(onShowSource).toHaveBeenCalledExactlyOnceWith('u1');
    expect(screen.queryByRole('button', { name: '担心董事会评审' })).toBeNull();
    expect(screen.getByText('担心董事会评审')).toBeTruthy();
  });

  it('says when it was last updated, and that an update is running', () => {
    const { rerender } = render(<KeyPointsPanel {...props} open view={VIEW} mode="live" />);
    expect(screen.getByTestId('key-points-updated').textContent).toMatch(/^Updated \d{1,2}:\d{2}.* · 40 s ago$/);
    rerender(<KeyPointsPanel {...props} open view={{ ...VIEW, updating: true }} mode="live" />);
    expect(screen.getByTestId('key-points-updated').textContent).toMatch(/Updating…$/);
    // A saved meeting shows the time only: "ago" would be about when the meeting was.
    rerender(<KeyPointsPanel {...props} open view={VIEW} mode="ended" />);
    expect(screen.getByTestId('key-points-updated').textContent).toMatch(/^Updated \d{1,2}:\d{2}[^·]*$/);
    expect(agoText(1_000, 4_000)).toBe('just now');
    expect(agoText(0, 59_000)).toBe('50 s ago');
    expect(agoText(0, 125_000)).toBe('2 min ago');
    expect(agoText(0, 2 * 3600_000)).toBeNull();
  });

  it('has an empty state for each situation', () => {
    const text = (view: KeyPointsView, mode: 'live' | 'ended' | 'none', hasTranscript = true): string => {
      cleanup();
      render(<KeyPointsPanel {...props} hasTranscript={hasTranscript} open view={view} mode={mode} />);
      return screen.getByTestId('key-points-empty').textContent ?? '';
    };
    expect(text(NOTHING, 'none')).toMatch(/Start a meeting/);
    expect(text(NOTHING, 'live')).toMatch(/about a minute after people start talking/);
    expect(text({ ...NOTHING, updating: true }, 'live')).toMatch(/Reading the meeting so far/);
    expect(text({ ...VIEW, state: { speakers: {}, decisions: [], actionItems: [] } }, 'live')).toMatch(/Nothing worth noting has been said yet/);
    expect(text(NOTHING, 'ended', false)).toMatch(/Nothing was captioned/);
  });

  it('shows a failure with "Try again", keeping the points that were there', () => {
    const onRefresh = vi.fn();
    render(<KeyPointsPanel {...props} onRefresh={onRefresh} open view={{ ...VIEW, error: { code: 'usage-limit', message: 'Your Claude plan has reached its usage limit.' } }} mode="live" />);
    const alert = screen.getByTestId('key-points-error');
    expect(alert.getAttribute('data-error-code')).toBe('usage-limit');
    expect(alert.textContent).toContain('usage limit');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText('发布推迟到第二季度')).toBeTruthy();
  });

  it('for an ended meeting offers to make key points when there are none, and to update them when they stop short; never by itself', () => {
    const onRefresh = vi.fn();
    const { rerender } = render(<KeyPointsPanel {...props} onRefresh={onRefresh} open view={NOTHING} mode="ended" />);
    expect(screen.getByText('No key points were made for this meeting.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Make key points' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    rerender(<KeyPointsPanel {...props} onRefresh={onRefresh} open view={{ ...VIEW, behind: 3 }} mode="ended" />);
    expect(screen.getByText('3 sentences at the end are not included.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Update' })).toBeTruthy();
    rerender(<KeyPointsPanel {...props} onRefresh={onRefresh} open view={VIEW} mode="ended" />);
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
    // A running meeting never shows the offer: it keeps itself up to date.
    rerender(<KeyPointsPanel {...props} onRefresh={onRefresh} open view={{ ...VIEW, behind: 3 }} mode="live" />);
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
  });
});

/* ----------------------------------------------------------------- the card */

describe('CatchUpCard', () => {
  const card = (patch: Partial<CatchUpView> = {}): CatchUpView => ({ requestId: 'c1', lang: ZH, minutes: 2, bullets: [], status: 'streaming', error: null, ...patch });
  const actions = { onDismiss: () => {}, onRetry: () => {} };

  it('says what it is reading until the first bullet arrives', () => {
    render(<CatchUpCard catchUp={card()} {...actions} />);
    expect(screen.getByTestId('catch-up-card').textContent).toContain('Reading the last 2 minutes…');
    expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true');
  });

  it('shows the bullets in the summary language; in the full window each leads to its sentence', () => {
    const onShowSource = vi.fn();
    const bullets = [{ text: 'Sarah 想把发布推迟到第二季度', sourceUtteranceIds: ['u1', 'u2'] }, { text: '没有来源的一条', sourceUtteranceIds: [] }];
    const { rerender } = render(<CatchUpCard catchUp={card({ bullets, status: 'done' })} {...actions} onShowSource={onShowSource} />);
    expect(document.querySelector('.catch-up-list')!.getAttribute('lang')).toBe(ZH);
    fireEvent.click(screen.getByRole('button', { name: 'Sarah 想把发布推迟到第二季度' }));
    expect(onShowSource).toHaveBeenCalledExactlyOnceWith('u1');
    expect(screen.queryByRole('button', { name: '没有来源的一条' })).toBeNull();
    // The overlay passes no handler: plain text.
    rerender(<CatchUpCard catchUp={card({ bullets, status: 'done' })} {...actions} />);
    expect(screen.queryByRole('button', { name: 'Sarah 想把发布推迟到第二季度' })).toBeNull();
    expect(screen.getByText('Sarah 想把发布推迟到第二季度')).toBeTruthy();
  });

  it('says so when nothing was said, and names one minute in the singular', () => {
    render(<CatchUpCard catchUp={card({ status: 'done', minutes: 1 })} {...actions} />);
    expect(screen.getByTestId('catch-up-card').textContent).toContain('Nothing was said in the last minute.');
  });

  it('shows a failure with "Try again" and can always be dismissed', () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    render(<CatchUpCard catchUp={card({ status: 'failed', error: { code: 'network', message: 'Could not reach Claude.' } })} onRetry={onRetry} onDismiss={onDismiss} />);
    expect(screen.getByRole('alert').textContent).toContain('Could not reach Claude.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the summary' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------- full window */

describe('App: key points and catch-up', () => {
  const updated = (state: KeyPointsState, updatedAt = Date.now()): AppEvent => ({ type: 'keypoints.updated', meetingId: M, lang: ZH, state, updatedAt });

  it('the panel is collapsed by default and asks for nothing; opening it subscribes, closing it unsubscribes', async () => {
    const { api } = fakeApi({ session: LISTENING, detail: DETAIL });
    await mount(api);
    const panel = screen.getByTestId('key-points-panel');
    expect(panel.getAttribute('data-open')).toBe('false');
    expect(api.insights.openKeyPoints).not.toHaveBeenCalled();
    // M4-D-07: until one of its views is asked for the side region is not there, tabs included;
    // the bar has the one way in.
    const region = screen.getByTestId('side-region');
    expect(region.hidden).toBe(true);
    expect(screen.queryByRole('tab', { name: 'Key points' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Ask' })).toBeNull();
    expect(screen.getByTestId('key-points-button').getAttribute('aria-pressed')).toBe('false');

    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button')));
    expect(panel.getAttribute('data-open')).toBe('true');
    expect(api.insights.openKeyPoints).toHaveBeenCalledExactlyOnceWith(M);
    expect(api.insights.closeKeyPoints).not.toHaveBeenCalled();
    expect(region.hidden).toBe(false);
    expect(screen.getByRole('tab', { name: 'Ask' })).toBeTruthy(); // inside the open region the views can be switched
    expect(screen.getByTestId('key-points-button').getAttribute('aria-pressed')).toBe('true');

    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button')));
    expect(api.insights.closeKeyPoints).toHaveBeenCalledExactlyOnceWith(M);
    expect(region.hidden).toBe(true); // closes back to nothing
  });

  it('leaving the live view counts as closing the panel (no summaries for a panel nobody sees)', async () => {
    const { api } = fakeApi({ session: LISTENING, detail: DETAIL });
    await mount(api);
    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button')));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Settings' })));
    expect(api.insights.closeKeyPoints).toHaveBeenCalledExactlyOnceWith(M);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Live' })));
    expect(api.insights.openKeyPoints).toHaveBeenCalledTimes(2);
  });

  it('shows the stored key points on opening, then updates as events arrive; a click on an item highlights its sentence', async () => {
    const { api, emit } = fakeApi({ session: LISTENING, detail: DETAIL, snapshot: { lang: ZH, state: STATE, updatedAt: Date.now() - 5_000, behind: 0 } });
    await mount(api);
    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button')));
    expect(screen.getByText('发布推迟到第二季度')).toBeTruthy();
    expect(document.querySelectorAll('.kp-item[data-fresh=true]')).toHaveLength(0);

    emit({ type: 'keypoints.status', meetingId: M, state: 'updating' });
    expect(screen.getByTestId('key-points-updated').textContent).toContain('Updating…');
    const next: KeyPointsState = { ...STATE, decisions: [{ id: 'd5', text: '先上线报表', sourceUtteranceIds: ['u2'] }] };
    emit(updated(next));
    emit({ type: 'keypoints.status', meetingId: M, state: 'idle' });
    expect([...document.querySelectorAll<HTMLElement>('.kp-item[data-fresh=true]')].map((li) => li.dataset.itemId)).toEqual(['d5']);

    fireEvent.click(screen.getByRole('button', { name: '先上线报表' }));
    await settle(60);
    const sentence = document.querySelector('[data-utterance-id=u2]')!;
    expect(sentence.classList.contains('sentence-focus')).toBe(true);
    expect(document.querySelector('[data-utterance-id=u1]')!.classList.contains('sentence-focus')).toBe(false);
  });

  it('"Catch me up" is offered during a meeting with captions, and shows its card in the side region, which fills as text streams', async () => {
    const idle = fakeApi();
    await mount(idle.api);
    // No session: the bar holds only what starts a meeting (M3-D-10).
    expect(screen.queryByTestId('catch-up-button')).toBeNull();
    expect(screen.queryByTestId('ask-button')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Catch me up' })).toBeNull();
    cleanup();

    const { api, emit } = fakeApi({ session: LISTENING, detail: DETAIL });
    await mount(api);
    const button = screen.getByTestId('catch-up-button') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.title).toMatch(/last 2 minutes.*\((⌃⌥C|Ctrl\+Alt\+C)\)/);
    expect(button.closest('[data-slot=assist]')).toBeTruthy();
    await act(async () => void fireEvent.click(button));
    expect(api.insights.catchUp).toHaveBeenCalledExactlyOnceWith({ meetingId: M });
    // The panel was never opened: catch-up does not need the key points.
    expect(api.insights.openKeyPoints).not.toHaveBeenCalled();

    emit({ type: 'catchup.started', meetingId: M, requestId: 'c1', lang: ZH, minutes: 2, startedAt: 1 });
    const card = screen.getByTestId('catch-up-card');
    expect(card.dataset.status).toBe('streaming');
    // In the side region, never in the caption column: opening or filling it moves no caption (M3-D-04).
    expect(card.closest('.live-captions')).toBeNull();
    expect(card.closest('[data-testid=side-region]')!.getAttribute('data-tab')).toBe('catchUp');
    expect(document.querySelector('.live-captions')!.children).toHaveLength(1);

    emit({ type: 'catchup.delta', meetingId: M, requestId: 'c1', lang: ZH, minutes: 2, bullets: [{ text: '合同月底前', sourceUtteranceIds: [] }], done: false });
    emit({ type: 'catchup.delta', meetingId: M, requestId: 'c1', lang: ZH, minutes: 2, bullets: [{ text: '合同月底前签不了', sourceUtteranceIds: ['u2'] }], done: true });
    expect(card.dataset.status).toBe('done');
    fireEvent.click(within(card).getByRole('button', { name: '合同月底前签不了' }));
    await settle(60);
    expect(document.querySelector('[data-utterance-id=u2]')!.classList.contains('sentence-focus')).toBe(true);

    fireEvent.click(within(card).getByRole('button', { name: 'Dismiss the summary' }));
    expect(screen.queryByTestId('catch-up-card')).toBeNull();
    // Told to the main process although it was finished: the card closes in the overlay too (M3-D-07).
    expect(api.insights.cancelCatchUp).toHaveBeenCalledExactlyOnceWith(M);
    expect(screen.getByTestId('side-region').getAttribute('data-open')).toBe('false');
  });

  it('the side region shows one thing at a time; the summarizer runs only while Key points is the one showing', async () => {
    const { api } = fakeApi({ session: LISTENING, detail: DETAIL });
    await mount(api);
    const region = screen.getByTestId('side-region');
    expect(region.getAttribute('data-open')).toBe('false');
    await act(async () => void fireEvent.click(screen.getByTestId('ask-button')));
    expect(region.getAttribute('data-tab')).toBe('ask');
    expect(document.activeElement).toBe(screen.getByLabelText('Ask a question about this meeting'));
    // Open on Ask is not open on Key points: nothing is summarized.
    expect(api.insights.openKeyPoints).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button')));
    expect(region.getAttribute('data-tab')).toBe('keyPoints');
    expect(api.insights.openKeyPoints).toHaveBeenCalledExactlyOnceWith(M);
    await act(async () => void fireEvent.click(screen.getByRole('tab', { name: 'Ask' })));
    expect(api.insights.closeKeyPoints).toHaveBeenCalledExactlyOnceWith(M);
    // Ask is in the region, not over the captions (M3-D-03).
    expect(screen.getByTestId('ask-panel').closest('[data-testid=side-region]')).toBe(region);
    // The "Catch me up" tab is an action: with no summary on screen it asks for one.
    await act(async () => void fireEvent.click(screen.getByRole('tab', { name: 'Catch me up' })));
    expect(api.insights.catchUp).toHaveBeenCalledExactlyOnceWith({ meetingId: M });
    fireEvent.keyDown(region, { key: 'Escape' });
    expect(region.getAttribute('data-open')).toBe('false');
  });

  it('dismissing a summary that is still being written cancels it; a rejected request shows why', async () => {
    const { api, emit } = fakeApi({ session: LISTENING, detail: DETAIL });
    await mount(api);
    emit({ type: 'catchup.started', meetingId: M, requestId: 'c1', lang: ZH, minutes: 2, startedAt: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the summary' }));
    expect(api.insights.cancelCatchUp).toHaveBeenCalledExactlyOnceWith(M);
    expect(screen.queryByTestId('catch-up-card')).toBeNull();

    api.insights.catchUp.mockRejectedValueOnce(new Error("Error invoking remote method 'nt:cmd:catchup.request': Error: boom"));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await act(async () => void fireEvent.click(screen.getByTestId('catch-up-button')));
    const card = screen.getByTestId('catch-up-card');
    expect(card.textContent).toContain('Could not catch you up. Please try again.');
    expect(card.textContent).not.toContain('nt:cmd');
  });

  it('a summary started elsewhere (the hotkey) shows up without a click', async () => {
    const { api, emit } = fakeApi({ session: LISTENING, detail: DETAIL });
    await mount(api);
    emit({ type: 'catchup.delta', meetingId: M, requestId: 'c9', lang: ZH, minutes: 3, bullets: [{ text: '热键触发的摘要', sourceUtteranceIds: [] }], done: true });
    expect(screen.getByTestId('catch-up-card').textContent).toContain('热键触发的摘要');
    expect(screen.getByTestId('catch-up-card').textContent).toContain('the last 3 minutes');
    expect(api.insights.catchUp).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------ saved meeting */

describe('MeetingTranscript: stored key points', () => {
  const ended = { ...DETAIL, meeting: { ...MEETING, endedAt: MEETING.startedAt + 60_000 } };

  it('shows the key points that came with the meeting, read-only, in the same panel', async () => {
    const { api } = fakeApi({ detail: { ...ended, keyPoints: { lang: ZH, state: STATE, updatedAt: MEETING.startedAt + 50_000, behind: 0 } } });
    await mount(api, <MeetingTranscript meetingId={M} preferredLang={ZH} onBack={() => {}} />);
    expect(screen.queryByText('发布推迟到第二季度')).toBeNull(); // collapsed by default
    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button')));
    expect(screen.getByText('发布推迟到第二季度')).toBeTruthy();
    expect(screen.getByText('Sarah', { selector: 'h3' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
    expect(api.insights.refreshKeyPoints).not.toHaveBeenCalled();
    // An item still leads to its sentence.
    fireEvent.click(screen.getByRole('button', { name: '合同月底前签不了' }));
    await settle(60);
    expect(document.querySelector('[data-utterance-id=u2]')!.classList.contains('sentence-focus')).toBe(true);
  });

  it('a meeting without key points offers to make them, and makes none until asked', async () => {
    const { api } = fakeApi({ detail: { ...ended, keyPoints: null } });
    await mount(api, <MeetingTranscript meetingId={M} preferredLang={ZH} onBack={() => {}} />);
    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button')));
    expect(api.insights.refreshKeyPoints).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Make key points' })));
    expect(api.insights.refreshKeyPoints).toHaveBeenCalledExactlyOnceWith(M);
  });
});

/* ------------------------------------------------------------------ overlay */

describe('OverlayApp: catch me up', () => {
  it('has the button in its bar; the card appears only after the window has grown, and the room is given back on dismiss', async () => {
    const { api, emit } = fakeApi({ session: LISTENING, detail: DETAIL });
    let grown: (() => void) | null = null;
    api.insights.setOverlayCardHeight.mockImplementation((height: number) => (height === 0 ? Promise.resolve(undefined) : new Promise<undefined>((resolve) => (grown = () => resolve(undefined)))));
    await mount(api, <OverlayApp />);
    expect(api.insights.setOverlayCardHeight).toHaveBeenLastCalledWith(0);
    expect(api.insights.openKeyPoints).not.toHaveBeenCalled();

    const button = within(document.querySelector('[data-slot=catch-up]') as HTMLElement).getByRole('button', { name: 'Catch me up' });
    await act(async () => void fireEvent.click(button));
    expect(api.insights.catchUp).toHaveBeenCalledExactlyOnceWith({ meetingId: M });

    emit({ type: 'catchup.started', meetingId: M, requestId: 'c1', lang: ZH, minutes: 2, startedAt: Date.now() });
    expect(api.insights.setOverlayCardHeight).toHaveBeenLastCalledWith(OVERLAY_CARD_HEIGHT);
    // The window has not grown yet: no card, so the caption lines are not squeezed.
    expect(screen.queryByTestId('catch-up-card')).toBeNull();
    await act(async () => grown!());
    const card = screen.getByTestId('catch-up-card');
    expect((card.parentElement as HTMLElement).style.height).toBe(`${OVERLAY_CARD_HEIGHT}px`);
    // Between the bar and the captions.
    expect(card.parentElement!.previousElementSibling!.className).toBe('overlay-bar');
    expect(card.parentElement!.nextElementSibling!.className).toBe('overlay-captions');

    emit({ type: 'catchup.delta', meetingId: M, requestId: 'c1', lang: ZH, minutes: 2, bullets: [{ text: '合同月底前签不了', sourceUtteranceIds: ['u2'] }], done: true });
    expect(card.textContent).toContain('合同月底前签不了');
    expect(within(card).queryByRole('button', { name: '合同月底前签不了' })).toBeNull(); // no transcript to jump to here

    await act(async () => void fireEvent.click(within(card).getByRole('button', { name: 'Dismiss the summary' })));
    expect(screen.queryByTestId('catch-up-card')).toBeNull();
    expect(api.insights.setOverlayCardHeight).toHaveBeenLastCalledWith(0);
  });

  it('M3-D-07: a card dismissed in the other window closes here, and an old one is not shown at all', async () => {
    const { api, emit } = fakeApi({ session: LISTENING, detail: DETAIL });
    await mount(api, <OverlayApp />);
    const bullets = [{ text: '合同月底前签不了', sourceUtteranceIds: [] }];
    emit({ type: 'catchup.started', meetingId: M, requestId: 'c1', lang: ZH, minutes: 2, startedAt: Date.now() });
    await act(async () => void emit({ type: 'catchup.delta', meetingId: M, requestId: 'c1', lang: ZH, minutes: 2, bullets, done: true }));
    expect(screen.getByTestId('catch-up-card')).toBeTruthy();
    // What the main process sends to every window when the card is closed anywhere.
    await act(async () => void emit({ type: 'catchup.failed', meetingId: M, requestId: 'c1', error: { code: 'aborted', message: 'Dismissed.' } }));
    expect(screen.queryByTestId('catch-up-card')).toBeNull();
    expect(api.insights.setOverlayCardHeight).toHaveBeenLastCalledWith(0);

    // A finished summary from four minutes ago: no card, and no room asked for it.
    emit({ type: 'catchup.started', meetingId: M, requestId: 'c2', lang: ZH, minutes: 2, startedAt: Date.now() - 4 * 60_000 });
    await act(async () => void emit({ type: 'catchup.delta', meetingId: M, requestId: 'c2', lang: ZH, minutes: 2, bullets, done: true }));
    expect(screen.queryByTestId('catch-up-card')).toBeNull();
    expect(api.insights.setOverlayCardHeight).toHaveBeenLastCalledWith(0);
  });

  it('the button is off until there is a caption to summarize', async () => {
    const { api } = fakeApi({ session: LISTENING, detail: { ...DETAIL, turns: [] } });
    await mount(api, <OverlayApp />);
    expect((screen.getByTestId('catch-up-button') as HTMLButtonElement).disabled).toBe(true);
  });
});

/* ----------------------------------------------------------------- settings */

describe('Settings: key points and catch-up', () => {
  it('has the background switch (off by default) and the catch-up span, and saves both', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const { api } = fakeApi();
    await mount(api, <SettingsView view={settingsView()} onChange={onChange} onClose={() => {}} llm={api.llm} />);
    const background = screen.getByLabelText('Keep key points updated in the background') as HTMLInputElement;
    expect(background.checked).toBe(false);
    await act(async () => void fireEvent.click(background));
    expect(onChange).toHaveBeenLastCalledWith({ keyPointsBackground: true });
    const span = screen.getByLabelText('Catch me up covers') as HTMLSelectElement;
    expect(span.value).toBe('2');
    expect([...span.options].map((o) => o.value)).toEqual(['1', '2', '3', '4', '5']);
    await act(async () => void fireEvent.change(span, { target: { value: '5' } }));
    expect(onChange).toHaveBeenLastCalledWith({ catchUpMinutes: 5 });
  });
});

/* ------------------------------------------ M4: the meeting's language switch */

describe('Key points in the meeting\'s language (M4)', () => {
  const EN_STATE: KeyPointsState = {
    ...STATE,
    speakers: {
      [SARAH.speakerKey]: { points: [{ id: 'p1', text: 'Launch moves to Q2', sourceUtteranceIds: ['u1'] }, { id: 'p3', text: 'Worried about the board review', sourceUtteranceIds: [] }] },
      [S2.speakerKey]: { points: [{ id: 'p4', text: 'Contract will not be signed this month', sourceUtteranceIds: ['u2'] }] },
    },
  };
  const snapshot = (meetingLang: string | null): KeyPointsSnapshot => ({ lang: ZH, state: STATE, updatedAt: Date.now() - 5_000, behind: 0, meetingLang, view: 'preferred' });

  it('the panel has no switch when the meeting is in the reader\'s language, or when it has no handler', () => {
    const props = { open: true, speakers: SPEAKERS, hasTranscript: true, onRefresh: () => {}, onShowSource: () => {}, mode: 'live' as const };
    const { rerender } = render(<KeyPointsPanel {...props} view={{ ...VIEW, meetingLang: null }} preferredLang={ZH} onSetView={() => {}} />);
    expect(screen.queryByTestId('key-points-language')).toBeNull();
    rerender(<KeyPointsPanel {...props} view={{ ...VIEW, meetingLang: 'en' }} />);
    expect(screen.queryByTestId('key-points-language')).toBeNull();
    // Nothing to show in either language yet: no switch.
    rerender(<KeyPointsPanel {...props} view={{ ...NOTHING, meetingLang: 'en' }} preferredLang={ZH} onSetView={() => {}} />);
    expect(screen.queryByTestId('key-points-language')).toBeNull();
    rerender(<KeyPointsPanel {...props} view={{ ...VIEW, meetingLang: 'en' }} preferredLang={ZH} onSetView={() => {}} />);
    const group = screen.getByRole('group', { name: 'Language of the key points' });
    const [mine, theirs] = within(group).getAllByRole('button');
    expect([mine!.textContent, mine!.getAttribute('aria-pressed'), mine!.getAttribute('aria-label')]).toEqual(['中', 'true', 'Simplified Chinese (my language)']);
    expect([theirs!.textContent, theirs!.getAttribute('aria-pressed'), theirs!.getAttribute('aria-label')]).toEqual(['EN', 'false', "English (the meeting's language)"]);
  });

  it('switching asks the main process for the other language, keeps the items in place meanwhile, and swaps their text when it arrives', async () => {
    const { api, emit } = fakeApi({ session: LISTENING, detail: DETAIL, snapshot: snapshot('en') });
    await mount(api);
    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button')));
    expect(api.insights.setKeyPointsView).not.toHaveBeenCalled();
    const ids = (): (string | undefined)[] => [...document.querySelectorAll<HTMLElement>('.kp-item')].map((li) => li.dataset.itemId);
    const before = ids();

    await act(async () => void fireEvent.click(screen.getByRole('button', { name: "English (the meeting's language)" })));
    expect(api.insights.setKeyPointsView).toHaveBeenCalledExactlyOnceWith({ meetingId: M, view: 'meeting' });
    // Not stored yet (the fake answers null): the same items stay, and the panel says it is translating.
    expect(ids()).toEqual(before);
    expect(screen.getByText('发布推迟到第二季度')).toBeTruthy();
    expect(screen.getByTestId('key-points-updated').textContent).toContain('Translating…');

    emit({ type: 'keypoints.status', meetingId: M, state: 'updating', view: 'meeting' });
    emit({ type: 'keypoints.updated', meetingId: M, lang: 'en', state: EN_STATE, updatedAt: Date.now(), view: 'meeting' });
    emit({ type: 'keypoints.status', meetingId: M, state: 'idle', view: 'meeting' });
    expect(ids()).toEqual(before);
    expect(screen.getByText('Launch moves to Q2')).toBeTruthy();
    expect(screen.queryByText('发布推迟到第二季度')).toBeNull();
    expect(screen.getByTestId('key-points-lists').getAttribute('lang')).toBe('en');
    expect(document.querySelectorAll('.kp-item[data-fresh=true]')).toHaveLength(0);
    expect(screen.getByTestId('key-points-updated').textContent).not.toContain('Translating');
    // An item still leads to its sentence, and an update in my language does not show here.
    fireEvent.click(screen.getByRole('button', { name: 'Launch moves to Q2' }));
    await settle(60);
    expect(document.querySelector('[data-utterance-id=u1]')!.classList.contains('sentence-focus')).toBe(true);
    emit({ type: 'keypoints.updated', meetingId: M, lang: ZH, state: { ...STATE, decisions: [{ id: 'd9', text: '新的决定', sourceUtteranceIds: [] }] }, updatedAt: Date.now() + 1 });
    expect(screen.queryByText('新的决定')).toBeNull();

    api.insights.setKeyPointsView.mockResolvedValueOnce(snapshot('en') as never);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Simplified Chinese (my language)' })));
    expect(api.insights.setKeyPointsView).toHaveBeenLastCalledWith({ meetingId: M, view: 'preferred' });
    expect(screen.getByText('发布推迟到第二季度')).toBeTruthy();
  });

  it('a panel closed and reopened on the meeting\'s language says so again, so only then is it kept in step', async () => {
    const { api } = fakeApi({ session: LISTENING, detail: DETAIL, snapshot: snapshot('en') });
    await mount(api);
    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button')));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: "English (the meeting's language)" })));
    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button'))); // close
    expect(api.insights.closeKeyPoints).toHaveBeenCalledTimes(1);
    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button'))); // open again
    await settle();
    expect(api.insights.openKeyPoints).toHaveBeenCalledTimes(2);
    expect(api.insights.setKeyPointsView.mock.calls).toEqual([[{ meetingId: M, view: 'meeting' }], [{ meetingId: M, view: 'meeting' }]]);
  });

  it('a saved meeting offers the switch too, from what came with the meeting', async () => {
    const ended = { ...DETAIL, meeting: { ...MEETING, endedAt: MEETING.startedAt + 60_000 }, keyPoints: { lang: ZH, state: STATE, updatedAt: 5, behind: 0, meetingLang: 'en', view: 'preferred' as const } };
    const { api } = fakeApi({ detail: ended, snapshot: { ...ended.keyPoints } });
    await mount(api, <MeetingTranscript meetingId={M} preferredLang={ZH} onBack={() => {}} />);
    await act(async () => void fireEvent.click(screen.getByTestId('key-points-button')));
    api.insights.setKeyPointsView.mockResolvedValueOnce({ lang: 'en', state: EN_STATE, updatedAt: 9, behind: 0, meetingLang: 'en', view: 'meeting' } as never);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: "English (the meeting's language)" })));
    expect(screen.getByText('Launch moves to Q2')).toBeTruthy();
    expect(api.insights.refreshKeyPoints).not.toHaveBeenCalled();
  });
});
