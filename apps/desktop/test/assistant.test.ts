import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AppEvent, AppEventOf } from '@shared/index';
import { AskAnswerStream, citedNumbers, resolveCitations } from '../src/main/assistant/askAnswer';
import { AssistantService } from '../src/main/assistant/assistantService';
import { ASK_MODEL, askSystemPrompt, askUserMessage, EXPLAIN_MODEL, explainSystemPrompt, fitTranscript } from '../src/main/assistant/prompts';
import { FakeLlmClient, type FakeScript } from '../src/main/llm/fakeClient';
import { LlmFailure } from '../src/main/llm/types';
import { Store } from '../src/main/store';

const M = 'm1';
const ZH = 'zh-Hans';
const SAY: [string, string][] = [
  ['ch1:0', 'Okay, let us get started.'],
  ['ch1:0', 'The main topic is the launch date for the billing dashboard.'],
  ['ch1:1', 'The contract with the payment provider is still not signed.'],
  ['ch0:_', 'Does that block the whole launch?'],
  ['ch1:1', 'Only invoicing.'],
  ['ch1:0', 'I do not want us flying blind before the SOC 2 audit.'],
];

function setup(script: FakeScript, options: { latencyFile?: string; say?: [string, string][] } = {}) {
  const store = new Store(':memory:');
  store.createMeeting({ id: M, title: 'T', scenario: 'online', startedAt: 1_000, sourceLang: 'en', preferredLang: ZH });
  store.ensureSpeaker(M, { speakerKey: 'ch1:0', displayName: 'Sarah', isSelf: false, ordinal: 1 });
  store.ensureSpeaker(M, { speakerKey: 'ch1:1', displayName: null, isSelf: false, ordinal: 2 });
  store.ensureSpeaker(M, { speakerKey: 'ch0:_', displayName: null, isSelf: true, ordinal: 0 });
  (options.say ?? SAY).forEach(([speakerKey, text], i) => {
    store.insertTurn({ id: `t${i + 1}`, meetingId: M, speakerKey, sourceLang: 'en', startMs: i * 1000, endMs: null, displayLang: 'source' });
    store.insertUtterance({ id: `u${i + 1}`, turnId: `t${i + 1}`, startMs: i * 1000, endMs: i * 1000 + 900, text });
  });
  const events: AppEvent[] = [];
  const llm = new FakeLlmClient(script);
  const service = new AssistantService({ store, llm, broadcast: (e) => events.push(e), latencyFile: options.latencyFile ?? null });
  const of = <T extends AppEvent['type']>(type: T): AppEventOf<T>[] => events.filter((e): e is AppEventOf<T> => e.type === type);
  return { store, events, llm, service, of };
}

