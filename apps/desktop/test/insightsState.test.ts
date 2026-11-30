import { describe, expect, it } from 'vitest';
import type { AppEvent, KeyPointsSnapshot, KeyPointsState, MeetingDetail } from '@shared/index';
import { changedItems, emptyInsights, insightsReducer, isEmptyKeyPoints, type InsightsAction, type InsightsState } from '../src/renderer/src/state/insights';

const M = 'm1';
const ZH = 'zh-Hans';

const state1: KeyPointsState = {
  speakers: { 'ch1:0': { points: [{ id: 'p1', text: '发布推迟到第二季度', sourceUtteranceIds: ['u1'] }] } },
  decisions: [],
  actionItems: [{ id: 'a2', owner: 'ch1:1', text: '把合同发给法务', due: '周五', sourceUtteranceIds: ['u2'] }],
  cursor: { through: 3, seq: 2 },
};
/** p1 untouched, a2 gets a new deadline, p3 and d4 are new. */
const state2: KeyPointsState = {
  speakers: {
    'ch1:0': { points: [{ id: 'p1', text: '发布推迟到第二季度', sourceUtteranceIds: ['u1'] }, { id: 'p3', text: '担心董事会评审', sourceUtteranceIds: ['u5'] }] },
  },
  decisions: [{ id: 'd4', text: '先上线报表', sourceUtteranceIds: ['u6'] }],
  actionItems: [{ id: 'a2', owner: 'ch1:1', text: '把合同发给法务', due: '下周一', sourceUtteranceIds: ['u2'] }],
  cursor: { through: 7, seq: 4 },
};

const updated = (state: KeyPointsState, updatedAt: number, meetingId = M): AppEvent => ({ type: 'keypoints.updated', meetingId, lang: ZH, state, updatedAt });
const run = (actions: InsightsAction[], from: InsightsState = emptyInsights(M)): InsightsState => actions.reduce(insightsReducer, from);
const ev = (event: AppEvent): InsightsAction => ({ kind: 'event', event });

