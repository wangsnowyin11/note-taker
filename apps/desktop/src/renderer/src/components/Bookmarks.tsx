import { useEffect, useRef, useState } from 'react';
import { BOOKMARK_LABEL_MAX, formatTimelinePosition, type StoredBookmark } from '@shared/index';

type ButtonProps = {
  /** Bookmarks of the meeting in session so far. */
  count: number;
  onAdd: () => void;
  /** Smaller, icon only (the overlay). */
  compact?: boolean;
  /** The shortcut, for the tooltip. */
  shortcut?: string | null;
};

/**
 * "This moment matters": one press marks the current point of the meeting.
 * The button confirms it briefly, also when the mark came from the hotkey.
 */
export function BookmarkButton({ count, onAdd, compact = false, shortcut }: ButtonProps): React.JSX.Element {
  const [flash, setFlash] = useState(false);
  const seen = useRef(count);
  useEffect(() => {
    if (count > seen.current) {
      setFlash(true);
      const timer = setTimeout(() => setFlash(false), 1600);
      seen.current = count;
      return () => clearTimeout(timer);
    }
    seen.current = count;
    return undefined;
  }, [count]);
  const title = `Bookmark this moment${shortcut ? ` (${shortcut})` : ''}`;
  return (
    <button
      type="button"
      className={compact ? 'overlay-button bookmark-button' : 'button bookmark-button'}
      data-flash={flash}
      data-testid="bookmark-button"
      aria-label={title}
      title={title}
      onClick={onAdd}
    >
      <span aria-hidden="true">{flash ? '★' : '☆'}</span>
      {!compact && <span className="bookmark-text">{flash ? 'Marked' : 'Bookmark'}</span>}
      {count > 0 && <span className="bookmark-count">{count}</span>}
      {/* Announced, but not a second "status" region next to the listening indicator. */}
      <span className="visually-hidden" aria-live="polite">
        {flash ? 'Bookmarked' : ''}
      </span>
    </button>
  );
}

type ListProps = {
  bookmarks: readonly StoredBookmark[];
  onShow: (bookmark: StoredBookmark) => void;
  onLabel: (bookmark: StoredBookmark, label: string) => void;
  onRemove: (bookmark: StoredBookmark) => void;
};

/** A meeting's bookmarks: time, a short label that can be written afterwards, and the way to the transcript. */
export function BookmarkList({ bookmarks, onShow, onLabel, onRemove }: ListProps): React.JSX.Element {
  if (bookmarks.length === 0) {
    return (
      <p className="muted bookmarks-empty">
        No bookmarks in this meeting. During a meeting, press Bookmark (or its shortcut) when something matters; it is marked in the
        transcript and picked up in the notes.
      </p>
    );
  }
  return (
    <ul className="bookmark-list">
      {bookmarks.map((bookmark) => (
        <li key={bookmark.id} className="bookmark-item" data-testid="bookmark-item">
          <button type="button" className="citation" title="Show this moment in the transcript" onClick={() => onShow(bookmark)}>
            {formatTimelinePosition(bookmark.atMs)}
          </button>
          <input
            className="text-input bookmark-label"
            defaultValue={bookmark.label}
            key={`${bookmark.id}:${bookmark.label}`}
            placeholder="Add a short label"
            aria-label={`Label of the bookmark at ${formatTimelinePosition(bookmark.atMs)}`}
            maxLength={BOOKMARK_LABEL_MAX}
            onBlur={(e) => {
              if (e.currentTarget.value.trim() !== bookmark.label) onLabel(bookmark, e.currentTarget.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              else if (e.key === 'Escape') {
                // Escape gives the label back as it was; it does not also leave the page.
                e.preventDefault();
                e.stopPropagation();
                e.currentTarget.value = bookmark.label;
                e.currentTarget.blur();
              }
            }}
          />
          <button type="button" className="button button-quiet" aria-label={`Remove the bookmark at ${formatTimelinePosition(bookmark.atMs)}`} onClick={() => onRemove(bookmark)}>
            Remove
          </button>
        </li>
      ))}
    </ul>
  );
}
