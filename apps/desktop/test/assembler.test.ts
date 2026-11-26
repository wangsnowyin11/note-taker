import { describe, expect, it } from 'vitest';
import type { Scenario, Speaker, TranscriptEvent } from '@shared/index';
import type { SttSegment, SttWord } from '@shared/stt';
import { LiveTranscriptAssembler, type AssemblerOptions } from '../src/main/pipeline';
import { splitSentences } from '../src/main/pipeline/text';
import { DEFAULT_MOCK_SCRIPT, scriptToEvents } from '../src/main/stt';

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
    // The other channel's line is untouched by this channel's final.
    expect(b.inProgress()).toEqual([['ch1:0', 'So what I was saying is']]);
    b.push(final(1000, 'So what I was saying is this.', { channel: 1 }));
    expect(b.transcript()).toEqual([['ch1:0', ['So what I was saying is this.']], ['ch0:_', ['Sorry to interrupt.']]]);
    expect(b.turns).toHaveLength(2);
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
      ['ch1:0', 'en', ['I can write that today.']],
      // "Okay." was said (and its turn began) while the other channel's segment was still being finalized.
      ['ch0:_', 'en', ['Okay.']],
      ['ch1:1', 'en', ['Great, thank you.']],
      ['ch1:1', 'en', ['One more thing about the budget review.']],
      ['ch1:1', 'zh', ['我们下周再讨论预算。']],
      ['ch0:_', 'en', ['Sounds good, I will send the notes after the meeting.']],
    ]);
    // Nothing is left in progress and no turn is empty in this clean run.
    expect(b.inProgress()).toEqual([]);
    expect(b.turns.every((t) => t.sentences.length > 0)).toBe(true);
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
