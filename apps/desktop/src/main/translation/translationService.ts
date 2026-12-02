/**
 * Per-turn, on-demand translation (TECH_DESIGN 3.4).
 *
 *  - Nothing is translated until a turn is asked for in another language.
 *  - A turn is translated by a "runner": a loop that takes the turn's
 *    sentences that have no stored translation yet, a request at a time, until
 *    none are left. A sentence that finalizes while the runner works is picked
 *    up by the same loop; that is all "following" a live turn needs.
 *  - Every finished sentence is stored under (utterance, lang) before its last
 *    delta is sent, so a second click needs no model and survives a restart.
 *  - Switching a turn back to its source text aborts its runner.
 *  - "Translate all" packs consecutive sentences (across turns) into requests
 *    and runs them with lower priority than clicks.
 *  - At most `MAX_CONCURRENT_REQUESTS` model requests run at once.
 *
 * Every call names its (sourceLang, targetLang): the source is the turn's own
 * language as stored, the target comes with the request. Nothing here tests
 * for a particular language.
 */
import type {
  SetTurnDisplayLangRequest,
  TranslateAllRequest,
  TranslateAllStarted,
  TranslateTurnRequest,
} from '@shared/commands';
import type { MeetingId, Turn, TurnId, UtteranceId } from '@shared/domain';
import { promptSpeakers, promptTerms } from '../llm/promptContext';
import type { AppEvent, TranslationProgressEvent } from '@shared/events';
import { sameLang, type LangCode } from '@shared/lang';
import type { LlmError } from '@shared/llm';
import { LlmFailure, toLlmFailure, type LlmClient, type LlmResult } from '../llm/types';
import { createLogger } from '../log';
import type { Store } from '../store';
import type { UntranslatedUtterance } from '../store/store';
import {
  CONTEXT_SENTENCES,
  MAX_CHARS_PER_REQUEST,
  MAX_CONCURRENT_REQUESTS,
  MAX_GLOSSARY_ENTRIES,
  MAX_SENTENCES_PER_REQUEST,
  PRIORITY,
  TRANSLATE_ALL_WORKERS,
  TRANSLATION_MODEL,
} from './config';
import type { LatencyEntry, LatencySink } from './latencyLog';
import { translationSystemPrompt } from './prompt';
import { PrioritySemaphore } from './semaphore';
import { translateItems, type TranslationItem } from './translateItems';

const log = createLogger('translation');

export type TranslationServiceDeps = {
  store: Store;
  llm: LlmClient;
  /** Sends an event to every window. */
  broadcast: (event: AppEvent) => void;
  latency: LatencySink;
  /** The user's preferred language now; used only to get a helper ready before the first click. */
  getPreferredLang?: () => LangCode;
  model?: string;
  maxConcurrent?: number;
  batchWorkers?: number;
  /** Wall clock (epoch ms) and a monotonic clock (ms). */
  now?: () => number;
  clock?: () => number;
};

type Measure = {
  at: number;
  t0: number;
  reason: LatencyEntry['reason'];
  sourceLang: LangCode;
  targetLang: LangCode;
  sentences: number;
  chars: number;
  firstTextAt: number | null;
  queuedMs: number;
  requests: number;
  llm: LlmResult['detail'] | null;
};

type Runner = { key: string; turn: Turn; lang: LangCode; abort: AbortController; priority: number; measure: Measure };

type Batch = { abort: AbortController; lang: LangCode; total: number; done: number; failed: number; error: LlmError | null; fatal: boolean; lastProgressAt: number };

type ChunkResult = { failed: UtteranceId[]; error: LlmFailure | null; requests: number; first: LlmResult | null };

/** Failures that will repeat for every request until the user does something. */
const FATAL: ReadonlySet<string> = new Set(['not-logged-in', 'usage-limit', 'no-api-key', 'invalid-api-key', 'backend-unavailable']);
const PROGRESS_EVERY_MS = 150;

