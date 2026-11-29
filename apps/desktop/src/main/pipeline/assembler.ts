/**
 * TranscriptAssembler (TECH_DESIGN 3.3): turns raw provider segments into the
 * stable units of the event contract (`src/shared/events.ts`).
 *
 * What it guarantees:
 *  - `turn.started` comes before anything that names the turn.
 *  - A sentence is emitted as `utterance.final` exactly once and never again.
 *  - A turn has one speaker and one source language. A different speaker, a
 *    different language, or a pause of `pauseMs` starts a new turn.
 *  - Each turn has at most one in-progress line; one turn per channel can be
 *    in progress at the same time.
 *  - Text is only ever added at the bottom. Turns are displayed in the order
 *    they start. Once a sentence is finalized, no turn that started before
 *    that sentence's turn receives anything more: not a sentence, not an
 *    in-progress line. A speaker who keeps talking across someone else's
 *    finalized sentence continues in a new turn below it. Their open
 *    in-progress line is moved there just before the other sentence is
 *    emitted, so that sentence first appears where it will stay (see
 *    `sealEarlierTurns`).
 *  - Turn start times never decrease in emission order, so sorting stored
 *    turns by start time gives the order they were shown in.
 *
 * How finals become sentences. Providers finalize text in chunks that do not
 * respect sentences: one final may hold two sentences, or stop in the middle
 * of one. Complete sentences are emitted at once. An unfinished tail is held
 * back (the "carry") and stays visible as the turn's in-progress line until
 * the next final completes it, the turn ends, or nothing more arrives for
 * `carryTimeoutMs`. Held text is provider-final, so it is never lost: `flush`
 * emits it.
 *
 * Time. Every timeout is measured on the audio timeline (`advance`, driven by
 * the audio frames, plus the times of the segments themselves), never on the
 * wall clock. The same input therefore produces the same events at any speed.
 */
import { randomUUID } from 'node:crypto';
import {
  CHANNEL_MIC,
  CHANNEL_SYSTEM,
  makeSpeakerKey,
  type MeetingId,
  type Scenario,
  type Speaker,
  type SpeakerKey,
} from '@shared/domain';
import type { TranscriptEvent } from '@shared/events';
import { sameLang } from '@shared/lang';
import type { LangCode, SttSegment, SttWord } from '@shared/stt';
import type { TranscriptAssembler } from '../session/seams';
import { alignSentences, endsSentence, joinText, joinWords, splitSentences, timedWords, tokenize } from './text';

export type AssemblerOptions = {
  meetingId: MeetingId;
  scenario: Scenario;
  /** A gap this long between a turn's last words and the next ones starts a new turn. Default 2000 ms. */
  pauseMs?: number;
  /** An unfinished sentence is emitted as it is after this long without anything new. Default 2000 ms. */
  carryTimeoutMs?: number;
  /** Held text longer than this is emitted even without sentence punctuation (providers that do not punctuate). Default 280 characters. */
  maxCarryChars?: number;
  /** An in-progress line the provider stopped updating is cleared after this long. Default 10 000 ms. */
  stalePartialMs?: number;
  /**
   * Drop microphone text that repeats what was just heard on system audio
   * (the room's loudspeaker picked up by the mic). Default: on in `hybrid` only.
   */
  dedupe?: boolean;
  /** How long a microphone final waits for the matching system-audio final. Default 1200 ms. */
  dedupeHoldMs?: number;
  /** Share of a microphone segment's words that must also be on system audio to call it an echo. Default 0.6. */
  dedupeSimilarity?: number;
  /** Mints turn and utterance ids. Default `randomUUID`. */
  newId?: () => string;
};

/** Language reported when the provider could not tell. It never forces a new turn. */
const UNKNOWN_LANG = 'und';

