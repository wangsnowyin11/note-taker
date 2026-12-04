/**
 * M3 assistant (TECH_DESIGN 3.6): Explain and Ask, on demand, through the
 * same `LlmClient` as translation.
 *
 *  - Explain: a sentence, or a phrase selected in it, with the conversation
 *    around it and matching glossary terms. Small fast model, no thinking.
 *    Stored per (utterance, selection, language): opening it again needs no model.
 *  - Ask: a question about the meeting, answered from the numbered transcript
 *    with citations of those numbers, which are mapped back to sentences.
 *    Stored per meeting when complete.
 *
 * Nothing here logs meeting text, questions or answers.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AskEntry, AskRequest, ExplainRequest, ExplainStarted } from '@shared/assistant';
import type { KeyPointsState, MeetingId } from '@shared/domain';
import { promptSpeakers, promptTerms, readerLine, type PromptSpeakers } from '../llm/promptContext';
import { StreamingPunctuation, usesFullWidthPunctuation } from '../translation/punctuation';
import type { AppEvent } from '@shared/events';
import { readKeyPoints } from '../insights/keyPointsState';
import { LlmFailure, toLlmFailure, type LlmClient } from '../llm/types';
import { createLogger } from '../log';
import type { Store } from '../store';
import { AskAnswerStream, resolveCitations } from './askAnswer';
import {
  ASK_MODEL,
  askSystemPrompt,
  askUserMessage,
  EXPLAIN_CONTEXT_AFTER,
  EXPLAIN_CONTEXT_BEFORE,
  EXPLAIN_MODEL,
  explainSystemPrompt,
  explainUserMessage,
  fitTranscript,
  type TranscriptLine,
} from './prompts';

const log = createLogger('assistant');

export const ASSISTANT_LATENCY_FILE = 'assistant-latency.jsonl';

/** One line per Explain or Ask request: numbers and codes only. */
export type AssistantLatencyEntry = {
  at: number;
  kind: 'explain' | 'ask';
  backend: string;
  model: string;
  targetLang: string;
  /** Explain: served from the store. */
  cached: boolean;
  /** Characters sent to the model (context and transcript). */
  inputChars: number;
  outputChars: number;
  firstTextMs: number | null;
  completeMs: number | null;
  outcome: string;
  /** Ask: lines of the meeting left out for the budget. */
  omittedLines?: number;
  llm: Record<string, number | boolean | string | null>;
};

export type AssistantServiceDeps = {
  store: Store;
  llm: LlmClient;
  broadcast: (event: AppEvent) => void;
  /** Where latency lines go; null: app log only. */
  latencyFile?: string | null;
  now?: () => number;
  clock?: () => number;
};

export class AssistantService {
  private readonly running = new Map<string, AbortController>();
  private readonly settled = new Set<Promise<void>>();
  private writes: Promise<void> = Promise.resolve();
  readonly latency: AssistantLatencyEntry[] = [];
  private readonly now: () => number;
  private readonly clock: () => number;

  constructor(private readonly deps: AssistantServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.clock = deps.clock ?? (() => performance.now());
  }

