import { describe, expect, it } from 'vitest';
import type { Scenario, Speaker, TranscriptEvent } from '@shared/index';
import type { SttSegment, SttWord } from '@shared/stt';
import { LiveTranscriptAssembler, type AssemblerOptions } from '../src/main/pipeline';
import { splitSentences } from '../src/main/pipeline/text';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseReplayLog } from '../src/main/replay';
import { DEFAULT_MOCK_SCRIPT, OVERLAP_MOCK_SCRIPT, parseDeepgramResults, scriptToEvents } from '../src/main/stt';

/* ------------------------------------------------------------ test bench */

type TurnView = {
  id: string;
  speakerKey: string;
  speaker: Speaker;
  lang: string;
  startMs: number;
  sentences: string[];
  inProgress: string;
};

/** Applies events the way a consumer would, and checks the contract's rules on every event. */
function bench(scenario: Scenario = 'online', options: Partial<AssemblerOptions> = {}) {
  let n = 0;
  const assembler = new LiveTranscriptAssembler({ meetingId: 'm1', scenario, newId: () => `id${++n}`, ...options });
  const events: TranscriptEvent[] = [];
  const turns: TurnView[] = [];
  const finalIds = new Set<string>();
  const byId = (id: string): TurnView => {
    const turn = turns.find((t) => t.id === id);
    // Rule 1: turn.started comes before anything that names the turn.
    if (!turn) throw new Error(`event for unknown turn ${id}`);
    return turn;
  };
  assembler.onEvent((event) => {
    events.push(event);
    expect(event.meetingId).toBe('m1');
    if (event.type === 'turn.started') {
      expect(turns.some((t) => t.id === event.turn.id)).toBe(false);
      expect(event.turn.speakerKey).toBe(event.speaker.speakerKey);
      turns.push({
        id: event.turn.id,
        speakerKey: event.turn.speakerKey,
        speaker: event.speaker,
        lang: event.turn.sourceLang,
        startMs: event.turn.startMs,
        sentences: [],
        inProgress: '',
      });
    } else if (event.type === 'utterance.partial') {
      byId(event.turnId).inProgress = event.text;
      expect(event.endMs).toBeGreaterThanOrEqual(event.startMs);
    } else if (event.type === 'utterance.final') {
      // Rule 2: a final is emitted once per id and is never corrected.
      expect(finalIds.has(event.utterance.id)).toBe(false);
      finalIds.add(event.utterance.id);
      expect(event.utterance.text.trim()).not.toBe('');
      expect(event.utterance.endMs).toBeGreaterThanOrEqual(event.utterance.startMs);
      const turn = byId(event.turnId);
      turn.sentences.push(event.utterance.text);
      turn.inProgress = '';
    }
  });
  return {
    assembler,
    events,
    turns,
    push: (...segments: SttSegment[]) => segments.forEach((s) => assembler.push(s)),
    /** [speakerKey, sentences] of every turn that has text, in order of appearance. */
    transcript: () => turns.filter((t) => t.sentences.length > 0).map((t) => [t.speakerKey, t.sentences] as const),
    allSentences: () => turns.flatMap((t) => t.sentences),
    inProgress: () => turns.filter((t) => t.inProgress).map((t) => [t.speakerKey, t.inProgress] as const),
  };
}

type SegOptions = { channel?: number; speaker?: string | null; lang?: string; wordSpeakers?: (string | undefined)[]; wordLangs?: string[]; noWords?: boolean };

/** A segment whose words are 200 ms long with 50 ms between them, starting at `startMs`. */
function seg(isFinal: boolean, startMs: number, text: string, o: SegOptions = {}): SttSegment {
  const speaker = o.speaker === undefined ? '0' : o.speaker;
  const tokens = text.split(/\s+/).filter(Boolean);
  const words: SttWord[] = tokens.map((token, i) => {
    const word: SttWord = { text: token, start: startMs + i * 250, end: startMs + i * 250 + 200 };
    const s = o.wordSpeakers ? o.wordSpeakers[i] : (speaker ?? undefined);
    if (s !== undefined) word.speaker = s;
    if (o.wordLangs) word.language = o.wordLangs[i];
    return word;
  });
  return {
    channel: o.channel ?? 1,
    speaker,
    language: o.lang ?? 'en',
    text,
    words: o.noWords ? [] : words,
    isFinal,
    startMs,
    endMs: words.length ? words[words.length - 1]!.end : startMs,
  };
}
const partial = (startMs: number, text: string, o?: SegOptions): SttSegment => seg(false, startMs, text, o);
const final = (startMs: number, text: string, o?: SegOptions): SttSegment => seg(true, startMs, text, o);

/* ------------------------------------------------------------------ tests */

