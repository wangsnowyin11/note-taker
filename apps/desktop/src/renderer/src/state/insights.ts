/**
 * Pure view state of one meeting's key points and of its "Catch me up" card
 * (M3-H), built from contract events, `keypoints.open` / `meetings.get`
 * snapshots and the reader's own dismissals. No React, no DOM: unit-tested in
 * test/insightsState.test.ts.
 *
 * Invariants:
 *  - every action is idempotent, and an older key-points state never replaces a newer one;
 *  - an item keeps its object identity until it changes, and `fresh` names
 *    exactly the items the latest update added or reworded (what the panel animates);
 *  - events of another meeting, and of a catch-up that was replaced or dismissed, change nothing.
 */
import type {
  AppEvent,
  CatchUpBullet,
  KeyPointsSnapshot,
  KeyPointsState,
  KeyPointsViewKind,
  LangCode,
  LlmError,
  MeetingDetail,
  MeetingId,
} from '@shared/index';

export type KeyPointsView = {
  /** Language the text is written in; null until there is a state. */
  lang: LangCode | null;
  /** null: no key points were made for this meeting (yet). */
  state: KeyPointsState | null;
  updatedAt: number | null;
  /** Sentences said after the state was made, as of the last snapshot (meaningful for an ended meeting). */
  behind: number;
  /** The summarizer is working on this meeting right now. */
  updating: boolean;
  /** The last update's failure, until the next attempt. */
  error: LlmError | null;
  /** Ids of the items the latest update added or reworded. Empty after a snapshot. */
  fresh: string[];
  /* ---- M4: the panel-level switch to the meeting's language ---- */
  /** Which of the two the panel shows. */
  showing?: KeyPointsViewKind;
  /** The meeting's language when it is not the reader's: the switch is offered then. */
  meetingLang?: LangCode | null;
  /** The rendering in the meeting's language is being brought in step. */
  translating?: boolean;
  /** The view was just switched: what is on screen is still the other language until the next state arrives. */
  switching?: boolean;
};

export type CatchUpView = {
  requestId: string;
  lang: LangCode;
  minutes: number;
  bullets: CatchUpBullet[];
  status: 'streaming' | 'done' | 'failed';
  error: LlmError | null;
  /** When it was asked for (the same in every window): what its age is counted from. */
  startedAt?: number;
};

/** A summary of "the last minutes" this old is no longer shown in the overlay (M3-D-07). */
export const CATCH_UP_STALE_MS = 3 * 60_000;

export type InsightsState = {
  /** The meeting this state belongs to. Events for any other meeting are ignored. */
  meetingId: MeetingId | null;
  keyPoints: KeyPointsView;
  catchUp: CatchUpView | null;
  /** The catch-up the reader closed: late events for it must not bring the card back. */
  dismissedCatchUp: string | null;
};

export type InsightsAction =
  | { kind: 'event'; event: AppEvent }
  /** A different meeting is shown (or none): start from nothing. */
  | { kind: 'meeting'; meetingId: MeetingId | null }
  /** The stored key points, from `keypoints.open`. */
  | { kind: 'snapshot'; meetingId: MeetingId; snapshot: KeyPointsSnapshot | null }
  /** `meetings.get`: brings the stored key points along. */
  | { kind: 'hydrate'; detail: MeetingDetail }
  | { kind: 'dismissCatchUp' }
  /** M4: the reader switched the panel between their language and the meeting's. */
  | { kind: 'view'; view: KeyPointsViewKind }
  /** The catch-up command itself was rejected (nothing was started). */
  | { kind: 'catchUpRejected'; message: string };

const NO_KEY_POINTS: KeyPointsView = { lang: null, state: null, updatedAt: null, behind: 0, updating: false, error: null, fresh: [] };

export function emptyInsights(meetingId: MeetingId | null = null): InsightsState {
  return { meetingId, keyPoints: NO_KEY_POINTS, catchUp: null, dismissedCatchUp: null };
}

type Item = { id: string; text: string };

/** Every item of a state by id. */
function itemsOf(state: KeyPointsState | null): Map<string, Item & { extra: string }> {
  const out = new Map<string, Item & { extra: string }>();
  if (!state) return out;
  for (const { points } of Object.values(state.speakers)) for (const p of points) out.set(p.id, { ...p, extra: '' });
  for (const d of state.decisions) out.set(d.id, { ...d, extra: '' });
  for (const a of state.actionItems) out.set(a.id, { ...a, extra: `${a.owner ?? ''}\u0000${a.due ?? ''}` });
  return out;
}

