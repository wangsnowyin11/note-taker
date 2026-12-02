/**
 * M4: the glossary, "this is me", and the context every Claude feature shares.
 * No network, no model: prompts are inspected as text.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppEvent, Speaker } from '@shared/index';
import {
  GLOSSARY_MAX_ENTRIES,
  GLOSSARY_NOTE_MAX,
  GLOSSARY_TERM_MAX,
  MEETING_GLOSSARY_MAX_ENTRIES,
  cleanGlossaryInput,
  estimateTermTokens,
  formatGlossaryText,
  parseGlossaryLine,
  parseGlossaryText,
  planKeyterms,
  soundsLikeOf,
} from '@shared/glossary';
import { AssistantService } from '../src/main/assistant/assistantService';
import { askSystemPrompt, explainSystemPrompt } from '../src/main/assistant/prompts';
import { GlossaryService } from '../src/main/glossary';
import { buildCatchUpPrompt, catchUpSystemPrompt } from '../src/main/insights/catchUp';
import { buildKeyPointsRequest, keyPointsSystemPrompt } from '../src/main/insights/keyPointsPrompt';
import { emptyKeyPoints } from '../src/main/insights/keyPointsState';
import { validators } from '../src/main/ipc/validate';
import { FakeLlmClient } from '../src/main/llm/fakeClient';
import {
  GLOSSARY_RULE,
  glossaryBlock,
  glossaryIn,
  glossaryWithin,
  meetingGlossary,
  promptSpeakerName,
  promptSpeakers,
  readerLine,
} from '../src/main/llm/promptContext';
import { notesSystemPrompt, notesUserMessage, partUserMessage } from '../src/main/notes/prompt';
import { numberTranscript, speakerNames } from '../src/main/notes/transcript';
import { SessionController, type PipelineFactory, type SessionContext } from '../src/main/session';
import { Store } from '../src/main/store';
import { MIGRATIONS } from '../src/main/store/migrations';
import { deepgramUrl, speechmaticsStartMessage, assemblyaiUrl, sonioxStartMessage } from '../src/main/stt';
import { translationSystemPrompt, translationUserMessage } from '../src/main/translation/prompt';
import { DEFAULT_SETTINGS } from '@shared/settings';
import type { SttStartOptions } from '@shared/stt';

const ZH = 'zh-Hans';
const SARAH: Speaker = { speakerKey: 'ch0:0', displayName: 'Sarah', isSelf: false, ordinal: 1 };
const TWO: Speaker = { speakerKey: 'ch0:1', displayName: null, isSelf: false, ordinal: 2 };
const THREE: Speaker = { speakerKey: 'ch0:2', displayName: null, isSelf: false, ordinal: 3 };

let store: Store;
beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => store.close());

/** A room meeting with three speakers and one sentence each. */
function roomMeeting(id = 'm1', scenario: 'room' | 'online' | 'hybrid' = 'room'): string {
  store.createMeeting({ id, title: 'Planning', scenario, startedAt: 1_000, sourceLang: 'en', preferredLang: ZH });
  [SARAH, TWO, THREE].forEach((speaker, i) => {
    store.ensureSpeaker(id, speaker);
    store.insertTurn({ id: `${id}-t${i}`, meetingId: id, speakerKey: speaker.speakerKey, sourceLang: 'en', startMs: i * 1000, endMs: null, displayLang: 'source' });
    store.insertUtterance({ id: `${id}-u${i}`, turnId: `${id}-t${i}`, startMs: i * 1000, endMs: i * 1000 + 900, text: ['Our ARR grew.', 'Can you send the Kestrel plan?', 'Yes, by Friday.'][i]! });
  });
  return id;
}

/* ------------------------------------------------------------ text format */