describe('TranscriptAssembler: lines and sentences', () => {
  it('shows one in-progress line that each partial replaces, then one sentence', () => {
    const b = bench();
    b.push(partial(1000, 'Good morning'), partial(1000, 'Good morning everyone, let us'), final(1000, 'Good morning everyone, let us begin.'));
    expect(b.events.map((e) => e.type)).toEqual(['turn.started', 'utterance.partial', 'utterance.partial', 'utterance.final']);
    expect(b.turns).toHaveLength(1);
    expect(b.turns[0]).toMatchObject({ speakerKey: 'ch1:0', lang: 'en', startMs: 1000, sentences: ['Good morning everyone, let us begin.'], inProgress: '' });
    const last = b.events.at(-1)!;
    expect(last.type === 'utterance.final' && last.utterance).toMatchObject({ startMs: 1000, endMs: 2450, turnId: b.turns[0]!.id });
  });

  it('splits a final holding several sentences, with times taken from the words', () => {
    const b = bench();
    b.push(final(1000, 'The staging cluster moved. Production is Thursday! Any questions?'));
    expect(b.allSentences()).toEqual(['The staging cluster moved.', 'Production is Thursday!', 'Any questions?']);
    const finals = b.events.flatMap((e) => (e.type === 'utterance.final' ? [e.utterance] : []));
    expect(finals.map((u) => [u.startMs, u.endMs])).toEqual([[1000, 1950], [2000, 2700], [2750, 3200]]);
    expect(b.turns).toHaveLength(1);
  });

  it('holds an unfinished final as the in-progress line and completes it with the next final', () => {
    const b = bench();
    b.push(final(1000, 'Good morning everyone, let us review the'));
    // Provider-final text that is not a sentence yet: visible, but not emitted as final.
    expect(b.allSentences()).toEqual([]);
    expect(b.inProgress()).toEqual([['ch1:0', 'Good morning everyone, let us review the']]);
    b.push(partial(2800, 'Kubernetes'));
    expect(b.inProgress()).toEqual([['ch1:0', 'Good morning everyone, let us review the Kubernetes']]);
    b.push(final(2800, 'Kubernetes migration. After that'));
    expect(b.allSentences()).toEqual(['Good morning everyone, let us review the Kubernetes migration.']);
    expect(b.inProgress()).toEqual([['ch1:0', 'After that']]);
    const u = b.events.flatMap((e) => (e.type === 'utterance.final' ? [e.utterance] : []))[0]!;
    expect([u.startMs, u.endMs]).toEqual([1000, 3250]);
    expect(b.turns).toHaveLength(1);
  });

  it('emits held text as it is once nothing more arrives for the timeout, on the audio clock', () => {
    const b = bench();
    b.push(final(1000, 'I think we should'));
    b.assembler.advance(3000);
    expect(b.allSentences()).toEqual([]);
    b.assembler.advance(1950 + 2000);
    expect(b.allSentences()).toEqual(['I think we should']);
    expect(b.inProgress()).toEqual([]);
    // A later sentence is a new utterance; the emitted one is not touched.
    b.push(final(3900, 'wait for the report.'));
    expect(b.transcript()).toEqual([['ch1:0', ['I think we should', 'wait for the report.']]]);
  });

  it('does not time out held text while the speaker is still producing partials', () => {
    const b = bench();
    b.push(final(1000, 'I think we should'));
    b.push(partial(2200, 'wait'));
    b.assembler.advance(6000);
    expect(b.allSentences()).toEqual([]);
    b.push(final(2200, 'wait for it.'));
    expect(b.allSentences()).toEqual(['I think we should wait for it.']);
  });

  it('emits very long unpunctuated text instead of holding it forever', () => {
    const b = bench('online', { maxCarryChars: 40 });
    b.push(final(1000, 'this provider never sends any punctuation at all so the text keeps growing'));
    expect(b.allSentences()).toHaveLength(1);
    expect(b.inProgress()).toEqual([]);
  });

  it('clears the in-progress line on an empty partial and on an empty final', () => {
    const b = bench();
    b.push(partial(1000, 'Um'), partial(1000, ''));
    expect(b.inProgress()).toEqual([]);
    b.push(partial(1500, 'Uh'), final(1500, ''));
    expect(b.inProgress()).toEqual([]);
    expect(b.allSentences()).toEqual([]);
  });

  it('clears an in-progress line the provider abandoned', () => {
    const b = bench('online', { stalePartialMs: 5000 });
    b.push(partial(1000, 'Hello'));
    b.assembler.advance(5000);
    expect(b.inProgress()).toEqual([['ch1:0', 'Hello']]);
    b.assembler.advance(6300);
    expect(b.inProgress()).toEqual([]);
  });

  it('does not repeat an identical partial', () => {
    const b = bench();
    b.push(partial(1000, 'Hello there'), partial(1000, 'Hello there'));
    expect(b.events.filter((e) => e.type === 'utterance.partial')).toHaveLength(1);
  });

  it('works without word timings', () => {
    const b = bench();
    b.push({ ...final(1000, 'First one. Second one.', { noWords: true }), endMs: 3000 });
    const finals = b.events.flatMap((e) => (e.type === 'utterance.final' ? [e.utterance] : []));
    expect(finals.map((u) => u.text)).toEqual(['First one.', 'Second one.']);
    expect(finals[0]!.startMs).toBe(1000);
    expect(finals[1]!.endMs).toBe(3000);
    expect(finals[0]!.endMs).toBeLessThanOrEqual(finals[1]!.startMs);
  });
});

