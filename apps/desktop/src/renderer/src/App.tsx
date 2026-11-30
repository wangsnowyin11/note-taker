import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_PREFERRED_LANG,
  DEFAULT_SETTINGS,
  formatAccelerator,
  defaultMeetingTitle,
  type MeetingId,
  type PrivacyPaneId,
  type Scenario,
  type SessionError,
  type SettingsPatch,
  type SpeakerKey,
  type UtteranceId,
} from '@shared/index';
import { useApi } from './api';
import { AskPanel } from './components/AskPanel'; // M3 assistant
import { AssistantLayer } from './components/Assistant'; // M3 assistant
import { CaptionList } from './components/CaptionList';
import { CatchUpButton, CatchUpCard } from './components/CatchUp';
import { EditableTitle } from './components/EditableTitle';
import { ErrorBanner } from './components/ErrorBanner';
import { KeyPointsPanel } from './components/KeyPointsPanel';
import { MeetingsView } from './components/MeetingsView';
import { BookmarkButton } from './components/Bookmarks';
import { MeetingTranscript, type MeetingTab } from './components/MeetingTranscript';
import { PRIVACY_REMINDER, SessionBar } from './components/SessionBar';
import { SettingsView } from './components/SettingsView';
import { FEATURES } from './features';
import { applyZoomAction } from './lib/captionZoom';
import { failureMessage } from './lib/failures';
import { isSessionActive } from './state/app';
import { visibleTurns } from './state/transcript';
import { useInsights } from './state/useInsights';
import { useBookmarks, useNotes } from './state/afterMeeting';
import { useLiveSession, useOverlayVisible, useSettings } from './state/useLiveSession';

type View =
  | { name: 'live' }
  | { name: 'meetings' }
  /** `initial` (M3): the tab to open and a sentence to go to. */
  | { name: 'meeting'; id: MeetingId; initial?: { tab?: MeetingTab; utteranceId?: string } }
  | { name: 'settings' };
