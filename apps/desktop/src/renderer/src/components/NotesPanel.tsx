import { useEffect, useState } from 'react';
import { sameLang, type LangCode, type MeetingId, type NotesEntry } from '@shared/index';
import { useApi } from '../api';
import { failureMessage } from '../lib/failures';
import { formatDateTime } from '../lib/format';
import { langName } from '../lib/langs';
import { useNotes } from '../state/afterMeeting';
import { Markdown } from './Markdown';

type Props = {
  meetingId: MeetingId;
  /** "My language": the language notes are written in first. */
  preferredLang: LangCode;
  /** The language most of the meeting was spoken in, when it is another one. */
  meetingLang: LangCode | null;
  /** False for a meeting with no captions: there is nothing to write notes from. */
  hasTranscript: boolean;
  /** A citation was clicked. */
  onCite: (utteranceId: string) => void;
};

/**
 * The notes of one meeting: written by Claude on request (or by themselves
 * when a meeting ends, if the setting is on), streamed in while they are
 * written, with copy and export. One language at a time; the meeting's own
 * language is offered next to "my language" when they differ.
 */
export function NotesPanel({ meetingId, preferredLang, meetingLang, hasTranscript, onCite }: Props): React.JSX.Element {
  const api = useApi();
  const notes = useNotes(api, meetingId);
  const [lang, setLang] = useState<LangCode>(preferredLang);
  const [includeTranscript, setIncludeTranscript] = useState(false);
  const [message, setMessage] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  useEffect(() => setLang(preferredLang), [preferredLang, meetingId]);

  // My language first, then the meeting's own, then any other language notes exist in.
  const langs: LangCode[] = [preferredLang];
  const add = (code: LangCode | null | undefined): void => {
    if (code && !langs.some((l) => sameLang(l, code))) langs.push(code);
  };
  add(meetingLang);
  for (const entry of Object.values(notes.entries)) add(entry.lang);

  const entry: NotesEntry | undefined = notes.entries[lang.toLowerCase()];
  const generating = entry?.state === 'generating';
  const hasText = (entry?.markdown ?? '') !== '';
  const stored = entry?.state === 'done' && hasText;

  /** Runs a command; shows `done` (or the text the action resolves to) afterwards, or why it failed. */
  const run = (what: string, action: () => Promise<unknown>, done?: string): void => {
    setMessage(null);
    action().then(
      (result) => {
        const text = typeof result === 'string' ? result : done;
        setMessage(text ? { kind: 'info', text } : null);
      },
      (err: unknown) => setMessage({ kind: 'error', text: failureMessage(what, err) }),
    );
  };
  const generate = (): void => run('Could not write the notes.', () => api.notes.generate({ meetingId, lang }));
  const target = { meetingId, lang: stored ? lang : null, includeTranscript: stored ? includeTranscript : true };

  return (
    <div className="notes" data-testid="notes" data-state={entry?.state ?? 'none'} data-lang={lang}>
      <div className="notes-toolbar">
        {langs.length > 1 && (
          <div className="segmented notes-langs" role="group" aria-label="Language of the notes">
            {langs.map((code) => (
              <button key={code} type="button" className="segment-button" aria-pressed={sameLang(code, lang)} lang={code} onClick={() => setLang(code)}>
                {langName(code)}
              </button>
            ))}
          </div>
        )}
        {generating ? (
          <>
            <span className="notes-status" role="status">
              Writing the notes…
            </span>
            <button type="button" className="button" onClick={() => run('Could not stop.', () => api.notes.cancel({ meetingId, lang }))}>
              Stop
            </button>
          </>
        ) : (
          <>
            <button type="button" className={`button ${stored ? '' : 'button-primary'}`} disabled={!hasTranscript} onClick={generate} title="Calls Claude; counts against your Claude plan or API key">
              {stored ? 'Write again' : `Write notes in ${langName(lang)}`}
            </button>
            {stored && (
              <>
                <button type="button" className="button" onClick={() => run('Could not copy.', () => api.notes.copy(target), 'Copied to the clipboard.')}>
                  Copy
                </button>
                <button
                  type="button"
                  className="button"
                  onClick={() =>
                    // Nothing is said when the save dialog was cancelled.
                    run('Could not save the file.', async () => ((await api.notes.export(target)).saved ? 'Saved.' : undefined))
                  }
                >
                  Export…
                </button>
                <label className="notes-option">
                  <input type="checkbox" checked={includeTranscript} onChange={(e) => setIncludeTranscript(e.target.checked)} />
                  with the full transcript
                </label>
              </>
            )}
          </>
        )}
        {entry?.updatedAt != null && !generating && <span className="muted notes-date">Written {formatDateTime(entry.updatedAt)}</span>}
      </div>

      {message && (
        <p className={message.kind === 'error' ? 'form-error' : 'notes-info'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {entry?.state === 'failed' && entry.error && (
        <p className="form-error" role="alert" data-testid="notes-error">
          The notes could not be written. {entry.error.message}
        </p>
      )}

      <div className="notes-body" lang={lang}>
        {hasText ? (
          <Markdown source={entry!.markdown} onCite={onCite} />
        ) : generating ? (
          <p className="muted">Reading the transcript…</p>
        ) : !notes.loaded ? (
          <p className="muted">Loading…</p>
        ) : !hasTranscript ? (
          <p className="muted">Nothing was captioned in this meeting, so there is nothing to write notes from.</p>
        ) : (
          <p className="muted">
            No notes in {langName(lang)} yet. Notes are a summary, key points per person, decisions, action items and your bookmarked
            moments, written by Claude from the transcript.
          </p>
        )}
      </div>
    </div>
  );
}