  /** `assistant.explain`. Resolves at once: with the stored text, or after starting the request. */
  explain(req: ExplainRequest): ExplainStarted {
    const { store } = this.deps;
    const sentence = store.getUtteranceInfo(req.utteranceId);
    if (!sentence || sentence.meetingId !== req.meetingId) throw new Error('Unknown sentence.');
    const selection = (req.selection ?? '').trim();
    const cached = store.getExplanation(req.utteranceId, selection, req.targetLang);
    if (cached !== null) {
      this.record({ kind: 'explain', model: EXPLAIN_MODEL, targetLang: req.targetLang, cached: true, inputChars: 0, outputChars: cached.length, firstTextMs: 0, completeMs: 0, outcome: 'ok', llm: {} });
      return { cached };
    }

    const transcript = store.listTranscript(req.meetingId);
    const at = transcript.findIndex((u) => u.id === req.utteranceId);
    const speakers = this.speakers(req.meetingId, req.targetLang);
    const labels = speakers.name;
    const around = transcript.slice(Math.max(0, at - EXPLAIN_CONTEXT_BEFORE), at + 1 + EXPLAIN_CONTEXT_AFTER);
    const context = around.map((u) => ({ speaker: labels(u.speakerKey), text: u.text, target: u.id === req.utteranceId }));
    // One path for terms: the user's glossary where it occurs in these sentences, then how this meeting's key points
    // and stored translations already worded what is being explained (the glossary wins where both name a term).
    const terms = promptTerms(store, {
      meetingId: req.meetingId,
      about: { texts: [...around.map((u) => u.text), selection], limit: 30 },
      wording: { lang: req.targetLang, focus: [sentence.text, selection] },
    });
    // M4-D-08: who the reader is (the "This is me" speaker, or the microphone Online), from the shared helper, as Ask, catch-up and notes get it.
    const user = explainUserMessage({
      context,
      terms,
      sentence: sentence.text,
      selection,
      reader: readerLine(speakers),
      saidByReader: speakers.readerKey !== null && transcript[at]?.speakerKey === speakers.readerKey,
    });

    this.run(req.requestId, req.meetingId, 'explain', req.targetLang, EXPLAIN_MODEL, user.length, async (signal, emit) => {
      const stream = this.deps.llm.stream({
        system: explainSystemPrompt(req.targetLang),
        messages: [{ role: 'user', content: user }],
        model: EXPLAIN_MODEL,
        maxTokens: 400,
        reasoning: 'none',
        signal,
      });
      // M4-D-08: an explanation in Chinese or Japanese is shown with that language's punctuation and quotation
      // marks whatever the model wrote, as it streams (what was shown is never taken back).
      const tidy = explanationTidier(req.targetLang);
      let offset = 0;
      const send = (piece: string): void => {
        if (piece === '') return;
        emit();
        this.deps.broadcast({ type: 'explain.delta', meetingId: req.meetingId, requestId: req.requestId, delta: piece, offset, done: false });
        offset += piece.length;
      };
      let started = false;
      for await (const delta of stream) {
        const raw = started ? delta : delta.replace(/^\s+/, '');
        if (raw === '') continue;
        started = true;
        send(tidy.push(raw));
      }
      const result = await stream.result;
      send(tidy.finish());
      const text = tidy.text.trim();
      if (text === '') throw new LlmFailure('bad-output', 'Claude returned no explanation. Try again.');
      try {
        store.putExplanation({ utteranceId: req.utteranceId, selection, lang: req.targetLang, text, createdAt: this.now() });
      } catch (err) {
        log.warn('could not store an explanation (was the meeting deleted?)', err);
      }
      this.deps.broadcast({ type: 'explain.delta', meetingId: req.meetingId, requestId: req.requestId, delta: '', offset, done: true, text });
      return { outputChars: text.length, llm: result.detail };
    });
    return { cached: null };
  }

