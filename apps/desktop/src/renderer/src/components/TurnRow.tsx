import { memo, useEffect, useRef, useState } from 'react';
import type { LangCode, Speaker, SpeakerKey } from '@shared/index';
import { useApi } from '../api';
import { useAssistant } from '../lib/assistantContext';
import { failureMessage } from '../lib/failures';
import { formatElapsed, formatTurnTime } from '../lib/format';
import { langBadge, langName } from '../lib/langs';
import { sentenceSeparator } from '../lib/text';
import { turnDisplay, type TurnDisplay } from '../lib/turnDisplay';
import type { TurnView } from '../state/transcript';
import { SpeakerLabel } from './SpeakerLabel';

type Props = {
  view: TurnView;
  speaker: Speaker | undefined;
  /** Wall-clock start of the meeting, to show turn times as clock times. */
  meetingStartedAt: number | null;
  preferredLang: LangCode;
  onRename?: (speakerKey: SpeakerKey, displayName: string | null) => void;
};

/**
 * One turn: speaker, start time, the translate button, then the turn's text.
 *
 * The text is either the source or the translation, never both: clicking the
 * button swaps it in place and clicking again swaps back. While a translation
 * is on its way, each sentence shows its original in the grey in-progress
 * style until its own translation starts to arrive: the turn never collapses
 * to nothing, and in a turn kept in translation a new sentence is never shown
 * as finished source text and then rewritten. A sentence whose translation
 * failed is finished source text, with the retry under the turn.
 * The in-progress line is always in the source language and always uses the
 * same font metrics as finalized text.
 *
 * The row needs nothing from its parent for translation: it sends the
 * commands itself (`useApi`) and renders what the reducer put in `view`.
 */