type TurnState = {
  id: string;
  speakerKey: SpeakerKey;
  lang: LangCode;
  /** End of the last finalized or held text of this turn. */
  lastEndMs: number;
  /** The in-progress line consumers currently show for this turn ('' = none). */
  shown: string;
  /** Position in display order: turns are shown in the order they start. */
  seq: number;
  /**
   * A sentence was finalized in a later turn, so nothing may be added here
   * any more. The turn is kept only to know who was speaking on the channel.
   */
  sealed: boolean;
};

type Carry = { text: string; words: SttWord[]; startMs: number; endMs: number; sinceMs: number };

type ChannelState = {
  turn: TurnState | null;
  carry: Carry | null;
  /** The provider's current in-progress segment for this channel. */
  partial: SttSegment | null;
  partialSinceMs: number;
};

type Run = { speaker: string | null; language: LangCode; words: SttWord[]; text: string; startMs: number; endMs: number };

type Held = { segment: SttSegment; releaseAtMs: number };
type HeardWord = { token: string; start: number; end: number };

export class LiveTranscriptAssembler implements TranscriptAssembler {
  private readonly listeners: ((event: TranscriptEvent) => void)[] = [];
  private readonly channels = new Map<number, ChannelState>();
  private readonly speakers = new Map<SpeakerKey, Speaker>();
  private otherSpeakers = 0;
  private nowMs = 0;
  private turnCount = 0;
  /** Start time of the newest turn; later turns never start before it. */
  private lastTurnStartMs = 0;

  private readonly meetingId: MeetingId;
  private readonly scenario: Scenario;
  private readonly pauseMs: number;
  private readonly carryTimeoutMs: number;
  private readonly stalePartialMs: number;
  private readonly maxCarryChars: number;
  private readonly dedupe: boolean;
  private readonly dedupeHoldMs: number;
  private readonly dedupeSimilarity: number;
  private readonly newId: () => string;

  /** Hybrid only: microphone finals waiting to be compared with system audio, oldest first. */
  private held: Held[] = [];
  /** Hybrid only: the microphone's own in-progress segment (echo already removed). */
  private micPartial: SttSegment | null = null;
  /** Hybrid only: recently finalized system-audio words. */
  private heard: HeardWord[] = [];

  constructor(options: AssemblerOptions) {
    this.meetingId = options.meetingId;
    this.scenario = options.scenario;
    this.pauseMs = options.pauseMs ?? 2000;
    this.carryTimeoutMs = options.carryTimeoutMs ?? 2000;
    this.stalePartialMs = options.stalePartialMs ?? 10_000;
    this.maxCarryChars = options.maxCarryChars ?? 280;
    this.dedupe = options.dedupe ?? options.scenario === 'hybrid';
    this.dedupeHoldMs = options.dedupeHoldMs ?? 1200;
    this.dedupeSimilarity = options.dedupeSimilarity ?? 0.6;
    this.newId = options.newId ?? randomUUID;
  }

  onEvent(cb: (event: TranscriptEvent) => void): void {
    this.listeners.push(cb);
  }

  /** The audio timeline reached `nowMs`. Fires the timeouts that are due. */
  advance(nowMs: number): void {
    if (nowMs <= this.nowMs) return;
    this.nowMs = nowMs;
    this.tick();
  }

  push(segment: SttSegment): void {
    if (segment.endMs > this.nowMs) this.nowMs = segment.endMs;
    // Microphone text whose wait is over comes first: it was said first.
    this.releaseHeld();
    if (this.dedupe && segment.channel === CHANNEL_MIC) {
      this.pushMicWithDedupe(segment);
    } else {
      this.process(segment);
      if (this.dedupe && segment.channel === CHANNEL_SYSTEM && segment.isFinal) {
        this.rememberHeard(segment);
        // A microphone final that was waiting may turn out to be this text's echo.
        const before = this.held.length;
        this.held = this.held.filter((h) => !this.isEcho(h.segment));
        if (this.held.length !== before) this.showMic();
      }
    }
    this.tick();
  }