describe('TranscriptAssembler: turns', () => {
  it('starts a new turn when the speaker changes', () => {
    const b = bench();
    b.push(final(1000, 'Shall we start?', { speaker: '0' }), final(2000, 'Yes, go ahead.', { speaker: '1' }), final(3200, 'Great.', { speaker: '0' }));
    expect(b.transcript()).toEqual([['ch1:0', ['Shall we start?']], ['ch1:1', ['Yes, go ahead.']], ['ch1:0', ['Great.']]]);
    expect(b.turns.map((t) => t.startMs)).toEqual([1000, 2000, 3200]);
  });

  it('starts a new turn after a pause of about two seconds, not after a shorter one', () => {
    const b = bench();
    b.push(final(1000, 'First point.'));
    b.push(final(1450 + 1900, 'Still the same turn.'));
    const end = 1450 + 1900 + 3 * 250 + 200;
    b.push(final(end + 2000, 'A new turn after the pause.'));
    expect(b.transcript()).toEqual([
      ['ch1:0', ['First point.', 'Still the same turn.']],
      ['ch1:0', ['A new turn after the pause.']],
    ]);
  });

  it('starts a new turn when the language changes, so a turn has exactly one source language', () => {
    const b = bench();
    b.push(final(1000, 'One more thing about the budget.', { speaker: '1' }));
    b.push(final(2600, '我们下周再讨论预算。', { speaker: '1', lang: 'zh' }));
    b.push(final(4000, 'Does that work?', { speaker: '1' }));
    expect(b.turns.map((t) => [t.speakerKey, t.lang, t.sentences])).toEqual([
      ['ch1:1', 'en', ['One more thing about the budget.']],
      ['ch1:1', 'zh', ['我们下周再讨论预算。']],
      ['ch1:1', 'en', ['Does that work?']],
    ]);
  });

  it('does not split a turn when the provider only spells the same language differently (M3-D-01)', () => {
    const b = bench();
    b.push(final(1000, 'One more thing.', { speaker: '1', lang: 'en' }));
    b.push(final(2000, 'About the budget.', { speaker: '1', lang: 'en-US' }));
    b.push(final(3000, 'Does that work?', { speaker: '1', lang: 'EN' }));
    b.push(final(4000, '我们下周再讨论预算。', { speaker: '1', lang: 'zh' }));
    b.push(final(5000, '可以吗？', { speaker: '1', lang: 'cmn-Hans-CN' }));
    b.push(final(6000, '好的。', { speaker: '1', lang: 'zh-CN' }));
    // The turn keeps the code it started with.
    expect(b.turns.map((t) => [t.lang, t.sentences])).toEqual([
      ['en', ['One more thing.', 'About the budget.', 'Does that work?']],
      ['zh', ['我们下周再讨论预算。', '可以吗？', '好的。']],
    ]);
  });

  it('does not split one final whose words carry differently spelled codes of one language', () => {
    const b = bench();
    b.push(final(1000, 'Thank you all today.', { wordLangs: ['en', 'en-US', 'en', 'en-GB'] }));
    expect(b.turns.map((t) => [t.lang, t.sentences])).toEqual([['en', ['Thank you all today.']]]);
  });

  it('never assumes a language: any code is carried through, and an unknown one continues the turn', () => {
    const b = bench();
    b.push(final(1000, 'Guten Morgen zusammen.', { lang: 'de' }), final(2200, 'Fangen wir an.', { lang: 'und' }));
    expect(b.turns.map((t) => [t.lang, t.sentences])).toEqual([['de', ['Guten Morgen zusammen.', 'Fangen wir an.']]]);
    const fresh = bench();
    fresh.push(final(1000, 'Bonjour.', { lang: 'und' }));
    expect(fresh.turns[0]!.lang).toBe('und');
  });

  it('splits a final by per-word language', () => {
    const b = bench();
    b.push(final(1000, 'Thank you all. 谢谢 大家。', { wordLangs: ['en', 'en', 'en', 'zh', 'zh'] }));
    expect(b.turns.map((t) => [t.lang, t.sentences])).toEqual([['en', ['Thank you all.']], ['zh', ['谢谢大家。']]]);
  });

  it('splits a final where the word-level speaker changes mid-segment', () => {
    const b = bench();
    b.push(final(1000, 'I can write that today. Great, thank you.', { wordSpeakers: ['0', '0', '0', '0', '0', '1', '1', '1'] }));
    expect(b.transcript()).toEqual([['ch1:0', ['I can write that today.']], ['ch1:1', ['Great, thank you.']]]);
    expect(b.turns[1]!.startMs).toBe(1000 + 5 * 250);
  });

  it('finishes the previous speaker’s unfinished sentence when the speaker changes mid-segment', () => {
    const b = bench();
    b.push(final(1000, 'So the plan is'));
    b.push(final(2000, 'to ship Friday Sounds good.', { wordSpeakers: ['0', '0', '0', '1', '1'] }));
    expect(b.transcript()).toEqual([['ch1:0', ['So the plan is to ship Friday']], ['ch1:1', ['Sounds good.']]]);
  });

  it('ignores a one-word speaker blip inside a sentence', () => {
    const b = bench();
    b.push(final(1000, 'We need a rollback plan first.', { wordSpeakers: ['0', '0', '0', '1', '0', '0'] }));
    expect(b.transcript()).toEqual([['ch1:0', ['We need a rollback plan first.']]]);
  });

  it('keeps a one-word reply by another speaker', () => {
    const b = bench();
    b.push(final(1000, 'Is that okay? Yes. Good.', { wordSpeakers: ['0', '0', '0', '1', '0'] }));
    expect(b.transcript()).toEqual([['ch1:0', ['Is that okay?']], ['ch1:1', ['Yes.']], ['ch1:0', ['Good.']]]);
  });

  it('gives a partial to whoever starts it, then attributes correctly on the final', () => {
    const b = bench();
    b.push(final(1000, 'Any objections?', { speaker: '0' }));
    b.push(partial(2000, 'No none', { speaker: '1' }));
    expect(b.inProgress()).toEqual([['ch1:1', 'No none']]);
    b.push(final(2000, 'No, none from me.', { speaker: '1' }));
    expect(b.transcript()).toEqual([['ch1:0', ['Any objections?']], ['ch1:1', ['No, none from me.']]]);
    expect(b.turns).toHaveLength(2);
  });

  it('clears the line of a turn that a partial started but the final gave to someone else', () => {
    const b = bench();
    b.push(partial(1000, 'Hello', { speaker: '2' }));
    b.push(final(1000, 'Hello everyone.', { speaker: '3' }));
    expect(b.inProgress()).toEqual([]);
    expect(b.transcript()).toEqual([['ch1:3', ['Hello everyone.']]]);
  });

  it('lets a segment without a speaker label continue the current turn', () => {
    const b = bench();
    b.push(final(1000, 'First part.', { speaker: '4' }), final(2000, 'Second part.', { speaker: null }));
    expect(b.transcript()).toEqual([['ch1:4', ['First part.', 'Second part.']]]);
    const alone = bench();
    alone.push(final(1000, 'Nobody labelled this.', { speaker: null }));
    expect(alone.turns[0]!.speakerKey).toBe('ch1:_');
  });
});

