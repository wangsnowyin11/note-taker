import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  citationHref,
  formatTimelinePosition,
  makeSnippet,
  matchRanges,
  nearestTurnId,
  searchTerms,
  utteranceIdFromHref,
  type AfterMeetingUiEvent,
} from '@shared/afterMeeting';
import { IDLE_SESSION, type SessionSnapshot, type Speaker } from '@shared/domain';
import { validators } from '../src/main/ipc/validate';
import { addBookmark, buildExport, removeBookmark, saveExport, searchMeetings, updateBookmark } from '../src/main/notes/meetingActions';
import { Store } from '../src/main/store';
import { MIGRATIONS } from '../src/main/store/migrations';

const SARAH: Speaker = { speakerKey: 'ch1:0', displayName: 'Sarah', isSelf: false, ordinal: 1 };
const PRIYA: Speaker = { speakerKey: 'ch1:1', displayName: null, isSelf: false, ordinal: 2 };

let store: Store;
beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => store.close());

function meeting(id: string, title: string, startedAt: number, sentences: [Speaker, string, string][], mode: 'live' | 'replay' = 'live'): void {
  store.createMeeting({ id, title, scenario: 'online', startedAt, sourceLang: 'en', preferredLang: 'zh-Hans', mode });
  store.ensureSpeaker(id, SARAH);
  store.ensureSpeaker(id, PRIYA);
  sentences.forEach(([speaker, lang, text], i) => {
    store.insertTurn({ id: `${id}-t${i}`, meetingId: id, speakerKey: speaker.speakerKey, sourceLang: lang, startMs: i * 10_000, endMs: null, displayLang: 'source' });
    store.insertUtterance({ id: `${id}-u${i}`, turnId: `${id}-t${i}`, startMs: i * 10_000, endMs: i * 10_000 + 4_000, text });
  });
  store.endMeeting(id, startedAt + 600_000);
}

describe('shared helpers', () => {
  it('finds the turn a moment belongs to', () => {
    const turns = [
      { id: 'a', startMs: 1_000, endMs: 4_000 },
      { id: 'b', startMs: 5_000, endMs: null },
      { id: 'c', startMs: 9_000, endMs: 12_000 },
    ];
    expect(nearestTurnId(0, turns)).toBe('a'); // before anyone spoke: the first turn
    expect(nearestTurnId(1_000, turns)).toBe('a');
    expect(nearestTurnId(4_500, turns)).toBe('a'); // in a pause: the turn before it
    expect(nearestTurnId(6_000, turns)).toBe('b');
    expect(nearestTurnId(99_000, turns)).toBe('c');
    expect(nearestTurnId(5, [])).toBeNull();
  });

  it('formats a position on the timeline', () => {
    expect([0, 5_400, 754_000, 3_723_000].map(formatTimelinePosition)).toEqual(['0:00', '0:05', '12:34', '1:02:03']);
  });

  it('round-trips a citation target', () => {
    expect(utteranceIdFromHref(citationHref('abc-1/x'))).toBe('abc-1/x');
    expect(utteranceIdFromHref('#u-')).toBeNull();
    expect(utteranceIdFromHref('https://example.com/#u-1')).toBeNull();
  });

  it('marks every occurrence of every term, case-insensitively, merged', () => {
    expect(searchTerms('  vendor   合同 ')).toEqual(['vendor', '合同']);
    expect(matchRanges('The Vendor contract. vendor!', ['vendor'])).toEqual([[4, 10], [21, 27]]);
    expect(matchRanges('合同的事情，合同', ['合同', '同的'])).toEqual([[0, 3], [6, 8]]);
    expect(matchRanges('nothing here', ['vendor'])).toEqual([]);
  });

  it('shortens a long sentence around its first match and keeps the highlight in the right place', () => {
    const text = `${'a'.repeat(200)} the vendor contract ${'b'.repeat(200)}`;
    const snippet = makeSnippet(text, ['vendor'], 30);
    expect(snippet.text.startsWith('…') && snippet.text.endsWith('…')).toBe(true);
    expect(snippet.text.length).toBeLessThan(90);
    expect(snippet.ranges).toHaveLength(1);
    expect(snippet.text.slice(...snippet.ranges[0]!)).toBe('vendor');
    // Short text is left whole; text without spaces is cut by characters.
    expect(makeSnippet('The vendor contract.', ['vendor'])).toEqual({ text: 'The vendor contract.', ranges: [[4, 10]] });
    const cjk = makeSnippet(`${'好'.repeat(150)}合同${'的'.repeat(150)}`, ['合同'], 20);
    expect(cjk.text.slice(...cjk.ranges[0]!)).toBe('合同');
    expect(cjk.text.length).toBeLessThan(60);
  });
});

