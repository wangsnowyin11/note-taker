/**
 * "Terms": the names and jargon of ONE meeting (M4 glossary). Before Start it
 * collects a draft that goes to the session with Start; during a meeting it
 * shows and changes that meeting's own terms.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { GLOSSARY_NOTE_MAX, GLOSSARY_TERM_MAX, MEETING_GLOSSARY_MAX_ENTRIES, glossaryKey, parseGlossaryLine, type GlossaryEntry, type MeetingId, type NoteTakerApi } from '@shared/index';
import { failureMessage } from '../lib/failures';
import { addNoticeFor, GlossaryAddNotice, type AddNotice } from './GlossarySettings';

/**
 * `open` + `onOpenChange`: the panel is opened from somewhere else (the bottom bar's
 * "More" menu) and this renders no button of its own.
 */
type Controlled = { open?: boolean; onOpenChange?: (open: boolean) => void };
type Props = Controlled &
  (
    | { mode: 'draft'; terms: readonly string[]; onChange: (terms: string[]) => void }
    | { mode: 'meeting'; meetingId: MeetingId; api: NoteTakerApi['glossary'] }
  );

type Row = { key: string; term: string; note: string; id?: string };

export function MeetingTerms(props: Props): React.JSX.Element {
  const [ownOpen, setOwnOpen] = useState(false);
  const controlled = props.open !== undefined;
  const open = controlled ? props.open === true : ownOpen;
  const { onOpenChange } = props;
  const setOpen = useCallback(
    (next: boolean | ((value: boolean) => boolean)) => {
      const value = typeof next === 'function' ? next(open) : next;
      if (controlled) onOpenChange?.(value);
      else setOwnOpen(value);
    },
    [controlled, onOpenChange, open],
  );
  const [line, setLine] = useState('');
  const [saved, setSaved] = useState<GlossaryEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLSpanElement>(null);
  const panelId = useId();
  const inputId = useId();

  const meetingId = props.mode === 'meeting' ? props.meetingId : null;
  const api = props.mode === 'meeting' ? props.api : null;
  const reload = useCallback(() => {
    if (!api || !meetingId) return;
    api.get({ meetingId }).then(
      (view) => setSaved(view.meetingEntries),
      (err: unknown) => setError(failureMessage('Could not load the terms.', err)),
    );
  }, [api, meetingId]);
  useEffect(reload, [reload]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [open, setOpen]);
  // Opened from a menu: the field to type a term into has the focus.
  useEffect(() => {
    if (controlled && open) rootRef.current?.querySelector<HTMLInputElement>('.terms-add input')?.focus({ preventScroll: true });
  }, [controlled, open]);

  const rows: Row[] =
    props.mode === 'draft'
      ? props.terms.flatMap((text) => {
          const entry = parseGlossaryLine(text);
          return entry ? [{ key: glossaryKey(entry.term), ...entry }] : [];
        })
      : saved.map((entry) => ({ key: entry.id, id: entry.id, term: entry.term, note: entry.note }));
  const full = rows.length >= MEETING_GLOSSARY_MAX_ENTRIES;

  // M4-D-05: a term already saved for this meeting is edited, and the user is told.
  const [addNotice, setAddNotice] = useState<AddNotice | null>(null);
  const addSaved = (request: { term: string; note?: string; replaceSpelling?: boolean }): void => {
    if (props.mode === 'draft') return;
    props.api.add({ ...request, meetingId: props.meetingId }).then(
      (result) => {
        setError(null);
        setLine('');
        setAddNotice(addNoticeFor(result, request));
        reload();
      },
      (err: unknown) => setError(failureMessage('Could not add the term.', err)),
    );
  };
  const add = (): void => {
    const entry = parseGlossaryLine(line);
    if (!entry) return;
    if (props.mode === 'draft') {
      const others = props.terms.filter((text) => glossaryKey(parseGlossaryLine(text)?.term ?? '') !== glossaryKey(entry.term));
      props.onChange([...others, entry.note ? `${entry.term} = ${entry.note}` : entry.term]);
      setLine('');
    } else {
      // Without a note the saved note stays: adding a term again must not wipe what the user wrote about it.
      addSaved(entry.note ? entry : { term: entry.term });
    }
  };
  const remove = (row: Row): void => {
    if (props.mode === 'draft') {
      props.onChange(props.terms.filter((text) => glossaryKey(parseGlossaryLine(text)?.term ?? '') !== row.key));
    } else if (row.id) {
      props.api.remove(row.id).then(reload, (err: unknown) => setError(failureMessage('Could not remove the term.', err)));
    }
  };

  return (
    <span
      ref={rootRef}
      className="meeting-terms"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      {!controlled && (
      <button
        type="button"
        className="button terms-button"
        data-testid="terms-button"
        aria-expanded={open}
        aria-controls={panelId}
        title="Names and jargon of this meeting"
        onClick={() => setOpen((value) => !value)}
      >
        Terms{rows.length > 0 ? ` (${rows.length})` : ''}
      </button>
      )}
      <div id={panelId} className="terms-popover" role="group" aria-label="Terms for this meeting" hidden={!open} data-testid="terms-popover">
        <p className="field-help">
          Names and jargon that will come up in this meeting.{' '}
          {props.mode === 'draft'
            ? 'They go to speech recognition, translation and summaries when you press Start.'
            : 'Translation and summaries use a new term at once; speech recognition uses it from the next meeting you start.'}{' '}
          Terms you use in every meeting belong in Settings &gt; Glossary.
        </p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <GlossaryAddNotice notice={addNotice} onUseTyped={(request) => addSaved({ ...request, replaceSpelling: true })} />
        {rows.length > 0 && (
          <ul className="terms-list" aria-label="Terms of this meeting">
            {rows.map((row) => (
              <li key={row.key}>
                <span className="glossary-term">{row.term}</span>
                {row.note && <span className="glossary-note-text">{row.note}</span>}
                <button type="button" className="button button-quiet" aria-label={`Remove ${row.term}`} onClick={() => remove(row)}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {/* Not a <form>: before Start this sits inside the Start form, and Enter here must add a term, not start the meeting. */}
        <div className="terms-add">
          <label className="visually-hidden" htmlFor={inputId}>
            Term, optionally followed by “= meaning”
          </label>
          <input
            id={inputId}
            className="text-input"
            value={line}
            onChange={(e) => setLine(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                add();
              }
            }}
            placeholder="Term, or term = meaning"
            maxLength={GLOSSARY_TERM_MAX + GLOSSARY_NOTE_MAX + 3}
            spellCheck={false}
            disabled={full}
          />
          <button type="button" className="button" disabled={full || !line.trim()} onClick={add}>
            Add
          </button>
        </div>
        {full && <p className="field-help">A meeting can have {MEETING_GLOSSARY_MAX_ENTRIES} terms of its own.</p>}
      </div>
    </span>
  );
}