describe('TranscriptAssembler: speakers and channels', () => {
  it('labels the microphone as the user in online mode, whatever ids the provider invents', () => {
    const b = bench('online');
    b.push(final(1000, 'Can you hear me?', { channel: 0, speaker: '0' }));
    b.push(final(2000, 'I will share my screen.', { channel: 0, speaker: '3', wordSpeakers: ['3', '3', '1', '1', '3'] }));
    b.push(final(3500, 'Yes we can.', { channel: 1, speaker: '0' }));
    b.push(final(5000, 'Go ahead.', { channel: 1, speaker: '1' }));
    expect(b.transcript()).toEqual([
      ['ch0:_', ['Can you hear me?', 'I will share my screen.']],
      ['ch1:0', ['Yes we can.']],
      ['ch1:1', ['Go ahead.']],
    ]);
    expect(b.turns.map((t) => [t.speaker.isSelf, t.speaker.ordinal, t.speaker.displayName])).toEqual([
      [true, 0, null],
      [false, 1, null],
      [false, 2, null],
    ]);
  });

  it('gives stable ordinals in order of first appearance and reuses them', () => {
    const b = bench('room');
    for (const [i, speaker] of ['2', '0', '2', '1', '0'].entries()) {
      b.push(final(1000 + i * 1000, `Sentence ${i}.`, { channel: 0, speaker }));
    }
    expect(b.turns.map((t) => [t.speakerKey, t.speaker.ordinal, t.speaker.isSelf])).toEqual([
      ['ch0:2', 1, false],
      ['ch0:0', 2, false],
      ['ch0:2', 1, false],
      ['ch0:1', 3, false],
      ['ch0:0', 2, false],
    ]);
  });

  it('keeps the same provider id on different channels apart', () => {
    const b = bench('hybrid');
    b.push(final(1000, 'From the room.', { channel: 0, speaker: '0' }), final(3000, 'From the call.', { channel: 1, speaker: '0' }));
    expect(b.turns.map((t) => [t.speakerKey, t.speaker.ordinal])).toEqual([['ch0:0', 1], ['ch1:0', 2]]);
  });

  it('keeps one in-progress line per channel when two people talk at once', () => {
    const b = bench('online');
    b.push(partial(1000, 'So what I was', { channel: 1 }));
    b.push(partial(1300, 'Sorry to', { channel: 0 }));
    b.push(partial(1000, 'So what I was saying is', { channel: 1 }));
    b.push(partial(1300, 'Sorry to interrupt', { channel: 0 }));
    expect(b.inProgress()).toEqual([['ch1:0', 'So what I was saying is'], ['ch0:_', 'Sorry to interrupt']]);
    b.push(final(1300, 'Sorry to interrupt.', { channel: 0 }));
    // The other channel's line keeps its text, but now lives in a new turn below the finalized sentence.
    expect(b.inProgress()).toEqual([['ch1:0', 'So what I was saying is']]);
    b.push(final(1000, 'So what I was saying is this.', { channel: 1 }));
    expect(b.transcript()).toEqual([['ch0:_', ['Sorry to interrupt.']], ['ch1:0', ['So what I was saying is this.']]]);
    expect(b.turns.map((t) => [t.speakerKey, t.sentences.length])).toEqual([['ch1:0', 0], ['ch0:_', 1], ['ch1:0', 1]]);
  });

  it('a pause on one channel is not broken by speech on the other', () => {
    const b = bench('online');
    b.push(final(1000, 'First.', { channel: 1 }));
    b.push(final(2000, 'Okay.', { channel: 0 }));
    b.push(final(4000, 'Second.', { channel: 1 }));
    expect(b.transcript()).toEqual([['ch1:0', ['First.']], ['ch0:_', ['Okay.']], ['ch1:0', ['Second.']]]);
  });
});

