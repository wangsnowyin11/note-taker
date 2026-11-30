import { describe, expect, it } from 'vitest';
import type { AppEvent, AskEntry } from '@shared/index';
import { answerPieces } from '../src/renderer/src/lib/askText';
import { askReducer, emptyAsk, EXPLAIN_CLOSED, explainReducer, type AskAction, type ExplainAction, type ExplainState } from '../src/renderer/src/state/assistant';

const M = 'm1';
const target = { requestId: 'r1', meetingId: M, utteranceId: 'u1', selection: '', label: 'A sentence.', lang: 'zh-Hans' };
const exDelta = (delta: string, offset: number, done = false, text?: string, requestId = 'r1'): AppEvent => ({ type: 'explain.delta', meetingId: M, requestId, delta, offset, done, ...(text !== undefined ? { text } : {}) });
const failed = (kind: 'explain' | 'ask', requestId: string, code: 'overloaded' | 'aborted' = 'overloaded'): AppEvent => ({ type: 'assistant.failed', meetingId: M, requestId, kind, error: { code, message: `message for ${code}` } });

function runExplain(actions: ExplainAction[], from: ExplainState = EXPLAIN_CLOSED): ExplainState {
  return actions.reduce(explainReducer, from);
}

describe('explainReducer', () => {
  it('opens loading, streams, and completes with the whole text', () => {
    let s = runExplain([{ kind: 'open', target }]);
    expect(s).toMatchObject({ open: true, status: 'loading', text: '', label: 'A sentence.' });
    s = runExplain([{ kind: 'answered', requestId: 'r1', cached: null }, { kind: 'event', event: exDelta('意思', 0) }], s);
    expect(s).toMatchObject({ status: 'streaming', text: '意思' });
    s = runExplain([{ kind: 'event', event: exDelta('是这样。', 2) }, { kind: 'event', event: exDelta('', 6, true, '意思是这样。') }], s);
    expect(s).toMatchObject({ status: 'done', text: '意思是这样。', error: null });
  });

  it('a stored explanation is shown at once', () => {
    const s = runExplain([{ kind: 'open', target }, { kind: 'answered', requestId: 'r1', cached: '已有解释。' }]);
    expect(s).toMatchObject({ status: 'done', text: '已有解释。' });
  });

  it('applies every action idempotently and ignores other requests', () => {
    const actions: ExplainAction[] = [
      { kind: 'open', target },
      { kind: 'event', event: exDelta('意思', 0) },
      { kind: 'event', event: exDelta('别的请求', 0, false, undefined, 'other') },
      { kind: 'event', event: exDelta('是', 2) },
    ];
    const once = runExplain(actions);
    const again = runExplain(actions.slice(1), once);
    expect(again).toBe(once);
    expect(once).toMatchObject({ text: '意思是' });
    // A gap waits for the final text; a complete explanation never changes.
    let s = runExplain([{ kind: 'event', event: exDelta('漏掉了', 9) }], once);
    expect(s).toBe(once);
    s = runExplain([{ kind: 'event', event: exDelta('', 9, true, '完整的解释。') }, { kind: 'event', event: exDelta('迟到', 0) }, { kind: 'event', event: failed('explain', 'r1') }], s);
    expect(s).toMatchObject({ status: 'done', text: '完整的解释。' });
  });

  it('shows a failure and a rejected command; a cancellation is not an error; close resets', () => {
    let s = runExplain([{ kind: 'open', target }, { kind: 'event', event: failed('explain', 'r1') }]);
    expect(s).toMatchObject({ status: 'error', error: 'message for overloaded' });
    s = runExplain([{ kind: 'open', target }, { kind: 'rejected', requestId: 'r1', message: 'Could not explain this.' }]);
    expect(s).toMatchObject({ status: 'error', error: 'Could not explain this.' });
    s = runExplain([{ kind: 'open', target }, { kind: 'event', event: failed('explain', 'r1', 'aborted') }, { kind: 'event', event: failed('ask', 'r1') }]);
    expect(s).toMatchObject({ status: 'loading', error: null });
    expect(runExplain([{ kind: 'close' }], s)).toBe(EXPLAIN_CLOSED);
    expect(runExplain([{ kind: 'event', event: exDelta('x', 0) }, { kind: 'close' }])).toBe(EXPLAIN_CLOSED);
    // Opening another sentence replaces the popover's content.
    s = runExplain([{ kind: 'open', target }, { kind: 'event', event: exDelta('一', 0) }, { kind: 'open', target: { ...target, requestId: 'r2', label: 'Other.' } }]);
    expect(s).toMatchObject({ requestId: 'r2', text: '', status: 'loading', label: 'Other.' });
  });
});

const entry = (id: string, createdAt: number, patch: Partial<AskEntry> = {}): AskEntry => ({ id, meetingId: M, question: `q ${id}`, lang: 'zh-Hans', answer: `a ${id}`, citations: [], notInMeeting: false, createdAt, ...patch });
const askDelta = (requestId: string, delta: string, offset: number, done = false, e?: AskEntry, meetingId = M): AppEvent => ({ type: 'ask.delta', meetingId, requestId, delta, offset, done, ...(e ? { entry: e } : {}) });
const runAsk = (actions: AskAction[], from = emptyAsk(M)) => actions.reduce(askReducer, from);

