import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AfterMeetingUiEvent, NotesEntry } from '@shared/afterMeeting';
import { NOTES_MODEL } from '@shared/afterMeeting';
import type { Speaker } from '@shared/domain';
import { DEFAULT_SETTINGS } from '@shared/settings';
import { FakeLlmClient, type FakeScript } from '../src/main/llm/fakeClient';
import { LlmFailure } from '../src/main/llm/types';
import { linkCitations, renderNotes, withoutOpenReference } from '../src/main/notes/citations';
import { exportFileName, exportMarkdown, plainCitations } from '../src/main/notes/exportMarkdown';
import { fakeNotesAnswer, isNotesRequest } from '../src/main/notes/fakeNotes';
import { NotesService, type NotesRunStats } from '../src/main/notes/notesService';
import { CHUNK_TOKENS, notesSystemPrompt, NOTES_PROMPT_MARKER, PART_PROMPT_MARKER, SINGLE_REQUEST_TOKENS } from '../src/main/notes/prompt';
import { bookmarkLines, chunkTurns, dominantLang, estimateTokens, keyPointLines, numberTranscript } from '../src/main/notes/transcript';
import { Store } from '../src/main/store';

const ME: Speaker = { speakerKey: 'ch0:0', displayName: null, isSelf: true, ordinal: 0 };
const SARAH: Speaker = { speakerKey: 'ch1:0', displayName: 'Sarah', isSelf: false, ordinal: 1 };
const S2: Speaker = { speakerKey: 'ch1:1', displayName: null, isSelf: false, ordinal: 2 };

let store: Store;
beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => store.close());

/** A small meeting: Sarah (en), Speaker 2 (zh-Hans), Me (en). */
function meeting(id = 'm1', options: { sentencesPerTurn?: number; turns?: number; text?: string } = {}): string {
  store.createMeeting({ id, title: 'Launch sync', scenario: 'online', startedAt: Date.UTC(2026, 10, 29, 10, 0), sourceLang: 'en', preferredLang: 'zh-Hans', mode: 'live' });
  for (const s of [ME, SARAH, S2]) store.ensureSpeaker(id, s);
  const speakers = [SARAH, S2, ME];
  const turns = options.turns ?? 3;
  let n = 0;
  for (let t = 0; t < turns; t++) {
    const speaker = speakers[t % 3]!;
    const turnId = `${id}-t${t}`;
    store.insertTurn({ id: turnId, meetingId: id, speakerKey: speaker.speakerKey, sourceLang: speaker === S2 ? 'zh-Hans' : 'en', startMs: t * 10_000, endMs: null, displayLang: 'source' });
    for (let u = 0; u < (options.sentencesPerTurn ?? 2); u++) {
      const text = options.text ?? (speaker === S2 ? `我同意，第${n}点要先通知销售团队。` : `We need to move the launch to Q2, point ${n}.`);
      store.insertUtterance({ id: `${id}-u${n}`, turnId, startMs: t * 10_000 + u * 3_000, endMs: t * 10_000 + u * 3_000 + 2_500, text });
      n++;
    }
  }
  store.endMeeting(id, Date.UTC(2026, 10, 29, 10, 30));
  return id;
}