describe('glossary text', () => {
  it('reads "term" and "term = note" lines, skipping blanks, comments and repeats', () => {
    const parsed = parseGlossaryText('ARR = annual recurring revenue; keep as ARR\n\n# people\nNguyen\n  Kestrel   =  project  name \r\narr = again\n= no term\n');
    expect(parsed).toEqual({
      entries: [
        { term: 'ARR', note: 'annual recurring revenue; keep as ARR' },
        { term: 'Nguyen', note: '' },
        { term: 'Kestrel', note: 'project name' },
      ],
      skipped: 1,
    });
    // Export is the same format: what is exported imports unchanged.
    expect(parseGlossaryText(formatGlossaryText(parsed.entries)).entries).toEqual(parsed.entries);
    expect(formatGlossaryText(parsed.entries)).toBe('ARR = annual recurring revenue; keep as ARR\nNguyen\nKestrel = project name');
  });

  it('keeps an entry on one line and within the limits', () => {
    expect(cleanGlossaryInput({ term: '  ' })).toBeNull();
    const clean = cleanGlossaryInput({ term: `A\nB ${'x'.repeat(200)}`, note: 'n'.repeat(500) })!;
    expect(clean.term).toHaveLength(GLOSSARY_TERM_MAX);
    expect(clean.term.startsWith('A B x')).toBe(true);
    expect(clean.note).toHaveLength(GLOSSARY_NOTE_MAX);
    expect(parseGlossaryLine('a = b = c')).toEqual({ term: 'a', note: 'b = c' });
  });

  it('finds pronunciations written in a note', () => {
    expect(soundsLikeOf('colleague; sounds like: win, nwin; keep')).toEqual(['win', 'nwin']);
    expect(soundsLikeOf('Sounds Like: kay eight ess')).toEqual(['kay eight ess']);
    expect(soundsLikeOf('annual recurring revenue')).toEqual([]);
  });
});

/* -------------------------------------------- key terms within each limit */

describe('key terms per speech provider', () => {
  const many = (n: number, make: (i: number) => string = (i) => `term${i}`): string[] => Array.from({ length: n }, (_, i) => make(i));

  it('Deepgram: stays under 500 tokens in total, dropping from the end', () => {
    const terms = many(300, (i) => `Kubernetes cluster ${i}`);
    const plan = planKeyterms('deepgram', terms);
    expect(plan.terms.length).toBeGreaterThan(20);
    expect(plan.terms.length + plan.overLimit).toBe(300);
    expect(plan.terms.reduce((sum, t) => sum + estimateTermTokens(t), 0)).toBeLessThanOrEqual(450);
    // Priority order is kept: what is sent is exactly the start of the list.
    expect(plan.terms).toEqual(terms.slice(0, plan.terms.length));
    expect(plan.limit).toContain('500');
    // A short list is sent whole, and reaches the request as repeated `keyterm` parameters.
    const short = planKeyterms('deepgram', ['ARR', 'customer service']);
    expect(short).toMatchObject({ terms: ['ARR', 'customer service'], overLimit: 0, unusable: 0 });
    expect(new URL(deepgramUrl('wss://x/v1/listen', { channels: 1, language: 'en', keyterms: short.terms })).searchParams.getAll('keyterm')).toEqual(['ARR', 'customer service']);
  });

  it('Speechmatics: up to 1000 terms of at most 6 words, with sounds-like when a note gives it', () => {
    const plan = planKeyterms('speechmatics', ['Nguyen', 'one two three four five six seven', ...many(1100)]);
    expect(plan).toMatchObject({ unusable: 1, overLimit: 101 });
    expect(plan.terms).toHaveLength(1000);
    const config = speechmaticsStartMessage({ channels: 1, language: 'en', keyterms: ['Nguyen', 'ARR'], soundsLike: { Nguyen: ['win', 'one two three four five six seven'] } })
      .transcription_config as { additional_vocab: unknown };
    expect(config.additional_vocab).toEqual([{ content: 'Nguyen', sounds_like: ['win'] }, { content: 'ARR' }]);
  });

  it('AssemblyAI: 100 terms of at most 50 characters', () => {
    const plan = planKeyterms('assemblyai', ['x'.repeat(51), ...many(130)]);
    expect(plan).toMatchObject({ unusable: 1, overLimit: 30 });
    expect(plan.terms).toHaveLength(100);
    expect(JSON.parse(new URL(assemblyaiUrl('wss://x', { channels: 1, language: 'en', keyterms: plan.terms })).searchParams.get('keyterms_prompt')!)).toHaveLength(100);
  });

  it('Soniox: terms within its context budget', () => {
    const all = planKeyterms('soniox', many(500));
    expect(all).toMatchObject({ overLimit: 0, unusable: 0 });
    expect(sonioxStartMessage({ channels: 1, language: 'en', keyterms: all.terms }).context).toEqual({ terms: all.terms });
    const huge = planKeyterms('soniox', many(3000, (i) => `a fairly long key phrase number ${i}`));
    expect(huge.overLimit).toBeGreaterThan(0);
    expect(huge.terms.reduce((sum, t) => sum + estimateTermTokens(t), 0)).toBeLessThanOrEqual(6000);
  });

  it('drops repeats and blanks, counts CJK text by character, and passes everything to a provider without a rule', () => {
    expect(planKeyterms('deepgram', ['ARR', ' arr ', '', 'Kestrel']).terms).toEqual(['ARR', 'Kestrel']);
    expect(estimateTermTokens('销售团队')).toBeGreaterThanOrEqual(6);
    expect(planKeyterms('mock', many(600)).terms).toHaveLength(600);
    expect(planKeyterms('something-new', ['a']).terms).toEqual(['a']);
  });
});