describe('askReducer', () => {
  it('a question waits, streams, and becomes a history entry', () => {
    let s = runAsk([{ kind: 'asked', id: 'q1', question: 'Is it signed?' }]);
    expect(s.pending).toEqual({ id: 'q1', question: 'Is it signed?', text: '', status: 'waiting', error: null });
    s = runAsk([{ kind: 'event', event: askDelta('q1', '还没有', 0) }, { kind: 'event', event: askDelta('q1', ' [3]。', 3) }], s);
    expect(s.pending).toMatchObject({ text: '还没有 [3]。', status: 'streaming' });
    const done = entry('q1', 5, { answer: '还没有 [3]。', citations: [{ n: 3, utteranceId: 'u3', turnId: 't3' }] });
    s = runAsk([{ kind: 'event', event: askDelta('q1', '', 8, true, done) }], s);
    expect(s.pending).toBeNull();
    expect(s.entries).toEqual([done]);
  });

  it('is idempotent, ignores other meetings and requests, and merges the stored history without duplicates', () => {
    const done = entry('q1', 5);
    const actions: AskAction[] = [
      { kind: 'asked', id: 'q1', question: 'x' },
      { kind: 'event', event: askDelta('q1', 'ab', 0) },
      { kind: 'event', event: askDelta('other', 'zz', 0) },
      { kind: 'event', event: askDelta('q1', 'zz', 0, false, undefined, 'another-meeting') },
    ];
    const once = runAsk(actions);
    expect(runAsk(actions, once)).toBe(once);
    expect(once.pending!.text).toBe('ab');
    let s = runAsk([{ kind: 'event', event: askDelta('q1', '', 2, true, done) }], once);
    expect(runAsk([{ kind: 'event', event: askDelta('q1', '', 2, true, done) }], s)).toBe(s);
    // History loaded after the answer completed: the same entry once, in time order.
    s = runAsk([{ kind: 'history', meetingId: M, entries: [entry('q0', 1), done] }], s);
    expect(s.entries.map((e) => e.id)).toEqual(['q0', 'q1']);
    expect(runAsk([{ kind: 'history', meetingId: M, entries: [entry('q0', 1), done] }], s)).toBe(s);
    expect(runAsk([{ kind: 'history', meetingId: 'other', entries: [entry('zz', 9)] }], s)).toBe(s);
    // An answer that completed in another window appears here too.
    s = runAsk([{ kind: 'event', event: askDelta('q9', '', 0, true, entry('q9', 9)) }], s);
    expect(s.entries.map((e) => e.id)).toEqual(['q0', 'q1', 'q9']);
  });

  it('a failure stays with the question until the next one; a cancellation just clears it; another meeting starts empty', () => {
    let s = runAsk([{ kind: 'asked', id: 'q1', question: 'x' }, { kind: 'event', event: askDelta('q1', '半句', 0) }, { kind: 'event', event: failed('ask', 'q1') }]);
    expect(s.pending).toMatchObject({ status: 'error', error: 'message for overloaded', question: 'x' });
    expect(runAsk([{ kind: 'event', event: failed('ask', 'q1') }, { kind: 'event', event: askDelta('q1', '迟到', 0) }], s)).toBe(s);
    s = runAsk([{ kind: 'asked', id: 'q2', question: 'y' }], s);
    expect(s.pending).toMatchObject({ id: 'q2', status: 'waiting' });
    s = runAsk([{ kind: 'event', event: failed('ask', 'q2', 'aborted') }], s);
    expect(s.pending).toBeNull();
    s = runAsk([{ kind: 'asked', id: 'q3', question: 'z' }, { kind: 'rejected', id: 'q3', message: 'Could not ask that.' }], s);
    expect(s.pending).toMatchObject({ status: 'error', error: 'Could not ask that.' });
    expect(runAsk([{ kind: 'meeting', meetingId: 'm2' }], s)).toEqual(emptyAsk('m2'));
    expect(runAsk([{ kind: 'meeting', meetingId: M }], s)).toBe(s);
  });
});

describe('answerPieces', () => {
  const cites = [{ n: 3, utteranceId: 'u3', turnId: 't3' }, { n: 12, utteranceId: 'u12', turnId: 't9' }];
  it('splits an answer into text and citations, in every spelling the model uses', () => {
    expect(answerPieces('合同未签 [3]，只影响开票 [12, 3][99]。', cites)).toEqual([
      { kind: 'text', text: '合同未签 ' },
      { kind: 'cite', n: 3, citation: cites[0] },
      { kind: 'text', text: '，只影响开票 ' },
      { kind: 'cite', n: 12, citation: cites[1] },
      { kind: 'cite', n: 3, citation: cites[0] },
      { kind: 'cite', n: 99, citation: null },
      { kind: 'text', text: '。' },
    ]);
    expect(answerPieces('no citations [here]', cites)).toEqual([{ kind: 'text', text: 'no citations [here]' }]);
    expect(answerPieces('', cites)).toEqual([]);
  });
});
