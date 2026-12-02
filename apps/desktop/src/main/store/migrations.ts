/**
 * Schema migrations. `PRAGMA user_version` holds the number of migrations
 * applied. Append new entries; never edit one that has shipped.
 *
 * Schema follows docs/TECH_DESIGN.md section 3.7, with these additions:
 *  - `utterances.pk` / `translations.pk`: integer keys the full-text indexes point at.
 *  - `speakers.is_self` / `speakers.ordinal`: default labels without assuming a UI language.
 *  - `meetings.audio_dir`: where kept raw audio lives (`keepRawAudio`).
 *  - `keypoints.lang`: the state is stored per rendering language.
 *  - `meetings.mode`: 'live' or 'replay' (NULL for meetings saved before it was recorded).
 *  - `notes.updated_at`: when the notes in that language were written.
 *  - `meetings.last_alive_at`: heartbeat of a running session, so a meeting cut
 *    short by a crash still gets a sensible end time.
 *
 * Full-text search uses FTS5 with the `trigram` tokenizer so that substring
 * search works for languages without word spacing (Chinese, Japanese) as well
 * as for English. Queries shorter than three characters fall back to LIKE in
 * the repository.
 */
export const MIGRATIONS: readonly string[] = [
  /* 1 */ `
  CREATE TABLE meetings (
    id             TEXT PRIMARY KEY,
    title          TEXT NOT NULL,
    scenario       TEXT NOT NULL,
    started_at     INTEGER NOT NULL,
    ended_at       INTEGER,
    source_lang    TEXT NOT NULL,
    preferred_lang TEXT NOT NULL,
    audio_dir      TEXT
  );
  CREATE INDEX meetings_started ON meetings(started_at DESC);

  CREATE TABLE speakers (
    meeting_id   TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    speaker_key  TEXT NOT NULL,
    display_name TEXT,
    is_self      INTEGER NOT NULL DEFAULT 0,
    ordinal      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (meeting_id, speaker_key)
  );

  CREATE TABLE turns (
    id           TEXT PRIMARY KEY,
    meeting_id   TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    speaker_key  TEXT NOT NULL,
    source_lang  TEXT NOT NULL,
    start_ms     INTEGER NOT NULL,
    end_ms       INTEGER,
    display_lang TEXT NOT NULL DEFAULT 'source'
  );
  CREATE INDEX turns_meeting ON turns(meeting_id, start_ms);

  CREATE TABLE utterances (
    pk       INTEGER PRIMARY KEY,
    id       TEXT NOT NULL UNIQUE,
    turn_id  TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    start_ms INTEGER NOT NULL,
    end_ms   INTEGER NOT NULL,
    text     TEXT NOT NULL
  );
  CREATE INDEX utterances_turn ON utterances(turn_id, start_ms);

  CREATE TABLE translations (
    pk           INTEGER PRIMARY KEY,
    utterance_id TEXT NOT NULL REFERENCES utterances(id) ON DELETE CASCADE,
    lang         TEXT NOT NULL,
    text         TEXT NOT NULL,
    UNIQUE (utterance_id, lang)
  );

  CREATE TABLE keypoints (
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    lang       TEXT NOT NULL,
    state_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (meeting_id, lang)
  );

  CREATE TABLE notes (
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    lang       TEXT NOT NULL,
    markdown   TEXT NOT NULL,
    PRIMARY KEY (meeting_id, lang)
  );

  CREATE TABLE bookmarks (
    pk         INTEGER PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    at_ms      INTEGER NOT NULL,
    label      TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX bookmarks_meeting ON bookmarks(meeting_id, at_ms);

  CREATE TABLE glossary (
    id   TEXT PRIMARY KEY,
    term TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT ''
  );

  CREATE VIRTUAL TABLE utterances_fts USING fts5(
    text, content='utterances', content_rowid='pk', tokenize='trigram'
  );
  CREATE TRIGGER utterances_fts_ai AFTER INSERT ON utterances BEGIN
    INSERT INTO utterances_fts(rowid, text) VALUES (new.pk, new.text);
  END;
  CREATE TRIGGER utterances_fts_ad AFTER DELETE ON utterances BEGIN
    INSERT INTO utterances_fts(utterances_fts, rowid, text) VALUES ('delete', old.pk, old.text);
  END;

  CREATE VIRTUAL TABLE translations_fts USING fts5(
    text, content='translations', content_rowid='pk', tokenize='trigram'
  );
  CREATE TRIGGER translations_fts_ai AFTER INSERT ON translations BEGIN
    INSERT INTO translations_fts(rowid, text) VALUES (new.pk, new.text);
  END;
  CREATE TRIGGER translations_fts_ad AFTER DELETE ON translations BEGIN
    INSERT INTO translations_fts(translations_fts, rowid, text) VALUES ('delete', old.pk, old.text);
  END;
  CREATE TRIGGER translations_fts_au AFTER UPDATE OF text ON translations BEGIN
    INSERT INTO translations_fts(translations_fts, rowid, text) VALUES ('delete', old.pk, old.text);
    INSERT INTO translations_fts(rowid, text) VALUES (new.pk, new.text);
  END;

  -- Finalized caption text never changes (TECH_DESIGN 3.3).
  CREATE TRIGGER utterances_text_immutable BEFORE UPDATE OF text ON utterances BEGIN
    SELECT RAISE(ABORT, 'utterance text is immutable');
  END;
  `,
  /* 2 */ `
  ALTER TABLE meetings ADD COLUMN last_alive_at INTEGER;
  `,
  /* 3: M3 assistant. Explanations per (utterance, selection, lang); '' = the whole sentence. Asked questions per meeting. */ `
  CREATE TABLE explanations (
    utterance_id TEXT NOT NULL REFERENCES utterances(id) ON DELETE CASCADE,
    selection    TEXT NOT NULL DEFAULT '',
    lang         TEXT NOT NULL,
    text         TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (utterance_id, selection, lang)
  );
  CREATE TABLE asks (
    id             TEXT PRIMARY KEY,
    meeting_id     TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    question       TEXT NOT NULL,
    lang           TEXT NOT NULL,
    answer         TEXT NOT NULL,
    citations_json TEXT NOT NULL DEFAULT '[]',
    not_in_meeting INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL
  );
  CREATE INDEX asks_meeting ON asks(meeting_id, created_at);
  `,
  /* 4: M3 "After the meeting". How a meeting was produced (live or replay; NULL for older rows),
        and when its notes were written. */ `
  ALTER TABLE meetings ADD COLUMN mode TEXT;
  ALTER TABLE notes ADD COLUMN updated_at INTEGER;
  `,
  /* 5: M4 glossary. A row with meeting_id belongs to that meeting and goes with it; NULL is the global glossary. */ `
  ALTER TABLE glossary ADD COLUMN meeting_id TEXT REFERENCES meetings(id) ON DELETE CASCADE;
  CREATE INDEX glossary_meeting ON glossary(meeting_id);
  `,
  /* 6: M4 search over notes and key points. One row per line of notes and per key-point item, per
        language, with the same trigram index as the transcript. The rows are derived data: the store
        rewrites them whenever notes or key points are stored (and fills them for existing meetings
        right after this migration, see `rebuildSearchDocs` in store.ts); they go with their meeting. */ `
  CREATE TABLE search_docs (
    pk           INTEGER PRIMARY KEY,
    meeting_id   TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    kind         TEXT NOT NULL,           -- 'notes' | 'keyPoint'
    lang         TEXT NOT NULL,
    section      TEXT NOT NULL DEFAULT '',-- keyPoint: 'point' | 'decision' | 'action'
    ref          TEXT NOT NULL DEFAULT '',-- notes: line number; keyPoint: item id
    speaker_key  TEXT,                    -- keyPoint: whose point, or the owner of an action item
    utterance_id TEXT,                    -- keyPoint: the first sentence it came from
    text         TEXT NOT NULL
  );
  CREATE INDEX search_docs_owner ON search_docs(meeting_id, kind, lang);

  CREATE VIRTUAL TABLE search_docs_fts USING fts5(
    text, content='search_docs', content_rowid='pk', tokenize='trigram'
  );
  CREATE TRIGGER search_docs_fts_ai AFTER INSERT ON search_docs BEGIN
    INSERT INTO search_docs_fts(rowid, text) VALUES (new.pk, new.text);
  END;
  CREATE TRIGGER search_docs_fts_ad AFTER DELETE ON search_docs BEGIN
    INSERT INTO search_docs_fts(search_docs_fts, rowid, text) VALUES ('delete', old.pk, old.text);
  END;
  `,
];

/** The number (1-based) of the migration that added the notes and key-points search rows. */
export const SEARCH_DOCS_MIGRATION = 6;