  /** `assistant.ask`. The answer streams as `ask.delta`; the stored entry comes with the last one. */
  ask(req: AskRequest): void {
    const { store } = this.deps;
    if (!store.getMeeting(req.meetingId)) throw new Error('Unknown meeting.');
    const transcript = store.listTranscript(req.meetingId);
    if (transcript.length === 0) throw new Error('Nothing has been captioned in this meeting yet.');
    const speakers = this.speakers(req.meetingId, req.targetLang);
    const labels = speakers.name;
    const all: TranscriptLine[] = transcript.map((u, i) => ({ n: i + 1, speaker: labels(u.speakerKey), text: u.text }));
    const byNumber = new Map(transcript.map((u, i) => [i + 1, { utteranceId: u.id, turnId: u.turnId }]));
    const fitted = fitTranscript(all);
    const keyPoints = this.keyPointsText(req.meetingId, req.targetLang, labels);
    const user = askUserMessage({
      question: req.question,
      lines: fitted.lines,
      omitted: fitted.omitted,
      keyPoints,
      reader: readerLine(speakers),
      // The glossary, and the meeting's wording for what the question names (it helps when the question uses the meeting's words).
      terms: promptTerms(store, { meetingId: req.meetingId, wording: { lang: req.targetLang, focus: [req.question] } }),
    });

    this.run(
      req.requestId,
      req.meetingId,
      'ask',
      req.targetLang,
      ASK_MODEL,
      user.length,
      async (signal, emit) => {
        const stream = this.deps.llm.stream({
          system: askSystemPrompt(req.targetLang),
          messages: [{ role: 'user', content: user }],
          model: ASK_MODEL,
          maxTokens: 1500,
          // This model cannot have its thinking switched off; low effort keeps the first text quick.
          reasoning: 'default',
          effort: 'low',
          signal,
        });
        const answer = new AskAnswerStream();
        let offset = 0;
        for await (const delta of stream) {
          const piece = answer.push(delta);
          if (piece === '') continue;
          emit();
          this.deps.broadcast({ type: 'ask.delta', meetingId: req.meetingId, requestId: req.requestId, delta: piece, offset, done: false });
          offset += piece.length;
        }
        const result = await stream.result;
        const text = answer.finish();
        if (text === '') throw new LlmFailure('bad-output', 'Claude returned no answer. Try again.');
        const entry: AskEntry = {
          id: req.requestId,
          meetingId: req.meetingId,
          question: req.question,
          lang: req.targetLang,
          answer: text,
          // A "not in the meeting" answer cites nothing, whatever the text contains.
          citations: answer.notInMeeting ? [] : resolveCitations(text, byNumber),
          notInMeeting: answer.notInMeeting,
          createdAt: this.now(),
        };
        try {
          store.addAsk(entry);
        } catch (err) {
          log.warn('could not store an answer (was the meeting deleted?)', err);
        }
        this.deps.broadcast({ type: 'ask.delta', meetingId: req.meetingId, requestId: req.requestId, delta: '', offset, done: true, entry });
        return { outputChars: text.length, llm: result.detail };
      },
      fitted.omitted,
    );
  }

  /** `assistant.cancel`. */
  cancel(requestId: string): void {
    this.running.get(requestId)?.abort();
  }

  dispose(): void {
    for (const controller of this.running.values()) controller.abort();
  }

  /** Resolves when no request is running and every latency line is written (tests). */
  async idle(): Promise<void> {
    while (this.settled.size > 0) await Promise.allSettled([...this.settled]);
    await this.writes;
  }

  private run(
    requestId: string,
    meetingId: MeetingId,
    kind: 'explain' | 'ask',
    targetLang: string,
    model: string,
    inputChars: number,
    work: (signal: AbortSignal, onText: () => void) => Promise<{ outputChars: number; llm: AssistantLatencyEntry['llm'] }>,
    omittedLines?: number,
  ): void {
    this.running.get(requestId)?.abort(); // the same id asked again replaces the earlier request
    const controller = new AbortController();
    this.running.set(requestId, controller);
    const t0 = this.clock();
    let firstTextMs: number | null = null;
    const task = work(controller.signal, () => (firstTextMs ??= this.clock() - t0))
      .then(
        (done) => this.record({ kind, model, targetLang, cached: false, inputChars, outputChars: done.outputChars, firstTextMs, completeMs: this.clock() - t0, outcome: 'ok', omittedLines, llm: done.llm }),
        (err: unknown) => {
          const failure = toLlmFailure(err);
          if (failure.code === 'failed' && !(err instanceof LlmFailure)) log.error(`${kind} failed unexpectedly`, err);
          this.deps.broadcast({ type: 'assistant.failed', meetingId, requestId, kind, error: failure.toLlmError() });
          this.record({ kind, model, targetLang, cached: false, inputChars, outputChars: 0, firstTextMs, completeMs: null, outcome: failure.code === 'aborted' ? 'cancelled' : failure.code, omittedLines, llm: {} });
        },
      )
      .finally(() => {
        if (this.running.get(requestId) === controller) this.running.delete(requestId);
        this.settled.delete(task);
      });
    this.settled.add(task);
  }

