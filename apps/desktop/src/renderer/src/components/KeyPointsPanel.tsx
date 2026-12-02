import { useEffect, useState } from 'react';
import { speakerLabel, type ActionItem, type KeyPoint, type KeyPointsViewKind, type LangCode, type Speaker, type SpeakerKey, type UtteranceId } from '@shared/index';
import { langBadge, langName } from '../lib/langs';
import { speakerColorClass } from '../lib/speakers';
import { isEmptyKeyPoints, type KeyPointsView } from '../state/insights';

type Props = {
  /** True while the Key points tab of the side region shows. Nothing is drawn (or asked for) otherwise. */
  open: boolean;
  view: KeyPointsView;
  /** The meeting's speakers, for names (after a rename too) and colours. */
  speakers: Record<SpeakerKey, Speaker>;
  /**
   * `live`: the meeting is in session, so the key points keep themselves up to
   * date while the panel is open. `ended`: the stored key points of a meeting
   * that is over; nothing changes unless the reader asks. `none`: no meeting.
   */
  mode: 'live' | 'ended' | 'none';
  /** False when the meeting has no text to make key points from. */
  hasTranscript: boolean;
  /** "Try again" / "Update" / "Make key points". */
  onRefresh: () => void;
  /** Scrolls the transcript to the sentence an item came from. */
  onShowSource: (utteranceId: UtteranceId) => void;
  /** M4: the reader's language, and the switch between it and the meeting's. Without them the panel has one language. */
  preferredLang?: LangCode;
  onSetView?: (view: KeyPointsViewKind) => void;
};

const CLOCK = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