describe('insights reducer: key points', () => {
  it('starts with nothing, and shows a state when one arrives', () => {
    const start = emptyInsights(M);
    expect(start.keyPoints).toMatchObject({ state: null, updatedAt: null, updating: false, error: null, fresh: [] });
    expect(isEmptyKeyPoints(start.keyPoints.state)).toBe(true);
    const next = run([ev(updated(state1, 10))]);
    expect(next.keyPoints).toMatchObject({ lang: ZH, state: state1, updatedAt: 10, behind: 0 });
    expect(isEmptyKeyPoints(next.keyPoints.state)).toBe(false);
  });

  it('marks exactly the items an update added or changed, and keeps the objects of the others', () => {
    const first = run([ev(updated(state1, 10))]);
    expect(first.keyPoints.fresh).toEqual(['p1', 'a2']);
    const second = run([ev(updated(JSON.parse(JSON.stringify(state2)) as KeyPointsState, 20))], first);
    expect(second.keyPoints.fresh).toEqual(['p3', 'd4', 'a2']);
    // The untouched item is the very same object: its row is not re-rendered and its animation does not restart.
    expect(second.keyPoints.state!.speakers['ch1:0']!.points[0]).toBe(first.keyPoints.state!.speakers['ch1:0']!.points[0]);
    expect(second.keyPoints.state!.actionItems[0]).not.toBe(first.keyPoints.state!.actionItems[0]);
    expect(changedItems(state1, state1)).toEqual([]);
    expect(changedItems(null, state1)).toEqual(['p1', 'a2']);
  });

  it('is idempotent, and an older state never replaces a newer one', () => {
    const once = run([ev(updated(state1, 10)), ev(updated(state2, 20))]);
    expect(run([ev(updated(state2, 20))], once)).toBe(once);
    expect(run([ev(updated(state1, 10))], once)).toBe(once);
    expect(run([ev({ type: 'keypoints.status', meetingId: M, state: 'idle' })], once)).toBe(once);
  });

  it('ignores another meeting, and starts over when the meeting changes', () => {
    const start = emptyInsights(M);
    expect(run([ev(updated(state1, 10, 'other')), ev({ type: 'keypoints.status', meetingId: 'other', state: 'updating' })], start)).toBe(start);
    const shown = run([ev(updated(state1, 10))]);
    expect(run([{ kind: 'meeting', meetingId: M }], shown)).toBe(shown);
    expect(run([{ kind: 'meeting', meetingId: 'm2' }], shown)).toEqual(emptyInsights('m2'));
    expect(run([{ kind: 'meeting', meetingId: null }], shown)).toEqual(emptyInsights(null));
  });

  it('takes a snapshot from keypoints.open or meetings.get without announcing anything as new', () => {
    const snapshot: KeyPointsSnapshot = { lang: ZH, state: state1, updatedAt: 10, behind: 4 };
    const opened = run([{ kind: 'snapshot', meetingId: M, snapshot }]);
    expect(opened.keyPoints).toMatchObject({ state: state1, updatedAt: 10, behind: 4, fresh: [] });
    expect(run([{ kind: 'snapshot', meetingId: M, snapshot }], opened)).toBe(opened);
    expect(run([{ kind: 'snapshot', meetingId: M, snapshot: null }], opened)).toBe(opened);
    expect(run([{ kind: 'snapshot', meetingId: 'other', snapshot }], emptyInsights(M)).keyPoints.state).toBeNull();

    const detail = { meeting: { id: M }, keyPoints: snapshot } as unknown as MeetingDetail;
    expect(run([{ kind: 'hydrate', detail }]).keyPoints).toMatchObject({ state: state1, behind: 4 });
    expect(run([{ kind: 'hydrate', detail: { meeting: { id: M } } as unknown as MeetingDetail }]).keyPoints.state).toBeNull();
  });

  it('a snapshot that is older than what an event already brought changes nothing; a newer one does', () => {
    const live = run([ev(updated(state2, 20))]);
    expect(run([{ kind: 'snapshot', meetingId: M, snapshot: { lang: ZH, state: state1, updatedAt: 10, behind: 9 } }], live)).toBe(live);
    // The same state read again later (the session ended): only how far behind it is changes, nothing animates again.
    const reread = run([{ kind: 'snapshot', meetingId: M, snapshot: { lang: ZH, state: state2, updatedAt: 20, behind: 2 } }], live);
    expect(reread.keyPoints).toMatchObject({ behind: 2, fresh: live.keyPoints.fresh });
    expect(reread.keyPoints.state!.decisions[0]).toBe(live.keyPoints.state!.decisions[0]);
  });

  it('shows that an update is running, keeps the old points on a failure, and clears the message on the next attempt', () => {
    const error = { code: 'overloaded' as const, message: 'Claude is busy.' };
    const failed = run([
      ev(updated(state1, 10)),
      ev({ type: 'keypoints.status', meetingId: M, state: 'updating' }),
      ev({ type: 'keypoints.failed', meetingId: M, lang: ZH, error }),
      ev({ type: 'keypoints.status', meetingId: M, state: 'idle' }),
    ]);
    expect(failed.keyPoints).toMatchObject({ updating: false, error, state: state1, updatedAt: 10 });
    const retrying = run([ev({ type: 'keypoints.status', meetingId: M, state: 'updating' })], failed);
    expect(retrying.keyPoints).toMatchObject({ updating: true, error: null, state: state1 });
    expect(run([ev(updated(state2, 30))], failed).keyPoints.error).toBeNull();
    // A cancelled update is not an error.
    expect(run([ev({ type: 'keypoints.failed', meetingId: M, lang: ZH, error: { code: 'aborted', message: 'Cancelled.' } })]).keyPoints.error).toBeNull();
  });
});

