/**
 * M3 "Ask": the Ask tab of the side region (SideRegion.tsx). This meeting's
 * questions with their answers (streamed), newest at the bottom, and the box
 * to ask the next one under them. Citations in an answer are buttons: pressing
 * one brings the sentence into view and marks it.
 *
 * It is never drawn over the captions (M3-D-03), so it can stay open while
 * the meeting goes on and while the user follows citations into the transcript.
 * It stays mounted while another tab shows, so an answer being written is kept.
 */
import { useEffect, useReducer, useRef, useState } from 'react';
import { ASK_QUESTION_MAX, type AskCitation, type LangCode, type MeetingId } from '@shared/index';
import { useApi } from '../api';
import { answerPieces } from '../lib/askText';
import { failureMessage } from '../lib/failures';
import { askReducer, emptyAsk } from '../state/assistant';
import { newRequestId } from './Assistant';

type Props = {
  /** True while the Ask tab shows. */
  showing?: boolean;
  /** Changes when the user asked for the question box (the "Ask" button): the box takes the focus. */
  focusNonce?: number;
  /** The meeting on screen, or null when none is (the box is then disabled). */
  meetingId: MeetingId | null;
  /** False while the meeting has no captions yet. */
  hasText: boolean;
  preferredLang: LangCode;
  onCite: (citation: AskCitation) => void;
};

export function AskPanel({ meetingId, hasText, preferredLang, onCite, showing = true, focusNonce = 0 }: Props): React.JSX.Element {
  const api = useApi();
  const [state, dispatch] = useReducer(askReducer, meetingId, emptyAsk);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => api.events.subscribe((event) => dispatch({ kind: 'event', event })), [api]);
  useEffect(() => {
    dispatch({ kind: 'meeting', meetingId });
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
  }, [showing, state.entries.length, pendingText, state.pending?.status]);

  useEffect(() => {
    if (focusNonce > 0 && showing) inputRef.current?.focus({ preventScroll: true });
  }, [focusNonce, showing]);

  const busy = state.pending !== null && state.pending.status !== 'error';
  const ask = (question: string): void => {
    if (!meetingId || question === '' || busy) return;
    const id = newRequestId('ask');
    dispatch({ kind: 'asked', id, question });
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
    <div className="ask" data-testid="ask">
        <section className="ask-panel" aria-label="Questions about this meeting" data-testid="ask-panel">
          <div className="ask-scroll" ref={scrollRef}>
            {!hasHistory && (
              <p className="muted ask-empty" data-testid="ask-empty">
                {disabled
                  ? 'Questions about the meeting can be asked here once it has captions.'
                  : 'Ask anything about this meeting. The answer comes from what was said, with links to the sentences.'}
              </p>
            )}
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
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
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
