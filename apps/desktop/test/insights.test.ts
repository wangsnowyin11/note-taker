import { afterEach, describe, expect, it } from 'vitest';
import type { AppEvent, AppEventOf, KeyPointsState, LangCode, SessionSnapshot } from '@shared/index';
import { DEFAULT_SETTINGS, IDLE_SESSION } from '@shared/index';
import { buildCatchUpPrompt, catchUpSystemPrompt, parseCatchUp } from '../src/main/insights/catchUp';
import { CATCH_UP, INSIGHTS_MODEL, KEY_POINTS } from '../src/main/insights/config';
import { fakeCatchUpAnswer, fakeKeyPointsAnswer, insightsFakeScript } from '../src/main/insights/devFake';
import { InsightsService, lastWords, takeWords } from '../src/main/insights/insightsService';
import { buildKeyPointsRequest, keyPointsSystemPrompt, parseKeyPointsPatch } from '../src/main/insights/keyPointsPrompt';
import { applyKeyPointsPatch, emptyKeyPoints, itemIds, readKeyPoints, type KeyPointsPatch } from '../src/main/insights/keyPointsState';
import type { InsightsLatencyEntry } from '../src/main/insights/latencyLog';
import { wordUnits } from '../src/main/insights/text';
import { FakeLlmClient, type FakeScript } from '../src/main/llm/fakeClient';
import { LlmFailure } from '../src/main/llm/types';
import { Store, type TranscriptLine } from '../src/main/store';

const M = 'm1';
const ZH = 'zh-Hans';
const SARAH = 'ch1:0';
const S2 = 'ch1:1';
const ME = 'ch0:_';

type TurnSpec = { id: string; speaker?: string; lang?: LangCode; say: string[] };

/** A store with one meeting and three speakers. Utterance ids are `<turn>-<n>`; one sentence per second. */
function seed(store: Store, turns: TurnSpec[], meetingId = M): void {
  store.createMeeting({ id: meetingId, title: 'Test', scenario: 'online', startedAt: 1_000, sourceLang: 'en', preferredLang: ZH });
  store.ensureSpeaker(meetingId, { speakerKey: SARAH, displayName: 'Sarah', isSelf: false, ordinal: 1 });
  store.ensureSpeaker(meetingId, { speakerKey: S2, displayName: null, isSelf: false, ordinal: 2 });
  store.ensureSpeaker(meetingId, { speakerKey: ME, displayName: null, isSelf: true, ordinal: 0 });
  say(store, turns, meetingId);
}

let clockMs = 0;
function say(store: Store, turns: TurnSpec[], meetingId = M): void {
  for (const turn of turns) {
    if (!store.getTurn(turn.id)) {
      store.insertTurn({ id: turn.id, meetingId, speakerKey: turn.speaker ?? SARAH, sourceLang: turn.lang ?? 'en', startMs: clockMs, endMs: null, displayLang: 'source' });
    }
    const already = store.listTurnUtterances(turn.id).length;
    turn.say.forEach((text, i) => {
      store.insertUtterance({ id: `${turn.id}-${already + i + 1}`, turnId: turn.id, startMs: clockMs, endMs: clockMs + 900, text });
      clockMs += 1_000;
    });
  }
}

const LONG = 'We need to move the launch of the billing dashboard to the second quarter because the vendor contract is not signed.';
const TURNS: TurnSpec[] = [
  { id: 't1', say: ['Okay, let us get started.', LONG] },
  { id: 't2', speaker: S2, say: ['I will send the revised contract to legal by Friday.'] },
  { id: 't3', speaker: ME, say: ['We agreed to ship reporting first and invoicing later.'] },
];

const session = (status: SessionSnapshot['status'], meetingId: string | null = M): AppEvent => ({
  type: 'session.state',
  session: { ...IDLE_SESSION, status, mode: status === 'idle' ? null : 'live', meetingId, scenario: 'online', sourceLang: 'en', startedAt: 1 },
});

/** An answer in the key-points format, given what the request showed. */
const fakeAnswers: FakeScript = (req) => {
  const user = req.messages[0]!.content;
  return { chunks: [user.includes('<recent_transcript') ? fakeCatchUpAnswer(user) : fakeKeyPointsAnswer(user)] };
};

function setup(turns: TurnSpec[] = TURNS, script: FakeScript = fakeAnswers) {
  clockMs = 0;
  const store = new Store(':memory:');
  seed(store, turns);
  const events: AppEvent[] = [];
  const latency: InsightsLatencyEntry[] = [];
  const llm = new FakeLlmClient(script);
  const settings = { ...DEFAULT_SETTINGS };
  let now = 100_000;
  const time = { advance: (ms: number) => (now += ms) };
  let ids = 0;
  const service = new InsightsService({
    store,
    llm,
    broadcast: (event) => events.push(event),
    getSettings: () => settings,
    latency: { record: (entry) => latency.push(entry) },
    now: () => now,
    clock: () => now,
    newId: () => `c${++ids}`,
  });
  const of = <T extends AppEvent['type']>(type: T): AppEventOf<T>[] => events.filter((e): e is AppEventOf<T> => e.type === type);
  const stored = (lang: LangCode = ZH): KeyPointsState | null => store.getKeyPoints(M, lang)?.state ?? null;
  /** Finalizes sentences in the running meeting: store first, then the event, as the session controller does. */
  const speak = (turn: TurnSpec): void => {
    const before = store.listTurnUtterances(turn.id).length;
    say(store, [turn]);
    const speakerKey = turn.speaker ?? SARAH;
    service.onEvent({
      type: 'turn.started',
      meetingId: M,
      turn: { id: turn.id, meetingId: M, speakerKey, sourceLang: turn.lang ?? 'en', startMs: 0, endMs: null, displayLang: 'source' },
      speaker: { speakerKey, displayName: null, isSelf: false, ordinal: 1 },
    });
    for (const utterance of store.listTurnUtterances(turn.id).slice(before)) service.onEvent({ type: 'utterance.final', meetingId: M, turnId: turn.id, utterance });
  };
  return { store, events, latency, llm, settings, service, of, stored, speak, time };
}