export class TranslationService {
  private readonly runners = new Map<string, Runner>();
  /** `(utterance, lang)` pairs some request is translating right now. */
  private readonly inflight = new Set<string>();
  /** Turns of the running session shown in translation: their new sentences are translated as they finalize. */
  private readonly following = new Map<TurnId, LangCode>();
  private readonly batches = new Map<MeetingId, Batch>();
  /** Turns of the running session that have an in-progress line right now. */
  private readonly speaking = new Set<TurnId>();
  private readonly semaphore: PrioritySemaphore;
  private activeMeetingId: MeetingId | null = null;
  /** The meeting of the last session: its transcript stays on screen after Stop. */
  private lastMeetingId: MeetingId | null = null;
  private disposed = false;
  private readonly model: string;
  private readonly now: () => number;
  private readonly clock: () => number;

  constructor(private readonly deps: TranslationServiceDeps) {
    this.model = deps.model ?? TRANSLATION_MODEL;
    this.semaphore = new PrioritySemaphore(deps.maxConcurrent ?? MAX_CONCURRENT_REQUESTS);
    this.now = deps.now ?? Date.now;
    this.clock = deps.clock ?? (() => performance.now());
  }

  /* ------------------------------------------------------------- commands */

  /** `translation.request`: translate what one turn is missing in `targetLang`. */
  request(req: TranslateTurnRequest): void {
    const turn = this.requireTurn(req.meetingId, req.turnId);
    this.startTurn(turn, req.targetLang, req.reason ?? 'auto');
  }

  /** `turn.setDisplayLang`. */
  setDisplayLang(req: SetTurnDisplayLangRequest): void {
    if (req.displayLang === 'preferred' && !req.targetLang) throw new Error('Invalid request: targetLang is required to show a translation.');
    const turns = req.turnIds.map((id) => this.requireTurn(req.meetingId, id));
    this.deps.store.setTurnsDisplayLang(req.turnIds, req.displayLang);
    this.deps.broadcast({ type: 'turn.displayLang', meetingId: req.meetingId, turnIds: [...req.turnIds], displayLang: req.displayLang });

    if (req.displayLang === 'source') {
      for (const turn of turns) {
        this.following.delete(turn.id);
        for (const runner of [...this.runners.values()]) if (runner.turn.id === turn.id) runner.abort.abort();
      }
      return;
    }
    const lang = req.targetLang!;
    for (const turn of turns) {
      if (sameLang(turn.sourceLang, lang)) continue;
      if (turn.meetingId === this.activeMeetingId) this.following.set(turn.id, lang);
      this.startTurn(turn, lang, turns.length === 1 ? 'click' : 'auto');
    }
  }

  /**
   * The "translate the latest turn" hotkey: switches the most recent turn that
   * shows text, in the meeting on screen (the running session, or the last one
   * after it stopped), to `targetLang` or back. A turn that so far has only an
   * in-progress line counts: it is the newest line on screen, and switching it
   * makes its sentences arrive translated as they finalize. Every window
   * follows through `turn.displayLang`. Quietly does nothing when there is no
   * such turn or when it is already in that language.
   */
  toggleLatest(targetLang: LangCode): 'translated' | 'original' | 'nothing' {
    const meetingId = this.activeMeetingId ?? this.lastMeetingId;
    if (!meetingId) return 'nothing';
    const turn = this.deps.store.getLatestTurnWithText(meetingId, meetingId === this.activeMeetingId ? [...this.speaking] : []);
    if (!turn || sameLang(turn.sourceLang, targetLang)) return 'nothing';
    const displayLang = turn.displayLang === 'preferred' ? 'source' : 'preferred';
    this.setDisplayLang({ meetingId, turnIds: [turn.id], displayLang, targetLang });
    return displayLang === 'preferred' ? 'translated' : 'original';
  }

