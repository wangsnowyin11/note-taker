import { afterEach, describe, expect, it } from 'vitest';
import type { AppEvent, AppEventOf, KeyPointsState, LangCode, SessionSnapshot } from '@shared/index';
import { DEFAULT_SETTINGS, IDLE_SESSION } from '@shared/index';
import { fakeKeyPointsAnswer, insightsFakeScript } from '../src/main/insights/devFake';
import { InsightsService } from '../src/main/insights/insightsService';
import { itemFingerprint, parseRendering, planRendering, renderingInStep, renderingSystemPrompt, renderingUserMessage } from '../src/main/insights/keyPointsRendering';
import { applyKeyPointsPatch, emptyKeyPoints, readKeyPoints } from '../src/main/insights/keyPointsState';
import { TRANSLATION_MODEL } from '../src/main/translation/config';
import { FakeLlmClient, type FakeScript } from '../src/main/llm/fakeClient';
import { LlmFailure } from '../src/main/llm/types';
import { Store } from '../src/main/store';

const M = 'm1';
const ZH = 'zh-Hans';
const SARAH = 'ch1:0';
const ME = 'ch0:_';

const PRIMARY: KeyPointsState = {
  speakers: { [SARAH]: { points: [{ id: 'p1', text: '合同只卡开票部分', sourceUtteranceIds: ['u2'] }, { id: 'p2', text: '担心董事会评审', sourceUtteranceIds: [] }] } },
  decisions: [{ id: 'd3', text: '报表3月20日上线', sourceUtteranceIds: ['u3'] }],
  actionItems: [{ id: 'a4', owner: ME, text: '写一份给销售的说明', due: '今天', sourceUtteranceIds: ['u3'] }],
  cursor: { through: 3, seq: 4 },
};