/* ------------------------------------------------------------------ store */

describe('store: glossary and "me"', () => {
  it('is at the newest schema; a database from before M4 keeps its glossary as global entries', () => {
    expect(store.schemaVersion()).toBe(MIGRATIONS.length);
    store.addGlossaryEntry({ term: 'ARR', note: 'revenue' });
    expect(store.listGlossary()).toEqual([{ id: expect.any(String) as string, term: 'ARR', note: 'revenue' }]);
  });

  it('keeps a meeting’s own terms apart from the global ones, and deletes them with the meeting', () => {
    const m = roomMeeting();
    store.addGlossaryEntry({ term: 'ARR' });
    const own = store.addGlossaryEntry({ term: 'Kestrel', note: 'project', meetingId: m });
    expect(own.meetingId).toBe(m);
    expect(store.listGlossary().map((e) => e.term)).toEqual(['ARR']);
    expect(store.listMeetingGlossary(m)).toEqual([own]);
    expect(store.getGlossaryEntry(own.id)).toEqual(own);
    store.deleteMeeting(m);
    expect(store.getGlossaryEntry(own.id)).toBeNull();
    expect(store.listGlossary().map((e) => e.term)).toEqual(['ARR']);
  });

  it('replaces the global glossary in one step, in the given order, leaving meeting terms alone', () => {
    const m = roomMeeting();
    store.addGlossaryEntry({ term: 'Old' });
    store.addGlossaryEntry({ term: 'Kestrel', meetingId: m });
    store.replaceGlossary([{ term: 'B', note: '' }, { term: 'A', note: 'x' }]);
    expect(store.listGlossary().map((e) => [e.term, e.note])).toEqual([['B', ''], ['A', 'x']]);
    expect(store.listMeetingGlossary(m).map((e) => e.term)).toEqual(['Kestrel']);
  });

  it('marks exactly one speaker of a meeting as me, and can take the mark away', () => {
    const m = roomMeeting();
    const selves = (): string[] => store.listSpeakers(m).filter((s) => s.isSelf).map((s) => s.speakerKey);
    expect(store.setSelfSpeaker(m, TWO.speakerKey)).toBe(true);
    expect(selves()).toEqual([TWO.speakerKey]);
    expect(store.setSelfSpeaker(m, THREE.speakerKey)).toBe(true);
    expect(selves()).toEqual([THREE.speakerKey]);
    // An unknown speaker changes nothing.
    expect(store.setSelfSpeaker(m, 'ch9:9')).toBe(false);
    expect(selves()).toEqual([THREE.speakerKey]);
    expect(store.setSelfSpeaker(m, null)).toBe(true);
    expect(selves()).toEqual([]);
    // A later turn of the same speaker (the assembler still says "not me") does not undo the mark.
    store.setSelfSpeaker(m, TWO.speakerKey);
    store.ensureSpeaker(m, TWO);
    expect(selves()).toEqual([TWO.speakerKey]);
    // Their number is kept for when the mark is removed.
    expect(store.listSpeakers(m).find((s) => s.isSelf)!.ordinal).toBe(2);
  });

  it('lists the names given to speakers, most recent first, each once', () => {
    roomMeeting('a');
    roomMeeting('b');
    store.renameSpeaker('a', TWO.speakerKey, 'Priya');
    store.renameSpeaker('b', THREE.speakerKey, 'Tom');
    expect(store.listSpeakerDisplayNames(10)).toEqual(['Tom', 'Sarah', 'Priya']);
    expect(store.listSpeakerDisplayNames(1)).toEqual(['Tom']);
  });
});

