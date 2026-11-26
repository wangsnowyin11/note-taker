/**
 * PLACEHOLDER (workstream C). It only proves the wiring end to end: subscribe
 * to the event contract and list turns as plain text. Workstream E replaces
 * everything under src/renderer.
 */
import { useEffect, useReducer } from 'react';
import {
  IDLE_SESSION,
  speakerLabel,
  type AppEvent,
  type MeetingDetail,
  type SessionSnapshot,
  type Speaker,
  type Turn,
  type Utterance,
} from '@shared/index';

type TurnView = { turn: Turn; utterances: Utterance[]; partial: string };
type State = {
  session: SessionSnapshot;
  speakers: Record<string, Speaker>;
  turns: TurnView[];
};
type Action = { kind: 'event'; event: AppEvent } | { kind: 'hydrate'; detail: MeetingDetail };

const EMPTY: State = { session: IDLE_SESSION, speakers: {}, turns: [] };

function mapTurn(turns: TurnView[], turnId: string, fn: (t: TurnView) => TurnView): TurnView[] {
  return turns.map((t) => (t.turn.id === turnId ? fn(t) : t));
}

function reduce(state: State, action: Action): State {
  if (action.kind === 'hydrate') {
    const { detail } = action;
    if (detail.meeting.id !== state.session.meetingId) return state;
    const known = new Set(state.turns.map((t) => t.turn.id));
    const saved = detail.turns
      .filter((t) => !known.has(t.id))
      .map(({ utterances, ...turn }) => ({ turn, utterances, partial: '' }));
    return {
      ...state,
      speakers: { ...Object.fromEntries(detail.speakers.map((s) => [s.speakerKey, s])), ...state.speakers },
      turns: [...saved, ...state.turns],
    };
  }
  const { event } = action;
  switch (event.type) {
    case 'session.state': {
      const sameMeeting = event.session.meetingId === null || event.session.meetingId === state.session.meetingId;
      return sameMeeting ? { ...state, session: event.session } : { ...EMPTY, session: event.session };
    }
    case 'turn.started':
      if (state.turns.some((t) => t.turn.id === event.turn.id)) return state;
      return {
        ...state,
        speakers: { [event.speaker.speakerKey]: event.speaker, ...state.speakers },
        turns: [...state.turns, { turn: event.turn, utterances: [], partial: '' }],
      };
    case 'utterance.partial':
      return { ...state, turns: mapTurn(state.turns, event.turnId, (t) => ({ ...t, partial: event.text })) };
    case 'utterance.final':
      return {
        ...state,
        turns: mapTurn(state.turns, event.turnId, (t) =>
          t.utterances.some((u) => u.id === event.utterance.id)
            ? t
            : { ...t, partial: '', utterances: [...t.utterances, event.utterance] },
        ),
      };
    case 'speaker.renamed': {
      const speaker = state.speakers[event.speakerKey];
      if (!speaker) return state;
      return { ...state, speakers: { ...state.speakers, [event.speakerKey]: { ...speaker, displayName: event.displayName } } };
    }
    default:
      return state; // later-phase events are not shown by the placeholder
  }
}

export function App(): React.JSX.Element {
  const [state, dispatch] = useReducer(reduce, EMPTY);

  useEffect(() => {
    const api = window.noteTaker;
    const unsubscribe = api.events.subscribe((event) => dispatch({ kind: 'event', event }));
    // Catch up if this window opened (or reloaded) while a session was already running.
    void api.session.getState().then(async (session) => {
      dispatch({ kind: 'event', event: { type: 'session.state', session } });
      if (!session.meetingId) return;
      const detail = await api.meetings.get(session.meetingId);
      if (detail) dispatch({ kind: 'hydrate', detail });
    });
    return unsubscribe;
  }, []);

  const { session, turns, speakers } = state;
  const visible = turns.filter((t) => t.utterances.length > 0 || t.partial !== '');
  return (
    <main style={{ font: '14px/1.5 system-ui, sans-serif', padding: 16 }}>
      <p data-testid="session-status" style={{ color: '#666' }}>
        Session: <strong>{session.status}</strong>
        {session.mode ? ` (${session.mode})` : ''}
        {session.error ? ` — ${session.error.code}: ${session.error.message}` : ''}
        {' · '}
        {visible.length} turns
      </p>
      {visible.length === 0 && <p>No captions yet. Start a replay from the Developer menu.</p>}
      {visible.map(({ turn, utterances, partial }) => {
        const speaker = speakers[turn.speakerKey];
        return (
          <p key={turn.id} data-testid="turn" data-source-lang={turn.sourceLang} lang={turn.sourceLang}>
            <strong>{speaker ? speakerLabel(speaker) : turn.speakerKey}</strong>{' '}
            <small style={{ color: '#888' }}>[{turn.sourceLang}]</small>
            <br />
            {utterances.map((u) => u.text).join(' ')}
            {partial && <span data-testid="partial" style={{ color: '#999' }}> {partial}</span>}
          </p>
        );
      })}
    </main>
  );
}
