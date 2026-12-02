/**
 * Meeting notes (PRD 6.4, TECH_DESIGN 3.6): written by Claude from the saved
 * transcript, the stored key points if there are any, and the bookmarks;
 * streamed to the windows while they are written; stored per (meeting, language).
 *
 * Nothing here logs transcript or notes text: the log gets sizes and times only.
 */
import { NOTES_MODEL, type AfterMeetingUiEvent, type NotesEntry, type NotesView } from '@shared/afterMeeting';
import type { MeetingDetail, MeetingId, SessionMode } from '@shared/domain';
import { sameLang, type LangCode } from '@shared/lang';
import type { Settings } from '@shared/settings';
import { toLlmFailure, type LlmClient, type LlmResult } from '../llm/types';
import { createLogger } from '../log';
import type { Store } from '../store';
import { renderNotes } from './citations';
import {
  CHUNK_CONCURRENCY,
  CHUNK_TOKENS,
  mergeUserMessage,
  notesSystemPrompt,
  notesUserMessage,
  NOTES_MAX_OUTPUT_TOKENS,
  PART_MAX_OUTPUT_TOKENS,
  partSystemPrompt,
  partUserMessage,
  SINGLE_REQUEST_TOKENS,
  type NotesContext,
} from './prompt';
import { promptTerms, termsBlock } from '../llm/promptContext';
import { bookmarkLines, chunkTurns, dominantLang, keyPointLines, numberTranscript, speakerNames } from './transcript';

const log = createLogger('notes');

/** How often a window is told about new text while the notes stream in. */
const PROGRESS_INTERVAL_MS = 120;

export type NotesRunStats = {
  meetingId: MeetingId;
  lang: LangCode;
  backend: string;
  model: string;
  sentences: number;
  /** Estimated tokens of the transcript sent. */
  transcriptTokens: number;
  requests: number;
  firstTextMs: number | null;
  totalMs: number;
  outputChars: number;
  /** Tokens as the backend reported them for the last (or only) request; null when it does not say. */
  inputTokens: number | null;
  outputTokens: number | null;
  ok: boolean;
};

export type NotesServiceDeps = {
  store: Pick<Store, 'getMeetingDetail' | 'listKeyPoints' | 'listBookmarks' | 'listNotes' | 'putNotes' | 'listGlossary' | 'listMeetingGlossary'>;
  llm: LlmClient;
  broadcast: (event: AfterMeetingUiEvent) => void;
  getSettings: () => Pick<Settings, 'preferredLang' | 'autoNotes' | 'notesAlsoInMeetingLang'>;
  now?: () => number;
  /** Called with the numbers of each finished run (the latency report, tests). */
  onRun?: (stats: NotesRunStats) => void;
};

type Run = { abort: AbortController; entry: NotesEntry };

const key = (meetingId: MeetingId, lang: LangCode): string => `${meetingId}\u0000${lang.toLowerCase()}`;

export class NotesService {
  private readonly runs = new Map<string, Run>();
  /** The last run that failed, per meeting and language, so a window opened later still sees why. */
  private readonly failures = new Map<string, NotesEntry>();

