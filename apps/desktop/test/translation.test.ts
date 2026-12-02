import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppEvent, AppEventOf, LangCode, SessionSnapshot } from '@shared/index';
import { IDLE_SESSION } from '@shared/index';
import { echoTranslation, fakeTranslate, FakeLlmClient, parseNumberedSentences, type FakeScript } from '../src/main/llm/fakeClient';
import { LlmFailure } from '../src/main/llm/types';
import { Store } from '../src/main/store';
import { MAX_CONCURRENT_REQUESTS, MAX_SENTENCES_PER_REQUEST, TRANSLATION_MODEL } from '../src/main/translation/config';
import { LatencyLog, type LatencyEntry } from '../src/main/translation/latencyLog';
import { describeLang, translationSystemPrompt, translationUserMessage } from '../src/main/translation/prompt';
import { packSentences, TranslationService } from '../src/main/translation/translationService';

const M = 'm1';
const ZH = 'zh-Hans';

type TurnSpec = { id: string; speaker?: string; lang?: LangCode; say: string[] };

/** A store with one meeting. Utterance ids are `<turn>-<n>`; times follow the order given. */
function seed(store: Store, turns: TurnSpec[], meetingId = M): void {
  store.createMeeting({ id: meetingId, title: 'Test', scenario: 'online', startedAt: 1_000, sourceLang: 'en', preferredLang: ZH });
  store.ensureSpeaker(meetingId, { speakerKey: 'ch1:0', displayName: 'Sarah', isSelf: false, ordinal: 1 });
  store.ensureSpeaker(meetingId, { speakerKey: 'ch1:1', displayName: null, isSelf: false, ordinal: 2 });
  store.ensureSpeaker(meetingId, { speakerKey: 'ch0:_', displayName: null, isSelf: true, ordinal: 0 });
  let at = 0;
  for (const turn of turns) {
    store.insertTurn({ id: turn.id, meetingId, speakerKey: turn.speaker ?? 'ch1:0', sourceLang: turn.lang ?? 'en', startMs: at, endMs: null, displayLang: 'source' });
    turn.say.forEach((text, i) => {
      store.insertUtterance({ id: `${turn.id}-${i + 1}`, turnId: turn.id, startMs: at, endMs: at + 900, text });
      at += 1_000;
    });
  }
}

function setup(turns: TurnSpec[], script: FakeScript = echoTranslation(), options: { store?: Store; maxConcurrent?: number; batchWorkers?: number } = {}) {
  const store = options.store ?? new Store(':memory:');
  if (!options.store) seed(store, turns);
  const events: AppEvent[] = [];
  const latency: LatencyEntry[] = [];
  const llm = new FakeLlmClient(script);
  const service = new TranslationService({
    store,
    llm,
    broadcast: (event) => events.push(event),
    latency: { record: (entry) => latency.push(entry) },
    getPreferredLang: () => ZH,
    maxConcurrent: options.maxConcurrent,
    batchWorkers: options.batchWorkers,
  });
  const of = <T extends AppEvent['type']>(type: T): AppEventOf<T>[] => events.filter((e): e is AppEventOf<T> => e.type === type);
  const show = (turnId: string, targetLang: LangCode = ZH): void => service.setDisplayLang({ meetingId: M, turnIds: [turnId], displayLang: 'preferred', targetLang });
  const hide = (turnId: string): void => service.setDisplayLang({ meetingId: M, turnIds: [turnId], displayLang: 'source' });
  /** The sentences each request asked for. */
  const asked = (): string[][] => llm.requests.map((req) => parseNumberedSentences(req.messages.at(-1)!.content).map((s) => s.text));
  const stored = (utteranceId: string, lang: LangCode = ZH): string | null => store.getTranslation(utteranceId, lang)?.text ?? null;
  return { store, events, latency, llm, service, of, show, hide, asked, stored };
}

