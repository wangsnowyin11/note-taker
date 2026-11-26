const CLOCK = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const DAY = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** `1:02:03` or `2:03`, for a position on the meeting's timeline. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/**
 * Start time of a turn as the wall clock showed it (PRD 6.3 sketch: "10:02").
 * Falls back to the position in the meeting when the start time is unknown.
 */
export function formatTurnTime(startMs: number, meetingStartedAt: number | null): string {
  return meetingStartedAt === null ? formatElapsed(startMs) : CLOCK.format(meetingStartedAt + startMs);
}

export function formatDateTime(at: number): string {
  return DAY.format(at);
}

/** `1 h 05 min`, `12 min`, `45 s`. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} s`;
  const minutes = Math.round(total / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}