  /** `translation.translateAll`. Resolves once the run is set up; it then continues by itself. */
  translateAll(req: TranslateAllRequest): TranslateAllStarted {
    const { meetingId, targetLang: lang } = req;
    if (!this.deps.store.getMeeting(meetingId)) throw new Error('Unknown meeting.');
    if (this.batches.has(meetingId)) throw new Error('This meeting is already being translated.');

    // Turns that are complete already only need to switch view.
    this.showTranslated(meetingId, this.deps.store.listFullyTranslatedTurns(meetingId, lang));

    const todo = this.deps.store.listUntranslatedInMeeting(meetingId, lang).filter((u) => !this.inflight.has(pairKey(u.id, lang)));
    const batch: Batch = { abort: new AbortController(), lang, total: todo.length, done: 0, failed: 0, error: null, fatal: false, lastProgressAt: 0 };
    if (todo.length === 0) {
      this.progress(meetingId, batch, 'done');
      return { total: 0 };
    }
    this.batches.set(meetingId, batch);
    this.progress(meetingId, batch, 'running');
    void this.runBatch(meetingId, batch, packSentences(todo));
    return { total: todo.length };
  }

  /** `translation.cancelAll`. */
  cancelAll(meetingId: MeetingId): void {
    this.batches.get(meetingId)?.abort.abort();
  }

  /**
   * "My language" was changed in Settings. Changing a setting must never call
   * the model: everything in flight (it targets the old language) is
   * cancelled, nothing is followed any more, and every turn in translated view
   * goes back to its original, where its button offers the new language.
   * Translations already stored in the old language stay in the store.
   * Call this before the windows learn the new language.
   */
  preferredLangChanged(): void {
    for (const runner of this.runners.values()) runner.abort.abort();
    for (const batch of this.batches.values()) batch.abort.abort();
    this.following.clear();
    for (const [meetingId, turnIds] of this.deps.store.resetTranslatedView()) {
      this.deps.broadcast({ type: 'turn.displayLang', meetingId, turnIds, displayLang: 'source' });
    }
  }

  /** Stops everything that concerns one meeting (it is about to be deleted). */
  cancelMeeting(meetingId: MeetingId): void {
    this.cancelAll(meetingId);
    if (this.lastMeetingId === meetingId) this.lastMeetingId = null;
    for (const runner of [...this.runners.values()]) if (runner.turn.meetingId === meetingId) runner.abort.abort();
    for (const [turnId] of this.following) if (this.deps.store.getTurn(turnId)?.meetingId === meetingId) this.following.delete(turnId);
  }

  /** Aborts all work; used when the app quits. */
  dispose(): void {
    this.disposed = true;
    for (const runner of this.runners.values()) runner.abort.abort();
    for (const batch of this.batches.values()) batch.abort.abort();
    this.following.clear();
  }

  /* --------------------------------------------------------------- events */

  /**
   * Sees every event on its way to the windows (after it was stored).
   * A new final sentence in a followed turn is translated; when the session
   * is over, nothing is followed any more. Requests already running for
   * sentences that were said finish normally, so a turn the user is reading
   * in translation is not left half-translated by pressing Stop.
   */
  onEvent(event: AppEvent): void {
    if (this.disposed) return;
    switch (event.type) {
      case 'session.state': {
        const { status, meetingId, sourceLang } = event.session;
        const running = status === 'starting' || status === 'listening' || status === 'reconnecting' || status === 'stopping';
        const active = running ? meetingId : null;
        if (meetingId) this.lastMeetingId = meetingId;
        if (active !== this.activeMeetingId) {
          this.activeMeetingId = active;
          this.following.clear();
          this.speaking.clear();
          if (active && sourceLang && sourceLang !== 'auto') this.prepare(sourceLang);
        }
        return;
      }
      case 'turn.started':
        // People are talking: keep a helper ready for this turn's language pair.
        if (event.meetingId === this.activeMeetingId) this.prepare(event.turn.sourceLang);
        return;
      case 'utterance.partial':
        if (event.meetingId !== this.activeMeetingId) return;
        if (event.text === '') this.speaking.delete(event.turnId);
        else this.speaking.add(event.turnId);
        return;
      case 'utterance.final': {
        this.speaking.delete(event.turnId); // a final clears the in-progress line
        const lang = this.following.get(event.turnId);
        if (!lang) return;
        const turn = this.deps.store.getTurn(event.turnId);
        if (turn) this.startTurn(turn, lang, 'follow');
        return;
      }
      default:
        return;
    }
  }