const listening = (meetingId: string): AppEvent => ({
  type: 'session.state',
  session: { ...IDLE_SESSION, status: 'listening', mode: 'live', meetingId, scenario: 'online', sourceLang: 'en', startedAt: 1 } satisfies SessionSnapshot,
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const TURNS: TurnSpec[] = [
  { id: 't1', say: ['Okay, I think everyone is here.', 'The main topic today is the launch date.'] },
  { id: 't2', speaker: 'ch1:1', say: ['Can I give a quick update on the vendor contract?'] },
  { id: 't3', say: ['Sure, go ahead.'] },
];

describe('TranslationService: one turn on click', () => {
  it('translates the turn in one request, streams per sentence, stores each sentence and switches the view', async () => {
    const t = setup(TURNS);
    t.show('t1');
    await t.service.idle();

    expect(t.llm.requests).toHaveLength(1);
    expect(t.asked()).toEqual([['Okay, I think everyone is here.', 'The main topic today is the launch date.']]);
    expect(t.llm.requests[0]).toMatchObject({ model: TRANSLATION_MODEL, reasoning: 'none' });

    // The view is stored and announced.
    expect(t.of('turn.displayLang')).toEqual([{ type: 'turn.displayLang', meetingId: M, turnIds: ['t1'], displayLang: 'preferred' }]);
    expect(t.store.getTurn('t1')!.displayLang).toBe('preferred');

    // The request names both languages, taken from the turn and from the command.
    expect(t.of('translation.requested')).toEqual([
      { type: 'translation.requested', meetingId: M, turnId: 't1', utteranceIds: ['t1-1', 't1-2'], sourceLang: 'en', targetLang: ZH },
    ]);

    // Deltas map to the right sentence; offsets are contiguous; the last one carries the whole text.
    for (const [id, source] of [['t1-1', 'Okay, I think everyone is here.'], ['t1-2', 'The main topic today is the launch date.']] as const) {
      const deltas = t.of('translation.delta').filter((d) => d.utteranceId === id);
      let text = '';
      for (const d of deltas.filter((x) => !x.done)) {
        expect(d.offset).toBe(text.length);
        text += d.delta;
      }
      const last = deltas.at(-1)!;
      expect(last).toMatchObject({ done: true, lang: ZH, turnId: 't1', text: fakeTranslate(source, ZH) });
      expect(text).toBe(last.text);
      expect(deltas.filter((x) => x.done)).toHaveLength(1);
      expect(t.stored(id)).toBe(fakeTranslate(source, ZH));
    }
    expect(t.of('translation.failed')).toEqual([]);
  });

  it('stores a sentence before announcing it complete', async () => {
    const t = setup(TURNS);
    const seenStored: (string | null)[] = [];
    const service = new TranslationService({
      store: t.store,
      llm: t.llm,
      broadcast: (event) => {
        if (event.type === 'translation.delta' && event.done) seenStored.push(t.store.getTranslation(event.utteranceId, ZH)?.text ?? null);
      },
      latency: { record: () => {} },
    });
    service.setDisplayLang({ meetingId: M, turnIds: ['t1'], displayLang: 'preferred', targetLang: ZH });
    await service.idle();
    expect(seenStored).toHaveLength(2);
    expect(seenStored.every((text) => text !== null)).toBe(true);
  });

  it('sends the six sentences said before as context, with speaker names, and never more', async () => {
    const turns: TurnSpec[] = [
      { id: 'a', say: ['one', 'two', 'three', 'four'] },
      { id: 'b', speaker: 'ch0:_', say: ['five', 'six', 'seven'] },
      { id: 'c', speaker: 'ch1:1', say: ['Translate me.', 'And me.'] },
    ];
    const t = setup(turns);
    t.show('c');
    await t.service.idle();
    const user = t.llm.requests[0]!.messages[0]!.content;
    const context = /<context>\n([\s\S]*?)\n<\/context>/.exec(user)![1]!.split('\n');
    expect(context).toEqual(['Sarah: two', 'Sarah: three', 'Sarah: four', '我: five', '我: six', '我: seven']);
    expect(user).toContain('<sentences from="en" to="zh-Hans" speaker="发言人 2">\n[1] Translate me.\n[2] And me.\n</sentences>');
    expect(user).not.toContain('<glossary>');
    // The first turn of a meeting has no context block at all.
    t.show('a');
    await t.service.idle();
    expect(t.llm.requests[1]!.messages[0]!.content).not.toContain('<context>');
  });

  it('gives a context sentence together with the translation the reader already saw, so wording stays consistent', async () => {
    const t = setup([{ id: 'a', say: ['One.', 'Two.'] }, { id: 'b', speaker: 'ch1:1', say: ['Three.'] }]);
    t.store.putTranslation({ utteranceId: 'a-1', lang: ZH, text: '一。' });
    t.store.putTranslation({ utteranceId: 'a-2', lang: 'ja', text: '別の言語' }); // another language: not shown
    t.show('b');
    await t.service.idle();
    const context = /<context>\n([\s\S]*?)\n<\/context>/.exec(t.llm.requests[0]!.messages[0]!.content)![1]!.split('\n');
    expect(context).toEqual(['Sarah: One.', '=> 一。', 'Sarah: Two.']);
  });

  it('adds glossary terms that occur in the text, and only those', async () => {
    const t = setup([{ id: 't1', say: ['The Kestrel rollout slips to Q2.'] }]);
    t.store.addGlossaryEntry({ term: 'Kestrel', note: 'project name, keep in English' });
    t.store.addGlossaryEntry({ term: 'Heron', note: 'another project' });
    t.store.addGlossaryEntry({ term: 'rollout' });
    t.show('t1');
    await t.service.idle();
    const user = t.llm.requests[0]!.messages[0]!.content;
    const glossary = /<glossary>\n([\s\S]*?)\n<\/glossary>/.exec(user)![1]!.split('\n');
    expect(glossary.sort()).toEqual(['Kestrel: project name, keep in English', 'rollout']);
  });

  it('rejects a turn that is not stored, or belongs to another meeting', () => {
    const t = setup(TURNS);
    expect(() => t.show('nope')).toThrow('Unknown turn.');
    expect(() => t.service.request({ meetingId: 'other', turnId: 't1', targetLang: ZH })).toThrow('Unknown turn.');
    expect(() => t.service.setDisplayLang({ meetingId: M, turnIds: ['t1'], displayLang: 'preferred' })).toThrow(/targetLang/);
    expect(t.llm.requests).toHaveLength(0);
  });

  it('translates a long turn in several requests, one after the other', async () => {
    const say = Array.from({ length: MAX_SENTENCES_PER_REQUEST * 2 + 5 }, (_, i) => `Sentence number ${i + 1}.`);
    const t = setup([{ id: 'long', say }]);
    t.show('long');
    await t.service.idle();
    expect(t.asked().map((s) => s.length)).toEqual([MAX_SENTENCES_PER_REQUEST, MAX_SENTENCES_PER_REQUEST, 5]);
    expect(t.llm.maxActive).toBe(1);
    expect(t.store.listUntranslated('long', ZH)).toEqual([]);
    // The second request sees the end of the first as context.
    expect(t.llm.requests[1]!.messages[0]!.content).toContain(`Sarah: Sentence number ${MAX_SENTENCES_PER_REQUEST}.`);
  });
});

describe('TranslationService: stored translations', () => {
  it('a second click needs no model: switching back and forth is instant', async () => {
    const t = setup(TURNS);
    t.show('t1');
    await t.service.idle();
    t.hide('t1');
    t.show('t1');
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1);
    expect(t.of('turn.displayLang').map((e) => e.displayLang)).toEqual(['preferred', 'source', 'preferred']);
    expect(t.of('translation.requested')).toHaveLength(1);
  });

  it('survives a restart: translations and the view come back with the meeting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nt-translation-'));
    try {
      const file = join(dir, 'db.sqlite');
      const first = new Store(file);
      seed(first, TURNS);
      const t = setup(TURNS, echoTranslation(), { store: first });
      t.show('t1');
      await t.service.idle();
      first.close();

      const reopened = new Store(file);
      const detail = reopened.getMeetingDetail(M)!;
      expect(detail.turns.find((turn) => turn.id === 't1')!.displayLang).toBe('preferred');
      expect(detail.turns.find((turn) => turn.id === 't2')!.displayLang).toBe('source');
      expect(detail.translations.map((x) => [x.utteranceId, x.lang])).toEqual([['t1-1', ZH], ['t1-2', ZH]]);

      const again = setup(TURNS, echoTranslation(), { store: reopened });
      again.show('t1');
      await again.service.idle();
      expect(again.llm.requests).toHaveLength(0);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps one translation per language: asking for another language translates again and keeps both', async () => {
    const t = setup(TURNS);
    t.show('t3');
    await t.service.idle();
    t.show('t3', 'ja');
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(2);
    expect(t.stored('t3-1', ZH)).toBe(fakeTranslate('Sure, go ahead.', ZH));
    expect(t.stored('t3-1', 'ja')).toBe(fakeTranslate('Sure, go ahead.', 'ja'));
  });

  it('translates only what is missing when part of a turn is already stored', async () => {
    const t = setup(TURNS);
    t.store.putTranslation({ utteranceId: 't1-1', lang: ZH, text: '已有译文' });
    t.show('t1');
    await t.service.idle();
    expect(t.asked()).toEqual([['The main topic today is the launch date.']]);
    expect(t.stored('t1-1')).toBe('已有译文');
  });
});