/* ---------------------------------------------------------------- service */

describe('GlossaryService', () => {
  it('adds, edits and removes; a term exists once per scope and adding it again updates its note', () => {
    const g = new GlossaryService(store);
    const arr = g.add({ term: '  ARR ', note: 'annual recurring revenue' });
    expect(arr).toMatchObject({ term: 'ARR', note: 'annual recurring revenue' });
    expect(g.add({ term: 'arr', note: 'keep as ARR' }).id).toBe(arr.id);
    // Added again without a note (a suggestion chip): the note stays.
    expect(g.add({ term: 'ARR' }).note).toBe('keep as ARR');
    expect(g.view().entries).toHaveLength(1);
    const kestrel = g.add({ term: 'Kestrel' });
    expect(() => g.update({ id: kestrel.id, term: 'arr', note: '' })).toThrow(/already in the glossary/);
    expect(g.update({ id: kestrel.id, term: 'Kestrel 2', note: 'project' })).toMatchObject({ term: 'Kestrel 2', note: 'project' });
    expect(() => g.add({ term: ' ' })).toThrow(/cannot be empty/);
    expect(() => g.update({ id: 'gone', term: 'x', note: '' })).toThrow(/no longer exists/);
    g.remove(arr.id);
    expect(g.view().entries.map((e) => e.term)).toEqual(['Kestrel 2']);
  });

  it('keeps a meeting’s terms in that meeting, within its limit; the same term may also be global', () => {
    const m = roomMeeting();
    const g = new GlossaryService(store);
    g.add({ term: 'ARR', note: 'global' });
    g.add({ term: 'ARR', note: 'in this meeting: the accounting system', meetingId: m });
    expect(g.view(m)).toMatchObject({ entries: [{ note: 'global' }], meetingEntries: [{ note: 'in this meeting: the accounting system', meetingId: m }] });
    expect(g.view().meetingEntries).toEqual([]);
    expect(() => g.add({ term: 'x', meetingId: 'nope' })).toThrow('Unknown meeting.');
    for (let i = 1; i < MEETING_GLOSSARY_MAX_ENTRIES; i++) g.add({ term: `t${i}`, meetingId: m });
    expect(() => g.add({ term: 'one too many', meetingId: m })).toThrow(/at most 50 terms/);
  });

  it('refuses a term beyond the global limit', () => {
    const g = new GlossaryService(store);
    store.replaceGlossary(Array.from({ length: GLOSSARY_MAX_ENTRIES }, (_, i) => ({ term: `t${i}`, note: '' })));
    expect(() => g.add({ term: 'extra' })).toThrow(/glossary is full/);
    // Changing the note of an existing term still works.
    expect(g.add({ term: 't3', note: 'n' }).note).toBe('n');
  });

  it('imports text: "add" keeps what is there, "replace" makes the glossary equal to the text', () => {
    const g = new GlossaryService(store);
    g.add({ term: 'ARR', note: 'old note' });
    g.add({ term: 'Kestrel', note: 'project' });
    const added = g.import({ mode: 'add', text: 'arr = new note\nKestrel\nNguyen = sounds like: win\nNguyen = twice' });
    expect(added).toMatchObject({ added: 1, updated: 1, skipped: 1 });
    // A line without a note does not erase a note.
    expect(added.view.entries.map((e) => [e.term, e.note])).toEqual([['ARR', 'new note'], ['Kestrel', 'project'], ['Nguyen', 'sounds like: win']]);
    const replaced = g.import({ mode: 'replace', text: 'Nguyen\nSOC 2 = audit standard' });
    expect(replaced).toMatchObject({ added: 1, updated: 1, skipped: 0 });
    expect(replaced.view.entries.map((e) => e.term)).toEqual(['Nguyen', 'SOC 2']);
    const tooMany = g.import({ mode: 'replace', text: Array.from({ length: GLOSSARY_MAX_ENTRIES + 7 }, (_, i) => `t${i}`).join('\n') });
    expect(tooMany.skipped).toBe(7);
    expect(tooMany.view.entries).toHaveLength(GLOSSARY_MAX_ENTRIES);
  });

  it('suggests names the user gave speakers that are not in the glossary yet', () => {
    const m = roomMeeting();
    const g = new GlossaryService(store);
    store.renameSpeaker(m, TWO.speakerKey, 'Priya');
    expect(g.view().suggestions).toEqual(['Priya', 'Sarah']);
    g.add({ term: 'sarah' });
    expect(g.view().suggestions).toEqual(['Priya']);
    g.add({ term: 'Priya', meetingId: m });
    expect(g.view(m).suggestions).toEqual([]);
  });

  it('gives a session its own terms first, then the global ones, and saves the typed terms with the meeting', () => {
    const m = roomMeeting();
    const g = new GlossaryService(store);
    g.add({ term: 'ARR' });
    g.add({ term: 'Nguyen', note: 'sounds like: win' });
    const session = g.startSession(m, ['Kestrel = the Q3 project', 'arr', '  ', 'Kestrel']);
    expect(session).toEqual({ terms: ['Kestrel', 'arr', 'Nguyen'], soundsLike: { Nguyen: ['win'] } });
    expect(store.listMeetingGlossary(m).map((e) => [e.term, e.note])).toEqual([['Kestrel', 'the Q3 project'], ['arr', '']]);
    // A session that is not saved (no meeting row) still gets its terms.
    expect(g.startSession(null, ['Heron']).terms).toEqual(['Heron', 'ARR', 'Nguyen']);
  });
});

