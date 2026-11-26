import { useCallback, useEffect, useState } from 'react';
import type { Meeting, MeetingId } from '@shared/index';
import { useApi } from '../api';
import { formatDateTime, formatDuration } from '../lib/format';

type Props = {
  /** The meeting in session, if any: it cannot be deleted and opens in the live view. */
  activeMeetingId: MeetingId | null;
  onOpen: (id: MeetingId) => void;
};

export function meetingDuration(meeting: Meeting, isActive: boolean): string {
  if (meeting.endedAt !== null) return formatDuration(meeting.endedAt - meeting.startedAt);
  return isActive ? 'In progress' : 'Not finished';
}

/** Past meetings, newest first. Search belongs to a later phase. */
export function MeetingsView({ activeMeetingId, onOpen }: Props): React.JSX.Element {
  const api = useApi();
  const [meetings, setMeetings] = useState<Meeting[] | null>(null);
  const [confirming, setConfirming] = useState<MeetingId | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    api.meetings.list().then(setMeetings, (err: unknown) => setError(String(err)));
  }, [api]);
  // Reload when a session starts or ends, so the list and durations stay current.
  useEffect(reload, [reload, activeMeetingId]);

  const remove = (id: MeetingId): void => {
    api.meetings.delete(id).then(
      () => {
        setConfirming(null);
        setError(null);
        setMeetings((list) => list?.filter((m) => m.id !== id) ?? null);
      },
      (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    );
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
                  <div className="meeting-confirm" role="alertdialog" aria-label={`Delete ${meeting.title}?`}>
                    <p>
                      Delete <strong>{meeting.title}</strong>? Its transcript and any kept audio are removed for good.
                    </p>
                    <button type="button" className="button button-danger" autoFocus onClick={() => remove(meeting.id)}>
                      Delete
                    </button>
                    <button type="button" className="button" onClick={() => setConfirming(null)}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <>
                    <button type="button" className="meeting-open" onClick={() => onOpen(meeting.id)}>
                      <span className="meeting-title">{meeting.title}</span>
                      <span className="meeting-meta">
                        {formatDateTime(meeting.startedAt)} · {meetingDuration(meeting, isActive)}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      disabled={isActive}
                      title={isActive ? 'Stop the session before deleting this meeting' : undefined}
                      aria-label={`Delete ${meeting.title}`}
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