/** "just now", "40 s ago", "3 min ago"; null when it is long enough ago that the clock time says it better. */
export function agoText(updatedAt: number, now: number): string | null {
  const seconds = Math.max(0, Math.round((now - updatedAt) / 1000));
  if (seconds < 10) return 'just now';
  if (seconds < 60) return `${Math.floor(seconds / 10) * 10} s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  return null;
}

/**
 * The rolling key points (PRD 6.3, right-hand panel): per-speaker bullets, then
 * decisions and action items. It is one tab of the side region (SideRegion.tsx),
 * which decides where it sits; it never lies over the captions.
 *
 * Items are drawn in the order of the state, which only ever appends, so a new
 * item never changes the order of the ones already there; an item the latest
 * update added or reworded fades in (`data-fresh`).
 */
export function KeyPointsPanel({ open, view, speakers, mode, hasTranscript, onRefresh, onShowSource, preferredLang, onSetView }: Props): React.JSX.Element {
  const { state, updatedAt, updating, error } = view;
  const empty = isEmptyKeyPoints(state);
  const fresh = new Set(view.fresh);
  const lang = view.lang ?? undefined;

  return (
    <div className="key-points" data-open={open} data-testid="key-points-panel" data-updating={updating || (view.translating ?? false)} data-showing={view.showing ?? 'preferred'} data-lang={view.lang ?? ''}>
        {open && (
          <>
            {/* M4: only when the meeting was held in another language than the reader's, and there is something to show. */}
            {onSetView && preferredLang && view.meetingLang && !empty && (
              <LanguageSwitch showing={view.showing ?? 'preferred'} preferredLang={preferredLang} meetingLang={view.meetingLang} onSetView={onSetView} />
            )}
            <UpdatedLine view={view} mode={mode} />
            {error && (
              <div className="kp-error" role="alert" data-testid="key-points-error" data-error-code={error.code}>
                <p>{error.message}</p>
                <button type="button" className="button" onClick={onRefresh} disabled={updating}>
                  Try again
                </button>
              </div>
            )}
            {mode === 'ended' && !updating && !error && hasTranscript && (state === null || view.behind > 0) && (
              <div className="kp-offer">
                <p className="muted">
                  {state === null
                    ? 'No key points were made for this meeting.'
                    : `${view.behind} ${view.behind === 1 ? 'sentence at the end is' : 'sentences at the end are'} not included.`}
                </p>
                <button type="button" className="button" onClick={onRefresh} title="Asks Claude to read the transcript">
                  {state === null ? 'Make key points' : 'Update'}
                </button>
              </div>
            )}
            {empty ? (
              <p className="muted kp-empty" data-testid="key-points-empty">
                {emptyText(mode, updating, state !== null, hasTranscript)}
              </p>
            ) : (
              <div className="kp-lists" lang={lang} data-testid="key-points-lists">
                {Object.entries(state!.speakers).map(([key, { points }]) => (
                  <section key={key} className="kp-section" data-speaker={key}>
                    <h3 className={`kp-speaker speaker-label ${speakerColorClass(speakers[key])}`} lang="">
                      {speakers[key] ? speakerLabel(speakers[key]) : key}
                    </h3>
                    <ul className="kp-items">
                      {points.map((point) => (
                        <Item key={point.id} item={point} fresh={fresh.has(point.id)} onShowSource={onShowSource} />
                      ))}
                    </ul>
                  </section>
                ))}
                <section className="kp-section" data-section="decisions">
                  <h3 lang="">Decisions</h3>
                  {state!.decisions.length === 0 ? (
                    <p className="muted kp-none" lang="">
                      None yet
                    </p>
                  ) : (
                    <ul className="kp-items">
                      {state!.decisions.map((decision) => (
                        <Item key={decision.id} item={decision} fresh={fresh.has(decision.id)} onShowSource={onShowSource} />
                      ))}
                    </ul>
                  )}
                </section>
                <section className="kp-section" data-section="actions">
                  <h3 lang="">Action items</h3>
                  {state!.actionItems.length === 0 ? (
                    <p className="muted kp-none" lang="">
                      None yet
                    </p>
                  ) : (
                    <ul className="kp-items">
                      {state!.actionItems.map((action) => (
                        <Item key={action.id} item={action} fresh={fresh.has(action.id)} onShowSource={onShowSource}>
                          {(action.owner || action.due) && (
                            <span className="kp-meta">
                              {action.owner && (
                                <span className={`speaker-label ${speakerColorClass(speakers[action.owner])}`} lang="">
                                  {speakers[action.owner] ? speakerLabel(speakers[action.owner]!) : action.owner}
                                </span>
                              )}
                              {action.due && <span className="kp-due">{action.due}</span>}
                            </span>
                          )}
                        </Item>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            )}
          </>
        )}
    </div>
  );
}

function emptyText(mode: Props['mode'], updating: boolean, made: boolean, hasTranscript: boolean): string {
  if (updating) return 'Reading the meeting so far…';
  if (mode === 'none') return 'Start a meeting to see its key points here.';
  if (mode === 'live') {
    return made
      ? 'Nothing worth noting has been said yet.'
      : 'Key points appear here about a minute after people start talking, and keep up with the meeting while this panel is open.';
  }
  if (!hasTranscript) return 'Nothing was captioned in this meeting.';
  return made ? 'Nothing worth noting was said in this meeting.' : '';
}

type ItemProps = {
  item: KeyPoint | ActionItem;
  fresh: boolean;
  onShowSource: (utteranceId: UtteranceId) => void;
  children?: React.ReactNode;
};

/** One bullet. With a source sentence it is a button that shows that sentence in the transcript. */
function Item({ item, fresh, onShowSource, children }: ItemProps): React.JSX.Element {
  const source = item.sourceUtteranceIds?.[0];
  return (
    <li className="kp-item" data-fresh={fresh} data-item-id={item.id}>
      {source !== undefined ? (
        <button type="button" className="kp-link" title="Show where this was said" onClick={() => onShowSource(source)}>
          {item.text}
        </button>
      ) : (
        <span className="kp-text">{item.text}</span>
      )}
      {children}
    </li>
  );
}

/**
 * M4: the panel-level switch (PRD 6.3). Two buttons, each labelled like the
 * translate button of a turn (中 / EN) and named in full for a screen reader.
 * Switching never re-summarizes: the meeting's language is a translation of
 * the same items, made the first time it is asked for.
 */
function LanguageSwitch(props: { showing: KeyPointsViewKind; preferredLang: LangCode; meetingLang: LangCode; onSetView: (view: KeyPointsViewKind) => void }): React.JSX.Element {
  const { showing, preferredLang, meetingLang, onSetView } = props;
  const option = (view: KeyPointsViewKind, lang: LangCode, what: string): React.JSX.Element => (
    <button
      type="button"
      className="kp-lang-option"
      aria-pressed={showing === view}
      aria-label={`${langName(lang)} (${what})`}
      title={`Show the key points in ${langName(lang)} (${what})`}
      lang={lang}
      data-view={view}
      onClick={() => onSetView(view)}
    >
      {langBadge(lang)}
    </button>
  );
  return (
    <div className="kp-lang" role="group" aria-label="Language of the key points" data-testid="key-points-language">
      {option('preferred', preferredLang, 'my language')}
      {option('meeting', meetingLang, "the meeting's language")}
    </div>
  );
}

/** "Updated 10:42 · 40 s ago", kept current; says so while an update is running. */
function UpdatedLine({ view, mode }: { view: KeyPointsView; mode: Props['mode'] }): React.JSX.Element | null {
  const { updatedAt } = view;
  // M4: translating into the meeting's language is also work in progress, said in its own word.
  const translating = (view.translating ?? false) || ((view.switching ?? false) && view.showing === 'meeting');
  const updating = view.updating || translating;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (updatedAt === null || mode !== 'live') return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [updatedAt, mode]);

  if (updatedAt === null && !updating) return null;
  const ago = updatedAt !== null && mode === 'live' ? agoText(updatedAt, Math.max(now, updatedAt)) : null;
  return (
    <p className="kp-updated muted" role="status" data-testid="key-points-updated">
      {updatedAt !== null && (
        <span title={view.lang ? `Written in ${langName(view.lang)}` : undefined}>
          Updated {CLOCK.format(updatedAt)}
          {ago ? ` · ${ago}` : ''}
        </span>
      )}
      {updating && <span className="kp-updating">{updatedAt !== null ? ' · ' : ''}{view.updating || !translating ? 'Updating…' : 'Translating…'}</span>}
    </p>
  );
}