/* ------------------------------------------------------- session controller */

function controllerWith(glossary: GlossaryService | null) {
  const events: AppEvent[] = [];
  const started: SttStartOptions[] = [];
  const contexts: SessionContext[] = [];
  const pipeline: PipelineFactory = {
    createAudioSource: () => ({ onFrame: () => {}, onEvent: () => {}, onError: () => {}, start: async () => {}, stop: async () => {} }),
    createSttProvider: (ctx) => {
      contexts.push(ctx);
      return { supportedLanguages: ['en'], supportsAutoDetect: false, on: () => {}, pushAudio: () => {}, start: async (opts) => void started.push(opts), stop: async () => {} };
    },
    createAssembler: () => ({ push: () => {}, flush: () => {}, onEvent: () => {} }),
  };
  const controller = new SessionController({
    store,
    getSettings: () => ({ ...DEFAULT_SETTINGS }),
    broadcast: (e) => events.push(e),
    pipeline,
    meetingAudioDir: (id) => `/nonexistent/${id}`,
    ...(glossary ? { sessionKeyterms: (id, requested) => glossary.startSession(id, requested) } : {}),
  });
  return { controller, events, started, contexts };
}

describe('session start and the glossary', () => {
  it('sends the meeting’s terms and the global glossary to speech recognition, and saves the meeting’s terms', async () => {
    const g = new GlossaryService(store);
    g.add({ term: 'ARR' });
    g.add({ term: 'Nguyen', note: 'sounds like: win' });
    const t = controllerWith(g);
    const session = await t.controller.startLive({ scenario: 'room', keyterms: ['Kestrel = project'] });
    expect(t.started[0]).toMatchObject({ keyterms: ['Kestrel', 'ARR', 'Nguyen'], soundsLike: { Nguyen: ['win'] } });
    expect(store.listMeetingGlossary(session.meetingId!).map((e) => e.term)).toEqual(['Kestrel']);
    await t.controller.stop();
  });

  it('a start that fails leaves no terms behind', async () => {
    const g = new GlossaryService(store);
    const t = controllerWith(g);
    const failing = { start: async () => Promise.reject(new Error('no microphone')), stop: async () => {} };
    await t.controller.run(failing, { mode: 'live', title: 'x', scenario: 'room', sourceLang: 'en', keyterms: ['Kestrel'] });
    expect(store.listMeetings()).toEqual([]);
    expect(store.listGlossary()).toEqual([]);
  });

  it('starts without a glossary as before', async () => {
    const t = controllerWith(null);
    await t.controller.startLive({ scenario: 'room', keyterms: ['Kestrel'] });
    expect(t.started[0]!.keyterms).toEqual(['Kestrel']);
    expect(t.started[0]).not.toHaveProperty('soundsLike');
    await t.controller.stop();
  });
});

