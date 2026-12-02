/**
 * Input levels and the silent-input hint (M4-A).
 *
 * `LevelMeter` is a pair of small bars, one per channel, next to the listening
 * indicator. It has a fixed size whatever it shows, so nothing around it moves.
 * `AudioHintNotice` says why captions may not be coming and how to fix it; it
 * is placed outside the caption column (the side region's notice strip, the
 * overlay's bar), never in or over the captions.
 */
import type { AudioHint, AudioHintCode, ChannelLevel, OnboardingStepId } from '@shared/index';

export const CHANNEL_NAMES: Record<number, { short: string; long: string }> = {
  0: { short: 'Mic', long: 'Microphone' },
  1: { short: 'Mac', long: "This Mac's sound" },
};

/**
 * Bar length for a peak, 0 to 1. Speech peaks sit between about -40 and -6 dBFS, so the
 * scale is in decibels: -60 dBFS and below is an empty bar, 0 dBFS a full one.
 */
export function levelFraction(peak: number): number {
  if (!(peak > 0)) return 0;
  const db = 20 * Math.log10(Math.min(1, peak));
  return Math.max(0, Math.min(1, (db + 60) / 60));
}

type MeterProps = {
  /** null: nothing is capturing; the meter then renders nothing. */
  channels: ChannelLevel[] | null;
  /** `labelled`: a row per channel with its name (onboarding). Default: bars only, names in the tooltip. */
  variant?: 'compact' | 'labelled';
};

export function LevelMeter({ channels, variant = 'compact' }: MeterProps): React.JSX.Element | null {
  if (!channels || channels.length === 0) return null;
  const summary = channels.map((level) => `${CHANNEL_NAMES[level.channel]?.long ?? `Channel ${level.channel}`}: ${level.flat ? 'no signal' : level.peak < 0.01 ? 'quiet' : 'sound'}`).join('. ');
  return (
    <span className="level-meter" data-variant={variant} data-testid="level-meter" role="img" aria-label={`Input levels. ${summary}`} title={summary}>
      {channels.map((level) => (
        <span key={level.channel} className="level-row" data-channel={level.channel} data-flat={level.flat}>
          {variant === 'labelled' && <span className="level-name">{CHANNEL_NAMES[level.channel]?.long ?? `Channel ${level.channel}`}</span>}
          <span className="level-track" aria-hidden="true">
            <span className="level-fill" style={{ transform: `scaleX(${levelFraction(level.peak).toFixed(3)})` }} />
          </span>
          {variant === 'labelled' && <span className="level-state">{level.flat ? 'no signal' : level.peak < 0.01 ? 'quiet' : 'sound'}</span>}
        </span>
      ))}
    </span>
  );
}

export type HintCopy = {
  /** A few words, for a one-row strip and the overlay. */
  short: string;
  /** The likely cause and the fix. */
  long: string;
  /** The onboarding step that fixes it, when one does. */
  step: OnboardingStepId | null;
};

export const HINT_COPY: Record<AudioHintCode, HintCopy> = {
  'system-audio-zeros': {
    short: 'No sound from this Mac',
    long: "No sound from this Mac has arrived yet. If someone is speaking in the meeting, Note Taker is probably not allowed to record system audio: turn it on under Privacy & Security > Screen & System Audio Recording, then start again. If the meeting is in the room with you, choose \"In room\".",
    step: 'permissions',
  },
  'mic-zeros': {
    short: 'No signal from the microphone',
    long: 'The microphone is delivering only silence. Check that the right input device is selected and not muted in System Settings > Sound > Input, and that Note Taker is allowed to use the microphone.',
    step: 'permissions',
  },
  'no-sound': {
    short: 'Nothing heard yet',
    long: 'Nothing loud enough to be speech has been heard since Start. If people are talking, check the meeting type (Online, In room, Hybrid) and the input device in System Settings > Sound.',
    step: null,
  },
};

type HintProps = {
  hint: AudioHint | null;
  /** Opens setup at the step that fixes it. Without it the hint only explains. */
  onFix?: (step: OnboardingStepId) => void;
};

/** For the side region's notice strip: the full text on a wide window, the short one on a narrow one (styles.css). */
export function AudioHintNotice({ hint, onFix }: HintProps): React.JSX.Element | null {
  if (!hint) return null;
  const copy = HINT_COPY[hint.code];
  return (
    <div className="audio-hint" role="status" data-testid="audio-hint" data-hint={hint.code} title={copy.long}>
      <span className="audio-hint-text">
        <span className="audio-hint-long">{copy.long}</span>
        <span className="audio-hint-short" aria-hidden="true">
          {copy.short}
        </span>
      </span>
      {copy.step && onFix && (
        <button type="button" className="button" onClick={() => onFix(copy.step!)}>
          Check setup
        </button>
      )}
    </div>
  );
}