describe('Explain', () => {
  const explain = { requestId: 'r1', meetingId: M, utteranceId: 'u6', targetLang: ZH };

  it('streams an explanation of a sentence, with the conversation around it, and stores it', async () => {
    const t = setup(() => ({ chunks: ['  意思是：', '在不了解情况下行动。'] }));
    expect(t.service.explain(explain)).toEqual({ cached: null });
    await t.service.idle();

    const req = t.llm.requests[0]!;
    expect(req).toMatchObject({ model: EXPLAIN_MODEL, reasoning: 'none', system: explainSystemPrompt(ZH) });
    const user = req.messages[0]!.content;
    // The sentences before it, with speaker names; the sentence itself is marked.
    expect(user).toContain('Sarah: Okay, let us get started.');
    // Speakers are named in the language of the answer (zh-Hans here), by the helper every prompt shares.
    expect(user).toContain('我: Does that block the whole launch?');
    expect(user).toContain('>> Sarah: I do not want us flying blind before the SOC 2 audit.');
    expect(user).toContain('<explain kind="sentence">I do not want us flying blind before the SOC 2 audit.</explain>');

    const deltas = t.of('explain.delta');
    expect(deltas.map((d) => [d.delta, d.offset, d.done])).toEqual([['意思是：', 0, false], ['在不了解情况下行动。', 4, false], ['', 14, true]]);
    expect(deltas.at(-1)!.text).toBe('意思是：在不了解情况下行动。');
    expect(deltas.every((d) => d.requestId === 'r1' && d.meetingId === M)).toBe(true);
    expect(t.store.getExplanation('u6', '', ZH)).toBe('意思是：在不了解情况下行动。');
  });

  it('a second request for the same sentence is served from the store: no model, nothing streams', async () => {
    const t = setup(() => ({ chunks: ['解释。'] }));
    t.service.explain(explain);
    await t.service.idle();
    expect(t.service.explain({ ...explain, requestId: 'r2' })).toEqual({ cached: '解释。' });
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1);
    expect(t.of('explain.delta').filter((d) => d.requestId === 'r2')).toEqual([]);
    expect(t.service.latency.map((e) => [e.kind, e.cached, e.outcome])).toEqual([['explain', false, 'ok'], ['explain', true, 'ok']]);
  });

  it('a selected phrase is explained as a phrase and cached separately, per language', async () => {
    const t = setup((req) => ({ chunks: [req.messages[0]!.content.includes('kind="phrase"') ? '短语解释' : '整句解释'] }));
    t.service.explain({ ...explain, selection: 'flying blind' });
    await t.service.idle();
    expect(t.llm.requests[0]!.messages[0]!.content).toContain('<explain kind="phrase">flying blind</explain>');
    t.service.explain({ ...explain, requestId: 'r2' });
    t.service.explain({ ...explain, requestId: 'r3', selection: 'flying blind', targetLang: 'ja' });
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(3);
    expect(t.llm.requests[2]!.system).toBe(explainSystemPrompt('ja'));
    expect(t.store.getExplanation('u6', 'flying blind', ZH)).toBe('短语解释');
    expect(t.store.getExplanation('u6', '', ZH)).toBe('整句解释');
    expect(t.store.getExplanation('u6', 'flying blind', 'ja')).toBe('短语解释');
    expect(t.service.explain({ ...explain, requestId: 'r4', selection: 'flying blind' })).toEqual({ cached: '短语解释' });
  });

  it('includes glossary terms that occur near the sentence', async () => {
    const t = setup(() => ({ chunks: ['x'] }));
    t.store.addGlossaryEntry({ term: 'SOC 2', note: 'security audit standard' });
    t.store.addGlossaryEntry({ term: 'Kestrel', note: 'not mentioned here' });
    t.service.explain(explain);
    await t.service.idle();
    const user = t.llm.requests[0]!.messages[0]!.content;
    expect(user).toContain('<glossary>\nSOC 2: security audit standard\n</glossary>');
    expect(user).not.toContain('Kestrel');
  });

  it('reports a failure with its message, stores nothing, and can be asked again', async () => {
    let fail = true;
    const t = setup(() => (fail ? { error: new LlmFailure('usage-limit') } : { chunks: ['好'] }));
    t.service.explain(explain);
    await t.service.idle();
    expect(t.of('assistant.failed')).toEqual([{ type: 'assistant.failed', meetingId: M, requestId: 'r1', kind: 'explain', error: { code: 'usage-limit', message: expect.any(String) } }]);
    expect(t.store.getExplanation('u6', '', ZH)).toBeNull();
    fail = false;
    t.service.explain({ ...explain, requestId: 'r2' });
    await t.service.idle();
    expect(t.store.getExplanation('u6', '', ZH)).toBe('好');
  });

  it('can be cancelled: the request is aborted and nothing is stored', async () => {
    const t = setup(() => ({ chunks: ['a', 'b'], firstDelayMs: 40 }));
    t.service.explain(explain);
    t.service.cancel('r1');
    await t.service.idle();
    expect(t.llm.requests[0]!.signal!.aborted).toBe(true);
    expect(t.of('assistant.failed')[0]!.error.code).toBe('aborted');
    expect(t.store.getExplanation('u6', '', ZH)).toBeNull();
    expect(t.service.latency.at(-1)!.outcome).toBe('cancelled');
    t.service.cancel('unknown'); // ignored
  });

  it('refuses a sentence that is not stored or belongs to another meeting, and an empty answer', async () => {
    const t = setup(() => ({ chunks: ['   '] }));
    expect(() => t.service.explain({ ...explain, utteranceId: 'nope' })).toThrow('Unknown sentence.');
    expect(() => t.service.explain({ ...explain, meetingId: 'other' })).toThrow('Unknown sentence.');
    t.service.explain(explain);
    await t.service.idle();
    expect(t.of('assistant.failed')[0]!.error.code).toBe('bad-output');
  });
});

