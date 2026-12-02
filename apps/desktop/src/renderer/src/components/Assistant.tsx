/**
 * M3 assistant in the full window: "Explain", a popover anchored to a sentence.
 * (An Ask citation is shown through the list's own scroll-to-source, see CaptionList.)
 *
 * Interaction, chosen so that nothing existing changes meaning:
 *  - a plain click on a finished sentence explains that sentence. It waits
 *    CLICK_SETTLE_MS first, and a double-click or a selection cancels it, so
 *    selecting text for copying never opens anything;
 *  - selecting a word or phrase inside one sentence shows a small "Explain"
 *    chip above the selection; pressing it explains the selection in its sentence;
 *  - the translate button and the speaker label are buttons in the turn's
 *    header and are not part of the text, so they are unaffected.
 *
 * The popover is `position: fixed` in its own layer: it never changes the
 * layout of the captions. It sits above the sentence when there is room (the
 * newest text is below), otherwise under it, follows the sentence when the
 * list scrolls, and closes on Escape, on a click elsewhere, or when the
 * sentence leaves the list.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { EXPLAIN_SELECTION_MAX, type LangCode, type MeetingId, type UtteranceId } from '@shared/index';
import { useApi } from '../api';
import { AssistantContext, type AssistantContextValue } from '../lib/assistantContext';
import { failureMessage } from '../lib/failures';
import { EXPLAIN_CLOSED, explainReducer } from '../state/assistant';

/** How long a click waits to see whether it is the first half of a double-click. */
export const CLICK_SETTLE_MS = 220;
const GAP_PX = 8;
const EDGE_PX = 12;

