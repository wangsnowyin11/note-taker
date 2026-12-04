/**
 * Fixes from the M4 test pass: M4-D-04 (the key-points language switch after the first update),
 * M4-D-05 (a glossary term that differs only in case), M4-D-08 (Explain: who the reader is, punctuation).
 */
import { describe, expect, it } from 'vitest';
import type { AppEvent, AppEventOf } from '@shared/index';
import { DEFAULT_SETTINGS, IDLE_SESSION } from '@shared/index';
import { AssistantService, explanationTidier } from '../src/main/assistant/assistantService';
import { explainSystemPrompt, explainUserMessage } from '../src/main/assistant/prompts';
import { GlossaryService } from '../src/main/glossary';
import { insightsFakeScript } from '../src/main/insights/devFake';
import { InsightsService } from '../src/main/insights/insightsService';
import { FakeLlmClient, type FakeScript } from '../src/main/llm/fakeClient';
import { validators } from '../src/main/ipc/validate';
import { Store } from '../src/main/store';
import { emptyInsights, insightsReducer } from '../src/renderer/src/state/insights';

const M = 'm1';
const ZH = 'zh-Hans';
const SARAH = 'ch1:0';
const ME = 'ch0:_';

function meeting(sourceLang = 'en'): Store {
  const store = new Store(':memory:');
  store.createMeeting({ id: M, title: 'T', scenario: 'online', startedAt: 1_000, sourceLang, preferredLang: ZH });
  store.ensureSpeaker(M, { speakerKey: SARAH, displayName: 'Sarah', isSelf: false, ordinal: 1 });
  store.ensureSpeaker(M, { speakerKey: ME, displayName: null, isSelf: true, ordinal: 0 });
  const say = (n: number, speakerKey: string, text: string): void => {
    store.insertTurn({ id: `t${n}`, meetingId: M, speakerKey, sourceLang, startMs: n * 1000, endMs: null, displayLang: 'source' });
    store.insertUtterance({ id: `u${n}`, turnId: `t${n}`, startMs: n * 1000, endMs: n * 1000 + 900, text });
  };
  say(1, SARAH, 'We need to move the launch of the billing dashboard to the second quarter because the vendor contract is not signed.');
  say(2, ME, 'Could you be specific about which Thursday you mean, this week or next?');
  say(3, SARAH, 'I will send the revised contract to legal by Thursday of next week.');
  return store;
}

describe('M4-D-04: every key-points update says whether there is a meeting language to switch to', () => {
  const run = async (sourceLang: string) => {
    const store = meeting(sourceLang);
    const events: AppEvent[] = [];
    const service = new InsightsService({ store, llm: new FakeLlmClient(insightsFakeScript({ NOTE_TAKER_FAKE_LLM_DELAY_MS: '0' })), broadcast: (e) => events.push(e), getSettings: () => DEFAULT_SETTINGS });
    service.onEvent({ type: 'session.state', session: { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId: M, scenario: 'online', sourceLang, startedAt: 1 } });
    // The panel is opened before any key points exist: there is no snapshot to learn the language from.
    const opened = service.openKeyPoints(M, 1);
    await service.idle();
    service.dispose();
    const updated = events.filter((e): e is AppEventOf<'keypoints.updated'> => e.type === 'keypoints.updated');
    return { opened, updated, events, service, store };
  };

  it('the first update of a panel that was opened on nothing carries the meeting\'s language', async () => {
    const { opened, updated } = await run('en');
    expect(opened).toBeNull();
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({ lang: ZH, meetingLang: 'en' });
    expect(updated[0]!.view).toBeUndefined();
  });

  it('and says "none" (null, not absent) when the meeting is in the reader\'s language', async () => {
    const { updated } = await run('zh');
    expect(updated[0]).toHaveProperty('meetingLang', null);
  });

  it('the panel\'s state offers the switch from that first update on, without a snapshot and without reopening', async () => {
    const { events } = await run('en');
    let state = emptyInsights(M);
    // What a window does when the tab is opened before any key points exist: the snapshot is null.
    state = insightsReducer(state, { kind: 'snapshot', meetingId: M, snapshot: null });
    expect(state.keyPoints.meetingLang ?? null).toBeNull();
    for (const event of events) state = insightsReducer(state, { kind: 'event', event });
    expect(state.keyPoints).toMatchObject({ meetingLang: 'en', lang: ZH });
    expect(state.keyPoints.state).not.toBeNull();
    // An update of the view that is not showing still brings the news; nothing else changes on screen.
    const other = insightsReducer(emptyInsights(M), { kind: 'event', event: { type: 'keypoints.updated', meetingId: M, lang: 'en', state: { speakers: {}, decisions: [], actionItems: [] }, updatedAt: 5, view: 'meeting', meetingLang: 'en' } });
    expect(other.keyPoints).toMatchObject({ meetingLang: 'en', state: null });
    // An event from before this fix (no field) leaves what is known alone.
    const kept = insightsReducer(state, { kind: 'event', event: { type: 'keypoints.updated', meetingId: M, lang: ZH, state: state.keyPoints.state!, updatedAt: (state.keyPoints.updatedAt ?? 0) + 1 } });
    expect(kept.keyPoints.meetingLang).toBe('en');
  });

  it('the rendering\'s own updates carry it too', async () => {
    const store = meeting('en');
    const events: AppEvent[] = [];
    const service = new InsightsService({ store, llm: new FakeLlmClient(insightsFakeScript({ NOTE_TAKER_FAKE_LLM_DELAY_MS: '0' })), broadcast: (e) => events.push(e), getSettings: () => DEFAULT_SETTINGS });
    await service.refresh(M);
    service.openKeyPoints(M, 1);
    service.setKeyPointsView(M, 1, 'meeting');
    await service.idle();
    service.dispose();
    expect(events.filter((e) => e.type === 'keypoints.updated').map((e) => [(e as AppEventOf<'keypoints.updated'>).view ?? 'preferred', (e as AppEventOf<'keypoints.updated'>).meetingLang])).toEqual([['preferred', 'en'], ['meeting', 'en']]);
  });
});

