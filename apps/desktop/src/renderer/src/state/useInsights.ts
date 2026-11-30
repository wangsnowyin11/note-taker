import { useCallback, useEffect, useReducer } from 'react';
import type { MeetingId, NoteTakerApi } from '@shared/index';
import { failureMessage } from '../lib/failures';
import { emptyInsights, insightsReducer, type InsightsAction, type InsightsState } from './insights';

export type Insights = {
  state: InsightsState;
  dispatch: React.Dispatch<InsightsAction>;
  /** Asks for a catch-up summary of the meeting. */
  catchUp: () => void;
  /** Closes the card, here and in the other window; a summary still being written is cancelled. */
  dismissCatchUp: () => void;
  /** "Try again", "Update" and "Make key points": brings the key points up to date now. */
  refreshKeyPoints: () => void;
};

/**
 * Key points and the catch-up card of one meeting, for any window (M3-H).
 *
 * `panelOpen` is the cost switch: only while it is true does this window hold
 * the `keypoints.open` subscription that lets the main process keep a running
 * meeting's key points up to date. The catch-up card needs no subscription.
 * `sessionActive` (is this meeting in session) only re-reads the stored state
 * when the session ends, so the panel then says what the stored state covers.
 */
export function useInsights(api: NoteTakerApi, meetingId: MeetingId | null, panelOpen: boolean, sessionActive = false): Insights {
  const [state, dispatch] = useReducer(insightsReducer, meetingId, emptyInsights);

  useEffect(() => {
    dispatch({ kind: 'meeting', meetingId });
    return api.events.subscribe((event) => dispatch({ kind: 'event', event }));
  }, [api, meetingId]);

  useEffect(() => {
    if (!meetingId || !panelOpen) return;
    let cancelled = false;
    api.insights.openKeyPoints(meetingId).then(
      (snapshot) => !cancelled && dispatch({ kind: 'snapshot', meetingId, snapshot }),
      () => undefined, // the panel then shows what the events bring
    );
    return () => {
      cancelled = true;
      void api.insights.closeKeyPoints(meetingId).catch(() => undefined);
    };
  }, [api, meetingId, panelOpen, sessionActive]);

  const catchUp = useCallback(() => {
    if (!meetingId) return;
    api.insights.catchUp({ meetingId }).catch((err: unknown) => {
      dispatch({ kind: 'catchUpRejected', message: failureMessage('Could not catch you up.', err) });
    });
  }, [api, meetingId]);

  // Closing the card closes it in every window (M3-D-07): the main process withdraws it.
  const dismissCatchUp = useCallback(() => {
    if (meetingId) void api.insights.cancelCatchUp(meetingId).catch(() => undefined);
    dispatch({ kind: 'dismissCatchUp' });
  }, [api, meetingId]);

  const refreshKeyPoints = useCallback(() => {
    if (!meetingId) return;
    api.insights.refreshKeyPoints(meetingId).catch((err: unknown) => {
      dispatch({
        kind: 'event',
        event: { type: 'keypoints.failed', meetingId, lang: '', error: { code: 'failed', message: failureMessage('Could not update the key points.', err) } },
      });
    });
  }, [api, meetingId]);

  return { state, dispatch, catchUp, dismissCatchUp, refreshKeyPoints };
}
