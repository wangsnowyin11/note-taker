/**
 * Local store: SQLite through Node's built-in `node:sqlite` (no native module
 * to rebuild for Electron). Synchronous by design: every call is a few
 * microseconds to milliseconds on a local file, and utterances must be on disk
 * before the event that announces them is sent.
 *
 * Main process only. The renderer reaches this data through IPC commands.
 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  Bookmark,
  DisplayLang,
  GlossaryEntry,
  KeyPointsState,
  Meeting,
  MeetingDetail,
  MeetingId,
  MeetingNotes,
  Scenario,
  Speaker,
  SpeakerKey,
  Translation,
  Turn,
  TurnId,
  TurnWithUtterances,
  Utterance,
  UtteranceId,
  SessionMode,
} from '@shared/domain';
import type { StoredBookmark } from '@shared/afterMeeting';
import { sameLang, type LangCode, type SourceLangSetting } from '@shared/lang';
import type { AskEntry } from '@shared/assistant'; // M3 assistant
import { MIGRATIONS } from './migrations';

type Row = Record<string, unknown>;

export type NewMeeting = {
  id?: MeetingId;
  title: string;
  scenario: Scenario;
  startedAt: number;
  sourceLang: SourceLangSetting;
  preferredLang: LangCode;
  audioDir?: string | null;
  /** How the meeting is produced. Recorded since M3. */
  mode?: SessionMode;
};

export type SearchOptions = {
  /** Restrict to one meeting. */
  meetingId?: MeetingId;
  /** Restrict translation hits to one language (utterance hits are unaffected). */
  translationLang?: LangCode;
  /** Default 50. */
  limit?: number;
};

export type SearchHit = {
  /** Whether the match is in the original text or in a stored translation. */
  kind: 'utterance' | 'translation';
  meetingId: MeetingId;
  turnId: TurnId;
  utteranceId: UtteranceId;
  /** Language of `text`: the turn's source language, or the translation's language. */
  lang: LangCode;
  text: string;
  startMs: number;
};

/** A sentence waiting for translation, with its turn's speaker and language. */
/** A sentence found by `searchMeetings`, with who said it. */
export type MeetingSearchHit = SearchHit & { speakerKey: SpeakerKey };
export type MeetingSearchResult = {
  groups: { meeting: Meeting; titleMatch: boolean; hits: MeetingSearchHit[]; totalHits: number; speakers: Map<SpeakerKey, Speaker> }[];
  truncated: boolean;
};

export type UntranslatedUtterance = Utterance & { speakerKey: SpeakerKey; sourceLang: LangCode };

export type KeyPointsRecord = { meetingId: MeetingId; lang: LangCode; state: KeyPointsState; updatedAt: number };

/** A finalized sentence with its speaker, its language and its place in finalization order (M3-H). */
export type TranscriptLine = Utterance & { position: number; speakerKey: SpeakerKey; sourceLang: LangCode };

const TRIGRAM_MIN_CHARS = 3;

export class Store {
  private readonly db: DatabaseSync;
  private closed = false;