describe('M4-D-05: adding a term that is already saved in another spelling', () => {
  const setup = () => {
    const store = meeting();
    const glossary = new GlossaryService(store);
    glossary.add({ term: 'Zanzibar', note: 'our billing platform' });
    return { store, glossary };
  };

  it('edits the existing entry and says so; the saved spelling stays, because speech recognition is given it', () => {
    const { store, glossary } = setup();
    const result = glossary.add({ term: 'zanzibar', note: 'the new billing platform' });
    expect(result).toMatchObject({ term: 'Zanzibar', note: 'the new billing platform', updatedExisting: true, typedSpelling: 'zanzibar' });
    expect(store.listGlossary().map((e) => [e.term, e.note])).toEqual([['Zanzibar', 'the new billing platform']]);
  });

  it('takes the typed spelling only when the user confirmed it', () => {
    const { store, glossary } = setup();
    const result = glossary.add({ term: 'ZanziBar', note: 'the new billing platform', replaceSpelling: true });
    expect(result).toMatchObject({ term: 'ZanziBar', updatedExisting: true });
    expect(result.typedSpelling).toBeUndefined();
    expect(store.listGlossary().map((e) => e.term)).toEqual(['ZanziBar']);
  });

  it('says "updated" without a spelling question when the spelling is the same, keeps the note when none is given, and says nothing for a new term', () => {
    const { store, glossary } = setup();
    const same = glossary.add({ term: 'Zanzibar' });
    expect(same).toMatchObject({ updatedExisting: true, note: 'our billing platform' });
    expect(same.typedSpelling).toBeUndefined();
    expect(glossary.add({ term: 'zanzibar' })).toMatchObject({ term: 'Zanzibar', note: 'our billing platform', typedSpelling: 'zanzibar' });
    const fresh = glossary.add({ term: 'Kestrel' });
    expect(fresh.updatedExisting).toBeUndefined();
    expect(store.listGlossary().map((e) => e.term)).toEqual(['Zanzibar', 'Kestrel']);
  });

  it('works the same for a meeting\'s own terms, each scope by itself', () => {
    const { store, glossary } = setup();
    expect(glossary.add({ term: 'zanzibar', meetingId: M }).updatedExisting).toBeUndefined(); // new in this meeting
    expect(glossary.add({ term: 'ZANZIBAR', note: 'x', meetingId: M })).toMatchObject({ term: 'zanzibar', note: 'x', updatedExisting: true, typedSpelling: 'ZANZIBAR' });
    expect(store.listGlossary().map((e) => e.term)).toEqual(['Zanzibar']);
  });

  it('the command accepts the confirmation as a flag and nothing else', () => {
    const validate = validators['glossary.add'];
    expect(validate({ term: 'zanzibar', replaceSpelling: true })).toEqual({ term: 'zanzibar', replaceSpelling: true });
    expect(validate({ term: 'zanzibar', replaceSpelling: false })).toEqual({ term: 'zanzibar' });
    expect(() => validate({ term: 'zanzibar', replaceSpelling: 'yes' })).toThrow(/replaceSpelling/);
  });
});