describe('TranslationService: language pairs', () => {
  it.each([
    ['zh-Hans', 'en', '我同意，不过我们得先通知销售团队。'],
    ['ja', 'de', '来週の火曜日までにお願いします。'],
    ['en', 'es', 'Let us ship it on Friday.'],
    ['es', 'zh-Hant', 'Lo enviamos el viernes.'],
  ])('%s -> %s: the pair comes from the turn and the request, in the prompt and in the events', async (source, target, text) => {
    const t = setup([{ id: 'x', lang: source, say: [text] }]);
    t.show('x', target);
    await t.service.idle();
    const req = t.llm.requests[0]!;
    expect(req.system).toBe(translationSystemPrompt(source, target));
    expect(req.system).toContain(describeLang(source));
    expect(req.system).toContain(describeLang(target));
    expect(req.messages[0]!.content).toContain(`<sentences from="${source}" to="${target}"`);
    expect(t.of('translation.requested')[0]).toMatchObject({ sourceLang: source, targetLang: target });
    expect(t.stored('x-1', target)).toBe(fakeTranslate(text, target));
    expect(t.latency[0]).toMatchObject({ sourceLang: source, targetLang: target });
  });

  it('does nothing for a turn that is already in the target language, whatever its case', async () => {
    const t = setup([{ id: 'zh', lang: 'zh-Hans', say: ['我同意。'] }]);
    t.show('zh', 'ZH-hans');
    t.service.request({ meetingId: M, turnId: 'zh', targetLang: ZH });
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(0);
    expect(t.of('translation.requested')).toEqual([]);
  });

  it.each([
    ['zh', 'zh-Hans'],
    ['cmn', 'zh-Hans'],
    ['zh-CN', 'zh-Hans'],
    ['zh', 'zh-Hant'],
    ['en-US', 'en'],
    ['en', 'en-GB'],
  ])('a turn tagged %s is already in %s: no request from a click, a retry, the hotkey or "Translate all" (M3-D-01)', async (source, target) => {
    const t = setup([{ id: 'x', lang: source, say: ['我们下周再讨论预算。', '可以吗？'] }]);
    t.show('x', target);
    t.service.request({ meetingId: M, turnId: 'x', targetLang: target, reason: 'retry' });
    expect(t.service.toggleLatest(target)).toBe('nothing');
    expect(t.service.translateAll({ meetingId: M, targetLang: target })).toEqual({ total: 0 });
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(0);
    expect(t.of('translation.requested')).toEqual([]);
    expect(t.stored('x-1', target)).toBeNull();
  });

  it('a real difference in script is still translated: Traditional Chinese into Simplified', async () => {
    const t = setup([{ id: 'x', lang: 'zh-TW', say: ['我們下週再討論預算。'] }]);
    t.show('x', ZH);
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1);
    expect(t.stored('x-1')).not.toBeNull();
  });

  it('"Translate all" skips turns the provider tagged with another spelling of my language, and translates the rest', async () => {
    const t = setup([
      { id: 'a', say: ['One.'] },
      { id: 'z1', speaker: 'ch0:_', lang: 'zh', say: ['我同意。'] },
      { id: 'z2', speaker: 'ch0:_', lang: 'cmn-Hans-CN', say: ['好的。'] },
      { id: 'b', lang: 'en-US', say: ['Two.'] },
    ]);
    expect(t.service.translateAll({ meetingId: M, targetLang: ZH })).toEqual({ total: 2 });
    await t.service.idle();
    expect(t.asked().flat().sort()).toEqual(['One.', 'Two.']);
    expect(['a', 'z1', 'z2', 'b'].map((id) => t.store.getTurn(id)!.displayLang)).toEqual(['preferred', 'source', 'source', 'preferred']);
    expect(t.stored('z1-1')).toBeNull();
    expect(t.stored('z2-1')).toBeNull();
  });

  it('translations stored by an earlier version are still found, and one stored for a same-language turn is ignored', async () => {
    const t = setup([
      { id: 'a', say: ['One.'] },
      { id: 'z', lang: 'zh', say: ['我同意。'] },
    ]);
    // Before the fix a `zh` turn could be "translated" into zh-Hans and left in translated view.
    t.store.putTranslation({ utteranceId: 'a-1', lang: ZH, text: '一。' });
    t.store.putTranslation({ utteranceId: 'z-1', lang: ZH, text: '我同意。' });
    t.store.setTurnsDisplayLang(['z'], 'preferred');
    expect(t.service.translateAll({ meetingId: M, targetLang: ZH })).toEqual({ total: 0 });
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(0);
    expect(t.store.getTurn('a')!.displayLang).toBe('preferred');
    expect(t.stored('a-1')).toBe('一。');
  });

  it('the system prompt is constant per language pair and names no other language', () => {
    expect(translationSystemPrompt('en', ZH)).toBe(translationSystemPrompt('en', ZH));
    // Apart from the one illustration that says it is in English, no language other than the pair is named.
    expect(translationSystemPrompt('ja', 'de').replace(/Illustrations, in English:[^\n]*/, '')).not.toMatch(/English|Chinese/);
    expect(describeLang('zh-Hans')).toBe('Simplified Chinese (zh-Hans)');
    expect(describeLang('xx-unknown')).toContain('xx-unknown');
  });

  it('keeps recognised text from breaking the request format', () => {
    const user = translationUserMessage({
      sourceLang: 'en',
      targetLang: ZH,
      sentences: [{ text: 'line one\nline two\u2028three', speaker: 'A "quoted" <name>' }],
      context: [{ text: 'before\nafter', speaker: 'B' }],
      glossary: [],
    });
    expect(user).toBe('<context>\nB: before after\n</context>\n<sentences from="en" to="zh-Hans" speaker="A  quoted   name ">\n[1] line one line two three\n</sentences>');
  });
});

