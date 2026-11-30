import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { KeyPointsViewKind, MeetingId, NoteTakerApi } from '@shared/index';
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
  /** M4: shows the key points in the reader's language or in the meeting's. */
  setKeyPointsView: (view: KeyPointsViewKind) => void;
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

  /* ---- M4: the panel-level switch to the meeting's language ---- */
  const showing = state.keyPoints.showing ?? 'preferred';
  const showingRef = useRef(showing);
  showingRef.current = showing;
  const panelOpenRef = useRef(panelOpen);
  panelOpenRef.current = panelOpen;
  /** Tells the main process which language this window shows (it then keeps that one in step) and takes what is stored for it. */
  const sendView = useCallback(
    (id: MeetingId, view: KeyPointsViewKind) => {
      api.insights.setKeyPointsView({ meetingId: id, view }).then(
        (snapshot) => dispatch({ kind: 'snapshot', meetingId: id, snapshot }),
        (err: unknown) =>
          dispatch({
            kind: 'event',
            event: { type: 'keypoints.failed', meetingId: id, lang: '', error: { code: 'failed', message: failureMessage('Could not switch the language of the key points.', err) }, ...(view === 'meeting' ? { view } : {}) },
          }),
      );
    },
    [api],
  );
  const setKeyPointsView = useCallback(
    (view: KeyPointsViewKind) => {
      if (showingRef.current === view) return;
      dispatch({ kind: 'view', view });
      if (meetingId && panelOpenRef.current) sendView(meetingId, view);
    },
    [meetingId, sendView],
  );
  // The switch went away (the meeting's language is now the reader's own): back to the one language there is.
  const offered = state.keyPoints.meetingLang ?? null;
  useEffect(() => {
    if (showing === 'meeting' && offered === null && state.keyPoints.updatedAt !== null && !state.keyPoints.switching) dispatch({ kind: 'view', view: 'preferred' });
  }, [showing, offered, state.keyPoints.updatedAt, state.keyPoints.switching]);
  /* ---- end M4 ---- */

  useEffect(() => {
    if (!meetingId || !panelOpen) return;
    let cancelled = false;
    api.insights.openKeyPoints(meetingId).then(
      (snapshot) => {
        if (cancelled) return;
        dispatch({ kind: 'snapshot', meetingId, snapshot });
        // M4: a panel reopened on the meeting's language says so again (the subscription starts in the reader's).
        if (showingRef.current === 'meeting') sendView(meetingId, 'meeting');
      },
      () => undefined, // the panel then shows what the events bring
    );
    return () => {
      cancelled = true;
      void api.insights.closeKeyPoints(meetingId).catch(() => undefined);
    };
  }, [api, meetingId, panelOpen, sessionActive, sendView]);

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

  return { state, dispatch, catchUp, dismissCatchUp, refreshKeyPoints, setKeyPointsView };
}
