// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppEvent, NoteTakerApi, Speaker } from '@shared/index';
import { DEFAULT_HOTKEYS, HOTKEY_ACTIONS, HOTKEY_INFO, isMenuAction, validateHotkeys } from '@shared/index';
import { ApiProvider } from '../api';
import { cursorSentences, moveCursor } from '../lib/sentenceCursor';
import type { TurnView } from '../state/transcript';
import { AssistantLayer, CLICK_SETTLE_MS } from './Assistant';
import { CaptionList } from './CaptionList';

const M = 'm1';
const ZH = 'zh-Hans';
const S1: Speaker = { speakerKey: 'ch1:0', displayName: 'Sarah', isSelf: false, ordinal: 1 };
const ME: Speaker = { speakerKey: 'ch0:_', displayName: null, isSelf: true, ordinal: 0 };
const turn = (id: string, speaker: Speaker, lang: string, texts: string[], partial = ''): TurnView => ({
  turn: { id, meetingId: M, speakerKey: speaker.speakerKey, sourceLang: lang, startMs: 0, endMs: 1, displayLang: 'source' },
  utterances: texts.map((text, i) => ({ id: `${id}-${i + 1}`, turnId: id, startMs: i, endMs: i + 1, text })),
  partial,
});
const TURNS: TurnView[] = [
  turn('a', S1, 'en', ['We need to move the launch.', 'The contract is not signed.']),
  turn('b', ME, 'zh-Hans', ['我同意。']),
  turn('c', S1, 'en', ['Only invoicing is blocked.'], 'And then'),
];