describe('the transcript the notes model reads', () => {
  it('numbers every sentence, names the speaker and gives each turn its language', () => {
    meeting();
    const numbered = numberTranscript(store.getMeetingDetail('m1')!);
    expect(numbered.sentences).toBe(6);
    expect(numbered.turns.map((t) => t.text)).toEqual([
      'Sarah (en) 0:00:\n[s1] We need to move the launch to Q2, point 0.\n[s2] We need to move the launch to Q2, point 1.',
      'Speaker 2 (zh-Hans) 0:10:\n[s3] 我同意，第2点要先通知销售团队。\n[s4] 我同意，第3点要先通知销售团队。',
      'Me (en) 0:20:\n[s5] We need to move the launch to Q2, point 4.\n[s6] We need to move the launch to Q2, point 5.',
    ]);
    expect(numbered.refs.get(4)).toEqual({ utteranceId: 'm1-u3', startMs: 13_000 });
    expect(numbered.turns.map((t) => t.firstRef)).toEqual([1, 3, 5]);
    expect(dominantLang(store.getMeetingDetail('m1')!)).toBe('en');
  });

  it('never assumes a language: an all-Chinese meeting is Chinese', () => {
    store.createMeeting({ id: 'zh', title: '周会', scenario: 'room', startedAt: 1, sourceLang: 'auto', preferredLang: 'en' });
    store.ensureSpeaker('zh', S2);
    store.insertTurn({ id: 'zt', meetingId: 'zh', speakerKey: S2.speakerKey, sourceLang: 'zh-Hans', startMs: 0, endMs: null, displayLang: 'source' });
    store.insertUtterance({ id: 'zu', turnId: 'zt', startMs: 0, endMs: 1, text: '合同的事情我周三之前给大家更新。' });
    expect(dominantLang(store.getMeetingDetail('zh')!)).toBe('zh-Hans');
  });

  it('estimates tokens on the high side for Latin and CJK text', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a'.repeat(360))).toBe(100);
    expect(estimateTokens('合同'.repeat(50))).toBe(130);
    expect(estimateTokens('We agreed 我同意')).toBeGreaterThan(6);
  });

  it('cuts a long meeting at turn boundaries, never inside a turn', () => {
    meeting('long', { turns: 9, sentencesPerTurn: 4 });
    const numbered = numberTranscript(store.getMeetingDetail('long')!);
    const budget = Math.max(...numbered.turns.map((t) => t.tokens)) * 2;
    const chunks = chunkTurns(numbered.turns, budget);
    expect(chunks.flat()).toEqual(numbered.turns); // every turn once, in order, whole
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.length).toBeLessThan(9);
    for (const chunk of chunks) expect(chunk.reduce((n, t) => n + t.tokens, 0)).toBeLessThanOrEqual(budget);
    // Greedy: a chunk plus the first turn of the next one would not have fitted.
    chunks.slice(0, -1).forEach((chunk, i) => expect(chunk.reduce((n, t) => n + t.tokens, 0) + chunks[i + 1]![0]!.tokens).toBeGreaterThan(budget));
    // A single turn larger than the budget is still one piece.
    expect(chunkTurns(numbered.turns, 1).map((c) => c.length)).toEqual(Array(9).fill(1));
    expect(chunkTurns([], 100)).toEqual([]);
  });

  it('describes bookmarks by their time, label and the sentence being said then', () => {
    meeting();
    const a = store.addBookmark({ meetingId: 'm1', atMs: 14_000, label: 'pricing "risk"' });
    const b = store.addBookmark({ meetingId: 'm1', atMs: 500, label: '' });
    const detail = store.getMeetingDetail('m1')!;
    expect(bookmarkLines([b, a], detail, numberTranscript(detail))).toEqual(['- 0:00 (being said then: s1)', `- 0:14 "pricing 'risk'" (being said then: s4)`]);
  });

  it('turns stored key points into lines with names instead of speaker keys', () => {
    const names = new Map([[SARAH.speakerKey, 'Sarah']]);
    expect(
      keyPointLines(
        {
          speakers: { [SARAH.speakerKey]: { points: [{ id: 'k1', text: 'Wants launch moved to Q2', sourceUtteranceIds: [] }] } },
          decisions: [{ id: 'd1', text: 'Move to Q2', sourceUtteranceIds: [] }],
          actionItems: [{ id: 'a1', owner: SARAH.speakerKey, text: 'Tell sales', due: 'Friday' }, { id: 'a2', owner: null, text: 'Update the plan', due: null }],
        },
        names,
      ),
    ).toEqual(['- Sarah: Wants launch moved to Q2', '- Decision: Move to Q2', '- Action (Sarah): Tell sales (due Friday)', '- Action: Update the plan']);
  });
});