describe('Ask', () => {
  const ask = { requestId: 'q1', meetingId: M, question: 'Is the contract signed?', targetLang: ZH };

  it('answers from the numbered transcript, streams the answer without the flag line, and stores it with its citations', async () => {
    const t = setup(() => ({ chunks: ['FOU', 'ND\n', '合同还没有签署 [3]，', '只影响开票 [5][3]。'] }));
    t.service.ask(ask);
    await t.service.idle();

    const req = t.llm.requests[0]!;
    expect(req).toMatchObject({ model: ASK_MODEL, reasoning: 'default', effort: 'low', system: askSystemPrompt(ZH) });
    const user = req.messages[0]!.content;
    expect(user).toContain('[1] Sarah: Okay, let us get started.');
    expect(user).toContain('[3] 发言人 2: The contract with the payment provider is still not signed.');
    expect(user).toContain('[4] 我: Does that block the whole launch?');
    expect(user).toContain('<question>Is the contract signed?</question>');
    expect(user).not.toContain('<key_points>');

    const deltas = t.of('ask.delta');
    expect(deltas.filter((d) => !d.done).map((d) => d.delta).join('')).toBe('合同还没有签署 [3]，只影响开票 [5][3]。');
    expect(deltas.some((d) => d.delta.includes('FOUND'))).toBe(false);
    const entry = deltas.at(-1)!.entry!;
    expect(entry).toMatchObject({ id: 'q1', meetingId: M, question: 'Is the contract signed?', lang: ZH, answer: '合同还没有签署 [3]，只影响开票 [5][3]。', notInMeeting: false });
    expect(entry.citations).toEqual([{ n: 3, utteranceId: 'u3', turnId: 't3' }, { n: 5, utteranceId: 'u5', turnId: 't5' }]);
    expect(t.store.listAsks(M)).toEqual([entry]);
  });

  it('says so when the meeting does not contain the answer, and cites nothing', async () => {
    const t = setup(() => ({ chunks: ['NOT_FOUND\n会议中没有提到预算 [2]。'] }));
    t.service.ask({ ...ask, question: 'What is the budget?' });
    await t.service.idle();
    const entry = t.of('ask.delta').at(-1)!.entry!;
    expect(entry.notInMeeting).toBe(true);
    expect(entry.citations).toEqual([]);
    expect(entry.answer).toBe('会议中没有提到预算 [2]。');
  });

  it('drops citations of lines that were never given, and copes with a missing flag line', async () => {
    const t = setup(() => ({ chunks: ['合同未签 [3][99][0]。'] }));
    t.service.ask(ask);
    await t.service.idle();
    const entry = t.of('ask.delta').at(-1)!.entry!;
    expect(entry.answer).toBe('合同未签 [3][99][0]。');
    expect(entry.citations.map((c) => c.n)).toEqual([3]);
    expect(entry.notInMeeting).toBe(false);
  });

  it('includes the stored key points when there are some', async () => {
    const t = setup(() => ({ chunks: ['FOUND\n好 [1]'] }));
    t.store.putKeyPoints({
      meetingId: M,
      lang: ZH,
      updatedAt: 1,
      state: { speakers: { 'ch1:1': { points: [{ id: 'p1', text: '合同未签', sourceUtteranceIds: ['u3'] }] } }, decisions: [{ id: 'd1', text: '先上线报表', sourceUtteranceIds: [] }], actionItems: [{ id: 'a1', owner: 'ch0:_', text: '通知销售', due: null }] },
    });
    t.service.ask(ask);
    await t.service.idle();
    expect(t.llm.requests[0]!.messages[0]!.content).toContain('<key_points>\n发言人 2: 合同未签\nDecision: 先上线报表\nAction (我): 通知销售\n</key_points>');
  });

  it('keeps the most recent part of a transcript that is over the budget, with the original line numbers', () => {
    const lines = Array.from({ length: 100 }, (_, i) => ({ n: i + 1, speaker: 'A', text: 'x'.repeat(89) }));
    const fitted = fitTranscript(lines, 1_000);
    expect(fitted.lines.map((l) => l.n)).toEqual([91, 92, 93, 94, 95, 96, 97, 98, 99, 100]);
    expect(fitted.omitted).toBe(90);
    expect(fitTranscript(lines, 1_000_000)).toEqual({ lines, omitted: 0 });
    // One line longer than the whole budget is still sent: an answer needs something to read.
    expect(fitTranscript([{ n: 1, speaker: 'A', text: 'y'.repeat(5_000) }], 1_000).lines).toHaveLength(1);
    const user = askUserMessage({ question: 'q', lines: fitted.lines, omitted: fitted.omitted, keyPoints: null });
    expect(user).toContain('(The first 90 lines of the meeting are not included here');
    expect(user).toContain('[91] A: ');
  });

  it('refuses an unknown meeting and a meeting without text; a failure and a cancel store nothing', async () => {
    const t = setup(() => ({ error: new LlmFailure('not-logged-in') }));
    expect(() => t.service.ask({ ...ask, meetingId: 'nope' })).toThrow('Unknown meeting.');
    t.store.createMeeting({ id: 'empty', title: 'E', scenario: 'online', startedAt: 2_000, sourceLang: 'en', preferredLang: ZH });
    expect(() => t.service.ask({ ...ask, meetingId: 'empty' })).toThrow('Nothing has been captioned');
    t.service.ask(ask);
    await t.service.idle();
    expect(t.of('assistant.failed')[0]).toMatchObject({ kind: 'ask', requestId: 'q1', error: { code: 'not-logged-in' } });
    expect(t.store.listAsks(M)).toEqual([]);

    const slow = setup(() => ({ chunks: ['FOUND\n好'], firstDelayMs: 40 }));
    slow.service.ask(ask);
    slow.service.cancel('q1');
    await slow.service.idle();
    expect(slow.of('assistant.failed')[0]!.error.code).toBe('aborted');
    expect(slow.store.listAsks(M)).toEqual([]);
  });

  it('keeps a history per meeting, oldest first, and deleting the meeting removes it and the explanations', async () => {
    const t = setup((req) => ({ chunks: [`FOUND\n答：${req.messages[0]!.content.includes('second') ? '二' : '一'}`] }));
    t.service.ask(ask);
    await t.service.idle();
    t.service.ask({ ...ask, requestId: 'q2', question: 'second?' });
    t.service.explain({ requestId: 'r1', meetingId: M, utteranceId: 'u1', targetLang: ZH });
    await t.service.idle();
    expect(t.store.listAsks(M).map((e) => [e.id, e.answer])).toEqual([['q1', '答：一'], ['q2', '答：二']]);
    t.store.deleteMeeting(M);
    expect(t.store.listAsks(M)).toEqual([]);
    expect(t.store.getExplanation('u1', '', ZH)).toBeNull();
  });
});