describe('store: what M3 added', () => {
  it('is at the newest schema, and a version 2 database gains the new columns without losing rows', () => {
    expect(store.schemaVersion()).toBe(MIGRATIONS.length);
    expect(MIGRATIONS.length).toBe(6); // 3: the assistant tables; 4: after-the-meeting columns; 5: the M4 glossary's meeting column; 6: M4 search rows for notes and key points
  });

  it('records how a meeting was produced, and reads older rows as unknown', () => {
    meeting('live', 'Live one', 2_000, [], 'live');
    meeting('replay', 'Replay one', 1_000, [], 'replay');
    store.createMeeting({ id: 'old', title: 'Before M3', scenario: 'room', startedAt: 500, sourceLang: 'en', preferredLang: 'zh-Hans' });
    expect(store.listMeetings().map((m) => [m.id, m.mode])).toEqual([['live', 'live'], ['replay', 'replay'], ['old', undefined]]);
    expect(store.getMeetingDetail('replay')!.meeting.mode).toBe('replay');
  });

  it('gives bookmarks ids, keeps them in time order, and deletes them with the meeting', () => {
    meeting('m', 'M', 1_000, [[SARAH, 'en', 'Hello there.']]);
    const late = store.addBookmark({ meetingId: 'm', atMs: 9_000.6, label: 'late' });
    const early = store.addBookmark({ meetingId: 'm', atMs: 1_000, label: '' });
    expect(late).toEqual({ meetingId: 'm', atMs: 9_001, label: 'late', id: late.id });
    expect(store.listBookmarks('m').map((b) => b.id)).toEqual([early.id, late.id]);
    expect(store.getMeetingDetail('m')!.bookmarks).toEqual(store.listBookmarks('m'));
    expect(store.updateBookmarkLabel('m', early.id, 'now labelled')).toBe(true);
    expect(store.updateBookmarkLabel('other', early.id, 'x')).toBe(false);
    expect(store.removeBookmark('m', late.id)).toBe(true);
    expect(store.removeBookmark('m', late.id)).toBe(false);
    expect(store.listBookmarks('m')).toEqual([{ meetingId: 'm', atMs: 1_000, label: 'now labelled', id: early.id }]);
    store.deleteMeeting('m');
    expect(store.listBookmarks('m')).toEqual([]);
  });

  it('stores notes per language with the time they were written', () => {
    meeting('m', 'M', 1_000, []);
    store.putNotes({ meetingId: 'm', lang: 'zh-Hans', markdown: '## 总结' }, 5_000);
    store.putNotes({ meetingId: 'm', lang: 'en', markdown: '## Summary' }, 6_000);
    store.putNotes({ meetingId: 'm', lang: 'zh-Hans', markdown: '## 总结 2' }, 7_000);
    expect(store.listNotes('m')).toEqual([
      { meetingId: 'm', lang: 'en', markdown: '## Summary', updatedAt: 6_000 },
      { meetingId: 'm', lang: 'zh-Hans', markdown: '## 总结 2', updatedAt: 7_000 },
    ]);
  });
});