const services: InsightsService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
});
function live(turns: TurnSpec[] = TURNS, script: FakeScript = fakeAnswers) {
  const t = setup(turns, script);
  services.push(t.service);
  t.service.onEvent(session('listening'));
  return t;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ pure parts */

describe('key-points state: the patch is the only way it changes', () => {
  const base = (): KeyPointsState =>
    applyKeyPointsPatch(
      emptyKeyPoints(),
      {
        add: [
          { type: 'point', speaker: SARAH, text: 'A', sources: ['u1'] },
          { type: 'point', speaker: SARAH, text: 'B', sources: ['u2'] },
          { type: 'point', speaker: S2, text: 'C', sources: ['u3'] },
          { type: 'decision', text: 'D', sources: ['u4'] },
          { type: 'action', owner: S2, text: 'E', due: 'Friday', sources: ['u5'] },
        ],
        update: [],
        remove: [],
      },
      5,
    );

  it('gives every new item an id of its own and appends it to its list', () => {
    const state = base();
    expect(state.speakers[SARAH]!.points.map((p) => [p.id, p.text])).toEqual([['p1', 'A'], ['p2', 'B']]);
    expect(state.speakers[S2]!.points.map((p) => p.id)).toEqual(['p3']);
    expect(state.decisions).toEqual([{ id: 'd4', text: 'D', sourceUtteranceIds: ['u4'] }]);
    expect(state.actionItems).toEqual([{ id: 'a5', owner: S2, text: 'E', due: 'Friday', sourceUtteranceIds: ['u5'] }]);
    expect(state.cursor).toEqual({ through: 5, seq: 5 });
  });

  it('leaves untouched items exactly as they were: same id, same text, same place', () => {
    const before = base();
    const after = applyKeyPointsPatch(
      before,
      { add: [{ type: 'point', speaker: SARAH, text: 'F', sources: ['u6'] }], update: [{ id: 'p2', text: 'B2', sources: ['u7'] }], remove: ['p3'] },
      9,
    );
    expect(after.speakers[SARAH]!.points).toEqual([
      before.speakers[SARAH]!.points[0],
      { id: 'p2', text: 'B2', sourceUtteranceIds: ['u2', 'u7'] },
      { id: 'p6', text: 'F', sourceUtteranceIds: ['u6'] },
    ]);
    // A speaker whose only point was removed has no section left; the rest is as before.
    expect(Object.keys(after.speakers)).toEqual([SARAH]);
    expect(after.decisions).toEqual(before.decisions);
    expect(after.actionItems).toEqual(before.actionItems);
    expect(after.cursor).toEqual({ through: 9, seq: 6 });
    // The input was not modified.
    expect(before.speakers[SARAH]!.points).toHaveLength(2);
  });

  it('never reuses an id, also after the newest item was removed', () => {
    const removed = applyKeyPointsPatch(base(), { add: [], update: [], remove: ['a5'] }, 6);
    const again = applyKeyPointsPatch(removed, { add: [{ type: 'action', owner: null, text: 'G', due: null, sources: [] }], update: [], remove: [] }, 7);
    expect(again.actionItems.map((a) => a.id)).toEqual(['a6']);
  });

  it('ignores ops that name nothing, a duplicate text, and a removal of an item that is also reworded', () => {
    const before = base();
    const after = applyKeyPointsPatch(
      before,
      {
        add: [{ type: 'point', speaker: SARAH, text: ' B ', sources: [] }, { type: 'decision', text: 'D', sources: [] }],
        update: [{ id: 'nope', text: 'x', sources: [] }, { id: 'p1', text: 'A!', sources: [] }, { id: 'a5', text: 'E', sources: [], owner: null, due: null }],
        remove: ['p1', 'ghost'],
      },
      6,
    );
    expect(after.speakers[SARAH]!.points.map((p) => p.text)).toEqual(['A!', 'B']);
    expect(after.decisions).toHaveLength(1);
    expect(after.actionItems[0]).toMatchObject({ id: 'a5', owner: null, due: null });
    expect(itemIds(after)).toEqual(itemIds(before));
  });

  it('keeps the newest source sentences when an item collects more than fit, and never moves the cursor back', () => {
    let state = base();
    for (let i = 0; i < 8; i++) state = applyKeyPointsPatch(state, { add: [], update: [{ id: 'p1', text: 'A', sources: [`n${i}`] }], remove: [] }, 3);
    expect(state.speakers[SARAH]!.points[0]!.sourceUtteranceIds).toEqual(['n2', 'n3', 'n4', 'n5', 'n6', 'n7']);
    expect(state.cursor!.through).toBe(5);
  });

  it('reads a damaged stored state without throwing, keeping what is well formed', () => {
    expect(readKeyPoints(null)).toEqual(emptyKeyPoints());
    expect(readKeyPoints('{}')).toEqual(emptyKeyPoints());
    const read = readKeyPoints({
      speakers: { [SARAH]: { points: [{ id: 'p1', text: 'ok', sourceUtteranceIds: ['u1'] }, { id: 2, text: 'bad id' }, { id: 'p3', text: '  ' }] }, [S2]: { points: 'no' } },
      decisions: [{ id: 'd1', text: 'D' }, null],
      actionItems: [{ id: 'a1', text: 'E', owner: 7, due: '' }],
      cursor: { through: 12, seq: 'x' },
    });
    expect(read).toEqual({
      speakers: { [SARAH]: { points: [{ id: 'p1', text: 'ok', sourceUtteranceIds: ['u1'] }] } },
      decisions: [{ id: 'd1', text: 'D', sourceUtteranceIds: [] }],
      actionItems: [{ id: 'a1', text: 'E', owner: null, due: null, sourceUtteranceIds: [] }],
    });
    // A state stored without a cursor still never hands out a used id.
    expect(applyKeyPointsPatch(read, { add: [{ type: 'decision', text: 'new', sources: [] }], update: [], remove: [] }, 1).decisions[1]!.id).toBe('d2');
  });
});

describe('key-points prompt and answer', () => {
  const lines = (store: Store): TranscriptLine[] => store.listTranscriptSince(M, 0);
  const request = () => {
    const t = setup();
    const state = applyKeyPointsPatch(emptyKeyPoints(), { add: [{ type: 'point', speaker: SARAH, text: '旧要点 <x>', sources: [] }, { type: 'action', owner: ME, text: '任务', due: null, sources: [] }], update: [], remove: [] }, 0);
    return { t, state, req: buildKeyPointsRequest({ state, lines: lines(t.store), speakers: t.store.listSpeakers(M), lang: ZH }) };
  };

  it('sends labels and line numbers, never speaker keys or utterance ids; the reader comes first', () => {
    const { req } = request();
    expect(req.user).toContain('S1: Me (the reader)\nS2: Sarah\nS3: Speaker 2');
    expect(req.user).toContain(`[2] S2 (en): ${LONG}`);
    expect(req.user).toContain('[4] S1 (en): We agreed to ship reporting first and invoicing later.');
    expect(req.user).toContain(`<new_transcript write_in="${ZH}">`);
    expect(req.user).not.toMatch(/ch\d:|t1-1/);
    expect(req.utteranceIds).toEqual(['t1-1', 't1-2', 't2-1', 't3-1']);
    expect([...req.speakerOf]).toEqual([['S1', ME], ['S2', SARAH], ['S3', S2]]);
    // The state so far goes in as JSON, with ids, without sources; text cannot close the tag.
    const json = JSON.parse(/<key_points>\n(.*)\n<\/key_points>/.exec(req.user)![1]!) as { speakers: Record<string, unknown>; actions: unknown[] };
    expect(json.speakers).toEqual({ S2: [{ id: 'p1', text: '旧要点 <x>' }] });
    expect(json.actions).toEqual([{ id: 'a2', owner: 'S1', text: '任务', due: null }]);
    expect(req.user).not.toContain('<x>');
  });

  it('the system prompt depends only on the language, names it, and never assumes the spoken language', () => {
    expect(keyPointsSystemPrompt(ZH)).toBe(keyPointsSystemPrompt(ZH));
    expect(keyPointsSystemPrompt(ZH)).toContain('Simplified Chinese (zh-Hans)');
    expect(keyPointsSystemPrompt('ja')).toContain('Japanese (ja)');
    expect(keyPointsSystemPrompt('ja')).not.toMatch(/English/);
    expect(catchUpSystemPrompt('ja')).not.toMatch(/English/);
  });

  it('maps a good answer back to speaker keys and utterance ids', () => {
    const { req, state } = request();
    const parsed = parseKeyPointsPatch(
      '```json\n{"add":[{"type":"point","speaker":"S2","text":" 发布推迟到第二季度 ","src":[2,2,9]},{"type":"action","owner":"S3","text":"把合同发给法务","due":"周五","src":[3]},{"type":"decision","text":"先上线报表","src":[4]}],"update":[{"id":"a2","text":"新任务","owner":"S2","due":null,"src":[1]}],"remove":["p1"]}\n```',
      req,
      state,
    );
    expect(parsed).toEqual({
      ok: true,
      dropped: 0,
      patch: {
        add: [
          { type: 'point', speaker: SARAH, text: '发布推迟到第二季度', sources: ['t1-2'] },
          { type: 'action', owner: S2, text: '把合同发给法务', due: '周五', sources: ['t2-1'] },
          { type: 'decision', text: '先上线报表', sources: ['t3-1'] },
        ],
        update: [{ id: 'a2', text: '新任务', sources: ['t1-1'], owner: SARAH, due: null }],
        remove: ['p1'],
      },
    });
  });

  it('drops malformed entries and uses the rest', () => {
    const { req, state } = request();
    const parsed = parseKeyPointsPatch(
      JSON.stringify({
        add: [
          { type: 'point', speaker: 'S9', text: 'unknown speaker' },
          { type: 'point', speaker: 'S2', text: '' },
          { type: 'note', text: 'unknown type' },
          { type: 'point', speaker: 'S2', text: 'x'.repeat(KEY_POINTS.maxItemChars + 1) },
          'nonsense',
          { type: 'action', owner: 'someone', text: '没有负责人', due: 'null', src: 'no' },
        ],
        update: [{ id: 'p9', text: 'unknown id' }, { id: 'p1', text: '改写' }, { id: 'p1', text: 'twice' }],
        remove: ['p9', 3],
      }),
      req,
      state,
    );
    expect(parsed).toMatchObject({ ok: true, dropped: 9 });
    if (!parsed.ok) return;
    expect(parsed.patch.add).toEqual([{ type: 'action', owner: null, text: '没有负责人', due: null, sources: [] }]);
    expect(parsed.patch.update).toEqual([{ id: 'p1', text: '改写', sources: [] }]);
    expect(parsed.patch.remove).toEqual([]);
  });

  it('finds the object in an answer with a preamble, a remark after it, or a second attempt', () => {
    const { req, state } = request();
    const good = '{"add":[{"type":"decision","text":"先上线报表 {v2}","src":[4]}],"update":[],"remove":[]}';
    for (const answer of [`Here it is:\n${good}`, `${good}\n(I left out the greeting {as asked}.)`, `${good}\n${good}`, '```json\n' + good + '\n```']) {
      const parsed = parseKeyPointsPatch(answer, req, state);
      expect(parsed.ok && parsed.patch.add, answer).toEqual([{ type: 'decision', text: '先上线报表 {v2}', sources: ['t3-1'] }]);
    }
    // What was wrong is said without quoting the answer.
    const broken = parseKeyPointsPatch('{"add":[{"type":"decision","text":"所谓"冲刺目标"","src":[4]}]}', req, state);
    expect(broken).toEqual({ ok: false, reason: 'invalid JSON (object from character 0 to 56 of 57)' });
  });

  it('accepts "nothing new", and rejects what is not the object asked for', () => {
    const { req, state } = request();
    expect(parseKeyPointsPatch('{"add":[],"update":[],"remove":[]}', req, state)).toEqual({ ok: true, dropped: 0, patch: { add: [], update: [], remove: [] } });
    expect(parseKeyPointsPatch('{"add":[]}', req, state)).toMatchObject({ ok: true });
    for (const bad of ['', 'Here are the key points.', '[1,2]', '{"points":[]}', '{"add":{}}', '{"add":[{"type":"point"', '{"add":[{"type":"point","speaker":"S9","text":"x"}]}']) {
      expect(parseKeyPointsPatch(bad, req, state).ok, bad).toBe(false);
    }
  });

  it('shows Chinese summaries with full-width punctuation whatever the model wrote, and leaves numbers, names and other languages alone', () => {
    const { req, state } = request();
    const answer = '{"add":[{"type":"point","speaker":"S2","text":"担心4月第二周的董事会评审:若全部推迟,届时没有功能上线","src":[2]},{"type":"action","owner":"S3","text":"p99 从 400 ms 降到 120 ms, 见 config.yaml","due":"周五,下班前","src":[3]}]}';
    const zh = parseKeyPointsPatch(answer, req, state, ZH);
    expect(zh.ok && zh.patch.add.map((op) => op.text)).toEqual(['担心4月第二周的董事会评审：若全部推迟，届时没有功能上线', 'p99 从 400 ms 降到 120 ms，见 config.yaml']);
    expect(zh.ok && zh.patch.add[1]).toMatchObject({ due: '周五，下班前' });
    const en = parseKeyPointsPatch(answer, req, state, 'en');
    expect(en.ok && en.patch.add[0]!.text).toContain('评审:若');

    const ids = ['u1', 'u2'];
    expect(parseCatchUp('- 已决定:报表3月20日上线,开票推迟 [1]\n- Speaker 2 周三前跟进法务,并', ids, false, ZH).map((b) => b.text)).toEqual(['已决定：报表3月20日上线，开票推迟', 'Speaker 2 周三前跟进法务，并']);
    // A mark at the very end of the bullet being written waits for what follows.
    expect(parseCatchUp('- 已决定:报表上线,', ids, false, ZH)[0]!.text).toBe('已决定：报表上线');
    expect(parseCatchUp('- 已决定:报表上线,开票推迟。', ids, true, ZH)[0]!.text).toBe('已决定：报表上线，开票推迟。');
  });

  it('counts words in any script', () => {
    expect(wordUnits('We need to move the launch.')).toBe(6);
    expect(wordUnits('我们需要把发布推迟到第二季度')).toBe(9);
    expect(wordUnits('Kestrel 迁移完成了 60%')).toBe(5);
    expect(wordUnits(' ... ')).toBe(0);
  });

  it('cuts a backlog into requests by words, and a catch-up window to its last words', () => {
    const t = setup([{ id: 't1', say: ['one two three', 'four five six', 'seven eight nine'] }]);
    const all = t.store.listTranscriptSince(M, 0);
    expect(takeWords(all, 6).map((l) => l.id)).toEqual(['t1-1', 't1-2']);
    expect(takeWords(all, 1).map((l) => l.id)).toEqual(['t1-1']);
    expect(lastWords(all, 6).map((l) => l.id)).toEqual(['t1-2', 't1-3']);
    expect(lastWords(all, 1).map((l) => l.id)).toEqual(['t1-3']);
    expect(lastWords([], 5)).toEqual([]);
  });
});

describe('catch-up answer parser', () => {
  const ids = ['u1', 'u2', 'u3', 'u4', 'u5'];

  it('reads bullets with their source lines, in any of the bracket and separator spellings', () => {
    expect(parseCatchUp('- 第一点 [1]\n- 第二点 [2,3]\n• 第三点［4、5］\n3. 第四点 [1-3]\n', ids, true)).toEqual([
      { text: '第一点', sourceUtteranceIds: ['u1'] },
      { text: '第二点', sourceUtteranceIds: ['u2', 'u3'] },
      { text: '第三点', sourceUtteranceIds: ['u4', 'u5'] },
      { text: '第四点', sourceUtteranceIds: ['u1', 'u2', 'u3'] },
    ]);
  });

  it('never shows a reference that is still being written, for every cut of the stream', () => {
    const full = '- Sarah 想把发布推迟到第二季度 [1,2]\n- 合同月底前签不了 [3]\n- 我提议拆分发布 [4]';
    let previous = '';
    for (let cut = 1; cut <= full.length; cut++) {
      const bullets = parseCatchUp(full.slice(0, cut), ids, false);
      const shown = bullets.map((b) => b.text).join('\n');
      expect(shown, `cut ${cut}`).not.toMatch(/[[\]\d,]$/m);
      // Text only ever grows: what was shown is never taken back.
      expect(shown.startsWith(previous) || previous.startsWith(shown), `cut ${cut}`).toBe(true);
      if (shown.length > previous.length) previous = shown;
    }
    expect(parseCatchUp(full, ids, true)).toHaveLength(3);
  });

  it('ignores a preamble, joins a wrapped line, drops unknown line numbers, and stops at five bullets', () => {
    expect(parseCatchUp('Here is the summary:\n\n- 第一点 [9]\n  接着说 [2]\n- b\n- c\n- d\n- e\n- f', ids, true)).toEqual([
      { text: '第一点 接着说', sourceUtteranceIds: ['u2'] },
      { text: 'b', sourceUtteranceIds: [] },
      { text: 'c', sourceUtteranceIds: [] },
      { text: 'd', sourceUtteranceIds: [] },
      { text: 'e', sourceUtteranceIds: [] },
    ]);
    expect(CATCH_UP.maxBullets).toBe(5);
  });

  it('takes the lines of a finished answer without any marker as the bullets, and nothing from an unfinished one', () => {
    expect(parseCatchUp('第一点 [1]\n第二点 [2]', ids, false)).toEqual([]);
    expect(parseCatchUp('第一点 [1]\n第二点 [2]', ids, true).map((b) => b.text)).toEqual(['第一点', '第二点']);
    expect(parseCatchUp('', ids, true)).toEqual([]);
  });

  it('builds a prompt with numbered lines, unfinished speech marked as such, and the key points as background', () => {
    const t = setup();
    const state = applyKeyPointsPatch(emptyKeyPoints(), { add: [{ type: 'decision', text: '先上线报表', sources: [] }], update: [], remove: [] }, 0);
    const prompt = buildCatchUpPrompt({
      lines: t.store.listTranscriptFrom(M, 1_500),
      partials: [{ speakerKey: S2, sourceLang: 'en', text: 'and one more' }],
      speakers: t.store.listSpeakers(M),
      keyPoints: state,
      lang: ZH,
      minutes: 2,
    });
    expect(prompt.utteranceIds).toEqual(['t1-2', 't2-1', 't3-1']);
    expect(prompt.user).toContain('<background>\ndecided: 先上线报表\n</background>');
    expect(prompt.user).toContain(`<recent_transcript minutes="2" write_in="${ZH}">\n[1] S2 (en): ${LONG}`);
    expect(prompt.user).toContain('[-] S3 (en, still speaking): and one more');
    expect(buildCatchUpPrompt({ lines: [], partials: [], speakers: [], keyPoints: null, lang: ZH, minutes: 1 }).user).not.toContain('<background>');
  });
});

/* -------------------------------------------------------------------- service */

describe('InsightsService: when key points are made (the cost rule)', () => {
  it('makes nothing while no panel is open and the background setting is off', async () => {
    const t = live();
    t.time.advance(10 * 60_000);
    t.service.tick();
    t.speak({ id: 't9', say: [Array(300).fill('word').join(' ')] });
    t.service.onEvent(session('idle', null));
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(0);
    expect(t.stored()).toBeNull();
    expect(t.events).toEqual([]);
  });

  it('opening the panel mid-meeting summarizes what was said so far, once, in the preferred language', async () => {
    const t = live();
    expect(t.service.openKeyPoints(M, 1)).toBeNull();
    await t.service.idle();

    expect(t.llm.requests).toHaveLength(1);
    expect(t.llm.requests[0]).toMatchObject({ model: INSIGHTS_MODEL, system: keyPointsSystemPrompt(ZH), reasoning: 'none' });
    expect(t.of('keypoints.status').map((e) => e.state)).toEqual(['updating', 'idle']);
    const [updated] = t.of('keypoints.updated');
    expect(updated).toMatchObject({ meetingId: M, lang: ZH, updatedAt: 100_000 });
    expect(updated!.state.speakers[SARAH]!.points).toEqual([{ id: 'p1', text: `⟦${ZH}⟧ ${LONG}`, sourceUtteranceIds: ['t1-2'] }]);
    expect(updated!.state.actionItems).toEqual([
      { id: 'a2', owner: S2, text: `⟦${ZH}⟧ I will send the revised contract to legal by Friday.`, due: null, sourceUtteranceIds: ['t2-1'] },
    ]);
    expect(updated!.state.decisions.map((d) => d.id)).toEqual(['d3']);
    // Stored exactly as broadcast, and the snapshot a window gets says it is up to date.
    expect(t.stored()).toEqual(updated!.state);
    expect(t.service.openKeyPoints(M, 2)).toMatchObject({ lang: ZH, behind: 0, updatedAt: 100_000 });
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1);
  });

  it('is incremental: the next update sends the state so far and only the new sentences, and old ids stay', async () => {
    const t = live();
    t.service.openKeyPoints(M, 1);
    await t.service.idle();
    const first = t.stored()!;

    t.speak({ id: 't4', speaker: S2, say: ['The legal review of the data retention clause will take two more weeks at least.'] });
    t.time.advance(KEY_POINTS.intervalMs - 1);
    t.service.tick();
    expect(t.llm.requests).toHaveLength(1); // not due yet
    t.time.advance(1);
    t.service.tick();
    await t.service.idle();

    expect(t.llm.requests).toHaveLength(2);
    const user = t.llm.requests[1]!.messages[0]!.content;
    expect(user).toContain('[1] S3 (en): The legal review of the data retention clause');
    expect(user).not.toContain('[2]');
    expect(/<new_transcript[^>]*>\n([\s\S]*)\n<\/new_transcript>/.exec(user)![1]!.split('\n')).toHaveLength(1);
    expect(user).toContain('"id":"p1"');
    const second = t.stored()!;
    expect(second.speakers[SARAH]).toEqual(first.speakers[SARAH]);
    expect(second.actionItems).toEqual(first.actionItems);
    expect(second.speakers[S2]!.points.map((p) => p.id)).toEqual(['p4']);
    expect(second.cursor!.through).toBeGreaterThan(first.cursor!.through);
  });

  it('a panel opened as the meeting begins asks for nothing yet: the first timed update does, one interval into the session', async () => {
    const t = live([{ id: 't1', say: ['Okay, I think everyone is here, so let us get started.'] }]);
    expect(t.service.openKeyPoints(M, 1)).toBeNull();
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(0);
    t.speak({ id: 't2', speaker: S2, say: ['The main topic today is the launch date for the new billing dashboard.'] });
    t.time.advance(KEY_POINTS.intervalMs - 1);
    t.service.tick();
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(0);
    t.time.advance(1);
    t.service.tick();
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1);
    expect(t.latency[0]).toMatchObject({ reason: 'timer', sentences: 2 });
  });

  it('skips the update when nothing, or next to nothing, was said', async () => {
    const t = live();
    t.service.openKeyPoints(M, 1);
    await t.service.idle();
    const updatedAt = t.store.getKeyPoints(M, ZH)!.updatedAt;

    t.time.advance(5 * KEY_POINTS.intervalMs);
    t.service.tick();
    t.speak({ id: 't4', say: ['Okay.', 'Yes, sure.'] });
    t.time.advance(KEY_POINTS.intervalMs);
    t.service.tick();
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1);
    expect(t.store.getKeyPoints(M, ZH)!.updatedAt).toBe(updatedAt);
    expect(t.of('keypoints.status')).toHaveLength(2);
  });

  it('updates early after about 250 new words, but not more often than the minimum gap', async () => {
    const t = live();
    t.service.openKeyPoints(M, 1);
    await t.service.idle();
    const burst = (id: string): TurnSpec => ({ id, say: Array.from({ length: 13 }, (_, i) => `${id} sentence ${i} ` + Array(18).fill('word').join(' ')) });

    t.time.advance(KEY_POINTS.minGapMs - 1);
    t.speak(burst('t5'));
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1); // 260 words, but too soon after the last update

    t.time.advance(1);
    t.speak({ id: 't6', say: ['One more sentence to cross the line again.'] });
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(2);
    expect(t.llm.requests[1]!.messages[0]!.content).toContain('t5 sentence 12');
  });

  it('never runs two updates of a meeting at once, and makes the final one at Stop after the one in flight', async () => {
    const script: FakeScript = (req) => ({ chunks: [fakeKeyPointsAnswer(req.messages[0]!.content)], firstDelayMs: 30 });
    const t = live(TURNS, script);
    t.service.openKeyPoints(M, 1);
    t.speak({ id: 't4', speaker: S2, say: ['We agreed that the invoicing part follows once the contract is signed.'] });
    t.service.tick();
    t.service.openKeyPoints(M, 2);
    t.service.onEvent(session('stopping'));
    t.service.onEvent(session('idle', null));
    await t.service.idle();

    expect(t.llm.maxActive).toBe(1);
    // The first request read the transcript when it started; whatever it did not cover went into the final one.
    const covered = t.llm.requests.map((r) => /<new_transcript[^>]*>\n([\s\S]*)\n<\/new_transcript>/.exec(r.messages[0]!.content)![1]!.split('\n').length);
    expect(covered.reduce((a, b) => a + b, 0)).toBe(5);
    expect(t.service.snapshot(M)!.behind).toBe(0);
    expect(t.stored()!.decisions).toHaveLength(2);
  });

  it('makes the final update at Stop only when the panel is open or the background setting is on', async () => {
    const closed = live();
    closed.service.onEvent(session('idle', null));
    await closed.service.idle();
    expect(closed.llm.requests).toHaveLength(0);

    const background = live();
    background.settings.keyPointsBackground = true;
    background.time.advance(KEY_POINTS.intervalMs);
    background.service.tick();
    await background.service.idle();
    expect(background.llm.requests).toHaveLength(1);
    background.speak({ id: 't4', say: ['The board review is in the second week of April, so we cannot slip further.'] });
    background.service.onEvent(session('idle', null));
    await background.service.idle();
    expect(background.llm.requests).toHaveLength(2);
    expect(background.service.snapshot(M)!.behind).toBe(0);
  });

  it('switching the background setting on starts summarizing the running meeting', async () => {
    const t = live();
    t.settings.keyPointsBackground = true;
    t.service.settingsChanged();
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1);
  });

  it('a closed panel, or a page that went away, stops the updates', async () => {
    const t = live();
    t.service.openKeyPoints(M, 1);
    t.service.openKeyPoints(M, 2);
    await t.service.idle();
    t.service.closeKeyPoints(M, 1);
    t.service.viewerGone(2);
    t.speak({ id: 't4', say: ['The board review is in the second week of April, so we cannot slip further.'] });
    t.time.advance(10 * KEY_POINTS.intervalMs);
    t.service.tick();
    t.service.onEvent(session('idle', null));
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1);
    // What is stored says how far behind it is, so the panel can offer to update it.
    expect(t.service.snapshot(M)!.behind).toBe(1);
  });

  it('works off a long backlog in several requests, storing and announcing each', async () => {
    const sentence = (i: number): string => `Point number ${i}: ` + Array(196).fill('word').join(' ');
    // One short point per sentence (the sentences themselves are longer than an item may be).
    const brief: FakeScript = (req) => {
      const answer = JSON.parse(fakeKeyPointsAnswer(req.messages[0]!.content)) as { add: { text: string }[] };
      for (const op of answer.add) op.text = op.text.slice(0, 30);
      return { chunks: [JSON.stringify(answer)] };
    };
    const t = live([{ id: 't1', say: Array.from({ length: 40 }, (_, i) => sentence(i)) }], brief);
    t.service.openKeyPoints(M, 1);
    await t.service.idle();
    expect(t.llm.requests.length).toBe(Math.ceil((40 * 199) / KEY_POINTS.maxWordsPerRequest));
    expect(t.of('keypoints.updated')).toHaveLength(t.llm.requests.length);
    expect(t.of('keypoints.status').map((e) => e.state)).toEqual(['updating', 'idle']);
    expect(t.stored()!.speakers[SARAH]!.points).toHaveLength(40);
    expect(new Set(t.stored()!.speakers[SARAH]!.points.map((p) => p.id)).size).toBe(40);
    expect(t.latency).toMatchObject([{ kind: 'key-points', reason: 'open', sentences: 40, requests: t.llm.requests.length, outcome: 'ok' }]);
    expect(JSON.stringify(t.latency)).not.toContain('Point number');
  });

  it('an ended meeting is summarized only on request, and a meeting that is not saved has no key points', async () => {
    const t = setup();
    services.push(t.service);
    expect(t.service.openKeyPoints(M, 1)).toBeNull();
    t.service.tick();
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(0);

    await t.service.refresh(M);
    expect(t.llm.requests).toHaveLength(1);
    expect(t.service.snapshot(M)).toMatchObject({ behind: 0 });
    await t.service.refresh(M); // nothing new: no request
    expect(t.llm.requests).toHaveLength(1);

    expect(t.service.openKeyPoints('unsaved', 1)).toBeNull();
    await expect(t.service.refresh('unsaved')).rejects.toThrow(/not saved/);
    expect(() => t.service.requestCatchUp({ meetingId: 'unsaved' })).toThrow(/not saved/);
  });

  it('writes in the language chosen now; a state in another language is shown until there is one in mine', async () => {
    const t = setup();
    services.push(t.service);
    await t.service.refresh(M);
    t.settings.preferredLang = 'ja';
    expect(t.service.snapshot(M)).toMatchObject({ lang: ZH });
    await t.service.refresh(M);
    expect(t.llm.requests[1]).toMatchObject({ system: keyPointsSystemPrompt('ja') });
    expect(t.llm.requests[1]!.messages[0]!.content).toContain('"speakers":{}'); // starts from nothing in the new language
    expect(t.service.snapshot(M)).toMatchObject({ lang: 'ja', behind: 0 });
    expect(t.stored(ZH)).not.toBeNull();
  });
});