  flush(): void {
    // Text the provider finalized is never dropped: release what was waiting.
    const waiting = this.held;
    this.held = [];
    this.micPartial = null;
    for (const { segment } of waiting) {
      if (!this.isEcho(segment)) this.processFinal(segment);
    }
    // Display order, so that closing one turn does not have to move another below it.
    const open = [...this.channels.values()].sort((a, b) => (a.turn?.seq ?? 0) - (b.turn?.seq ?? 0));
    for (const ch of open) ch.partial = null;
    for (const ch of open) this.closeTurn(ch);
  }

  /* ----------------------------------------------------------- segments */

  private process(segment: SttSegment): void {
    if (segment.isFinal) this.processFinal(segment);
    else this.processPartial(segment);
  }

  private processPartial(segment: SttSegment): void {
    const ch = this.channel(segment.channel);
    const text = segment.text.trim();
    if (!text) {
      ch.partial = null;
      this.refresh(ch);
      return;
    }
    // Speaker labels inside a partial are unstable; the whole line goes to whoever starts it.
    const speaker = segment.words.find((w) => w.speaker !== undefined)?.speaker ?? segment.speaker;
    this.turnFor(ch, segment.channel, speaker, segment.language, segment.startMs);
    ch.partial = segment;
    ch.partialSinceMs = this.nowMs;
    this.refresh(ch);
  }

  private processFinal(segment: SttSegment): void {
    const ch = this.channel(segment.channel);
    // A final replaces the in-progress text it covers.
    if (ch.partial && ch.partial.startMs < Math.max(segment.endMs, segment.startMs + 1)) ch.partial = null;

    for (const run of this.splitRuns(segment)) {
      if (!run.text) continue;
      const turn = this.turnFor(ch, segment.channel, run.speaker, run.language, run.startMs);
      let text = run.text;
      let words = timedWords(run.text, run.words, run.startMs, run.endMs);
      let startMs = run.startMs;
      if (ch.carry) {
        text = joinText(ch.carry.text, text);
        words = [...ch.carry.words, ...words];
        startMs = ch.carry.startMs;
        ch.carry = null;
      }
      const pieces = alignSentences(splitSentences(text, turn.lang), words, startMs);
      const tail = pieces.length > 0 && !endsSentence(text) ? pieces.pop()! : null;
      for (const piece of pieces) this.emitUtterance(turn, piece.text, piece.startMs, piece.endMs);
      if (tail && tail.text.length > this.maxCarryChars) {
        this.emitUtterance(turn, tail.text, tail.startMs, tail.endMs);
      } else if (tail) {
        ch.carry = { text: tail.text, words: tail.words, startMs: tail.startMs, endMs: tail.endMs, sinceMs: this.nowMs };
      }
      turn.lastEndMs = Math.max(turn.lastEndMs, run.endMs);
    }
    this.refresh(ch);
  }

