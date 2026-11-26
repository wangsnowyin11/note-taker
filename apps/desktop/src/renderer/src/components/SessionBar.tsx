import { useEffect, useState } from 'react';
import { SCENARIOS, type Scenario, type SessionSnapshot } from '@shared/index';
import { formatElapsed } from '../lib/format';
import { isSessionActive } from '../state/app';

export const SCENARIO_LABELS: Record<Scenario, { label: string; hint: string }> = {
  online: { label: 'Online', hint: 'A call on this Mac: captions the other people (system audio) and you (microphone).' },
  room: { label: 'In room', hint: 'Everyone is in one room: captions what the microphone hears.' },
  hybrid: { label: 'Hybrid', hint: 'You are in the room and remote people are on this Mac: captions both.' },
};

type Props = {
  session: SessionSnapshot;
  /** Scenario pre-selected for the next meeting (from settings). */
  defaultScenario: Scenario;
  /** True between pressing Start or Stop and the main process answering. */
  busy: boolean;
  onStart: (options: { scenario: Scenario; title: string }) => void;
  onStop: () => void;
};

/**
 * The bottom bar (PRD 6.3 sketch): session controls on the left, a reserved
 * area for the M3 "Catch me up" and "Ask" buttons, and the persistent
 * listening indicator on the right.
 */
export function SessionBar({ session, defaultScenario, busy, onStart, onStop }: Props): React.JSX.Element {
  const [scenario, setScenario] = useState<Scenario | null>(null);
  const [title, setTitle] = useState('');
  const active = isSessionActive(session);
  const chosen = scenario ?? defaultScenario;

  return (
    <footer className="session-bar">
      {active ? (
        <div className="session-controls">
          <button
            type="button"
            className="button button-stop"
            onClick={onStop}
            disabled={busy || session.status === 'stopping'}
          >
            <span className="stop-glyph" aria-hidden="true" />
            Stop
          </button>
        </div>
      ) : (
        <form
          className="session-controls"
          aria-label="Start a meeting"
          onSubmit={(e) => {
            e.preventDefault();
            onStart({ scenario: chosen, title: title.trim() });
            setTitle('');
          }}
        >
          <button type="submit" className="button button-primary" disabled={busy}>
            Start
          </button>
          <fieldset className="segmented" aria-label="Meeting type">
            {SCENARIOS.map((value) => (
              <label key={value} className="segment" title={SCENARIO_LABELS[value].hint}>
                <input
                  type="radio"
                  name="scenario"
                  value={value}
                  checked={chosen === value}
                  onChange={() => setScenario(value)}
                />
                <span>{SCENARIO_LABELS[value].label}</span>
              </label>
            ))}
          </fieldset>
          <input
            className="text-input title-input"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Meeting title (optional)"
            aria-label="Meeting title (optional)"
            maxLength={120}
          />
        </form>
      )}

      {/* Reserved for M3: "Catch me up" and "Ask…" go here. */}
      <div className="session-bar-slot" data-slot="assist" />

      <ListeningIndicator session={session} />
    </footer>
  );
}

const STATUS_TEXT: Record<SessionSnapshot['status'], string> = {
  idle: 'Not listening',
  starting: 'Starting…',
  listening: 'Listening',
  reconnecting: 'Listening',
  stopping: 'Stopping…',
  error: 'Stopped',
};

/** Always on screen. Says plainly whether the app is listening, and whether audio is being kept. */
export function ListeningIndicator({ session }: { session: SessionSnapshot }): React.JSX.Element {
  const on = session.status === 'listening' || session.status === 'reconnecting';
  return (
    <div className="indicator" data-status={session.status} role="status" aria-live="polite" data-testid="session-status">
      {session.status === 'reconnecting' && (
        <span className="badge badge-warn" title="The connection to the speech service dropped. Reconnecting; captions resume by themselves.">
          Reconnecting…
        </span>
      )}
      {session.mode === 'replay' && isSessionActive(session) && (
        <span className="badge" title="Playing a saved event log, not a live meeting.">
          Replay
        </span>
      )}
      {session.keepingRawAudio && (
        <span className="badge badge-warn" title="Raw audio of this meeting is being saved on this Mac (Settings > Keep raw audio).">
          Keeping audio
        </span>
      )}
      <span className="indicator-dot" aria-hidden="true" />
      <span className="indicator-text">{STATUS_TEXT[session.status]}</span>
      {on && session.startedAt !== null && <Elapsed since={session.startedAt} />}
    </div>
  );
}

function Elapsed({ since }: { since: number }): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  // Not announced: a screen reader should not read out every second.
  return (
    <span className="indicator-time" aria-hidden="true">
      {formatElapsed(now - since)}
    </span>
  );
}
