/**
 * Settings > Glossary (M4, PRD 6.2): the names and jargon the user wants
 * recognised and rendered consistently. Add, edit, delete, suggested names,
 * and the whole list as plain text for import and export.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import {
  GLOSSARY_MAX_ENTRIES,
  GLOSSARY_NOTE_MAX,
  GLOSSARY_TERM_MAX,
  GLOSSARY_TEXT_MAX,
  STT_PROVIDERS,
  formatGlossaryText,
  isSttProviderId,
  planKeyterms,
  type GlossaryEntry,
  type GlossaryView,
  type NoteTakerApi,
  type AddGlossaryResult,
} from '@shared/index';
import { failureMessage } from '../lib/failures';

type Props = {
  api: NoteTakerApi['glossary'];
  /** The speech provider in use: its limit decides how many terms reach speech recognition. */
  provider: string;
};

/** What the provider's limit means for this list, in a sentence; null when everything fits. */
export function keytermLimitNote(provider: string, entries: readonly Pick<GlossaryEntry, 'term'>[]): string | null {
  const plan = planKeyterms(provider, entries.map((e) => e.term));
  if (plan.overLimit === 0 && plan.unusable === 0) return null;
  const name = isSttProviderId(provider) ? STT_PROVIDERS[provider].label : provider;
  const parts: string[] = [];
  if (plan.overLimit > 0) {
    parts.push(`the last ${plan.overLimit} ${plan.overLimit === 1 ? 'term' : 'terms'} in this list ${plan.overLimit === 1 ? 'is' : 'are'} not sent to it`);
  }
  if (plan.unusable > 0) parts.push(`${plan.unusable} ${plan.unusable === 1 ? 'term is' : 'terms are'} too long for it`);
  return `${name} takes ${plan.limit}: ${parts.join(', and ')}. Terms higher in the list go first. All terms still apply to translation and summaries.`;
}