describe('TranscriptAssembler: hybrid de-duplication', () => {
  const room = { channel: 0, speaker: '0' } as const;
  const call = { channel: 1, speaker: '0' } as const;

  it('drops a microphone final that repeats a system-audio final at the same time', () => {
    const b = bench('hybrid');
    b.push(final(1000, 'We should move the launch to Friday.', call));
    // The loudspeaker, picked up by the room microphone 80 ms later, slightly misheard.
    b.push(final(1080, 'We should move the lunch to Friday', room));
    b.assembler.advance(10_000);
    expect(b.transcript()).toEqual([['ch1:0', ['We should move the launch to Friday.']]]);
    expect(b.inProgress()).toEqual([]);
  });

  it('drops the microphone copy even when it arrives before the system-audio final', () => {
    const b = bench('hybrid');
    b.push(final(1080, 'We should move the launch to Friday.', room));
    // Held, shown as in progress, not yet final.
    expect(b.allSentences()).toEqual([]);
    b.push(final(1000, 'We should move the launch to Friday.', call));
    b.assembler.advance(10_000);
    expect(b.transcript()).toEqual([['ch1:0', ['We should move the launch to Friday.']]]);
    expect(b.inProgress()).toEqual([]);
  });

  it('keeps what someone in the room really said, after a short wait', () => {
    const b = bench('hybrid');
    b.push(final(1000, 'We should move the launch to Friday.', call));
    b.push(final(1200, 'I disagree, Friday is far too early for us.', room));
    expect(b.allSentences()).toEqual(['We should move the launch to Friday.']);
    expect(b.inProgress()).toEqual([['ch0:0', 'I disagree, Friday is far too early for us.']]);
    // The microphone final ended at 3400 ms; it is released 1200 ms of audio later.
    b.assembler.advance(3400 + 1199);
    expect(b.allSentences()).toHaveLength(1);
    b.assembler.advance(3400 + 1200);
    expect(b.transcript()).toEqual([
      ['ch1:0', ['We should move the launch to Friday.']],
      ['ch0:0', ['I disagree, Friday is far too early for us.']],
    ]);
  });

  it('keeps the same words said at a different time', () => {
    const b = bench('hybrid');
    b.push(final(1000, 'Can everyone see my screen now?', call));
    b.push(final(9000, 'Can everyone see my screen now?', room));
    b.assembler.advance(20_000);
    expect(b.transcript().map(([key]) => key)).toEqual(['ch1:0', 'ch0:0']);
  });

  it('hides microphone partials that echo what system audio is saying', () => {
    const b = bench('hybrid');
    b.push(partial(1000, 'We should move the launch', call));
    b.push(partial(1080, 'We should move the', room));
    expect(b.inProgress()).toEqual([['ch1:0', 'We should move the launch']]);
    b.push(partial(1080, 'No way that works', room));
    expect(b.inProgress()).toContainEqual(['ch0:0', 'No way that works']);
  });

  it('treats a one-word echo as echo only when the timing is tight', () => {
    const b = bench('hybrid');
    b.push(final(1000, 'Okay.', call), final(1050, 'Okay.', room));
    b.push(final(6000, 'Okay.', room));
    b.assembler.advance(20_000);
    expect(b.transcript()).toEqual([['ch1:0', ['Okay.']], ['ch0:0', ['Okay.']]]);
  });

  it('keeps microphone finals in order while they wait, and releases them on flush', () => {
    const b = bench('hybrid', { dedupeHoldMs: 5000 });
    b.push(final(1000, 'First thing from the room.', room), final(2400, 'Second thing from the room.', room));
    expect(b.allSentences()).toEqual([]);
    b.assembler.flush();
    expect(b.transcript()).toEqual([['ch0:0', ['First thing from the room.', 'Second thing from the room.']]]);
  });

  it('does not de-duplicate outside hybrid mode', () => {
    const b = bench('online');
    b.push(final(1000, 'We should move the launch to Friday.', call), final(1080, 'We should move the launch to Friday.', room));
    expect(b.transcript()).toHaveLength(2);
  });

  it('compares text in scripts without spaces', () => {
    const b = bench('hybrid');
    b.push(final(1000, '我们下周再讨论预算。', { ...call, lang: 'zh', noWords: true }));
    b.push({ ...final(1050, '我们下周再讨论预算', { ...room, lang: 'zh', noWords: true }), endMs: 1100 });
    b.assembler.advance(10_000);
    expect(b.transcript()).toEqual([['ch1:0', ['我们下周再讨论预算。']]]);
  });
});