describe('insights reducer: the catch-up card', () => {
  const started = (requestId: string): AppEvent => ({ type: 'catchup.started', meetingId: M, requestId, lang: ZH, minutes: 2, startedAt: 5 });
  const delta = (requestId: string, texts: string[], done = false): AppEvent => ({
    type: 'catchup.delta',
    meetingId: M,
    requestId,
    lang: ZH,
    minutes: 2,
    bullets: texts.map((text, i) => ({ text, sourceUtteranceIds: [`u${i + 1}`] })),
    done,
  });
  const failed = (requestId: string, code: 'aborted' | 'network'): AppEvent => ({ type: 'catchup.failed', meetingId: M, requestId, error: { code, message: 'm' } });

  it('opens on start, grows with each snapshot, and is done at the end', () => {
    let s = run([ev(started('c1'))]);
    expect(s.catchUp).toEqual({ requestId: 'c1', lang: ZH, minutes: 2, bullets: [], status: 'streaming', error: null, startedAt: 5 });
    s = run([ev(delta('c1', ['第一']))], s);
    expect(s.catchUp!.startedAt).toBe(5); // kept through the snapshots: the card's age is counted from it
    s = run([ev(delta('c1', ['第一点', '第二']))], s);
    expect(s.catchUp).toMatchObject({ status: 'streaming', bullets: [{ text: '第一点', sourceUtteranceIds: ['u1'] }, { text: '第二', sourceUtteranceIds: ['u2'] }] });
    s = run([ev(delta('c1', ['第一点', '第二点'], true))], s);
    expect(s.catchUp).toMatchObject({ status: 'done' });
    expect(s.catchUp!.bullets.map((b) => b.text)).toEqual(['第一点', '第二点']);
  });

  it('is idempotent: a repeated snapshot, or one that arrives after the end, changes nothing', () => {
    const streaming = run([ev(started('c1')), ev(delta('c1', ['第一点']))]);
    expect(run([ev(started('c1')), ev(delta('c1', ['第一点']))], streaming)).toBe(streaming);
    const done = run([ev(delta('c1', ['第一点', '第二点'], true))], streaming);
    expect(run([ev(delta('c1', ['第一点']))], done)).toBe(done);
    expect(run([ev(delta('c1', ['第一点', '第二点'], true))], done)).toBe(done);
  });

  it('a window that opened mid-stream needs only a snapshot', () => {
    expect(run([ev(delta('c1', ['第一点']))]).catchUp).toMatchObject({ requestId: 'c1', status: 'streaming', minutes: 2, lang: ZH });
  });

  it('says so when nothing was said', () => {
    expect(run([ev(started('c1')), ev(delta('c1', [], true))]).catchUp).toMatchObject({ status: 'done', bullets: [] });
  });

  it('a new request replaces the card; what the old one still sends is ignored', () => {
    const s = run([ev(started('c1')), ev(delta('c1', ['旧'])), ev(started('c2')), ev(failed('c1', 'aborted'))]);
    expect(s.catchUp).toMatchObject({ requestId: 'c2', bullets: [], status: 'streaming' });
  });

  it('stays dismissed: late events of a dismissed summary do not bring the card back, a new request does', () => {
    const dismissed = run([ev(started('c1')), ev(delta('c1', ['第一点'])), { kind: 'dismissCatchUp' }]);
    expect(dismissed.catchUp).toBeNull();
    expect(run([{ kind: 'dismissCatchUp' }], dismissed)).toBe(dismissed);
    expect(run([ev(delta('c1', ['第一点', '第二点'], true)), ev(failed('c1', 'aborted'))], dismissed)).toBe(dismissed);
    expect(run([ev(started('c2'))], dismissed).catchUp).toMatchObject({ requestId: 'c2' });
  });

  it('a cancelled summary closes the card; a failed one keeps what arrived and shows the error', () => {
    const streaming = run([ev(started('c1')), ev(delta('c1', ['第一点']))]);
    expect(run([ev(failed('c1', 'aborted'))], streaming).catchUp).toBeNull();
    const broken = run([ev(failed('c1', 'network'))], streaming);
    expect(broken.catchUp).toMatchObject({ status: 'failed', error: { code: 'network' } });
    expect(broken.catchUp!.bullets).toHaveLength(1);
    expect(run([ev(failed('zz', 'network'))], streaming)).toBe(streaming);
  });

  it('shows a rejected command as a failed card, ignores other meetings, and does not touch the key points', () => {
    const rejected = run([{ kind: 'catchUpRejected', message: 'Could not catch you up. Please try again.' }]);
    expect(rejected.catchUp).toMatchObject({ status: 'failed', error: { message: 'Could not catch you up. Please try again.' }, bullets: [] });
    const start = emptyInsights(M);
    expect(run([ev({ ...started('c1'), meetingId: 'other' } as AppEvent)], start)).toBe(start);
    const withPoints = run([ev(updated(state1, 10))]);
    expect(run([ev(started('c1')), ev(delta('c1', ['x'], true))], withPoints).keyPoints).toBe(withPoints.keyPoints);
  });
});