describe('the notes prompt', () => {
  it('asks for the target language by name and code, the five sections and exact sentence references', () => {
    const prompt = notesSystemPrompt('zh-Hans');
    expect(prompt.startsWith(NOTES_PROMPT_MARKER)).toBe(true);
    expect(prompt).toContain('Chinese');
    expect(prompt).toContain('(zh-Hans)');
    for (const part of ['Summary', 'Key points by person', 'Decisions', 'Action items', 'Bookmarked moments', '[s12]', '<reader>', 'first person']) expect(prompt).toContain(part);
    // The same instructions for any language: nothing is written for English only.
    expect(notesSystemPrompt('ja').replace(/Japanese|\(ja\)/g, '')).toBe(prompt.replace(/Chinese \(Simplified\)|Simplified Chinese|Chinese|\(zh-Hans\)/g, ''));
  });
});

describe('citations', () => {
  const refs = new Map([
    [1, { utteranceId: 'u-a', startMs: 5_000 }],
    [12, { utteranceId: 'u-b', startMs: 754_000 }],
  ]);

  it('turns references into links that carry the time and the sentence', () => {
    expect(linkCitations('- Move the launch [s1][s12]', refs)).toBe('- Move the launch [0:05](#u-u-a)[12:34](#u-u-b)');
    expect(linkCitations('- Both [s1, s12] and [S12；s1]', refs)).toBe('- Both [0:05](#u-u-a) [12:34](#u-u-b) and [12:34](#u-u-b) [0:05](#u-u-a)');
  });

  it('drops a reference to a sentence that does not exist, and leaves other brackets alone', () => {
    expect(linkCitations('- Invented [s99] [s1]', refs)).toBe('- Invented  [0:05](#u-u-a)');
    expect(linkCitations('See [the plan] and [1] and [section 2]', refs)).toBe('See [the plan] and [1] and [section 2]');
  });

  it('holds back a reference that is still arriving while streaming', () => {
    expect(withoutOpenReference('- Point [s1')).toBe('- Point ');
    expect(withoutOpenReference('- Point [s1, s')).toBe('- Point ');
    expect(withoutOpenReference('- Point [')).toBe('- Point ');
    expect(withoutOpenReference('- Point [s1]')).toBe('- Point [s1]');
    expect(renderNotes('## 总结\n\n- 要点 [s1', refs, true)).toBe('## 总结\n\n- 要点');
    expect(renderNotes('```markdown\n## 总结\n\n\n\n- 要点 [s1]  \n```', refs, false)).toBe('## 总结\n\n- 要点 [0:05](#u-u-a)');
  });
});

/* -------------------------------------------------------------- the service */

function service(script?: FakeScript, settings: Partial<typeof DEFAULT_SETTINGS> = {}) {
  const llm = new FakeLlmClient(script ?? ((req) => ({ ...fakeNotesAnswer(req), firstDelayMs: 0, chunkDelayMs: 0 })));
  const events: AfterMeetingUiEvent[] = [];
  const runs: NotesRunStats[] = [];
  let clock = 1_000_000;
  const notes = new NotesService({
    store,
    llm,
    broadcast: (event) => events.push(event),
    getSettings: () => ({ ...DEFAULT_SETTINGS, ...settings }),
    now: () => (clock += 50),
    onRun: (stats) => runs.push(stats),
  });
  const done = (meetingId: string, lang: string): Promise<NotesEntry> =>
    vi.waitFor(() => {
      const last = events.filter((e) => e.type === 'notes.progress' && e.meetingId === meetingId && e.entry.lang === lang).at(-1);
      if (!last || last.type !== 'notes.progress' || last.entry.state === 'generating') throw new Error('still writing');
      return last.entry;
    });
  return { notes, llm, events, runs, done };
}