  /** True while a turn of the running session is kept in translation (for tests). */
  isFollowing(turnId: TurnId): boolean {
    return this.following.has(turnId);
  }

  /** Resolves when no runner and no batch is working (for tests). */
  async idle(): Promise<void> {
    while (this.runners.size > 0 || this.batches.size > 0) await new Promise((resolve) => setTimeout(resolve, 1));
  }

  private prepare(sourceLang: LangCode): void {
    const target = this.deps.getPreferredLang?.();
    if (!target || sameLang(sourceLang, target)) return;
    this.deps.llm.prepare?.({ system: translationSystemPrompt(sourceLang, target), model: this.model, reasoning: 'none' });
  }

  /* ---------------------------------------------------------- turn runner */

  private requireTurn(meetingId: MeetingId, turnId: TurnId): Turn {
    const turn = this.deps.store.getTurn(turnId);
    if (!turn || turn.meetingId !== meetingId) throw new Error('Unknown turn.');
    return turn;
  }

  private pending(turn: Turn, lang: LangCode): UntranslatedUtterance[] {
    return this.deps.store.listUntranslatedInMeeting(turn.meetingId, lang, turn.id).filter((u) => !this.inflight.has(pairKey(u.id, lang)));
  }

  private startTurn(turn: Turn, lang: LangCode, reason: Measure['reason']): void {
    if (this.disposed || sameLang(turn.sourceLang, lang)) return;
    const key = `${turn.id}\n${lang.toLowerCase()}`;
    // A runner for this turn is already looping; it re-reads what is missing after each request.
    if (this.runners.has(key)) return;
    const measure: Measure = {
      at: this.now(),
      t0: this.clock(),
      reason,
      sourceLang: turn.sourceLang,
      targetLang: lang,
      sentences: 0,
      chars: 0,
      firstTextAt: null,
      queuedMs: 0,
      requests: 0,
      llm: null,
    };
    if (this.pending(turn, lang).length === 0) {
      // Everything is stored (or another request is already producing it): the switch is instant.
      // Nothing to log for a turn that has no finalized sentence yet (it will be followed).
      const sentences = this.deps.store.listTurnUtterances(turn.id);
      const busy = sentences.some((u) => this.inflight.has(pairKey(u.id, lang)));
      if (sentences.length > 0 && !busy && (reason === 'click' || reason === 'retry')) this.record(measure, 'ok', true);
      return;
    }
    const runner: Runner = { key, turn, lang, abort: new AbortController(), priority: reason === 'follow' ? PRIORITY.follow : PRIORITY.click, measure };
    this.runners.set(key, runner);
    void this.runTurn(runner);
  }