describe('"this is me"', () => {
  it('marks a speaker, moves the mark, unmarks, and tells every window each time', () => {
    const m = roomMeeting();
    const t = controllerWith(null);
    const changes = (): unknown[] => t.events.filter((e) => e.type === 'speaker.selfChanged').map((e) => (e as { speakerKey: string | null }).speakerKey);
    t.controller.setSelfSpeaker({ meetingId: m, speakerKey: TWO.speakerKey, isSelf: true });
    t.controller.setSelfSpeaker({ meetingId: m, speakerKey: TWO.speakerKey, isSelf: true }); // already so: no event
    t.controller.setSelfSpeaker({ meetingId: m, speakerKey: THREE.speakerKey, isSelf: true });
    expect(store.listSpeakers(m).filter((s) => s.isSelf).map((s) => s.speakerKey)).toEqual([THREE.speakerKey]);
    t.controller.setSelfSpeaker({ meetingId: m, speakerKey: TWO.speakerKey, isSelf: false }); // not marked: nothing to undo
    t.controller.setSelfSpeaker({ meetingId: m, speakerKey: THREE.speakerKey, isSelf: false });
    expect(changes()).toEqual([TWO.speakerKey, THREE.speakerKey, null]);
    expect(store.listSpeakers(m).some((s) => s.isSelf)).toBe(false);
  });

  it('refuses an unknown meeting or speaker, and an online meeting (its microphone is always me)', () => {
    const t = controllerWith(null);
    const room = roomMeeting('room');
    const online = roomMeeting('online', 'online');
    expect(() => t.controller.setSelfSpeaker({ meetingId: 'nope', speakerKey: 'x', isSelf: true })).toThrow('Unknown meeting.');
    expect(() => t.controller.setSelfSpeaker({ meetingId: room, speakerKey: 'ch9:9', isSelf: true })).toThrow('Unknown speaker.');
    expect(() => t.controller.setSelfSpeaker({ meetingId: online, speakerKey: TWO.speakerKey, isSelf: true })).toThrow(/always "Me"/);
    expect(t.events).toEqual([]);
  });

  it('validates the requests at the IPC boundary', () => {
    expect(validators['speaker.setSelf']({ meetingId: 'm', speakerKey: 'ch0:1', isSelf: true })).toEqual({ meetingId: 'm', speakerKey: 'ch0:1', isSelf: true });
    expect(() => validators['speaker.setSelf']({ meetingId: 'm', speakerKey: 'ch0:1' })).toThrow(/isSelf/);
    expect(validators['glossary.get'](undefined)).toBeUndefined();
    expect(validators['glossary.get']({ meetingId: 'm' })).toEqual({ meetingId: 'm' });
    expect(validators['glossary.add']({ term: 'ARR', note: 'n', meetingId: null, extra: 1 })).toEqual({ term: 'ARR', note: 'n' });
    expect(() => validators['glossary.add']({ term: 5 })).toThrow(/term/);
    expect(() => validators['glossary.update']({ id: 'g', term: 'x' })).toThrow(/note/);
    expect(() => validators['glossary.import']({ text: 'a', mode: 'merge' })).toThrow(/mode/);
    expect(() => validators['glossary.import']({ text: 'x'.repeat(100_001), mode: 'add' })).toThrow(/text/);
    expect(validators['glossary.remove']('g1')).toBe('g1');
  });
});

/* ----------------------------------------------- the shared prompt context */