describe('bookmarks', () => {
  const setup = (session: Partial<SessionSnapshot> = {}) => {
    const events: AfterMeetingUiEvent[] = [];
    const deps = { store, getSession: () => ({ ...IDLE_SESSION, ...session }), broadcast: (e: AfterMeetingUiEvent) => events.push(e), now: () => 100_000 };
    return { deps, events };
  };

  it('marks "now" in a live session by the time since it started, and tells every window', () => {
    meeting('m', 'M', 1_000, [[SARAH, 'en', 'Hello there.']]);
    const { deps, events } = setup({ status: 'listening', mode: 'live', meetingId: 'm', startedAt: 40_000 });
    const bookmark = addBookmark(deps, { label: '  price   risk  ' });
    expect(bookmark).toMatchObject({ meetingId: 'm', atMs: 60_000, label: 'price risk' });
    expect(events).toEqual([{ type: 'bookmarks.changed', meetingId: 'm', bookmarks: [bookmark] }]);
  });

  it('marks "now" in a replay by the last sentence so far (a replay does not run in real time)', () => {
    meeting('m', 'M', 1_000, [[SARAH, 'en', 'One.'], [PRIYA, 'en', 'Two.']]);
    const { deps } = setup({ status: 'listening', mode: 'replay', meetingId: 'm', startedAt: 99_000 });
    expect(addBookmark(deps, {}).atMs).toBe(14_000);
  });

  it('can mark a given moment of a saved meeting, and refuses without a meeting', () => {
    meeting('m', 'M', 1_000, [[SARAH, 'en', 'One.']]);
    const { deps } = setup();
    expect(addBookmark(deps, { meetingId: 'm', atMs: 2_500 }).atMs).toBe(2_500);
    expect(() => addBookmark(deps, {})).toThrow('no meeting in progress');
    expect(() => addBookmark(deps, { meetingId: 'nope' })).toThrow('Unknown meeting');
    // A session that ended in an error is not "in progress".
    expect(() => addBookmark(setup({ status: 'error', meetingId: 'm' }).deps, {})).toThrow('no meeting in progress');
  });

  it('relabels and removes, with the complete list in each event', () => {
    meeting('m', 'M', 1_000, [[SARAH, 'en', 'One.']]);
    const { deps, events } = setup();
    const a = addBookmark(deps, { meetingId: 'm', atMs: 1_000 });
    const b = addBookmark(deps, { meetingId: 'm', atMs: 2_000 });
    expect(updateBookmark(deps, { meetingId: 'm', id: a.id, label: 'x'.repeat(200) }).label).toHaveLength(80);
    expect(() => updateBookmark(deps, { meetingId: 'm', id: 999, label: 'x' })).toThrow('Unknown bookmark');
    removeBookmark(deps, { meetingId: 'm', id: b.id });
    removeBookmark(deps, { meetingId: 'm', id: b.id }); // already gone: no event
    const last = events.at(-1)!;
    expect(events).toHaveLength(4);
    expect(last.type === 'bookmarks.changed' && last.bookmarks.map((x) => x.id)).toEqual([a.id]);
  });

  it('validates the commands', () => {
    expect(validators['bookmarks.add'](undefined)).toEqual({});
    expect(validators['bookmarks.add']({ meetingId: 'm', atMs: 5, label: 'x', extra: 1 })).toEqual({ meetingId: 'm', atMs: 5, label: 'x' });
    expect(() => validators['bookmarks.add']({ atMs: -1 })).toThrow('Invalid request');
    expect(() => validators['bookmarks.update']({ meetingId: 'm', id: 1 })).toThrow('Invalid request');
    expect(() => validators['bookmarks.remove']({ meetingId: 'm', id: 1.5 })).toThrow('Invalid request');
    expect(validators['notes.generate']({ meetingId: 'm', lang: 'zh-Hans' })).toEqual({ meetingId: 'm', lang: 'zh-Hans' });
    expect(() => validators['notes.generate']({ meetingId: 'm', lang: 'English please' })).toThrow('Invalid request');
    expect(validators['notes.export']({ meetingId: 'm', lang: null, includeTranscript: true })).toEqual({ meetingId: 'm', lang: null, includeTranscript: true });
    expect(() => validators['notes.export']({ meetingId: 'm', lang: null, includeTranscript: false })).toThrow('Invalid request');
    expect(validators['meetings.search']({ query: '  合同 ' })).toEqual({ query: '合同' });
    expect(() => validators['meetings.search']({ query: 'x'.repeat(201) })).toThrow('Invalid request');
  });
});

