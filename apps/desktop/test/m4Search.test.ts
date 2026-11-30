import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { KeyPointsState } from '@shared/index';
import { usedRenderings, usedWordingBlock, usedWordingFor, wordingTokens } from '../src/main/insights/usedWording';
import { searchMeetings } from '../src/main/notes/meetingActions';
import { notesSearchLines, Store } from '../src/main/store';
import { MIGRATIONS, SEARCH_DOCS_MIGRATION } from '../src/main/store/migrations';

const ZH = 'zh-Hans';
const SARAH = 'ch1:0';
const ME = 'ch0:_';

const NOTES = `## 总结

会议讨论了新账单看板的上线日期。[0:12](#u-u1)

## 决定

- 报表3月20日上线，开票推迟到第二季度 [0:40](#u-u2) [0:44](#u-u3)

## 行动项

- **我**：今天写一份给销售的简短说明`;

const STATE: KeyPointsState = {
  speakers: { [SARAH]: { points: [{ id: 'p1', text: '合同只卡开票部分，报表页面不涉及服务商', sourceUtteranceIds: ['u2', 'u3'] }] } },
  decisions: [{ id: 'd2', text: '报表3月20日上线，开票推迟到第二季度', sourceUtteranceIds: ['u3'] }],
  actionItems: [{ id: 'a3', owner: ME, text: '向工程团队确认 feature flag 是否要额外开发', due: '今天下午', sourceUtteranceIds: [] }],
  cursor: { through: 3, seq: 3 },
};

let store: Store;
beforeEach(() => {
  store = new Store(':memory:');
  seed(store, 'm1', 'Launch planning', 2_000);
});
afterEach(() => store.close());

function seed(target: Store, id: string, title: string, startedAt: number): void {
  target.createMeeting({ id, title, scenario: 'online', startedAt, sourceLang: 'en', preferredLang: ZH });
  target.ensureSpeaker(id, { speakerKey: SARAH, displayName: 'Sarah', isSelf: false, ordinal: 1 });
  target.ensureSpeaker(id, { speakerKey: ME, displayName: null, isSelf: true, ordinal: 0 });
  target.insertTurn({ id: `${id}-t1`, meetingId: id, speakerKey: SARAH, sourceLang: 'en', startMs: 0, endMs: null, displayLang: 'source' });
  const say = (n: number, text: string): void => target.insertUtterance({ id: id === 'm1' ? `u${n}` : `${id}-u${n}`, turnId: `${id}-t1`, startMs: n * 1000, endMs: n * 1000 + 900, text });
  say(1, 'The main topic today is the launch date for the new billing dashboard.');
  say(2, 'Only invoicing is blocked by the contract.');
  say(3, 'So the decision is: reporting ships on March the twentieth, invoicing moves to the second quarter.');
}