describe('NotesService', () => {
  it('writes the notes in one request, streams them, links the citations and stores them per language', async () => {
    meeting();
    store.addBookmark({ meetingId: 'm1', atMs: 14_000, label: 'pricing' });
    const { notes, llm, events, runs, done } = service();
    await notes.generate('m1', 'zh-Hans');
    expect(notes.isGenerating('m1', 'zh-Hans')).toBe(true);
    const entry = await done('m1', 'zh-Hans');

    expect(llm.requests).toHaveLength(1);
    const req = llm.requests[0]!;
    expect(req.model).toBe(NOTES_MODEL);
    expect(req.reasoning).toBe('none');
    expect(req.system).toBe(notesSystemPrompt('zh-Hans'));
    const user = req.messages[0]!.content;
    expect(user).toContain('<meeting title="Launch sync"');
    expect(user).toContain('<speakers>Sarah, Speaker 2, Me</speakers>');
    expect(user).toContain('<reader speaker="Me"'); // the notes are for this speaker: first person
    expect(user).toContain('[s3] 我同意，第2点要先通知销售团队。');
    expect(user).toContain('- 0:14 "pricing" (being said then: s4)');
    expect(user).not.toContain('key_points_so_far'); // none stored

    expect(entry.state).toBe('done');
    expect(entry.markdown).toContain('## Summary ⟦zh-Hans⟧');
    expect(entry.markdown).toContain('### Sarah');
    expect(entry.markdown).toMatch(/\[0:00\]\(#u-m1-u0\)/); // [s1]
    expect(entry.markdown).not.toContain('[s'); // every reference linked or dropped, the invented [s99999] included
    expect(entry.markdown).toContain('**0:14 "pricing"** [0:13](#u-m1-u3)');
    expect(store.getNotes('m1', 'zh-Hans')?.markdown).toBe(entry.markdown);
    expect(notes.view('m1').entries).toEqual([{ lang: 'zh-Hans', state: 'done', markdown: entry.markdown, updatedAt: entry.updatedAt }]);

    // Progress: started empty, grew, ended with the stored text; every step is the complete text so far.
    const progress = events.flatMap((e) => (e.type === 'notes.progress' ? [e.entry] : []));
    expect(progress[0]).toMatchObject({ state: 'generating', markdown: '' });
    expect(progress.at(-1)).toMatchObject({ state: 'done' });
    for (let i = 2; i < progress.length - 1; i++) expect(progress[i]!.markdown.length).toBeGreaterThanOrEqual(progress[i - 1]!.markdown.length - 12);

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ ok: true, requests: 1, sentences: 6, lang: 'zh-Hans', model: NOTES_MODEL, backend: 'fake' });
    expect(runs[0]!.firstTextMs).not.toBeNull();
  });

  it('passes stored key points along, with names', async () => {
    meeting();
    store.putKeyPoints({
      meetingId: 'm1',
      lang: 'zh-Hans',
      updatedAt: 1,
      state: { speakers: { [SARAH.speakerKey]: { points: [{ id: 'k', text: '希望把发布推到 Q2', sourceUtteranceIds: [] }] } }, decisions: [], actionItems: [] },
    });
    const { notes, llm, done } = service();
    await notes.generate('m1', 'zh-Hans');
    await done('m1', 'zh-Hans');
    expect(llm.requests[0]!.messages[0]!.content).toContain('<key_points_so_far');
    expect(llm.requests[0]!.messages[0]!.content).toContain('- Sarah: 希望把发布推到 Q2');
  });

  it('condenses a very long meeting part by part, two requests at a time, then writes the notes from the parts', async () => {
    // About 3.4 times the single-request budget.
    const sentence = 'word '.repeat(700).trim() + '.';
    const turnsNeeded = Math.ceil((SINGLE_REQUEST_TOKENS * 3.4) / (estimateTokens(sentence) * 2));
    meeting('long', { turns: turnsNeeded, sentencesPerTurn: 2, text: sentence });
    const numbered = numberTranscript(store.getMeetingDetail('long')!);
    expect(numbered.tokens).toBeGreaterThan(SINGLE_REQUEST_TOKENS);
    const expectedParts = chunkTurns(numbered.turns, CHUNK_TOKENS).length;
    expect(expectedParts).toBeGreaterThan(4);

    const { notes, llm, runs, done } = service((req) => ({ ...fakeNotesAnswer(req), firstDelayMs: 2, chunkDelayMs: 0 }));
    await notes.generate('long', 'zh-Hans');
    const entry = await done('long', 'zh-Hans');
    expect(entry.state).toBe('done');
    expect(llm.requests).toHaveLength(expectedParts + 1);
    const parts = llm.requests.slice(0, -1);
    expect(parts.every((r) => r.system.startsWith(PART_PROMPT_MARKER) && r.model === NOTES_MODEL)).toBe(true);
    expect(parts.every((r) => estimateTokens(r.messages[0]!.content) < CHUNK_TOKENS + 600)).toBe(true);
    expect(llm.maxActive).toBe(2);
    const merge = llm.requests.at(-1)!;
    expect(merge.system.startsWith(NOTES_PROMPT_MARKER)).toBe(true);
    expect(merge.messages[0]!.content).toContain(`<part number="${expectedParts}">`);
    expect(merge.messages[0]!.content).not.toContain(sentence); // the transcript itself is not sent again
    expect(runs[0]).toMatchObject({ ok: true, requests: expectedParts + 1 });
  });

  it('keeps the notes that were stored when a rewrite fails, and says why', async () => {
    meeting();
    const { notes, llm, done } = service();
    await notes.generate('m1', 'zh-Hans');
    const first = await done('m1', 'zh-Hans');
    llm.setScript(() => ({ chunks: ['## Sum'], error: new LlmFailure('usage-limit') }));
    await notes.generate('m1', 'zh-Hans');
    const failed = await vi.waitFor(() => {
      const entry = notes.view('m1').entries[0]!;
      if (entry.state !== 'failed') throw new Error('not yet');
      return entry;
    });
    expect(failed.error?.code).toBe('usage-limit');
    expect(failed.markdown).toBe(first.markdown);
    expect(store.getNotes('m1', 'zh-Hans')?.markdown).toBe(first.markdown);
    // A new attempt clears the failure.
    llm.setScript((req) => ({ ...fakeNotesAnswer(req), firstDelayMs: 0, chunkDelayMs: 0 }));
    await notes.generate('m1', 'zh-Hans');
    await vi.waitFor(() => expect(notes.view('m1').entries[0]!.state).toBe('done'));
  });

  it('ignores a second request while one is running, and can be stopped', async () => {
    meeting();
    const { notes, llm, events } = service((req) => ({ ...fakeNotesAnswer(req), firstDelayMs: 30, chunkDelayMs: 5 }));
    await notes.generate('m1', 'zh-Hans');
    await notes.generate('m1', 'zh-Hans');
    expect(llm.requests.length).toBeLessThanOrEqual(1);
    notes.cancel('m1', 'zh-Hans');
    await vi.waitFor(() => expect(notes.isGenerating('m1', 'zh-Hans')).toBe(false));
    expect(store.getNotes('m1', 'zh-Hans')).toBeNull();
    const last = events.at(-1)!;
    expect(last.type === 'notes.progress' && last.entry.state).toBe('failed');
    expect(last.type === 'notes.progress' && last.entry.error?.code).toBe('aborted');
    expect(notes.view('m1').entries).toEqual([]); // a cancelled first run leaves nothing behind
  });

  it('refuses a meeting with no captions or an unknown one, without calling the model', () => {
    store.createMeeting({ id: 'empty', title: 'Empty', scenario: 'room', startedAt: 1, sourceLang: 'en', preferredLang: 'zh-Hans' });
    const { notes, llm } = service();
    expect(() => notes.generate('empty', 'zh-Hans')).toThrow(/nothing to write notes from/);
    expect(() => notes.generate('nope', 'zh-Hans')).toThrow('Unknown meeting');
    expect(llm.requests).toHaveLength(0);
  });

  it('writes notes by itself when a live meeting ends, but not for a replay, an empty meeting or with the setting off', async () => {
    meeting();
    store.createMeeting({ id: 'empty', title: 'Empty', scenario: 'room', startedAt: 1, sourceLang: 'en', preferredLang: 'zh-Hans' });
    const on = service();
    on.notes.onSessionEnded('m1', 'replay');
    on.notes.onSessionEnded('empty', 'live');
    on.notes.onSessionEnded('gone', 'live');
    expect(on.llm.requests).toHaveLength(0);
    on.notes.onSessionEnded('m1', 'live');
    await on.done('m1', 'zh-Hans');
    expect(on.llm.requests).toHaveLength(1);

    const off = service(undefined, { autoNotes: false });
    off.notes.onSessionEnded('m1', 'live');
    expect(off.llm.requests).toHaveLength(0);
  });

  it('also writes them in the meeting language when asked, as a second request', async () => {
    meeting();
    const { notes, llm, done } = service(undefined, { notesAlsoInMeetingLang: true });
    notes.onSessionEnded('m1', 'live');
    await done('m1', 'zh-Hans');
    await done('m1', 'en');
    expect(llm.requests.map((r) => r.system)).toEqual([notesSystemPrompt('zh-Hans'), notesSystemPrompt('en')]);
    expect(notes.view('m1').entries.map((e) => e.lang)).toEqual(['en', 'zh-Hans']);
    // Not twice when the meeting was held in my language.
    const same = service(undefined, { notesAlsoInMeetingLang: true, preferredLang: 'en' });
    expect(same.notes.languagesFor(store.getMeetingDetail('m1')!)).toEqual(['en']);
  });

  it('the dev fake recognises notes requests and nothing else', () => {
    expect(isNotesRequest({ system: notesSystemPrompt('en') })).toBe(true);
    expect(isNotesRequest({ system: 'You translate sentences.' })).toBe(false);
  });
});

