// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent, AskCitation, AskEntry, NoteTakerApi, Speaker } from '@shared/index';
import { ApiProvider } from '../api';
import type { TurnView } from '../state/transcript';
import { AskPanel } from './AskPanel';
import { AssistantLayer, CLICK_SETTLE_MS } from './Assistant';
import { TurnRow } from './TurnRow';

const M = 'm1';
const ZH = 'zh-Hans';
const S1: Speaker = { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 };
const VIEW: TurnView = {
  turn: { id: 't1', meetingId: M, speakerKey: S1.speakerKey, sourceLang: 'en', startMs: 0, endMs: 2000, displayLang: 'source' },
  utterances: [
    { id: 'u1', turnId: 't1', startMs: 0, endMs: 1000, text: 'I do not want us flying blind.' },
    { id: 'u2', turnId: 't1', startMs: 1000, endMs: 2000, text: 'Ping the SRE team.' },
  ],
  partial: 'And then',
};

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
});

function fakeApi(options: { cached?: string | null; history?: AskEntry[] } = {}) {
  const listeners = new Set<(event: AppEvent) => void>();
  const api = {
    events: { subscribe: (listener: (event: AppEvent) => void) => (listeners.add(listener), () => void listeners.delete(listener)) },
    translation: { request: vi.fn(async () => undefined), setDisplayLang: vi.fn(async () => undefined) },
    assistant: {
      explain: vi.fn(async (_req: unknown) => ({ cached: options.cached ?? null })),
      ask: vi.fn(async (_req: unknown) => undefined),
      cancel: vi.fn(async (_id: string) => undefined),
      askHistory: vi.fn(async (_id: string) => options.history ?? []),
    },
  };
  const emit = (event: AppEvent): void => act(() => listeners.forEach((listener) => listener(event)));
  return { api, typed: api as unknown as NoteTakerApi, emit };
}

async function settle(ms = CLICK_SETTLE_MS + 40): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function mountTurn(api: NoteTakerApi, focus: { turnId: string; utteranceId: string; nonce: number } | null = null) {
  return render(
    <ApiProvider value={api}>
      <AssistantLayer preferredLang={ZH} focus={focus}>
        <TurnRow view={VIEW} speaker={S1} meetingStartedAt={null} preferredLang={ZH} />
      </AssistantLayer>
    </ApiProvider>,
  );
}
const sentence = (id: string): HTMLElement => document.querySelector<HTMLElement>(`[data-utterance-id="${id}"]`)!;
const requestIdOf = (api: ReturnType<typeof fakeApi>['api']): string => (api.assistant.explain.mock.calls.at(-1)![0] as { requestId: string }).requestId;
const delta = (requestId: string, text: string, offset: number, done = false, whole?: string): AppEvent => ({ type: 'explain.delta', meetingId: M, requestId, delta: text, offset, done, ...(whole ? { text: whole } : {}) });

