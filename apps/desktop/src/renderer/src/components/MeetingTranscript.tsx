import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { defaultMeetingTitle, nearestTurnId, sameLang, type LangCode, type MeetingId, type SpeakerKey, type StoredBookmark, type UtteranceId } from '@shared/index';
import { useApi } from '../api';
import { failureMessage } from '../lib/failures';
import { formatDateTime } from '../lib/format';
import { langName } from '../lib/langs';
import { translatableTurns } from '../lib/turnDisplay';
import { emptyTranscript, transcriptReducer, visibleTurns, type TranslateAllState, type TurnView } from '../state/transcript';
import { useInsights } from '../state/useInsights';
import { useBookmarks } from '../state/afterMeeting';
import { BookmarkList } from './Bookmarks';
import { CaptionList } from './CaptionList';
import { NotesPanel } from './NotesPanel';
import { EditableTitle } from './EditableTitle';
import { AskPanel } from './AskPanel';
import { KeyPointsPanel } from './KeyPointsPanel';
import { SideRegion } from './SideRegion';
import { MeetingKind, meetingDuration } from './MeetingsView';

export type MeetingTab = 'transcript' | 'notes' | 'bookmarks';

type Props = {
  meetingId: MeetingId;
  preferredLang: LangCode;
  onBack: () => void;
  /** M3: where to open the meeting: a tab, and a sentence of the transcript to go to (a search result). */
  initial?: { tab?: MeetingTab; utteranceId?: string };
  /** M3 assistant: a sentence to bring into view and highlight (an Ask citation); a new `nonce` asks again. */
  showSentence?: { utteranceId: UtteranceId; nonce: number } | null;
};

/**
 * A saved meeting, read-only, in the same caption view as a live one. Speaker
 * names can still be corrected; the text cannot change.
 */