describe('search across meetings', () => {
  beforeEach(() => {
    meeting('new', 'Vendor review', 3_000, [
      [SARAH, 'en', 'The vendor contract is not signed yet.'],
      [PRIYA, 'zh-Hans', '我同意，不过我们得先通知销售团队。'],
      [SARAH, 'en', 'Legal sent the Vendor a new draft on Friday.'],
    ]);
    meeting('old', 'Weekly sync 周会', 1_000, [[PRIYA, 'zh-Hans', '合同的事情我周三之前给大家更新。'], [SARAH, 'en', 'Thanks, talk next week.']], 'replay');
    meeting('other', 'Budget', 2_000, [[SARAH, 'en', 'Nothing about that topic here.']]);
    store.putTranslation({ utteranceId: 'old-u0', lang: 'en', text: 'I will update everyone on the contract before Wednesday.' });
  });

  it('groups matches by meeting, newest first, with speaker, time and highlight', () => {
    const found = searchMeetings(store, 'vendor');
    expect(found.groups.map((g) => [g.meeting.id, g.totalHits, g.titleMatch])).toEqual([['new', 2, true]]);
    const [first, second] = found.groups[0]!.snippets;
    expect(first).toMatchObject({ utteranceId: 'new-u0', turnId: 'new-t0', startMs: 0, kind: 'utterance', lang: 'en', speaker: 'Sarah' });
    expect(first!.text.slice(...first!.ranges[0]!)).toBe('vendor');
    expect(second!.text.slice(...second!.ranges[0]!)).toBe('Vendor'); // case-insensitive
    expect(found.groups[0]!.titleRanges).toEqual([[0, 6]]);
    expect(found.groups[0]!.meeting.mode).toBe('live');
  });

  it('finds Chinese text by one or two characters, where the trigram index cannot help', () => {
    const two = searchMeetings(store, '合同');
    expect(two.groups.map((g) => g.meeting.id)).toEqual(['old']);
    expect(two.groups[0]!.snippets[0]).toMatchObject({ utteranceId: 'old-u0', lang: 'zh-Hans', speaker: 'Speaker 2' });
    expect(two.groups[0]!.snippets[0]!.ranges).toEqual([[0, 2]]);
    const one = searchMeetings(store, '销');
    expect(one.groups.map((g) => [g.meeting.id, g.snippets[0]!.utteranceId])).toEqual([['new', 'new-u1']]);
    // Three and more characters go through the index and give the same kind of answer.
    expect(searchMeetings(store, '销售团队').groups[0]!.snippets[0]!.utteranceId).toBe('new-u1');
    expect(searchMeetings(store, '周会').groups.map((g) => [g.meeting.id, g.titleMatch, g.totalHits])).toEqual([['old', true, 0]]);
  });

  it('searches stored translations too, and says so', () => {
    const found = searchMeetings(store, 'wednesday');
    expect(found.groups).toHaveLength(1);
    expect(found.groups[0]!.snippets[0]).toMatchObject({ kind: 'translation', lang: 'en', utteranceId: 'old-u0', speaker: 'Speaker 2' });
  });

  it('needs every word of the query in the same sentence; a title alone also counts', () => {
    expect(searchMeetings(store, 'vendor friday').groups[0]!.snippets.map((s) => s.utteranceId)).toEqual(['new-u2']);
    expect(searchMeetings(store, 'vendor wednesday').groups).toEqual([]);
    expect(searchMeetings(store, 'budget').groups.map((g) => [g.meeting.id, g.titleMatch, g.totalHits])).toEqual([['other', true, 0]]);
    expect(searchMeetings(store, '   ').groups).toEqual([]);
    expect(searchMeetings(store, '100%_').groups).toEqual([]); // LIKE wildcards are plain characters
  });

  it('shows only the first matches of a meeting but counts them all', () => {
    meeting('many', 'Many', 9_000, Array.from({ length: 12 }, (_, i): [Speaker, string, string] => [SARAH, 'en', `Budget line number ${i}.`]));
    const group = searchMeetings(store, 'budget line').groups[0]!;
    expect(group.meeting.id).toBe('many');
    expect(group.totalHits).toBe(12);
    expect(group.snippets.map((s) => s.utteranceId)).toEqual(['many-u0', 'many-u1', 'many-u2', 'many-u3', 'many-u4']);
  });

  it('stays fast on a store with hundreds of meetings', () => {
    const big = new Store(':memory:');
    try {
      const words = ['launch', 'vendor', 'budget', 'contract', 'review', 'pricing', 'roadmap', 'customer', 'hiring', 'deadline'];
      const cjk = ['合同', '销售团队', '发布计划', '预算', '客户反馈', '周三之前', '下个季度'];
      big.transaction(() => {
        for (let m = 0; m < 300; m++) {
          const id = `m${m}`;
          big.createMeeting({ id, title: `Meeting ${m} ${words[m % words.length]}`, scenario: 'online', startedAt: m * 1_000, sourceLang: 'en', preferredLang: 'zh-Hans', mode: 'live' });
          big.ensureSpeaker(id, SARAH);
          for (let t = 0; t < 40; t++) {
            const turnId = `${id}-t${t}`;
            big.insertTurn({ id: turnId, meetingId: id, speakerKey: SARAH.speakerKey, sourceLang: t % 5 === 0 ? 'zh-Hans' : 'en', startMs: t * 5_000, endMs: null, displayLang: 'source' });
            for (let u = 0; u < 5; u++) {
              const n = m * 200 + t * 5 + u;
              const text = t % 5 === 0 ? `我们讨论${cjk[n % cjk.length]}，还有${cjk[(n + 3) % cjk.length]}的安排。` : `We talked about the ${words[n % words.length]} and the ${words[(n * 7 + 1) % words.length]} for next quarter, item ${n}.`;
              big.insertUtterance({ id: `${id}-u${t}-${u}`, turnId, startMs: t * 5_000 + u * 900, endMs: t * 5_000 + u * 900 + 800, text });
            }
          }
        }
      });
      // 300 meetings, 60,000 sentences.
      const time = (query: string): { ms: number; groups: number; hits: number } => {
        const t0 = performance.now();
        const found = searchMeetings(big, query);
        return { ms: performance.now() - t0, groups: found.groups.length, hits: found.groups.reduce((n, g) => n + g.totalHits, 0) };
      };
      const results = { rare: time('item 31337'), common: time('vendor'), twoWords: time('budget review'), cjk2: time('合同'), cjk1: time('预'), cjk4: time('销售团队'), none: time('zzzqqq') };
      console.log('search timings on 300 meetings / 60,000 sentences (ms):', Object.fromEntries(Object.entries(results).map(([k, v]) => [k, `${v.ms.toFixed(0)} ms, ${v.hits} hits in ${v.groups} meetings`])));
      expect(results.rare.hits).toBe(1);
      expect(results.common.groups).toBe(50); // capped at the 50 newest meetings
      expect(results.cjk2.hits).toBeGreaterThan(500); // counted over the 50 meetings shown
      expect(results.none.hits).toBe(0);
      for (const r of Object.values(results)) expect(r.ms).toBeLessThan(1_500);
    } finally {
      big.close();
    }
  });
});