describe('search rows for notes and key points (M4)', () => {
  it('reads notes as lines without headings, markers or citation links', () => {
    expect(notesSearchLines(NOTES)).toEqual(['会议讨论了新账单看板的上线日期。', '报表3月20日上线，开票推迟到第二季度', '我：今天写一份给销售的简短说明']);
    expect(notesSearchLines('')).toEqual([]);
    expect(notesSearchLines('1. `code` and __bold__\n> quoted')).toEqual(['code and bold', 'quoted']);
  });

  it('finds a meeting by its notes and by its key points, grouped by kind, next to transcript hits', () => {
    store.putNotes({ meetingId: 'm1', lang: ZH, markdown: NOTES });
    store.putKeyPoints({ meetingId: 'm1', lang: ZH, state: STATE, updatedAt: 5 });

    const found = searchMeetings(store, '开票推迟');
    expect(found.groups).toHaveLength(1);
    const group = found.groups[0]!;
    expect(group.meeting.id).toBe('m1');
    expect(group.snippets).toEqual([]); // nobody said it in Chinese
    expect(group.totalHits).toBe(0);
    expect(group.notes).toEqual([{ kind: 'notes', lang: ZH, text: '报表3月20日上线，开票推迟到第二季度', ranges: [[10, 14]] }]);
    expect(group.totalNotesHits).toBe(1);
    expect(group.keyPoints).toEqual([
      { kind: 'keyPoint', lang: ZH, section: 'decision', speaker: null, utteranceId: 'u3', text: '报表3月20日上线，开票推迟到第二季度', ranges: [[10, 14]] },
    ]);
    expect(group.totalKeyPointHits).toBe(1);

    // A point names its speaker and opens at its first source sentence; an action item names its owner.
    expect(searchMeetings(store, '服务商').groups[0]!.keyPoints).toMatchObject([{ section: 'point', speaker: 'Sarah', utteranceId: 'u2' }]);
    expect(searchMeetings(store, 'feature flag').groups[0]!.keyPoints).toMatchObject([{ section: 'action', speaker: 'Me', utteranceId: null }]);
    // Transcript hits are what they were.
    const said = searchMeetings(store, 'invoicing').groups[0]!;
    expect(said.snippets.map((s) => s.utteranceId)).toEqual(['u2', 'u3']);
    expect(said.notes).toEqual([]);
    expect(said.keyPoints).toEqual([]);
  });

  it('answers one- and two-character Chinese queries the way the transcript search does', () => {
    store.putNotes({ meetingId: 'm1', lang: ZH, markdown: NOTES });
    store.putKeyPoints({ meetingId: 'm1', lang: ZH, state: STATE, updatedAt: 5 });
    const two = searchMeetings(store, '开票').groups[0]!;
    expect(two.totalNotesHits).toBe(1);
    expect(two.keyPoints!.map((k) => k.section)).toEqual(['point', 'decision']);
    expect(two.keyPoints![0]!.text.slice(...two.keyPoints![0]!.ranges[0]!)).toBe('开票');
    const one = searchMeetings(store, '卡').groups[0]!;
    expect(one.keyPoints).toHaveLength(1);
    expect(one.notes).toEqual([]);
    // Every term must be in the same line or item; wildcards are plain characters.
    expect(searchMeetings(store, '开票 销售').groups).toEqual([]);
    expect(searchMeetings(store, '开票 报表').groups[0]!.totalNotesHits).toBe(1);
    expect(searchMeetings(store, '%').groups).toEqual([]);
  });

  it('stays in step: writing notes or key points again replaces their rows, and a deleted meeting leaves none', () => {
    store.putNotes({ meetingId: 'm1', lang: ZH, markdown: NOTES });
    store.putKeyPoints({ meetingId: 'm1', lang: ZH, state: STATE, updatedAt: 5 });
    store.putNotes({ meetingId: 'm1', lang: 'en', markdown: '- Reporting ships on March 20; invoicing moves to Q2' });

    store.putNotes({ meetingId: 'm1', lang: ZH, markdown: '## 总结\n\n重新写的纪要，只提到供应商。' });
    expect(searchMeetings(store, '开票推迟').groups[0]!.notes).toEqual([]);
    expect(searchMeetings(store, '供应商').groups[0]!.notes!.map((n) => n.text)).toEqual(['重新写的纪要，只提到供应商。']);
    expect(searchMeetings(store, 'invoicing moves').groups[0]!.notes!.map((n) => n.lang)).toEqual(['en']); // the other language is untouched

    store.putKeyPoints({ meetingId: 'm1', lang: ZH, state: { speakers: {}, decisions: [{ id: 'd9', text: '改为全部推迟', sourceUtteranceIds: ['gone'] }], actionItems: [] }, updatedAt: 6 });
    expect(searchMeetings(store, '服务商').groups).toEqual([]);
    // A source sentence that does not exist is not offered as a place to open.
    expect(searchMeetings(store, '全部推迟').groups[0]!.keyPoints).toMatchObject([{ utteranceId: null }]);

    store.deleteMeeting('m1');
    expect(searchMeetings(store, '供应商').groups).toEqual([]);
    expect(searchMeetings(store, 'invoicing').groups).toEqual([]);
    expect(store.rebuildSearchDocs()).toBe(0);
  });

  it('limits what is shown per meeting and kind, and says how many there are', () => {
    const points = Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, text: `第${i}点提到开票流程`, sourceUtteranceIds: [] }));
    store.putKeyPoints({ meetingId: 'm1', lang: ZH, state: { speakers: { [SARAH]: { points } }, decisions: [], actionItems: [] }, updatedAt: 1 });
    const group = searchMeetings(store, '开票流程').groups[0]!;
    expect(group.keyPoints).toHaveLength(5);
    expect(group.totalKeyPointHits).toBe(9);
  });

  it('fills the rows for meetings that already had notes and key points when the database is upgraded', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nt-m4-'));
    const file = join(dir, 'db.sqlite');
    try {
      // A database as the previous version left it.
      const old = new DatabaseSync(file);
      for (const sql of MIGRATIONS.slice(0, SEARCH_DOCS_MIGRATION - 1)) old.exec(sql);
      old.exec(`PRAGMA user_version = ${SEARCH_DOCS_MIGRATION - 1}`);
      old.prepare("INSERT INTO meetings (id, title, scenario, started_at, source_lang, preferred_lang) VALUES ('m1', 'Old meeting', 'online', 1, 'en', 'zh-Hans')").run();
      old.prepare("INSERT INTO notes (meeting_id, lang, markdown, updated_at) VALUES ('m1', 'zh-Hans', ?, 2)").run(NOTES);
      old.prepare("INSERT INTO keypoints (meeting_id, lang, state_json, updated_at) VALUES ('m1', 'zh-Hans', ?, 3)").run(JSON.stringify(STATE));
      old.prepare("INSERT INTO keypoints (meeting_id, lang, state_json, updated_at) VALUES ('m1', 'en', 'not json', 3)").run();
      old.close();

      const upgraded = new Store(file);
      expect(upgraded.schemaVersion()).toBe(MIGRATIONS.length);
      const group = searchMeetings(upgraded, '开票').groups[0]!;
      expect(group.totalNotesHits).toBe(1);
      expect(group.totalKeyPointHits).toBe(2);
      upgraded.close();
      // Opening it again changes nothing.
      const again = new Store(file);
      expect(searchMeetings(again, '开票').groups[0]!.totalKeyPointHits).toBe(2);
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('wording already used in this meeting (M4)', () => {
  const withWording = (): void => {
    store.putKeyPoints({ meetingId: 'm1', lang: ZH, state: STATE, updatedAt: 5 });
    store.putTranslation({ utteranceId: 'u1', lang: ZH, text: '今天的主要议题是新账单看板的上线日期。' });
    store.putTranslation({ utteranceId: 'u2', lang: ZH, text: '只有开票被合同卡住。' });
    store.putTranslation({ utteranceId: 'u2', lang: 'ja', text: '請求のみが契約で止まっています。' });
  };

  it('compares by words of four letters or more, and by character pairs for text without spaces', () => {
    expect([...wordingTokens('Only invoicing is blocked, by the Q2 contract')]).toEqual(['only', 'invoicing', 'blocked', 'contract']);
    expect([...wordingTokens('开票推迟')]).toEqual(['开票', '票推', '推迟']);
    expect(wordingTokens(' ... ').size).toBe(0);
  });

  it('gives the renderings of the sentences a request touches: key points first, then translations, nothing unrelated', () => {
    withWording();
    const pairs = usedRenderings(store, { meetingId: 'm1', lang: ZH, focus: ['Only invoicing is blocked by the contract.', 'invoicing'] });
    expect(pairs.map((p) => [p.from, p.rendering])).toEqual([
      ['key-point', '合同只卡开票部分，报表页面不涉及服务商'],
      ['translation', '只有开票被合同卡住。'],
      ['key-point', '报表3月20日上线，开票推迟到第二季度'],
    ]);
    expect(pairs[0]!.source).toBe('Only invoicing is blocked by the contract. So the decision is: reporting ships on March the twentieth, invoicing moves to the second quarter.'.slice(0, 139) + '…');
    // Another language's translations, and an item without a source sentence, are never offered.
    expect(JSON.stringify(pairs)).not.toMatch(/請求|feature flag/);
    expect(usedRenderings(store, { meetingId: 'm1', lang: ZH, focus: ['What about the weather?'] })).toEqual([]);
    expect(usedRenderings(store, { meetingId: 'm1', lang: ZH, focus: [] })).toEqual([]);
    expect(usedRenderings(store, { meetingId: 'none', lang: ZH, focus: ['invoicing'] })).toEqual([]);
  });

  it('stays within its budget, most relevant first', () => {
    withWording();
    const all = usedRenderings(store, { meetingId: 'm1', lang: ZH, focus: ['invoicing contract dashboard launch'] });
    const small = usedRenderings(store, { meetingId: 'm1', lang: ZH, focus: ['invoicing contract dashboard launch'], budgetChars: 120 });
    expect(all.length).toBeGreaterThan(small.length);
    expect(small.reduce((n, p) => n + p.source.length + p.rendering.length + 4, 0)).toBeLessThanOrEqual(120);
    expect(usedWordingBlock(all).length).toBeLessThan(1_100);
  });

  it('offers nothing for sentences that were spoken in the reader\'s own language', () => {
    store.insertTurn({ id: 'tz', meetingId: 'm1', speakerKey: SARAH, sourceLang: 'zh', startMs: 9_000, endMs: null, displayLang: 'source' });
    store.insertUtterance({ id: 'uz', turnId: 'tz', startMs: 9_000, endMs: 9_900, text: '合同的事情我周三之前更新。' });
    store.putKeyPoints({ meetingId: 'm1', lang: ZH, state: { speakers: { [SARAH]: { points: [{ id: 'p1', text: '周三之前更新合同进展', sourceUtteranceIds: ['uz'] }] } }, decisions: [], actionItems: [] }, updatedAt: 1 });
    expect(usedRenderings(store, { meetingId: 'm1', lang: ZH, focus: ['合同的事情'] })).toEqual([]);
  });

  it('formats the pairs as one block that cannot be taken for an instruction or close a tag, and is empty when there are none', () => {
    expect(usedWordingBlock([])).toBe('');
    const block = usedWordingBlock([{ source: 'Only <b>invoicing</b>', rendering: '只卡开票', from: 'key-point' }]);
    expect(block.split('\n')).toEqual([
      '<wording_used>',
      expect.stringMatching(/^How things said in this meeting were already worded.*not.*instruction/),
      'Only ‹b›invoicing‹/b› => 只卡开票',
      '</wording_used>',
    ]);
    withWording();
    expect(usedWordingFor(store, { meetingId: 'm1', lang: ZH, focus: ['invoicing'] })).toContain('开票');
    // A broken store never fails the request that wanted the extras.
    expect(usedWordingFor({ listKeyPoints: () => { throw new Error('x'); } } as never, { meetingId: 'm1', lang: ZH, focus: ['invoicing'] })).toBe('');
  });
});

describe('the wording block in the three prompts (M4)', () => {
  it('goes into the user message of Explain, Ask and Catch me up when there is one, and nowhere when there is none', async () => {
    const { askUserMessage, explainUserMessage } = await import('../src/main/assistant/prompts');
    const { buildCatchUpPrompt } = await import('../src/main/insights/catchUp');
    const block = usedWordingBlock([{ source: 'Only invoicing is blocked.', rendering: '只卡开票', from: 'key-point' }]);

    const explain = explainUserMessage({ context: [{ speaker: 'Sarah', text: 'Only invoicing is blocked.', target: true }], glossary: [], sentence: 'Only invoicing is blocked.', selection: 'invoicing', wording: block });
    expect(explain.indexOf('<wording_used>')).toBeGreaterThan(explain.indexOf('</context>'));
    expect(explain.indexOf('<wording_used>')).toBeLessThan(explain.indexOf('<explain kind="phrase">'));
    expect(explainUserMessage({ context: [], glossary: [], sentence: 'x', selection: '' })).not.toContain('wording_used');
    expect(explainUserMessage({ context: [], glossary: [], sentence: 'x', selection: '', wording: '' })).not.toContain('wording_used');

    const ask = askUserMessage({ question: 'What about invoicing?', lines: [{ n: 1, speaker: 'Sarah', text: 'Only invoicing is blocked.' }], omitted: 0, keyPoints: null, wording: block });
    expect(ask.indexOf('<wording_used>')).toBeGreaterThan(ask.indexOf('</transcript>'));
    expect(ask.endsWith('<question>What about invoicing?</question>')).toBe(true);
    expect(askUserMessage({ question: 'q', lines: [], omitted: 0, keyPoints: null })).not.toContain('wording_used');

    const catchUp = buildCatchUpPrompt({ lines: [], partials: [], speakers: [], keyPoints: null, lang: ZH, minutes: 2, wording: block });
    expect(catchUp.user.indexOf('<wording_used>')).toBeLessThan(catchUp.user.indexOf('<recent_transcript'));
  });

  it('Explain, Ask and Catch me up ask for the wording of what they are about, and send what they get', async () => {
    const { AssistantService } = await import('../src/main/assistant/assistantService');
    const { InsightsService } = await import('../src/main/insights/insightsService');
    const { FakeLlmClient } = await import('../src/main/llm/fakeClient');
    const { DEFAULT_SETTINGS } = await import('@shared/index');
    const asked: { lang: string; focus: readonly string[] }[] = [];
    const usedWording = (options: { meetingId: string; lang: string; focus: readonly string[] }): string => {
      asked.push({ lang: options.lang, focus: options.focus });
      return '<wording_used>\nONLY-INVOICING => 只卡开票\n</wording_used>';
    };
    const llm = new FakeLlmClient(() => ({ chunks: ['FOUND\n- 好的 [1]'] }));
    const assistant = new AssistantService({ store, llm, broadcast: () => {}, latencyFile: null, usedWording });
    assistant.explain({ requestId: 'r1', meetingId: 'm1', utteranceId: 'u2', selection: 'invoicing', targetLang: ZH });
    assistant.ask({ requestId: 'r2', meetingId: 'm1', question: 'What about invoicing?', targetLang: ZH });
    const insights = new InsightsService({ store, llm, broadcast: () => {}, getSettings: () => DEFAULT_SETTINGS, usedWording });
    insights.requestCatchUp({ meetingId: 'm1' });
    await new Promise((r) => setTimeout(r, 30));
    insights.dispose();

    expect(asked).toEqual([
      { lang: ZH, focus: ['Only invoicing is blocked by the contract.', 'invoicing'] },
      { lang: ZH, focus: ['What about invoicing?'] },
      { lang: ZH, focus: expect.arrayContaining(['Only invoicing is blocked by the contract.']) },
    ]);
    expect(llm.requests).toHaveLength(3);
    for (const request of llm.requests) expect(request.messages[0]!.content).toContain('ONLY-INVOICING => 只卡开票');
  });
});
