import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  DEFAULT_PREFERRED_LANG,
  DEFAULT_SETTINGS,
  defaultMeetingTitle,
  type MeetingId,
  type PrivacyPaneId,
  type Scenario,
  type SessionError,
  type SettingsPatch,
  type SettingsView as SettingsData,
  type SpeakerKey,
} from '@shared/index';
import { useApi } from './api';
import { CaptionList } from './components/CaptionList';
import { EditableTitle } from './components/EditableTitle';
import { ErrorBanner } from './components/ErrorBanner';
import { KeyPointsPanel } from './components/KeyPointsPanel';
import { MeetingsView } from './components/MeetingsView';
import { MeetingTranscript } from './components/MeetingTranscript';
import { PRIVACY_REMINDER, SessionBar } from './components/SessionBar';
import { SettingsView } from './components/SettingsView';
import { FEATURES } from './features';
import { applyZoomAction } from './lib/captionZoom';
import { failureMessage } from './lib/failures';
import { appReducer, INITIAL_APP_STATE, isSessionActive } from './state/app';
import { visibleTurns } from './state/transcript';

type View = { name: 'live' } | { name: 'meetings' } | { name: 'meeting'; id: MeetingId } | { name: 'settings' };
type StartOptions = { scenario: Scenario; title: string };

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

/**
 * The full window. Layout, top to bottom:
 *   top bar     Live / Meetings, the meeting title, Settings
 *   main        captions (always the largest thing) + the reserved key-points panel
 *   bottom bar  Start / Stop, reserved assist area, the listening indicator
 */
