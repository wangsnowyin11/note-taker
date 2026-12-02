import { useCallback, useEffect, useState } from 'react';
import { defaultMeetingTitle, formatTimelinePosition, SEARCH_QUERY_MAX, type Meeting, type MeetingId, type SearchResults, type SessionMode } from '@shared/index';
import { useApi } from '../api';
import { failureMessage } from '../lib/failures';
import { formatDateTime, formatDuration } from '../lib/format';
import { TitleEditor } from './EditableTitle';
import { SCENARIO_LABELS } from './SessionBar';

type Props = {
  /** The meeting in session, if any: it cannot be deleted and opens in the live view. */
  activeMeetingId: MeetingId | null;
  /** Mode of the session in progress, which says whether the active meeting is a replay. */
  activeMode?: SessionMode | null;
  /** `target`: a sentence to open the transcript at (a search result), or (M4) the notes tab for a match in the notes. */
  onOpen: (id: MeetingId, target?: { utteranceId?: string; tab?: 'notes' }) => void;
};

export function meetingDuration(meeting: Meeting, isActive: boolean): string {
  if (meeting.endedAt !== null) return formatDuration(meeting.endedAt - meeting.startedAt);
  return isActive ? 'In progress' : 'Not finished';
}

/**
 * What kind of meeting an entry is, as far as the stored data says: the
 * scenario always; "Replay" when the meeting records its mode (or is the
 * replay in session); "Audio kept" when raw audio is on disk for it.
 */
export function MeetingKind({ meeting, mode }: { meeting: Meeting; mode?: SessionMode | null }): React.JSX.Element {
  const isReplay = (meeting.mode ?? mode) === 'replay';
  return (
    <span className="meeting-kind">
      <span className="badge" title={SCENARIO_LABELS[meeting.scenario]?.hint}>
        {SCENARIO_LABELS[meeting.scenario]?.label ?? meeting.scenario}
      </span>
      {isReplay && (
        <span className="badge" title="Played from a saved event log, not captured from a live meeting.">
          Replay
        </span>
      )}
      {meeting.audioDir !== null && (
        <span className="badge badge-warn" title="Raw audio of this meeting is saved on this Mac. Deleting the meeting deletes it.">
          Audio kept
        </span>
      )}
    </span>
  );
}