describe('TranslationService: answers that do not map cleanly', () => {
  it('asks again for a sentence the model merged into its neighbour', async () => {
    const t = setup([{ id: 't', say: ['First.', 'Second.', 'Third.'] }], (req, n) => {
      const sentences = parseNumberedSentences(req.messages[0]!.content);
      if (n === 0) return { chunks: ['[1] 第一。第二。\n[3] 第三。'] };
      return { chunks: [`[1] 重译：${sentences[0]!.text}`] };
    });
    t.show('t');
    await t.service.idle();
    expect(t.asked()).toEqual([['First.', 'Second.', 'Third.'], ['Second.']]);
    expect(t.stored('t-1')).toBe('第一。第二。');
    expect(t.stored('t-2')).toBe('重译：Second.');
    expect(t.stored('t-3')).toBe('第三。');
    expect(t.of('translation.failed')).toEqual([]);
    // The retry has the neighbouring sentences as context.
    expect(t.llm.requests[1]!.messages[0]!.content).toContain('Sarah: First.');
    expect(t.latency[0]).toMatchObject({ outcome: 'ok', requests: 2, sentences: 3 });
  });

  it('accepts an unmarked answer for a single sentence', async () => {
    const t = setup([{ id: 't', say: ['Only invoicing.'] }], () => ({ chunks: ['只有', '开票部分。'] }));
    t.show('t');
    await t.service.idle();
    expect(t.stored('t-1')).toBe('只有开票部分。');
    expect(t.llm.requests).toHaveLength(1);
  });

  it('retries sentence by sentence when the answer has no usable markers, and reports what still fails', async () => {
    const t = setup([{ id: 't', say: ['First.', 'Second.'] }], (req, n) => {
      if (n === 0) return { chunks: ['Sure! Here is the translation: 第一。第二。'] };
      const [only] = parseNumberedSentences(req.messages[0]!.content);
      return only!.text === 'First.' ? { chunks: ['第一。'] } : { chunks: ['   '] };
    });
    t.show('t');
    await t.service.idle();
    expect(t.asked()).toEqual([['First.', 'Second.'], ['First.'], ['Second.']]);
    expect(t.stored('t-1')).toBe('第一。');
    expect(t.stored('t-2')).toBeNull();
    expect(t.of('translation.failed')).toEqual([
      { type: 'translation.failed', meetingId: M, turnId: 't', utteranceIds: ['t-2'], lang: ZH, error: { code: 'bad-output', message: expect.any(String) } },
    ]);
    expect(t.latency[0]).toMatchObject({ outcome: 'bad-output' });
  });

  it('keeps sentences that completed before the stream broke, and fails the rest', async () => {
    const t = setup([{ id: 't', say: ['First.', 'Second.', 'Third.'] }], () => ({ chunks: ['[1] 第一。\n[2] 第'], error: new LlmFailure('network') }));
    t.show('t');
    await t.service.idle();
    expect(t.stored('t-1')).toBe('第一。');
    expect(t.stored('t-2')).toBeNull();
    expect(t.of('translation.failed')[0]).toMatchObject({ utteranceIds: ['t-2', 't-3'], error: { code: 'network' } });
    // No second attempt after a real failure.
    expect(t.llm.requests).toHaveLength(1);
  });
});