  private async runTurn(runner: Runner): Promise<void> {
    const { turn, lang, measure } = runner;
    const signal = runner.abort.signal;
    let outcome: LatencyEntry['outcome'] = 'ok';
    try {
      for (;;) {
        if (signal.aborted) {
          outcome = 'cancelled';
          break;
        }
        const chunk = takeChunk(this.pending(turn, lang));
        if (chunk.length === 0) break;
        const queuedAt = this.clock();
        const release = await this.semaphore.acquire(runner.priority, signal);
        measure.queuedMs += this.clock() - queuedAt;
        let result: ChunkResult;
        try {
          result = await this.runChunk(turn.meetingId, chunk, turn.sourceLang, lang, signal, () => (measure.firstTextAt ??= this.clock()));
        } finally {
          release();
        }
        measure.sentences += chunk.length;
        measure.chars += chunk.reduce((sum, u) => sum + u.text.length, 0);
        measure.requests += result.requests;
        measure.llm ??= result.first?.detail ?? null;
        if (result.error) {
          outcome = result.error.code === 'aborted' ? 'cancelled' : result.error.code;
          break;
        }
      }
    } catch (err) {
      // Aborted while waiting for a slot, or something unexpected in the store.
      const failure = toLlmFailure(err);
      outcome = failure.code === 'aborted' || signal.aborted ? 'cancelled' : 'failed';
      if (outcome === 'failed') log.error('translating a turn failed', err);
    } finally {
      this.runners.delete(runner.key);
      this.record(measure, outcome, false);
    }
  }

  /**
   * One model request (plus its retry for missing sentences) for consecutive
   * sentences of one language. Emits `translation.requested`, the deltas, and
   * `translation.failed` for whatever got no translation.
   */
  private async runChunk(
    meetingId: MeetingId,
    chunk: readonly UntranslatedUtterance[],
    sourceLang: LangCode,
    lang: LangCode,
    signal: AbortSignal,
    onFirstText: () => void,
    onSentenceDone?: () => void,
  ): Promise<ChunkResult> {
    const { store, broadcast } = this.deps;
    for (const u of chunk) this.inflight.add(pairKey(u.id, lang));
    const turnOf = new Map(chunk.map((u) => [u.id, u.turnId]));
    for (const [turnId, utteranceIds] of groupByTurn(chunk.map((u) => u.id), turnOf)) {
      broadcast({ type: 'translation.requested', meetingId, turnId, utteranceIds, sourceLang, targetLang: lang });
    }

    const sent = new Map<UtteranceId, number>();
    let out: Awaited<ReturnType<typeof translateItems>>;
    try {
      // Speaker names as the target language shows them (shared with every other Claude feature).
      const label = promptSpeakers(store.listSpeakers(meetingId), lang).name;
      const items: TranslationItem[] = chunk.map((u) => ({ utterance: u, speaker: label(u.speakerKey) }));
      // Context sentences come with the translation the reader already saw, so wording stays consistent from turn to turn.
      const context = store.listUtterancesBefore(chunk[0]!.id, CONTEXT_SENTENCES).map((u) => {
        const translation = store.getTranslation(u.id, lang)?.text;
        return { speaker: label(u.speakerKey), text: u.text, ...(translation ? { translation } : {}) };
      });
      out = await translateItems({
        llm: this.deps.llm,
        model: this.model,
        sourceLang,
        targetLang: lang,
        items,
        context,
        glossary: this.glossaryFor(meetingId, [...chunk.map((u) => u.text), ...context.map((c) => c.text)]),
        signal,
        onDelta: (item, delta) => {
          onFirstText();
          const id = item.utterance.id;
          const offset = sent.get(id) ?? 0;
          sent.set(id, offset + delta.length);
          broadcast({ type: 'translation.delta', meetingId, turnId: item.utterance.turnId, utteranceId: id, lang, delta, done: false, offset });
        },
        onDone: (item, text) => {
          const id = item.utterance.id;
          try {
            // On disk before the window hears it is complete.
            store.putTranslation({ utteranceId: id, lang, text });
          } catch (err) {
            log.warn('could not store a translation (was the meeting deleted?)', err);
          }
          broadcast({ type: 'translation.delta', meetingId, turnId: item.utterance.turnId, utteranceId: id, lang, delta: '', done: true, offset: sent.get(id) ?? 0, text });
          onSentenceDone?.();
        },
        onReset: (item) => sent.set(item.utterance.id, 0),
      });
    } catch (err) {
      // translateItems reports model failures in its result; this is a bug or a store error.
      log.error('a translation request could not be made', err);
      const failure = new LlmFailure('failed');
      out = { failed: chunk.map((u) => ({ item: { utterance: u, speaker: '' }, error: failure })), requests: 0, first: null, droppedChars: 0 };
    } finally {
      for (const u of chunk) this.inflight.delete(pairKey(u.id, lang));
    }

    // Text before the first sentence marker is thrown away, but the user waited for it. Worth knowing; never the text itself.
    if (out.droppedChars > 80) log.warn(`the model wrote ${out.droppedChars} characters that belong to no sentence before or between the translations`);
    const failedIds = out.failed.map((f) => f.item.utterance.id);
    const error = out.failed[0]?.error ?? null;
    if (error) {
      for (const [turnId, utteranceIds] of groupByTurn(failedIds, turnOf)) {
        broadcast({ type: 'translation.failed', meetingId, turnId, utteranceIds, lang, error: error.toLlmError() });
      }
    }
    return { failed: failedIds, error, requests: out.requests, first: out.first };
  }