export function App(): React.JSX.Element {
  const api = useApi();
  const [state, dispatch] = useReducer(appReducer, INITIAL_APP_STATE);
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [view, setView] = useState<View>({ name: 'live' });
  const previousView = useRef<View>({ name: 'live' });
  const [busy, setBusy] = useState(false);
  /** A command that was rejected outright (as opposed to a session that ended in `error`). */
  const [commandError, setCommandError] = useState<SessionError | null>(null);
  const [dismissed, setDismissed] = useState<SessionError | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const lastStart = useRef<StartOptions | null>(null);

  const { session, live } = state;

  // Events first, then the current state: nothing that happens in between is lost,
  // because hydration (below) re-reads everything that was saved.
  useEffect(() => {
    const unsubscribe = api.events.subscribe((event) => dispatch({ kind: 'event', event }));
    void api.session.getState().then((snapshot) => dispatch({ kind: 'event', event: { type: 'session.state', session: snapshot } }));
    void api.settings.get().then(setSettings);
    return unsubscribe;
  }, [api]);

  // Catch up whenever a meeting comes into session: on mount or reload mid-session,
  // and at session start (which also brings the meeting's title).
  const liveMeetingId = live.meetingId;
  useEffect(() => {
    if (!liveMeetingId) return;
    let cancelled = false;
    void api.meetings.get(liveMeetingId).then((detail) => {
      if (detail && !cancelled) dispatch({ kind: 'hydrate', detail });
    });
    return () => {
      cancelled = true;
    };
  }, [api, liveMeetingId]);

  const go = useCallback((next: View) => {
    setView((current) => {
      if (current.name !== 'settings') previousView.current = current;
      return next;
    });
  }, []);
  /** `whileTyping`: Escape was pressed in a text field or a select. */
  const back = useCallback((whileTyping = false) => {
    setView((current) => {
      // Settings has no half-typed text worth protecting from Escape (a key draft is
      // never kept anyway), so Escape leaves it from anywhere, focused field included.
      if (current.name === 'settings') return previousView.current;
      if (current.name === 'meeting' && !whileTyping) return { name: 'meetings' };
      return current;
    });
  }, []);

  // Cmd+, opens Settings (also the app menu's "Settings…"); Escape goes back from a sub-page.
  // An Escape that something else already handled (a speaker rename, a confirmation) never gets here.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        go({ name: 'settings' });
      } else if (e.key === 'Escape' && !e.defaultPrevented) {
        back(isTypingTarget(e.target));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go, back]);

  // Application menu: "Settings…" and View > Zoom (caption text size).
  useEffect(
    () =>
      api.menu.subscribe((action) => {
        if (action === 'open-settings') go({ name: 'settings' });
        else applyZoomAction(action);
      }),
    [api, go],
  );

  const start = useCallback(
    (options: StartOptions) => {
      lastStart.current = options;
      setBusy(true);
      setCommandError(null);
      setDismissed(null);
      go({ name: 'live' });
      api.session
        .start({ scenario: options.scenario, ...(options.title ? { title: options.title } : {}) })
        .then(
          (snapshot) => dispatch({ kind: 'event', event: { type: 'session.state', session: snapshot } }),
          (err: unknown) => setCommandError({ code: 'internal', message: failureMessage('Could not start the session.', err) }),
        )
        .finally(() => setBusy(false));
    },
    [api, go],
  );

  const stop = useCallback(() => {
    setBusy(true);
    api.session
      .stop()
      .then(
        (snapshot) => dispatch({ kind: 'event', event: { type: 'session.state', session: snapshot } }),
        (err: unknown) => setCommandError({ code: 'internal', message: failureMessage('Could not stop the session.', err) }),
      )
      .finally(() => setBusy(false));
  }, [api]);

  const rename = useCallback(
    (speakerKey: SpeakerKey, displayName: string | null) => {
      if (!liveMeetingId) return;
      // The new name is applied when `speaker.renamed` comes back, the same way for every window.
      api.speakers.rename({ meetingId: liveMeetingId, speakerKey, displayName }).catch((err: unknown) => {
        setCommandError({ code: 'internal', message: failureMessage('Could not rename the speaker.', err) });
      });
    },
    [api, liveMeetingId],
  );

  const renameMeeting = useCallback(
    (title: string) => {
      if (!liveMeetingId) return;
      // The new title is applied when `meeting.renamed` comes back, the same way for every window.
      api.meetings.rename({ meetingId: liveMeetingId, title }).catch((err: unknown) => {
        setCommandError({ code: 'internal', message: failureMessage('Could not rename the meeting.', err) });
      });
    },
    [api, liveMeetingId],
  );

  const changeSettings = useCallback(
    async (patch: SettingsPatch) => {
      setSettings(await api.settings.set(patch));
    },
    [api],
  );

  const openPrivacy = useCallback(
    (pane: PrivacyPaneId) => {
      api.system.openPrivacySettings(pane).catch((err: unknown) => {
        // The steps stay on screen; say that the shortcut to them did not work.
        setCommandError({ code: 'internal', message: failureMessage('Could not open System Settings.', err) });
      });
    },
    [api],
  );

  const turns = useMemo(() => visibleTurns(live.turns), [live.turns]);
  const active = isSessionActive(session);
  const preferredLang = settings?.settings.preferredLang ?? DEFAULT_PREFERRED_LANG;
  const defaultScenario = settings?.settings.defaultScenario ?? DEFAULT_SETTINGS.defaultScenario;
  const error = commandError ?? (session.status === 'error' ? session.error : null);
  const shownError = error && error !== dismissed ? error : null;
  const defaultStart = { scenario: defaultScenario, title: '' };

  const openMeeting = (id: MeetingId): void => {
    // The meeting in session is shown live, not as a saved copy.
    go(id === session.meetingId ? { name: 'live' } : { name: 'meeting', id });
  };

  return (
    <div className="app">
      <header className="top-bar">
        <nav className="tabs" aria-label="Views">
          <button type="button" className="tab" aria-current={view.name === 'live' ? 'page' : undefined} onClick={() => go({ name: 'live' })}>
            Live
          </button>
          <button
            type="button"
            className="tab"
            aria-current={view.name === 'meetings' || view.name === 'meeting' ? 'page' : undefined}
            onClick={() => go({ name: 'meetings' })}
          >
            Meetings
          </button>
        </nav>
        <p className="top-title" data-testid="meeting-title">
          {view.name === 'live' && live.meeting && (
            <EditableTitle
              title={live.meeting.title}
              defaultTitle={defaultMeetingTitle(live.meeting.startedAt)}
              onRename={renameMeeting}
            />
          )}
        </p>
        <button
          type="button"
          className="tab"
          aria-current={view.name === 'settings' ? 'page' : undefined}
          aria-keyshortcuts="Meta+,"
          title="Settings (⌘,)"
          onClick={() => go({ name: 'settings' })}
        >
          Settings
        </button>
      </header>

      <main className="main">
        {view.name === 'live' && (
          <div className="live">
            <div className="live-captions">
              {shownError && (
                <ErrorBanner
                  error={shownError}
                  onRetry={() => start(lastStart.current ?? defaultStart)}
                  onOpenSettings={() => go({ name: 'settings' })}
                  onOpenPrivacy={openPrivacy}
                  onDismiss={() => {
                    setDismissed(shownError);
                    setCommandError(null);
                  }}
                />
              )}
              <CaptionList
                turns={turns}
                speakers={live.speakers}
                meetingStartedAt={live.meeting?.startedAt ?? (active ? session.startedAt : null)}
                preferredLang={preferredLang}
                live={active}
                meetingKey={live.meetingId}
                onRename={rename}
                label="Live captions"
                empty={<EmptyLive active={active} />}
              />
            </div>
            {FEATURES.keyPointsPanel && <KeyPointsPanel open={panelOpen} onToggle={() => setPanelOpen((open) => !open)} />}
          </div>
        )}
        {view.name === 'meetings' && <MeetingsView activeMeetingId={session.meetingId} activeMode={session.mode} onOpen={openMeeting} />}
        {view.name === 'meeting' && (
          <MeetingTranscript key={view.id} meetingId={view.id} preferredLang={preferredLang} onBack={() => go({ name: 'meetings' })} />
        )}
        {view.name === 'settings' && <SettingsView view={settings} onChange={changeSettings} onClose={() => back()} llm={api.llm} />}
      </main>

      <SessionBar session={session} defaultScenario={defaultScenario} busy={busy} onStart={start} onStop={stop} />
    </div>
  );
}

function EmptyLive({ active }: { active: boolean }): React.JSX.Element {
  if (active) {
    return <p className="empty-lead">Listening. Captions appear here as soon as someone speaks.</p>;
  }
  return (
    <>
      <p className="empty-lead">Press Start to caption a meeting.</p>
      <p className="muted">{PRIVACY_REMINDER}</p>
    </>
  );
}
