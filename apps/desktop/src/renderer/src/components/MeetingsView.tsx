import { useCallback, useEffect, useState } from 'react';
import { defaultMeetingTitle, type Meeting, type MeetingId, type SessionMode } from '@shared/index';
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
  onOpen: (id: MeetingId) => void;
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
      </header>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {meetings === null ? (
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