  /** Speaker names as the answer's language shows them (shared with every other Claude feature). */
  private speakers(meetingId: MeetingId, lang: string): PromptSpeakers {
    return promptSpeakers(this.deps.store.listSpeakers(meetingId), lang);
  }

  /** The stored key-points state (written by the summariser, when there is one) as plain lines, read with the summariser's own reader. */
  private keyPointsText(meetingId: MeetingId, lang: string, label: (speakerKey: string) => string): string | null {
    // The summariser's state (workstream H), in the answer's language when there is one, else whichever exists.
    const record = this.deps.store.getKeyPoints(meetingId, lang) ?? this.deps.store.listKeyPoints(meetingId)[0] ?? null;
    const state: KeyPointsState | null = record ? readKeyPoints(record.state) : null;
    if (!state) return null;
    const lines: string[] = [];
    for (const [speakerKey, value] of Object.entries(state.speakers ?? {})) for (const point of value.points ?? []) lines.push(`${label(speakerKey)}: ${point.text}`);
    for (const decision of state.decisions ?? []) lines.push(`Decision: ${decision.text}`);
    for (const item of state.actionItems ?? []) lines.push(`Action${item.owner ? ` (${label(item.owner)})` : ''}: ${item.text}${item.due ? ` (due ${item.due})` : ''}`);
    return lines.length > 0 ? lines.join('\n') : null;
  }

  private record(partial: Omit<AssistantLatencyEntry, 'at' | 'backend' | 'firstTextMs' | 'completeMs'> & { firstTextMs: number | null; completeMs: number | null }): void {
    const round = (v: number | null): number | null => (v === null ? null : Math.round(v * 10) / 10);
    const entry: AssistantLatencyEntry = { at: this.now(), backend: this.deps.llm.backend, ...partial, firstTextMs: round(partial.firstTextMs), completeMs: round(partial.completeMs) };
    this.latency.push(entry);
    if (this.latency.length > 500) this.latency.shift();
    const ms = (v: number | null): string => (v === null ? '-' : `${Math.round(v)} ms`);
    log.info(`${entry.kind} ${entry.backend} ${entry.model} -> ${entry.targetLang}: first text ${ms(entry.firstTextMs)}, complete ${ms(entry.completeMs)}${entry.cached ? ' (stored)' : ''} [${entry.outcome}]`);
    const file = this.deps.latencyFile;
    if (!file) return;
    this.writes = this.writes
      .then(async () => {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, `${JSON.stringify(entry)}\n`);
      })
      .catch((err: unknown) => log.warn('could not write the assistant latency file', err));
  }
}

/* ---- M4-D-08: punctuation of explanations ---- */

/**
 * Explanation text as it is shown. For a language written with full-width punctuation: the shared
 * conservative normaliser (a half-width `, ; : ? ! .` that punctuates text in that script), and
 * straight double quotes turned into the pair “ ” in the order they open and close. Any other
 * language passes through unchanged. Streaming-safe: the pieces returned add up to `text`.
 */
export function explanationTidier(lang: string): { push(delta: string): string; finish(): string; readonly text: string } {
  if (!usesFullWidthPunctuation(lang)) {
    let text = '';
    return {
      push: (delta) => ((text += delta), delta),
      finish: () => '',
      get text() {
        return text;
      },
    };
  }
  const punctuation = new StreamingPunctuation();
  let open = false;
  const quotes = (delta: string): string =>
    delta.replace(/"/g, () => {
      open = !open;
      return open ? '“' : '”';
    });
  return {
    push: (delta) => punctuation.push(quotes(delta)),
    finish: () => punctuation.finish(),
    get text() {
      return punctuation.text;
    },
  };
}