describe('TranslationService: failure and retry', () => {
  it.each(['not-logged-in', 'usage-limit', 'no-api-key', 'overloaded'] as const)('reports %s on the turn with its message, stores nothing, and logs it', async (code) => {
    const t = setup(TURNS, () => ({ error: new LlmFailure(code) }));
    t.show('t1');
    await t.service.idle();
    const failed = t.of('translation.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ turnId: 't1', utteranceIds: ['t1-1', 't1-2'], lang: ZH, error: { code } });
    expect(failed[0]!.error.message.length).toBeGreaterThan(10);
    expect(t.store.listTranslations(M)).toEqual([]);
    expect(t.latency).toHaveLength(1);
    expect(t.latency[0]).toMatchObject({ reason: 'click', outcome: code, firstTextMs: null, completeMs: null });
    // The view stays "preferred": the turn shows the retry, not a silent fallback.
    expect(t.store.getTurn('t1')!.displayLang).toBe('preferred');
  });

  it('retry translates what failed', async () => {
    let fail = true;
    const echo = echoTranslation();
    const t = setup(TURNS, (req, n) => (fail ? { error: new LlmFailure('overloaded') } : echo(req, n)));
    t.show('t1');
    await t.service.idle();
    fail = false;
    t.service.request({ meetingId: M, turnId: 't1', targetLang: ZH, reason: 'retry' });
    await t.service.idle();
    expect(t.stored('t1-1')).not.toBeNull();
    expect(t.stored('t1-2')).not.toBeNull();
    expect(t.latency.map((e) => [e.reason, e.outcome])).toEqual([['click', 'overloaded'], ['retry', 'ok']]);
  });
});

describe('TranslationService: following a turn that is still being spoken', () => {
  function finalize(t: ReturnType<typeof setup>, turnId: string, n: number, text: string): void {
    const utterance = { id: `${turnId}-${n}`, turnId, startMs: 50_000 + n * 1_000, endMs: 50_900 + n * 1_000, text };
    t.store.insertUtterance(utterance);
    t.service.onEvent({ type: 'utterance.final', meetingId: M, turnId, utterance });
  }

  it('translates each new final sentence of a turn in translated view, and only that sentence', async () => {
    const t = setup([{ id: 'prev', say: ['Earlier remark.'] }, { id: 'live', speaker: 'ch1:1', say: ['First sentence so far.'] }]);
    t.service.onEvent(listening(M));
    t.show('live');
    await t.service.idle();
    expect(t.service.isFollowing('live')).toBe(true);
    expect(t.asked()).toEqual([['First sentence so far.']]);

    finalize(t, 'live', 2, 'A second sentence arrives.');
    await t.service.idle();
    finalize(t, 'live', 3, 'And a third.');
    await t.service.idle();

    expect(t.asked()).toEqual([['First sentence so far.'], ['A second sentence arrives.'], ['And a third.']]);
    expect(t.stored('live-3')).toBe(fakeTranslate('And a third.', ZH));
    // Each new sentence is translated with what came before it as context.
    expect(t.llm.requests[2]!.messages[0]!.content).toContain('发言人 2: A second sentence arrives.');
    expect(t.latency.map((e) => e.reason)).toEqual(['click', 'follow', 'follow']);
    // In-progress text is never sent: only stored final sentences are.
    expect(JSON.stringify(t.llm.requests)).not.toContain('partial');
  });

  it('picks up a sentence that finalizes while the previous request is still running', async () => {
    const t = setup([{ id: 'live', say: ['One.'] }], echoTranslation({ firstDelayMs: 25 }));
    t.service.onEvent(listening(M));
    t.show('live');
    await sleep(5);
    finalize(t, 'live', 2, 'Two.');
    finalize(t, 'live', 3, 'Three.');
    await t.service.idle();
    expect(t.asked()).toEqual([['One.'], ['Two.', 'Three.']]);
    expect(t.llm.maxActive).toBe(1);
  });

  it('does not follow a turn in source view, another turn, or a saved meeting', async () => {
    const t = setup([{ id: 'a', say: ['One.'] }, { id: 'b', say: ['Other.'] }]);
    // Not in session: translated view of a saved turn follows nothing.
    t.show('a');
    await t.service.idle();
    expect(t.service.isFollowing('a')).toBe(false);

    t.service.onEvent(listening(M));
    t.show('a');
    finalize(t, 'b', 2, 'Other turn keeps talking.');
    await t.service.idle();
    expect(t.asked().flat()).not.toContain('Other turn keeps talking.');

    t.hide('a');
    expect(t.service.isFollowing('a')).toBe(false);
    finalize(t, 'a', 2, 'Back in source view.');
    await t.service.idle();
    expect(t.asked().flat()).not.toContain('Back in source view.');
  });

  it('stops following when the session ends, but finishes what was already said', async () => {
    const t = setup([{ id: 'live', say: ['One.'] }], echoTranslation({ firstDelayMs: 20 }));
    t.service.onEvent(listening(M));
    t.show('live');
    await sleep(5);
    // Stop: the provider flushes a last final while stopping, then the session is idle.
    t.service.onEvent({ type: 'session.state', session: { ...IDLE_SESSION, status: 'stopping', mode: 'live', meetingId: M } });
    finalize(t, 'live', 2, 'Last words.');
    t.service.onEvent({ type: 'session.state', session: IDLE_SESSION });
    expect(t.service.isFollowing('live')).toBe(false);
    await t.service.idle();
    expect(t.stored('live-1')).not.toBeNull();
    expect(t.stored('live-2')).not.toBeNull();
    expect(t.of('translation.failed')).toEqual([]);
  });

  it('gets a helper ready for the language pair when a session starts and as turns start', () => {
    const t = setup(TURNS);
    t.service.onEvent(listening(M));
    expect(t.llm.prepared).toEqual([{ system: translationSystemPrompt('en', ZH), model: TRANSLATION_MODEL, reasoning: 'none' }]);
    const turn = t.store.getTurn('t1')!;
    const speaker = { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 };
    t.service.onEvent({ type: 'turn.started', meetingId: M, turn: { ...turn, sourceLang: 'ja' }, speaker });
    expect(t.llm.prepared.at(-1)!.system).toBe(translationSystemPrompt('ja', ZH));
    // A turn already in the preferred language needs no helper.
    t.service.onEvent({ type: 'turn.started', meetingId: M, turn: { ...turn, sourceLang: 'zh-hans' }, speaker });
    expect(t.llm.prepared).toHaveLength(2);
  });
});

describe('TranslationService: cancellation', () => {
  it('switching back aborts the request, stores nothing unfinished, and says so', async () => {
    const t = setup([{ id: 't', say: ['First.', 'Second.', 'Third.'] }], echoTranslation({ firstDelayMs: 5, chunkDelayMs: 8, chunkSize: 6 }));
    t.show('t');
    // Wait until the first sentence is complete, then switch back mid-stream.
    while (!t.of('translation.delta').some((d) => d.done)) await sleep(2);
    t.hide('t');
    await t.service.idle();

    expect(t.llm.requests[0]!.signal!.aborted).toBe(true);
    expect(t.stored('t-1')).not.toBeNull(); // complete before the switch: kept
    expect(t.stored('t-3')).toBeNull();
    const failed = t.of('translation.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.error.code).toBe('aborted');
    expect(failed[0]!.utteranceIds).toContain('t-3');
    expect(t.store.getTurn('t')!.displayLang).toBe('source');
    expect(t.latency[0]).toMatchObject({ outcome: 'cancelled', completeMs: null });
    expect(t.llm.active).toBe(0);
    // No deltas after the cancellation.
    const cancelledAt = t.events.findIndex((e) => e.type === 'translation.failed');
    expect(t.events.slice(cancelledAt + 1).some((e) => e.type === 'translation.delta')).toBe(false);
  });

  it('a request still waiting for a slot is cancelled without ever reaching the model', async () => {
    const turns = Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, say: [`Sentence ${i}.`] }));
    const t = setup(turns, echoTranslation({ firstDelayMs: 30 }), { maxConcurrent: 1 });
    for (const turn of turns) t.show(turn.id);
    t.hide('t4');
    await t.service.idle();
    expect(t.asked().flat()).not.toContain('Sentence 4.');
    expect(t.latency.find((e) => e.outcome === 'cancelled')).toMatchObject({ requests: 0 });
  });

  it('dispose and deleting the meeting abort everything in flight', async () => {
    const t = setup(TURNS, echoTranslation({ firstDelayMs: 50 }));
    t.show('t1');
    t.show('t2');
    await sleep(5);
    t.service.cancelMeeting(M);
    await t.service.idle();
    expect(t.llm.requests.every((r) => r.signal!.aborted)).toBe(true);
    expect(t.store.listTranslations(M)).toEqual([]);

    t.show('t3');
    await sleep(5);
    t.service.dispose();
    await t.service.idle();
    expect(t.stored('t3-1')).toBeNull();
    // After dispose nothing starts.
    t.service.request({ meetingId: M, turnId: 't3', targetLang: ZH });
    expect(t.llm.requests).toHaveLength(3);
  });
});

describe('TranslationService: bounded concurrency', () => {
  it(`never runs more than ${MAX_CONCURRENT_REQUESTS} requests at once`, async () => {
    const turns = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, say: [`Sentence ${i}.`] }));
    const t = setup(turns, echoTranslation({ firstDelayMs: 10 }));
    for (const turn of turns) t.show(turn.id);
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(12);
    expect(t.llm.maxActive).toBe(MAX_CONCURRENT_REQUESTS);
    expect(t.store.listTranslations(M)).toHaveLength(12);
    expect(t.latency.some((e) => e.queuedMs > 0)).toBe(true);
  });

  it('a click goes ahead of queued "Translate all" work', async () => {
    const turns = Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, say: Array.from({ length: MAX_SENTENCES_PER_REQUEST }, (_, j) => `Turn ${i} sentence ${j}.`) }));
    const t = setup(turns, echoTranslation({ firstDelayMs: 15, chunkSize: 4000 }), { maxConcurrent: 1, batchWorkers: 1 });
    t.service.translateAll({ meetingId: M, targetLang: ZH });
    await sleep(3);
    t.show('t5'); // the last turn: "Translate all" would reach it last
    await t.service.idle();
    const order = t.asked().map((s) => s[0]);
    expect(order.indexOf('Turn 5 sentence 0.')).toBe(1);
    // "Translate all" then skips what the click already translated.
    expect(t.llm.requests).toHaveLength(6);
  });
});