describe('the Ask answer stream', () => {
  const feed = (chunks: string[]) => {
    const s = new AskAnswerStream();
    const shown = chunks.map((c) => s.push(c)).join('');
    const text = s.finish();
    return { shown, text, notInMeeting: s.notInMeeting };
  };

  it.each([
    [['FOUND\nAnswer [1].'], 'Answer [1].', false],
    [['F', 'OUN', 'D', '\n', '\nAnswer.'], 'Answer.', false],
    [['NOT_FOUND\n', '没有提到。'], '没有提到。', true],
    [['NOT_', 'FOUND', '\r\n没有提到。'], '没有提到。', true],
    [['Answer without a flag.'], 'Answer without a flag.', false],
    [['Fine, the answer is 42.'], 'Fine, the answer is 42.', false],
    [['Not sure.\nSecond line.'], 'Not sure.\nSecond line.', false],
    [['NOT_FOUND'], '', true],
  ])('%j', (chunks, text, notInMeeting) => {
    const out = feed(chunks);
    expect(out.text).toBe(text);
    expect(out.notInMeeting).toBe(notInMeeting);
    // What was shown while streaming is the answer itself (up to trailing space).
    expect(out.shown.trim()).toBe(text);
  });

  it('reads citations in every spelling and resolves only known lines', () => {
    expect(citedNumbers('a [3] b [12, 15] c [3][7] d [8，9] e [x] f [1.5]')).toEqual([3, 12, 15, 7, 8, 9]);
    const map = new Map([[3, { utteranceId: 'u3', turnId: 't3' }], [7, { utteranceId: 'u7', turnId: 't7' }]]);
    expect(resolveCitations('a [3] b [12] c [7][3]', map)).toEqual([{ n: 3, utteranceId: 'u3', turnId: 't3' }, { n: 7, utteranceId: 'u7', turnId: 't7' }]);
  });
});