  /** @param path database file, or `:memory:` for tests. */
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA foreign_keys = ON');
    if (path !== ':memory:') {
      // WAL: a crash loses at most the transaction in flight, and reads never block the writer.
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
    }
    this.migrate();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** Number of migrations applied. */
  schemaVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    return row.user_version;
  }

  private migrate(): void {
    const current = this.schemaVersion();
    if (current > MIGRATIONS.length) {
      throw new Error(
        `Database schema version ${current} is newer than this app understands (${MIGRATIONS.length}).`,
      );
    }
    for (let i = current; i < MIGRATIONS.length; i++) {
      this.transaction(() => {
        this.db.exec(MIGRATIONS[i]!);
        this.db.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  }

  /** Runs `fn` atomically. Nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }
  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  private one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  /* ---------------------------------------------------------------- meetings */

  createMeeting(input: NewMeeting): Meeting {
    const meeting: Meeting = {
      id: input.id ?? randomUUID(),
      title: input.title,
      scenario: input.scenario,
      startedAt: input.startedAt,
      endedAt: null,
      sourceLang: input.sourceLang,
      preferredLang: input.preferredLang,
      audioDir: input.audioDir ?? null,
      ...(input.mode ? { mode: input.mode } : {}),
    };
    this.run(
      `INSERT INTO meetings (id, title, scenario, started_at, ended_at, source_lang, preferred_lang, audio_dir, mode)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      meeting.id,
      meeting.title,
      meeting.scenario,
      meeting.startedAt,
      meeting.sourceLang,
      meeting.preferredLang,
      meeting.audioDir,
      input.mode ?? null,
    );
    return meeting;
  }

  endMeeting(id: MeetingId, endedAt: number): void {
    this.run('UPDATE meetings SET ended_at = ? WHERE id = ?', endedAt, id);
  }

  /** False when the meeting does not exist. */
  renameMeeting(id: MeetingId, title: string): boolean {
    return this.run('UPDATE meetings SET title = ? WHERE id = ?', title, id) > 0;
  }

  setMeetingAudioDir(id: MeetingId, audioDir: string | null): void {
    this.run('UPDATE meetings SET audio_dir = ? WHERE id = ?', audioDir, id);
  }

  getMeeting(id: MeetingId): Meeting | null {
    const row = this.one('SELECT * FROM meetings WHERE id = ?', id);
    return row ? toMeeting(row) : null;
  }

  /** Newest first. */
  listMeetings(): Meeting[] {
    return this.all('SELECT * FROM meetings ORDER BY started_at DESC, id').map(toMeeting);
  }

  /**
   * Deletes a meeting and everything that hangs off it (speakers, turns,
   * utterances, translations, key points, notes, bookmarks, search entries).
   * Kept audio files are the caller's job (see SessionController.deleteMeeting).
   * @returns false if the meeting did not exist.
   */
  deleteMeeting(id: MeetingId): boolean {
    return this.transaction(() => this.run('DELETE FROM meetings WHERE id = ?', id) > 0);
  }

  /** Records that the meeting's session was still running at `at` (see `closeDanglingMeetings`). */
  touchMeeting(id: MeetingId, at: number): void {
    this.run('UPDATE meetings SET last_alive_at = ? WHERE id = ? AND ended_at IS NULL', at, id);
  }

  /**
   * Marks meetings left open by a crash as ended. The end time is the latest
   * moment the session is known to have been running: its last heartbeat
   * (`touchMeeting`) or the end of its last utterance, whichever is later.
   * Call once at startup, before any session starts.
   */
  closeDanglingMeetings(): number {
    return this.run(
      `UPDATE meetings SET ended_at = MAX(
         started_at + COALESCE(
           (SELECT MAX(u.end_ms) FROM utterances u JOIN turns t ON t.id = u.turn_id WHERE t.meeting_id = meetings.id), 0),
         COALESCE(last_alive_at, started_at))
       WHERE ended_at IS NULL`,
    );
  }

  getMeetingDetail(id: MeetingId): MeetingDetail | null {
    const meeting = this.getMeeting(id);
    if (!meeting) return null;
    const turns: TurnWithUtterances[] = this.listTurns(id).map((turn) => ({ ...turn, utterances: [] }));
    const byId = new Map(turns.map((turn) => [turn.id, turn]));
    for (const utterance of this.listUtterances(id)) byId.get(utterance.turnId)?.utterances.push(utterance);
    return { meeting, speakers: this.listSpeakers(id), turns, translations: this.listTranslations(id), bookmarks: this.listBookmarks(id) };
  }

  /* ---------------------------------------------------------------- speakers */

  /** Inserts the speaker if new. An existing row (and its user-chosen name) is left untouched. */
  ensureSpeaker(meetingId: MeetingId, speaker: Speaker): void {
    this.run(
      `INSERT INTO speakers (meeting_id, speaker_key, display_name, is_self, ordinal)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (meeting_id, speaker_key) DO NOTHING`,
      meetingId,
      speaker.speakerKey,
      speaker.displayName,
      speaker.isSelf ? 1 : 0,
      speaker.ordinal,
    );
  }

  /** @returns false if the speaker does not exist in that meeting. */
  renameSpeaker(meetingId: MeetingId, speakerKey: SpeakerKey, displayName: string | null): boolean {
    return (
      this.run(
        'UPDATE speakers SET display_name = ? WHERE meeting_id = ? AND speaker_key = ?',
        displayName,
        meetingId,
        speakerKey,
      ) > 0
    );
  }

  listSpeakers(meetingId: MeetingId): Speaker[] {
    return this.all(
      'SELECT * FROM speakers WHERE meeting_id = ? ORDER BY is_self DESC, ordinal, speaker_key',
      meetingId,
    ).map(toSpeaker);
  }

  /* ------------------------------------------------------------------- turns */

  insertTurn(turn: Turn): void {
    this.run(
      `INSERT INTO turns (id, meeting_id, speaker_key, source_lang, start_ms, end_ms, display_lang)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      turn.id,
      turn.meetingId,
      turn.speakerKey,
      turn.sourceLang,
      turn.startMs,
      turn.endMs,
      turn.displayLang,
    );
  }

  setTurnDisplayLang(turnId: TurnId, displayLang: DisplayLang): void {
    this.run('UPDATE turns SET display_lang = ? WHERE id = ?', displayLang, turnId);
  }

  getTurn(turnId: TurnId): Turn | null {
    const row = this.one('SELECT * FROM turns WHERE id = ?', turnId);
    return row ? toTurn(row) : null;
  }

  listTurns(meetingId: MeetingId): Turn[] {
    return this.all('SELECT * FROM turns WHERE meeting_id = ? ORDER BY start_ms, rowid', meetingId).map(toTurn);
  }

  /* -------------------------------------------------------------- utterances */

  /**
   * Persists a finalized utterance and extends its turn's `end_ms`. Called as
   * each utterance finalizes, so a crash loses at most the in-progress line.
   * Idempotent on the utterance id: a repeat is ignored, never an overwrite.
   */
  insertUtterance(utterance: Utterance): void {
    this.transaction(() => {
      const inserted = this.run(
        `INSERT INTO utterances (id, turn_id, start_ms, end_ms, text) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
        utterance.id,
        utterance.turnId,
        utterance.startMs,
        utterance.endMs,
        utterance.text,
      );
      if (inserted > 0) {
        this.run(
          'UPDATE turns SET end_ms = MAX(COALESCE(end_ms, 0), ?) WHERE id = ?',
          utterance.endMs,
          utterance.turnId,
        );
      }
    });
  }

  listUtterances(meetingId: MeetingId): Utterance[] {
    return this.all(
      `SELECT u.* FROM utterances u JOIN turns t ON t.id = u.turn_id
       WHERE t.meeting_id = ? ORDER BY u.start_ms, u.pk`,
      meetingId,
    ).map(toUtterance);
  }

  listTurnUtterances(turnId: TurnId): Utterance[] {
    return this.all('SELECT * FROM utterances WHERE turn_id = ? ORDER BY start_ms, pk', turnId).map(toUtterance);
  }

  /* ------------------------------------------------------------ translations */

  /** One row per (utterance, lang). Storing again for the same pair replaces the text. */
  putTranslation(translation: Translation): void {
    this.run(
      `INSERT INTO translations (utterance_id, lang, text) VALUES (?, ?, ?)
       ON CONFLICT (utterance_id, lang) DO UPDATE SET text = excluded.text`,
      translation.utteranceId,
      translation.lang,
      translation.text,
    );
  }

  getTranslation(utteranceId: UtteranceId, lang: LangCode): Translation | null {
    const row = this.one('SELECT * FROM translations WHERE utterance_id = ? AND lang = ?', utteranceId, lang);
    return row ? toTranslation(row) : null;
  }

  /** All translations of a meeting, optionally for one language. */
  listTranslations(meetingId: MeetingId, lang?: LangCode): Translation[] {
    const rows =
      lang === undefined
        ? this.all(
            `SELECT x.* FROM translations x JOIN utterances u ON u.id = x.utterance_id JOIN turns t ON t.id = u.turn_id
             WHERE t.meeting_id = ? ORDER BY u.start_ms, u.pk, x.lang`,
            meetingId,
          )
        : this.all(
            `SELECT x.* FROM translations x JOIN utterances u ON u.id = x.utterance_id JOIN turns t ON t.id = u.turn_id
             WHERE t.meeting_id = ? AND x.lang = ? ORDER BY u.start_ms, u.pk`,
            meetingId,
            lang,
          );
    return rows.map(toTranslation);
  }

  /** Utterances of a turn that have no translation in `lang` yet. */
  listUntranslated(turnId: TurnId, lang: LangCode): Utterance[] {
    return this.all(
      `SELECT u.* FROM utterances u
       WHERE u.turn_id = ? AND NOT EXISTS (SELECT 1 FROM translations x WHERE x.utterance_id = u.id AND x.lang = ?)
       ORDER BY u.start_ms, u.pk`,
      turnId,
      lang,
    ).map(toUtterance);
  }

  /** Sets the view of several turns at once (M2-F). @returns how many turns changed. */
  setTurnsDisplayLang(turnIds: readonly TurnId[], displayLang: DisplayLang): number {
    return this.transaction(() => {
      let changed = 0;
      for (const id of turnIds) changed += this.run('UPDATE turns SET display_lang = ? WHERE id = ? AND display_lang <> ?', displayLang, id, displayLang);
      return changed;
    });
  }

  /**
   * Puts every turn that is in translated view, in every meeting, back to its
   * source text. Stored translations are untouched. Used when "my language"
   * changes: `preferred` would otherwise mean another language than the one
   * the user asked for. @returns the turns that changed, by meeting. (M2-F)
   */
  resetTranslatedView(): Map<MeetingId, TurnId[]> {
    return this.transaction(() => {
      const byMeeting = new Map<MeetingId, TurnId[]>();
      for (const row of this.all(`SELECT id, meeting_id FROM turns WHERE display_lang = 'preferred' ORDER BY start_ms, rowid`)) {
        const meetingId = row.meeting_id as string;
        byMeeting.set(meetingId, [...(byMeeting.get(meetingId) ?? []), row.id as string]);
      }
      if (byMeeting.size > 0) this.run(`UPDATE turns SET display_lang = 'source' WHERE display_lang = 'preferred'`);
      return byMeeting;
    });
  }

  /**
   * Every sentence of a meeting that has no translation in `lang`, in meeting
   * order, with what a translation request needs to know about its turn.
   * Turns already spoken in `lang` are left out. Optionally one turn only. (M2-F)
   */
  listUntranslatedInMeeting(meetingId: MeetingId, lang: LangCode, turnId?: TurnId): UntranslatedUtterance[] {
    const params: SQLInputValue[] = [meetingId, lang];
    if (turnId !== undefined) params.push(turnId);
    // "Already in that language" is `sameLang` (a turn tagged `zh` needs no translation into `zh-Hans`), which SQL cannot say.
    return this.all(
      `SELECT u.*, t.speaker_key, t.source_lang FROM utterances u JOIN turns t ON t.id = u.turn_id
       WHERE t.meeting_id = ?
         AND NOT EXISTS (SELECT 1 FROM translations x WHERE x.utterance_id = u.id AND x.lang = ?)
         ${turnId !== undefined ? 'AND t.id = ?' : ''}
       ORDER BY u.start_ms, u.pk`,
      ...params,
    )
      .filter((row) => !sameLang(row.source_lang as string, lang))
      .map((row) => ({ ...toUtterance(row), speakerKey: row.speaker_key as string, sourceLang: row.source_lang as string }));
  }

  /**
   * The `limit` sentences said in the meeting just before the given one
   * (any turn, any speaker), oldest first: context for a translation. (M2-F)
   */
  listUtterancesBefore(utteranceId: UtteranceId, limit: number): (Utterance & { speakerKey: SpeakerKey })[] {
    return this.all(
      `SELECT u.*, t.speaker_key FROM utterances u JOIN turns t ON t.id = u.turn_id
       JOIN utterances a ON a.id = ? JOIN turns at ON at.id = a.turn_id
       WHERE t.meeting_id = at.meeting_id AND (u.start_ms < a.start_ms OR (u.start_ms = a.start_ms AND u.pk < a.pk))
       ORDER BY u.start_ms DESC, u.pk DESC LIMIT ?`,
      utteranceId,
      Math.max(0, Math.floor(limit)),
    )
      .reverse()
      .map((row) => ({ ...toUtterance(row), speakerKey: row.speaker_key as string }));
  }

  /**
   * The most recent turn of a meeting that shows text: one with a finalized
   * sentence, or one of `speakingTurnIds` (turns that so far only have an
   * in-progress line, which the store does not keep). Null when there is none.
   * (M2-F, "translate latest turn")
   */
  getLatestTurnWithText(meetingId: MeetingId, speakingTurnIds: readonly TurnId[] = []): Turn | null {
    const row = this.one(
      `SELECT t.* FROM turns t WHERE t.meeting_id = ?
         AND (EXISTS (SELECT 1 FROM utterances u WHERE u.turn_id = t.id)${speakingTurnIds.length ? ` OR t.id IN (${speakingTurnIds.map(() => '?').join(', ')})` : ''})
       ORDER BY t.start_ms DESC, t.rowid DESC LIMIT 1`,
      meetingId,
      ...speakingTurnIds,
    );
    return row ? toTurn(row) : null;
  }

  /** Turns of a meeting not spoken in `lang` whose every sentence has a translation in `lang`. (M2-F) */
  listFullyTranslatedTurns(meetingId: MeetingId, lang: LangCode): TurnId[] {
    return this.all(
      `SELECT t.id, t.source_lang FROM turns t
       WHERE t.meeting_id = ?
         AND EXISTS (SELECT 1 FROM utterances u WHERE u.turn_id = t.id)
         AND NOT EXISTS (
           SELECT 1 FROM utterances u WHERE u.turn_id = t.id
             AND NOT EXISTS (SELECT 1 FROM translations x WHERE x.utterance_id = u.id AND x.lang = ?))
       ORDER BY t.start_ms, t.rowid`,
      meetingId,
      lang,
    )
      .filter((row) => !sameLang(row.source_lang as string, lang))
      .map((row) => row.id as string);
  }

  /* ---------------------------------------- key points, notes, bookmarks, glossary */

  putKeyPoints(record: KeyPointsRecord): void {
    this.run(
      `INSERT INTO keypoints (meeting_id, lang, state_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (meeting_id, lang) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
      record.meetingId,
      record.lang,
      JSON.stringify(record.state),
      record.updatedAt,
    );
  }

  getKeyPoints(meetingId: MeetingId, lang: LangCode): KeyPointsRecord | null {
    const row = this.one('SELECT * FROM keypoints WHERE meeting_id = ? AND lang = ?', meetingId, lang);
    if (!row) return null;
    return {
      meetingId: row.meeting_id as string,
      lang: row.lang as string,
      state: JSON.parse(row.state_json as string) as KeyPointsState,
      updatedAt: row.updated_at as number,
    };
  }

  putNotes(notes: MeetingNotes, updatedAt: number = Date.now()): void {
    this.run(
      `INSERT INTO notes (meeting_id, lang, markdown, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (meeting_id, lang) DO UPDATE SET markdown = excluded.markdown, updated_at = excluded.updated_at`,
      notes.meetingId,
      notes.lang,
      notes.markdown,
      updatedAt,
    );
  }

  getNotes(meetingId: MeetingId, lang: LangCode): MeetingNotes | null {
    const row = this.one('SELECT * FROM notes WHERE meeting_id = ? AND lang = ?', meetingId, lang);
    return row
      ? { meetingId: row.meeting_id as string, lang: row.lang as string, markdown: row.markdown as string }
      : null;
  }

  /** Notes in every language they were written in, with when. */
  listNotes(meetingId: MeetingId): (MeetingNotes & { updatedAt: number | null })[] {
    return this.all('SELECT * FROM notes WHERE meeting_id = ? ORDER BY lang', meetingId).map((row) => ({
      meetingId: row.meeting_id as string,
      lang: row.lang as string,
      markdown: row.markdown as string,
      updatedAt: (row.updated_at as number | null) ?? null,
    }));
  }

  /** Returns the bookmark as stored, with its id. */
  addBookmark(bookmark: Bookmark): StoredBookmark {
    const result = this.db
      .prepare('INSERT INTO bookmarks (meeting_id, at_ms, label) VALUES (?, ?, ?)')
      .run(bookmark.meetingId, Math.max(0, Math.round(bookmark.atMs)), bookmark.label);
    return { meetingId: bookmark.meetingId, atMs: Math.max(0, Math.round(bookmark.atMs)), label: bookmark.label, id: Number(result.lastInsertRowid) };
  }

  /** False when the meeting has no such bookmark. */
  updateBookmarkLabel(meetingId: MeetingId, id: number, label: string): boolean {
    return this.run('UPDATE bookmarks SET label = ? WHERE pk = ? AND meeting_id = ?', label, id, meetingId) > 0;
  }

  removeBookmark(meetingId: MeetingId, id: number): boolean {
    return this.run('DELETE FROM bookmarks WHERE pk = ? AND meeting_id = ?', id, meetingId) > 0;
  }

  listBookmarks(meetingId: MeetingId): StoredBookmark[] {
    return this.all('SELECT * FROM bookmarks WHERE meeting_id = ? ORDER BY at_ms, pk', meetingId).map((row) => ({
      meetingId: row.meeting_id as string,
      atMs: row.at_ms as number,
      label: row.label as string,
      id: row.pk as number,
    }));
  }

  /* ---- M4 glossary ---- */
  /** Adds a glossary entry: global, or belonging to one meeting when `meetingId` is given. */
  addGlossaryEntry(entry: { id?: string; term: string; note?: string; meetingId?: MeetingId | null }): GlossaryEntry {
    const row: GlossaryEntry = { id: entry.id ?? randomUUID(), term: entry.term, note: entry.note ?? '' };
    if (entry.meetingId) row.meetingId = entry.meetingId;
    this.run('INSERT INTO glossary (id, term, note, meeting_id) VALUES (?, ?, ?, ?)', row.id, row.term, row.note, entry.meetingId ?? null);
    return row;
  }

  updateGlossaryEntry(entry: Pick<GlossaryEntry, 'id' | 'term' | 'note'>): boolean {
    return this.run('UPDATE glossary SET term = ?, note = ? WHERE id = ?', entry.term, entry.note, entry.id) > 0;
  }

  removeGlossaryEntry(id: string): boolean {
    return this.run('DELETE FROM glossary WHERE id = ?', id) > 0;
  }

  getGlossaryEntry(id: string): GlossaryEntry | null {
    const row = this.all('SELECT * FROM glossary WHERE id = ?', id)[0];
    return row ? toGlossaryEntry(row) : null;
  }

  /** The global glossary in the order the entries were added: earlier entries have priority when a limit cuts the list. */
  listGlossary(): GlossaryEntry[] {
    return this.all('SELECT * FROM glossary WHERE meeting_id IS NULL ORDER BY rowid').map(toGlossaryEntry);
  }

  /** The terms entered for one meeting, in the order they were added. */
  listMeetingGlossary(meetingId: MeetingId): GlossaryEntry[] {
    return this.all('SELECT * FROM glossary WHERE meeting_id = ? ORDER BY rowid', meetingId).map(toGlossaryEntry);
  }

  /** Makes the global glossary exactly `entries`, in that order. Meeting terms are untouched. */
  replaceGlossary(entries: readonly { term: string; note: string }[]): void {
    this.transaction(() => {
      this.run('DELETE FROM glossary WHERE meeting_id IS NULL');
      for (const entry of entries) this.addGlossaryEntry(entry);
    });
  }

  /** Names the user gave speakers in any meeting, most recently used first. */
  listSpeakerDisplayNames(limit: number): string[] {
    return this.all(
      `SELECT display_name AS name FROM speakers WHERE display_name IS NOT NULL AND TRIM(display_name) <> ''
       GROUP BY display_name ORDER BY MAX(rowid) DESC LIMIT ?`,
      limit,
    ).map((row) => row.name as string);
  }

  /**
   * Makes `speakerKey` the meeting's only "me" speaker, or nobody when it is null.
   * @returns false if that speaker does not exist in the meeting (nothing changes then).
   */
  setSelfSpeaker(meetingId: MeetingId, speakerKey: SpeakerKey | null): boolean {
    return this.transaction(() => {
      if (speakerKey !== null && this.all('SELECT 1 AS x FROM speakers WHERE meeting_id = ? AND speaker_key = ?', meetingId, speakerKey).length === 0) return false;
      this.run('UPDATE speakers SET is_self = 0 WHERE meeting_id = ? AND is_self <> 0', meetingId);
      if (speakerKey !== null) this.run('UPDATE speakers SET is_self = 1 WHERE meeting_id = ? AND speaker_key = ?', meetingId, speakerKey);
      return true;
    });
  }
  /* ---- end M4 glossary ---- */

  /* ------------------------------------------------- M3 assistant (Explain and Ask) */

  /** `selection` '' means the whole sentence. Storing again for the same key replaces the text. */
  putExplanation(e: { utteranceId: UtteranceId; selection: string; lang: LangCode; text: string; createdAt: number }): void {
    this.run(
      `INSERT INTO explanations (utterance_id, selection, lang, text, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (utterance_id, selection, lang) DO UPDATE SET text = excluded.text, created_at = excluded.created_at`,
      e.utteranceId,
      e.selection,
      e.lang,
      e.text,
      e.createdAt,
    );
  }

  getExplanation(utteranceId: UtteranceId, selection: string, lang: LangCode): string | null {
    const row = this.one('SELECT text FROM explanations WHERE utterance_id = ? AND selection = ? AND lang = ?', utteranceId, selection, lang);
    return row ? (row.text as string) : null;
  }

  /** A sentence with its turn's meeting, speaker and language; null when it does not exist. */
  getUtteranceInfo(utteranceId: UtteranceId): (Utterance & { meetingId: MeetingId; speakerKey: SpeakerKey; sourceLang: LangCode }) | null {
    const row = this.one(
      `SELECT u.*, t.meeting_id, t.speaker_key, t.source_lang FROM utterances u JOIN turns t ON t.id = u.turn_id WHERE u.id = ?`,
      utteranceId,
    );
    return row ? { ...toUtterance(row), meetingId: row.meeting_id as string, speakerKey: row.speaker_key as string, sourceLang: row.source_lang as string } : null;
  }

  /** Every sentence of a meeting in order, with its speaker: the transcript as the assistant reads it. */
  listTranscript(meetingId: MeetingId): (Utterance & { speakerKey: SpeakerKey })[] {
    return this.all(
      `SELECT u.*, t.speaker_key FROM utterances u JOIN turns t ON t.id = u.turn_id WHERE t.meeting_id = ? ORDER BY u.start_ms, u.pk`,
      meetingId,
    ).map((row) => ({ ...toUtterance(row), speakerKey: row.speaker_key as string }));
  }

  addAsk(entry: AskEntry): void {
    this.run(
      `INSERT INTO asks (id, meeting_id, question, lang, answer, citations_json, not_in_meeting, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      entry.id,
      entry.meetingId,
      entry.question,
      entry.lang,
      entry.answer,
      JSON.stringify(entry.citations),
      entry.notInMeeting ? 1 : 0,
      entry.createdAt,
    );
  }

  /** Oldest first. */
  listAsks(meetingId: MeetingId): AskEntry[] {
    return this.all('SELECT * FROM asks WHERE meeting_id = ? ORDER BY created_at, rowid', meetingId).map((row) => ({
      id: row.id as string,
      meetingId: row.meeting_id as string,
      question: row.question as string,
      lang: row.lang as string,
      answer: row.answer as string,
      citations: JSON.parse(row.citations_json as string) as AskEntry['citations'],
      notInMeeting: row.not_in_meeting === 1,
      createdAt: row.created_at as number,
    }));
  }

  /* ------------------------------------------------------------------ search */

  /**
   * Case-insensitive substring search over utterance text and translation
   * text. Whitespace separates terms; every term must occur in the same
   * sentence. Works for any language, including ones written without spaces.
   * Results: newest meeting first, then by position in the meeting.
   */
  search(query: string, options: SearchOptions = {}): SearchHit[] {
    const terms = query.split(/\s+/u).filter((term) => term.length > 0);
    if (terms.length === 0) return [];
    const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
    // The trigram index cannot answer terms shorter than three characters
    // (common in Chinese: 销售, 合同), so those queries scan with LIKE instead.
    const useFts = terms.every((term) => [...term].length >= TRIGRAM_MIN_CHARS);

    const params: SQLInputValue[] = [];
    const textMatch = (ftsTable: string, textColumn: string): string => {
      if (useFts) {
        params.push(terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' AND '));
        return `${ftsTable} MATCH ?`;
      }
      return terms
        .map((term) => {
          params.push(`%${term.replace(/[\\%_]/g, '\\$&')}%`);
          return `${textColumn} LIKE ? ESCAPE '\\'`;
        })
        .join(' AND ');
    };
    const meetingFilter = (): string => {
      if (options.meetingId === undefined) return '';
      params.push(options.meetingId);
      return ' AND t.meeting_id = ?';
    };

    const utteranceSql = `
      SELECT 'utterance' AS kind, t.meeting_id, u.turn_id, u.id AS utterance_id, t.source_lang AS lang,
             u.text, u.start_ms, m.started_at, u.pk
      FROM ${useFts ? 'utterances_fts f JOIN utterances u ON u.pk = f.rowid' : 'utterances u'}
      JOIN turns t ON t.id = u.turn_id JOIN meetings m ON m.id = t.meeting_id
      WHERE ${textMatch('utterances_fts', 'u.text')}${meetingFilter()}`;

    let translationSql = `
      SELECT 'translation' AS kind, t.meeting_id, u.turn_id, u.id AS utterance_id, x.lang AS lang,
             x.text, u.start_ms, m.started_at, u.pk
      FROM ${useFts ? 'translations_fts f JOIN translations x ON x.pk = f.rowid' : 'translations x'}
      JOIN utterances u ON u.id = x.utterance_id
      JOIN turns t ON t.id = u.turn_id JOIN meetings m ON m.id = t.meeting_id
      WHERE ${textMatch('translations_fts', 'x.text')}${meetingFilter()}`;
    if (options.translationLang !== undefined) {
      params.push(options.translationLang);
      translationSql += ' AND x.lang = ?';
    }

    params.push(limit);
    return this.all(
      `SELECT * FROM (${utteranceSql} UNION ALL ${translationSql})
       ORDER BY started_at DESC, meeting_id, start_ms, pk, kind DESC, lang LIMIT ?`,
      ...params,
    ).map((row) => ({
      kind: row.kind as SearchHit['kind'],
      meetingId: row.meeting_id as string,
      turnId: row.turn_id as string,
      utteranceId: row.utterance_id as string,
      lang: row.lang as string,
      text: row.text as string,
      startMs: row.start_ms as number,
    }));
  }

  /* ---- M3-H: read-only helpers for key points and "Catch me up" (src/main/insights) ---- */

  /**
   * Sentences of a meeting in the order they were finalized, after position
   * `after` (0 = from the start). `position` is what a key-points state records
   * as "summarized up to here": finalization order, so a sentence on one channel
   * that finalizes late is never skipped.
   */
  listTranscriptSince(meetingId: MeetingId, after: number, limit = 100_000): TranscriptLine[] {
    return this.all(
      `SELECT u.*, t.speaker_key, t.source_lang FROM utterances u JOIN turns t ON t.id = u.turn_id
       WHERE t.meeting_id = ? AND u.pk > ? ORDER BY u.pk LIMIT ?`,
      meetingId,
      Math.max(0, Math.floor(after)),
      Math.max(0, Math.floor(limit)),
    ).map(toTranscriptLine);
  }

  /** Sentences of a meeting that ended at or after `fromMs` on the audio timeline, in spoken order. */
  listTranscriptFrom(meetingId: MeetingId, fromMs: number): TranscriptLine[] {
    return this.all(
      `SELECT u.*, t.speaker_key, t.source_lang FROM utterances u JOIN turns t ON t.id = u.turn_id
       WHERE t.meeting_id = ? AND u.end_ms >= ? ORDER BY u.start_ms, u.pk`,
      meetingId,
      Math.floor(fromMs),
    ).map(toTranscriptLine);
  }

  /** End of the last finalized sentence on the audio timeline; null for a meeting with no text. */
  lastUtteranceEndMs(meetingId: MeetingId): number | null {
    const row = this.one(
      'SELECT MAX(u.end_ms) AS end_ms FROM utterances u JOIN turns t ON t.id = u.turn_id WHERE t.meeting_id = ?',
      meetingId,
    );
    return typeof row?.end_ms === 'number' ? row.end_ms : null;
  }

  /** Every stored key-points state of a meeting (one per language), most recently updated first. */
  listKeyPoints(meetingId: MeetingId): KeyPointsRecord[] {
    return this.all('SELECT * FROM keypoints WHERE meeting_id = ? ORDER BY updated_at DESC', meetingId).map((row) => ({
      meetingId: row.meeting_id as string,
      lang: row.lang as string,
      state: JSON.parse(row.state_json as string) as KeyPointsState,
      updatedAt: row.updated_at as number,
    }));
  }
  /* ---- end M3-H ---- */
  /**
   * Search for the history view: the same matching as `search`, over every
   * meeting, returned per meeting (newest first) with the first few matching
   * sentences and the total number of matches. Titles are matched too.
   * One statement with window functions, so a common word in hundreds of
   * meetings does not mean hundreds of round trips.
   */
  searchMeetings(query: string, options: { maxMeetings?: number; hitsPerMeeting?: number } = {}): MeetingSearchResult {
    const terms = query.split(/\s+/u).filter((term) => term.length > 0);
    if (terms.length === 0) return { groups: [], truncated: false };
    const maxMeetings = Math.max(1, Math.min(options.maxMeetings ?? 50, 200));
    const hitsPerMeeting = Math.max(1, Math.min(options.hitsPerMeeting ?? 5, 50));
    const useFts = terms.every((term) => [...term].length >= TRIGRAM_MIN_CHARS);

    const params: SQLInputValue[] = [];
    const textMatch = (ftsTable: string, textColumn: string): string => {
      if (useFts) {
        params.push(terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' AND '));
        return `${ftsTable} MATCH ?`;
      }
      return terms
        .map((term) => {
          params.push(`%${term.replace(/[\\%_]/g, '\\$&')}%`);
          return `${textColumn} LIKE ? ESCAPE '\\'`;
        })
        .join(' AND ');
    };
    const utteranceSql = `
      SELECT 'utterance' AS kind, t.meeting_id, u.turn_id, u.id AS utterance_id, t.source_lang AS lang,
             u.text, u.start_ms, t.speaker_key, u.pk
      FROM ${useFts ? 'utterances_fts f JOIN utterances u ON u.pk = f.rowid' : 'utterances u'}
      JOIN turns t ON t.id = u.turn_id
      WHERE ${textMatch('utterances_fts', 'u.text')}`;
    const translationSql = `
      SELECT 'translation' AS kind, t.meeting_id, u.turn_id, u.id AS utterance_id, x.lang AS lang,
             x.text, u.start_ms, t.speaker_key, u.pk
      FROM ${useFts ? 'translations_fts f JOIN translations x ON x.pk = f.rowid' : 'translations x'}
      JOIN utterances u ON u.id = x.utterance_id
      JOIN turns t ON t.id = u.turn_id
      WHERE ${textMatch('translations_fts', 'x.text')}`;
    params.push(hitsPerMeeting);
    const hitRows = this.all(
      `WITH hits AS (${utteranceSql} UNION ALL ${translationSql}),
       ranked AS (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY meeting_id ORDER BY start_ms, pk, kind DESC, lang) AS rn,
                COUNT(*) OVER (PARTITION BY meeting_id) AS total
         FROM hits)
       SELECT * FROM ranked WHERE rn <= ? ORDER BY meeting_id, rn`,
      ...params,
    );

    // Titles: every term must occur (LIKE; there are only as many titles as meetings).
    const titleParams = terms.map((term) => `%${term.replace(/[\\%_]/g, '\\$&')}%`);
    const titleIds = new Set(
      this.all(`SELECT id FROM meetings WHERE ${terms.map(() => `title LIKE ? ESCAPE '\\'`).join(' AND ')}`, ...titleParams).map((row) => row.id as string),
    );

    const byMeeting = new Map<MeetingId, { hits: MeetingSearchHit[]; totalHits: number }>();
    for (const row of hitRows) {
      const id = row.meeting_id as string;
      let entry = byMeeting.get(id);
      if (!entry) byMeeting.set(id, (entry = { hits: [], totalHits: row.total as number }));
      entry.hits.push({
        kind: row.kind as SearchHit['kind'],
        meetingId: id,
        turnId: row.turn_id as string,
        utteranceId: row.utterance_id as string,
        lang: row.lang as string,
        text: row.text as string,
        startMs: row.start_ms as number,
        speakerKey: row.speaker_key as string,
      });
    }
    const ids = new Set<MeetingId>([...byMeeting.keys(), ...titleIds]);
    if (ids.size === 0) return { groups: [], truncated: false };
    // Meetings are few (hundreds); reading them all is cheaper than a statement with hundreds of parameters.
    const meetings = this.listMeetings().filter((m) => ids.has(m.id));
    const speakersOf = (meetingId: MeetingId): Map<SpeakerKey, Speaker> => new Map(this.listSpeakers(meetingId).map((s) => [s.speakerKey, s]));
    const groups = meetings.slice(0, maxMeetings).map((meeting) => {
      const entry = byMeeting.get(meeting.id);
      return {
        meeting,
        titleMatch: titleIds.has(meeting.id),
        hits: entry?.hits ?? [],
        totalHits: entry?.totalHits ?? 0,
        speakers: entry ? speakersOf(meeting.id) : new Map<SpeakerKey, Speaker>(),
      };
    });
    return { groups, truncated: meetings.length > maxMeetings };
  }
}

/* ---- M3-H ---- */
function toTranscriptLine(row: Row): TranscriptLine {
  return { ...toUtterance(row), position: row.pk as number, speakerKey: row.speaker_key as string, sourceLang: row.source_lang as string };
}
/* ---- end M3-H ---- */

function toMeeting(row: Row): Meeting {
  return {
    id: row.id as string,
    title: row.title as string,
    scenario: row.scenario as Scenario,
    startedAt: row.started_at as number,
    endedAt: row.ended_at as number | null,
    sourceLang: row.source_lang as string,
    preferredLang: row.preferred_lang as string,
    audioDir: row.audio_dir as string | null,
    ...(row.mode === 'live' || row.mode === 'replay' ? { mode: row.mode } : {}),
  };
}

function toGlossaryEntry(row: Row): GlossaryEntry {
  const entry: GlossaryEntry = { id: row.id as string, term: row.term as string, note: row.note as string };
  if (row.meeting_id) entry.meetingId = row.meeting_id as string;
  return entry;
}

function toSpeaker(row: Row): Speaker {
  return {
    speakerKey: row.speaker_key as string,
    displayName: row.display_name as string | null,
    isSelf: row.is_self === 1,
    ordinal: row.ordinal as number,
  };
}

function toTurn(row: Row): Turn {
  return {
    id: row.id as string,
    meetingId: row.meeting_id as string,
    speakerKey: row.speaker_key as string,
    sourceLang: row.source_lang as string,
    startMs: row.start_ms as number,
    endMs: row.end_ms as number | null,
    displayLang: row.display_lang as DisplayLang,
  };
}

function toUtterance(row: Row): Utterance {
  return {
    id: row.id as string,
    turnId: row.turn_id as string,
    startMs: row.start_ms as number,
    endMs: row.end_ms as number,
    text: row.text as string,
  };
}

function toTranslation(row: Row): Translation {
  return { utteranceId: row.utterance_id as string, lang: row.lang as string, text: row.text as string };
}