describe('export', () => {
  it('writes a header, the notes with citations as plain times, and optionally the transcript with translations and bookmarks', () => {
    meeting();
    store.putTranslation({ utteranceId: 'm1-u0', lang: 'zh-Hans', text: '我们需要把发布推到第二季度，第0点。' });
    store.putTranslation({ utteranceId: 'm1-u1', lang: 'zh-Hans', text: '我们需要把发布推到第二季度，第1点。' });
    store.putTranslation({ utteranceId: 'm1-u4', lang: 'zh-Hans', text: '只翻译了这个回合的一句。' });
    const mark = store.addBookmark({ meetingId: 'm1', atMs: 11_000, label: 'check this' });
    const detail = store.getMeetingDetail('m1')!;
    const notes = '## 总结\n\n- 发布推迟 [0:00](#u-m1-u0) [0:13](#u-m1-u3)';
    const formatDate = (): string => '29 Nov 2026, 10:00';

    const notesOnly = exportMarkdown({ detail, notesMarkdown: notes, includeTranscript: false, bookmarks: [mark], formatDate });
    expect(notesOnly).toBe('# Launch sync\n\n29 Nov 2026, 10:00 · 30 min · Sarah, Speaker 2, Me\n\n## 总结\n\n- 发布推迟 (0:00, 0:13)\n');

    const full = exportMarkdown({ detail, notesMarkdown: notes, includeTranscript: true, bookmarks: [mark], formatDate });
    expect(full).toContain('## Transcript\n\n**Sarah** · 0:00\n\nWe need to move the launch to Q2, point 0. We need to move the launch to Q2, point 1.\n\n> zh-Hans: 我们需要把发布推到第二季度，第0点。 我们需要把发布推到第二季度，第1点。');
    expect(full).toContain('> ★ Bookmark 0:11: check this\n\n**Speaker 2** · 0:10');
    // A turn that is only partly translated is exported in its original alone.
    expect(full).not.toContain('只翻译了这个回合的一句');
    expect(full.endsWith('point 5.\n')).toBe(true);

    expect(exportMarkdown({ detail, notesMarkdown: null, includeTranscript: true, bookmarks: [], formatDate })).not.toContain('总结');
    expect(plainCitations('a [1:02:03](#u-x) b [the plan](https://example.com)')).toBe('a (1:02:03) b [the plan](https://example.com)');
  });

  it('suggests a file name a file system accepts', () => {
    expect(exportFileName('Q4: plan / "review"?')).toBe('Q4 plan review.md');
    expect(exportFileName('周会 – 发布计划')).toBe('周会 – 发布计划.md');
    expect(exportFileName('///')).toBe('Meeting.md');
  });
});