  /** The meeting's and the global glossary entries that occur in these sentences. */
  private glossaryFor(meetingId: MeetingId, texts: readonly string[]): { term: string; note: string }[] {
    // Through the one path every feature uses. No meeting wording here: translation keeps its own consistency context
    // (the sentences before, with the translations the reader saw), and its first text has one second.
    return promptTerms(this.deps.store, { meetingId, about: { texts, limit: MAX_GLOSSARY_ENTRIES } }).glossary;
  }

  /* -------------------------------------------------------- translate all */

  private async runBatch(meetingId: MeetingId, batch: Batch, packs: UntranslatedUtterance[][]): Promise<void> {
    const { lang } = batch;
    const signal = batch.abort.signal;
    const measure: Measure = {
      at: this.now(),
      t0: this.clock(),
      reason: 'batch',
      sourceLang: packs[0]![0]!.sourceLang,
      targetLang: lang,
      sentences: batch.total,
      chars: packs.flat().reduce((sum, u) => sum + u.text.length, 0),
      firstTextAt: null,
      queuedMs: 0,
      requests: 0,
      llm: null,
    };
    let next = 0;
    const worker = async (): Promise<void> => {
      while (!signal.aborted && next < packs.length) {
        // A click may have translated part of a pack since it was made.
        const pack = packs[next++]!.filter((u) => !this.inflight.has(pairKey(u.id, lang)) && !this.deps.store.getTranslation(u.id, lang));
        if (pack.length === 0) continue;
        const queuedAt = this.clock();
        const release = await this.semaphore.acquire(PRIORITY.batch, signal);
        measure.queuedMs += this.clock() - queuedAt;
        let result: ChunkResult;
        try {
          result = await this.runChunk(
            meetingId,
            pack,
            pack[0]!.sourceLang,
            lang,
            signal,
            () => (measure.firstTextAt ??= this.clock()),
            () => {
              batch.done++;
              this.progress(meetingId, batch, 'running', true);
            },
          );
        } finally {
          release();
        }
        measure.requests += result.requests;
        measure.llm ??= result.first?.detail ?? null;
        // A turn switches to its translation once nothing of it is missing.
        const touched = [...new Set(pack.map((u) => u.turnId))];
        this.showTranslated(meetingId, touched.filter((turnId) => this.deps.store.listUntranslatedInMeeting(meetingId, lang, turnId).length === 0));
        if (result.error && result.error.code !== 'aborted') {
          batch.failed += result.failed.length;
          batch.error = result.error.toLlmError();
          if (FATAL.has(result.error.code)) {
            batch.fatal = true;
            batch.abort.abort();
          }
        }
        this.progress(meetingId, batch, 'running', true);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(this.deps.batchWorkers ?? TRANSLATE_ALL_WORKERS, packs.length) }, worker));
    } catch (err) {
      if (!signal.aborted) {
        log.error('"Translate all" stopped unexpectedly', err);
        batch.fatal = true;
        batch.error ??= new LlmFailure('failed').toLlmError();
      }
    } finally {
      this.batches.delete(meetingId);
      const state = batch.fatal ? 'failed' : signal.aborted ? 'cancelled' : 'done';
      this.progress(meetingId, batch, state);
      this.record(measure, state === 'done' ? 'ok' : state === 'cancelled' ? 'cancelled' : (batch.error?.code ?? 'failed'), false);
    }
  }

  private showTranslated(meetingId: MeetingId, turnIds: TurnId[]): void {
    if (turnIds.length === 0) return;
    try {
      this.deps.store.setTurnsDisplayLang(turnIds, 'preferred');
    } catch (err) {
      log.warn('could not store the view of translated turns', err);
    }
    this.deps.broadcast({ type: 'turn.displayLang', meetingId, turnIds, displayLang: 'preferred' });
  }

  private progress(meetingId: MeetingId, batch: Batch, state: TranslationProgressEvent['state'], throttled = false): void {
    const at = this.clock();
    if (throttled && at - batch.lastProgressAt < PROGRESS_EVERY_MS) return;
    batch.lastProgressAt = at;
    this.deps.broadcast({
      type: 'translation.progress',
      meetingId,
      lang: batch.lang,
      state,
      done: batch.done,
      total: batch.total,
      failed: batch.failed,
      ...(batch.error ? { error: batch.error } : {}),
    });
  }

  /* -------------------------------------------------------------- latency */

  private record(measure: Measure, outcome: LatencyEntry['outcome'], cached: boolean): void {
    const end = this.clock();
    this.deps.latency.record({
      at: measure.at,
      reason: measure.reason,
      backend: this.deps.llm.backend,
      model: this.model,
      sourceLang: measure.sourceLang,
      targetLang: measure.targetLang,
      sentences: measure.sentences,
      chars: measure.chars,
      cached,
      firstTextMs: cached ? 0 : measure.firstTextAt === null ? null : round(measure.firstTextAt - measure.t0),
      completeMs: cached ? 0 : outcome === 'ok' ? round(end - measure.t0) : null,
      outcome,
      queuedMs: round(measure.queuedMs),
      requests: measure.requests,
      llm: measure.llm ?? {},
    });
  }
}

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