describe('TranscriptAssembler: flush and invariants', () => {
  it('flush emits held provider-final text, clears in-progress lines and can be called twice', () => {
    const b = bench('online');
    b.push(final(1000, 'This sentence was never', { channel: 1 }));
    b.push(partial(1000, 'Half a thought', { channel: 0 }));
    b.assembler.flush();
    expect(b.transcript()).toEqual([['ch1:0', ['This sentence was never']]]);
    expect(b.inProgress()).toEqual([]);
    const count = b.events.length;
    b.assembler.flush();
    expect(b.events).toHaveLength(count);
  });

  it('finals never change: no partial or final ever rewrites an emitted sentence', () => {
    const b = bench('online');
    const seen: string[] = [];
    b.assembler.onEvent(() => {
      // After every single event, everything emitted so far is still there, unchanged, in order.
      const now = b.events.flatMap((e) => (e.type === 'utterance.final' ? [`${e.utterance.id}:${e.utterance.text}`] : []));
      expect(now.slice(0, seen.length)).toEqual(seen);
      seen.splice(0, seen.length, ...now);
    });
    for (const { seg: s } of scriptToEvents(DEFAULT_MOCK_SCRIPT)) b.push(s);
    // The provider now "corrects" itself with segments that overlap old audio; emitted text must stay.
    b.push(partial(1000, 'Completely different words', { channel: 1 }));
    b.push(final(1000, 'Completely different words.', { channel: 1 }));
    b.assembler.flush();
    const ids = b.events.flatMap((e) => (e.type === 'utterance.final' ? [e.utterance.id] : []));
    expect(new Set(ids).size).toBe(ids.length);
    expect(seen.length).toBe(ids.length);
    expect(seen.some((s) => s.endsWith('Good morning everyone, let us review the Kubernetes migration before we talk about the launch date.'))).toBe(true);
  });

  it('assembles the scripted conversation into the expected turns', () => {
    const b = bench('online');
    for (const { atMs, seg: s } of scriptToEvents(DEFAULT_MOCK_SCRIPT)) {
      b.assembler.advance(atMs);
      b.push(s);
    }
    b.assembler.advance(60_000);
    b.assembler.flush();
    expect(b.turns.filter((t) => t.sentences.length > 0).map((t) => [t.speakerKey, t.lang, t.sentences])).toEqual([
      [
        'ch1:0',
        'en',
        [
          'Good morning everyone, let us review the Kubernetes migration before we talk about the launch date.',
          'The staging cluster moved last week.',
          'Production is planned for Thursday.',
        ],
      ],
      ['ch0:_', 'en', ['Sorry, could you say which Thursday you mean?']],
      ['ch1:1', 'en', ['This Thursday, the twelfth.', 'We need a rollback plan first.']],
      // "Okay." finalized while "I can write that today." was still in progress, so that line continued below it.
      ['ch0:_', 'en', ['Okay.']],
      ['ch1:0', 'en', ['I can write that today.']],
      ['ch1:1', 'en', ['Great, thank you.']],
      ['ch1:1', 'en', ['One more thing about the budget review.']],
      ['ch1:1', 'zh', ['我们下周再讨论预算。']],
      ['ch0:_', 'en', ['Sounds good, I will send the notes after the meeting.']],
    ]);
    // Nothing is left in progress and no turn is empty in this clean run.
    expect(b.inProgress()).toEqual([]);
    // One turn is empty: the one "I can write that today." was moved out of.
    expect(b.turns.filter((t) => t.sentences.length === 0).map((t) => t.speakerKey)).toEqual(['ch1:0']);
    const speakers = new Map(b.turns.map((t) => [t.speakerKey, t.speaker]));
    expect(speakers.get('ch0:_')).toMatchObject({ isSelf: true, ordinal: 0 });
    expect(speakers.get('ch1:0')).toMatchObject({ isSelf: false, ordinal: 1 });
    expect(speakers.get('ch1:1')).toMatchObject({ isSelf: false, ordinal: 2 });
  });

  it('produces the same events at any speed, because time comes from the audio', () => {
    const run = (stepMs: number): TranscriptEvent[] => {
      const b = bench('online');
      const script = scriptToEvents(DEFAULT_MOCK_SCRIPT);
      let i = 0;
      for (let t = 0; t <= 60_000; t += stepMs) {
        b.assembler.advance(t);
        while (i < script.length && script[i]!.atMs <= t) b.push(script[i++]!.seg);
      }
      b.assembler.flush();
      return b.events;
    };
    expect(run(20)).toEqual(run(20));
    expect(run(100).filter((e) => e.type !== 'utterance.partial')).toEqual(run(20).filter((e) => e.type !== 'utterance.partial'));
  });
});

describe('sentence splitting', () => {
  it.each([
    ['en', 'It costs 3.5 million. Dr. Smith agreed, e.g. on timing. Really?', ['It costs 3.5 million.', 'Dr. Smith agreed, e.g. on timing.', 'Really?']],
    ['zh', '我们开始吧。今天讨论预算！好吗？', ['我们开始吧。', '今天讨论预算！', '好吗？']],
    ['ja', 'おはようございます。始めましょう。', ['おはようございます。', '始めましょう。']],
    ['es', '¿Empezamos? Sí, claro.', ['¿Empezamos?', 'Sí, claro.']],
    ['hi', 'नमस्ते। चलिए शुरू करते हैं।', ['नमस्ते।', 'चलिए शुरू करते हैं।']],
    ['en', 'no punctuation here', ['no punctuation here']],
    ['xx-not-a-real-tag-zzzzzzzzzzz', 'Still works. Fine.', ['Still works.', 'Fine.']],
  ])('%s: %s', (lang, text, expected) => {
    expect(splitSentences(text, lang)).toEqual(expected);
  });
});

/* ------------------------------------------------- text only at the bottom */

/**
 * Lays events out the way the window does (turns in the order they start,
 * empty turns hidden) and checks after every event that no finalized
 * sentence changed its place among the finalized sentences and that nothing
 * was added above one. Returns the largest number of in-progress lines seen
 * at once.
 */
function checkBottomOnly(events: readonly TranscriptEvent[]): { maxInProgress: number; moved: number } {
  const turns: { id: string; sentences: string[]; inProgress: string }[] = [];
  let maxInProgress = 0;
  let moved = 0;
  const lastFinalized = (): number => turns.findLastIndex((t) => t.sentences.length > 0);
  for (const event of events) {
    if (event.type === 'turn.started') {
      turns.push({ id: event.turn.id, sentences: [], inProgress: '' });
    } else if (event.type === 'utterance.partial') {
      const at = turns.findIndex((t) => t.id === event.turnId);
      const grows = event.text.length > turns[at]!.inProgress.length;
      // An in-progress line may only appear or grow where no finalized sentence is below it.
      if (grows) expect(at, `in-progress text "${event.text}" above a finalized sentence`).toBeGreaterThanOrEqual(lastFinalized());
      if (event.text && !turns[at]!.inProgress && at < lastFinalized()) moved++;
      turns[at]!.inProgress = event.text;
    } else if (event.type === 'utterance.final') {
      const at = turns.findIndex((t) => t.id === event.turnId);
      // A sentence is only ever added to the lowest turn that has sentences, or below it.
      expect(at, `"${event.utterance.text}" was finalized above another sentence`).toBeGreaterThanOrEqual(lastFinalized());
      // And when it appears, nothing still in progress is above it (that line would push it down as it grows).
      const above = turns.slice(0, at).filter((t) => t.inProgress);
      expect(above.map((t) => t.inProgress), `in progress above "${event.utterance.text}"`).toEqual([]);
      turns[at]!.sentences.push(event.utterance.text);
      turns[at]!.inProgress = '';
    }
    maxInProgress = Math.max(maxInProgress, turns.filter((t) => t.inProgress).length);
  }
  return { maxInProgress, moved };
}

