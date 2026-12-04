/**
 * Rolling key points and "Catch me up" (TECH_DESIGN 3.5, 3.6).
 *
 * Key points
 *  - Incremental: each update sends the stored state plus only the sentences
 *    finalized since (`state.cursor.through`), and applies the patch the model
 *    answers with. Cost per update does not grow with the meeting's length.
 *  - Cost rule: a running meeting is summarized only while some window has its
 *    key-points panel open (`keypoints.open`), or with the setting "Keep key
 *    points updated in the background". Opening the panel mid-meeting works off
 *    whatever was said since the stored state. An ended meeting is summarized
 *    only on request (`keypoints.refresh`).
 *  - Due about every 75 s, or after about 250 new words (not more often than
 *    every 20 s); at once when the panel is opened on a backlog of 40 words or
 *    more; skipped when next to nothing was said; once more at Stop.
 *  - One update per meeting at a time. A failed update leaves the stored state
 *    and its cursor untouched, so the next one covers the same sentences again.
 *
 * Catch me up
 *  - One streamed request over the last minutes of transcript, with the key
 *    points (if any) as background. Independent of the panel and of the cost
 *    rule: it runs when the user asks for it.
 *  - No helper is kept warm for it: the subscription client keeps warm helpers
 *    for one prompt at a time, and that one belongs to translation (a click
 *    there has 1 s to show text; a cold start here costs about 0.13 s of 1.5 s).
 *
 * Everything is read from the store, like the Translator: a meeting that was
 * not saved (`--replay-no-persist`) has neither.
 */
import { randomUUID } from 'node:crypto';
import type { CatchUpRequest, CatchUpStarted } from '@shared/commands';
import { CATCH_UP_MINUTES_RANGE, type CatchUpBullet, type KeyPointsSnapshot, type KeyPointsState, type KeyPointsViewKind, type MeetingId, type SpeakerKey, type TurnId, type UtteranceId } from '@shared/domain';
import type { AppEvent } from '@shared/events';
import { canonicalLang, sameLang, type LangCode } from '@shared/lang';
import type { Settings } from '@shared/settings';
import { LlmFailure, toLlmFailure, type LlmClient, type LlmMessage, type LlmResult } from '../llm/types';
import { createLogger } from '../log';
import type { Store, TranscriptLine } from '../store';
import { buildCatchUpPrompt, catchUpSystemPrompt, parseCatchUp, type CatchUpPartial } from './catchUp';
import { CATCH_UP, INSIGHTS_MODEL, KEY_POINTS } from './config';
import { parseRendering, planRendering, renderingInStep, renderingSystemPrompt, renderingUserMessage, RENDER_UNITS_PER_REQUEST } from './keyPointsRendering';
import { TRANSLATION_MODEL } from '../translation/config';
import { buildKeyPointsRequest, keyPointsSystemPrompt, parseKeyPointsPatch, REPAIR_MESSAGE } from './keyPointsPrompt';
import { applyKeyPointsPatch, emptyKeyPoints, readKeyPoints, type KeyPointsPatch } from './keyPointsState';
import type { InsightsLatencySink } from './latencyLog';
import { promptSpeakerName, promptTerms } from '../llm/promptContext';
import { wordUnits } from './text';

const log = createLogger('insights');

/** These requests are frequent and small: the glossary gets a smaller share than in a whole-meeting prompt. */
const INSIGHTS_GLOSSARY_CHARS = 1_500;

export type InsightsDeps = {
  store: Pick<
    Store,
    'getMeeting' | 'listSpeakers' | 'listGlossary' | 'listMeetingGlossary' | 'getKeyPoints' | 'putKeyPoints' | 'listKeyPoints' | 'listTranscriptSince' | 'listTranscriptFrom' | 'lastUtteranceEndMs'
  >;
  llm: LlmClient;
  /** Sends an event to every window. */
  broadcast: (event: AppEvent) => void;
  getSettings: () => Pick<Settings, 'preferredLang' | 'keyPointsBackground' | 'catchUpMinutes'>;
  latency?: InsightsLatencySink;
  model?: string;
  /** Wall clock (epoch ms) and a monotonic clock (ms). */
  now?: () => number;
  clock?: () => number;
  newId?: () => string;
};

/** Why an update is being considered. */
export type UpdateReason = 'timer' | 'words' | 'open' | 'final' | 'manual';

/** Failures that will repeat until the user does something: no automatic retry after one of these. */
const FATAL: ReadonlySet<string> = new Set(['not-logged-in', 'usage-limit', 'no-api-key', 'invalid-api-key', 'backend-unavailable']);