let nextRequest = 0;
const newRequestId = (kind: string): string => `${kind}-${Date.now().toString(36)}-${(nextRequest++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
export { newRequestId };

type Anchor = { element: HTMLElement; range: Range | null; utteranceId: UtteranceId };

/** The sentence's element now: a row can be re-rendered (or leave and re-enter the virtualized list) while a popover is open. */
function liveSentence(element: HTMLElement, utteranceId: UtteranceId): HTMLElement | null {
  if (element.isConnected) return element;
  return document.querySelector<HTMLElement>(`.turn-text-explainable .sentence[data-utterance-id="${CSS.escape(utteranceId)}"]`);
}
type Chip = { meetingId: MeetingId; utteranceId: UtteranceId; element: HTMLElement; range: Range; text: string; top: number; left: number };

type Props = {
  preferredLang: LangCode;
  children: React.ReactNode;
};

export function AssistantLayer({ preferredLang, children }: Props): React.JSX.Element {
  const api = useApi();
  const [state, dispatch] = useReducer(explainReducer, EXPLAIN_CLOSED);
  const stateRef = useRef(state);
  stateRef.current = state;
  const anchor = useRef<Anchor | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [chip, setChip] = useState<Chip | null>(null);
  const [place, setPlace] = useState<{ top: number; left: number; side: 'above' | 'below' } | null>(null);

  useEffect(() => api.events.subscribe((event) => dispatch({ kind: 'event', event })), [api]);

  const close = useCallback(() => {
    const current = stateRef.current;
    if (current.open && (current.status === 'loading' || current.status === 'streaming')) void api.assistant.cancel(current.requestId).catch(() => undefined);
    anchor.current = null;
    dispatch({ kind: 'close' });
  }, [api]);

  const open = useCallback(
    (target: { element: HTMLElement; range: Range | null; meetingId: MeetingId; utteranceId: UtteranceId; selection: string; label: string }) => {
      const current = stateRef.current;
      if (current.open && (current.status === 'loading' || current.status === 'streaming')) void api.assistant.cancel(current.requestId).catch(() => undefined);
      const requestId = newRequestId('explain');
      anchor.current = { element: target.element, range: target.range, utteranceId: target.utteranceId };
      setChip(null);
      dispatch({ kind: 'open', target: { requestId, meetingId: target.meetingId, utteranceId: target.utteranceId, selection: target.selection, label: target.label, lang: preferredLang } });
      api.assistant
        .explain({ requestId, meetingId: target.meetingId, utteranceId: target.utteranceId, ...(target.selection ? { selection: target.selection } : {}), targetLang: preferredLang })
        .then(
          (started) => dispatch({ kind: 'answered', requestId, cached: started.cached }),
          (err: unknown) => dispatch({ kind: 'rejected', requestId, message: failureMessage('Could not explain this.', err) }),
        );
    },
    [api, preferredLang],
  );

  const cancelSentenceClick = useCallback(() => {
    if (clickTimer.current) clearTimeout(clickTimer.current);
    clickTimer.current = null;
  }, []);
  const sentenceClicked = useCallback<AssistantContextValue['sentenceClicked']>(
    ({ element, meetingId, utteranceId }) => {
      cancelSentenceClick();
      clickTimer.current = setTimeout(() => {
        clickTimer.current = null;
        // A selection that appeared meanwhile means the click was the start of selecting.
        const sentence = liveSentence(element, utteranceId);
        if (!sentence || !window.getSelection()?.isCollapsed) return;
        open({ element: sentence, range: null, meetingId, utteranceId, selection: '', label: (sentence.textContent ?? '').trim() });
      }, CLICK_SETTLE_MS);
    },
    [cancelSentenceClick, open],
  );
  useEffect(() => cancelSentenceClick, [cancelSentenceClick]);

  // The "Explain" chip for a selection inside one sentence.
  useEffect(() => {
    const update = (): void => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) return setChip(null);
      cancelSentenceClick();
      const range = selection.getRangeAt(0);
      const start = (range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement)?.closest<HTMLElement>('.turn-text-explainable .sentence[data-utterance-id]');
      const end = (range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement)?.closest<HTMLElement>('.sentence[data-utterance-id]');
      const text = selection.toString().replace(/\s+/g, ' ').trim();
      // One sentence only: a selection across sentences is for copying.
      if (!start || start !== end || text === '' || text.length > EXPLAIN_SELECTION_MAX) return setChip(null);
      const meetingId = start.closest<HTMLElement>('[data-meeting-id]')?.dataset.meetingId;
      if (!meetingId) return setChip(null);
      // (jsdom has no geometry for ranges; the sentence's own box is close enough there.)
      const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : start.getBoundingClientRect();
      setChip({ meetingId, utteranceId: start.dataset.utteranceId!, element: start, range: range.cloneRange(), text, top: rect.top, left: rect.left + rect.width / 2 });
    };
    const onMouseUp = (): void => void setTimeout(update, 0); // after the browser settled the selection
    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.shiftKey || e.key === 'Shift') update();
    };
    const onSelectionChange = (): void => {
      if (window.getSelection()?.isCollapsed) setChip(null);
    };
    const hide = (): void => setChip(null);
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('scroll', hide, true);
    return () => {
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('scroll', hide, true);
    };
  }, [cancelSentenceClick]);

  // Where the popover goes: above the sentence if it fits under the top bar, otherwise below it.
  const reposition = useCallback(() => {
    const target = anchor.current;
    const popover = popoverRef.current;
    if (!target || !popover) return;
    const element = liveSentence(target.element, target.utteranceId);
    if (!element) return close(); // the row left the (virtualized) list
    if (element !== target.element) anchor.current = { ...target, element, range: null };
    target.element = element;
    const useRange = target.range !== null && target.range.startContainer.isConnected && typeof target.range.getBoundingClientRect === 'function';
    const rect = useRange ? target.range!.getBoundingClientRect() : (target.element.getClientRects()[0] ?? target.element.getBoundingClientRect());
    const last = useRange ? rect : (Array.from(target.element.getClientRects()).at(-1) ?? rect);
    const size = popover.getBoundingClientRect();
    const topLimit = (document.querySelector('.top-bar')?.getBoundingClientRect().bottom ?? 0) + EDGE_PX;
    const bottomLimit = (document.querySelector('.session-bar')?.getBoundingClientRect().top ?? window.innerHeight) - EDGE_PX;
    const above = rect.top - GAP_PX - size.height >= topLimit;
    let top = above ? rect.top - GAP_PX - size.height : last.bottom + GAP_PX;
    top = Math.max(topLimit, Math.min(top, Math.max(topLimit, bottomLimit - size.height)));
    const left = Math.max(EDGE_PX, Math.min(rect.left, window.innerWidth - size.width - EDGE_PX));
    setPlace((prev) => (prev && Math.abs(prev.top - top) < 0.5 && Math.abs(prev.left - left) < 0.5 ? prev : { top, left, side: above ? 'above' : 'below' }));
  }, [close]);

  const isOpen = state.open;
  const text = state.open ? state.text : '';
  const status = state.open ? state.status : null;
  useLayoutEffect(() => {
    if (isOpen) reposition();
    else setPlace(null);
  }, [isOpen, text, status, reposition]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      // Escape answers the popover and nothing else (the page behind would otherwise go back).
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('.explain-chip')) return;
      close();
    };
    const onMove = (): void => reposition();
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [isOpen, close, reposition]);

  /* ---- M4: explain from the keyboard ---- */
  const explainSentence = useCallback<NonNullable<AssistantContextValue['explainSentence']>>(
    ({ element, meetingId, utteranceId }) => {
      cancelSentenceClick();
      open({ element, range: null, meetingId, utteranceId, selection: '', label: (element.textContent ?? '').trim() });
    },
    [cancelSentenceClick, open],
  );
  /* ---- end M4 ---- */
  const value = useMemo<AssistantContextValue>(() => ({ sentenceClicked, cancelSentenceClick, explainSentence }), [sentenceClicked, cancelSentenceClick, explainSentence]);
  const retry = (): void => {
    if (!state.open || !anchor.current) return;
    open({ element: anchor.current.element, range: anchor.current.range, meetingId: state.meetingId, utteranceId: state.utteranceId, selection: state.selection, label: state.label });
  };

  return (
    <AssistantContext.Provider value={value}>
      {children}
      {chip && (
        <button
          type="button"
          className="explain-chip"
          data-testid="explain-chip"
          style={{ top: Math.max(4, chip.top - 30), left: chip.left }}
          // Keeps the selection: the chip must not take it away before the click arrives.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => open({ element: chip.element, range: chip.range, meetingId: chip.meetingId, utteranceId: chip.utteranceId, selection: chip.text, label: chip.text })}
        >
          Explain
        </button>
      )}
      {state.open && (
        <div
          ref={popoverRef}
          className="explain-popover"
          role="dialog"
          aria-modal="false"
          // M4: named by what is explained and described by the explanation, so a screen reader reads both when it opens.
          aria-label={`Explanation of: ${state.label.length > 80 ? `${state.label.slice(0, 79)}…` : state.label}`}
          aria-describedby="explain-popover-text"
          data-testid="explain-popover"
          data-status={state.status}
          data-side={place?.side}
          style={place ? { top: place.top, left: place.left } : { top: 0, left: 0, visibility: 'hidden' }}
        >
          <div className="explain-head">
            <span className="explain-what" title={state.label}>
              {state.label}
            </span>
            <button type="button" className="explain-close" aria-label="Close the explanation" onClick={close}>
              <span aria-hidden="true">✕</span>
            </button>
          </div>
          {state.status === 'error' ? (
            <p className="explain-text explain-error" role="alert" id="explain-popover-text">
              {state.error}{' '}
              <button type="button" className="turn-retry" onClick={retry}>
                Try again
              </button>
            </p>
          ) : (
            <p className="explain-text" id="explain-popover-text" lang={state.lang} aria-busy={state.status !== 'done' || undefined} aria-live="polite">
              {state.text === '' ? <span className="explain-loading">Explaining…</span> : state.text}
            </p>
          )}
          <span className="visually-hidden">Press Escape to close the explanation.</span>
        </div>
      )}
    </AssistantContext.Provider>
  );
}