describe('TranscriptAssembler: text is only ever added at the bottom', () => {
  it('continues a speaker in a new turn below a sentence someone else finalized meanwhile', () => {
    const b = bench('online');
    b.push(final(1000, 'First point.', { channel: 1 }));
    b.push(partial(2000, 'And the second point is that', { channel: 1 }));
    b.push(final(3000, 'Right.', { channel: 0 }));
    // The remote speaker's line left the first turn before "Right." appeared, and continues below it.
    expect(b.turns.map((t) => [t.speakerKey, t.sentences, t.inProgress])).toEqual([
      ['ch1:0', ['First point.'], ''],
      ['ch0:_', ['Right.'], ''],
      ['ch1:0', [], 'And the second point is that'],
    ]);
    const types = b.events.map((e) => `${e.type}${e.type === 'utterance.partial' && !e.text ? ':clear' : ''}`);
    expect(types.slice(-5)).toEqual(['turn.started', 'utterance.partial:clear', 'turn.started', 'utterance.partial', 'utterance.final']);
    b.push(partial(2000, 'And the second point is that we need', { channel: 1 }));
    b.push(final(2000, 'And the second point is that we need more time.', { channel: 1 }));
    expect(b.transcript()).toEqual([
      ['ch1:0', ['First point.']],
      ['ch0:_', ['Right.']],
      ['ch1:0', ['And the second point is that we need more time.']],
    ]);
    checkBottomOnly(b.events);
  });

  it('moves held (provider-final) text of an unfinished sentence too', () => {
    const b = bench('online');
    b.push(final(1000, 'One. And then we', { channel: 1 }));
    b.push(final(2500, 'Okay.', { channel: 0 }));
    b.push(final(3000, 'carry on.', { channel: 1 }));
    expect(b.transcript()).toEqual([['ch1:0', ['One.']], ['ch0:_', ['Okay.']], ['ch1:0', ['And then we carry on.']]]);
    checkBottomOnly(b.events);
  });

  it('starts a new turn for a speaker who had finished speaking when the other sentence was finalized', () => {
    const b = bench('online');
    b.push(final(1000, 'Hello there.', { channel: 1 }));
    b.push(final(1500, 'Hi.', { channel: 0 }));
    b.push(final(2200, 'How are you?', { channel: 1 }));
    expect(b.transcript()).toEqual([['ch1:0', ['Hello there.']], ['ch0:_', ['Hi.']], ['ch1:0', ['How are you?']]]);
    // No empty turn is left behind when there was nothing to move.
    expect(b.turns).toHaveLength(3);
    checkBottomOnly(b.events);
  });

  it('leaves the lower of two in-progress turns where it is when the upper one finalizes', () => {
    const b = bench('online');
    b.push(partial(1000, 'I think that we', { channel: 1 }));
    b.push(partial(1500, 'Could I just', { channel: 0 }));
    b.push(final(1000, 'I think that we should wait.', { channel: 1 }));
    b.push(final(1500, 'Could I just add one thing?', { channel: 0 }));
    expect(b.turns.map((t) => [t.speakerKey, t.sentences])).toEqual([
      ['ch1:0', ['I think that we should wait.']],
      ['ch0:_', ['Could I just add one thing?']],
    ]);
    checkBottomOnly(b.events);
  });

  it('keeps turn start times in display order', () => {
    const b = bench('online');
    b.push(partial(1000, 'A long remark that', { channel: 1 }));
    b.push(final(4000, 'Yes.', { channel: 0 }));
    b.push(final(1000, 'A long remark that ends here.', { channel: 1 }));
    expect(b.turns.map((t) => t.startMs)).toEqual([1000, 4000, 4000]);
  });

  it.each([
    ['default', DEFAULT_MOCK_SCRIPT],
    ['overlap', OVERLAP_MOCK_SCRIPT],
  ] as const)('holds for the %s script in every scenario', (_name, script) => {
    for (const scenario of ['online', 'room', 'hybrid'] as const) {
      const b = bench(scenario);
      for (const { atMs, seg } of scriptToEvents(script)) {
        b.assembler.advance(atMs);
        b.push(scenario === 'room' ? { ...seg, speaker: `${seg.channel}-${seg.speaker}`, channel: 0, words: seg.words.map((w) => ({ ...w, speaker: `${seg.channel}-${w.speaker}` })) } : seg);
      }
      b.assembler.advance(90_000);
      b.assembler.flush();
      checkBottomOnly(b.events);
    }
  });

  it('holds for random overlapping speech on two channels', () => {
    let seed = 42;
    const rand = (n: number): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let round = 0; round < 40; round++) {
      const lines = Array.from({ length: 12 }, (_, i) => ({
        channel: rand(2),
        speaker: String(rand(2)),
        language: 'en',
        startMs: 500 + i * (400 + rand(2500)),
        text: ['Yes.', 'Right, I see.', 'Well I am not sure that this is going to work the way we planned it', 'Let me think. We could try it on Monday. Or not', 'That is a very long explanation of something that goes on and on for a while.'][rand(5)]!,
        ...(rand(3) === 0 ? { cutAfter: [1] } : {}),
      }));
      for (const scenario of ['online', 'hybrid'] as const) {
        const b = bench(scenario);
        for (const { atMs, seg } of scriptToEvents(lines)) {
          b.assembler.advance(atMs);
          b.push(seg);
        }
        b.assembler.flush();
        checkBottomOnly(b.events);
      }
    }
  });

  it('holds for the committed overlap fixture, which has two lines in progress at once and a speaker who continues below', () => {
    const log = parseReplayLog(readFileSync(join(__dirname, '../fixtures/replay/overlap-continue.jsonl'), 'utf8'));
    const events = log.records.map((r) => r.event);
    const { maxInProgress } = checkBottomOnly(events);
    expect(maxInProgress).toBe(2);
    // The fixture is exactly what the assembler produces for the overlap script.
    const b = bench('online');
    for (const { atMs, seg } of scriptToEvents(OVERLAP_MOCK_SCRIPT)) {
      b.assembler.advance(atMs);
      b.push(seg);
    }
    b.assembler.flush();
    const texts = (list: readonly TranscriptEvent[]): string[] => list.flatMap((e) => (e.type === 'utterance.final' ? [e.utterance.text] : []));
    expect(texts(events)).toEqual(texts(b.events));
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(b.turns.length);
  });
});