  /**
   * Cuts a final segment where the word-level speaker or language changes, so
   * each piece can go to its own turn. A single stray word between two pieces
   * of the same speaker and language is treated as a labelling blip.
   */
  private splitRuns(segment: SttSegment): Run[] {
    const whole: Run = {
      speaker: segment.speaker,
      language: segment.language,
      words: segment.words,
      text: segment.text.trim(),
      startMs: segment.startMs,
      endMs: segment.endMs,
    };
    if (segment.words.length === 0) return [whole];
    const singleVoice = this.isSingleVoice(segment.channel);

    type Group = { speaker: string | null; language: LangCode; words: SttWord[] };
    let groups: Group[] = [];
    let speaker: string | null = segment.words.find((w) => w.speaker !== undefined)?.speaker ?? segment.speaker;
    for (const word of segment.words) {
      if (word.speaker !== undefined) speaker = word.speaker;
      const key = singleVoice ? null : speaker;
      const language = word.language ?? segment.language;
      const last = groups[groups.length - 1];
      if (last && last.speaker === key && sameLang(last.language, language)) last.words.push(word);
      else groups.push({ speaker: key, language, words: [word] });
    }

    // Smooth single-word blips: A, b, A -> A.
    if (groups.length >= 3) {
      const smoothed: Group[] = [];
      for (let i = 0; i < groups.length; i++) {
        const group = groups[i]!;
        const prev = smoothed[smoothed.length - 1];
        const next = groups[i + 1];
        const blip =
          prev &&
          next &&
          group.words.length === 1 &&
          !endsSentence(group.words[0]!.text) &&
          !endsSentence(prev.words[prev.words.length - 1]!.text) &&
          prev.speaker === next.speaker &&
          sameLang(prev.language, next.language);
        if (blip) {
          prev.words.push(...group.words, ...next.words);
          i++;
        } else if (prev && prev.speaker === group.speaker && sameLang(prev.language, group.language)) {
          prev.words.push(...group.words);
        } else {
          smoothed.push({ ...group, words: [...group.words] });
        }
      }
      groups = smoothed;
    }

    if (groups.length === 1) return [{ ...whole, speaker: groups[0]!.speaker, language: groups[0]!.language }];
    return groups.map((group) => ({
      speaker: group.speaker,
      language: group.language,
      words: group.words,
      text: joinWords(group.words),
      startMs: group.words[0]!.start,
      endMs: group.words[group.words.length - 1]!.end,
    }));
  }

  /* -------------------------------------------------------------- turns */

  /** Online: the microphone carries exactly one voice, the user's, whatever labels the provider invents. */
  private isSingleVoice(channel: number): boolean {
    return this.scenario === 'online' && channel === CHANNEL_MIC;
  }

  /** Returns the turn this speech belongs to, starting a new one when the rules say so. */
  private turnFor(
    ch: ChannelState,
    channel: number,
    speakerId: string | null,
    language: LangCode,
    startMs: number,
  ): TurnState {
    const current = ch.turn;
    const paused = current !== null && startMs - current.lastEndMs >= this.pauseMs;
    const self = this.isSingleVoice(channel);
    let speakerKey: SpeakerKey;
    if (self) speakerKey = makeSpeakerKey(channel, null);
    // No label on this piece: it continues whoever is speaking on the channel.
    else if (speakerId === null && current && !paused) speakerKey = current.speakerKey;
    else speakerKey = makeSpeakerKey(channel, speakerId);

    const lang = sameLang(language, UNKNOWN_LANG) && current ? current.lang : language;
    if (current && !current.sealed && !paused && current.speakerKey === speakerKey && sameLang(current.lang, lang)) {
      return current;
    }

    this.closeTurn(ch);
    return this.startTurn(ch, speakerKey, lang, startMs, self);
  }

  /** Starts a new turn on the channel, at the bottom of the transcript. */
  private startTurn(ch: ChannelState, speakerKey: SpeakerKey, lang: LangCode, speechStartMs: number, self: boolean): TurnState {
    let speaker = this.speakers.get(speakerKey);
    if (!speaker) {
      speaker = { speakerKey, displayName: null, isSelf: self, ordinal: self ? 0 : ++this.otherSpeakers };
      this.speakers.set(speakerKey, speaker);
    }
    const startMs = Math.max(speechStartMs, this.lastTurnStartMs);
    this.lastTurnStartMs = startMs;
    const turn: TurnState = {
      id: this.newId(),
      speakerKey,
      lang,
      lastEndMs: speechStartMs,
      shown: '',
      seq: ++this.turnCount,
      sealed: false,
    };
    ch.turn = turn;
    this.emit({
      type: 'turn.started',
      meetingId: this.meetingId,
      turn: {
        id: turn.id,
        meetingId: this.meetingId,
        speakerKey,
        sourceLang: lang,
        startMs,
        endMs: null,
        displayLang: 'source',
      },
      speaker: { ...speaker },
    });
    return turn;
  }