describe('rendering plan: the same items in another language', () => {
  const en = (m: Record<string, string>): Map<string, string> => new Map(Object.entries(m));
  const ALL = en({ p1: 'The contract only blocks invoicing', p2: 'Worried about the board review', d3: 'Reporting ships on March 20', a4: 'Write a note for sales', 'a4#due': 'today' });

  it('translates every text the first time and keeps ids, order, owners, sources and the cursor', () => {
    const plan = planRendering(PRIMARY, null, ZH);
    expect(plan.units.map((u) => u.key)).toEqual(['p1', 'p2', 'd3', 'a4', 'a4#due']);
    expect(plan.units[0]).toEqual({ key: 'p1', itemId: 'p1', text: '合同只卡开票部分', sources: ['u2'] });
    const state = plan.build(ALL);
    expect(state.speakers[SARAH]!.points).toEqual([
      { id: 'p1', text: 'The contract only blocks invoicing', sourceUtteranceIds: ['u2'] },
      { id: 'p2', text: 'Worried about the board review', sourceUtteranceIds: [] },
    ]);
    expect(state.decisions).toEqual([{ id: 'd3', text: 'Reporting ships on March 20', sourceUtteranceIds: ['u3'] }]);
    expect(state.actionItems).toEqual([{ id: 'a4', owner: ME, text: 'Write a note for sales', due: 'today', sourceUtteranceIds: ['u3'] }]);
    expect(state.cursor).toEqual(PRIMARY.cursor);
    expect(state.rendering).toEqual({ from: ZH, of: { p1: itemFingerprint(PRIMARY.speakers[SARAH]!.points[0]!), p2: expect.any(String), d3: expect.any(String), a4: itemFingerprint(PRIMARY.actionItems[0]!) } });
    // The stored form survives a round trip through the store's JSON.
    expect(readKeyPoints(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect(renderingInStep(planRendering(PRIMARY, state, ZH), state)).toBe(true);
    expect(renderingInStep(plan, null)).toBe(false);
  });

  it('afterwards asks only for what is new or was reworded, and follows removals and a changed owner without a request', () => {
    const first = planRendering(PRIMARY, null, ZH).build(ALL);
    const next = applyKeyPointsPatch(
      PRIMARY,
      { add: [{ type: 'decision', text: '开票推迟到第二季度', sources: ['u3'] }], update: [{ id: 'p2', text: '担心4月的董事会评审', sources: [] }, { id: 'a4', text: '写一份给销售的说明', sources: [], owner: null }], remove: ['p1'] },
      9,
    );
    const plan = planRendering(next, first, ZH);
    expect(plan.units.map((u) => [u.key, u.text])).toEqual([['p2', '担心4月的董事会评审'], ['d5', '开票推迟到第二季度']]);
    const state = plan.build(en({ p2: 'Worried about the board review in April', d5: 'Invoicing moves to Q2' }));
    expect(state.speakers[SARAH]!.points.map((p) => [p.id, p.text])).toEqual([['p2', 'Worried about the board review in April']]);
    expect(state.decisions.map((d) => d.text)).toEqual(['Reporting ships on March 20', 'Invoicing moves to Q2']);
    // Reused as it was; the owner follows the source of truth.
    expect(state.actionItems[0]).toMatchObject({ id: 'a4', text: 'Write a note for sales', due: 'today', owner: null });
    expect(state.cursor!.through).toBe(9);
    expect(Object.keys(state.rendering!.of).sort()).toEqual(['a4', 'd3', 'd5', 'p2']);

    // Only structure changed: no text to translate, but the stored rendering is not in step yet.
    const removedOnly = applyKeyPointsPatch(PRIMARY, { add: [], update: [], remove: ['p2'] }, 4);
    const structural = planRendering(removedOnly, first, ZH);
    expect(structural.units).toEqual([]);
    expect(renderingInStep(structural, first)).toBe(false);
    expect(structural.build(new Map()).speakers[SARAH]!.points.map((p) => p.id)).toEqual(['p1']);
  });

  it('keeps the source text of an item whose translation did not come back, and asks for it again next time', () => {
    const plan = planRendering(PRIMARY, null, ZH);
    const partial = plan.build(en({ p1: 'The contract only blocks invoicing', a4: 'Write a note for sales' }));
    expect(partial.speakers[SARAH]!.points.map((p) => p.text)).toEqual(['The contract only blocks invoicing', '担心董事会评审']);
    expect(partial.actionItems[0]).toMatchObject({ text: 'Write a note for sales', due: '今天' });
    expect(Object.keys(partial.rendering!.of)).toEqual(['p1']); // a4 lacks its deadline, so it is not done either
    expect(planRendering(PRIMARY, partial, ZH).units.map((u) => u.key)).toEqual(['p2', 'd3', 'a4', 'a4#due']);
  });

  it('does not trust a rendering that was made from another language, or a plain state in that language', () => {
    const first = planRendering(PRIMARY, null, ZH).build(ALL);
    expect(planRendering(PRIMARY, { ...first, rendering: { from: 'ja', of: first.rendering!.of } }, ZH).units).toHaveLength(5);
    const { rendering: _dropped, ...plain } = first;
    expect(planRendering(PRIMARY, plain, ZH).units).toHaveLength(5);
  });

  it('builds a prompt with numbered notes and the meeting\'s own words, and reads the answer back by number', () => {
    const plan = planRendering(PRIMARY, null, ZH);
    const user = renderingUserMessage(plan.units, 'en', (ids) => (ids.includes('u2') ? 'Only <i>invoicing</i> is blocked by the contract.' : ''));
    expect(user.split('\n')).toEqual([
      '<notes write_in="en">',
      '[1] 合同只卡开票部分',
      '    said: Only ‹i›invoicing‹/i› is blocked by the contract.',
      '[2] 担心董事会评审',
      '[3] 报表3月20日上线',
      '[4] 写一份给销售的说明',
      '[5] 今天',
      '</notes>',
    ]);
    expect(renderingSystemPrompt(ZH, 'en')).toContain('from Simplified Chinese (zh-Hans) into English (en)');
    // Speakers the user has not named are called differently in the two languages; the request says how.
    expect(renderingUserMessage(plan.units.slice(0, 1), 'en', () => '', [['发言人 1', 'Speaker 1'], ['我', 'Me']]).split('\n').slice(0, 5)).toEqual(['<names>', '发言人 1 = Speaker 1', '我 = Me', '</names>', '<notes write_in="en">']);
    expect(renderingSystemPrompt('en', 'ja')).not.toMatch(/Chinese/);
    const parsed = parseRendering('Sure:\n[1] The contract only blocks invoicing\n[3]  Reporting ships on March 20 \n[3] twice\n[9] nothing\n[4] \n[5] today', plan.units, 'en');
    expect([...parsed]).toEqual([['p1', 'The contract only blocks invoicing'], ['d3', 'Reporting ships on March 20'], ['a4#due', 'today']]);
    expect(parseRendering('[1] 合同只卡开票,报表不受影响', plan.units, ZH).get('p1')).toBe('合同只卡开票，报表不受影响');
  });
});

/* -------------------------------------------------------------------- service */

const session = (status: SessionSnapshot['status'], meetingId: string | null = M): AppEvent => ({
  type: 'session.state',
  session: { ...IDLE_SESSION, status, mode: status === 'idle' ? null : 'live', meetingId, scenario: 'online', sourceLang: 'en', startedAt: 1 },
});

const SENTENCES = [
  'We need to move the launch of the billing dashboard to the second quarter because the vendor contract is not signed.',
  'I will send the revised contract to legal by Friday.',
  'We agreed to ship reporting first and invoicing later.',
];

const fake: FakeScript = insightsFakeScript({ NOTE_TAKER_FAKE_LLM_DELAY_MS: '0' });

function setup(options: { sourceLang?: string; turnLang?: string; script?: FakeScript } = {}) {
  const store = new Store(':memory:');
  store.createMeeting({ id: M, title: 'Test', scenario: 'online', startedAt: 1_000, sourceLang: options.sourceLang ?? 'en', preferredLang: ZH });
  store.ensureSpeaker(M, { speakerKey: SARAH, displayName: 'Sarah', isSelf: false, ordinal: 1 });
  store.insertTurn({ id: 't1', meetingId: M, speakerKey: SARAH, sourceLang: options.turnLang ?? 'en', startMs: 0, endMs: null, displayLang: 'source' });
  let n = 0;
  const say = (text: string): void => {
    n++;
    store.insertUtterance({ id: `u${n}`, turnId: 't1', startMs: n * 1000, endMs: n * 1000 + 900, text });
  };
  SENTENCES.forEach(say);
  const events: AppEvent[] = [];
  const llm = new FakeLlmClient(options.script ?? fake);
  const settings = { ...DEFAULT_SETTINGS };
  let now = 100_000;
  const service = new InsightsService({ store, llm, broadcast: (e) => events.push(e), getSettings: () => settings, now: () => ++now, clock: () => now });
  const of = <T extends AppEvent['type']>(type: T): AppEventOf<T>[] => events.filter((e): e is AppEventOf<T> => e.type === type);
  const stored = (lang: LangCode): KeyPointsState | null => store.getKeyPoints(M, lang)?.state ?? null;
  const renderRequests = (): string[] => llm.requests.filter((r) => r.messages[0]!.content.includes('<notes ')).map((r) => r.messages[0]!.content);
  return { store, events, llm, settings, service, of, stored, say, renderRequests };
}

const services: InsightsService[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.dispose();
});
function ready(options: Parameters<typeof setup>[0] = {}) {
  const t = setup(options);
  services.push(t.service);
  return t;
}

describe('InsightsService: key points in the meeting\'s language (M4)', () => {
  it('offers the switch only when the meeting was held in another language than the reader\'s', async () => {
    const english = ready();
    await english.service.refresh(M);
    expect(english.service.snapshot(M)).toMatchObject({ lang: ZH, meetingLang: 'en', view: 'preferred' });

    // `zh` and `zh-Hans` are one language to the reader: nothing to switch to.
    const chinese = ready({ sourceLang: 'zh', turnLang: 'zh' });
    await chinese.service.refresh(M);
    expect(chinese.service.snapshot(M)).toMatchObject({ meetingLang: null });
    expect(chinese.service.setKeyPointsView(M, 1, 'meeting')).toBeNull();
    await chinese.service.idle();
    expect(chinese.renderRequests()).toEqual([]);

    // Detected languages: the one most sentences are in.
    const auto = ready({ sourceLang: 'auto', turnLang: 'en-US' });
    expect(auto.service.meetingLanguage(M)).toBe('en-US');
    auto.settings.preferredLang = 'en';
    expect(auto.service.meetingLanguage(M)).toBeNull();
  });

  it('makes nothing in the meeting\'s language until a window asks for it; then translates the same items once and caches them', async () => {
    const t = ready();
    t.service.openKeyPoints(M, 1);
    await t.service.refresh(M);
    expect(t.renderRequests()).toEqual([]);
    expect(t.stored('en')).toBeNull();
    const primary = t.stored(ZH)!;

    expect(t.service.setKeyPointsView(M, 1, 'meeting')).toBeNull(); // nothing stored yet; it arrives as an event
    await t.service.idle();
    expect(t.renderRequests()).toHaveLength(1);
    expect(t.llm.requests.at(-1)).toMatchObject({ model: TRANSLATION_MODEL, system: renderingSystemPrompt(ZH, 'en'), reasoning: 'none' });
    // Sarah has a name, so nothing needs mapping; an unnamed speaker would be listed (see the prompt test).
    expect(t.renderRequests()[0]).not.toContain('<names>');
    // The meeting's own sentences go along, so its own words are used.
    expect(t.renderRequests()[0]).toContain(`    said: ${SENTENCES[0]}`);

    const rendered = t.stored('en')!;
    const flat = (s: KeyPointsState) => [...Object.values(s.speakers).flatMap((v) => v.points), ...s.decisions, ...s.actionItems];
    expect(flat(rendered).map((i) => [i.id, i.sourceUtteranceIds])).toEqual(flat(primary).map((i) => [i.id, i.sourceUtteranceIds]));
    expect(flat(rendered).every((i) => i.text.startsWith('⟦en⟧ ⟦zh-Hans⟧ '))).toBe(true);
    expect(rendered.cursor).toEqual(primary.cursor);
    expect(JSON.stringify(t.stored(ZH))).toBe(JSON.stringify(primary)); // the reader's own key points are untouched

    const updated = t.of('keypoints.updated').filter((e) => e.view === 'meeting');
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({ lang: 'en', state: rendered });
    expect(t.of('keypoints.status').filter((e) => e.view === 'meeting').map((e) => e.state)).toEqual(['updating', 'idle']);

    // Asking again, from this window or another: stored, no request.
    expect(t.service.setKeyPointsView(M, 1, 'preferred')).toMatchObject({ lang: ZH, view: 'preferred' });
    expect(t.service.setKeyPointsView(M, 2, 'meeting')).toMatchObject({ lang: 'en', view: 'meeting', state: rendered, meetingLang: 'en', behind: 0 });
    await t.service.idle();
    expect(t.renderRequests()).toHaveLength(1);
  });

  it('keeps the rendering in step while it is shown: only the new items are translated, and none when nobody shows it', async () => {
    const t = ready();
    t.service.onEvent(session('listening'));
    t.service.openKeyPoints(M, 1);
    t.service.setKeyPointsView(M, 1, 'meeting');
    await t.service.idle();
    const before = t.stored('en')!;
    expect(t.renderRequests()).toHaveLength(1);

    t.say('The board review is in the second week of April, so we cannot slip any further than that.');
    await t.service.refresh(M);
    await t.service.idle();
    expect(t.renderRequests()).toHaveLength(2);
    const lines = t.renderRequests()[1]!.split('\n').filter((l) => /^\[\d+\]/.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('The board review');
    const after = t.stored('en')!;
    expect(after.speakers[SARAH]!.points.slice(0, before.speakers[SARAH]!.points.length)).toEqual(before.speakers[SARAH]!.points);
    expect(after.cursor).toEqual(t.stored(ZH)!.cursor);

    // Back to the reader's language: the next update translates nothing.
    t.service.setKeyPointsView(M, 1, 'preferred');
    t.say('Sales has already told two customers that invoicing is part of the launch date.');
    await t.service.refresh(M);
    await t.service.idle();
    expect(t.renderRequests()).toHaveLength(2);
    expect(t.service.snapshot(M, 'meeting')!.behind).toBe(1);
    // Showing it again catches up with just that item; closing the panel ends it.
    t.service.setKeyPointsView(M, 1, 'meeting');
    await t.service.idle();
    expect(t.renderRequests()).toHaveLength(3);
    expect(t.renderRequests()[2]!.split('\n').filter((l) => /^\[\d+\]/.test(l))).toHaveLength(1);
    t.service.closeKeyPoints(M, 1);
    t.say('And the vendor asked for another two weeks to review the data retention clause.');
    await t.service.refresh(M);
    await t.service.idle();
    expect(t.renderRequests()).toHaveLength(3);
  });

  it('a failed translation leaves both stored states alone and says so only to the windows showing that view', async () => {
    let fail = false;
    const t = ready({ script: (req, i) => (fail && req.messages[0]!.content.includes('<notes ') ? { error: new LlmFailure('overloaded') } : fake(req, i)) });
    t.service.openKeyPoints(M, 1);
    await t.service.refresh(M);
    fail = true;
    t.service.setKeyPointsView(M, 1, 'meeting');
    await t.service.idle();
    expect(t.of('keypoints.failed')).toEqual([{ type: 'keypoints.failed', meetingId: M, lang: 'en', error: { code: 'overloaded', message: expect.any(String) }, view: 'meeting' }]);
    expect(t.stored('en')).toBeNull();
    fail = false;
    t.service.setKeyPointsView(M, 1, 'meeting');
    await t.service.idle();
    expect(t.stored('en')).not.toBeNull();
  });

  it('an answer with lines missing shows those items as written and asks for them again next time; one with no line at all is a failure', async () => {
    let mode: 'half' | 'none' | 'ok' = 'half';
    const t = ready({
      script: (req, i) => {
        const user = req.messages[0]!.content;
        if (!user.includes('<notes ') || mode === 'ok') return fake(req, i);
        return { chunks: [mode === 'half' ? '[1] Only the first' : 'I cannot do that.'] };
      },
    });
    t.service.openKeyPoints(M, 1);
    await t.service.refresh(M);
    const items = Object.values(t.stored(ZH)!.speakers).flatMap((v) => v.points).length + t.stored(ZH)!.decisions.length + t.stored(ZH)!.actionItems.length;
    expect(items).toBeGreaterThan(1);
    t.service.setKeyPointsView(M, 1, 'meeting');
    await t.service.idle();
    expect(Object.keys(t.stored('en')!.rendering!.of)).toHaveLength(1);
    mode = 'none';
    t.service.setKeyPointsView(M, 1, 'meeting');
    await t.service.idle();
    expect(t.of('keypoints.failed').map((e) => [e.view, e.error.code])).toEqual([['meeting', 'bad-output']]);
    mode = 'ok';
    t.service.setKeyPointsView(M, 1, 'meeting');
    await t.service.idle();
    expect(Object.keys(t.stored('en')!.rendering!.of)).toHaveLength(items);
    // Only the missing ones were asked for the last time.
    expect(t.renderRequests().at(-1)!.split('\n').filter((l) => /^\[\d+\]/.test(l))).toHaveLength(items - 1);
  });

  it('the summarizer never runs in the second language: one summary, one translation', async () => {
    const t = ready();
    t.service.onEvent(session('listening'));
    t.service.openKeyPoints(M, 1);
    t.service.setKeyPointsView(M, 1, 'meeting');
    await t.service.idle();
    t.service.onEvent(session('idle', null));
    await t.service.idle();
    const summaries = t.llm.requests.filter((r) => r.messages[0]!.content.includes('<new_transcript'));
    expect(summaries.every((r) => r.messages[0]!.content.includes(`write_in="${ZH}"`))).toBe(true);
    expect(fakeKeyPointsAnswer(summaries[0]!.messages[0]!.content)).toContain(ZH);
    expect(t.store.listKeyPoints(M).map((r) => r.lang).sort()).toEqual(['en', ZH]);
    expect(emptyKeyPoints().rendering).toBeUndefined();
  });
});