describe('TranslationService: translate all', () => {
  const MEETING: TurnSpec[] = [
    { id: 'a', say: ['One.', 'Two.'] },
    { id: 'b', speaker: 'ch1:1', say: ['Three.'] },
    { id: 'zh', speaker: 'ch0:_', lang: 'zh-Hans', say: ['我同意。'] },
    { id: 'c', say: ['Four.', 'Five.'] },
    { id: 'ja', speaker: 'ch1:1', lang: 'ja', say: ['はい。'] },
    { id: 'empty', say: [] },
  ];

  it('translates every untranslated turn in batches, reports progress and switches each turn when it is complete', async () => {
    const t = setup(MEETING);
    expect(t.service.translateAll({ meetingId: M, targetLang: ZH })).toEqual({ total: 6 });
    await t.service.idle();

    // Consecutive turns of one language share a request; another source language starts a new one.
    expect(t.asked()).toEqual([['One.', 'Two.', 'Three.', 'Four.', 'Five.'], ['はい。']]);
    expect(t.llm.requests[0]!.system).toBe(translationSystemPrompt('en', ZH));
    expect(t.llm.requests[1]!.system).toBe(translationSystemPrompt('ja', ZH));
    // Speakers are told apart inside one request.
    expect(t.llm.requests[0]!.messages[0]!.content).toMatch(/speaker="Sarah">\n\[1\] One\.\n\[2\] Two\.\n<\/sentences>\n<sentences [^>]*speaker="发言人 2">\n\[3\] Three\./);

    const progress = t.of('translation.progress');
    expect(progress[0]).toMatchObject({ state: 'running', done: 0, total: 6, failed: 0, lang: ZH });
    expect(progress.at(-1)).toMatchObject({ state: 'done', done: 6, total: 6, failed: 0 });
    expect(progress.every((p, i) => i === 0 || p.done >= progress[i - 1]!.done)).toBe(true);

    // Every translatable turn with text is now in translated view; the Chinese turn and the empty one are untouched.
    const switched = t.of('turn.displayLang').flatMap((e) => (e.displayLang === 'preferred' ? e.turnIds : []));
    expect([...new Set(switched)].sort()).toEqual(['a', 'b', 'c', 'ja']);
    expect(t.store.getTurn('zh')!.displayLang).toBe('source');
    expect(t.store.getTurn('empty')!.displayLang).toBe('source');
    expect(t.store.getTranslation('zh-1', ZH)).toBeNull();
    // Each turn got its own `translation.requested`, so the UI knows which sentences are on the way.
    expect(t.of('translation.requested').map((e) => e.turnId)).toEqual(['a', 'b', 'c', 'ja']);
    expect(t.latency.at(-1)).toMatchObject({ reason: 'batch', outcome: 'ok', sentences: 6, requests: 2 });
  });

  it('is instant when everything is stored already', async () => {
    const t = setup(MEETING);
    t.service.translateAll({ meetingId: M, targetLang: ZH });
    await t.service.idle();
    t.service.setDisplayLang({ meetingId: M, turnIds: ['a', 'b', 'c', 'ja'], displayLang: 'source' });
    const requests = t.llm.requests.length;
    expect(t.service.translateAll({ meetingId: M, targetLang: ZH })).toEqual({ total: 0 });
    expect(t.llm.requests).toHaveLength(requests);
    expect(t.of('translation.progress').at(-1)).toMatchObject({ state: 'done', total: 0 });
    expect(t.store.getTurn('a')!.displayLang).toBe('preferred');
  });

  it('can be cancelled: what is translated stays, the rest stays in the original', async () => {
    const turns = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, say: Array.from({ length: MAX_SENTENCES_PER_REQUEST }, (_, j) => `Turn ${i} sentence ${j}.`) }));
    const t = setup(turns, echoTranslation({ firstDelayMs: 10, chunkSize: 4000 }), { batchWorkers: 1 });
    t.service.translateAll({ meetingId: M, targetLang: ZH });
    while (!t.of('turn.displayLang').length) await sleep(2);
    t.service.cancelAll(M);
    await t.service.idle();

    const last = t.of('translation.progress').at(-1)!;
    expect(last.state).toBe('cancelled');
    expect(last.done).toBeGreaterThan(0);
    expect(last.done).toBeLessThan(last.total);
    expect(t.store.getTurn('t0')!.displayLang).toBe('preferred');
    expect(t.store.getTurn('t7')!.displayLang).toBe('source');
    expect(t.store.listUntranslated('t7', ZH)).toHaveLength(MAX_SENTENCES_PER_REQUEST);
    // It can be started again and finishes the rest.
    t.llm.setScript(echoTranslation());
    t.service.translateAll({ meetingId: M, targetLang: ZH });
    await t.service.idle();
    expect(t.store.listUntranslatedInMeeting(M, ZH)).toEqual([]);
  });

  it('stops at once on a failure that would repeat (not signed in), and says why', async () => {
    const turns = Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, say: Array.from({ length: MAX_SENTENCES_PER_REQUEST }, (_, j) => `Turn ${i} sentence ${j}.`) }));
    const t = setup(turns, () => ({ error: new LlmFailure('not-logged-in') }), { batchWorkers: 1 });
    t.service.translateAll({ meetingId: M, targetLang: ZH });
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1);
    expect(t.of('translation.progress').at(-1)).toMatchObject({ state: 'failed', done: 0, error: { code: 'not-logged-in' } });
    expect(t.of('turn.displayLang')).toEqual([]);
  });

  it('goes on past a failure that may not repeat, and counts what it could not translate', async () => {
    const echo = echoTranslation();
    const turns = Array.from({ length: 3 }, (_, i) => ({ id: `t${i}`, say: Array.from({ length: MAX_SENTENCES_PER_REQUEST }, (_, j) => `Turn ${i} sentence ${j}.`) }));
    const t = setup(turns, (req, n) => (n === 1 ? { error: new LlmFailure('overloaded') } : echo(req, n)), { batchWorkers: 1 });
    t.service.translateAll({ meetingId: M, targetLang: ZH });
    await t.service.idle();
    expect(t.of('translation.progress').at(-1)).toMatchObject({ state: 'done', done: MAX_SENTENCES_PER_REQUEST * 2, failed: MAX_SENTENCES_PER_REQUEST, error: { code: 'overloaded' } });
    expect(t.store.getTurn('t0')!.displayLang).toBe('preferred');
    expect(t.store.getTurn('t1')!.displayLang).toBe('source');
    expect(t.store.getTurn('t2')!.displayLang).toBe('preferred');
  });

  it('refuses a second run for the same meeting while one is running, and an unknown meeting', async () => {
    const t = setup(MEETING, echoTranslation({ firstDelayMs: 20 }));
    t.service.translateAll({ meetingId: M, targetLang: ZH });
    expect(() => t.service.translateAll({ meetingId: M, targetLang: ZH })).toThrow(/already being translated/);
    expect(() => t.service.translateAll({ meetingId: 'nope', targetLang: ZH })).toThrow('Unknown meeting.');
    await t.service.idle();
  });

  it('packs sentences into requests in order, never mixing source languages', () => {
    const u = (id: string, sourceLang: string, text = 'x') => ({ id, turnId: 't', startMs: 0, endMs: 1, text, speakerKey: 's', sourceLang });
    const many = Array.from({ length: MAX_SENTENCES_PER_REQUEST + 3 }, (_, i) => u(`e${i}`, 'en'));
    const packs = packSentences([...many, u('j1', 'ja'), u('e-last', 'en'), u('big', 'en', 'y'.repeat(5_000)), u('after', 'en')]);
    expect(packs.map((p) => p.map((x) => x.sourceLang)[0])).toEqual(['en', 'en', 'ja', 'en', 'en', 'en']);
    expect(packs.map((p) => p.length)).toEqual([MAX_SENTENCES_PER_REQUEST, 3, 1, 1, 1, 1]);
    expect(packs.flat().map((x) => x.id)).toEqual([...many.map((x) => x.id), 'j1', 'e-last', 'big', 'after']);
  });
});

