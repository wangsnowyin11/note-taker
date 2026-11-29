import { useRef, useState } from 'react';
import { MEETING_TITLE_MAX } from '@shared/index';

type EditorProps = {
  title: string;
  /** Shown in the empty field: the title an empty name resets to. */
  defaultTitle: string;
  /** Called with the trimmed text when it differs from `title`; empty means "reset to the default". */
  onSave: (title: string) => void;
  /** Called after Enter, Escape or losing the focus. */
  onClose: () => void;
};

/**
 * The text field of a meeting title being renamed. Same interaction as a
 * speaker rename: Enter saves, Escape cancels, an empty name resets, leaving
 * the field cancels.
 */
export function TitleEditor({ title, defaultTitle, onSave, onClose }: EditorProps): React.JSX.Element {
  return (
    <input
      className="title-edit-input"
      defaultValue={title}
      placeholder={defaultTitle}
      aria-label={`Meeting title. Enter saves, Escape cancels, empty resets to ${defaultTitle}.`}
      maxLength={MEETING_TITLE_MAX}
      ref={(input) => {
        if (input && document.activeElement !== input) {
          input.focus({ preventScroll: true });
          input.select();
        }
      }}
      onBlur={onClose}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const next = e.currentTarget.value.trim();
          if (next !== title) onSave(next);
          onClose();
        } else if (e.key === 'Escape') {
          // Escape answers the rename only; it does not also leave the page.
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    />
  );
}

type Props = {
  title: string;
  defaultTitle: string;
  onRename: (title: string) => void;
};

/** A meeting title that is renamed in place: click it (or Enter / Space on it) to edit. */
export function EditableTitle({ title, defaultTitle, onRename }: Props): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  if (editing) {
    return (
      <TitleEditor
        title={title}
        defaultTitle={defaultTitle}
        onSave={onRename}
        onClose={() => {
          setEditing(false);
          requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: true }));
        }}
      />
    );
  }
  return (
    <button
      ref={buttonRef}
      type="button"
      className="title-edit-button"
      title="Rename this meeting"
      aria-label={`${title}. Rename meeting`}
      onClick={() => setEditing(true)}
    >
      {title}
    </button>
  );
}