describe('speakers in prompts', () => {
  const ME: Speaker = { ...TWO, isSelf: true };

  it('names unnamed speakers and the user in the language the model writes in; a given name always wins', () => {
    expect(promptSpeakerName(TWO, 'zh-Hans')).toBe('发言人 2');
    expect(promptSpeakerName(TWO, 'zh-Hant')).toBe('發言人 2');
    expect(promptSpeakerName(TWO, 'zh-TW')).toBe('發言人 2');
    expect(promptSpeakerName(TWO, 'ja')).toBe('話者 2');
    expect(promptSpeakerName(TWO, 'en-GB')).toBe('Speaker 2');
    expect(promptSpeakerName(TWO, 'sw')).toBe('Speaker 2'); // a language without its own words: the app's labels
    expect(promptSpeakerName(ME, 'zh-Hans')).toBe('我');
    expect(promptSpeakerName(ME, 'en')).toBe('Me');
    expect(promptSpeakerName(SARAH, 'zh-Hans')).toBe('Sarah');
    expect(promptSpeakerName({ ...ME, displayName: 'Cherry' }, 'zh-Hans')).toBe('Cherry');
    // A typed name cannot close a tag or an attribute.
    expect(promptSpeakerName({ ...SARAH, displayName: 'A"</speakers>\nB' }, 'en')).toBe('A /speakers B');
  });

  it('says who the reader is separately, so no prompt has to recognise a word for "me"', () => {
    const speakers = promptSpeakers([SARAH, ME, THREE], ZH);
    expect([...speakers.names]).toEqual([['ch0:0', 'Sarah'], ['ch0:1', '我'], ['ch0:2', '发言人 3']]);
    expect(speakers).toMatchObject({ readerKey: 'ch0:1', reader: '我' });
    expect(speakers.name('ch9:9')).toBe('发言人');
    expect(readerLine(speakers)).toEqual(['<reader speaker="我" note="the person you are writing for" />']);
    const nobody = promptSpeakers([SARAH, TWO], ZH);
    expect(nobody).toMatchObject({ readerKey: null, reader: null });
    expect(readerLine(nobody)).toEqual([]);
  });
});

