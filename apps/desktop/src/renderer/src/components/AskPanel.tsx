/**
 * M3 "Ask": a compact box in the bottom bar and a panel above it with the
 * answer (streamed) and this meeting's earlier questions. Citations in an
 * answer are buttons: pressing one brings the sentence into view and marks it.
 *
 * The panel stays open while the user clicks around in the transcript (that
 * is what citations are for); it closes with its own button or Escape.
 */
import { useEffect, useId, useReducer, useRef, useState } from 'react';
import { ASK_QUESTION_MAX, type AskCitation, type LangCode, type MeetingId } from '@shared/index';
import { useApi } from '../api';
import { answerPieces } from '../lib/askText';
import { failureMessage } from '../lib/failures';
import { askReducer, emptyAsk } from '../state/assistant';
import { newRequestId } from './Assistant';

type Props = {
  /** The meeting on screen, or null when none is (the box is then disabled). */
  meetingId: MeetingId | null;
  /** False while the meeting has no captions yet. */
  hasText: boolean;
  preferredLang: LangCode;
  onCite: (citation: AskCitation) => void;
};

export function AskPanel({ meetingId, hasText, preferredLang, onCite }: Props): React.JSX.Element {
  const api = useApi();
  const [state, dispatch] = useReducer(askReducer, meetingId, emptyAsk);
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => api.events.subscribe((event) => dispatch({ kind: 'event', event })), [api]);
  useEffect(() => {
    dispatch({ kind: 'meeting', meetingId });
    setOpen(false);
    if (!meetingId) return;
    let cancelled = false;
    api.assistant.askHistory(meetingId).then(
      (entries) => !cancelled && dispatch({ kind: 'history', meetingId, entries }),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [api, meetingId]);

  // The newest answer is at the bottom, like the captions.
  const pendingText = state.pending?.text ?? '';
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, state.entries.length, pendingText, state.pending?.status]);

  const busy = state.pending !== null && state.pending.status !== 'error';
  const ask = (question: string): void => {
    if (!meetingId || question === '' || busy) return;
    const id = newRequestId('ask');
    dispatch({ kind: 'asked', id, question });
    setOpen(true);
    setDraft('');
    api.assistant
      .ask({ requestId: id, meetingId, question, targetLang: preferredLang })
      .catch((err: unknown) => dispatch({ kind: 'rejected', id, message: failureMessage('Could not ask that.', err) }));
  };
  const cancel = (): void => {
    if (state.pending) void api.assistant.cancel(state.pending.id).catch(() => undefined);
  };
  const disabled = !meetingId || !hasText;
  const hasHistory = state.entries.length > 0 || state.pending !== null;

  return (
    <div
      className="ask"
      data-testid="ask"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          inputRef.current?.focus({ preventScroll: true });
        }
      }}
    >
      {open && hasHistory && (
        <section className="ask-panel" id={panelId} aria-label="Questions about this meeting" data-testid="ask-panel">
          <header className="ask-panel-head">
            <span>Ask about this meeting</span>
            <button type="button" className="explain-close" aria-label="Close the answers" onClick={() => setOpen(false)}>
              <span aria-hidden="true">✕</span>
            </button>
          </header>
          <div className="ask-scroll" ref={scrollRef}>
            {state.entries.map((entry) => (
              <article key={entry.id} className="ask-entry" data-testid="ask-entry" data-not-in-meeting={entry.notInMeeting || undefined}>
                <p className="ask-question">{entry.question}</p>
                <Answer text={entry.answer} citations={entry.citations} lang={entry.lang} onCite={onCite} />
              </article>
            ))}
            {state.pending && (
              <article className="ask-entry" data-testid="ask-pending" data-status={state.pending.status}>
                <p className="ask-question">{state.pending.question}</p>
                {state.pending.status === 'error' ? (
                  <p className="ask-answer explain-error" role="alert">
                    {state.pending.error}{' '}
                    <button type="button" className="turn-retry" onClick={() => ask(state.pending!.question)}>
                      Try again
                    </button>
                  </p>
                ) : state.pending.text === '' ? (
                  <p className="ask-answer explain-loading" role="status">
                    Reading the meeting…{' '}
                    <button type="button" className="turn-retry" onClick={cancel}>
                      Cancel
                    </button>
                  </p>
                ) : (
                  <Answer text={state.pending.text} citations={[]} lang={preferredLang} onCite={onCite} busy />
                )}
              </article>
            )}
          </div>
        </section>
      )}
      <form
        className="ask-form"
        onSubmit={(e) => {
          e.preventDefault();
          ask(draft.replace(/\s+/g, ' ').trim());
        }}
      >
        <input
          ref={inputRef}
          className="text-input ask-input"
          type="text"
          value={draft}
          maxLength={ASK_QUESTION_MAX}
          placeholder={disabled ? 'Ask about the meeting (no captions yet)' : 'Ask about this meeting…'}
          aria-label="Ask a question about this meeting"
          aria-controls={open ? panelId : undefined}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          // Earlier answers come back with a click in the box or an arrow key (not on focus alone:
          // Escape returns the focus here and must leave the panel closed).
          onClick={() => hasHistory && setOpen(true)}
          onKeyDown={(e) => {
            if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && hasHistory) setOpen(true);
          }}
        />
        <button type="submit" className="button" disabled={disabled || busy || draft.trim() === ''}>
          Ask
        </button>
      </form>
    </div>
  );
}

/** Answer text with its citations as buttons. Before the answer is complete the numbers are plain text. */
function Answer(props: { text: string; citations: readonly AskCitation[]; lang: LangCode; onCite: (citation: AskCitation) => void; busy?: boolean }): React.JSX.Element {
  return (
    <p className="ask-answer" lang={props.lang} aria-busy={props.busy || undefined}>
      {answerPieces(props.text, props.citations).map((piece, i) =>
        piece.kind === 'text' ? (
          <span key={i}>{piece.text}</span>
        ) : piece.citation ? (
          <button key={i} type="button" className="ask-cite" title="Show this sentence in the transcript" aria-label={`Source sentence ${piece.n}`} onClick={() => props.onCite(piece.citation!)}>
            {piece.n}
          </button>
        ) : props.busy ? (
          <span key={i} className="ask-cite ask-cite-pending">
            {piece.n}
          </span>
        ) : null,
      )}
    </p>
  );
}