describe('latency log', () => {
  it('records every click: backend, model, turn length, time to first text and to complete; a stored turn as cached', async () => {
    const t = setup(TURNS, echoTranslation({ firstDelayMs: 15, chunkDelayMs: 2 }));
    t.show('t1');
    await t.service.idle();
    t.hide('t1');
    t.show('t1');
    await t.service.idle();

    expect(t.latency).toHaveLength(2);
    const [first, second] = t.latency;
    expect(first).toMatchObject({ reason: 'click', backend: 'fake', model: TRANSLATION_MODEL, sourceLang: 'en', targetLang: ZH, sentences: 2, chars: 71, cached: false, outcome: 'ok', requests: 1 });
    expect(first!.firstTextMs!).toBeGreaterThanOrEqual(10);
    expect(first!.completeMs!).toBeGreaterThanOrEqual(first!.firstTextMs!);
    expect(first!.llm).toEqual({ fake: true });
    expect(second).toMatchObject({ reason: 'click', cached: true, firstTextMs: 0, completeMs: 0, sentences: 0, outcome: 'ok', requests: 0 });
  });

  it('writes one JSON line per entry, with numbers and codes only: no transcript text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nt-latency-'));
    try {
      const file = join(dir, 'sub', 'translation-latency.jsonl');
      const log = new LatencyLog(file);
      const store = new Store(':memory:');
      seed(store, TURNS);
      const service = new TranslationService({ store, llm: new FakeLlmClient(), broadcast: () => {}, latency: log });
      service.setDisplayLang({ meetingId: M, turnIds: ['t1'], displayLang: 'preferred', targetLang: ZH });
      service.setDisplayLang({ meetingId: M, turnIds: ['t2'], displayLang: 'preferred', targetLang: ZH });
      await service.idle();
      await log.flush();
      const lines = readFileSync(file, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(2);
      const entry = JSON.parse(lines[0]!) as LatencyEntry;
      expect(Object.keys(entry).sort()).toEqual(
        ['at', 'backend', 'cached', 'chars', 'completeMs', 'firstTextMs', 'llm', 'model', 'outcome', 'queuedMs', 'reason', 'requests', 'sentences', 'sourceLang', 'targetLang'].sort(),
      );
      const all = lines.join('\n');
      for (const turn of TURNS) for (const sentence of turn.say) expect(all).not.toContain(sentence);
      expect(all).not.toContain('⟦');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('TranslationService: the "translate latest turn" hotkey', () => {
  const idle: AppEvent = { type: 'session.state', session: IDLE_SESSION };

  it('toggles the most recent turn that has text, in the running session and after it stopped', async () => {
    const t = setup([...TURNS, { id: 'empty', say: [] }]);
    // No meeting has been on screen yet: nothing to act on.
    expect(t.service.toggleLatest(ZH)).toBe('nothing');

    t.service.onEvent(listening(M));
    expect(t.service.toggleLatest(ZH)).toBe('translated');
    await t.service.idle();
    // The newest turn with text is t3; the newer turn without any text is skipped.
    expect(t.of('turn.displayLang')).toEqual([{ type: 'turn.displayLang', meetingId: M, turnIds: ['t3'], displayLang: 'preferred' }]);
    expect(t.stored('t3-1')).toBe(fakeTranslate('Sure, go ahead.', ZH));
    expect(t.service.isFollowing('t3')).toBe(true);
    expect(t.latency[0]).toMatchObject({ reason: 'click', sentences: 1 });

    expect(t.service.toggleLatest(ZH)).toBe('original');
    expect(t.store.getTurn('t3')!.displayLang).toBe('source');

    // After Stop the transcript is still on screen, so the hotkey still works (from the stored translation).
    t.service.onEvent(idle);
    expect(t.service.toggleLatest(ZH)).toBe('translated');
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(1);
    expect(t.latency.at(-1)).toMatchObject({ cached: true });
  });

  it('quietly does nothing when the latest turn is already in my language', async () => {
    const t = setup([{ id: 'en', say: ['Hello.'] }, { id: 'zh', lang: 'zh-Hans', say: ['我同意。'] }]);
    t.service.onEvent(listening(M));
    expect(t.service.toggleLatest(ZH)).toBe('nothing');
    expect(t.service.toggleLatest('ZH-hans')).toBe('nothing');
    await t.service.idle();
    expect(t.events.filter((e) => e.type !== 'session.state')).toEqual([]);
    expect(t.llm.requests).toHaveLength(0);
    // With another language as "mine", that same turn is the one to translate.
    expect(t.service.toggleLatest('en')).toBe('translated');
    await t.service.idle();
    expect(t.stored('zh-1', 'en')).toBe(fakeTranslate('我同意。', 'en'));
  });

  it('does nothing for a meeting with no text, an unsaved meeting, or a deleted one', () => {
    const t = setup([{ id: 'empty', say: [] }]);
    t.service.onEvent(listening(M));
    expect(t.service.toggleLatest(ZH)).toBe('nothing');
    t.service.onEvent(listening('not-in-the-store'));
    expect(t.service.toggleLatest(ZH)).toBe('nothing');
    const again = setup(TURNS);
    again.service.onEvent(listening(M));
    again.service.onEvent(idle);
    again.service.cancelMeeting(M);
    expect(again.service.toggleLatest(ZH)).toBe('nothing');
  });
});

describe('TranslationService: the hotkey and a turn that is only being spoken so far', () => {
  it('switches the turn with the in-progress line, which then arrives translated sentence by sentence', async () => {
    const t = setup(TURNS);
    t.service.onEvent(listening(M));
    // A new speaker starts: the turn exists, with an in-progress line and no finalized sentence.
    const turn = { id: 'new', meetingId: M, speakerKey: 'ch1:1', sourceLang: 'en', startMs: 90_000, endMs: null, displayLang: 'source' as const };
    t.store.insertTurn(turn);
    t.service.onEvent({ type: 'turn.started', meetingId: M, turn, speaker: { speakerKey: 'ch1:1', displayName: null, isSelf: false, ordinal: 2 } });
    t.service.onEvent({ type: 'utterance.partial', meetingId: M, turnId: 'new', text: 'I like that, but', startMs: 90_000, endMs: 91_000 });

    expect(t.service.toggleLatest(ZH)).toBe('translated');
    expect(t.of('turn.displayLang').at(-1)).toMatchObject({ turnIds: ['new'], displayLang: 'preferred' });
    expect(t.service.isFollowing('new')).toBe(true);
    expect(t.llm.requests).toHaveLength(0); // nothing final to translate yet
    expect(t.latency).toEqual([]);

    const utterance = { id: 'new-1', turnId: 'new', startMs: 90_000, endMs: 92_000, text: 'I like that, but we should ask sales first.' };
    t.store.insertUtterance(utterance);
    t.service.onEvent({ type: 'utterance.final', meetingId: M, turnId: 'new', utterance });
    await t.service.idle();
    expect(t.stored('new-1')).toBe(fakeTranslate(utterance.text, ZH));
  });

  it('an in-progress line that was cleared, or belongs to a finished session, does not count', () => {
    const t = setup(TURNS);
    t.service.onEvent(listening(M));
    const turn = { id: 'new', meetingId: M, speakerKey: 'ch1:1', sourceLang: 'en', startMs: 90_000, endMs: null, displayLang: 'source' as const };
    t.store.insertTurn(turn);
    t.service.onEvent({ type: 'utterance.partial', meetingId: M, turnId: 'new', text: 'Uh', startMs: 90_000, endMs: 90_500 });
    t.service.onEvent({ type: 'utterance.partial', meetingId: M, turnId: 'new', text: '', startMs: 90_000, endMs: 90_500 });
    expect(t.service.toggleLatest(ZH)).toBe('translated');
    expect(t.of('turn.displayLang').at(-1)!.turnIds).toEqual(['t3']);
    t.service.onEvent({ type: 'utterance.partial', meetingId: M, turnId: 'new', text: 'Uh, so', startMs: 90_000, endMs: 90_900 });
    t.service.onEvent({ type: 'session.state', session: IDLE_SESSION }); // the session ends: in-progress lines are dropped
    expect(t.service.toggleLatest(ZH)).toBe('original');
    expect(t.of('turn.displayLang').at(-1)!.turnIds).toEqual(['t3']);
  });
});

describe('TranslationService: changing "My language" (M2-D-05)', () => {
  it('never calls the model: translated turns go back to the original, work in flight is cancelled, stored translations stay', async () => {
    const t = setup(TURNS, echoTranslation({ firstDelayMs: 30 }));
    t.service.onEvent(listening(M));
    t.show('t1');
    await t.service.idle();
    t.show('t2'); // still being translated when the setting changes
    await sleep(5);
    const requests = t.llm.requests.length;

    t.service.preferredLangChanged();
    await t.service.idle();

    expect(t.llm.requests).toHaveLength(requests);
    expect(t.llm.requests.at(-1)!.signal!.aborted).toBe(true);
    expect(t.of('turn.displayLang').at(-1)).toEqual({ type: 'turn.displayLang', meetingId: M, turnIds: ['t1', 't2'], displayLang: 'source' });
    expect(t.store.getTurn('t1')!.displayLang).toBe('source');
    expect(t.store.getTurn('t2')!.displayLang).toBe('source');
    // What was translated into the old language is kept, for the day the user switches back.
    expect(t.stored('t1-1')).not.toBeNull();
    expect(t.stored('t2-1')).toBeNull();
    // Nothing is followed any more: a new sentence of a turn that was in translation is not sent.
    expect(t.service.isFollowing('t1')).toBe(false);
    const utterance = { id: 't1-3', turnId: 't1', startMs: 70_000, endMs: 71_000, text: 'One more.' };
    t.store.insertUtterance(utterance);
    t.service.onEvent({ type: 'utterance.final', meetingId: M, turnId: 't1', utterance });
    await t.service.idle();
    expect(t.llm.requests).toHaveLength(requests);
  });

  it('covers every meeting in the store and stops a running "Translate all"', async () => {
    const t = setup(TURNS, echoTranslation({ firstDelayMs: 40 }));
    seed(t.store, [{ id: 'x1', say: ['Elsewhere.'] }], 'm2');
    t.store.setTurnsDisplayLang(['x1'], 'preferred');
    t.service.translateAll({ meetingId: M, targetLang: ZH });
    await sleep(5);
    t.service.preferredLangChanged();
    await t.service.idle();
    expect(t.of('translation.progress').at(-1)!.state).toBe('cancelled');
    expect(t.store.getTurn('x1')!.displayLang).toBe('source');
    expect(t.of('turn.displayLang').some((e) => e.meetingId === 'm2' && e.turnIds.join() === 'x1' && e.displayLang === 'source')).toBe(true);
    expect(t.store.resetTranslatedView().size).toBe(0);
  });

  it('the settings command resets the view before the windows learn the new language, and only for a language change', async () => {
    const { createCommandHandlers } = await import('../src/main/ipc/handlers');
    const order: string[] = [];
    let preferredLang = 'zh-Hans';
    const view = () => ({ settings: { preferredLang }, providerKeys: {}, secureStorageAvailable: true });
    const handlers = createCommandHandlers({
      afterMeeting: {} as never,
      glossary: {} as never,
      controller: {} as never,
      store: {} as never,
      settings: {
        get: () => ({ preferredLang }),
        apply: (patch: { preferredLang?: string }) => {
          if (patch.preferredLang) preferredLang = patch.preferredLang;
          return view();
        },
      } as never,
      translation: { preferredLangChanged: () => order.push('translation reset') } as never,
      llm: {} as never,
      assistant: {} as never,
      shell: { settingsChanged: () => order.push('windows told') } as never,
      insights: { settingsChanged: () => undefined } as never,
    });
    const sender = { senderId: 1 }; // which window asked; this command does not depend on it
    await handlers['settings.set']({ keepRawAudio: true }, sender);
    expect(order).toEqual(['windows told']);
    await handlers['settings.set']({ preferredLang: 'ZH-hans' }, sender); // the same language, spelled differently
    expect(order).toEqual(['windows told', 'windows told']);
    await handlers['settings.set']({ preferredLang: 'ja' }, sender);
    expect(order.slice(2)).toEqual(['translation reset', 'windows told']);
  });
});