/** Ids in `next` that are new or whose wording, owner or deadline changed. */
export function changedItems(previous: KeyPointsState | null, next: KeyPointsState): string[] {
  const before = itemsOf(previous);
  const fresh: string[] = [];
  for (const [id, item] of itemsOf(next)) {
    const old = before.get(id);
    if (!old || old.text !== item.text || old.extra !== item.extra) fresh.push(id);
  }
  return fresh;
}

/**
 * `next` with every unchanged item replaced by the object from `previous`, so
 * a list item that did not change is not re-rendered (and its animation does
 * not restart).
 */
function keepIdentity(previous: KeyPointsState | null, next: KeyPointsState): KeyPointsState {
  if (!previous) return next;
  const old = new Map<string, unknown>();
  for (const { points } of Object.values(previous.speakers)) for (const p of points) old.set(p.id, p);
  for (const d of previous.decisions) old.set(d.id, d);
  for (const a of previous.actionItems) old.set(a.id, a);
  const reuse = <T extends { id: string }>(item: T): T => {
    const before = old.get(item.id);
    return before !== undefined && JSON.stringify(before) === JSON.stringify(item) ? (before as T) : item;
  };
  return {
    ...next,
    speakers: Object.fromEntries(Object.entries(next.speakers).map(([key, { points }]) => [key, { points: points.map(reuse) }])),
    decisions: next.decisions.map(reuse),
    actionItems: next.actionItems.map(reuse),
  };
}

function applySnapshot(state: InsightsState, snapshot: KeyPointsSnapshot | null | undefined): InsightsState {
  if (!snapshot) return state;
  const current = state.keyPoints;
  // M4: every snapshot says whether there is a meeting language to switch to.
  const meetingLang = snapshot.meetingLang !== undefined ? (snapshot.meetingLang ?? null) : (current.meetingLang ?? null);
  const base: InsightsState = meetingLang === (current.meetingLang ?? null) ? state : { ...state, keyPoints: { ...current, meetingLang } };
  // A snapshot of the view this panel does not show says nothing more.
  if ((snapshot.view ?? 'preferred') !== (current.showing ?? 'preferred')) return base;
  if (current.switching) {
    // The first state of the view just chosen replaces what is on screen whatever its age, and announces nothing as new.
    return {
      ...state,
      keyPoints: { ...current, lang: snapshot.lang, state: snapshot.state, updatedAt: snapshot.updatedAt, behind: snapshot.behind, fresh: [], switching: false, meetingLang },
    };
  }
  // An event that arrived while the snapshot was on its way is newer: keep it.
  if (current.updatedAt !== null && current.updatedAt > snapshot.updatedAt) return base;
  if (current.updatedAt === snapshot.updatedAt && current.behind === snapshot.behind) return base;
  return {
    ...state,
    keyPoints: {
      ...current,
      lang: snapshot.lang,
      state: keepIdentity(current.state, snapshot.state),
      updatedAt: snapshot.updatedAt,
      behind: snapshot.behind,
      meetingLang,
      // What was animating keeps animating; a snapshot itself announces nothing new.
      fresh: current.updatedAt === snapshot.updatedAt ? current.fresh : [],
    },
  };
}

export function insightsReducer(state: InsightsState, action: InsightsAction): InsightsState {
  switch (action.kind) {
    case 'meeting':
      return action.meetingId === state.meetingId ? state : emptyInsights(action.meetingId);
    case 'snapshot':
      return action.meetingId === state.meetingId ? applySnapshot(state, action.snapshot) : state;
    case 'hydrate':
      return action.detail.meeting.id === state.meetingId ? applySnapshot(state, action.detail.keyPoints) : state;
    case 'view': {
      const kp = state.keyPoints;
      if ((kp.showing ?? 'preferred') === action.view) return state;
      // What is shown stays until the other language arrives (same items, same places); nothing counts as new then.
      return { ...state, keyPoints: { ...kp, showing: action.view, switching: true, translating: false, error: null, fresh: [] } };
    }
    case 'dismissCatchUp':
      return state.catchUp ? { ...state, catchUp: null, dismissedCatchUp: state.catchUp.requestId } : state;
    case 'catchUpRejected':
      return {
        ...state,
        catchUp: { requestId: `rejected:${action.message}`, lang: state.catchUp?.lang ?? '', minutes: state.catchUp?.minutes ?? 0, bullets: [], status: 'failed', error: { code: 'failed', message: action.message } },
      };
    case 'event':
      return applyEvent(state, action.event);
  }
}

