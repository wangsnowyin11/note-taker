import type { RenameMeetingRequest } from '@shared/commands';
import { defaultMeetingTitle, type Meeting } from '@shared/domain';
import type { AppEvent } from '@shared/events';
import type { Store } from '../store';

/**
 * `meetings.rename`: works for the meeting in session and for ended ones (the
 * title lives only in the store; a session does not hold a copy). An empty
 * title resets to the default one for the meeting's start time. Every window
 * learns the new title from `meeting.renamed`.
 */
export function renameMeeting(
  deps: { store: Pick<Store, 'getMeeting' | 'renameMeeting'>; broadcast: (event: AppEvent) => void },
  req: RenameMeetingRequest,
): Meeting {
  const meeting = deps.store.getMeeting(req.meetingId);
  if (!meeting) throw new Error('Unknown meeting.');
  const title = req.title.trim() || defaultMeetingTitle(meeting.startedAt);
  if (title !== meeting.title) deps.store.renameMeeting(meeting.id, title);
  // Sent even when nothing changed, so a window that showed an edit in progress settles on the stored title.
  deps.broadcast({ type: 'meeting.renamed', meetingId: meeting.id, title });
  return { ...meeting, title };
}