  /** Ends the channel's turn: held text becomes a sentence, the in-progress line is cleared. */
  private closeTurn(ch: ChannelState): void {
    const turn = ch.turn;
    if (!turn) return;
    this.finalizeCarry(ch);
    if (turn.shown) this.emitPartial(turn, '', turn.lastEndMs, turn.lastEndMs);
    ch.turn = null;
  }

  /**
   * Called just before a sentence is finalized in `turn`. Every turn that
   * started earlier is above it on screen; anything added there afterwards
   * would push the new sentence down. So those turns are sealed, and one that
   * is still being spoken continues in a new turn at the bottom: its
   * in-progress line (held text included) is taken out of the old turn and
   * shown in the new one. Nothing finalized moves: the old turn only loses
   * its in-progress line, and the sentence about to be emitted is not on
   * screen yet.
   */
  private sealEarlierTurns(turn: TurnState): void {
    for (const ch of this.channels.values()) {
      const earlier = ch.turn;
      if (!earlier || earlier === turn || earlier.sealed || earlier.seq > turn.seq) continue;
      earlier.sealed = true;
      if (!ch.carry && !ch.partial && !earlier.shown) continue;
      if (earlier.shown) this.emitPartial(earlier, '', earlier.lastEndMs, earlier.lastEndMs);
      const startMs = ch.carry?.startMs ?? ch.partial?.startMs ?? earlier.lastEndMs;
      const next = this.startTurn(ch, earlier.speakerKey, earlier.lang, startMs, this.speakers.get(earlier.speakerKey)?.isSelf ?? false);
      // Same stretch of speech: the pause rule keeps counting from the last words.
      next.lastEndMs = earlier.lastEndMs;
      this.refresh(ch);
    }
  }

  private finalizeCarry(ch: ChannelState): void {
    const carry = ch.carry;
    if (!carry || !ch.turn) return;
    ch.carry = null;
    this.emitUtterance(ch.turn, carry.text, carry.startMs, carry.endMs);
  }

  /** Makes the turn's in-progress line show the held text plus the provider's partial. */
  private refresh(ch: ChannelState): void {
    const turn = ch.turn;
    if (!turn) return;
    const text = joinText(ch.carry?.text ?? '', ch.partial?.text.trim() ?? '');
    if (text === turn.shown) return;
    const startMs = ch.carry?.startMs ?? ch.partial?.startMs ?? turn.lastEndMs;
    const endMs = ch.partial?.endMs ?? ch.carry?.endMs ?? turn.lastEndMs;
    this.emitPartial(turn, text, startMs, Math.max(startMs, endMs));
  }

  private tick(): void {
    this.releaseHeld();
    for (const ch of this.channels.values()) {
      if (ch.partial && this.nowMs - ch.partialSinceMs >= this.stalePartialMs) {
        ch.partial = null;
        this.refresh(ch);
      }
      if (ch.carry && !ch.partial && this.nowMs - ch.carry.sinceMs >= this.carryTimeoutMs) {
        this.finalizeCarry(ch);
        this.refresh(ch);
      }
    }
    if (this.heard.length > 0) {
      const cutoff = this.nowMs - 30_000;
      if (this.heard[0]!.end < cutoff) this.heard = this.heard.filter((w) => w.end >= cutoff);
    }
  }

  /* ------------------------------------------------- hybrid de-duplication */

  private pushMicWithDedupe(segment: SttSegment): void {
    if (segment.isFinal) {
      this.micPartial = null;
      // Not an echo of anything heard so far: wait briefly, the system-audio final may still be on its way.
      if (segment.text.trim() && !this.isEcho(segment)) {
        this.held.push({ segment, releaseAtMs: this.nowMs + this.dedupeHoldMs });
      }
    } else {
      this.micPartial = segment.text.trim() && !this.isEcho(segment) ? segment : null;
    }
    this.showMic();
  }