beforeAll(() => {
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

function fakeApi() {
  const listeners = new Set<(event: AppEvent) => void>();
  const api = {
    events: { subscribe: (listener: (event: AppEvent) => void) => (listeners.add(listener), () => void listeners.delete(listener)) },
    translation: { request: vi.fn(async () => undefined), setDisplayLang: vi.fn(async (_req: unknown) => undefined) },
    assistant: { explain: vi.fn(async (_req: unknown) => ({ cached: '解释' })), ask: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined), askHistory: vi.fn(async () => []) },
  };
  return api;
}

function mount(api: ReturnType<typeof fakeApi>, options: { assistant?: boolean; explainLatest?: number; turns?: TurnView[] } = {}) {
  const list = (n?: number): React.ReactElement => (
    <CaptionList turns={options.turns ?? TURNS} speakers={{ [S1.speakerKey]: S1, [ME.speakerKey]: ME }} meetingStartedAt={null} preferredLang={ZH} live meetingKey={M} label="Live captions" empty={null} explainLatest={n} />
  );
  const tree = (n?: number): React.ReactElement => (
    <ApiProvider value={api as unknown as NoteTakerApi}>{options.assistant === false ? list(n) : <AssistantLayer preferredLang={ZH}>{list(n)}</AssistantLayer>}</ApiProvider>
  );
  const view = render(tree(options.explainLatest));
  return { rerender: (n: number) => view.rerender(tree(n)) };
}
const list = (): HTMLElement => screen.getByRole('log', { name: 'Live captions' });
const press = (key: string, init: KeyboardEventInit = {}): boolean => fireEvent.keyDown(list(), { key, ...init });
const cursorId = (): string | undefined => document.querySelector<HTMLElement>('.sentence-cursor')?.dataset.utteranceId;
const settle = (ms = 30): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

describe('sentence cursor (pure)', () => {
  const all = cursorSentences(TURNS);
  it('lists finished sentences in display order, never the line in progress', () => {
    expect(all.map((s) => s.utteranceId)).toEqual(['a-1', 'a-2', 'b-1', 'c-1']);
    expect(all[3]).toMatchObject({ turnIndex: 2, turnId: 'c', meetingId: M, speakerKey: S1.speakerKey, text: 'Only invoicing is blocked.' });
  });
  it('starts on the newest sentence in view, moves one sentence at a time, and stops at the ends', () => {
    expect(moveCursor(all, null, -1, 'b-1')!.utteranceId).toBe('b-1');
    expect(moveCursor(all, null, 1, null)!.utteranceId).toBe('c-1');
    expect(moveCursor(all, 'gone', -1, null)!.utteranceId).toBe('c-1');
    expect(moveCursor(all, 'b-1', -1, null)!.utteranceId).toBe('a-2');
    expect(moveCursor(all, 'b-1', 1, null)!.utteranceId).toBe('c-1');
    expect(moveCursor(all, 'a-1', -1, null)!.utteranceId).toBe('a-1');
    expect(moveCursor(all, 'c-1', 1, null)!.utteranceId).toBe('c-1');
    expect(moveCursor([], null, 1, null)).toBeNull();
  });
});

describe('the caption list from the keyboard (M4)', () => {
  it('describes its keys to a screen reader and has no cursor until an arrow is pressed', () => {
    mount(fakeApi());
    const hint = document.getElementById(list().getAttribute('aria-describedby')!)!;
    expect(hint.textContent).toMatch(/Up and Down arrows move from sentence to sentence\. Enter explains the sentence\. T shows its turn.*Escape leaves\./);
    expect(list().tabIndex).toBe(0);
    expect(cursorId()).toBeUndefined();
    // Letters and Enter do nothing without a cursor; Escape is left for the page.
    expect(press('e')).toBe(true);
    expect(press('Enter')).toBe(true);
    expect(press('Escape')).toBe(true);
  });

  it('arrows move a cursor between sentences across turns, and each sentence is read out with its speaker', () => {
    mount(fakeApi());
    expect(press('ArrowUp')).toBe(false); // handled: the list does not also scroll by itself
    expect(cursorId()).toBe('c-1'); // the newest finished sentence, not the grey line
    expect(screen.getByTestId('cursor-sentence').textContent).toBe('Sarah: Only invoicing is blocked.');
    press('ArrowUp');
    expect(cursorId()).toBe('b-1');
    expect(screen.getByTestId('cursor-sentence').textContent).toBe('Me: 我同意。');
    press('ArrowUp');
    press('ArrowUp');
    press('ArrowUp');
    expect(cursorId()).toBe('a-1');
    press('ArrowDown');
    expect(cursorId()).toBe('a-2');
    expect(document.querySelectorAll('.sentence-cursor')).toHaveLength(1);
    expect(list().dataset.cursor).toBe('a-2');
  });

  it('Enter (or E) explains the sentence under the cursor at once, without the wait a click needs', async () => {
    const api = fakeApi();
    mount(api);
    press('ArrowUp');
    press('ArrowUp');
    press('ArrowUp'); // a-2
    press('Enter');
    await settle(10);
    expect(api.assistant.explain).toHaveBeenCalledTimes(1);
    expect(api.assistant.explain.mock.calls[0]![0]).toMatchObject({ meetingId: M, utteranceId: 'a-2', targetLang: ZH });
    const popover = screen.getByRole('dialog');
    expect(popover.getAttribute('aria-label')).toBe('Explanation of: The contract is not signed.');
    expect(document.getElementById(popover.getAttribute('aria-describedby')!)!.textContent).toBe('解释');
    expect(popover.getAttribute('aria-modal')).toBe('false');
    expect(popover.textContent).toContain('Press Escape to close the explanation.');
    // The focus never left the list, so the arrows go on working.
    press('ArrowDown');
    expect(cursorId()).toBe('b-1');
    press('e');
    await settle(10);
    expect(api.assistant.explain.mock.calls[1]![0]).toMatchObject({ utteranceId: 'b-1' });
  });

  it('T switches the turn of the sentence through its own translate button, and does nothing for a turn already in my language', async () => {
    const api = fakeApi();
    mount(api);
    press('ArrowUp'); // c-1, an English turn
    press('t');
    await settle(5);
    expect(api.translation.setDisplayLang).toHaveBeenCalledExactlyOnceWith({ meetingId: M, turnIds: ['c'], displayLang: 'preferred', targetLang: ZH });
    press('ArrowUp'); // b-1, already Chinese: no button
    press('T');
    await settle(5);
    expect(api.translation.setDisplayLang).toHaveBeenCalledTimes(1);
  });

  it('Escape first closes an open explanation, then leaves the cursor, and only then is the page\'s', async () => {
    const api = fakeApi();
    mount(api);
    const page = vi.fn();
    window.addEventListener('keydown', page);
    try {
      press('ArrowUp');
      press('Enter');
      await settle(10);
      expect(screen.queryByRole('dialog')).not.toBeNull();
      press('Escape');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(cursorId()).toBe('c-1');
      const before = page.mock.calls.length;
      expect(press('Escape')).toBe(false); // taken: the page behind does not go back
      expect(cursorId()).toBeUndefined();
      expect(page.mock.calls.length).toBe(before);
      expect(screen.getByTestId('cursor-sentence').textContent).toBe('');
      expect(press('Escape')).toBe(true); // nothing left to leave: the page gets it
    } finally {
      window.removeEventListener('keydown', page);
    }
  });

  it('leaves modified keys and keys pressed on a control inside the list alone', () => {
    mount(fakeApi());
    press('ArrowDown', { metaKey: true }); // Cmd+Down is "jump to live", as before
    expect(cursorId()).toBeUndefined();
    const button = document.querySelector<HTMLElement>('[data-testid=translate-button]')!;
    expect(fireEvent.keyDown(button, { key: 'ArrowUp' })).toBe(true);
    expect(cursorId()).toBeUndefined();
  });

  it('changes nothing for the mouse: a click still explains after its wait, and sets no cursor', async () => {
    const api = fakeApi();
    mount(api);
    fireEvent.click(document.querySelector('[data-utterance-id="a-1"]')!, { detail: 1 });
    expect(api.assistant.explain).not.toHaveBeenCalled();
    await settle(CLICK_SETTLE_MS + 40);
    expect(api.assistant.explain).toHaveBeenCalledTimes(1);
    expect(cursorId()).toBeUndefined();
  });

  it('without the assistant layer the cursor and T still work, and Enter does nothing', async () => {
    const api = fakeApi();
    mount(api, { assistant: false });
    expect(document.getElementById(list().getAttribute('aria-describedby')!)!.textContent).not.toContain('Enter explains');
    press('ArrowUp');
    expect(cursorId()).toBe('c-1');
    press('Enter');
    await settle(10);
    expect(api.assistant.explain).not.toHaveBeenCalled();
  });

  it('the global hotkey explains the newest finished sentence and leaves the keyboard there', async () => {
    const api = fakeApi();
    const view = mount(api, { explainLatest: 0 });
    await settle(10);
    expect(api.assistant.explain).not.toHaveBeenCalled();
    view.rerender(1);
    await settle(30);
    expect(api.assistant.explain).toHaveBeenCalledTimes(1);
    expect(api.assistant.explain.mock.calls[0]![0]).toMatchObject({ utteranceId: 'c-1' });
    expect(cursorId()).toBe('c-1');
    expect(document.activeElement).toBe(list());
  });
});

describe('the optional global hotkey (M4)', () => {
  it('is an action like the others, with no shortcut until the user sets one, and reaches the window as a menu action', () => {
    expect(HOTKEY_ACTIONS).toContain('explainLatest');
    expect(HOTKEY_INFO.explainLatest.available).toBe(true);
    expect(DEFAULT_HOTKEYS.explainLatest).toBeNull();
    expect(validateHotkeys({ ...DEFAULT_HOTKEYS, explainLatest: 'ctrl+alt+e' })).toMatchObject({ ok: true, hotkeys: { explainLatest: 'Control+Alt+E' } });
    expect(validateHotkeys({ ...DEFAULT_HOTKEYS, explainLatest: DEFAULT_HOTKEYS.catchUp })).toMatchObject({ ok: false });
    expect(isMenuAction('explain-latest')).toBe(true);
  });
});
