import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_PREFERRED_LANG,
  DEFAULT_SETTINGS,
  formatAccelerator,
  defaultMeetingTitle,
  setupStepForError,
  type MeetingId,
  type OnboardingStepId,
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
import { SideRegion, type SideTab } from './components/SideRegion';
import { NARROW_WINDOW, useMediaQuery } from './lib/useMediaQuery';
import { AudioHintNotice, LevelMeter } from './components/LevelMeter'; // M4-A
import { Onboarding } from './components/onboarding/Onboarding'; // M4-A
import { useAudioLevels, useSetup } from './state/useSetup'; // M4-A
import { FEATURES } from './features';
import { applyZoomAction } from './lib/captionZoom';
import { MeetingTerms } from './components/MeetingTerms';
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
  | { name: 'settings' }
  /** M4-A: guided setup. `step`: open there instead of where the user left off; `nonce` makes each opening a fresh page. */
  | { name: 'onboarding'; step?: OnboardingStepId; nonce: number };
type StartOptions = { scenario: Scenario; title: string; /** M4: terms typed for this meeting. */ keyterms?: string[] };
/** What the side region of the live view can show; one at a time. */
type LiveTab = 'keyPoints' | 'catchUp' | 'ask';

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

/**
 * The full window. Layout, top to bottom:
 *   top bar     Live / Meetings, the meeting title, Settings
 *   top bar     ... and, next to the title, the one-line notices (the meeting has ended, an input is silent)
 *   main        captions (always the largest thing); the side region (key points, catch-up, Ask)
 *               only while one of them has been asked for
 *   bottom bar  Start / Stop, the one way into each view of the side region, the listening indicator
 *
 * The rule of the live view: nothing is ever inserted into the caption flow and nothing
 * is drawn over the line being spoken. Everything on demand opens in the side region.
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
  const [side, setSide] = useState<LiveTab | null>(null);
  const narrow = useMediaQuery(NARROW_WINDOW);
  const [askFocus, setAskFocus] = useState(0);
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
        else if (action === 'open-onboarding') openSetupRef.current(); // M4-A
        else if (action === 'explain-latest') {
          // M4: the global hotkey. Explain lives on the live view of this window.
          go({ name: 'live' });
          setExplainLatest((n) => n + 1);
        } else applyZoomAction(action);
      }),
    [api, go],
  );

  /* ---- M4-A: guided setup, setup status, input levels ---- */
  const [setupView, refreshSetup] = useSetup(api);
  const audio = useAudioLevels(api);
  const setupNonce = useRef(0);
  const openSetup = useCallback(
    (step?: OnboardingStepId | 'restart') => {
      const open = (at?: OnboardingStepId): void => go({ name: 'onboarding', ...(at ? { step: at } : {}), nonce: ++setupNonce.current });
      if (step === 'restart') void api.setup.setProgress({ restart: true }).then(() => open('welcome'), () => open('welcome'));
      else open(step);
    },
    [api, go],
  );
  const openSetupRef = useRef(openSetup);
  openSetupRef.current = openSetup;
  // A first launch opens setup by itself, once, and only from the idle start screen.
  const autoShown = useRef(false);
  useEffect(() => {
    if (!setupView || autoShown.current) return;
    autoShown.current = true;
    if (setupView.autoShow) setView((current) => (current.name === 'live' ? { name: 'onboarding', nonce: ++setupNonce.current } : current));
  }, [setupView]);
  const closeSetup = useCallback(() => {
    void api.setup.setProgress({ closed: true }).catch(() => undefined);
    go({ name: 'live' });
  }, [api, go]);
  const forgetMeeting = useCallback((meetingId: MeetingId) => dispatch({ kind: 'forget', meetingId }), [dispatch]);
  /* ---- end M4-A ---- */
  /** M4: counts presses of the global "explain the latest sentence" hotkey. */
  const [explainLatest, setExplainLatest] = useState(0);

  const start = useCallback(
    (options: StartOptions) => {
      lastStart.current = options;
      setBusy(true);
      setCommandError(null);
      setDismissed(null);
      go({ name: 'live' });
      api.session
        .start({ scenario: options.scenario, ...(options.title ? { title: options.title } : {}), ...(options.keyterms?.length ? { keyterms: options.keyterms } : {}) })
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

  /* M4 "this is me": applied when `speaker.selfChanged` comes back, the same way for every window. */
  const setSelf = useCallback(
    (speakerKey: SpeakerKey, isSelf: boolean) => {
      if (!liveMeetingId) return;
      api.speakers.setSelf({ meetingId: liveMeetingId, speakerKey, isSelf }).catch((err: unknown) => {
        setCommandError({ code: 'internal', message: failureMessage('Could not change who is marked as you.', err) });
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
  // The key points count as open (and the summarizer as wanted) only while that tab is on
  // screen: not when the side region shows the catch-up or Ask.
  const insights = useInsights(api, liveMeetingId, side === 'keyPoints' && view.name === 'live', active);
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
    setSide('catchUp');
  }, [go, insights.catchUp]);
  // A summary asked for elsewhere (the hotkey, the overlay) opens its tab; a card that is
  // closed (here or in the overlay) closes it.
  const cardId = insights.state.catchUp?.requestId ?? null;
  const seenCard = useRef(cardId);
  useEffect(() => {
    if (cardId === seenCard.current) return;
    seenCard.current = cardId;
    setSide((current) => (cardId ? 'catchUp' : current === 'catchUp' ? null : current));
  }, [cardId]);
  const catchUpShortcut = settings?.settings.hotkeys.catchUp ?? null;
  /* ---- end M3-H ---- */
  const preferredLang = settings?.settings.preferredLang ?? DEFAULT_PREFERRED_LANG;
  const defaultScenario = settings?.settings.defaultScenario ?? DEFAULT_SETTINGS.defaultScenario;
  const error = commandError ?? (session.status === 'error' ? session.error : null);
  const shownError = error && error !== dismissed ? error : null;
  const defaultStart = { scenario: defaultScenario, title: '' };
  /* ---- M4-A ---- */
  // Offered after the first caption, not before it: only once setup is finished and captions can start.
  const claudeState = setupView?.status.items.find((item) => item.id === 'claude')?.state;
  const translationOff = setupView !== null && setupView.status.canStart && setupView.onboarding.finishedAt !== null && (claudeState === 'not-set-up' || claudeState === 'unverified');
  const finishSetup = (startNow: boolean): void => {
    void api.setup.setProgress({ finished: true }).catch(() => undefined);
    if (startNow && !active) start(defaultStart);
    else go({ name: 'live' });
  };
  // Levels and the hint belong to the session on screen (not to a capture test in setup).
  const sessionAudio = active && audio.meetingId === session.meetingId;
  const audioNotice =
    sessionAudio && audio.hint && audio.hint.meetingId === session.meetingId ? <AudioHintNotice hint={audio.hint} onFix={(step) => openSetup(step)} /> : null;
  /* ---- end M4-A ---- */

  const hasCaptions = turns.length > 0;
  const canCatchUp = active && liveMeetingId !== null && hasCaptions;
  const catchUpMinutes = settings?.settings.catchUpMinutes ?? DEFAULT_SETTINGS.catchUpMinutes;
  const selectSide = (tab: LiveTab | null): void => {
    // "Catch me up" is an action: with no summary on screen, pressing its tab asks for one.
    if (tab === 'catchUp' && !insights.state.catchUp && canCatchUp) insights.catchUp();
    setSide(tab);
  };
  // The bar's buttons: a second press on the view that shows closes the region again.
  const toggleKeyPoints = (): void => setSide((current) => (current === 'keyPoints' ? null : 'keyPoints'));
  const toggleAsk = (): void => {
    if (side === 'ask') return setSide(null);
    go({ name: 'live' });
    setSide('ask');
    setAskFocus((n) => n + 1);
  };

  const openMeeting = (id: MeetingId, target?: { utteranceId?: string; tab?: 'notes' }): void => {
    // The meeting in session is shown live, not as a saved copy.
    if (id === session.meetingId && active) return go({ name: 'live' });
    // A search result: a sentence of the transcript, or (M4) the notes.
    const initial = target?.utteranceId ? { utteranceId: target.utteranceId } : target?.tab ? { tab: target.tab } : undefined;
    go({ name: 'meeting', id, ...(initial ? { initial } : {}) });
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

  const sideTabs: SideTab<LiveTab>[] = [
    ...(FEATURES.keyPointsPanel
      ? [
          {
            id: 'keyPoints' as const,
            label: 'Key points',
            hint: 'What each person said, decisions and action items',
            content: (
              <KeyPointsPanel
                open={side === 'keyPoints'}
                view={insights.state.keyPoints}
                speakers={live.speakers}
                mode={active ? 'live' : liveMeetingId ? 'ended' : 'none'}
                hasTranscript={turns.some((turn) => turn.utterances.length > 0)}
                onRefresh={insights.refreshKeyPoints}
                onShowSource={showSource}
                preferredLang={preferredLang}
                onSetView={insights.setKeyPointsView}
              />
            ),
          },
        ]
      : []),
    // Offered while a meeting runs; afterwards only as long as a summary is still on screen.
    ...(active || insights.state.catchUp
      ? [
          {
            id: 'catchUp' as const,
            label: 'Catch me up',
            hint: `A short summary of the last ${catchUpMinutes === 1 ? 'minute' : `${catchUpMinutes} minutes`}, in your language`,
            content: (
              <div className="catch-up-tab">
                {insights.state.catchUp ? (
                  <CatchUpCard catchUp={insights.state.catchUp} onDismiss={insights.dismissCatchUp} onRetry={catchUp} onShowSource={showSource} />
                ) : (
                  <p className="muted">{canCatchUp ? 'A short summary of the last minutes appears here.' : 'Available once the meeting has captions.'}</p>
                )}
                {canCatchUp && insights.state.catchUp && insights.state.catchUp.status !== 'streaming' && (
                  <CatchUpButton enabled minutes={catchUpMinutes} label="Catch me up again" testId="catch-up-again" className="button button-quiet" onClick={catchUp} />
                )}
              </div>
            ),
          },
        ]
      : []),
    {
      id: 'ask' as const,
      label: 'Ask',
      hint: 'Ask a question about this meeting',
      content: (
        <AskPanel
          showing={side === 'ask'}
          focusNonce={askFocus}
          meetingId={liveMeetingId}
          hasText={hasCaptions}
          preferredLang={preferredLang}
          onCite={(citation) => showSource(citation.utteranceId)}
        />
      ),
    },
  ];
  // M3: once the meeting has ended, the way to its notes. In the top bar, not in the caption
  // column: the last thing said stays where it is (M3-D-02).
  const notesNotice =
    !active && live.meetingId && hasCaptions ? (
      <div className="notes-bar" data-testid="notes-bar" data-state={notesWriting ? 'generating' : notesFailed ? 'failed' : notesReady ? 'done' : 'none'}>
        <span role="status">
          <span className="notes-long">
            {notesWriting
              ? 'The meeting has ended. Writing the notes…'
              : notesFailed
                ? `The notes could not be written. ${notesFailed.error?.message ?? ''}`
                : notesReady
                  ? 'The meeting has ended. Its notes are ready.'
                  : 'The meeting has ended and is saved under Meetings.'}
          </span>
          {/* The same in a few words, for the one-row strip of a narrow window (styles.css). */}
          <span className="notes-short" aria-hidden="true">
            {notesWriting ? 'Writing notes…' : notesFailed ? 'Notes failed' : notesReady ? 'Notes ready' : 'Meeting saved'}
          </span>
        </span>
        <button type="button" className="button" onClick={() => go({ name: 'meeting', id: live.meetingId!, initial: { tab: 'notes' } })}>
          {notesWriting || notesReady ? 'Open notes' : 'Notes…'}
        </button>
      </div>
    ) : null;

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
        {/* One line, in a bar whose height never changes: it moves nothing and covers nothing. */}
        {view.name === 'live' && (audioNotice ?? notesNotice) && <div className="top-notice">{audioNotice ?? notesNotice}</div>}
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
                  setupStep={setupStepForError(shownError.code, setupView?.status ?? null)}
                  onOpenSetup={(step) => openSetup(step)}
                />
              )}
              <CaptionList
                focus={focus}
                explainLatest={explainLatest}
                bookmarks={liveBookmarks}
                turns={turns}
                speakers={live.speakers}
                meetingStartedAt={live.meeting?.startedAt ?? (active ? session.startedAt : null)}
                preferredLang={preferredLang}
                live={active}
                meetingKey={live.meetingId}
                onRename={rename}
                onSetSelf={(live.meeting?.scenario ?? session.scenario) === 'online' ? undefined : setSelf}
                label="Live captions"
                empty={<EmptyLive active={active} setupUnfinished={setupView !== null && !setupView.status.canStart} translationOff={translationOff} onOpenSetup={(step) => openSetup(step)} />}
              />
            </div>
            <SideRegion<LiveTab> label="Key points, catch-up and questions" tabs={sideTabs} active={side} onSelect={selectSide} />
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
          />
        )}
        {view.name === 'settings' && (
          <SettingsView view={settings} onChange={changeSettings} onClose={() => back()} llm={api.llm} glossary={api.glossary} setup={setupView} onOpenSetup={openSetup} />
        )}
        {/* M4-A: guided setup is a page like Settings; the bars above and below stay usable. */}
        {view.name === 'onboarding' && (
          <Onboarding
            key={view.nonce}
            view={setupView}
            settings={settings}
            onChangeSettings={changeSettings}
            initialStep={view.step}
            session={session}
            live={live}
            levels={audio}
            onRefresh={() => void refreshSetup()}
            onClose={closeSetup}
            onFinish={finishSetup}
            onOpenGlossary={() => {
              // Setup is finished either way; the glossary is a section of Settings.
              void api.setup.setProgress({ finished: true }).catch(() => undefined);
              go({ name: 'settings' });
            }}
            onForgetMeeting={forgetMeeting}
          />
        )}
      </main>
      </AssistantLayer>

      <SessionBar
        session={session}
        defaultScenario={defaultScenario}
        busy={busy}
        onStart={start}
        onStop={stop}
        showStart={view.name !== 'meeting'}
        levels={sessionAudio ? <LevelMeter channels={audio.channels} /> : null}
        narrow={narrow}
        whileRunning={<BookmarkButton count={liveBookmarks.length} onAdd={addBookmark} shortcut={bookmarkShortcut ? formatAccelerator(bookmarkShortcut, IS_MAC) : null} />}
        // M4 glossary: this meeting's own terms (saved meetings only: a replay that is not saved has none), from the "More" menu.
        sessionTerms={
          liveMeetingId && session.mode === 'live'
            ? (control) => <MeetingTerms key={liveMeetingId} mode="meeting" meetingId={liveMeetingId} api={api.glossary} open={control.open} onOpenChange={control.onOpenChange} />
            : undefined
        }
        // The one way into each view of the side region (M4-D-07): buttons, or the same as menu items on a narrow window.
        assist={
          active && view.name === 'live' ? (
            <>
              <button type="button" className="button" data-testid="key-points-button" aria-pressed={side === 'keyPoints'} title="What each person said, decisions and action items" onClick={toggleKeyPoints}>
                Key points
              </button>
              {/* M3-H */}
              <CatchUpButton enabled={canCatchUp} minutes={catchUpMinutes} shortcut={catchUpShortcut ? formatAccelerator(catchUpShortcut, IS_MAC) : null} onClick={catchUp} />
              {/* M3 assistant: opens the Ask view of the side region with the question box ready. */}
              <button type="button" className="button" data-testid="ask-button" aria-pressed={side === 'ask'} title="Ask a question about this meeting" onClick={toggleAsk}>
                Ask
              </button>
            </>
          ) : null
        }
        menuItems={
          active && view.name === 'live'
            ? [
                { id: 'keyPoints', label: 'Key points', checked: side === 'keyPoints', onSelect: toggleKeyPoints },
                { id: 'catchUp', label: 'Catch me up', disabled: !canCatchUp, onSelect: catchUp },
                { id: 'ask', label: 'Ask', checked: side === 'ask', onSelect: toggleAsk },
              ]
            : []
        }
      />
    </div>
  );
}

function EmptyLive({
  active,
  setupUnfinished,
  translationOff,
  onOpenSetup,
}: {
  active: boolean;
  setupUnfinished?: boolean;
  translationOff?: boolean;
  onOpenSetup?: (step?: OnboardingStepId) => void;
}): React.JSX.Element {
  if (active) {
    return <p className="empty-lead">Listening. Captions appear here as soon as someone speaks.</p>;
  }
  return (
    <>
      <p className="empty-lead">Press Start to caption a meeting.</p>
      <p className="muted">{PRIVACY_REMINDER}</p>
      {/* M4-A: only on the empty start screen, never among captions. */}
      {setupUnfinished && onOpenSetup && (
        <p className="muted" data-testid="setup-unfinished">
          Setup is not finished yet.{' '}
          <button type="button" className="link-button" onClick={() => onOpenSetup()}>
            Continue setup
          </button>
        </p>
      )}
      {!setupUnfinished && translationOff && onOpenSetup && (
        <p className="muted" data-testid="translation-off">
          Translation and summaries are not turned on yet.{' '}
          <button type="button" className="link-button" onClick={() => onOpenSetup('claude')}>
            Turn on
          </button>
        </p>
      )}
    </>
  );
}