type StartOptions = { scenario: Scenario; title: string };

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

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
  const { state, dispatch } = useLiveSession(api);
  const [settings, setSettings] = useSettings(api);
  const overlayVisible = useOverlayVisible(api);
  const [view, setView] = useState<View>({ name: 'live' });
  const previousView = useRef<View>({ name: 'live' });
  const [busy, setBusy] = useState(false);
  /** A command that was rejected outright (as opposed to a session that ended in `error`). */
  const [commandError, setCommandError] = useState<SessionError | null>(null);
  const [dismissed, setDismissed] = useState<SessionError | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const lastStart = useRef<StartOptions | null>(null);

  const { session, live } = state;

  const liveMeetingId = live.meetingId;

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
        else if (action === 'open-live') go({ name: 'live' });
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

  /* ---- M3-H: key points and "Catch me up" ---- */
  // The panel counts as open (and the summarizer as wanted) only while it is on screen.
  const insights = useInsights(api, liveMeetingId, panelOpen && view.name === 'live', active);
  const [focus, setFocus] = useState<{ utteranceId: UtteranceId; nonce: number } | null>(null);
  const showSource = useCallback(
    (utteranceId: UtteranceId) => {
      go({ name: 'live' });
      setFocus((previous) => ({ utteranceId, nonce: (previous?.nonce ?? 0) + 1 }));
    },
    [go],
  );
  const catchUp = useCallback(() => {
    go({ name: 'live' });
    insights.catchUp();
  }, [go, insights.catchUp]);
  const catchUpShortcut = settings?.settings.hotkeys.catchUp ?? null;
  /* ---- end M3-H ---- */
  const preferredLang = settings?.settings.preferredLang ?? DEFAULT_PREFERRED_LANG;
  const defaultScenario = settings?.settings.defaultScenario ?? DEFAULT_SETTINGS.defaultScenario;
  const error = commandError ?? (session.status === 'error' ? session.error : null);
  const shownError = error && error !== dismissed ? error : null;
  const defaultStart = { scenario: defaultScenario, title: '' };

  /* ---- M3 assistant ---- */
  // An Ask citation in a saved meeting: that page shows the sentence with its own (M3-H) scroll-to-source.
  const [meetingFocus, setMeetingFocus] = useState<{ utteranceId: UtteranceId; nonce: number } | null>(null);
  const askMeetingId = view.name === 'live' ? live.meetingId : view.name === 'meeting' ? view.id : null;
  /* ---- end M3 assistant ---- */

  const openMeeting = (id: MeetingId, target?: { utteranceId: string }): void => {
    // The meeting in session is shown live, not as a saved copy.
    go(id === session.meetingId && active ? { name: 'live' } : { name: 'meeting', id, ...(target ? { initial: { utteranceId: target.utteranceId } } : {}) });
  };

  /* ---- M3 "After the meeting": bookmarks while live, and the way to the notes when it ended ---- */
  const liveBookmarks = useBookmarks(api, live.meetingId);
  const endedNotes = useNotes(api, !active ? live.meetingId : null);
  const addBookmark = (): void => {
    api.bookmarks.add().catch((err: unknown) => setCommandError({ code: 'internal', message: failureMessage('Could not bookmark this moment.', err) }));
  };
  const bookmarkShortcut = settings?.settings.hotkeys.bookmark ?? null;
  const notesEntries = Object.values(endedNotes.entries);
  const notesWriting = notesEntries.some((entry) => entry.state === 'generating');
  const notesFailed = notesEntries.find((entry) => entry.state === 'failed');
  const notesReady = notesEntries.some((entry) => entry.state === 'done' && entry.markdown !== '');
  /* ---- end "After the meeting" ---- */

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
        {/* Workstream G: the compact always-on-top caption strip. */}
        <button
          type="button"
          className="tab"
          aria-pressed={overlayVisible}
          title={overlayVisible ? 'Hide the compact overlay' : 'Show the compact overlay: a small always-on-top caption strip'}
          onClick={() => void api.overlay.setVisible(!overlayVisible)}
        >
          Overlay
        </button>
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

      {/* M3 assistant: explain popover and cited-sentence marking for everything inside. */}
      <AssistantLayer preferredLang={preferredLang}>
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
              {/* M3-H: above the captions, never over them; the newest line stays where it is. */}
              {insights.state.catchUp && (
                <CatchUpCard catchUp={insights.state.catchUp} onDismiss={insights.dismissCatchUp} onRetry={catchUp} onShowSource={showSource} />
              )}
              {/* M3: once the meeting has ended, the way to its notes. */}
              {!active && live.meetingId && turns.length > 0 && (
                <div className="notes-bar" data-testid="notes-bar" data-state={notesWriting ? 'generating' : notesFailed ? 'failed' : notesReady ? 'done' : 'none'}>
                  <span role="status">
                    {notesWriting
                      ? 'The meeting has ended. Writing the notes…'
                      : notesFailed
                        ? `The notes could not be written. ${notesFailed.error?.message ?? ''}`
                        : notesReady
                          ? 'The meeting has ended. Its notes are ready.'
                          : 'The meeting has ended and is saved under Meetings.'}
                  </span>
                  <button type="button" className="button" onClick={() => go({ name: 'meeting', id: live.meetingId!, initial: { tab: 'notes' } })}>
                    {notesWriting || notesReady ? 'Open notes' : 'Notes…'}
                  </button>
                </div>
              )}
              <CaptionList
                focus={focus}
                bookmarks={liveBookmarks}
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
            {FEATURES.keyPointsPanel && (
              <KeyPointsPanel
                open={panelOpen}
                onToggle={() => setPanelOpen((open) => !open)}
                view={insights.state.keyPoints}
                speakers={live.speakers}
                mode={active ? 'live' : liveMeetingId ? 'ended' : 'none'}
                hasTranscript={turns.some((turn) => turn.utterances.length > 0)}
                onRefresh={insights.refreshKeyPoints}
                onShowSource={showSource}
              />
            )}
          </div>
        )}
        {view.name === 'meetings' && <MeetingsView activeMeetingId={session.meetingId} activeMode={session.mode} onOpen={openMeeting} />}
        {view.name === 'meeting' && (
          <MeetingTranscript
            key={`${view.id}:${view.initial?.tab ?? ''}:${view.initial?.utteranceId ?? ''}`}
            meetingId={view.id}
            preferredLang={preferredLang}
            initial={view.initial}
            onBack={() => go({ name: 'meetings' })}
            showSentence={meetingFocus}
          />
        )}
        {view.name === 'settings' && <SettingsView view={settings} onChange={changeSettings} onClose={() => back()} llm={api.llm} />}
      </main>
      </AssistantLayer>

      <SessionBar
        session={session}
        defaultScenario={defaultScenario}
        busy={busy}
        onStart={start}
        onStop={stop}
        whileRunning={
          <BookmarkButton count={liveBookmarks.length} onAdd={addBookmark} shortcut={bookmarkShortcut ? formatAccelerator(bookmarkShortcut, IS_MAC) : null} />
        }
        assist={
          <>
            {/* M3-H */}
            <CatchUpButton
              enabled={liveMeetingId !== null && turns.length > 0}
              minutes={settings?.settings.catchUpMinutes ?? DEFAULT_SETTINGS.catchUpMinutes}
              shortcut={catchUpShortcut ? formatAccelerator(catchUpShortcut, IS_MAC) : null}
              onClick={catchUp}
            />
            {/* M3 assistant: Ask, for the meeting on screen. A citation shows its sentence the way a key point does. */}
            <AskPanel
              meetingId={askMeetingId}
              hasText={view.name === 'meeting' || turns.length > 0}
              preferredLang={preferredLang}
              onCite={(citation) => (view.name === 'meeting' ? setMeetingFocus((previous) => ({ utteranceId: citation.utteranceId, nonce: (previous?.nonce ?? 0) + 1 })) : showSource(citation.utteranceId))}
            />
          </>
        }
      />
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