export const TurnRow = memo(function TurnRow({ view, speaker, meetingStartedAt, preferredLang, onRename }: Props) {
  const { turn, partial } = view;
  const display = turnDisplay(view, preferredLang);
  const { failure, toggle, retry } = useTurnTranslation(view, display, preferredLang);
  const shown = display.sentences;
  const lastShown = shown.at(-1)?.text ?? '';
  // A switch main refused is said whatever the turn shows; a failed translation only matters in translated view.
  const error = failure ?? (display.showing === 'preferred' ? (display.error?.message ?? null) : null);

  /* ---- M3 assistant: explain on click, and the sentence an Ask citation points at ---- */
  const assistant = useAssistant();
  const cited = assistant?.focus?.turnId === turn.id ? assistant.focus.utteranceId : null;
  // A plain click on a finished sentence asks for its explanation. A click that is part of selecting text
  // (a drag, a double-click) is not one: the selection gets its own "Explain" chip instead.
  const onTextClick = (e: React.MouseEvent<HTMLParagraphElement>): void => {
    if (!assistant || e.detail !== 1 || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (!window.getSelection()?.isCollapsed) return;
    const sentence = (e.target as HTMLElement).closest<HTMLElement>('.sentence[data-utterance-id]');
    if (sentence) assistant.sentenceClicked({ element: sentence, meetingId: turn.meetingId, utteranceId: sentence.dataset.utteranceId! });
  };
  /* ---- end M3 assistant ---- */

  return (
    <article className="turn" data-testid="turn" data-turn-id={turn.id} data-meeting-id={turn.meetingId} data-display={display.showing}>
      <header className="turn-head">
        <SpeakerLabel speaker={speaker} fallback={turn.speakerKey} onRename={onRename} />
        <time className="turn-time" title={`${formatElapsed(turn.startMs)} into the meeting`}>
          {formatTurnTime(turn.startMs, meetingStartedAt)}
        </time>
        {/* The slot always takes its space, so a turn with a button and one without line up. */}
        <span className="turn-slot" data-slot="translate">
          {display.canTranslate && <TranslateButton display={display} sourceLang={turn.sourceLang} preferredLang={preferredLang} onClick={toggle} />}
        </span>
      </header>
      {/* dir="auto": a right-to-left turn (Arabic, Hebrew) is laid out from the right, whatever the UI language. */}
      <p
        className={assistant ? 'turn-text turn-text-explainable' : 'turn-text'}
        lang={turn.sourceLang}
        dir="auto"
        aria-busy={display.busy || undefined}
        onClick={assistant ? onTextClick : undefined}
        onDoubleClick={assistant ? () => assistant.cancelSentenceClick() : undefined}
      >
        {shown.map((sentence, i) => (
          <span
            key={sentence.id}
            className={`sentence${sentence.state === 'waiting' ? ' sentence-waiting' : ''}${cited === sentence.id ? ' sentence-cited' : ''}`}
            lang={sentence.lang}
            data-utterance-id={sentence.id}
            data-state={sentence.state}
          >
            {i > 0 && sentenceSeparator(shown[i - 1]!.text, sentence.text)}
            {sentence.text}
          </span>
        ))}
        {partial !== '' && (
          <span className="partial" data-testid="partial" lang={turn.sourceLang}>
            {sentenceSeparator(lastShown, partial)}
            {partial}
          </span>
        )}
      </p>
      {error && (
        <p className="turn-error" role="alert" data-testid="translation-error">
          <span>{error}</span>
          <button type="button" className="turn-retry" onClick={retry}>
            Try again
          </button>
        </p>
      )}
    </article>
  );
});

/** Labelled with the language a click switches to: the preferred one, or back to the turn's own. */
function TranslateButton(props: { display: TurnDisplay; sourceLang: LangCode; preferredLang: LangCode; onClick: () => void }): React.JSX.Element {
  const { display, sourceLang, preferredLang, onClick } = props;
  // What the reader sees, not what was asked for: after a failure the turn is in its original again.
  const translated = display.reads === 'preferred';
  const target = translated ? sourceLang : preferredLang;
  const label = translated ? `Show the original (${langName(sourceLang)})` : `Show this turn in ${langName(preferredLang)}`;
  return (
    <button
      type="button"
      className="translate-button"
      data-testid="translate-button"
      data-busy={display.busy || undefined}
      aria-pressed={translated}
      aria-label={display.busy ? `${label}. Translating…` : label}
      title={label}
      lang={target}
      onClick={onClick}
    >
      {langBadge(target)}
    </button>
  );
}

/** How long a row waits for main to announce a translation before asking for the missing sentences itself. */
export const AUTO_REQUEST_AFTER_MS = 150;

/**
 * The turn's translation commands. The view changes when the event comes back
 * from main (`turn.displayLang`), the same way for every window.
 *
 * A turn can be in translated view with sentences nobody is translating: after
 * a restart in the middle of a turn, or when "my language" was changed. The
 * row asks for them once when it is shown (rows are virtualized, so this only
 * happens for turns the user actually scrolls to).
 */
function useTurnTranslation(view: TurnView, display: TurnDisplay, preferredLang: LangCode): { failure: string | null; toggle: () => void; retry: () => void } {
  const api = useApi();
  const { id: turnId, meetingId } = view.turn;
  /** A command main rejected outright (as opposed to a translation that failed, which arrives as an event). */
  const [failure, setFailure] = useState<string | null>(null);
  const requested = useRef<string | null>(null);

  const request = (reason: 'retry' | 'auto'): void => {
    setFailure(null);
    api.translation
      .request({ meetingId, turnId, targetLang: preferredLang, reason })
      .catch((err: unknown) => setFailure(failureMessage('Could not translate this turn.', err)));
  };

  const missingKey = display.showing === 'preferred' && display.missing.length > 0 ? `${preferredLang}\n${display.missing.join('\n')}` : null;
  useEffect(() => {
    if (missingKey === null || requested.current === missingKey) return;
    // Right after a click (in this window or another) main is already on it and says so within
    // milliseconds (`translation.requested`), which empties `missing` and cancels this timer.
    const timer = setTimeout(() => {
      requested.current = missingKey;
      request('auto');
    }, AUTO_REQUEST_AFTER_MS);
    return () => clearTimeout(timer);
    // `request` only reads stable values (ids, the api, the language in the key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missingKey]);

  const toggle = (): void => {
    setFailure(null);
    requested.current = null;
    // Set to translated view but reading as the original (everything failed): the button offers the translation, so a click tries again.
    if (display.showing === 'preferred' && display.reads === 'source') {
      request('retry');
      return;
    }
    const next = display.showing === 'preferred' ? 'source' : 'preferred';
    api.translation
      .setDisplayLang({ meetingId, turnIds: [turnId], displayLang: next, targetLang: preferredLang })
      .catch((err: unknown) => setFailure(failureMessage('Could not translate this turn.', err)));
  };

  return { failure, toggle, retry: () => request('retry') };
}
