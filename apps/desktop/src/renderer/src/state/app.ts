/**
 * App-level state: the session snapshot plus the transcript of the meeting in
 * session (kept on screen after Stop until another session starts).
 */
import { IDLE_SESSION, type AppEvent, type MeetingDetail, type MeetingId, type SessionSnapshot } from '@shared/index';
import { emptyTranscript, transcriptReducer, type TranscriptState } from './transcript';

export type AppState = {
  session: SessionSnapshot;
  live: TranscriptState;
};

export type AppAction =
  | { kind: 'event'; event: AppEvent }
  | { kind: 'hydrate'; detail: MeetingDetail }
  /** M4-A: the meeting was deleted (onboarding's sound check); its transcript must not stay in the live view. */
  | { kind: 'forget'; meetingId: MeetingId };

export const INITIAL_APP_STATE: AppState = { session: IDLE_SESSION, live: emptyTranscript() };

export function appReducer(state: AppState, action: AppAction): AppState {
  if (action.kind === 'forget') {
    // Only a meeting that is over: one in session keeps its transcript.
    if (state.live.meetingId !== action.meetingId || state.session.meetingId === action.meetingId) return state;
    return { ...state, live: emptyTranscript() };
  }
  if (action.kind === 'event' && action.event.type === 'session.state') {
    const session = action.event.session;
    let live = state.live;
    // A different meeting replaces the transcript; "no meeting" (idle) keeps the last one readable.
    if (session.meetingId !== null && session.meetingId !== live.meetingId) live = emptyTranscript(session.meetingId);
    if (session.status === 'idle' || session.status === 'error') live = transcriptReducer(live, { kind: 'settle' });
    return { session, live };
  }
  const live = transcriptReducer(state.live, action);
  return live === state.live ? state : { ...state, live };
}

/** True while a session occupies the pipeline (Start is not available). */
export function isSessionActive(session: SessionSnapshot): boolean {
  return (
    session.status === 'starting' ||
    session.status === 'listening' ||
    session.status === 'reconnecting' ||
    session.status === 'stopping'
  );
}
