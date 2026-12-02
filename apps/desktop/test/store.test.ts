import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Speaker, Turn, Utterance } from '@shared/domain';
import { Store } from '../src/main/store';
import { MIGRATIONS } from '../src/main/store/migrations';

const ME: Speaker = { speakerKey: 'ch0:0', displayName: null, isSelf: true, ordinal: 0 };
const S1: Speaker = { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 };

let store: Store;
beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => store.close());

function meeting(id: string, startedAt = 1_000): string {
  store.createMeeting({ id, title: `Meeting ${id}`, scenario: 'online', startedAt, sourceLang: 'en', preferredLang: 'zh-Hans' });
  store.ensureSpeaker(id, ME);
  store.ensureSpeaker(id, S1);
  return id;
}

function turn(meetingId: string, id: string, startMs: number, sourceLang = 'en', speakerKey = S1.speakerKey): Turn {
  const t: Turn = { id, meetingId, speakerKey, sourceLang, startMs, endMs: null, displayLang: 'source' };
  store.insertTurn(t);
  return t;
}

function utter(turnId: string, id: string, startMs: number, text: string): Utterance {
  const u: Utterance = { id, turnId, startMs, endMs: startMs + 1_000, text };
  store.insertUtterance(u);
  return u;
}

describe('schema and migrations', () => {
  it('applies every migration to a new database', () => {
    expect(store.schemaVersion()).toBe(MIGRATIONS.length);
  });

  it('reopens an existing file without re-running migrations, keeping data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nt-store-'));
    const file = join(dir, 'db.sqlite');
    try {
      const first = new Store(file);
      first.createMeeting({ id: 'm1', title: 'Kept', scenario: 'room', startedAt: 5, sourceLang: 'en', preferredLang: 'zh-Hans' });
      first.close();
      const second = new Store(file);
      expect(second.schemaVersion()).toBe(MIGRATIONS.length);
      expect(second.getMeeting('m1')?.title).toBe('Kept');
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('meetings', () => {
  it('round-trips a meeting and lists newest first', () => {
    meeting('old', 1_000);
    meeting('new', 2_000);
    expect(store.listMeetings().map((m) => m.id)).toEqual(['new', 'old']);
    expect(store.getMeeting('old')).toEqual({
      id: 'old', title: 'Meeting old', scenario: 'online', startedAt: 1_000, endedAt: null,
      sourceLang: 'en', preferredLang: 'zh-Hans', audioDir: null,
    });
    store.endMeeting('old', 9_000);
    expect(store.getMeeting('old')?.endedAt).toBe(9_000);
    expect(store.getMeeting('missing')).toBeNull();
  });

  it('closes meetings left open by a crash at the end of their last utterance', () => {
    meeting('m1', 10_000);
    turn('m1', 't1', 0);
    utter('t1', 'u1', 4_000, 'last words'); // ends at 5000 ms
    expect(store.closeDanglingMeetings()).toBe(1);
    expect(store.getMeeting('m1')?.endedAt).toBe(15_000);
    expect(store.closeDanglingMeetings()).toBe(0);
  });

  it('closes a crashed meeting that has no sentence at its last heartbeat', () => {
    meeting('quiet', 10_000);
    store.touchMeeting('quiet', 18_000);
    meeting('never-beat', 50_000);
    meeting('talked', 100_000);
    turn('talked', 't1', 0);
    utter('t1', 'u1', 4_000, 'last words'); // ends at 5000 ms
    store.touchMeeting('talked', 109_000);
    expect(store.closeDanglingMeetings()).toBe(3);
    expect(store.getMeeting('quiet')?.endedAt).toBe(18_000);
    expect(store.getMeeting('never-beat')?.endedAt).toBe(50_000);
    expect(store.getMeeting('talked')?.endedAt).toBe(109_000);
    // A heartbeat never reopens or moves a meeting that has ended.
    store.touchMeeting('quiet', 99_000);
    expect(store.closeDanglingMeetings()).toBe(0);
    expect(store.getMeeting('quiet')?.endedAt).toBe(18_000);
  });

  it('returns the full detail with turns and utterances in order', () => {
    meeting('m1');
    turn('m1', 't2', 5_000, 'en', ME.speakerKey);
    turn('m1', 't1', 1_000);
    utter('t1', 'u2', 2_500, 'Second sentence.');
    utter('t1', 'u1', 1_000, 'First sentence.');
    utter('t2', 'u3', 5_000, 'A reply.');
    store.putTranslation({ utteranceId: 'u1', lang: 'zh-Hans', text: '第一句。' });

    const detail = store.getMeetingDetail('m1')!;
    expect(detail.turns.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(detail.turns[0]!.utterances.map((u) => u.id)).toEqual(['u1', 'u2']);
    expect(detail.turns[0]!.endMs).toBe(3_500);
    expect(detail.speakers.map((s) => s.speakerKey)).toEqual(['ch0:0', 'ch1:0']);
    expect(detail.translations).toEqual([{ utteranceId: 'u1', lang: 'zh-Hans', text: '第一句。' }]);
    expect(store.getMeetingDetail('missing')).toBeNull();
  });

  it('deleting a meeting removes all of its data and nothing else', () => {
    meeting('gone');
    meeting('kept');
    turn('gone', 'g1', 0);
    turn('kept', 'k1', 0);
    utter('g1', 'gu1', 0, 'the quarterly budget is gone');
    utter('k1', 'ku1', 0, 'the quarterly budget is kept');
    store.putTranslation({ utteranceId: 'gu1', lang: 'zh-Hans', text: '季度预算没有了' });
    store.putTranslation({ utteranceId: 'ku1', lang: 'zh-Hans', text: '季度预算保留' });
    store.putKeyPoints({ meetingId: 'gone', lang: 'zh-Hans', state: { speakers: {}, decisions: [], actionItems: [] }, updatedAt: 1 });
    store.putNotes({ meetingId: 'gone', lang: 'en', markdown: '# notes' });
    store.addBookmark({ meetingId: 'gone', atMs: 10, label: 'important' });

    expect(store.deleteMeeting('gone')).toBe(true);
    expect(store.deleteMeeting('gone')).toBe(false);

    expect(store.getMeetingDetail('gone')).toBeNull();
    expect(store.listTurns('gone')).toEqual([]);
    expect(store.listSpeakers('gone')).toEqual([]);
    expect(store.getTranslation('gu1', 'zh-Hans')).toBeNull();
    expect(store.getKeyPoints('gone', 'zh-Hans')).toBeNull();
    expect(store.getNotes('gone', 'en')).toBeNull();
    expect(store.listBookmarks('gone')).toEqual([]);
    // The search index forgets it too (both the FTS path and the LIKE path).
    expect(store.search('quarterly budget').map((h) => h.utteranceId)).toEqual(['ku1']);
    expect(store.search('预算').map((h) => h.utteranceId)).toEqual(['ku1']);
    expect(store.getMeetingDetail('kept')!.turns[0]!.utterances).toHaveLength(1);
  });
});

describe('meeting title', () => {
  it('renames a running and an ended meeting, and reports an unknown one', () => {
    meeting('m1');
    meeting('m2', 2_000);
    store.endMeeting('m2', 9_000);
    expect(store.renameMeeting('m1', 'Design review')).toBe(true);
    expect(store.renameMeeting('m2', '周会')).toBe(true);
    expect(store.renameMeeting('nope', 'X')).toBe(false);
    expect(store.getMeeting('m1')?.title).toBe('Design review');
    expect(store.getMeeting('m1')?.endedAt).toBeNull();
    expect(store.getMeetingDetail('m2')?.meeting.title).toBe('周会');
    expect(store.listMeetings().map((m) => m.title)).toEqual(['周会', 'Design review']);
  });

  it('keeps the new title across a restart (a database file reopened)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nt-store-'));
    try {
      const file = join(dir, 'note-taker.sqlite');
      const first = new Store(file);
      first.createMeeting({ id: 'm1', title: 'Meeting m1', scenario: 'room', startedAt: 1_000, sourceLang: 'en', preferredLang: 'zh-Hans' });
      first.renameMeeting('m1', 'Renamed');
      first.close();
      const second = new Store(file);
      expect(second.getMeeting('m1')?.title).toBe('Renamed');
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('speakers', () => {
  it('renames per meeting and does not overwrite a name when the speaker is seen again', () => {
    meeting('m1');
    meeting('m2');
    expect(store.renameSpeaker('m1', 'ch1:0', 'Sarah')).toBe(true);
    store.ensureSpeaker('m1', S1); // the assembler announces the speaker again on a later turn
    expect(store.listSpeakers('m1').find((s) => s.speakerKey === 'ch1:0')?.displayName).toBe('Sarah');
    expect(store.listSpeakers('m2').find((s) => s.speakerKey === 'ch1:0')?.displayName).toBeNull();
    expect(store.renameSpeaker('m1', 'ch9:9', 'Nobody')).toBe(false);
    expect(store.renameSpeaker('m1', 'ch1:0', null)).toBe(true);
    expect(store.listSpeakers('m1').find((s) => s.speakerKey === 'ch1:0')?.displayName).toBeNull();
  });
});

describe('utterances', () => {
  it('finalized text never changes: a repeated id is ignored', () => {
    meeting('m1');
    turn('m1', 't1', 0);
    utter('t1', 'u1', 0, 'Original text.');
    store.insertUtterance({ id: 'u1', turnId: 't1', startMs: 0, endMs: 99_000, text: 'Rewritten text.' });
    expect(store.listTurnUtterances('t1')).toEqual([{ id: 'u1', turnId: 't1', startMs: 0, endMs: 1_000, text: 'Original text.' }]);
    expect(store.getTurn('t1')?.endMs).toBe(1_000);
  });

  it('rejects an utterance for an unknown turn', () => {
    expect(() => utter('no-such-turn', 'u1', 0, 'orphan')).toThrow();
  });

  it('persists the turn language and display language', () => {
    meeting('m1');
    turn('m1', 't1', 0, 'zh-Hans');
    store.setTurnDisplayLang('t1', 'preferred');
    expect(store.getTurn('t1')).toMatchObject({ sourceLang: 'zh-Hans', displayLang: 'preferred' });
  });
});

describe('translations per (utterance, language)', () => {
  beforeEach(() => {
    meeting('m1');
    turn('m1', 't1', 0);
    utter('t1', 'u1', 0, 'We need to move the launch.');
    utter('t1', 'u2', 2_000, 'The contract is not signed.');
  });

  it('keeps one row per language for the same utterance', () => {
    store.putTranslation({ utteranceId: 'u1', lang: 'zh-Hans', text: '我们需要推迟发布。' });
    store.putTranslation({ utteranceId: 'u1', lang: 'ja', text: 'リリースを延期する必要があります。' });
    expect(store.getTranslation('u1', 'zh-Hans')?.text).toBe('我们需要推迟发布。');
    expect(store.getTranslation('u1', 'ja')?.text).toBe('リリースを延期する必要があります。');
    expect(store.getTranslation('u1', 'fr')).toBeNull();
    expect(store.listTranslations('m1').map((t) => t.lang)).toEqual(['ja', 'zh-Hans']);
    expect(store.listTranslations('m1', 'ja')).toHaveLength(1);
  });

  it('replaces the text when the same pair is stored again', () => {
    store.putTranslation({ utteranceId: 'u1', lang: 'zh-Hans', text: '旧的译文' });
    store.putTranslation({ utteranceId: 'u1', lang: 'zh-Hans', text: '新的译文在这里' });
    expect(store.listTranslations('m1', 'zh-Hans')).toEqual([{ utteranceId: 'u1', lang: 'zh-Hans', text: '新的译文在这里' }]);
    expect(store.search('新的译文')).toHaveLength(1);
    expect(store.search('旧的译文')).toHaveLength(0);
  });

  it('lists what is still untranslated in a language', () => {
    store.putTranslation({ utteranceId: 'u1', lang: 'zh-Hans', text: '我们需要推迟发布。' });
    expect(store.listUntranslated('t1', 'zh-Hans').map((u) => u.id)).toEqual(['u2']);
    expect(store.listUntranslated('t1', 'ja').map((u) => u.id)).toEqual(['u1', 'u2']);
  });

  it('rejects a translation for an unknown utterance', () => {
    expect(() => store.putTranslation({ utteranceId: 'nope', lang: 'ja', text: 'x' })).toThrow();
  });
});

describe('search', () => {
  beforeEach(() => {
    meeting('m1', 1_000);
    meeting('m2', 2_000);
    turn('m1', 't1', 0);
    turn('m1', 't2', 10_000, 'zh-Hans', ME.speakerKey);
    turn('m2', 't3', 0);
    utter('t1', 'u1', 0, 'We need to move the launch to Q2.');
    utter('t1', 'u2', 3_000, 'The vendor contract is not signed yet.');
    utter('t2', 'u3', 10_000, '我同意，不过我们得先通知销售团队。');
    utter('t3', 'u4', 0, 'Kubernetes migration: 100% done, see file_v2.');
    store.putTranslation({ utteranceId: 'u2', lang: 'zh-Hans', text: '供应商合同还没有签署。' });
    store.putTranslation({ utteranceId: 'u2', lang: 'ja', text: 'ベンダー契約はまだ署名されていません。' });
    store.putTranslation({ utteranceId: 'u3', lang: 'en', text: 'I agree, but we have to tell the sales team first.' });
  });

  it('finds utterance text, case-insensitively and by substring', () => {
    expect(store.search('VENDOR CONTR')).toEqual([
      { kind: 'utterance', meetingId: 'm1', turnId: 't1', utteranceId: 'u2', lang: 'en', text: 'The vendor contract is not signed yet.', startMs: 3_000 },
    ]);
  });

  it('finds translation text and reports the translation language', () => {
    expect(store.search('sales team')).toEqual([
      { kind: 'translation', meetingId: 'm1', turnId: 't2', utteranceId: 'u3', lang: 'en', text: 'I agree, but we have to tell the sales team first.', startMs: 10_000 },
    ]);
    expect(store.search('ベンダー契約').map((h) => [h.kind, h.lang])).toEqual([['translation', 'ja']]);
  });

  it('finds Chinese text, including two-character words', () => {
    expect(store.search('销售团队').map((h) => [h.kind, h.utteranceId, h.lang])).toEqual([['utterance', 'u3', 'zh-Hans']]);
    expect(store.search('合同').map((h) => [h.kind, h.utteranceId, h.lang])).toEqual([['translation', 'u2', 'zh-Hans']]);
    expect(store.search('销售').map((h) => h.utteranceId)).toEqual(['u3']);
  });

  it('requires every term to match in the same sentence', () => {
    expect(store.search('contract signed').map((h) => h.utteranceId)).toEqual(['u2']);
    expect(store.search('contract launch')).toEqual([]);
    expect(store.search('to Q2').map((h) => h.utteranceId)).toEqual(['u1']); // short terms
  });

  it('orders by newest meeting, then by position; original before translation', () => {
    store.putTranslation({ utteranceId: 'u1', lang: 'fr', text: 'Il faut reporter the launch.' });
    utter('t3', 'u5', 500, 'The launch party is on Friday.');
    expect(store.search('the launch').map((h) => [h.utteranceId, h.kind])).toEqual([
      ['u5', 'utterance'],
      ['u1', 'utterance'],
      ['u1', 'translation'],
    ]);
  });

  it('filters by meeting and by translation language, and honours the limit', () => {
    expect(store.search('signed', { meetingId: 'm2' })).toEqual([]);
    expect(store.search('签署', { meetingId: 'm1' })).toHaveLength(1);
    expect(store.search('署名', { translationLang: 'zh-Hans' })).toEqual([]);
    expect(store.search('署名', { translationLang: 'ja' })).toHaveLength(1);
    expect(store.search('e', { limit: 2 })).toHaveLength(2);
  });

  it('treats quotes, wildcards and operators as plain text', () => {
    expect(store.search('100%').map((h) => h.utteranceId)).toEqual(['u4']);
    expect(store.search('file_v2').map((h) => h.utteranceId)).toEqual(['u4']);
    expect(store.search('fileXv2')).toEqual([]);
    expect(store.search('5%')).toEqual([]);
    expect(store.search('"vendor" OR NOT*')).toEqual([]);
    expect(store.search('launch" OR "contract')).toEqual([]);
    // Same, on the full-text path (every term has three or more characters).
    expect(store.search('launch" NEAR "contract')).toEqual([]);
    expect(store.search('vendor* contract^2 -signed')).toEqual([]);
    expect(store.search('"vendor contract"').map((h) => h.utteranceId)).toEqual([]);
    expect(store.search('   ')).toEqual([]);
  });
});

describe('key points, notes, bookmarks, glossary', () => {
  it('stores key points and notes per language', () => {
    meeting('m1');
    const state = { speakers: { 'ch1:0': { points: [{ id: 'p1', text: '要点', sourceUtteranceIds: ['u1'] }] } }, decisions: [], actionItems: [] };
    store.putKeyPoints({ meetingId: 'm1', lang: 'zh-Hans', state, updatedAt: 5 });
    store.putKeyPoints({ meetingId: 'm1', lang: 'zh-Hans', state, updatedAt: 6 });
    expect(store.getKeyPoints('m1', 'zh-Hans')).toEqual({ meetingId: 'm1', lang: 'zh-Hans', state, updatedAt: 6 });
    expect(store.getKeyPoints('m1', 'en')).toBeNull();

    store.putNotes({ meetingId: 'm1', lang: 'en', markdown: '# Notes' });
    store.putNotes({ meetingId: 'm1', lang: 'zh-Hans', markdown: '# 纪要' });
    expect(store.getNotes('m1', 'zh-Hans')?.markdown).toBe('# 纪要');
    expect(store.getNotes('m1', 'en')?.markdown).toBe('# Notes');
  });

  it('lists bookmarks in time order', () => {
    meeting('m1');
    store.addBookmark({ meetingId: 'm1', atMs: 9_000, label: 'later' });
    store.addBookmark({ meetingId: 'm1', atMs: 2_000, label: 'earlier' });
    expect(store.listBookmarks('m1').map((b) => b.label)).toEqual(['earlier', 'later']);
  });

  it('keeps a global glossary', () => {
    const k8s = store.addGlossaryEntry({ term: 'Kubernetes', note: 'container platform' });
    store.addGlossaryEntry({ term: 'ARR' });
    // In the order added: earlier entries have priority when a provider's limit cuts the list.
    expect(store.listGlossary().map((g) => g.term)).toEqual(['Kubernetes', 'ARR']);
    expect(store.updateGlossaryEntry({ ...k8s, note: 'k8s' })).toBe(true);
    expect(store.listGlossary().find((g) => g.id === k8s.id)?.note).toBe('k8s');
    expect(store.removeGlossaryEntry(k8s.id)).toBe(true);
    expect(store.removeGlossaryEntry(k8s.id)).toBe(false);
  });
});

describe('transactions', () => {
  it('rolls back everything when the callback throws', () => {
    meeting('m1');
    expect(() =>
      store.transaction(() => {
        turn('m1', 't1', 0);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(store.listTurns('m1')).toEqual([]);
  });
});

describe('translation queries (M2-F)', () => {
  function mixed(): void {
    meeting('m');
    turn('m', 'a', 0);
    utter('a', 'a1', 0, 'One.');
    utter('a', 'a2', 1_000, 'Two.');
    turn('m', 'zh', 2_000, 'zh-Hans', ME.speakerKey);
    utter('zh', 'z1', 2_000, '我同意。');
    turn('m', 'b', 3_000);
    utter('b', 'b1', 3_000, 'Three.');
    turn('m', 'empty', 4_000);
  }

  it('lists a meeting\'s untranslated sentences in order, with speaker and language, skipping turns already in that language', () => {
    mixed();
    store.putTranslation({ utteranceId: 'a2', lang: 'zh-Hans', text: '二。' });
    const todo = store.listUntranslatedInMeeting('m', 'zh-Hans');
    expect(todo.map((u) => [u.id, u.turnId, u.speakerKey, u.sourceLang])).toEqual([
      ['a1', 'a', S1.speakerKey, 'en'],
      ['b1', 'b', S1.speakerKey, 'en'],
    ]);
    // Language codes compare case-insensitively, as `sameLang` does.
    expect(store.listUntranslatedInMeeting('m', 'ZH-HANS').map((u) => u.id)).not.toContain('z1');
    // Nor does it matter how the same language is spelled (M3-D-01): the turn is tagged zh-Hans.
    for (const lang of ['zh', 'zh_hans', 'cmn', 'zh-CN']) expect(store.listUntranslatedInMeeting('m', lang).map((u) => u.id)).not.toContain('z1');
    expect(store.listUntranslatedInMeeting('m', 'zh-Hant').map((u) => u.id)).toContain('z1');
    expect(store.listFullyTranslatedTurns('m', 'zh')).not.toContain('zh');
    // Another target language: the Chinese turn needs translating, and a translation into Chinese does not count.
    expect(store.listUntranslatedInMeeting('m', 'ja').map((u) => u.id)).toEqual(['a1', 'a2', 'z1', 'b1']);
    // One turn only.
    expect(store.listUntranslatedInMeeting('m', 'zh-Hans', 'b').map((u) => u.id)).toEqual(['b1']);
    expect(store.listUntranslatedInMeeting('m', 'zh-Hans', 'zh')).toEqual([]);
    expect(store.listUntranslatedInMeeting('other', 'zh-Hans')).toEqual([]);
  });

  it('returns the sentences said just before a given one, across turns, oldest first', () => {
    mixed();
    expect(store.listUtterancesBefore('b1', 6).map((u) => [u.id, u.speakerKey])).toEqual([
      ['a1', S1.speakerKey],
      ['a2', S1.speakerKey],
      ['z1', ME.speakerKey],
    ]);
    expect(store.listUtterancesBefore('b1', 2).map((u) => u.id)).toEqual(['a2', 'z1']);
    expect(store.listUtterancesBefore('a1', 6)).toEqual([]);
    expect(store.listUtterancesBefore('missing', 6)).toEqual([]);
    // Never from another meeting.
    meeting('m2', 2_000);
    turn('m2', 'x', 0);
    utter('x', 'x1', 500, 'Elsewhere.');
    expect(store.listUtterancesBefore('b1', 6).map((u) => u.id)).not.toContain('x1');
  });

  it('knows which turns are completely translated', () => {
    mixed();
    expect(store.listFullyTranslatedTurns('m', 'zh-Hans')).toEqual([]);
    store.putTranslation({ utteranceId: 'a1', lang: 'zh-Hans', text: '一。' });
    expect(store.listFullyTranslatedTurns('m', 'zh-Hans')).toEqual([]);
    store.putTranslation({ utteranceId: 'a2', lang: 'zh-Hans', text: '二。' });
    store.putTranslation({ utteranceId: 'b1', lang: 'ja', text: '三。' });
    // The Chinese turn and the empty turn never count.
    expect(store.listFullyTranslatedTurns('m', 'zh-Hans')).toEqual(['a']);
    expect(store.listFullyTranslatedTurns('m', 'ja')).toEqual(['b']);
  });

  it('sets the view of several turns at once and returns it with the meeting', () => {
    mixed();
    expect(store.setTurnsDisplayLang(['a', 'b', 'missing'], 'preferred')).toBe(2);
    expect(store.setTurnsDisplayLang(['a'], 'preferred')).toBe(0);
    store.putTranslation({ utteranceId: 'a1', lang: 'zh-Hans', text: '一。' });
    const detail = store.getMeetingDetail('m')!;
    expect(detail.turns.map((t) => [t.id, t.displayLang])).toEqual([
      ['a', 'preferred'],
      ['zh', 'source'],
      ['b', 'preferred'],
      ['empty', 'source'],
    ]);
    expect(detail.translations).toEqual([{ utteranceId: 'a1', lang: 'zh-Hans', text: '一。' }]);
    expect(store.setTurnsDisplayLang(['a'], 'source')).toBe(1);
    expect(store.getTurn('a')!.displayLang).toBe('source');
  });

  it('deleting a meeting removes its translations', () => {
    mixed();
    store.putTranslation({ utteranceId: 'a1', lang: 'zh-Hans', text: '一。' });
    store.deleteMeeting('m');
    expect(store.getTranslation('a1', 'zh-Hans')).toBeNull();
    expect(store.search('一。')).toEqual([]);
  });
});

describe('resetTranslatedView (M2-D-05)', () => {
  it('puts every translated turn of every meeting back to its source and keeps the translations', () => {
    meeting('m');
    turn('m', 'a', 0);
    utter('a', 'a1', 0, 'One.');
    turn('m', 'b', 1_000);
    meeting('n', 2_000);
    turn('n', 'c', 0);
    store.setTurnsDisplayLang(['a', 'c'], 'preferred');
    store.putTranslation({ utteranceId: 'a1', lang: 'zh-Hans', text: '一。' });
    expect([...store.resetTranslatedView()]).toEqual([['m', ['a']], ['n', ['c']]]);
    expect(['a', 'b', 'c'].map((id) => store.getTurn(id)!.displayLang)).toEqual(['source', 'source', 'source']);
    expect(store.getTranslation('a1', 'zh-Hans')?.text).toBe('一。');
    expect(store.resetTranslatedView().size).toBe(0);
  });
});