describe('Explain: clicking a sentence', () => {
  it('a plain click opens the popover after a short wait, asks main, and shows the explanation as it streams', async () => {
    const { api, typed, emit } = fakeApi();
    mountTurn(typed);
    fireEvent.click(sentence('u1'), { detail: 1 });
    // Not yet: the click may be the first half of a double-click.
    expect(api.assistant.explain).not.toHaveBeenCalled();
    expect(screen.queryByTestId('explain-popover')).toBeNull();
    await settle();

    expect(api.assistant.explain).toHaveBeenCalledExactlyOnceWith({ requestId: expect.any(String), meetingId: M, utteranceId: 'u1', targetLang: ZH });
    const popover = screen.getByTestId('explain-popover');
    expect(popover.getAttribute('role')).toBe('dialog');
    expect(popover.dataset.status).toBe('loading');
    expect(popover.textContent).toContain('I do not want us flying blind.');
    expect(popover.textContent).toContain('Explaining…');

    const id = requestIdOf(api);
    emit(delta(id, '意思是：', 0));
    emit(delta(id, '在不了解情况下行动。', 4));
    expect(popover.dataset.status).toBe('streaming');
    expect(popover.querySelector('.explain-text')!.textContent).toBe('意思是：在不了解情况下行动。');
    emit(delta(id, '', 14, true, '意思是：在不了解情况下行动。'));
    expect(popover.dataset.status).toBe('done');
    // The captions themselves are untouched.
    expect(document.querySelector('.turn-text')!.textContent).toBe('I do not want us flying blind. Ping the SRE team. And then');
  });

  it('a stored explanation shows at once', async () => {
    const { typed } = fakeApi({ cached: '已有的解释。' });
    mountTurn(typed);
    fireEvent.click(sentence('u2'), { detail: 1 });
    await settle();
    const popover = screen.getByTestId('explain-popover');
    expect(popover.dataset.status).toBe('done');
    expect(popover.querySelector('.explain-text')!.textContent).toBe('已有的解释。');
  });

  it('a double-click (selecting a word), a click with a selection, a modified click and a click on the in-progress line open nothing', async () => {
    const { api, typed } = fakeApi();
    mountTurn(typed);
    fireEvent.click(sentence('u1'), { detail: 1 });
    fireEvent.click(sentence('u1'), { detail: 2 });
    fireEvent.doubleClick(sentence('u1'));
    await settle();
    fireEvent.click(sentence('u1'), { detail: 1, metaKey: true });
    fireEvent.click(screen.getByTestId('partial'), { detail: 1 });
    const range = document.createRange();
    range.selectNodeContents(sentence('u2'));
    window.getSelection()!.addRange(range);
    fireEvent.click(sentence('u2'), { detail: 1 });
    await settle();
    expect(api.assistant.explain).not.toHaveBeenCalled();
    expect(screen.queryByTestId('explain-popover')).toBeNull();
  });

  it('Escape closes the popover without leaving the page, and cancels a request still running; a click elsewhere closes too', async () => {
    const { api, typed, emit } = fakeApi();
    const onEscapeBehind = vi.fn();
    window.addEventListener('keydown', onEscapeBehind);
    mountTurn(typed);
    fireEvent.click(sentence('u1'), { detail: 1 });
    await settle();
    const id = requestIdOf(api);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('explain-popover')).toBeNull();
    expect(api.assistant.cancel).toHaveBeenCalledExactlyOnceWith(id);
    expect(onEscapeBehind).not.toHaveBeenCalled();
    window.removeEventListener('keydown', onEscapeBehind);

    // Late events of the cancelled request change nothing.
    emit(delta(id, '迟到', 0));
    expect(screen.queryByTestId('explain-popover')).toBeNull();

    fireEvent.click(sentence('u2'), { detail: 1 });
    await settle();
    emit(delta(requestIdOf(api), '', 0, true, '完成。'));
    fireEvent.mouseDown(within(screen.getByTestId('explain-popover')).getByText('完成。')); // inside: stays
    expect(screen.getByTestId('explain-popover')).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('explain-popover')).toBeNull();
    expect(api.assistant.cancel).toHaveBeenCalledTimes(1); // a finished explanation needs no cancel
  });

  it('a failure is said in the popover with a way to try again', async () => {
    const { api, typed, emit } = fakeApi();
    mountTurn(typed);
    fireEvent.click(sentence('u1'), { detail: 1 });
    await settle();
    emit({ type: 'assistant.failed', meetingId: M, requestId: requestIdOf(api), kind: 'explain', error: { code: 'usage-limit', message: 'Your Claude plan has reached its usage limit.' } });
    const popover = screen.getByTestId('explain-popover');
    expect(within(popover).getByRole('alert').textContent).toContain('usage limit');
    fireEvent.click(within(popover).getByRole('button', { name: 'Try again' }));
    expect(api.assistant.explain).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('explain-popover').dataset.status).toBe('loading');
  });

  it('a command main rejects is explained without transport text', async () => {
    const { api, typed } = fakeApi();
    api.assistant.explain.mockRejectedValueOnce(new Error("Error invoking remote method 'nt:cmd:assistant.explain': Error: Unknown sentence."));
    mountTurn(typed);
    fireEvent.click(sentence('u1'), { detail: 1 });
    await settle();
    const text = screen.getByTestId('explain-popover').textContent ?? '';
    expect(text).toContain('Could not explain this. This sentence is not saved, so it cannot be explained.');
    expect(text).not.toContain('nt:cmd');
  });
});

