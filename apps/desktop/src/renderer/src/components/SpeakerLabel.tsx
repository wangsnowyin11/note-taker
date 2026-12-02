import { useRef, useState } from 'react';
import { speakerLabel, type Speaker, type SpeakerKey } from '@shared/index';
import { speakerColorClass } from '../lib/speakers';

type Props = {
  speaker: Speaker | undefined;
  /** Shown when the speaker record is not known yet (should not happen in practice). */
  fallback: SpeakerKey;
  /** `null` resets to the default label. Omit to make the label read-only. */
  onRename?: (speakerKey: SpeakerKey, displayName: string | null) => void;
  /**
   * M4 "this is me": marks or unmarks this speaker as the user for the whole
   * meeting. Omit where it does not apply (an Online meeting: the microphone is always "Me").
   */
  onSetSelf?: (speakerKey: SpeakerKey, isSelf: boolean) => void;
};

/**
 * A speaker's name in their colour. Click (or Enter / Space) to rename inline:
 * Enter saves, Escape cancels, an empty name resets to the default label.
 * The editor has the same box as the label, so the row does not change height.
 */
export function SpeakerLabel({ speaker, fallback, onRename, onSetSelf }: Props): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const label = speaker ? speakerLabel(speaker) : fallback;
  const color = speakerColorClass(speaker);

  if (!speaker || !onRename) {
    return <span className={`speaker-label ${color}`}>{label}</span>;
  }

  if (editing) {
    const defaultLabel = speakerLabel({ ...speaker, displayName: null });
    const close = (): void => {
      setEditing(false);
      // Give focus back to the label so keyboard users stay where they were.
      // preventScroll: the row may have scrolled away meanwhile, and focus must not drag the list back.
      requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: true }));
    };
    return (
      <input
        className={`speaker-input ${color}`}
        defaultValue={speaker.displayName ?? ''}
        placeholder={defaultLabel}
        aria-label={`Name for ${label}. Enter saves, Escape cancels, empty resets to ${defaultLabel}.`}
        maxLength={60}
        ref={(input) => {
          // Not `autoFocus`: focusing must never scroll the caption list.
          if (input && document.activeElement !== input) {
            input.focus({ preventScroll: true });
            input.select();
          }
        }}
        spellCheck={false}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            const name = e.currentTarget.value.trim();
            if (name !== (speaker.displayName ?? '')) onRename(speaker.speakerKey, name === '' ? null : name);
            close();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      />
    );
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`speaker-label speaker-button ${color}`}
        title="Rename this speaker for the whole meeting"
        aria-label={`${label}. Rename speaker`}
        onClick={() => setEditing(true)}
      >
        {label}
      </button>
      {/* M4 "this is me": shown on hover or keyboard focus of the turn's header; takes no room otherwise. */}
      {onSetSelf && (
        <button
          type="button"
          className="speaker-me-button"
          data-testid="speaker-me"
          aria-pressed={speaker.isSelf}
          title={speaker.isSelf ? 'This speaker is marked as you in this meeting. Click to unmark.' : 'Mark this speaker as you for the whole meeting'}
          aria-label={speaker.isSelf ? `${label} is marked as me. Unmark` : `${label}: this is me`}
          onClick={() => onSetSelf(speaker.speakerKey, !speaker.isSelf)}
        >
          {speaker.isSelf ? 'Not me' : 'This is me'}
        </button>
      )}
    </>
  );
}