function applyEvent(state: InsightsState, event: AppEvent): InsightsState {
  if (event.type === 'session.state') return state;
  if (state.meetingId === null || event.meetingId !== state.meetingId) return state;
  const kp = state.keyPoints;

  switch (event.type) {
    case 'keypoints.updated': {
      // M4-D-04: every update says whether there is a meeting language to switch to, whichever view it is for.
      const meetingLang = event.meetingLang !== undefined ? (event.meetingLang ?? null) : (kp.meetingLang ?? null);
      const told: InsightsState = meetingLang === (kp.meetingLang ?? null) ? state : { ...state, keyPoints: { ...kp, meetingLang } };
      // M4: only the language this panel shows.
      if ((event.view ?? 'preferred') !== (kp.showing ?? 'preferred')) return told;
      if (kp.switching) {
        return { ...state, keyPoints: { ...kp, lang: event.lang, state: event.state, updatedAt: event.updatedAt, behind: 0, error: null, fresh: [], switching: false, meetingLang } };
      }
      if (kp.updatedAt !== null && event.updatedAt <= kp.updatedAt) return told;
      return {
        ...state,
        keyPoints: {
          ...kp,
          meetingLang,
          lang: event.lang,
          state: keepIdentity(kp.state, event.state),
          updatedAt: event.updatedAt,
          behind: 0,
          error: null,
          fresh: changedItems(kp.state, event.state),
        },
      };
    }
    case 'keypoints.status': {
      if (event.view === 'meeting') {
        // M4: translating into the meeting's language matters only to a panel that shows it.
        const translating = event.state === 'updating';
        if ((kp.showing ?? 'preferred') !== 'meeting' || (kp.translating ?? false) === translating) return state;
        return { ...state, keyPoints: { ...kp, translating, error: translating ? null : kp.error } };
      }
      const updating = event.state === 'updating';
      if (kp.updating === updating && !(updating && kp.error)) return state;
      // A new attempt replaces the message of the one that failed.
      return { ...state, keyPoints: { ...kp, updating, error: updating ? null : kp.error } };
    }
    case 'keypoints.failed':
      if (event.error.code === 'aborted') return state;
      if (event.view === 'meeting' && (kp.showing ?? 'preferred') !== 'meeting') return state; // M4
      return { ...state, keyPoints: { ...kp, error: event.error } };

    case 'catchup.started':
      if (state.catchUp?.requestId === event.requestId) return state;
      return {
        ...state,
        catchUp: { requestId: event.requestId, lang: event.lang, minutes: event.minutes, bullets: [], status: 'streaming', error: null, startedAt: event.startedAt },
        dismissedCatchUp: null,
      };
    case 'catchup.delta': {
      if (event.requestId === state.dismissedCatchUp) return state;
      const current = state.catchUp?.requestId === event.requestId ? state.catchUp : null;
      // A finished card is not reopened by a late or repeated snapshot.
      if (current && current.status !== 'streaming') return state;
      const status = event.done ? 'done' : 'streaming';
      if (current && current.status === status && sameBullets(current.bullets, event.bullets)) return state;
      // No `started` seen (the window opened mid-stream): the snapshot is all that is needed.
      return {
        ...state,
        catchUp: { requestId: event.requestId, lang: event.lang, minutes: event.minutes, bullets: event.bullets, status, error: null, ...(current?.startedAt !== undefined ? { startedAt: current.startedAt } : {}) },
      };
    }
    case 'catchup.failed': {
      if (state.catchUp?.requestId !== event.requestId) return state;
      // Cancelled (replaced by a new request, or stopped on purpose): the card just goes away.
      if (event.error.code === 'aborted') return { ...state, catchUp: null };
      return { ...state, catchUp: { ...state.catchUp, status: 'failed', error: event.error } };
    }
    default:
      return state;
  }
}

function sameBullets(a: readonly CatchUpBullet[], b: readonly CatchUpBullet[]): boolean {
  return a.length === b.length && a.every((x, i) => x.text === b[i]!.text && x.sourceUtteranceIds.join() === b[i]!.sourceUtteranceIds.join());
}

/** True when the state has nothing to show. */
export function isEmptyKeyPoints(state: KeyPointsState | null): boolean {
  return !state || (Object.keys(state.speakers).length === 0 && state.decisions.length === 0 && state.actionItems.length === 0);
}