describe('InsightsService: answers that cannot be used never damage what is stored', () => {
  it('asks once more with the bad answer, then uses the good one', async () => {
    let call = 0;
    const t = live(TURNS, (req) => ({ chunks: [call++ === 0 ? 'Sure! Here are the key points:' : fakeKeyPointsAnswer(req.messages[0]!.content)] }));
    t.service.openKeyPoints(M, 1);
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(2);
    expect(t.llm.requests[1]!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(t.llm.requests[1]!.messages[1]!.content).toBe('Sure! Here are the key points:');
    expect(t.of('keypoints.failed')).toEqual([]);
    expect(t.stored()!.speakers[SARAH]!.points).toHaveLength(1);
    expect(t.latency[0]).toMatchObject({ requests: 2, outcome: 'ok' });
  });

  it('gives up after the second bad answer: an error event, the stored state and its cursor untouched, and the same sentences next time', async () => {
    let bad = true;
    const t = live(TURNS, (req) => ({ chunks: [bad ? '{"add":[{"type":"point","speaker":"S9","text":"x"}]}' : fakeKeyPointsAnswer(req.messages[0]!.content)] }));
    // Something is stored already.
    bad = false;
    t.service.openKeyPoints(M, 1);
    await t.service.idle();
    const before = JSON.stringify(t.store.getKeyPoints(M, ZH));
    bad = true;
    t.speak({ id: 't4', say: ['The board review is in the second week of April, so we cannot slip further.'] });
    t.time.advance(KEY_POINTS.intervalMs);
    t.service.tick();
    await t.service.idle();

    expect(t.llm.requests).toHaveLength(3);
    expect(t.of('keypoints.failed')).toEqual([
      { type: 'keypoints.failed', meetingId: M, lang: ZH, error: { code: 'bad-output', message: 'The key points came back in a form the app could not use. Try again.' } },
    ]);
    expect(t.of('keypoints.status').at(-1)!.state).toBe('idle');
    expect(JSON.stringify(t.store.getKeyPoints(M, ZH))).toBe(before);
    expect(t.latency.at(-1)).toMatchObject({ outcome: 'bad-output', requests: 2 });

    // "Try again" covers the same sentence.
    bad = false;
    await t.service.refresh(M);
    expect(t.llm.requests[3]!.messages[0]!.content).toContain('The board review');
    expect(t.stored()!.speakers[SARAH]!.points).toHaveLength(2);
  });

  it('reports a failed request, keeps trying on the timer for a passing problem, and waits for the user after one that will repeat', async () => {
    let error: LlmFailure | null = new LlmFailure('overloaded');
    const t = live(TURNS, (req) => (error ? { error } : { chunks: [fakeKeyPointsAnswer(req.messages[0]!.content)] }));
    t.service.openKeyPoints(M, 1);
    await t.service.idle();
    expect(t.of('keypoints.failed').map((e) => e.error.code)).toEqual(['overloaded']);
    expect(t.stored()).toBeNull();

    error = new LlmFailure('not-logged-in');
    t.time.advance(KEY_POINTS.intervalMs);
    t.service.tick();
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(2);
    t.time.advance(10 * KEY_POINTS.intervalMs);
    t.service.tick();
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(2); // no hammering while not signed in

    error = null;
    await t.service.refresh(M);
    expect(t.llm.requests).toHaveLength(3);
    expect(t.stored()).not.toBeNull();
  });

  it('says what stopped when the plan limit is reached, in words about this feature', async () => {
    const t = live(TURNS, () => ({ error: new LlmFailure('usage-limit') }));
    t.service.openKeyPoints(M, 1);
    t.service.requestCatchUp({ meetingId: M });
    await t.service.idle();
    await sleep(5);
    expect(t.of('keypoints.failed')[0]!.error.message).toMatch(/^Your Claude plan has reached its usage limit\. Key points update again/);
    expect(t.of('catchup.failed')[0]!.error.message).toMatch(/Catch me up works again/);
    expect(JSON.stringify(t.events)).not.toMatch(/Translation works/);
  });

  it('writes nothing for a meeting that was deleted while the model was working', async () => {
    const t = live(TURNS, (req) => ({ chunks: [fakeKeyPointsAnswer(req.messages[0]!.content)], firstDelayMs: 20 }));
    t.service.openKeyPoints(M, 1);
    t.service.cancelMeeting(M);
    t.store.deleteMeeting(M);
    await t.service.idle();
    expect(t.of('keypoints.updated')).toEqual([]);
    expect(t.of('keypoints.failed')).toEqual([]);
    expect(t.store.listKeyPoints(M)).toEqual([]);
  });
});

describe('InsightsService: catch me up', () => {
  const longMeeting: TurnSpec[] = [{ id: 't0', say: Array.from({ length: 200 }, (_, i) => `Sentence ${i} of the early part.`) }, ...TURNS];

  it('streams bullets over the last two minutes, linked to their sentences, with the panel closed', async () => {
    const t = live(longMeeting, (req) => ({ chunks: fakeCatchUpAnswer(req.messages[0]!.content).match(/[\s\S]{1,11}/g)!, chunkDelayMs: 1 }));
    expect(t.service.requestCatchUp({ meetingId: M })).toEqual({ requestId: 'c1' });
    await sleep(120);

    expect(t.llm.requests).toHaveLength(1);
    expect(t.llm.requests[0]).toMatchObject({ model: INSIGHTS_MODEL, system: catchUpSystemPrompt(ZH), reasoning: 'none' });
    const user = t.llm.requests[0]!.messages[0]!.content;
    // 204 sentences, one per second: the last 120 s hold the last 120 of them (and no earlier one).
    const sent = /<recent_transcript[^>]*>\n([\s\S]*)\n<\/recent_transcript>/.exec(user)![1]!.split('\n');
    expect(sent).toHaveLength(121);
    expect(sent[0]).toContain('Sentence 83 ');
    expect(user).not.toContain('<background>');

    expect(t.of('catchup.started')).toEqual([{ type: 'catchup.started', meetingId: M, requestId: 'c1', lang: ZH, minutes: 2, startedAt: 100_000 }]);
    const deltas = t.of('catchup.delta');
    expect(deltas.length).toBeGreaterThan(4);
    expect(deltas.slice(0, -1).every((d) => !d.done)).toBe(true);
    const last = deltas.at(-1)!;
    expect(last).toMatchObject({ requestId: 'c1', lang: ZH, minutes: 2, done: true });
    expect(last.bullets.map((b) => b.sourceUtteranceIds)).toEqual([['t1-1'], ['t1-2'], ['t2-1'], ['t3-1']]);
    expect(last.bullets[1]!.text).toBe(`⟦${ZH}⟧ ${LONG.slice(0, 70)}`);
    // Every snapshot only adds to the one before, and never shows a line number.
    for (let i = 1; i < deltas.length; i++) {
      const before = deltas[i - 1]!.bullets.map((b) => b.text).join('\n');
      const after = deltas[i]!.bullets.map((b) => b.text).join('\n');
      expect(after.startsWith(before.replace(/\s+$/, '')), `${before} -> ${after}`).toBe(true);
      expect(after).not.toMatch(/\[\d/);
    }
    // No key points were made for it.
    expect(t.stored()).toBeNull();
    expect(t.latency).toMatchObject([{ kind: 'catch-up', reason: 'button', sentences: 121, outcome: 'ok', requests: 1 }]);
    expect(t.latency[0]!.firstTextMs).not.toBeNull();
    expect(JSON.stringify(t.latency)).not.toContain('Sentence');
  });

  it('takes the minutes from the request or the setting, and sends the key points as background when there are some', async () => {
    const t = live(longMeeting);
    await t.service.refresh(M);
    t.settings.catchUpMinutes = 1;
    t.service.requestCatchUp({ meetingId: M });
    t.service.requestCatchUp({ meetingId: M, minutes: 5 });
    await sleep(20);
    const [, one, five] = t.llm.requests.map((r) => r.messages[0]!.content);
    expect(one).toContain('minutes="1"');
    expect(one!.split('\n').filter((l) => /^\[\d+\]/.test(l))).toHaveLength(61);
    expect(five).toContain('minutes="5"');
    // 5 minutes of this meeting is more words than one request carries: the newest are kept.
    expect(five).toContain('We agreed to ship reporting first');
    expect(five).toContain('<background>');
    expect(t.of('catchup.started').map((e) => e.minutes)).toEqual([1, 5]);
  });

  it('a new request replaces the one still running: the old one ends as cancelled and sends nothing more', async () => {
    const t = live(TURNS, (req) => ({ chunks: fakeCatchUpAnswer(req.messages[0]!.content).match(/[\s\S]{1,9}/g)!, firstDelayMs: 15, chunkDelayMs: 3 }));
    t.service.requestCatchUp({ meetingId: M });
    await sleep(25);
    t.service.requestCatchUp({ meetingId: M });
    await sleep(200);
    expect(t.of('catchup.failed')).toEqual([{ type: 'catchup.failed', meetingId: M, requestId: 'c1', error: { code: 'aborted', message: 'Cancelled.' } }]);
    const secondStart = t.events.findIndex((e) => e.type === 'catchup.started' && e.requestId === 'c2');
    expect(t.events.slice(secondStart).filter((e) => e.type === 'catchup.delta' && e.requestId === 'c1')).toEqual([]);
    expect(t.of('catchup.delta').at(-1)).toMatchObject({ requestId: 'c2', done: true });
    expect(t.latency.map((l) => l.outcome)).toEqual(['cancelled', 'ok']);
  });

  it('can be cancelled', async () => {
    const t = live(TURNS, (req) => ({ chunks: [fakeCatchUpAnswer(req.messages[0]!.content)], firstDelayMs: 50 }));
    t.service.requestCatchUp({ meetingId: M });
    t.service.cancelCatchUp(M);
    await sleep(80);
    expect(t.of('catchup.failed').map((e) => e.error.code)).toEqual(['aborted']);
    expect(t.of('catchup.delta')).toEqual([]);
  });

  it('M3-D-07: closing a finished card withdraws it for every window, once', async () => {
    const t = live(TURNS, (req) => ({ chunks: [fakeCatchUpAnswer(req.messages[0]!.content)] }));
    t.service.requestCatchUp({ meetingId: M });
    await sleep(80);
    expect(t.of('catchup.delta').at(-1)).toMatchObject({ requestId: 'c1', done: true });
    expect(t.of('catchup.failed')).toEqual([]);
    t.service.cancelCatchUp(M);
    expect(t.of('catchup.failed')).toEqual([{ type: 'catchup.failed', meetingId: M, requestId: 'c1', error: { code: 'aborted', message: 'Dismissed.' } }]);
    // Nothing left to withdraw.
    t.service.cancelCatchUp(M);
    expect(t.of('catchup.failed')).toHaveLength(1);
  });

  it('says that nothing was said without asking the model', async () => {
    const t = live([]);
    expect(t.service.requestCatchUp({ meetingId: M })).toEqual({ requestId: 'c1' });
    expect(t.llm.requests).toHaveLength(0);
    expect(t.of('catchup.delta')).toEqual([{ type: 'catchup.delta', meetingId: M, requestId: 'c1', lang: ZH, minutes: 2, bullets: [], done: true }]);
  });

  it('includes the line still being spoken, and counts the two minutes back from it', async () => {
    const t = live();
    const turn = { id: 'tp', meetingId: M, speakerKey: S2, sourceLang: 'en', startMs: 300_000, endMs: null, displayLang: 'source' as const };
    t.service.onEvent({ type: 'turn.started', meetingId: M, turn, speaker: { speakerKey: S2, displayName: null, isSelf: false, ordinal: 2 } });
    t.service.onEvent({ type: 'utterance.partial', meetingId: M, turnId: 'tp', text: 'so what I am proposing is', startMs: 300_000, endMs: 302_000 });
    t.service.requestCatchUp({ meetingId: M });
    await sleep(10);
    // The finished sentences are all older than two minutes before the line in progress: nothing to summarize.
    expect(t.llm.requests).toHaveLength(0);
    expect(t.of('catchup.delta').at(-1)).toMatchObject({ bullets: [], done: true });

    t.service.onEvent({ type: 'utterance.partial', meetingId: M, turnId: 'tp', text: '', startMs: 300_000, endMs: 302_000 });
    t.service.requestCatchUp({ meetingId: M });
    await sleep(10);
    expect(t.llm.requests).toHaveLength(1);
    expect(t.llm.requests[0]!.messages[0]!.content).not.toContain('still speaking');
  });

  it('fails with a message when the answer has no bullet or the request fails', async () => {
    let answer: ReturnType<FakeScript> = { chunks: ['   '] };
    const t = live(TURNS, () => answer);
    t.service.requestCatchUp({ meetingId: M });
    await sleep(10);
    answer = { error: new LlmFailure('network') };
    t.service.requestCatchUp({ meetingId: M });
    await sleep(10);
    expect(t.of('catchup.failed').map((e) => [e.requestId, e.error.code])).toEqual([['c1', 'bad-output'], ['c2', 'network']]);
    expect(t.of('catchup.failed')[0]!.error.message).toBe('The summary came back empty. Try again.');
  });

  it('the hotkey summarizes the meeting on screen: the running one, the last one after Stop, none before any', async () => {
    const t = setup();
    services.push(t.service);
    expect(t.service.catchUpLatest()).toBeNull();
    t.service.onEvent(session('listening'));
    expect(t.service.catchUpLatest()).toEqual({ requestId: 'c1' });
    t.service.onEvent(session('idle', null));
    expect(t.service.catchUpLatest()).toEqual({ requestId: 'c2' });
    await sleep(10);
    expect(t.latency.map((l) => l.reason)).toEqual(['hotkey', 'hotkey']);
    t.service.cancelMeeting(M);
    expect(t.service.catchUpLatest()).toBeNull();
  });

  it('keeps no helper warm of its own: the one warm prompt of the subscription client is left to translation', async () => {
    const t = live();
    t.speak({ id: 't7', say: ['Hello.'] });
    t.service.requestCatchUp({ meetingId: M });
    await sleep(10);
    expect(t.llm.requests).toHaveLength(1);
    expect(t.llm.prepared).toEqual([]);
  });
});

describe('the dev fake and the store helpers', () => {
  it('the fake answers both prompts in their real formats, fails once and answers badly once on request', async () => {
    const script = insightsFakeScript({ NOTE_TAKER_FAKE_LLM_DELAY_MS: '0', NOTE_TAKER_FAKE_INSIGHTS_FAIL_ONCE: 'vendor', NOTE_TAKER_FAKE_INSIGHTS_BAD_ONCE: 'vendor' });
    const t = live(TURNS, script);
    t.service.openKeyPoints(M, 1);
    await t.service.idle();
    expect(t.of('keypoints.failed').map((e) => e.error.code)).toEqual(['overloaded']);
    await t.service.refresh(M);
    expect(t.llm.requests).toHaveLength(3); // failed, unusable, repaired
    expect(t.stored()!.actionItems).toHaveLength(1);
    t.service.requestCatchUp({ meetingId: M });
    await sleep(900);
    expect(t.of('catchup.delta').at(-1)).toMatchObject({ done: true });
    expect(t.of('catchup.delta').at(-1)!.bullets).toHaveLength(4);
  });

  it('lists the transcript in finalization order, from a position and from a time, with speaker and language', () => {
    clockMs = 0;
    const store = new Store(':memory:');
    seed(store, [{ id: 'a', say: ['first'] }, { id: 'b', speaker: S2, lang: 'zh-Hans', say: ['第二句'] }]);
    // A sentence that started before the others but finalized last (the other channel).
    store.insertTurn({ id: 'late', meetingId: M, speakerKey: ME, sourceLang: 'en', startMs: 100, endMs: null, displayLang: 'source' });
    store.insertUtterance({ id: 'late-1', turnId: 'late', startMs: 100, endMs: 5_000, text: 'late one' });

    const all = store.listTranscriptSince(M, 0);
    expect(all.map((l) => [l.id, l.speakerKey, l.sourceLang])).toEqual([['a-1', SARAH, 'en'], ['b-1', S2, 'zh-Hans'], ['late-1', ME, 'en']]);
    expect(store.listTranscriptSince(M, all[1]!.position).map((l) => l.id)).toEqual(['late-1']);
    expect(store.listTranscriptSince(M, all[2]!.position)).toEqual([]);
    expect(store.listTranscriptSince(M, 0, 1).map((l) => l.id)).toEqual(['a-1']);
    // By time: spoken order.
    expect(store.listTranscriptFrom(M, 1_000).map((l) => l.id)).toEqual(['late-1', 'b-1']);
    expect(store.lastUtteranceEndMs(M)).toBe(5_000);
    expect(store.lastUtteranceEndMs('none')).toBeNull();

    store.putKeyPoints({ meetingId: M, lang: 'en', state: emptyKeyPoints(), updatedAt: 5 });
    store.putKeyPoints({ meetingId: M, lang: ZH, state: emptyKeyPoints(), updatedAt: 9 });
    expect(store.listKeyPoints(M).map((r) => r.lang)).toEqual([ZH, 'en']);
    expect(store.listKeyPoints('none')).toEqual([]);
  });
});

/* A patch type check: the three lists are all there is. */
const _patch: KeyPointsPatch = { add: [], update: [], remove: [] };
void _patch;