  constructor(private readonly deps: NotesServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Stored notes in every language, with runs in progress and recent failures on top. */
  view(meetingId: MeetingId): NotesView {
    const entries = new Map<string, NotesEntry>();
    for (const notes of this.deps.store.listNotes(meetingId)) {
      entries.set(notes.lang.toLowerCase(), { lang: notes.lang, state: 'done', markdown: notes.markdown, updatedAt: notes.updatedAt });
    }
    for (const source of [this.failures, this.runs]) {
      for (const [k, value] of source) {
        if (!k.startsWith(`${meetingId}\u0000`)) continue;
        const entry = 'entry' in value ? value.entry : value;
        entries.set(entry.lang.toLowerCase(), entry);
      }
    }
    return { meetingId, entries: [...entries.values()].sort((a, b) => a.lang.localeCompare(b.lang)) };
  }

  isGenerating(meetingId: MeetingId, lang: LangCode): boolean {
    return this.runs.has(key(meetingId, lang));
  }

  /**
   * Starts writing the notes and returns once the run is under way; text and
   * the outcome arrive as `notes.progress`. A second request for the same
   * meeting and language while one is running is ignored.
   * Throws (a sentence for the user) when there is nothing to write notes from.
   */
  generate(meetingId: MeetingId, lang: LangCode): Promise<void> {
    if (this.runs.has(key(meetingId, lang))) return Promise.resolve();
    const detail = this.deps.store.getMeetingDetail(meetingId);
    if (!detail) throw new Error('Unknown meeting.');
    if (!detail.turns.some((turn) => turn.utterances.length > 0)) throw new Error('Nothing was captioned in this meeting, so there is nothing to write notes from.');

    const previous = this.deps.store.listNotes(meetingId).find((n) => sameLang(n.lang, lang));
    const run: Run = { abort: new AbortController(), entry: { lang, state: 'generating', markdown: '', updatedAt: previous?.updatedAt ?? null } };
    this.runs.set(key(meetingId, lang), run);
    this.failures.delete(key(meetingId, lang));
    this.emit(meetingId, run.entry);
    // Not awaited: the command answers at once, the windows follow the events.
    void this.write(meetingId, lang, detail, run).catch((err: unknown) => log.error('notes run ended unexpectedly', err));
    return Promise.resolve();
  }

  /** Stops a run. Notes stored before it stay as they were. */
  cancel(meetingId: MeetingId, lang: LangCode): void {
    this.runs.get(key(meetingId, lang))?.abort.abort();
  }

  /** The meeting is being deleted. */
  cancelMeeting(meetingId: MeetingId): void {
    for (const [k, run] of this.runs) if (k.startsWith(`${meetingId}\u0000`)) run.abort.abort();
    for (const k of [...this.failures.keys()]) if (k.startsWith(`${meetingId}\u0000`)) this.failures.delete(k);
  }

  /** The languages notes are written in for a meeting: "my language", and the meeting's own if the user asked for both. */
  languagesFor(detail: Pick<MeetingDetail, 'turns'>): LangCode[] {
    const settings = this.deps.getSettings();
    const langs = [settings.preferredLang];
    const spoken = dominantLang(detail);
    if (settings.notesAlsoInMeetingLang && spoken && !sameLang(spoken, settings.preferredLang)) langs.push(spoken);
    return langs;
  }

  /**
   * A session ended. With "write notes automatically" on, a live meeting that
   * has captions gets its notes; a replay never does (it would spend the
   * user's plan on a sample log every time one is played).
   */
  onSessionEnded(meetingId: MeetingId, mode: SessionMode | null): void {
    if (mode !== 'live' || !this.deps.getSettings().autoNotes) return;
    const detail = this.deps.store.getMeetingDetail(meetingId);
    if (!detail || !detail.turns.some((turn) => turn.utterances.length > 0)) return;
    for (const lang of this.languagesFor(detail)) {
      try {
        void this.generate(meetingId, lang);
      } catch (err) {
        log.warn('could not start the notes for the meeting that just ended', err);
      }
    }
  }

  dispose(): void {
    for (const run of this.runs.values()) run.abort.abort();
  }

  private emit(meetingId: MeetingId, entry: NotesEntry): void {
    this.deps.broadcast({ type: 'notes.progress', meetingId, entry: { ...entry } });
  }

  private context(detail: MeetingDetail, lang: LangCode, numbered: ReturnType<typeof numberTranscript>): NotesContext {
    const { meeting } = detail;
    const names = speakerNames(detail.speakers, lang);
    const self = detail.speakers.find((s) => s.isSelf);
    const spoken = [...new Set(detail.turns.filter((t) => t.utterances.length > 0).map((t) => names.get(t.speakerKey) ?? t.speakerKey))];
    // The stored key points (M3-H writes them): in the notes' language if there are any, otherwise the most recent.
    const all = this.deps.store.listKeyPoints(meeting.id);
    const stored = all.find((record) => sameLang(record.lang, lang)) ?? all[0] ?? null;
    const end = meeting.endedAt ?? this.now();
    const minutes = Math.max(1, Math.round((end - meeting.startedAt) / 60_000));
    return {
      title: meeting.title,
      startedAt: new Date(meeting.startedAt).toISOString().slice(0, 16).replace('T', ' '),
      duration: `${minutes} min`,
      speakers: spoken,
      // Only an unnamed own voice: once the user gave it a name, that name is what the notes should say.
      reader: self && !self.displayName && spoken.includes(names.get(self.speakerKey) ?? '') ? names.get(self.speakerKey)! : null,
      // M4, the one path for terms. No meeting wording: the notes are written from the key points, which are that wording.
      glossary: termsBlock(promptTerms(this.deps.store, { meetingId: meeting.id })),
      keyPoints: stored ? keyPointLines(stored.state, names) : [],
      bookmarks: bookmarkLines(this.deps.store.listBookmarks(meeting.id), detail, numbered),
    };
  }

  private async write(meetingId: MeetingId, lang: LangCode, detail: MeetingDetail, run: Run): Promise<void> {
    const started = this.now();
    const numbered = numberTranscript(detail, lang);
    const context = this.context(detail, lang, numbered);
    const { llm } = this.deps;
    const signal = run.abort.signal;
    let requests = 0;
    let firstTextMs: number | null = null;
    let last: LlmResult | null = null;
    let lastSent = 0;
    let raw = '';

    const publish = (force: boolean): void => {
      const at = this.now();
      if (!force && at - lastSent < PROGRESS_INTERVAL_MS) return;
      lastSent = at;
      run.entry = { ...run.entry, markdown: renderNotes(raw, numbered.refs, true) };
      this.emit(meetingId, run.entry);
    };

    try {
      let system = notesSystemPrompt(lang);
      let user: string;
      if (numbered.tokens <= SINGLE_REQUEST_TOKENS) {
        user = notesUserMessage(context, numbered.turns.map((t) => t.text).join('\n'));
      } else {
        // A very long meeting: condense it part by part first (see prompt.ts for the budget).
        const parts = chunkTurns(numbered.turns, CHUNK_TOKENS);
        const partNotes = new Array<string>(parts.length).fill('');
        let next = 0;
        const worker = async (): Promise<void> => {
          for (let i = next++; i < parts.length; i = next++) {
            requests++;
            const result = await llm.stream({
              system: partSystemPrompt(lang),
              messages: [{ role: 'user', content: partUserMessage(context, parts[i]!.map((t) => t.text).join('\n'), i + 1, parts.length) }],
              model: NOTES_MODEL,
              maxTokens: PART_MAX_OUTPUT_TOKENS,
              reasoning: 'none',
              signal,
            }).result;
            partNotes[i] = result.text;
          }
        };
        await Promise.all(Array.from({ length: Math.min(CHUNK_CONCURRENCY, parts.length) }, worker));
        system = notesSystemPrompt(lang);
        user = mergeUserMessage(context, partNotes);
      }

      requests++;
      const stream = llm.stream({ system, messages: [{ role: 'user', content: user }], model: NOTES_MODEL, maxTokens: NOTES_MAX_OUTPUT_TOKENS, reasoning: 'none', signal });
      for await (const delta of stream) {
        if (firstTextMs === null) firstTextMs = this.now() - started;
        raw += delta;
        publish(false);
      }
      last = await stream.result;
      const markdown = renderNotes(raw, numbered.refs, false);
      if (markdown === '') throw new Error('Claude answered with no text.');

      const updatedAt = this.now();
      this.deps.store.putNotes({ meetingId, lang, markdown }, updatedAt);
      run.entry = { lang, state: 'done', markdown, updatedAt };
      this.runs.delete(key(meetingId, lang));
      this.emit(meetingId, run.entry);
      this.report({ meetingId, lang, numbered, requests, firstTextMs, started, outputChars: markdown.length, last, ok: true });
    } catch (err) {
      const failure = toLlmFailure(err);
      this.runs.delete(key(meetingId, lang));
      // What was stored before stays; the window shows it again, with the reason on top unless the user cancelled.
      const stored = this.deps.store.listNotes(meetingId).find((n) => sameLang(n.lang, lang));
      if (failure.code === 'aborted') {
        this.emit(meetingId, stored ? { lang, state: 'done', markdown: stored.markdown, updatedAt: stored.updatedAt } : { lang, state: 'failed', markdown: '', updatedAt: null, error: failure.toLlmError() });
      } else {
        const entry: NotesEntry = { lang, state: 'failed', markdown: stored?.markdown ?? '', updatedAt: stored?.updatedAt ?? null, error: failure.toLlmError() };
        this.failures.set(key(meetingId, lang), entry);
        this.emit(meetingId, entry);
      }
      this.report({ meetingId, lang, numbered, requests, firstTextMs, started, outputChars: raw.length, last, ok: false });
    }
  }

  private report(run: {
    meetingId: MeetingId;
    lang: LangCode;
    numbered: ReturnType<typeof numberTranscript>;
    requests: number;
    firstTextMs: number | null;
    started: number;
    outputChars: number;
    last: LlmResult | null;
    ok: boolean;
  }): void {
    const number = (value: unknown): number | null => (typeof value === 'number' ? value : null);
    const stats: NotesRunStats = {
      meetingId: run.meetingId,
      lang: run.lang,
      backend: this.deps.llm.backend,
      model: NOTES_MODEL,
      sentences: run.numbered.sentences,
      transcriptTokens: run.numbered.tokens,
      requests: run.requests,
      firstTextMs: run.firstTextMs === null ? null : Math.round(run.firstTextMs),
      totalMs: Math.round(this.now() - run.started),
      outputChars: run.outputChars,
      inputTokens: number(run.last?.detail.inputTokens),
      outputTokens: number(run.last?.detail.outputTokens),
      ok: run.ok,
    };
    // Sizes and times only; never text.
    log.info(
      `notes ${stats.ok ? 'written' : 'failed'}: ${stats.backend} ${stats.model} lang=${stats.lang} sentences=${stats.sentences} transcript~${stats.transcriptTokens}tok requests=${stats.requests} first=${stats.firstTextMs ?? '-'}ms total=${stats.totalMs}ms out=${stats.outputChars}chars in=${stats.inputTokens ?? '-'}tok out=${stats.outputTokens ?? '-'}tok`,
    );
    this.deps.onRun?.(stats);
  }
}