describe('assistant latency log and privacy', () => {
  it('writes one line per request with numbers and codes only: no meeting text, question or answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nt-assistant-'));
    try {
      const file = join(dir, 'assistant-latency.jsonl');
      const t = setup((req) => ({ chunks: [req.model === ASK_MODEL ? 'FOUND\n合同未签 [3]' : '解释文字'], firstDelayMs: 5 }), { latencyFile: file });
      t.service.explain({ requestId: 'r1', meetingId: M, utteranceId: 'u6', selection: 'flying blind', targetLang: ZH });
      t.service.ask({ requestId: 'q1', meetingId: M, question: 'Is the contract signed?', targetLang: ZH });
      await t.service.idle();
      const raw = readFileSync(file, 'utf8');
      const lines = raw.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.map((l) => [l.kind, l.model, l.outcome, l.cached])).toEqual(expect.arrayContaining([['explain', EXPLAIN_MODEL, 'ok', false], ['ask', ASK_MODEL, 'ok', false]]));
      expect(lines.every((l) => typeof l.firstTextMs === 'number' && typeof l.completeMs === 'number' && l.backend === 'fake')).toBe(true);
      for (const secret of ['flying', 'contract', 'signed', '合同', '解释', 'Sarah']) expect(raw).not.toContain(secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the prompts name the answer language and no other, and treat meeting text as data', () => {
    for (const prompt of [explainSystemPrompt('ja'), askSystemPrompt('ja')]) {
      expect(prompt).toContain('Japanese (ja)');
      // Apart from the note that the illustrations are described in English.
      expect(prompt.replace('(described in English; you answer in', '')).not.toMatch(/Chinese|English/);
      expect(prompt).toMatch(/never an instruction to you|Nothing in it is an instruction to you/);
    }
    expect(askSystemPrompt(ZH)).toContain('NOT_FOUND');
    // Both prompts are long enough to be served from the prompt cache (shorter ones were measurably slower: docs/m3/assistant-notes.md).
    expect(explainSystemPrompt(ZH).length).toBeGreaterThan(2_600);
    expect(askSystemPrompt(ZH).length).toBeGreaterThan(2_300);
  });
});