export function MeetingTranscript({ meetingId, preferredLang, onBack, initial, showSentence }: Props): React.JSX.Element {
  const api = useApi();
  const [state, dispatch] = useReducer(transcriptReducer, meetingId, emptyTranscript);
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing'>('loading');
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /* ---- M3-H: the stored key points, in the same panel as the live view ---- */
  const [side, setSide] = useState<'keyPoints' | 'ask' | null>(null);
  const [askFocus, setAskFocus] = useState(0);
  const panelOpen = side === 'keyPoints';
  const insights = useInsights(api, meetingId, panelOpen);
  const insightsDispatch = insights.dispatch;
  const [focus, setFocus] = useState<{ utteranceId: UtteranceId; nonce: number } | null>(null);
  const showSource = (utteranceId: UtteranceId): void => setFocus((previous) => ({ utteranceId, nonce: (previous?.nonce ?? 0) + 1 }));
  /* ---- end M3-H ---- */
  // M3 assistant: an Ask citation uses the same scroll-to-source as a key point.
  const showSentenceNonce = showSentence?.nonce;
  useEffect(() => {
    if (showSentence) showSource(showSentence.utteranceId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new request is the only trigger
  }, [showSentenceNonce]);
  /* ---- M3 "After the meeting": notes and bookmarks next to the transcript ---- */
  const [tab, setTab] = useState<MeetingTab>(initial?.tab ?? 'transcript');
  const bookmarks = useBookmarks(api, meetingId);
  // A note citation, a search result and a bookmark all go to the transcript through the one
  // scroll-to-source mechanism (M3-H's `focus` on the caption list).
  const showInTranscript = (utteranceId: UtteranceId | null): void => {
    setTab('transcript');
    if (utteranceId) showSource(utteranceId);
  };
  // An Ask citation arrives through `showSentence`; the transcript has to be the tab on screen for it.
  useEffect(() => {
    if (showSentence) setTab('transcript');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new request is the only trigger
  }, [showSentenceNonce]);
  // Opened from a search result: go to its sentence once the transcript is there.
  const initialUtteranceId = initial?.utteranceId;
  useEffect(() => {
    if (status === 'ready' && initialUtteranceId) showSource(initialUtteranceId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the meeting has loaded
  }, [status, initialUtteranceId]);
  const labelBookmark = (bookmark: StoredBookmark, label: string): void => {
    api.bookmarks.update({ meetingId, id: bookmark.id, label }).catch((err: unknown) => setError(failureMessage('Could not save the label.', err)));
  };
  const removeBookmark = (bookmark: StoredBookmark): void => {
    api.bookmarks.remove({ meetingId, id: bookmark.id }).catch((err: unknown) => setError(failureMessage('Could not remove the bookmark.', err)));
  };
  /* ---- end "After the meeting" ---- */

  useEffect(() => {
    let cancelled = false;
    // Renames (from this window or another) arrive as events.
    const unsubscribe = api.events.subscribe((event) => dispatch({ kind: 'event', event }));
    api.meetings.get(meetingId).then(
      (detail) => {
        if (cancelled) return;
        if (detail) dispatch({ kind: 'hydrate', detail });
        if (detail) insightsDispatch({ kind: 'hydrate', detail }); // M3-H
        setStatus(detail ? 'ready' : 'missing');
      },
      () => !cancelled && setStatus('missing'),
    );
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [api, meetingId, insightsDispatch]);

  const turns = useMemo(() => visibleTurns(state.turns), [state.turns]);
  const rename = (speakerKey: SpeakerKey, displayName: string | null): void => {
    api.speakers
      .rename({ meetingId, speakerKey, displayName })
      .catch((err: unknown) => setError(failureMessage('Could not rename the speaker.', err)));
  };
  /* M4 "this is me": applied when `speaker.selfChanged` comes back. */
  const setSelf = (speakerKey: SpeakerKey, isSelf: boolean): void => {
    api.speakers
      .setSelf({ meetingId, speakerKey, isSelf })
      .catch((err: unknown) => setError(failureMessage('Could not change who is marked as you.', err)));
  };
  const renameMeeting = (title: string): void => {
    api.meetings.rename({ meetingId, title }).then(
      () => setError(null),
      (err: unknown) => setError(failureMessage('Could not rename the meeting.', err)),
    );
  };
  const remove = (): void => {
    api.meetings.delete(meetingId).then(onBack, (err: unknown) => {
      setConfirming(false);
      setError(failureMessage('Could not delete the meeting.', err));
    });
  };
  const translateAll = (): void => {
    api.translation.translateAll({ meetingId, targetLang: preferredLang }).then(
      () => setError(null),
      (err: unknown) => setError(failureMessage('Could not translate the transcript.', err)),
    );
  };
  const cancelTranslateAll = (): void => {
    api.translation.cancelAll(meetingId).catch((err: unknown) => setError(failureMessage('Could not stop translating.', err)));
  };
  const showOriginal = (turnIds: string[]): void => {
    api.translation
      .setDisplayLang({ meetingId, turnIds, displayLang: 'source' })
      .catch((err: unknown) => setError(failureMessage('Could not switch back to the original.', err)));
  };
  const deleteRef = useRef<HTMLButtonElement>(null);
  const cancel = (): void => {
    setConfirming(false);
    requestAnimationFrame(() => deleteRef.current?.focus());
  };

  /** The sentence being said at a moment of the meeting (for "show this bookmark in the transcript"). */
  const sentenceAt = (atMs: number): UtteranceId | null => {
    const turnId = nearestTurnId(atMs, turns.map((view) => view.turn));
    const view = turns.find((v) => v.turn.id === turnId);
    return view ? ([...view.utterances].reverse().find((u) => u.startMs <= atMs) ?? view.utterances[0])?.id ?? null : null;
  };
  const meeting = state.meeting;
  // The language most of the meeting was spoken in, offered for the notes when it is not "my language".
  const meetingLang = useMemo(() => {
    const counts = new Map<string, number>();
    for (const view of turns) counts.set(view.turn.sourceLang, (counts.get(view.turn.sourceLang) ?? 0) + view.utterances.length);
    const top = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    return top && !sameLang(top, preferredLang) ? top : null;
  }, [turns, preferredLang]);
  return (
    <section className="transcript-page" aria-labelledby="transcript-title">
      <header className="page-head transcript-head">
        <button type="button" className="button" onClick={onBack} aria-keyshortcuts="Escape">
          ‹ Meetings
        </button>
        <div className="transcript-title">
          <h1 id="transcript-title">
            {meeting ? (
              <EditableTitle title={meeting.title} defaultTitle={defaultMeetingTitle(meeting.startedAt)} onRename={renameMeeting} />
            ) : status === 'missing' ? (
              'Meeting not found'
            ) : (
              'Loading…'
            )}
          </h1>
          {meeting && (
            <p className="muted">
              {formatDateTime(meeting.startedAt)} · {meetingDuration(meeting, false)} · Saved transcript{' '}
              <MeetingKind meeting={meeting} />
            </p>
          )}
        </div>
        {meeting &&
          (confirming ? (
            <div
              className="inline-confirm"
              role="alertdialog"
              aria-label="Delete this meeting?"
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  cancel();
                }
              }}
            >
              <span>Delete this meeting for good?</span>
              <button type="button" className="button" autoFocus onClick={cancel}>
                Cancel
              </button>
              <button type="button" className="button button-danger" onClick={remove}>
                Delete
              </button>
            </div>
          ) : (
            <button ref={deleteRef} type="button" className="button button-quiet" onClick={() => setConfirming(true)}>
              Delete
            </button>
          ))}
      </header>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {meeting && (
        <nav className="meeting-tabs" aria-label="Parts of this meeting">
          {(
            [
              ['transcript', 'Transcript'],
              ['notes', 'Notes'],
              ['bookmarks', bookmarks.length > 0 ? `Bookmarks (${bookmarks.length})` : 'Bookmarks'],
            ] as const
          ).map(([id, text]) => (
            <button key={id} type="button" className="tab" aria-current={tab === id ? 'page' : undefined} data-testid={`meeting-tab-${id}`} onClick={() => setTab(id)}>
              {text}
            </button>
          ))}
          {/* The one way into the side region of this page (M4-D-07); it is not there until asked for. */}
          {tab === 'transcript' && (
            <span className="meeting-tools">
              <button type="button" className="button" data-testid="key-points-button" aria-pressed={side === 'keyPoints'} onClick={() => setSide((current) => (current === 'keyPoints' ? null : 'keyPoints'))}>
                Key points
              </button>
              <button
                type="button"
                className="button"
                data-testid="ask-button"
                aria-pressed={side === 'ask'}
                title="Ask a question about this meeting"
                onClick={() => {
                  if (side === 'ask') return setSide(null);
                  setSide('ask');
                  setAskFocus((n) => n + 1);
                }}
              >
                Ask
              </button>
            </span>
          )}
        </nav>
      )}
      {meeting && tab === 'notes' && (
        <div className="meeting-pane">
          <NotesPanel
            meetingId={meetingId}
            preferredLang={preferredLang}
            meetingLang={meetingLang}
            hasTranscript={turns.length > 0}
            onCite={(utteranceId) => showInTranscript(utteranceId)}
          />
        </div>
      )}
      {meeting && tab === 'bookmarks' && (
        <div className="meeting-pane">
          <BookmarkList bookmarks={bookmarks} onShow={(bookmark) => showInTranscript(sentenceAt(bookmark.atMs))} onLabel={labelBookmark} onRemove={removeBookmark} />
        </div>
      )}
      {meeting && tab === 'transcript' && (
        <TranslateAllBar
          turns={turns}
          preferredLang={preferredLang}
          progress={state.translateAll}
          onTranslateAll={translateAll}
          onCancel={cancelTranslateAll}
          onShowOriginal={showOriginal}
        />
      )}
      {/* M3-H: the transcript with the key-points panel beside it, as in the live view (on the Transcript tab). */}
      {(tab === 'transcript' || !meeting) && (
      <div className="live">
        <div className="live-captions">
          <CaptionList
            bookmarks={bookmarks}
            focus={focus}
            turns={turns}
            speakers={state.speakers}
            meetingStartedAt={meeting?.startedAt ?? null}
            preferredLang={preferredLang}
            live={false}
            meetingKey={meetingId}
            onRename={rename}
            onSetSelf={meeting && meeting.scenario !== 'online' ? setSelf : undefined}
            label="Saved transcript"
            empty={
              <p className="muted">
                {status === 'loading' ? 'Loading…' : status === 'missing' ? 'This meeting no longer exists.' : 'Nothing was captioned in this meeting.'}
              </p>
            }
          />
        </div>
        {meeting && (
          <SideRegion
            label="Key points and questions"
            active={side}
            onSelect={setSide}
            tabs={[
              {
                id: 'keyPoints',
                label: 'Key points',
                content: (
                  <KeyPointsPanel
                    open={panelOpen}
                    view={insights.state.keyPoints}
                    speakers={state.speakers}
                    mode="ended"
                    hasTranscript={turns.some((turn) => turn.utterances.length > 0)}
                    onRefresh={insights.refreshKeyPoints}
                    onShowSource={showSource}
                    preferredLang={preferredLang}
                    onSetView={insights.setKeyPointsView}
                  />
                ),
              },
              {
                id: 'ask',
                label: 'Ask',
                content: (
                  <AskPanel
                    showing={side === 'ask'}
                    focusNonce={askFocus}
                    meetingId={meetingId}
                    hasText={turns.length > 0}
                    preferredLang={preferredLang}
                    onCite={(citation) => showSource(citation.utteranceId)}
                  />
                ),
              },
            ]}
          />
        )}
      </div>
      )}
    </section>
  );
}

