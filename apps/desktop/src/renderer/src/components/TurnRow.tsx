import { memo } from 'react';
import { sameLang, type LangCode, type Speaker, type SpeakerKey } from '@shared/index';
import { FEATURES } from '../features';
import { formatElapsed, formatTurnTime } from '../lib/format';
import { langBadge, langLabel } from '../lib/langs';
import { sentenceSeparator } from '../lib/text';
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
 * One turn: speaker, start time, finalized sentences, then the in-progress
 * line in grey. The in-progress line uses exactly the same font metrics as
 * finalized text, so finalizing it changes its colour and nothing else.
 */
export const TurnRow = memo(function TurnRow({ view, speaker, meetingStartedAt, preferredLang, onRename }: Props) {
  const { turn, utterances, partial } = view;
  const lastFinal = utterances.at(-1)?.text ?? '';
  return (
    <article className="turn" data-testid="turn" data-turn-id={turn.id}>
      <header className="turn-head">
        <SpeakerLabel speaker={speaker} fallback={turn.speakerKey} onRename={onRename} />
        <time className="turn-time" title={`${formatElapsed(turn.startMs)} into the meeting`}>
          {formatTurnTime(turn.startMs, meetingStartedAt)}
        </time>
        {/*
          Reserved for the M2 translate button. The slot always takes its
          space, so adding the button later does not move anything. The button
          belongs to turns whose language differs from the preferred one.
        */}
        <span className="turn-slot" data-slot="translate">
          {FEATURES.translateButton && !sameLang(turn.sourceLang, preferredLang) && (
            <button
              type="button"
              className="translate-button"
              disabled
              aria-label={`Translate this turn to ${langLabel(preferredLang)} (not available yet)`}
            >
              {langBadge(preferredLang)}
            </button>
          )}
        </span>
      </header>
      {/* dir="auto": a right-to-left turn (Arabic, Hebrew) is laid out from the right, whatever the UI language. */}
      <p className="turn-text" lang={turn.sourceLang} dir="auto">
        {utterances.map((utterance, i) => (
          <span key={utterance.id} className="sentence" data-utterance-id={utterance.id}>
            {i > 0 && sentenceSeparator(utterances[i - 1]!.text, utterance.text)}
            {utterance.text}
          </span>
        ))}
        {partial !== '' && (
          <span className="partial" data-testid="partial">
            {sentenceSeparator(lastFinal, partial)}
            {partial}
          </span>
        )}
      </p>
    </article>
  );
});