const BAD_KEY_POINTS = 'The key points came back in a form the app could not use. Try again.';
const BAD_CATCH_UP = 'The summary came back empty. Try again.';
/**
 * The LLM layer's `usage-limit` sentence was written for translation ("Translation works again
 * when the limit resets"); here it names the feature that stopped. The rest of the message
 * (when the limit resets, the way out) is kept as the backend wrote it.
 */
const messageFor = (failure: LlmFailure, what: string): string =>
  failure.code === 'usage-limit' ? failure.message.replace('Translation works again', `${what} again`) : failure.message;

type CatchUpRun = { requestId: string; abort: AbortController };

export class InsightsService {
  /** Pages (by `webContents.id`) that show a meeting's key-points panel, and in which language (M4). */
  private readonly viewers = new Map<MeetingId, Map<number, KeyPointsViewKind>>();
  /** M4: renderings into the meeting's language in flight (one per meeting), and meetings that need another pass after it. */
  private readonly renders = new Map<MeetingId, { done: Promise<void>; abort: AbortController }>();
  private readonly renderAgain = new Set<MeetingId>();
  /** Updates in flight, one per meeting at most. */
  private readonly updates = new Map<MeetingId, { done: Promise<void>; abort: AbortController }>();
  /** A reason that arrived while an update was running and must not be lost (Stop, a manual request). */
  private readonly queued = new Map<MeetingId, UpdateReason>();
  /** When the last update of a meeting started (monotonic clock). */
  private readonly lastRunAt = new Map<MeetingId, number>();
  /** Words finalized in the running meeting since its last update started. */
  private newWords = 0;
  /** Meetings whose last update failed in a way only the user can fix. */
  private readonly blocked = new Set<MeetingId>();
  private readonly catchUps = new Map<MeetingId, CatchUpRun>();
  /** The newest catch-up of each meeting, running or finished: the card the windows may still be showing. */
  private readonly shownCatchUps = new Map<MeetingId, string>();