type TranslateAllBarProps = {
  turns: TurnView[];
  preferredLang: LangCode;
  progress: TranslateAllState | undefined;
  onTranslateAll: () => void;
  onCancel: () => void;
  onShowOriginal: (turnIds: string[]) => void;
};

/**
 * "Translate all" for a saved transcript: one action, progress while it runs
 * in batches, Cancel, and the way back to the original. Not shown when no
 * turn differs from the preferred language.
 */
export function TranslateAllBar({ turns, preferredLang, progress, onTranslateAll, onCancel, onShowOriginal }: TranslateAllBarProps): React.JSX.Element | null {
  const translatable = useMemo(() => translatableTurns(turns, preferredLang), [turns, preferredLang]);
  if (translatable.length === 0) return null;
  const translated = translatable.filter((view) => view.turn.displayLang === 'preferred');
  const running = progress?.state === 'running';
  const language = langName(preferredLang);

  return (
    <div className="translate-all" data-testid="translate-all" data-state={progress?.state ?? 'idle'}>
      {running ? (
        <>
          <span className="translate-all-status" role="status">
            Translating to {language}… {progress.done} of {progress.total} sentences
          </span>
          <progress className="translate-all-progress" value={progress.done} max={Math.max(1, progress.total)} aria-label="Translation progress" />
          <button type="button" className="button" onClick={onCancel}>
            Cancel
          </button>
        </>
      ) : (
        <>
          {translated.length < translatable.length && (
            <button type="button" className="button" onClick={onTranslateAll} lang={preferredLang}>
              Translate all to {language}
            </button>
          )}
          {translated.length > 0 && (
            <button type="button" className="button button-quiet" onClick={() => onShowOriginal(translated.map((view) => view.turn.id))}>
              Show original
            </button>
          )}
          {progress?.state === 'cancelled' && (
            <span className="translate-all-status muted" role="status">
              Stopped after {progress.done} of {progress.total} sentences. What was translated is kept.
            </span>
          )}
          {progress?.state === 'failed' && (
            <span className="translate-all-status form-error" role="alert">
              {progress.error?.message ?? 'Translation stopped.'}
            </span>
          )}
          {progress?.state === 'done' && progress.failed > 0 && (
            <span className="translate-all-status form-error" role="alert">
              {progress.failed} {progress.failed === 1 ? 'sentence was' : 'sentences were'} not translated. {progress.error?.message ?? ''}
            </span>
          )}
        </>
      )}
    </div>
  );
}