describe('Explain: selecting a word or phrase', () => {
  function select(el: HTMLElement, start: number, end: number): void {
    const node = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim() !== '')!;
    const lead = node.textContent!.length - node.textContent!.trimStart().length;
    const range = document.createRange();
    range.setStart(node, lead + start);
    range.setEnd(node, lead + end);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.mouseUp(el);
  }

  it('shows an "Explain" chip for a selection inside one sentence; pressing it explains the phrase in its sentence', async () => {
    const { api, typed } = fakeApi();
    mountTurn(typed);
    select(sentence('u1'), 'I do not want us '.length, 'I do not want us flying blind'.length);
    await settle(20);
    const chip = screen.getByTestId('explain-chip');
    expect(chip.textContent).toBe('Explain');
    // Pressing the chip must not clear the selection first.
    expect(fireEvent.mouseDown(chip)).toBe(false);
    fireEvent.click(chip);
    expect(api.assistant.explain).toHaveBeenCalledExactlyOnceWith({ requestId: expect.any(String), meetingId: M, utteranceId: 'u1', selection: 'flying blind', targetLang: ZH });
    expect(screen.queryByTestId('explain-chip')).toBeNull();
    expect(screen.getByTestId('explain-popover').querySelector('.explain-what')!.textContent).toBe('flying blind');
  });

  it('shows no chip for a selection across sentences, in the in-progress line, or once the selection is gone', async () => {
    const { typed } = fakeApi();
    mountTurn(typed);
    const range = document.createRange();
    range.setStart(sentence('u1').firstChild!, 2);
    range.setEnd(sentence('u2').lastChild!, 4);
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(sentence('u2'));
    await settle(20);
    expect(screen.queryByTestId('explain-chip')).toBeNull();

    select(screen.getByTestId('partial'), 0, 3);
    await settle(20);
    expect(screen.queryByTestId('explain-chip')).toBeNull();

    select(sentence('u2'), 0, 4);
    await settle(20);
    expect(screen.getByTestId('explain-chip')).toBeTruthy();
    act(() => {
      window.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(screen.queryByTestId('explain-chip')).toBeNull();
  });
});

describe('a window without the assistant layer (the compact overlay)', () => {
  it('renders the turn exactly as before: no explain on click, no chip, no extra class', async () => {
    const { api, typed } = fakeApi();
    render(
      <ApiProvider value={typed}>
        <TurnRow view={VIEW} speaker={S1} meetingStartedAt={null} preferredLang={ZH} />
      </ApiProvider>,
    );
    expect(document.querySelector('.turn-text')!.className).toBe('turn-text');
    fireEvent.click(sentence('u1'), { detail: 1 });
    await settle();
    expect(api.assistant.explain).not.toHaveBeenCalled();
    expect(screen.queryByTestId('explain-popover')).toBeNull();
  });
});

describe('a cited sentence', () => {
  it('is marked in its turn, and only there', () => {
    const { typed } = fakeApi();
    mountTurn(typed, { turnId: 't1', utteranceId: 'u2', nonce: 1 });
    expect(sentence('u2').className).toContain('sentence-cited');
    expect(sentence('u1').className).not.toContain('sentence-cited');
  });
});

describe('Ask', () => {
  const cite: AskCitation = { n: 3, utteranceId: 'u3', turnId: 't3' };
  const stored: AskEntry = { id: 'old', meetingId: M, question: 'Earlier question?', lang: ZH, answer: '以前的回答 [3]。', citations: [cite], notInMeeting: false, createdAt: 1 };
  async function mountAsk(api: NoteTakerApi, props: Partial<React.ComponentProps<typeof AskPanel>> = {}) {
    const onCite = vi.fn();
    await act(async () => {
      render(
        <ApiProvider value={api}>
          <AskPanel meetingId={M} hasText preferredLang={ZH} onCite={onCite} {...props} />
        </ApiProvider>,
      );
    });
    return onCite;
  }
  const input = (): HTMLInputElement => screen.getByLabelText('Ask a question about this meeting') as HTMLInputElement;

  it('asks, shows the answer as it streams, and turns its citations into buttons that point at the sentence', async () => {
    const { api, typed, emit } = fakeApi();
    const onCite = await mountAsk(typed);
    expect(screen.queryByTestId('ask-panel')).toBeNull();
    fireEvent.change(input(), { target: { value: '  Is the contract   signed? ' } });
    fireEvent.submit(input().closest('form')!);
    expect(api.assistant.ask).toHaveBeenCalledExactlyOnceWith({ requestId: expect.any(String), meetingId: M, question: 'Is the contract signed?', targetLang: ZH });
    expect(input().value).toBe('');
    const id = (api.assistant.ask.mock.calls[0]![0] as { requestId: string }).requestId;

    const pending = screen.getByTestId('ask-pending');
    expect(pending.textContent).toContain('Is the contract signed?');
    expect(pending.textContent).toContain('Reading the meeting…');
    // No second question while one is being answered.
    fireEvent.change(input(), { target: { value: 'Another?' } });
    expect((screen.getByRole('button', { name: 'Ask' }) as HTMLButtonElement).disabled).toBe(true);

    emit({ type: 'ask.delta', meetingId: M, requestId: id, delta: '还没有签署 [3]', offset: 0, done: false });
    expect(screen.getByTestId('ask-pending').querySelector('.ask-answer')!.textContent).toBe('还没有签署 3');
    expect(screen.queryByRole('button', { name: 'Source sentence 3' })).toBeNull(); // not a link until the answer is complete
    const entry: AskEntry = { id, meetingId: M, question: 'Is the contract signed?', lang: ZH, answer: '还没有签署 [3]。[99]', citations: [cite], notInMeeting: false, createdAt: 5 };
    emit({ type: 'ask.delta', meetingId: M, requestId: id, delta: '', offset: 9, done: true, entry });

    expect(screen.queryByTestId('ask-pending')).toBeNull();
    const answered = screen.getByTestId('ask-entry');
    expect(answered.querySelector('.ask-answer')!.textContent).toBe('还没有签署 3。'); // the unknown [99] is dropped
    fireEvent.click(within(answered).getByRole('button', { name: 'Source sentence 3' }));
    expect(onCite).toHaveBeenCalledExactlyOnceWith(cite);
    expect(screen.getByTestId('ask-panel')).toBeTruthy(); // stays open while the user looks at the source
  });

  it('loads the meeting\'s earlier questions, opens them with a click in the box (or an arrow key), and closes with Escape without leaving the page', async () => {
    const { api, typed } = fakeApi({ history: [stored, { ...stored, id: 'none', question: 'Budget?', answer: '会议中没有提到。', citations: [], notInMeeting: true, createdAt: 2 }] });
    await mountAsk(typed);
    expect(api.assistant.askHistory).toHaveBeenCalledExactlyOnceWith(M);
    fireEvent.click(input());
    const entries = screen.getAllByTestId('ask-entry');
    expect(entries.map((e) => e.querySelector('.ask-question')!.textContent)).toEqual(['Earlier question?', 'Budget?']);
    expect(entries[1]!.dataset.notInMeeting).toBe('true');
    expect(entries[1]!.querySelectorAll('button')).toHaveLength(0);
    const behind = vi.fn();
    window.addEventListener('keydown', behind);
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(screen.queryByTestId('ask-panel')).toBeNull();
    expect(behind).not.toHaveBeenCalled();
    window.removeEventListener('keydown', behind);
    fireEvent.keyDown(input(), { key: 'ArrowUp' });
    expect(screen.getByTestId('ask-panel')).toBeTruthy();
  });

  it('a failure stays with the question, with a retry; a rejected command is explained', async () => {
    const { api, typed, emit } = fakeApi();
    await mountAsk(typed);
    fireEvent.change(input(), { target: { value: 'Why?' } });
    fireEvent.submit(input().closest('form')!);
    const id = (api.assistant.ask.mock.calls[0]![0] as { requestId: string }).requestId;
    emit({ type: 'assistant.failed', meetingId: M, requestId: id, kind: 'ask', error: { code: 'not-logged-in', message: 'Claude is not signed in on this Mac.' } });
    const pending = screen.getByTestId('ask-pending');
    expect(within(pending).getByRole('alert').textContent).toContain('Claude is not signed in on this Mac.');
    api.assistant.ask.mockRejectedValueOnce(new Error("Error invoking remote method 'nt:cmd:assistant.ask': Error: Nothing has been captioned in this meeting yet."));
    await act(async () => {
      fireEvent.click(within(pending).getByRole('button', { name: 'Try again' }));
    });
    expect(api.assistant.ask).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('ask-pending').textContent).toContain('Could not ask that. Nothing has been captioned in this meeting yet.');
  });

  it('is switched off when no meeting is on screen or it has no captions, and starts fresh for another meeting', async () => {
    const { api, typed } = fakeApi({ history: [stored] });
    const view = render(
      <ApiProvider value={typed}>
        <AskPanel meetingId={null} hasText={false} preferredLang={ZH} onCite={() => {}} />
      </ApiProvider>,
    );
    expect(input().disabled).toBe(true);
    expect(api.assistant.askHistory).not.toHaveBeenCalled();
    await act(async () => {
      view.rerender(
        <ApiProvider value={typed}>
          <AskPanel meetingId="m2" hasText preferredLang={ZH} onCite={() => {}} />
        </ApiProvider>,
      );
    });
    expect(input().disabled).toBe(false);
    expect(api.assistant.askHistory).toHaveBeenCalledExactlyOnceWith('m2');
  });
});