  private activeMeetingId: MeetingId | null = null;
  /** The meeting of the last session: its transcript stays on screen after Stop. */
  private lastMeetingId: MeetingId | null = null;
  /** Turns of the running session: who speaks, in which language, and their in-progress line. */
  private readonly turns = new Map<TurnId, { speakerKey: SpeakerKey; sourceLang: LangCode; partial: string; endMs: number }>();
  /** When the running session started (monotonic clock): the first timed update is due one interval later. */
  private sessionStartedAt = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  private readonly model: string;
  private readonly now: () => number;
  private readonly clock: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: InsightsDeps) {
    this.model = deps.model ?? INSIGHTS_MODEL;
    this.now = deps.now ?? Date.now;
    this.clock = deps.clock ?? (() => performance.now());
    this.newId = deps.newId ?? randomUUID;
  }

  /* --------------------------------------------------------------- events */

  /** Call with every event the session controller broadcasts, after the windows got it. */
  onEvent(event: AppEvent): void {
    if (this.disposed) return;
    switch (event.type) {
      case 'session.state': {
        const { meetingId, status } = event.session;
        const running = meetingId !== null && status !== 'idle' && status !== 'error';
        if (running) {
          if (this.activeMeetingId !== meetingId) {
            this.activeMeetingId = meetingId;
            this.lastMeetingId = meetingId;
            this.turns.clear();
            this.newWords = 0;
            this.sessionStartedAt = this.clock();
            this.startTimer();
          }
        } else if (this.activeMeetingId !== null) {
          const ended = this.activeMeetingId;
          this.activeMeetingId = null;
          this.turns.clear();
          this.stopTimer();
          // Stop: the sentences said since the last update still belong in the key points.
          if (this.wanted(ended)) this.consider(ended, 'final');
        }
        return;
      }
      case 'turn.started':
        if (event.meetingId !== this.activeMeetingId) return;
        this.turns.set(event.turn.id, { speakerKey: event.turn.speakerKey, sourceLang: event.turn.sourceLang, partial: '', endMs: event.turn.startMs });
        return;
      case 'utterance.partial': {
        if (event.meetingId !== this.activeMeetingId) return;
        const turn = this.turns.get(event.turnId);
        if (turn) {
          turn.partial = event.text;
          turn.endMs = Math.max(turn.endMs, event.endMs);
        }
        return;
      }
      case 'utterance.final': {
        if (event.meetingId !== this.activeMeetingId) return;
        const turn = this.turns.get(event.turnId);
        if (turn) {
          turn.partial = '';
          turn.endMs = Math.max(turn.endMs, event.utterance.endMs);
        }
        this.newWords += wordUnits(event.utterance.text);
        if (this.newWords >= KEY_POINTS.wordTrigger && this.wanted(event.meetingId)) this.consider(event.meetingId, 'words');
        return;
      }
      default:
        return;
    }
  }

  /** The periodic check of the running meeting. Public so tests can drive it without timers. */
  tick(): void {
    const id = this.activeMeetingId;
    if (id !== null && this.wanted(id)) this.consider(id, 'timer');
  }

  private startTimer(): void {
    this.stopTimer();
    this.timer = setInterval(() => this.tick(), KEY_POINTS.tickMs);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /* ----------------------------------------------------- key points: commands */

  /** `keypoints.open`. `viewer` identifies the page, so the subscription can end with it. */
  openKeyPoints(meetingId: MeetingId, viewer: number): KeyPointsSnapshot | null {
    if (!this.deps.store.getMeeting(meetingId)) return null;
    const set = this.viewers.get(meetingId) ?? new Map<number, KeyPointsViewKind>();
    // A panel opens in the reader's language; `keypoints.setView` says otherwise.
    set.set(viewer, 'preferred');
    this.viewers.set(meetingId, set);
    // Opening the panel is a fresh look: a failure that stopped the updates is tried again.
    this.blocked.delete(meetingId);
    if (meetingId === this.activeMeetingId) this.consider(meetingId, 'open');
    return this.snapshot(meetingId);
  }

  /** `keypoints.close`. */
  closeKeyPoints(meetingId: MeetingId, viewer: number): void {
    const set = this.viewers.get(meetingId);
    if (!set) return;
    set.delete(viewer);
    if (set.size === 0) this.viewers.delete(meetingId);
  }

  /** A page closed, reloaded or crashed: its panels are no longer open. */
  viewerGone(viewer: number): void {
    for (const meetingId of [...this.viewers.keys()]) this.closeKeyPoints(meetingId, viewer);
  }

  /**
   * `keypoints.refresh`: brings a meeting's key points up to date now, running
   * or ended, whatever the cost rule says (the user, or the notes generator,
   * asked). Resolves when the update has finished, successfully or not.
   */
  refresh(meetingId: MeetingId): Promise<void> {
    if (!this.deps.store.getMeeting(meetingId)) return Promise.reject(new Error('This meeting is not saved, so it has no key points.'));
    this.blocked.delete(meetingId);
    this.consider(meetingId, 'manual');
    return this.updates.get(meetingId)?.done ?? Promise.resolve();
  }

  /**
   * The stored key points as a window receives them. `preferred`: the user's
   * language first, else the most recent. `meeting` (M4): the stored rendering
   * in the meeting's language, or null when there is none yet.
   */
  snapshot(meetingId: MeetingId, view: KeyPointsViewKind = 'preferred'): KeyPointsSnapshot | null {
    const lang = this.deps.getSettings().preferredLang;
    const meetingLang = this.meetingLanguage(meetingId);
    const record =
      view === 'meeting'
        ? meetingLang === null
          ? null
          : this.deps.store.getKeyPoints(meetingId, meetingLang)
        : (this.deps.store.getKeyPoints(meetingId, lang) ?? this.deps.store.listKeyPoints(meetingId)[0] ?? null);
    if (!record) return null;
    const state = readKeyPoints(record.state);
    const behind = this.deps.store.listTranscriptSince(meetingId, state.cursor?.through ?? 0).length;
    return { lang: record.lang, state, updatedAt: record.updatedAt, behind, meetingLang, view };
  }

  /* ------------------------------------- key points in the meeting's language (M4) */

  /**
   * The language the panel's switch offers: the one the meeting was held in,
   * when the reader's is another (`sameLang`). A meeting with detected
   * languages (`auto`) counts as held in the language most of its sentences
   * are in. null: nothing to switch to.
   */
  meetingLanguage(meetingId: MeetingId): LangCode | null {
    const meeting = this.deps.store.getMeeting(meetingId);
    if (!meeting) return null;
    let lang: LangCode | null = meeting.sourceLang === 'auto' ? null : meeting.sourceLang;
    if (lang === null) {
      const counts = new Map<string, number>();
      for (const line of this.deps.store.listTranscriptSince(meetingId, 0, 2_000)) {
        const code = canonicalLang(line.sourceLang);
        counts.set(code, (counts.get(code) ?? 0) + 1);
      }
      lang = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    }
    return lang !== null && !sameLang(lang, this.deps.getSettings().preferredLang) ? lang : null;
  }

  /** `keypoints.setView`: which language this page's panel shows. */
  setKeyPointsView(meetingId: MeetingId, viewer: number, view: KeyPointsViewKind): KeyPointsSnapshot | null {
    if (!this.deps.store.getMeeting(meetingId)) return null;
    const set = this.viewers.get(meetingId) ?? new Map<number, KeyPointsViewKind>();
    set.set(viewer, view);
    this.viewers.set(meetingId, set);
    if (view === 'meeting') this.considerRendering(meetingId);
    return this.snapshot(meetingId, view);
  }

  private meetingViewShown(meetingId: MeetingId): boolean {
    for (const view of this.viewers.get(meetingId)?.values() ?? []) if (view === 'meeting') return true;
    return false;
  }

  /** Brings the rendering in step if some window shows it and it is behind. Never throws. */
  private considerRendering(meetingId: MeetingId): void {
    if (this.disposed || !this.meetingViewShown(meetingId)) return;
    if (this.renders.has(meetingId)) {
      this.renderAgain.add(meetingId);
      return;
    }
    let job: { from: LangCode; to: LangCode } | null = null;
    try {
      const from = this.deps.getSettings().preferredLang;
      const to = this.meetingLanguage(meetingId);
      const primary = this.deps.store.getKeyPoints(meetingId, from);
      if (to !== null && primary) {
        const existing = this.deps.store.getKeyPoints(meetingId, to);
        const plan = planRendering(readKeyPoints(primary.state), existing ? readKeyPoints(existing.state) : null, from);
        if (!renderingInStep(plan, existing ? readKeyPoints(existing.state) : null)) job = { from, to };
      }
    } catch (err) {
      log.warn('could not read the key points for their rendering', err);
    }
    if (!job) return;
    const abort = new AbortController();
    const done = this.render(meetingId, job.from, job.to, abort.signal).finally(() => {
      this.renders.delete(meetingId);
      if (this.renderAgain.delete(meetingId)) this.considerRendering(meetingId);
    });
    this.renders.set(meetingId, { done, abort });
  }

  /** One pass: translate what is new or reworded, store the rendering, tell the windows that show it. */
  private async render(meetingId: MeetingId, from: LangCode, to: LangCode, signal: AbortSignal): Promise<void> {
    const { store, broadcast, llm } = this.deps;
    const t0 = this.clock();
    const at = this.now();
    const measure = { sentences: 0, chars: 0, promptChars: 0, answerChars: 0, requests: 0, llm: {} as LlmResult['detail'] };
    let outcome: 'ok' | 'cancelled' | LlmFailure['code'] = 'ok';
    broadcast({ type: 'keypoints.status', meetingId, state: 'updating', view: 'meeting' });
    try {
      const primary = store.getKeyPoints(meetingId, from);
      if (!primary) return;
      const existing = store.getKeyPoints(meetingId, to);
      const plan = planRendering(readKeyPoints(primary.state), existing ? readKeyPoints(existing.state) : null, from);
      // The sentences an item came from, when they were spoken in the language being written: the meeting's own words.
      const lines = new Map(store.listTranscriptSince(meetingId, 0).map((line) => [line.id, line]));
      const said = (ids: readonly UtteranceId[]): string =>
        ids.map((id) => lines.get(id)).filter((line) => line !== undefined && sameLang(line.sourceLang, to)).map((line) => line!.text).join(' ');
      // Speakers the user has not named are called differently in the two languages ("发言人 1" / "Speaker 1", "我" / "Me").
      const names = store
        .listSpeakers(meetingId)
        .map((speaker) => [promptSpeakerName(speaker, from), promptSpeakerName(speaker, to)] as const)
        .filter(([a, b]) => a !== b);
      const translated = new Map<string, string>();
      const system = renderingSystemPrompt(from, to);
      for (let i = 0; i < plan.units.length; i += RENDER_UNITS_PER_REQUEST) {
        const units = plan.units.slice(i, i + RENDER_UNITS_PER_REQUEST);
        const user = renderingUserMessage(units, to, said, names);
        const result = await llm.stream({ system, messages: [{ role: 'user', content: user }], model: TRANSLATION_MODEL, maxTokens: 200 + units.length * 80, reasoning: 'none', signal }).result;
        measure.requests++;
        measure.sentences += units.length;
        measure.chars += units.reduce((sum, unit) => sum + unit.text.length, 0);
        measure.promptChars += system.length + user.length;
        measure.answerChars += result.text.length;
        measure.llm = result.detail;
        const parsed = parseRendering(result.text, units, to);
        if (parsed.size === 0) throw new LlmFailure('bad-output', 'The key points could not be shown in the meeting\'s language. Try again.', `${result.text.length} characters, no line`);
        if (parsed.size < units.length) log.warn(`key-points rendering: ${units.length - parsed.size} of ${units.length} texts came back unusable; they stay as written for now`);
        for (const [key, text] of parsed) translated.set(key, text);
      }
      if (signal.aborted || !store.getMeeting(meetingId)) throw new LlmFailure('aborted');
      const state = plan.build(translated);
      const updatedAt = this.now();
      store.putKeyPoints({ meetingId, lang: to, state, updatedAt });
      broadcast({ type: 'keypoints.updated', meetingId, lang: to, state, updatedAt, view: 'meeting', meetingLang: to });
    } catch (err) {
      const failure = toLlmFailure(err);
      outcome = failure.code === 'aborted' ? 'cancelled' : failure.code;
      if (failure.code !== 'aborted') {
        log.warn(`key-points rendering failed: ${failure.code}${failure.detail ? ` (${failure.detail})` : ''}`);
        broadcast({ type: 'keypoints.failed', meetingId, lang: to, error: { code: failure.code, message: messageFor(failure, 'Key points can be translated') }, view: 'meeting' });
      }
    } finally {
      broadcast({ type: 'keypoints.status', meetingId, state: 'idle', view: 'meeting' });
      if (measure.requests > 0 || outcome !== 'ok') {
        this.deps.latency?.record({
          at, kind: 'key-points', reason: 'meeting-language', backend: llm.backend, model: TRANSLATION_MODEL, lang: to,
          sentences: measure.sentences, chars: measure.chars, promptChars: measure.promptChars, answerChars: measure.answerChars,
          firstTextMs: null, completeMs: this.clock() - t0, requests: measure.requests, outcome, llm: measure.llm,
        });
      }
    }
  }

  /** "Keep key points updated in the background" may have been switched on: look at the running meeting now. */
  settingsChanged(): void {
    const id = this.activeMeetingId;
    if (id !== null && this.wanted(id)) this.consider(id, 'open');
  }

  /** The meeting is being deleted: nothing may be written for it any more. */
  cancelMeeting(meetingId: MeetingId): void {
    this.queued.delete(meetingId);
    this.updates.get(meetingId)?.abort.abort();
    this.renderAgain.delete(meetingId);
    this.renders.get(meetingId)?.abort.abort();
    this.catchUps.get(meetingId)?.abort.abort();
    this.shownCatchUps.delete(meetingId);
    this.viewers.delete(meetingId);
    this.blocked.delete(meetingId);
    if (this.lastMeetingId === meetingId) this.lastMeetingId = null;
  }

  /** True when the cost rule allows automatic updates for this meeting. */
  private wanted(meetingId: MeetingId): boolean {
    return (this.viewers.get(meetingId)?.size ?? 0) > 0 || this.deps.getSettings().keyPointsBackground;
  }

  /* ---------------------------------------------------- key points: updates */

  /** Starts an update if one is due for this reason. Never throws. */
  private consider(meetingId: MeetingId, reason: UpdateReason): void {
    if (this.disposed) return;
    if (this.updates.has(meetingId)) {
      // Stop and a manual request must not be dropped because a timed update happens to be running.
      if (reason === 'final' || reason === 'manual') this.queued.set(meetingId, reason);
      return;
    }
    if (this.blocked.has(meetingId) && reason !== 'manual') return;
    const lastRun = this.lastRunAt.get(meetingId);
    if (reason === 'timer' && this.clock() - (lastRun ?? this.sessionStartedAt) < KEY_POINTS.intervalMs) return;
    if ((reason === 'words' || reason === 'open') && lastRun !== undefined && this.clock() - lastRun < KEY_POINTS.minGapMs) return;

    let lang: LangCode;
    let lines: TranscriptLine[];
    try {
      lang = this.deps.getSettings().preferredLang;
      lines = this.pending(meetingId, lang).lines;
    } catch (err) {
      log.warn('could not read the transcript for a key-points update', err);
      return;
    }
    const words = lines.reduce((sum, line) => sum + wordUnits(line.text), 0);
    // Nothing new was said, or next to nothing: no request (and no change to "last updated").
    if (lines.length === 0) return;
    const needed = { timer: KEY_POINTS.minWordsTimer, words: KEY_POINTS.minWordsTimer, open: KEY_POINTS.minWordsOpen, final: KEY_POINTS.minWordsFinal, manual: 0 }[reason];
    if (words < needed) return;

    this.lastRunAt.set(meetingId, this.clock());
    if (meetingId === this.activeMeetingId) this.newWords = 0;
    const abort = new AbortController();
    const done = this.update(meetingId, lang, reason, abort.signal).finally(() => {
      this.updates.delete(meetingId);
      const next = this.queued.get(meetingId);
      this.queued.delete(meetingId);
      if (next && !this.disposed) this.consider(meetingId, next);
    });
    this.updates.set(meetingId, { done, abort });
  }

  /** The stored state in `lang` and the sentences it does not cover yet. */
  private pending(meetingId: MeetingId, lang: LangCode): { state: KeyPointsState; lines: TranscriptLine[] } {
    const record = this.deps.store.getKeyPoints(meetingId, lang);
    const state = record ? readKeyPoints(record.state) : emptyKeyPoints();
    return { state, lines: this.deps.store.listTranscriptSince(meetingId, state.cursor?.through ?? 0) };
  }

  /** One update: as many requests as the backlog needs, each stored and broadcast as it completes. */
  private async update(meetingId: MeetingId, lang: LangCode, reason: UpdateReason, signal: AbortSignal): Promise<void> {
    const { store, broadcast } = this.deps;
    const t0 = this.clock();
    const at = this.now();
    const measure = { sentences: 0, chars: 0, promptChars: 0, answerChars: 0, requests: 0, llm: {} as LlmResult['detail'] };
    let outcome: 'ok' | 'cancelled' | LlmFailure['code'] = 'ok';
    broadcast({ type: 'keypoints.status', meetingId, state: 'updating' });
    try {
      for (;;) {
        const { state, lines } = this.pending(meetingId, lang);
        if (lines.length === 0) break;
        const chunk = takeWords(lines, KEY_POINTS.maxWordsPerRequest);
        const speakers = store.listSpeakers(meetingId);
        // M4: through the same path as every feature; no meeting wording here, the key points are where that wording is made.
        const glossary = promptTerms(store, { meetingId, maxChars: INSIGHTS_GLOSSARY_CHARS }).glossary;
        const patch = await this.askForPatch({ state, lines: chunk, speakers, lang, glossary }, signal, measure);
        // The meeting may have been deleted while the model was working.
        if (signal.aborted || !store.getMeeting(meetingId)) throw new LlmFailure('aborted');
        const next = applyKeyPointsPatch(state, patch, chunk.at(-1)!.position);
        const updatedAt = this.now();
        store.putKeyPoints({ meetingId, lang, state: next, updatedAt });
        broadcast({ type: 'keypoints.updated', meetingId, lang, state: next, updatedAt, meetingLang: this.meetingLanguage(meetingId) });
        this.considerRendering(meetingId); // M4: a window showing the meeting's language follows
        if (chunk.length === lines.length) break;
      }
      this.blocked.delete(meetingId);
    } catch (err) {
      const failure = toLlmFailure(err);
      outcome = failure.code === 'aborted' ? 'cancelled' : failure.code;
      if (failure.code !== 'aborted') {
        log.warn(`key-points update failed: ${failure.code}${failure.detail ? ` (${failure.detail})` : ''}`);
        if (FATAL.has(failure.code)) this.blocked.add(meetingId);
        broadcast({ type: 'keypoints.failed', meetingId, lang, error: { code: failure.code, message: messageFor(failure, 'Key points update') } });
      }
    } finally {
      broadcast({ type: 'keypoints.status', meetingId, state: 'idle' });
      this.deps.latency?.record({
        at,
        kind: 'key-points',
        reason,
        backend: this.deps.llm.backend,
        model: this.model,
        lang,
        sentences: measure.sentences,
        chars: measure.chars,
        promptChars: measure.promptChars,
        answerChars: measure.answerChars,
        firstTextMs: null,
        completeMs: this.clock() - t0,
        requests: measure.requests,
        outcome,
        llm: measure.llm,
      });
    }
  }

  /** Asks the model for a patch; an answer that cannot be used is asked for once more, then given up. */
  private async askForPatch(
    input: Parameters<typeof buildKeyPointsRequest>[0],
    signal: AbortSignal,
    measure: { sentences: number; chars: number; promptChars: number; answerChars: number; requests: number; llm: LlmResult['detail'] },
  ): Promise<KeyPointsPatch> {
    const request = buildKeyPointsRequest(input);
    const system = keyPointsSystemPrompt(input.lang);
    measure.sentences += input.lines.length;
    measure.chars += input.lines.reduce((sum, line) => sum + line.text.length, 0);
    const messages: LlmMessage[] = [{ role: 'user', content: request.user }];
    for (let attempt = 0; ; attempt++) {
      const result = await this.deps.llm.stream({ system, messages, model: this.model, maxTokens: KEY_POINTS.maxTokens, reasoning: 'none', signal }).result;
      measure.requests++;
      measure.promptChars += system.length + messages.reduce((sum, m) => sum + m.content.length, 0);
      measure.answerChars += result.text.length;
      measure.llm = result.detail;
      const parsed = parseKeyPointsPatch(result.text, request, input.state, input.lang);
      if (parsed.ok) {
        if (parsed.dropped > 0) log.warn(`key-points answer: ${parsed.dropped} entries ignored (malformed or naming something unknown)`);
        return parsed.patch;
      }
      log.warn(`key-points answer could not be used (${parsed.reason}; ${result.text.length} characters)${attempt === 0 ? '; asking again' : ''}`);
      if (attempt >= 1) throw new LlmFailure('bad-output', BAD_KEY_POINTS, parsed.reason);
      messages.push({ role: 'assistant', content: result.text.slice(0, 4_000) || '(empty)' }, { role: 'user', content: REPAIR_MESSAGE });
    }
  }

  /* --------------------------------------------------------------- catch-up */

  /** The global hotkey: catch up on the meeting on screen (the running one, or the last one after Stop). */
  catchUpLatest(): CatchUpStarted | null {
    const meetingId = this.activeMeetingId ?? this.lastMeetingId;
    if (meetingId === null) return null;
    return this.requestCatchUp({ meetingId }, 'hotkey');
  }

  /** `catchup.request`. Resolves at once; the text arrives as events. */
  requestCatchUp(req: CatchUpRequest, reason: 'button' | 'hotkey' = 'button'): CatchUpStarted {
    const { store, broadcast } = this.deps;
    const t0 = this.clock();
    const { meetingId } = req;
    if (!store.getMeeting(meetingId)) throw new Error('This meeting is not saved, so it cannot be summarized.');
    const settings = this.deps.getSettings();
    const minutes = Math.min(CATCH_UP_MINUTES_RANGE.max, Math.max(CATCH_UP_MINUTES_RANGE.min, Math.round(req.minutes ?? settings.catchUpMinutes)));
    const lang = settings.preferredLang;

    // A new request replaces the one still running (its `aborted` failure names the old id and is ignored by the windows).
    this.catchUps.get(meetingId)?.abort.abort();
    const requestId = this.newId();
    const run: CatchUpRun = { requestId, abort: new AbortController() };
    this.catchUps.set(meetingId, run);
    this.shownCatchUps.set(meetingId, requestId);

    // "The last N minutes" counts back from the newest text, finished or still being spoken.
    const speaking = meetingId === this.activeMeetingId ? [...this.turns.values()].filter((t) => t.partial.trim() !== '') : [];
    const lastFinal = store.lastUtteranceEndMs(meetingId);
    const endMs = Math.max(lastFinal ?? Number.NEGATIVE_INFINITY, ...speaking.map((t) => t.endMs));
    const lines = Number.isFinite(endMs) ? lastWords(store.listTranscriptFrom(meetingId, endMs - minutes * 60_000), CATCH_UP.maxWords) : [];
    const partials: CatchUpPartial[] = speaking.map((t) => ({ speakerKey: t.speakerKey, sourceLang: t.sourceLang, text: t.partial }));

    broadcast({ type: 'catchup.started', meetingId, requestId, lang, minutes, startedAt: this.now() });
    if (lines.length === 0) {
      // Nothing finished was said in those minutes: say so without asking the model.
      this.catchUps.delete(meetingId);
      broadcast({ type: 'catchup.delta', meetingId, requestId, lang, minutes, bullets: [], done: true });
      return { requestId };
    }
    void this.streamCatchUp({ meetingId, run, lang, minutes, lines, partials, reason, t0 });
    return { requestId };
  }

  /**
   * `catchup.cancel`: the reader closed the card. A summary still being written is
   * stopped; one that is finished is withdrawn the same way (`catchup.failed` with
   * `aborted`), so the card closes in every window and not only in the one where it
   * was dismissed (M3-D-07).
   */
  cancelCatchUp(meetingId: MeetingId): void {
    const running = this.catchUps.get(meetingId);
    const shown = this.shownCatchUps.get(meetingId);
    this.shownCatchUps.delete(meetingId);
    if (running) running.abort.abort();
    else if (shown !== undefined) {
      this.deps.broadcast({ type: 'catchup.failed', meetingId, requestId: shown, error: { code: 'aborted', message: 'Dismissed.' } });
    }
  }

  private async streamCatchUp(job: {
    meetingId: MeetingId;
    run: CatchUpRun;
    lang: LangCode;
    minutes: number;
    lines: TranscriptLine[];
    partials: CatchUpPartial[];
    reason: 'button' | 'hotkey';
    t0: number;
  }): Promise<void> {
    const { store, broadcast, llm } = this.deps;
    const { meetingId, run, lang, minutes, lines, partials, t0 } = job;
    const { requestId } = run;
    const at = this.now();
    let firstTextMs: number | null = null;
    let outcome: 'ok' | 'cancelled' | LlmFailure['code'] = 'ok';
    let detail: LlmResult['detail'] = {};
    let promptChars = 0;
    let text = '';
    try {
      const record = store.getKeyPoints(meetingId, lang);
      const system = catchUpSystemPrompt(lang);
      const prompt = buildCatchUpPrompt({
        lines,
        partials,
        speakers: store.listSpeakers(meetingId),
        keyPoints: record ? readKeyPoints(record.state) : null,
        lang,
        minutes,
        // M4, one path for terms: the glossary, then the translations the reader has already seen of these very
        // sentences (the key points go in as background); the glossary wins where both name a term.
        terms: promptTerms(store, { meetingId, maxChars: INSIGHTS_GLOSSARY_CHARS, wording: { lang, focus: lines.map((line) => line.text) } }),
      });
      promptChars = system.length + prompt.user.length;
      const stream = llm.stream({
        system,
        messages: [{ role: 'user', content: prompt.user }],
        model: this.model,
        maxTokens: CATCH_UP.maxTokens,
        reasoning: 'none',
        signal: run.abort.signal,
      });
      let sent = '';
      const send = (bullets: CatchUpBullet[], done: boolean): void => {
        const key = JSON.stringify(bullets);
        if (!done && (bullets.length === 0 || key === sent)) return;
        sent = key;
        if (bullets.length > 0) firstTextMs ??= this.clock() - t0;
        broadcast({ type: 'catchup.delta', meetingId, requestId, lang, minutes, bullets, done });
      };
      for await (const delta of stream) {
        text += delta;
        if (run.abort.signal.aborted) throw new LlmFailure('aborted');
        send(parseCatchUp(text, prompt.utteranceIds, false, lang), false);
      }
      const result = await stream.result;
      detail = result.detail;
      const bullets = parseCatchUp(result.text, prompt.utteranceIds, true, lang);
      if (bullets.length === 0) throw new LlmFailure('bad-output', BAD_CATCH_UP, `${result.text.length} characters, no bullet`);
      send(bullets, true);
    } catch (err) {
      const failure = toLlmFailure(err);
      outcome = failure.code === 'aborted' ? 'cancelled' : failure.code;
      if (failure.code !== 'aborted') log.warn(`catch-up failed: ${failure.code}${failure.detail ? ` (${failure.detail})` : ''}`);
      broadcast({ type: 'catchup.failed', meetingId, requestId, error: { code: failure.code, message: messageFor(failure, 'Catch me up works') } });
    } finally {
      if (this.catchUps.get(meetingId) === run) this.catchUps.delete(meetingId);
      this.deps.latency?.record({
        at,
        kind: 'catch-up',
        reason: job.reason,
        backend: llm.backend,
        model: this.model,
        lang,
        sentences: lines.length,
        chars: lines.reduce((sum, line) => sum + line.text.length, 0),
        promptChars,
        answerChars: text.length,
        firstTextMs,
        completeMs: this.clock() - t0,
        requests: 1,
        outcome,
        llm: detail,
      });
    }
  }

  /* ---------------------------------------------------------------- lifecycle */

  /** Resolves when no update is running or queued (tests, and before quitting). */
  async idle(): Promise<void> {
    while (this.updates.size > 0 || this.renders.size > 0) await Promise.allSettled([...this.updates.values(), ...this.renders.values()].map((u) => u.done));
  }

  dispose(): void {
    this.disposed = true;
    this.stopTimer();
    this.queued.clear();
    for (const update of this.updates.values()) update.abort.abort();
    this.renderAgain.clear();
    for (const render of this.renders.values()) render.abort.abort();
    for (const run of this.catchUps.values()) run.abort.abort();
  }
}

/** The first lines that together stay within `maxWords` (always at least one line). */
export function takeWords(lines: readonly TranscriptLine[], maxWords: number): TranscriptLine[] {
  const out: TranscriptLine[] = [];
  let words = 0;
  for (const line of lines) {
    words += wordUnits(line.text);
    if (out.length > 0 && words > maxWords) break;
    out.push(line);
  }
  return out;
}

/** The last lines that together stay within `maxWords` (always at least one line). */
export function lastWords(lines: readonly TranscriptLine[], maxWords: number): TranscriptLine[] {
  let words = 0;
  let from = lines.length;
  while (from > 0) {
    words += wordUnits(lines[from - 1]!.text);
    if (from < lines.length && words > maxWords) break;
    from--;
  }
  return lines.slice(from);
}