describe('copy and export', () => {
  beforeEach(() => {
    meeting('m', 'Vendor: review', 1_000, [[SARAH, 'en', 'The vendor contract is not signed yet.']]);
    store.putNotes({ meetingId: 'm', lang: 'zh-Hans', markdown: '## 总结\n\n- 合同未签 [0:00](#u-m-u0)' }, 2_000);
  });
  const deps = () => ({ store, formatDate: () => 'DATE' });

  it('builds the notes alone, the notes with the transcript, or the transcript alone', () => {
    const notesOnly = buildExport(deps(), { meetingId: 'm', lang: 'zh-Hans', includeTranscript: false });
    expect(notesOnly.fileName).toBe('Vendor review.md');
    expect(notesOnly.markdown).toContain('- 合同未签 (0:00)');
    expect(notesOnly.markdown).not.toContain('## Transcript');
    expect(buildExport(deps(), { meetingId: 'm', lang: 'ZH-hans', includeTranscript: true }).markdown).toMatch(/合同未签[\s\S]*## Transcript[\s\S]*\*\*Sarah\*\* · 0:00/);
    const transcriptOnly = buildExport(deps(), { meetingId: 'm', lang: null, includeTranscript: true }).markdown;
    expect(transcriptOnly).toContain('## Transcript');
    expect(transcriptOnly).not.toContain('总结');
    expect(() => buildExport(deps(), { meetingId: 'm', lang: 'ja', includeTranscript: false })).toThrow('no notes in that language');
    expect(() => buildExport(deps(), { meetingId: 'nope', lang: null, includeTranscript: true })).toThrow('Unknown meeting');
  });

  it('saves to the file the user picked, and writes nothing when the dialog is cancelled', async () => {
    const writeFile = vi.fn(async () => undefined);
    const chooseFile = vi.fn(async (name: string) => `/tmp/${name}`);
    const req = { meetingId: 'm', lang: 'zh-Hans', includeTranscript: false };
    await expect(saveExport({ ...deps(), chooseFile, writeFile }, req)).resolves.toEqual({ saved: true, path: '/tmp/Vendor review.md' });
    expect(chooseFile).toHaveBeenCalledWith('Vendor review.md');
    expect(writeFile).toHaveBeenCalledExactlyOnceWith('/tmp/Vendor review.md', expect.stringContaining('# Vendor: review'));
    writeFile.mockClear();
    await expect(saveExport({ ...deps(), chooseFile: async () => null, writeFile }, req)).resolves.toEqual({ saved: false });
    expect(writeFile).not.toHaveBeenCalled();
  });
});