/* ------------------------------------- the provider's speakers are kept apart */

describe('TranscriptAssembler: never merges two speaker ids of one channel', () => {
  it('keeps two remote speakers apart across back-to-back finals with no pause between them', () => {
    const b = bench('online');
    b.push(final(1000, 'I think we should wait.', { channel: 1, speaker: '0' }));
    b.push(final(2500, 'I disagree.', { channel: 1, speaker: '1' }));
    b.push(final(3300, 'Why?', { channel: 1, speaker: '0' }));
    expect(b.transcript()).toEqual([['ch1:0', ['I think we should wait.']], ['ch1:1', ['I disagree.']], ['ch1:0', ['Why?']]]);
    expect(b.turns.map((t) => t.speaker.ordinal)).toEqual([1, 2, 1]);
  });

  it('does not hand one speaker’s unfinished sentence to the next speaker', () => {
    const b = bench('online');
    b.push(final(1000, 'So what I wanted to', { channel: 1, speaker: '0' }));
    b.push(final(2600, 'Sorry, go on.', { channel: 1, speaker: '1' }));
    expect(b.transcript()).toEqual([['ch1:0', ['So what I wanted to']], ['ch1:1', ['Sorry, go on.']]]);
  });

  it('splits one provider segment at every change of the word-level speaker id, in order', () => {
    const b = bench('online');
    // What Deepgram sends when two people talk within one final: the ids are on the words.
    const segment = parseDeepgramResults(
      {
        type: 'Results',
        channel_index: [1, 2],
        is_final: true,
        start: 1,
        duration: 4,
        channel: {
          alternatives: [
            {
              transcript: 'Are you ready? Yes, I am. Good, let us start.',
              words: [
                ['Are', 0], ['you', 0], ['ready?', 0], ['Yes,', 1], ['I', 1], ['am.', 1], ['Good,', 0], ['let', 0], ['us', 0], ['start.', 0],
              ].map(([w, speaker], i) => ({ word: w, punctuated_word: w, start: 1 + i * 0.4, end: 1.3 + i * 0.4, speaker })),
            },
          ],
        },
      },
      'en',
    )!;
    b.push(segment);
    expect(b.transcript()).toEqual([
      ['ch1:0', ['Are you ready?']],
      ['ch1:1', ['Yes, I am.']],
      ['ch1:0', ['Good, let us start.']],
    ]);
  });

  it('gives words without a speaker id to the first speaker named in the segment, not to the previous turn', () => {
    const b = bench('online');
    b.push(final(1000, 'First speaker here.', { channel: 1, speaker: '0' }));
    b.push(final(2600, 'And now someone else.', { channel: 1, speaker: '1', wordSpeakers: [undefined, undefined, '1', '1'] }));
    expect(b.transcript()).toEqual([['ch1:0', ['First speaker here.']], ['ch1:1', ['And now someone else.']]]);
  });

  it('accepts any provider’s id format as a distinct speaker (S1 / S2, A / B, 1 / 2)', () => {
    for (const [first, second] of [['S1', 'S2'], ['A', 'B'], ['1', '2']] as const) {
      const b = bench('online');
      b.push(final(1000, 'One.', { channel: 1, speaker: first }), final(1800, 'Two.', { channel: 1, speaker: second }));
      expect(b.turns.map((t) => [t.speakerKey, t.speaker.ordinal])).toEqual([[`ch1:${first}`, 1], [`ch1:${second}`, 2]]);
    }
  });

  it('the one deliberate exception: a single mid-sentence word with another id is treated as a labelling slip', () => {
    const b = bench('online');
    b.push(final(1000, 'We need a rollback plan first.', { channel: 1, wordSpeakers: ['0', '0', '0', '1', '0', '0'] }));
    expect(b.transcript()).toEqual([['ch1:0', ['We need a rollback plan first.']]]);
    // A one-word sentence of its own is a real interjection and stays separate.
    const c = bench('online');
    c.push(final(1000, 'Is that okay? Yes. Good.', { channel: 1, wordSpeakers: ['0', '0', '0', '1', '0'] }));
    expect(c.transcript().map((t) => t[0])).toEqual(['ch1:0', 'ch1:1', 'ch1:0']);
  });
});