describe('M4-D-08: Explain knows who the reader is, and writes with the reader\'s punctuation', () => {
  const explainWith = async (store: Store, utteranceId: string, script: FakeScript) => {
    const events: AppEvent[] = [];
    const llm = new FakeLlmClient(script);
    const service = new AssistantService({ store, llm, broadcast: (e) => events.push(e), latencyFile: null });
    service.explain({ requestId: 'r1', meetingId: M, utteranceId, targetLang: ZH });
    await new Promise((r) => setTimeout(r, 30));
    const deltas = events.filter((e): e is AppEventOf<'explain.delta'> => e.type === 'explain.delta');
    return { user: llm.requests[0]!.messages[0]!.content, system: llm.requests[0]!.system, deltas, store };
  };

  it('names the reader through the shared helper: the microphone speaker Online, or the "This is me" speaker', async () => {
    const online = await explainWith(meeting(), 'u2', () => ({ chunks: ['好的。'] }));
    // The same line Ask, catch-up and notes get; the reader's own sentence is under the same name.
    expect(online.user.split('\n')[0]).toBe('<reader speaker="我" note="the person you are writing for" />');
    expect(online.user).toContain('>> 我: Could you be specific about which Thursday you mean');
    // The reader's own sentence is marked as theirs, right before what to explain; someone else's is not.
    expect(online.user).toMatch(/<said_by_reader>[^\n]*<\/said_by_reader>\n<explain kind="sentence">Could you be specific/);
    expect((await explainWith(meeting(), 'u3', () => ({ chunks: ['好的。'] }))).user).not.toContain('<said_by_reader>');

    const store = meeting();
    store.setSelfSpeaker(M, SARAH);
    const moved = await explainWith(store, 'u3', () => ({ chunks: ['好的。'] }));
    expect(moved.user.split('\n')[0]).toBe('<reader speaker="Sarah" note="the person you are writing for" />');

    const nobody = meeting();
    nobody.setSelfSpeaker(M, null);
    const anonymous = await explainWith(nobody, 'u2', () => ({ chunks: ['好的。'] }));
    expect(anonymous.user.startsWith('<context>')).toBe(true);
    expect(anonymous.user).not.toContain('<said_by_reader>');
  });

  it('tells the model to say "you" to the reader, and to use the language\'s own punctuation', () => {
    const system = explainSystemPrompt(ZH);
    expect(system).toMatch(/If a <reader> line is given, the speaker it names is that person: when the sentence is their own, or mentions them, say "you"/);
    expect(system).toMatch(/never "the speaker"/);
    expect(system).toContain('full-width punctuation');
    expect(system).toContain('quotation marks included');
    expect(explainSystemPrompt('en')).not.toContain('full-width');
    expect(explainUserMessage({ context: [], sentence: 'x', selection: '' })).not.toContain('<reader');
  });

  it('shows a Chinese explanation with full-width marks and curly quotes whatever the model wrote, as it streams', async () => {
    const answer = '你是在请对方说清楚"周四"指的是哪一天,是本周还是下周?这里"specific"是"具体"的意思.';
    const chunks = answer.match(/[\s\S]{1,5}/g)!;
    const { deltas, store } = await explainWith(meeting(), 'u2', () => ({ chunks }));
    const shown = deltas.filter((d) => !d.done).map((d) => d.delta).join('');
    const expected = '你是在请对方说清楚“周四”指的是哪一天，是本周还是下周？这里“specific”是“具体”的意思。';
    expect(shown).toBe(expected);
    expect(deltas.at(-1)).toMatchObject({ done: true, text: expected });
    expect(store.getExplanation('u2', '', ZH)).toBe(expected);
    // Offsets add up: a window that applies the deltas in order gets exactly the stored text.
    let at = 0;
    for (const d of deltas.filter((x) => !x.done)) {
      expect(d.offset).toBe(at);
      at += d.delta.length;
    }
  });

  it('leaves numbers, times, file names and other languages alone', () => {
    const zh = explanationTidier(ZH);
    const out = zh.push('p99 从 400 ms 降到 120 ms, 在 10:30 之前, 见 config.yaml.') + zh.finish();
    expect(out).toBe('p99 从 400 ms 降到 120 ms，在 10:30 之前，见 config.yaml.'); // a full stop after a Latin file name is left alone
    expect(zh.text).toBe(out);
    const en = explanationTidier('en');
    expect(en.push('It means "exact", i.e. which day.') + en.finish()).toBe('It means "exact", i.e. which day.');
    expect(en.text).toBe('It means "exact", i.e. which day.');
  });
});
