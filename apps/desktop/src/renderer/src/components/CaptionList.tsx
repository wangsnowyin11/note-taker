import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { formatTimelinePosition, nearestTurnId, speakerLabel, type LangCode, type Speaker, type SpeakerKey, type StoredBookmark } from '@shared/index';
import { useAssistant } from '../lib/assistantContext';
import { useCaptionZoom } from '../lib/captionZoom';
import { classifyTurnsChange, resolveAnchor } from '../lib/followAnchor';
import { cursorSentences, moveCursor } from '../lib/sentenceCursor';
import { estimateTurnHeight } from '../lib/text';
import type { TurnView } from '../state/transcript';
import { TurnRow } from './TurnRow';

type Props = {
  /** Visible turns only (see `visibleTurns`), in display order. */
  turns: TurnView[];
  speakers: Record<SpeakerKey, Speaker>;
  meetingStartedAt: number | null;
  preferredLang: LangCode;
  /**
   * True while new text can still arrive: the list then follows the live edge
   * until the user scrolls up. False for a finished or saved transcript.
   */
  live: boolean;
  /** Changes when a different meeting is shown; resets scroll and follow state. */
  meetingKey: string | null;
  onRename?: (speakerKey: SpeakerKey, displayName: string | null) => void;
  /** M4 "this is me"; omit in an Online meeting. */
  onSetSelf?: (speakerKey: SpeakerKey, isSelf: boolean) => void;
  /** Accessible name of the list. */
  label: string;
  /** Shown instead of the list when there are no turns. */
  empty: React.ReactNode;
  /** M3: moments the user marked; each shows as a star in the margin of the turn it falls in (never a row of its own: M3-D-05). */
  bookmarks?: readonly StoredBookmark[];
  /**
   * M3-H: a sentence to show. The list scrolls to it (and stops following the
   * live edge, like any scroll up) and the sentence is highlighted briefly.
   * A new `nonce` shows the same sentence again. Search results, note citations
   * and bookmarks use the same mechanism.
   */
  focus?: { utteranceId: string; nonce: number } | null;
  /**
   * M4: a new number asks for an explanation of the newest finished sentence
   * (the global "explain the latest sentence" hotkey). Needs the assistant layer.
   */
  explainLatest?: number;
};

/** How long a sentence shown through `focus` stays highlighted. */
export const FOCUS_HIGHLIGHT_MS = 2200;

/** Closer than this to the bottom counts as "at the live edge" when scrolling back down. */
const RESUME_WITHIN_PX = 24;
/** Empty space under the last turn. */
const PADDING_END_PX = 20;
/** Horizontal padding of a row plus the list's own gutters; used only for height estimates. */
const ROW_GUTTER_PX = 48;

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

/**
 * The virtualized caption list.
 *
 * Stability rules:
 *  - rows are in normal flow inside one translated block, so a row's height
 *    is its content's height and text only ever grows at the end of a turn;
 *  - while following, the view is pinned to the bottom after every change, in
 *    the same frame, so the newest line stays in the same place on screen;
 *  - while paused, nothing above or inside the viewport is touched: new turns
 *    are added below and counted on the "Jump to live" button.
 */