function pairKey(utteranceId: UtteranceId, lang: LangCode): string {
  return `${utteranceId}\n${lang.toLowerCase()}`;
}

function groupByTurn(ids: readonly UtteranceId[], turnOf: ReadonlyMap<UtteranceId, TurnId>): Map<TurnId, UtteranceId[]> {
  const groups = new Map<TurnId, UtteranceId[]>();
  for (const id of ids) {
    const turnId = turnOf.get(id)!;
    groups.set(turnId, [...(groups.get(turnId) ?? []), id]);
  }
  return groups;
}

/** The first sentences of `todo` that fit one request. Always at least one. */
export function takeChunk(todo: readonly UntranslatedUtterance[]): UntranslatedUtterance[] {
  const chunk: UntranslatedUtterance[] = [];
  let chars = 0;
  for (const u of todo) {
    if (chunk.length > 0 && (chunk.length >= MAX_SENTENCES_PER_REQUEST || chars + u.text.length > MAX_CHARS_PER_REQUEST || !sameLang(u.sourceLang, chunk[0]!.sourceLang))) break;
    chunk.push(u);
    chars += u.text.length;
  }
  return chunk;
}

/** Splits a meeting's untranslated sentences, in order, into requests ("Translate all" runs in batches). */
export function packSentences(todo: readonly UntranslatedUtterance[]): UntranslatedUtterance[][] {
  const packs: UntranslatedUtterance[][] = [];
  let rest = todo;
  while (rest.length > 0) {
    const chunk = takeChunk(rest);
    packs.push(chunk);
    rest = rest.slice(chunk.length);
  }
  return packs;
}