export function GlossarySettings({ api, provider }: Props): React.JSX.Element {
  const [view, setView] = useState<GlossaryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [term, setTerm] = useState('');
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState<{ id: string; term: string; note: string } | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [imported, setImported] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const ids = { term: useId(), note: useId(), text: useId() };

  const reload = useCallback(() => {
    api.get().then(
      (next) => setView(next),
      (err: unknown) => setError(failureMessage('Could not load the glossary.', err)),
    );
  }, [api]);
  useEffect(reload, [reload]);

  /** Runs a change, then shows the list as the store has it. */
  const change = (work: Promise<unknown>, onDone?: () => void): void => {
    work.then(
      () => {
        setError(null);
        onDone?.();
        reload();
      },
      (err: unknown) => setError(failureMessage('Could not change the glossary.', err)),
    );
  };

  const entries = view?.entries ?? [];
  const limitNote = keytermLimitNote(provider, entries);
  /* ---- M4-D-05: a term that is already saved is edited, and the user is told; its spelling changes only on request ---- */
  const [addNotice, setAddNotice] = useState<AddNotice | null>(null);
  const addTerm = (request: { term: string; note?: string; replaceSpelling?: boolean }): void => {
    api.add(request).then(
      (result) => {
        setError(null);
        setTerm('');
        setNote('');
        setAddNotice(addNoticeFor(result, request));
        reload();
      },
      (err: unknown) => setError(failureMessage('Could not change the glossary.', err)),
    );
  };
  const add = (): void => {
    if (!term.trim()) return;
    // Without a note the saved note stays: adding a term again must not wipe what the user wrote about it.
    addTerm(note.trim() ? { term, note } : { term });
  };
  const runImport = (mode: 'add' | 'replace'): void => {
    if (text === null) return;
    api.import({ text, mode }).then(
      (result) => {
        setError(null);
        setConfirmReplace(false);
        setView(result.view);
        setText(formatGlossaryText(result.view.entries));
        const parts = [`${result.added} added`, `${result.updated} updated`];
        if (result.skipped > 0) parts.push(`${result.skipped} skipped (repeated, or over the limit of ${GLOSSARY_MAX_ENTRIES})`);
        setImported(parts.join(', ') + '.');
      },
      (err: unknown) => setError(failureMessage('Could not import the glossary.', err)),
    );
  };

  return (
    <>
      <h2>Glossary</h2>
      <p className="field-help">
        Names and jargon from your meetings. They help speech recognition spell them right, and translation, explanations, key points and notes
        use them the way you say. The note is optional: what the term means, or how you want it written, for example “ARR = annual recurring
        revenue; keep as ARR”.
      </p>
      <p className="field-help">
        A change applies to translation and summaries at once, and to speech recognition from the next meeting you start.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <form
        className="glossary-add"
        aria-label="Add a glossary term"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <label className="visually-hidden" htmlFor={ids.term}>
          Term
        </label>
        <input id={ids.term} className="text-input" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Term" maxLength={GLOSSARY_TERM_MAX} spellCheck={false} />
        <label className="visually-hidden" htmlFor={ids.note}>
          Note (optional)
        </label>
        <input id={ids.note} className="text-input glossary-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Meaning or how to write it (optional)" maxLength={GLOSSARY_NOTE_MAX} />
        <button type="submit" className="button" disabled={!term.trim() || entries.length >= GLOSSARY_MAX_ENTRIES}>
          Add
        </button>
      </form>

      <GlossaryAddNotice notice={addNotice} onUseTyped={(request) => addTerm({ ...request, replaceSpelling: true })} />

      {view && view.suggestions.length > 0 && (
        <p className="glossary-suggestions" data-testid="glossary-suggestions">
          <span className="field-help">Names you gave speakers: </span>
          {view.suggestions.map((name) => (
            <button key={name} type="button" className="button button-quiet glossary-chip" title={`Add “${name}” to the glossary`} onClick={() => change(api.add({ term: name }))}>
              + {name}
            </button>
          ))}
        </p>
      )}

      {limitNote && (
        <p className="field-help glossary-limit" role="status" data-testid="glossary-limit">
          {limitNote}
        </p>
      )}

      {entries.length > 0 && (
        <ul className="glossary-list" aria-label="Glossary terms" data-testid="glossary-list">
          {entries.map((entry) =>
            editing?.id === entry.id ? (
              <li key={entry.id} className="glossary-row">
                <form
                  className="glossary-add"
                  aria-label={`Edit ${entry.term}`}
                  onSubmit={(e) => {
                    e.preventDefault();
                    change(api.update(editing), () => setEditing(null));
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      setEditing(null);
                    }
                  }}
                >
                  <input className="text-input" aria-label="Term" value={editing.term} onChange={(e) => setEditing({ ...editing, term: e.target.value })} maxLength={GLOSSARY_TERM_MAX} spellCheck={false} autoFocus />
                  <input className="text-input glossary-note" aria-label="Note" value={editing.note} onChange={(e) => setEditing({ ...editing, note: e.target.value })} maxLength={GLOSSARY_NOTE_MAX} />
                  <button type="submit" className="button" disabled={!editing.term.trim()}>
                    Save
                  </button>
                  <button type="button" className="button button-quiet" onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </form>
              </li>
            ) : (
              <li key={entry.id} className="glossary-row">
                <span className="glossary-term">{entry.term}</span>
                <span className="glossary-note-text">{entry.note}</span>
                <button type="button" className="button button-quiet" aria-label={`Edit ${entry.term}`} onClick={() => setEditing({ id: entry.id, term: entry.term, note: entry.note })}>
                  Edit
                </button>
                <button type="button" className="button button-quiet" aria-label={`Delete ${entry.term}`} onClick={() => change(api.remove(entry.id))}>
                  Delete
                </button>
              </li>
            ),
          )}
        </ul>
      )}
      <p className="field-help" data-testid="glossary-count">
        {entries.length} of {GLOSSARY_MAX_ENTRIES} terms.
      </p>

      <details
        className="glossary-text"
        onToggle={(e) => {
          if (e.currentTarget.open) setText(formatGlossaryText(entries));
          else {
            setText(null);
            setImported(null);
            setConfirmReplace(false);
          }
        }}
      >
        <summary>Import or export as text</summary>
        {text !== null && (
          <>
            <label className="field-help" htmlFor={ids.text}>
              One term per line, with “= note” after it if you like. Copy this text to keep or share your glossary; paste a list here to import it.
            </label>
            <textarea
              id={ids.text}
              className="text-input glossary-textarea"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setImported(null);
                setConfirmReplace(false);
              }}
              rows={8}
              maxLength={GLOSSARY_TEXT_MAX}
              spellCheck={false}
            />
            <div className="glossary-text-actions">
              <button type="button" className="button" onClick={() => runImport('add')}>
                Add these lines
              </button>
              {confirmReplace ? (
                <>
                  <button type="button" className="button button-danger" onClick={() => runImport('replace')}>
                    Replace all {entries.length} terms
                  </button>
                  <button type="button" className="button button-quiet" onClick={() => setConfirmReplace(false)}>
                    Cancel
                  </button>
                </>
              ) : (
                <button type="button" className="button" onClick={() => setConfirmReplace(true)}>
                  Replace the glossary with this text…
                </button>
              )}
              <button type="button" className="button button-quiet" onClick={() => void navigator.clipboard?.writeText(text)}>
                Copy
              </button>
            </div>
            {imported && (
              <p className="field-help" role="status" data-testid="glossary-imported">
                {imported}
              </p>
            )}
          </>
        )}
      </details>
    </>
  );
}

/* ---- M4-D-05: what the user is told when the term they added was already there ---- */

export type AddNotice = {
  /** The spelling that is saved now. */
  saved: string;
  /** What was typed, when it differs from the saved spelling: offered as a replacement. */
  typed: string | null;
  /** The request to repeat with `replaceSpelling` if the user chooses the typed spelling. */
  request: { term: string; note?: string };
};

/** A notice only when an existing term was edited instead of a new one added. */
export function addNoticeFor(result: AddGlossaryResult, request: { term: string; note?: string; replaceSpelling?: boolean }): AddNotice | null {
  if (!result.updatedExisting) return null;
  return { saved: result.term, typed: result.typedSpelling ?? null, request: { term: request.term, ...(request.note !== undefined ? { note: request.note } : {}) } };
}

/**
 * "Updated the existing term": adding a term that is already saved (it differs at most in
 * capitals) edits that entry. The saved spelling stays, because it is what speech recognition is
 * given; the spelling just typed replaces it only when the user says so here.
 */
export function GlossaryAddNotice({ notice, onUseTyped }: { notice: AddNotice | null; onUseTyped: (request: AddNotice['request']) => void }): React.JSX.Element | null {
  if (!notice) return null;
  return (
    <p className="field-help glossary-add-notice" role="status" data-testid="glossary-add-notice">
      Updated the existing term “{notice.saved}”.
      {notice.typed !== null && (
        <>
          {' '}
          Its spelling was kept: it is what speech recognition is given.{' '}
          <button type="button" className="button button-quiet" onClick={() => onUseTyped(notice.request)}>
            Use “{notice.typed}” instead
          </button>
        </>
      )}
    </p>
  );
}