/** Past meetings, newest first. Search belongs to a later phase. */
export function MeetingsView({ activeMeetingId, activeMode, onOpen }: Props): React.JSX.Element {
  const api = useApi();
  const [meetings, setMeetings] = useState<Meeting[] | null>(null);
  const [confirming, setConfirming] = useState<MeetingId | null>(null);
  const [renaming, setRenaming] = useState<MeetingId | null>(null);
  const [error, setError] = useState<string | null>(null);
  /* ---- M3 "After the meeting": search across every meeting ---- */
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResults | null>(null);
  const searching = query.trim() !== '';
  useEffect(() => {
    const text = query.trim();
    if (text === '') {
      setResults(null);
      return;
    }
    let cancelled = false;
    // A short pause, so typing a word is one search, not one per letter.
    const timer = setTimeout(() => {
      api.search.meetings({ query: text }).then(
        (found) => !cancelled && setResults(found),
        (err: unknown) => !cancelled && setError(failureMessage('Could not search.', err)),
      );
    }, 160);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, query]);
  /* ---- end "After the meeting" ---- */

  const reload = useCallback(() => {
    api.meetings.list().then(setMeetings, (err: unknown) => setError(failureMessage('Could not load the meetings.', err)));
  }, [api]);
  // Reload when a session starts or ends, so the list and durations stay current.
  useEffect(reload, [reload, activeMeetingId]);

  // A rename, from this window or another, arrives as an event.
  useEffect(
    () =>
      api.events.subscribe((event) => {
        if (event.type !== 'meeting.renamed') return;
        setMeetings((list) => list?.map((m) => (m.id === event.meetingId ? { ...m, title: event.title } : m)) ?? null);
      }),
    [api],
  );

  const rename = (id: MeetingId, title: string): void => {
    api.meetings.rename({ meetingId: id, title }).then(
      () => setError(null),
      (err: unknown) => setError(failureMessage('Could not rename the meeting.', err)),
    );
  };
  const closeRename = (id: MeetingId): void => {
    setRenaming(null);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-rename-for="${CSS.escape(id)}"]`)?.focus());
  };

  const remove = (id: MeetingId): void => {
    api.meetings.delete(id).then(
      () => {
        setConfirming(null);
        setError(null);
        setMeetings((list) => list?.filter((m) => m.id !== id) ?? null);
      },
      (err: unknown) => setError(failureMessage('Could not delete the meeting.', err)),
    );
  };
  const cancel = (id: MeetingId): void => {
    setConfirming(null);
    // Back to where the question was asked from.
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-delete-for="${CSS.escape(id)}"]`)?.focus());
  };

  return (
    <section className="page" aria-labelledby="meetings-title">
      <header className="page-head">
        <h1 id="meetings-title">Meetings</h1>
        <input
          className="text-input meeting-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search in all meetings"
          aria-label="Search in all meetings"
          maxLength={SEARCH_QUERY_MAX}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query !== '') {
              // Escape clears the search first.
              e.preventDefault();
              e.stopPropagation();
              setQuery('');
            }
          }}
        />
      </header>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {searching ? (
        <SearchResultsList results={results} query={query.trim()} activeMeetingId={activeMeetingId} activeMode={activeMode} onOpen={onOpen} />
      ) : meetings === null ? (
        <p className="muted">Loading…</p>
      ) : meetings.length === 0 ? (
        <p className="muted">No meetings yet. A meeting is saved here when you press Start.</p>
      ) : (
        <ul className="meeting-list">
          {meetings.map((meeting) => {
            const isActive = meeting.id === activeMeetingId;
            return (
              <li key={meeting.id} className="meeting-item" data-testid="meeting-item">
                {confirming === meeting.id ? (
                  <div
                    className="meeting-confirm"
                    role="alertdialog"
                    aria-label={`Delete ${meeting.title}?`}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        cancel(meeting.id);
                      }
                    }}
                  >
                    <p>
                      Delete <strong>{meeting.title}</strong>? Its transcript and any kept audio are removed for good.
                    </p>
                    {/* Cancel has the focus: Enter must not delete. */}
                    <button type="button" className="button" autoFocus onClick={() => cancel(meeting.id)}>
                      Cancel
                    </button>
                    <button type="button" className="button button-danger" onClick={() => remove(meeting.id)}>
                      Delete
                    </button>
                  </div>
                ) : renaming === meeting.id ? (
                  <div className="meeting-open meeting-renaming">
                    <TitleEditor
                      title={meeting.title}
                      defaultTitle={defaultMeetingTitle(meeting.startedAt)}
                      onSave={(title) => rename(meeting.id, title)}
                      onClose={() => closeRename(meeting.id)}
                    />
                    <span className="meeting-meta">Enter saves · Escape cancels · empty resets to the default title</span>
                  </div>
                ) : (
                  <>
                    <button type="button" className="meeting-open" onClick={() => onOpen(meeting.id)}>
                      <span className="meeting-title">{meeting.title}</span>
                      <span className="meeting-meta">
                        {formatDateTime(meeting.startedAt)} · {meetingDuration(meeting, isActive)}
                      </span>
                      <MeetingKind meeting={meeting} mode={isActive ? activeMode : null} />
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      aria-label={`Rename ${meeting.title}`}
                      data-rename-for={meeting.id}
                      onClick={() => setRenaming(meeting.id)}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      disabled={isActive}
                      title={isActive ? 'Stop the session before deleting this meeting' : undefined}
                      aria-label={`Delete ${meeting.title}`}
                      data-delete-for={meeting.id}
                      onClick={() => setConfirming(meeting.id)}
                    >
                      Delete
                    </button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/* ---- M3 "After the meeting": search results ---- */

/** Text with the matched places marked. */
export function Highlighted({ text, ranges }: { text: string; ranges: readonly [number, number][] }): React.JSX.Element {
  const parts: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach(([start, end], i) => {
    if (start > at) parts.push(text.slice(at, start));
    parts.push(<mark key={i}>{text.slice(start, end)}</mark>);
    at = end;
  });
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
}

type SearchListProps = {
  results: SearchResults | null;
  query: string;
  activeMeetingId: MeetingId | null;
  activeMode?: SessionMode | null;
  onOpen: Props['onOpen'];
};

/** Matches grouped by meeting, newest first; a sentence opens the transcript at that sentence. */
function SearchResultsList({ results, query, activeMeetingId, activeMode, onOpen }: SearchListProps): React.JSX.Element {
  if (!results || results.query !== query) return <p className="muted">Searching…</p>;
  if (results.groups.length === 0) return <p className="muted" data-testid="search-empty">No meeting mentions “{query}”.</p>;
  const total = results.groups.reduce((n, g) => n + g.totalHits, 0);
  // M4: matches in notes and key points are counted apart, so the sentence count stays what it was.
  const inNotes = results.groups.reduce((n, g) => n + (g.totalNotesHits ?? 0), 0);
  const inKeyPoints = results.groups.reduce((n, g) => n + (g.totalKeyPointHits ?? 0), 0);
  return (
    <div data-testid="search-results">
      <p className="muted search-summary" role="status">
        {total} {total === 1 ? 'sentence' : 'sentences'}
        {inNotes > 0 ? `, ${inNotes} ${inNotes === 1 ? 'line' : 'lines'} of notes` : ''}
        {inKeyPoints > 0 ? `, ${inKeyPoints} ${inKeyPoints === 1 ? 'key point' : 'key points'}` : ''} in {results.groups.length}{' '}
        {results.groups.length === 1 ? 'meeting' : 'meetings'}
        {results.truncated ? ' (the newest meetings are shown)' : ''}
      </p>
      <ul className="meeting-list search-list">
        {results.groups.map((group) => {
          const isActive = group.meeting.id === activeMeetingId;
          return (
            <li key={group.meeting.id} className="search-group" data-testid="search-group">
              <button type="button" className="meeting-open" onClick={() => onOpen(group.meeting.id)}>
                <span className="meeting-title">
                  <Highlighted text={group.meeting.title} ranges={group.titleRanges} />
                </span>
                <span className="meeting-meta">
                  {formatDateTime(group.meeting.startedAt)} · {meetingDuration(group.meeting, isActive)}
                </span>
                <MeetingKind meeting={group.meeting} mode={isActive ? activeMode : null} />
              </button>
              {/* M4: results are grouped by where they were found; the label shows only when there is more than one kind. */}
              {group.snippets.length > 0 && (group.notes?.length || group.keyPoints?.length) ? <h3 className="search-kind">In the transcript</h3> : null}
              {group.snippets.map((snippet) => (
                <button
                  key={`${snippet.utteranceId}:${snippet.kind}:${snippet.lang}`}
                  type="button"
                  className="search-snippet"
                  data-testid="search-snippet"
                  onClick={() => onOpen(group.meeting.id, { utteranceId: snippet.utteranceId })}
                >
                  <span className="search-snippet-meta">
                    {snippet.speaker} · {formatTimelinePosition(snippet.startMs)}
                    {snippet.kind === 'translation' ? ` · translation (${snippet.lang})` : ''}
                  </span>
                  <span className="search-snippet-text" lang={snippet.lang}>
                    <Highlighted text={snippet.text} ranges={snippet.ranges} />
                  </span>
                </button>
              ))}
              {group.totalHits > group.snippets.length && (
                <p className="muted search-more">
                  and {group.totalHits - group.snippets.length} more in this meeting
                </p>
              )}
              {/* ---- M4: matches in the key points (open at the source sentence) and in the notes (open the notes) ---- */}
              {group.keyPoints && group.keyPoints.length > 0 && (
                <>
                  <h3 className="search-kind">In the key points</h3>
                  {group.keyPoints.map((hit, i) => (
                    <button
                      key={`kp:${i}`}
                      type="button"
                      className="search-snippet"
                      data-testid="search-keypoint"
                      title={hit.utteranceId ? 'Open the transcript where this was said' : 'Open the meeting'}
                      onClick={() => onOpen(group.meeting.id, hit.utteranceId ? { utteranceId: hit.utteranceId } : undefined)}
                    >
                      <span className="search-snippet-meta">
                        {hit.section === 'decision' ? 'Decision' : hit.section === 'action' ? `Action item${hit.speaker ? ` · ${hit.speaker}` : ''}` : (hit.speaker ?? 'Key point')}
                      </span>
                      <span className="search-snippet-text" lang={hit.lang}>
                        <Highlighted text={hit.text} ranges={hit.ranges} />
                      </span>
                    </button>
                  ))}
                  {(group.totalKeyPointHits ?? 0) > group.keyPoints.length && (
                    <p className="muted search-more">and {(group.totalKeyPointHits ?? 0) - group.keyPoints.length} more key points</p>
                  )}
                </>
              )}
              {group.notes && group.notes.length > 0 && (
                <>
                  <h3 className="search-kind">In the notes</h3>
                  {group.notes.map((hit, i) => (
                    <button
                      key={`notes:${i}`}
                      type="button"
                      className="search-snippet"
                      data-testid="search-notes"
                      title="Open the notes of this meeting"
                      onClick={() => onOpen(group.meeting.id, { tab: 'notes' })}
                    >
                      <span className="search-snippet-text" lang={hit.lang}>
                        <Highlighted text={hit.text} ranges={hit.ranges} />
                      </span>
                    </button>
                  ))}
                  {(group.totalNotesHits ?? 0) > group.notes.length && (
                    <p className="muted search-more">and {(group.totalNotesHits ?? 0) - group.notes.length} more lines in the notes</p>
                  )}
                </>
              )}
              {/* ---- end M4 ---- */}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