  /** Shows the waiting microphone text plus the microphone's own partial as the in-progress line. */
  private showMic(): void {
    const parts = [...this.held.map((h) => h.segment), ...(this.micPartial ? [this.micPartial] : [])];
    const first = parts[0];
    if (!first) {
      this.processPartial({
        channel: CHANNEL_MIC,
        speaker: null,
        language: UNKNOWN_LANG,
        text: '',
        words: [],
        isFinal: false,
        startMs: this.nowMs,
        endMs: this.nowMs,
      });
      return;
    }
    this.processPartial({
      ...first,
      isFinal: false,
      text: parts.reduce((text, part) => joinText(text, part.text.trim()), ''),
      words: parts.flatMap((part) => part.words),
      endMs: parts[parts.length - 1]!.endMs,
    });
  }

  /** Hybrid only: microphone finals that waited long enough become sentences. */
  private releaseHeld(): void {
    if (this.held.length === 0 || this.held[0]!.releaseAtMs > this.nowMs) return;
    while (this.held.length > 0 && this.held[0]!.releaseAtMs <= this.nowMs) {
      const { segment } = this.held.shift()!;
      if (!this.isEcho(segment)) this.processFinal(segment);
    }
    this.showMic();
  }

  private rememberHeard(segment: SttSegment): void {
    for (const word of timedWords(segment.text, segment.words, segment.startMs, segment.endMs)) {
      for (const token of tokenize(word.text)) this.heard.push({ token, start: word.start, end: word.end });
    }
  }

  /** True when most of a microphone segment's words were heard on system audio at about the same time. */
  private isEcho(segment: SttSegment): boolean {
    const tokens = tokenize(segment.words.length > 0 ? segment.words.map((w) => w.text).join(' ') : segment.text);
    if (tokens.length === 0) return false;
    // One or two words ("yes", "okay") are echo only if every word matches and the timing is tight.
    const short = tokens.length < 3;
    const slack = short ? 700 : 1500;
    const from = segment.startMs - slack;
    const to = segment.endMs + slack;
    const available = new Map<string, number>();
    const add = (token: string): void => void available.set(token, (available.get(token) ?? 0) + 1);
    for (const word of this.heard) if (word.end >= from && word.start <= to) add(word.token);
    const systemPartial = this.channels.get(CHANNEL_SYSTEM)?.partial;
    if (systemPartial && systemPartial.endMs >= from && systemPartial.startMs <= to) {
      for (const token of tokenize(systemPartial.text)) add(token);
    }
    let matched = 0;
    for (const token of tokens) {
      const left = available.get(token) ?? 0;
      if (left > 0) {
        matched++;
        available.set(token, left - 1);
      }
    }
    return matched / tokens.length >= (short ? 1 : this.dedupeSimilarity);
  }

  /* -------------------------------------------------------------- output */

  private channel(id: number): ChannelState {
    let ch = this.channels.get(id);
    if (!ch) this.channels.set(id, (ch = { turn: null, carry: null, partial: null, partialSinceMs: 0 }));
    return ch;
  }

  private emitUtterance(turn: TurnState, text: string, startMs: number, endMs: number): void {
    this.sealEarlierTurns(turn);
    // Consumers clear the in-progress line when a sentence is appended.
    turn.shown = '';
    this.emit({
      type: 'utterance.final',
      meetingId: this.meetingId,
      turnId: turn.id,
      utterance: { id: this.newId(), turnId: turn.id, startMs, endMs, text },
    });
  }

  private emitPartial(turn: TurnState, text: string, startMs: number, endMs: number): void {
    turn.shown = text;
    this.emit({ type: 'utterance.partial', meetingId: this.meetingId, turnId: turn.id, text, startMs, endMs });
  }

  private emit(event: TranscriptEvent): void {
    for (const cb of this.listeners) cb(event);
  }
}