describe('insights reducer: the switch to the meeting\'s language (M4)', () => {
  const en1: KeyPointsState = { ...state1, speakers: { 'ch1:0': { points: [{ id: 'p1', text: 'Launch moves to Q2', sourceUtteranceIds: ['u1'] }] } } };
  const snap = (state: KeyPointsState, updatedAt: number, view: 'preferred' | 'meeting', meetingLang: string | null = 'en'): InsightsAction => ({
    kind: 'snapshot',
    meetingId: M,
    snapshot: { lang: view === 'meeting' ? 'en' : ZH, state, updatedAt, behind: 0, meetingLang, view },
  });
  const rendered = (state: KeyPointsState, updatedAt: number): AppEvent => ({ type: 'keypoints.updated', meetingId: M, lang: 'en', state, updatedAt, view: 'meeting' });

  it('learns from a snapshot whether there is a language to switch to, and shows the reader\'s language by default', () => {
    const s = run([snap(state1, 10, 'preferred')]);
    expect(s.keyPoints).toMatchObject({ meetingLang: 'en', lang: ZH, state: state1 });
    expect(s.keyPoints.showing ?? 'preferred').toBe('preferred');
    expect(run([snap(state1, 10, 'preferred', null)]).keyPoints.meetingLang).toBeNull();
    // A panel in the reader's language ignores everything about the other one.
    expect(run([ev(rendered(en1, 99)), ev({ type: 'keypoints.status', meetingId: M, state: 'updating', view: 'meeting' }), ev({ type: 'keypoints.failed', meetingId: M, lang: 'en', error: { code: 'network', message: 'm' }, view: 'meeting' })], s)).toBe(s);
  });

  it('on switching keeps what is on screen until the other language arrives, then swaps the texts without announcing anything as new', () => {
    const shown = run([snap(state1, 10, 'preferred')]);
    const switching = run([{ kind: 'view', view: 'meeting' }], shown);
    expect(switching.keyPoints).toMatchObject({ showing: 'meeting', switching: true, state: state1, lang: ZH, fresh: [] });
    expect(run([{ kind: 'view', view: 'meeting' }], switching)).toBe(switching);
    // Nothing stored yet for that view: the answer is null and the items stay.
    expect(run([{ kind: 'snapshot', meetingId: M, snapshot: null }], switching)).toBe(switching);
    const translating = run([ev({ type: 'keypoints.status', meetingId: M, state: 'updating', view: 'meeting' })], switching);
    expect(translating.keyPoints.translating).toBe(true);
    const arrived = run([ev(rendered(en1, 12)), ev({ type: 'keypoints.status', meetingId: M, state: 'idle', view: 'meeting' })], translating);
    expect(arrived.keyPoints).toMatchObject({ showing: 'meeting', switching: false, translating: false, lang: 'en', state: en1, fresh: [], updatedAt: 12 });
    // An update of the reader's language does not replace it; the next rendering marks what it changed.
    expect(run([ev(updated(state2, 20))], arrived)).toBe(arrived);
    const en2: KeyPointsState = { ...en1, decisions: [{ id: 'd4', text: 'Reporting ships first', sourceUtteranceIds: ['u6'] }] };
    expect(run([ev(rendered(en2, 21))], arrived).keyPoints.fresh).toEqual(['d4']);
  });

  it('a stored rendering comes back at once from the snapshot, even when it is older than what was on screen', () => {
    const shown = run([ev(updated(state2, 50)), snap(state2, 50, 'preferred')]);
    const s = run([{ kind: 'view', view: 'meeting' }, snap(en1, 12, 'meeting')], shown);
    expect(s.keyPoints).toMatchObject({ showing: 'meeting', lang: 'en', state: en1, updatedAt: 12, switching: false, fresh: [] });
    // And back: the reader's language, whatever the ages.
    const back = run([{ kind: 'view', view: 'preferred' }, snap(state2, 50, 'preferred')], s);
    expect(back.keyPoints).toMatchObject({ showing: 'preferred', lang: ZH, state: state2, updatedAt: 50 });
    // A snapshot of the view that is not showing changes nothing on screen.
    expect(run([snap(en1, 99, 'meeting')], back).keyPoints.state).toBe(back.keyPoints.state);
  });

  it('shows a failed translation only while the meeting\'s language is showing; a failure of the key points themselves shows in both', () => {
    const meeting = run([snap(state1, 10, 'preferred'), { kind: 'view', view: 'meeting' }]);
    const failed = run([ev({ type: 'keypoints.failed', meetingId: M, lang: 'en', error: { code: 'network', message: 'no net' }, view: 'meeting' })], meeting);
    expect(failed.keyPoints.error).toEqual({ code: 'network', message: 'no net' });
    expect(run([{ kind: 'view', view: 'preferred' }], failed).keyPoints.error).toBeNull();
    expect(run([ev({ type: 'keypoints.failed', meetingId: M, lang: ZH, error: { code: 'overloaded', message: 'busy' } })], meeting).keyPoints.error).toMatchObject({ code: 'overloaded' });
  });

  it('starts in the reader\'s language again for another meeting', () => {
    const meeting = run([snap(state1, 10, 'preferred'), { kind: 'view', view: 'meeting' }]);
    expect(run([{ kind: 'meeting', meetingId: 'm2' }], meeting)).toEqual(emptyInsights('m2'));
  });
});