export function CaptionList(props: Props): React.JSX.Element {
  const { turns, speakers, meetingStartedAt, preferredLang, live, meetingKey, onRename, label, empty, bookmarks } = props;
  const focus = props.focus ?? null;
  const scrollRef = useRef<HTMLDivElement>(null);
  const sizerRef = useRef<HTMLDivElement>(null);
  const windowRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const zoom = useCaptionZoom();

  // `following` is mirrored in a ref: scroll handlers and observers must read the current value.
  const [following, setFollowingState] = useState(live);
  const followingRef = useRef(live);
  const [countAtPause, setCountAtPause] = useState(0);
  const lastTop = useRef(0);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  const setFollowing = useCallback((value: boolean) => {
    if (followingRef.current === value) return;
    followingRef.current = value;
    setFollowingState(value);
    if (!value) setCountAtPause(turnsRef.current.length);
  }, []);

  const virtualizer = useVirtualizer({
    count: turns.length,
    getScrollElement: () => scrollRef.current,
    // Stable identity: a new function here would make the library recompute every row offset.
    getItemKey: useCallback((index: number) => turnsRef.current[index]?.turn.id ?? index, []),
    estimateSize: (index) => {
      // A row that is on screen has a real height, and that is the answer. The library keeps a
      // measurement only when it differs from the estimate of that moment; a turn whose text
      // then grows without wrapping (so its row does not resize) would otherwise be counted
      // with a newer, taller estimate, and the list would end in empty room (M3-D-02).
      const rendered = windowRef.current?.querySelector<HTMLElement>(`:scope > [data-index="${index}"]`);
      if (rendered) {
        const height = rendered.getBoundingClientRect().height;
        if (height > 0) return height;
      }
      const view = turnsRef.current[index];
      if (!view) return 72;
      const texts = view.utterances.map((u) => u.text);
      if (view.partial) texts.push(view.partial);
      return estimateTurnHeight(texts, width - ROW_GUTTER_PX, zoom);
    },
    overscan: 6,
    paddingStart: 12,
    paddingEnd: PADDING_END_PX,
  });

  // What stays still when heights change: see lib/followAnchor.ts.
  const slackRef = useRef<HTMLDivElement>(null);
  /** Room kept under the last line (see resolveAnchor), and the spacer's height that provides it. */
  const slack = useRef(0);
  const slackPx = useRef(0);
  const anchorMode = useRef<'pin' | 'hold'>('pin');
  /**
   * The session ended while the list was following: it stays at its end (the last thing said
   * stays on screen whatever changes size around the list) until the reader scrolls (M3-D-02).
   */
  const endPinned = useRef(false);
  const holdOnLastTurn = useRef(false);
  const settle = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Exact heights: `scrollHeight` and `clientHeight` are rounded to whole pixels, and a
    // rounded value fed back on every render would let the position creep.
    const sizer = sizerRef.current?.getBoundingClientRect();
    const sizerHeight = sizer?.height ?? el.scrollHeight - slackPx.current;
    // The virtualizer learns a row's new height from a ResizeObserver, and observers do not run
    // while the window is covered by another window or hidden (Chromium stops rendering it; the
    // page still receives captions). The DOM is then ahead of the virtualizer's total, so the
    // content's height is taken from where the last row really ends.
    let content = sizerHeight;
    const lastRow = windowRef.current?.lastElementChild;
    if (sizer && lastRow instanceof HTMLElement && Number(lastRow.dataset.index) === turnsRef.current.length - 1) {
      content = lastRow.getBoundingClientRect().bottom - sizer.top + PADDING_END_PX;
    }
    const maxTop = Math.max(0, content - el.getBoundingClientRect().height);
    const next = resolveAnchor({
      following: followingRef.current || endPinned.current,
      mode: anchorMode.current,
      holdOnLastTurn: holdOnLastTurn.current,
      lastTop: lastTop.current,
      maxTop,
      slack: slack.current,
    });
    slack.current = next.slack;
    // The spacer under the list holds the room kept after a turn got shorter (one pixel more than
    // needed, so the position is reachable whatever the browser rounds to), plus whatever the
    // content is taller than the virtualizer's total while that total is behind.
    const behind = Math.max(0, content - sizerHeight);
    const spacer = next.slack > 0 ? Math.ceil(next.slack + behind) + 1 : Math.ceil(behind);
    if (spacer !== slackPx.current) {
      slackPx.current = spacer;
      if (slackRef.current) slackRef.current.style.height = `${spacer}px`;
    }
    if (next.top === null) return;
    if (Math.abs(el.scrollTop - next.top) > 0.5) el.scrollTop = next.top;
    // What was asked for, not what the browser snapped it to: the next step starts from the same place.
    lastTop.current = next.top;
  }, []);
  /** Scrolls to the newest text now, whatever was being held. */
  const pinToBottom = useCallback(() => {
    anchorMode.current = 'pin';
    slack.current = 0;
    settle();
  }, [settle]);

  // A different meeting, or a session starting or ending: follow if live, otherwise stay put
  // (when a session ends the user may be reading, so the position is kept).
  const wasLive = useRef({ live, meetingKey });
  useLayoutEffect(() => {
    endPinned.current = !live && wasLive.current.live && wasLive.current.meetingKey === meetingKey && followingRef.current;
    wasLive.current = { live, meetingKey };
    followingRef.current = live;
    setFollowingState(live);
    setCountAtPause(turnsRef.current.length);
    anchorMode.current = 'pin';
  }, [meetingKey, live]);

  // Was the last change new caption text, or a turn switching its displayed text?
  const classified = useRef(turns);
  useLayoutEffect(() => {
    const change = classifyTurnsChange(classified.current, turns);
    classified.current = turns;
    if (change.kind === 'caption') anchorMode.current = 'pin';
    else if (change.kind === 'display') {
      anchorMode.current = 'hold';
      holdOnLastTurn.current = change.lastTurnChanged;
    }
  }, [turns]);

  // A new caption size invalidates every measured row height.
  const measuredZoom = useRef(zoom);
  useLayoutEffect(() => {
    if (measuredZoom.current === zoom) return;
    measuredZoom.current = zoom;
    virtualizer.measure();
  }, [zoom, virtualizer]);

  // Keep the newest text in view, or hold the position (see settle). Runs after every render, before paint.
  useLayoutEffect(() => {
    settle();
  });

  /*
   * The reading position, for when the list's width changes (the side region opens or closes,
   * the window is resized) and every turn is re-wrapped. While the list follows the live edge
   * it simply stays at the newest text. Otherwise the reader is somewhere in the middle: the
   * sentence at the top of the view is remembered whenever the view is scrolled, and after
   * the re-wrap the list is scrolled so that this sentence is where it was (M4-D-07).
   */
  const reading = useRef<{ id: string; offset: number } | null>(null);
  const restoring = useRef(0);
  const noteReading = useCallback(() => {
    const el = scrollRef.current;
    if (!el || restoring.current > 0) return;
    const top = el.getBoundingClientRect().top;
    reading.current = null;
    for (const sentence of el.querySelectorAll<HTMLElement>('[data-utterance-id]')) {
      const box = sentence.getBoundingClientRect();
      if (box.bottom > top + 1) {
        reading.current = { id: sentence.dataset.utteranceId ?? '', offset: box.top - top };
        return;
      }
    }
  }, []);
  const restoreReading = useCallback(() => {
    const el = scrollRef.current;
    const at = reading.current;
    if (!el || !at) return;
    const sentence = [...el.querySelectorAll<HTMLElement>('[data-utterance-id]')].find((node) => node.dataset.utteranceId === at.id);
    if (!sentence) return;
    const delta = sentence.getBoundingClientRect().top - el.getBoundingClientRect().top - at.offset;
    if (Math.abs(delta) > 0.5) {
      el.scrollTop += delta;
      lastTop.current = el.scrollTop;
    }
  }, []);

  // Row heights settle after render (measurement) and change with the window width.
  useEffect(() => {
    const scroll = scrollRef.current;
    const sizer = sizerRef.current;
    if (!scroll || !sizer || typeof ResizeObserver === 'undefined') return;
    let knownWidth = scroll.clientWidth;
    const observer = new ResizeObserver(() => {
      // A new width re-wraps every turn. At the live edge the list stays at the newest text;
      // anywhere else the sentence the reader was at is brought back to its place, now and
      // over the next frames while the rows report their new heights.
      if (scroll.clientWidth !== knownWidth) {
        knownWidth = scroll.clientWidth;
        anchorMode.current = 'pin';
        if (!followingRef.current && !endPinned.current && reading.current) {
          restoring.current = 8;
          cancelAnimationFrame(frame);
          const step = (): void => {
            restoreReading();
            restoring.current -= 1;
            if (restoring.current > 0) frame = requestAnimationFrame(step);
          };
          step();
        }
      }
      setWidth(scroll.clientWidth);
      settle();
    });
    let frame = 0;
    observer.observe(scroll);
    observer.observe(sizer);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      restoring.current = 0;
    };
  }, [settle, restoreReading, turns.length === 0]);

  /* ---- M3 "After the meeting": bookmark markers (going to a sentence uses H's `focus`, below) ---- */
  const marksByTurn = useMemo(() => {
    const map = new Map<string, StoredBookmark[]>();
    if (!bookmarks || bookmarks.length === 0) return map;
    const spans = turns.map((view) => view.turn);
    for (const bookmark of bookmarks) {
      const turnId = nearestTurnId(bookmark.atMs, spans);
      if (turnId) map.set(turnId, [...(map.get(turnId) ?? []), bookmark]);
    }
    return map;
  }, [bookmarks, turns]);

  /* ---- end "After the meeting" ---- */

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const fromBottom = el.scrollHeight - top - el.clientHeight;
    if (followingRef.current) {
      // Any upward movement that leaves the bottom is the user's: pause at once.
      if (top < lastTop.current - 1 && fromBottom > 2) setFollowing(false);
    } else if (live && top > lastTop.current && fromBottom <= RESUME_WITHIN_PX) {
      setFollowing(true);
    }
    if (endPinned.current && top < lastTop.current - 1 && fromBottom > 2) endPinned.current = false;
    lastTop.current = top;
    noteReading();
  };

  const onWheel = (e: React.WheelEvent): void => {
    // Pause on the first upward tick, before the scroll position has moved far enough to tell.
    if (e.deltaY < 0 && followingRef.current && (scrollRef.current?.scrollTop ?? 0) > 0) setFollowing(false);
    if (e.deltaY < 0) endPinned.current = false;
  };

  const jumpToLive = useCallback(() => {
    setFollowing(true);
    pinToBottom();
    // Rows near the bottom may not be measured yet; pin again once they are.
    requestAnimationFrame(pinToBottom);
  }, [pinToBottom, setFollowing]);

  // End, or Cmd/Ctrl+Down, jumps to live from anywhere in the window.
  useEffect(() => {
    if (!live) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || isTypingTarget(e.target)) return;
      if (e.key === 'End' || ((e.metaKey || e.ctrlKey) && e.key === 'ArrowDown')) {
        e.preventDefault();
        jumpToLive();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [live, jumpToLive]);

  /* ---- M3-H: show the sentence a key point or a catch-up bullet came from ---- */
  const focusId = focus?.utteranceId;
  const focusNonce = focus?.nonce;
  useEffect(() => {
    if (focusId === undefined) return;
    const index = turnsRef.current.findIndex((view) => view.utterances.some((u) => u.id === focusId));
    if (index === -1) return;
    // Like a scroll up by hand: new captions no longer pull the view back down.
    if (live) setFollowing(false);
    endPinned.current = false;
    virtualizer.scrollToIndex(index, { align: 'center' });
    let frame = 0;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let marked: Element | null = null;
    const mark = (): void => {
      // The row is rendered a frame or two after the scroll (the list is virtualized).
      const sentence = [...(scrollRef.current?.querySelectorAll('[data-utterance-id]') ?? [])].find(
        (el) => el.getAttribute('data-utterance-id') === focusId,
      );
      if (!sentence) {
        if (++tries < 40) frame = requestAnimationFrame(mark);
        return;
      }
      // A turn can be taller than the view: bring the sentence itself to the middle.
      sentence.scrollIntoView?.({ block: 'center' });
      sentence.classList.add('sentence-focus');
      marked = sentence;
      timer = setTimeout(() => sentence.classList.remove('sentence-focus'), FOCUS_HIGHLIGHT_MS);
    };
    frame = requestAnimationFrame(mark);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      marked?.classList.remove('sentence-focus');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new focus request is the only trigger
  }, [focusId, focusNonce]);
  /* ---- end M3-H ---- */

  /* ---- M4: the transcript from the keyboard ----
   * With the list focused, Up and Down move a cursor from sentence to sentence;
   * Enter (or E) explains the sentence, T switches its turn between the original
   * and the translation, Escape leaves. The focus itself stays on the list (rows
   * come and go in a virtualized list), the cursor is a mark on the sentence, and
   * a hidden live line reads the sentence out. The first press puts the cursor on
   * the newest sentence in view without scrolling, so following the live edge goes
   * on; only moving up out of view scrolls, which pauses following exactly as
   * scrolling by hand does. Nothing here listens to the mouse. */
  const assistant = useAssistant();
  const [cursor, setCursorState] = useState<string | null>(null);
  const cursorRef = useRef<string | null>(null);
  const [spoken, setSpoken] = useState('');
  const hintId = useId();
  const setCursor = useCallback((id: string | null) => {
    cursorRef.current = id;
    setCursorState(id);
  }, []);
  useEffect(() => setCursor(null), [meetingKey, setCursor]);

  const sentenceElement = useCallback((utteranceId: string): HTMLElement | null => {
    for (const el of scrollRef.current?.querySelectorAll<HTMLElement>('.sentence[data-utterance-id]') ?? []) {
      if (el.dataset.utteranceId === utteranceId) return el;
    }
    return null;
  }, []);

  // The mark on the sentence. Set on the element, like `sentence-focus`: the turn row is not involved.
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    for (const el of root.querySelectorAll('.sentence-cursor')) {
      if ((el as HTMLElement).dataset.utteranceId !== cursor) el.classList.remove('sentence-cursor');
    }
    if (cursor !== null) sentenceElement(cursor)?.classList.add('sentence-cursor');
  });

  const speakersRef = useRef(speakers);
  speakersRef.current = speakers;
  /** Moves the cursor to a sentence, brings it into view only if it is not, and has it read out. */
  const goToSentence = useCallback(
    (target: { utteranceId: string; turnIndex: number; speakerKey: string; text: string }) => {
      setCursor(target.utteranceId);
      const el = sentenceElement(target.utteranceId);
      const view = scrollRef.current?.getBoundingClientRect();
      if (!el) {
        // Not rendered (far away in the virtualized list): going there is a scroll like any other.
        if (live) setFollowing(false);
        endPinned.current = false;
        virtualizer.scrollToIndex(target.turnIndex, { align: 'center' });
      } else if (view) {
        const rect = el.getBoundingClientRect();
        if (rect.top < view.top || rect.bottom > view.bottom) el.scrollIntoView?.({ block: 'nearest' });
      }
      const speaker = speakersRef.current[target.speakerKey];
      setSpoken(`${speaker ? speakerLabel(speaker) : ''}: ${(el?.textContent ?? target.text).trim()}`);
    },
    [live, sentenceElement, setCursor, setFollowing, virtualizer],
  );

  /** The newest sentence that is fully in view: where the cursor starts. */
  const newestInView = useCallback((): string | null => {
    const root = scrollRef.current;
    if (!root) return null;
    const view = root.getBoundingClientRect();
    let found: string | null = null;
    for (const el of root.querySelectorAll<HTMLElement>('.sentence[data-utterance-id]')) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom <= view.bottom + 1 && rect.top >= view.top - 1) found = el.dataset.utteranceId ?? found;
    }
    return found;
  }, []);

  /** Explains a sentence once its row is on screen (it may have just been scrolled to). */
  const explainWhenRendered = useCallback(
    (target: { utteranceId: string; meetingId: string }) => {
      let tries = 0;
      const attempt = (): void => {
        const el = sentenceElement(target.utteranceId);
        // A sentence still waiting for its translation cannot be explained, as with a click.
        if (el) return void (el.dataset.state !== 'waiting' && assistant?.explainSentence?.({ element: el, meetingId: target.meetingId, utteranceId: target.utteranceId }));
        if (++tries < 40) requestAnimationFrame(attempt);
      };
      attempt();
    },
    [assistant, sentenceElement],
  );

  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    // Only keys pressed on the list itself: a button or a field inside it keeps its own keys.
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    const sentences = cursorSentences(turnsRef.current);
    const current = sentences.find((s) => s.utteranceId === cursorRef.current) ?? null;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const next = moveCursor(sentences, cursorRef.current, e.key === 'ArrowUp' ? -1 : 1, newestInView());
      if (!next) return;
      e.preventDefault();
      goToSentence(next);
    } else if (current && (e.key === 'Enter' || e.key === 'e' || e.key === 'E') && !e.shiftKey) {
      e.preventDefault();
      explainWhenRendered(current);
    } else if (current && (e.key === 't' || e.key === 'T') && !e.shiftKey) {
      e.preventDefault();
      // The turn's own button: the same path as a click on it, and nothing happens for a turn that has none.
      sentenceElement(current.utteranceId)?.closest('[data-testid=turn]')?.querySelector<HTMLButtonElement>('[data-testid=translate-button]')?.click();
    } else if (cursorRef.current !== null && e.key === 'Escape') {
      // Escape leaves the cursor and nothing else (an open explanation took the Escape before this one).
      e.preventDefault();
      e.stopPropagation();
      setCursor(null);
      setSpoken('');
    }
  };

  // The global "explain the latest sentence" hotkey: the newest finished sentence, wherever the list is.
  const explainLatest = props.explainLatest;
  useEffect(() => {
    if (explainLatest === undefined || explainLatest === 0) return;
    const newest = cursorSentences(turnsRef.current).at(-1);
    if (!newest) return;
    scrollRef.current?.focus({ preventScroll: true });
    goToSentence(newest);
    explainWhenRendered(newest);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new request is the only trigger
  }, [explainLatest]);
  /* ---- end M4 ---- */

  if (turns.length === 0) {
    return <div className="captions-empty">{empty}</div>;
  }

  const items = virtualizer.getVirtualItems();
  const newTurns = Math.max(0, turns.length - countAtPause);
  const paused = live && !following;

  return (
    <div className="captions">
      <div
        ref={scrollRef}
        className="captions-scroll"
        role="log"
        aria-label={label}
        aria-live="off"
        tabIndex={0}
        onScroll={onScroll}
        onWheel={onWheel}
        // M4: sentence by sentence from the keyboard.
        onKeyDown={onListKeyDown}
        aria-describedby={hintId}
        aria-keyshortcuts="ArrowUp ArrowDown Enter T Escape"
        data-cursor={cursor ?? undefined}
      >
        <div ref={sizerRef} className="captions-sizer" style={{ height: virtualizer.getTotalSize() }}>
          <div ref={windowRef} className="captions-window" style={{ transform: `translateY(${items[0]?.start ?? 0}px)` }}>
            {items.map((item) => {
              const view = turns[item.index];
              if (!view) return null;
              return (
                <div key={item.key} data-index={item.index} ref={virtualizer.measureElement} className="captions-row">
                  {/* In the turn's left margin, out of the flow: a bookmark never moves the text it marks. */}
                  {marksByTurn.has(view.turn.id) && (
                    <div className="bookmark-gutter">
                      {marksByTurn.get(view.turn.id)!.map((bookmark) => (
                        <span
                          key={bookmark.id}
                          className="bookmark-marker"
                          data-testid="bookmark-marker"
                          title={`You bookmarked this moment (${formatTimelinePosition(bookmark.atMs)})${bookmark.label ? `: ${bookmark.label}` : ''}`}
                        >
                          <span aria-hidden="true">★</span>
                          <span className="visually-hidden">
                            Bookmark at {formatTimelinePosition(bookmark.atMs)}
                            {bookmark.label ? `: ${bookmark.label}` : ''}
                          </span>
                        </span>
                      ))}
                    </div>
                  )}
                  <TurnRow
                    view={view}
                    speaker={speakers[view.turn.speakerKey]}
                    meetingStartedAt={meetingStartedAt}
                    preferredLang={preferredLang}
                    onRename={onRename}
                    onSetSelf={props.onSetSelf}
                  />
                </div>
              );
            })}
          </div>
        </div>
        {/* Empty room kept under the last line after a turn got shorter (lib/followAnchor.ts). */}
        <div ref={slackRef} className="captions-slack" aria-hidden="true" style={{ height: 0 }} />
      </div>
      {/* M4: how to use the list from the keyboard, and the sentence the cursor is on, for a screen reader. */}
      <p id={hintId} className="visually-hidden">
        Up and Down arrows move from sentence to sentence. {assistant ? 'Enter explains the sentence. ' : ''}T shows its turn in your language or in the original. Escape leaves.
      </p>
      <p className="visually-hidden" role="status" aria-live="polite" data-testid="cursor-sentence">
        {spoken}
      </p>
      {paused && (
        <button
          type="button"
          className="jump-to-live"
          onClick={jumpToLive}
          aria-keyshortcuts="End"
          title="Jump to live (End)"
        >
          <span aria-hidden="true">↓</span> Jump to live
          {newTurns > 0 && (
            <span className="jump-count" data-testid="new-turn-count">
              {newTurns} new
            </span>
          )}
        </button>
      )}
    </div>
  );
}