describe('glossary in prompts', () => {
  it('puts the meeting’s own terms first; a term defined in both appears once, as the meeting says', () => {
    const m = roomMeeting();
    store.addGlossaryEntry({ term: 'ARR', note: 'annual recurring revenue; keep as ARR' });
    store.addGlossaryEntry({ term: 'Kestrel' });
    store.addGlossaryEntry({ term: 'arr', note: 'here: the accounting system', meetingId: m });
    expect(meetingGlossary(store, m)).toEqual([{ term: 'arr', note: 'here: the accounting system' }, { term: 'Kestrel', note: '' }]);
    expect(meetingGlossary(store, null)).toEqual([{ term: 'ARR', note: 'annual recurring revenue; keep as ARR' }, { term: 'Kestrel', note: '' }]);
  });

  it('selects by occurrence for a few sentences and by size for a whole meeting, and renders one block', () => {
    const entries = [{ term: 'ARR', note: 'annual recurring revenue' }, { term: 'Kestrel', note: '' }, { term: 'SOC 2', note: 'audit <standard>' }];
    expect(glossaryIn(entries, ['our arr grew', 'the soc 2 audit'], 10).map((e) => e.term)).toEqual(['ARR', 'SOC 2']);
    expect(glossaryIn(entries, ['our arr grew', 'the soc 2 audit'], 1).map((e) => e.term)).toEqual(['ARR']);
    expect(glossaryWithin(entries, 40).map((e) => e.term)).toEqual(['ARR', 'Kestrel']);
    expect(glossaryBlock(entries)).toEqual(['<glossary>', 'ARR: annual recurring revenue', 'Kestrel', 'SOC 2: audit ‹standard>', '</glossary>']);
    expect(glossaryBlock([])).toEqual([]);
  });

  it('reaches every Claude feature, with the same rule in every system prompt', () => {
    const glossary = [{ term: 'ARR', note: 'annual recurring revenue; keep as ARR' }];
    const block = '<glossary>\nARR: annual recurring revenue; keep as ARR\n</glossary>';
    const speakers = [SARAH, { ...TWO, isSelf: true }, THREE];
    const lines = [{ id: 'u1', turnId: 't1', speakerKey: TWO.speakerKey, sourceLang: 'en', text: 'Our ARR grew.', startMs: 0, endMs: 1, position: 1 }];

    // Translation
    expect(translationUserMessage({ sourceLang: 'en', targetLang: ZH, sentences: [{ text: 'Our ARR grew.', speaker: '我' }], context: [], glossary })).toContain(block);
    expect(translationSystemPrompt('en', ZH)).toContain('<glossary>');
    // Key points and Catch me up
    const kp = buildKeyPointsRequest({ state: emptyKeyPoints(), lines, speakers, lang: ZH, glossary });
    expect(kp.user).toContain(`S1: 我 (the reader)\nS2: Sarah\nS3: 发言人 3\n</speakers>\n${block}`);
    const cu = buildCatchUpPrompt({ lines, partials: [], speakers, keyPoints: null, lang: ZH, minutes: 3, terms: { glossary, wording: [] } });
    expect(cu.user).toContain(`S3: 发言人 3\n</speakers>\n${block}`);
    // Without a glossary there is no empty block.
    expect(buildKeyPointsRequest({ state: emptyKeyPoints(), lines, speakers, lang: ZH }).user).not.toContain('<glossary>');
    // Notes
    const context = { title: 'T', startedAt: '2026-11-29 10:00', duration: '30 min', speakers: ['Sarah', '我'], reader: '我', keyPoints: [], bookmarks: [], glossary: glossaryBlock(glossary) };
    expect(notesUserMessage(context, '…')).toContain(`<reader speaker="我" note="the person these notes are for" />\n${block}`);
    expect(partUserMessage(context, '…', 1, 2)).toContain(block);
    for (const system of [keyPointsSystemPrompt(ZH), catchUpSystemPrompt(ZH), askSystemPrompt(ZH), notesSystemPrompt(ZH)]) expect(system).toContain(GLOSSARY_RULE);
    expect(explainSystemPrompt(ZH)).toContain('<glossary>');
    // No system prompt depends on the English labels any more.
    for (const system of [keyPointsSystemPrompt(ZH), catchUpSystemPrompt(ZH), askSystemPrompt(ZH)]) {
      expect(system).not.toContain('"Me"');
      expect(system).not.toContain('Speaker 2');
    }
  });

  it('Explain and Ask read the glossary and who "me" is from the store at each request', async () => {
    const m = roomMeeting();
    const llm = new FakeLlmClient(() => ({ chunks: ['FOUND\n', '答案 [1]'] }));
    const service = new AssistantService({ store, llm, broadcast: () => {}, latencyFile: null });
    store.addGlossaryEntry({ term: 'Kestrel', note: 'the Q3 migration project' });

    service.ask({ requestId: 'r1', meetingId: m, question: 'Who sends the plan?', targetLang: ZH });
    await service.idle();
    const first = llm.requests[0]!.messages[0]!.content;
    expect(first).toContain('<glossary>\nKestrel: the Q3 migration project\n</glossary>');
    expect(first).toContain('[2] 发言人 2: Can you send the Kestrel plan?');
    expect(first).not.toContain('<reader');

    // Changed mid-meeting: the next request sees the new term and the new "me", with no restart.
    store.setSelfSpeaker(m, THREE.speakerKey);
    store.addGlossaryEntry({ term: 'ARR', note: 'annual recurring revenue', meetingId: m });
    service.ask({ requestId: 'r2', meetingId: m, question: 'And then?', targetLang: ZH });
    await service.idle();
    const second = llm.requests[1]!.messages[0]!.content;
    expect(second).toContain('<reader speaker="我" note="the person you are writing for" />\n<glossary>\nARR: annual recurring revenue\nKestrel: the Q3 migration project\n</glossary>');
    expect(second).toContain('[3] 我: Yes, by Friday.');

    // Explain gets only the terms that occur around the sentence.
    service.explain({ requestId: 'r3', meetingId: m, utteranceId: `${m}-u2`, targetLang: 'en' });
    await service.idle();
    const explain = llm.requests[2]!.messages[0]!.content;
    expect(explain).toContain('>> Me: Yes, by Friday.');
    expect(explain).toContain('Speaker 2: Can you send the Kestrel plan?');
    expect(explain).toContain('<glossary>\nARR: annual recurring revenue\nKestrel: the Q3 migration project\n</glossary>');
  });

  it('notes and exports name speakers through the same helper', () => {
    const m = roomMeeting();
    store.setSelfSpeaker(m, TWO.speakerKey);
    const detail = store.getMeetingDetail(m)!;
    expect(numberTranscript(detail, ZH).turns.map((t) => t.speaker)).toEqual(['Sarah', '我', '发言人 3']);
    // Without a language (the app's own labels, as on screen).
    expect([...speakerNames(detail.speakers).values()].sort()).toEqual(['Me', 'Sarah', 'Speaker 3']);
  });
});
