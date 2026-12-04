import { useEffect, useId, useRef, useState } from 'react';
import { MEETING_TITLE_MAX, SCENARIOS, type Scenario, type SessionSnapshot } from '@shared/index';
import { formatElapsed } from '../lib/format';
import { isSessionActive } from '../state/app';
import { MeetingTerms } from './MeetingTerms';
import { OverflowMenu, type MenuItem } from './OverflowMenu';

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
  onStart: (options: { scenario: Scenario; title: string; /** M4: terms typed for this meeting, `term` or `term = note`. */ keyterms?: string[] }) => void;
  onStop: () => void;
  /** The ways into the side region while the live meeting is on screen, as buttons ("Key points", "Catch me up", "Ask"). */
  assist?: React.ReactNode;
  /** The same as items of the "More" menu, when the window is too narrow for the buttons. */
  menuItems?: readonly MenuItem[];
  /**
   * M4 glossary, during a session: the running meeting's Terms panel. It is opened from the
   * "More" menu ("Terms"), so it gets the open state and renders no button of its own.
   */
  sessionTerms?: (control: { open: boolean; onOpenChange: (open: boolean) => void }) => React.ReactNode;
  /** The window is narrow (see NARROW_WINDOW): secondary items go to the "More" menu. */
  narrow?: boolean;
  /**
   * False on a saved meeting's page: nothing there starts a meeting, so the bar
   * shows no session controls unless a session is running (then Stop stays).
   */
  showStart?: boolean;
  /** M3: something to show next to Stop while a session runs (the bookmark button). */
  whileRunning?: React.ReactNode;
  /** M4-A: the input level meter, next to the listening indicator. */
  levels?: React.ReactNode;
};

/**
 * The bottom bar (PRD 6.3 sketch), always one row (M3-D-10):
 *  - no session: only what starts a meeting. Start, the meeting type, and one
 *    field group for what the meeting is about: its optional title with its
 *    "Terms" (on a narrow window the title is left out and Terms is in the
 *    "More" menu). Nothing on a saved meeting's page;
 *  - in session: Stop, Bookmark, the ways into the side region ("Key points",
 *    "Catch me up", "Ask") and a "More" menu with the meeting's Terms. On a
 *    narrow window the three are items of that menu too. Each has one place;
 *  - always, on the right: the listening indicator and the privacy note.
 */
export function SessionBar({ session, defaultScenario, busy, onStart, onStop, assist, menuItems, sessionTerms, narrow = false, whileRunning, levels, showStart = true }: Props): React.JSX.Element {
  const [scenario, setScenario] = useState<Scenario | null>(null);
  const [title, setTitle] = useState('');
  const [terms, setTerms] = useState<string[]>([]); // M4: this meeting's terms, collected before Start
  const [termsOpen, setTermsOpen] = useState(false);
  const active = isSessionActive(session);
  const chosen = scenario ?? defaultScenario;
  // The panel belongs to one state of the bar: it does not stay open across Start or Stop.
  useEffect(() => setTermsOpen(false), [active]);

  // Stop is replaced by Start when the session ends. If Stop had the focus,
  // Start gets it, so a keyboard user is not dropped onto the page body.
  const startRef = useRef<HTMLButtonElement>(null);
  const stopHadFocus = useRef(false);
  useEffect(() => {
    if (active || busy || !stopHadFocus.current) return;
    stopHadFocus.current = false;
    const focused = document.activeElement;
    if (!focused || focused === document.body) startRef.current?.focus({ preventScroll: true });
  }, [active, busy]);

  return (
    <footer className="session-bar" data-active={active}>
      {active ? (
        <div className="session-controls">
          <button
            type="button"
            className="button button-stop"
            onClick={(e) => {
              stopHadFocus.current = document.activeElement === e.currentTarget;
              onStop();
            }}
            disabled={busy || session.status === 'stopping'}
          >
            <span className="stop-glyph" aria-hidden="true" />
            Stop
          </button>
          {whileRunning}
        </div>
      ) : !showStart ? null : (
        <form
          className="session-controls"
          aria-label="Start a meeting"
          onSubmit={(e) => {
            e.preventDefault();
            onStart({ scenario: chosen, title: title.trim(), ...(terms.length > 0 ? { keyterms: terms } : {}) });
            setTitle('');
            setTerms([]);
          }}
        >
          <button ref={startRef} type="submit" className="button button-primary" disabled={busy}>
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
          {/* What the meeting is about: its title and its terms, one group. */}
          <span className="title-group">
          <input
            className="text-input title-input"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Meeting title (optional)"
            aria-label="Meeting title (optional)"
            maxLength={MEETING_TITLE_MAX}
          />
          {!narrow && <MeetingTerms mode="draft" terms={terms} onChange={setTerms} />}
          </span>
          {narrow && (
            <>
              <OverflowMenu items={[{ id: 'terms', label: 'Terms for this meeting', detail: terms.length > 0 ? String(terms.length) : undefined, onSelect: () => setTermsOpen(true) }]} />
              <MeetingTerms mode="draft" terms={terms} onChange={setTerms} open={termsOpen} onOpenChange={setTermsOpen} />
            </>
          )}
        </form>
      )}

      {assist && !narrow && (
        <div className="session-bar-slot" data-slot="assist">
          {assist}
        </div>
      )}
      {active && (
        <>
          <OverflowMenu
            items={[...(narrow ? (menuItems ?? []) : []), ...(sessionTerms ? [{ id: 'terms', label: 'Terms for this meeting', onSelect: () => setTermsOpen(true) }] : [])]}
          />
          {sessionTerms?.({ open: termsOpen, onOpenChange: setTermsOpen })}
        </>
      )}

      <div className="indicator-group">
        {levels}
        <ListeningIndicator session={session} />
        <PrivacyNote />
      </div>
    </footer>
  );
}

export const PRIVACY_REMINDER =
  "Audio is sent to a cloud speech service to be transcribed; the transcript stays on this Mac. Depending on your company's policy and local law, you may need to tell the other participants.";

/**
 * PRD 7: the reminder that participants may need to be told stays one click
 * away at all times, next to the listening indicator, also once captions fill
 * the view.
 */
export function PrivacyNote(): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const noteId = useId();
  const rootRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [open]);
  return (
    <span
      ref={rootRef}
      className="privacy-note"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className="info-button"
        aria-expanded={open}
        aria-controls={noteId}
        aria-label="Privacy: who may need to be told"
        title="Privacy: who may need to be told"
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">i</span>
      </button>
      <span id={noteId} className="privacy-popover" role="note" hidden={!open} data-testid="privacy-reminder">
        {PRIVACY_REMINDER}
      </span>
    </span>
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
