import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_PREFERRED_LANG, DEFAULT_SETTINGS, type NoteTakerApi, type SessionError } from '@shared/index';
import { useApi } from '../api';
import { CatchUpButton, CatchUpCard } from '../components/CatchUp';
import { ListeningIndicator } from '../components/SessionBar';
import { TurnRow } from '../components/TurnRow';
import { errorCopy } from '../lib/errors';
import { CAPTION_FONT_PX, CAPTION_LINE_PX } from '../lib/text';
import { isSessionActive } from '../state/app';
import { visibleTurns, type TurnView } from '../state/transcript';
import { useInsights } from '../state/useInsights';
import { useLiveSession, useSettings } from '../state/useLiveSession';
import { NO_FIT, planOverlayFit, type OverlayFit } from './overlayFit';
import { CATCH_UP_STALE_MS, type CatchUpView } from '../state/insights';
import { BookmarkButton } from '../components/Bookmarks';
import { useBookmarks } from '../state/afterMeeting';
import { HINT_COPY, LevelMeter } from '../components/LevelMeter'; // M4-A
import { useAudioLevels } from '../state/useSetup'; // M4-A
import './overlay.css';

/**
 * Caption text always sits on a backing at least this opaque, however faint the
 * overlay's background is set, so it stays readable over any window behind it (M2-D-10).
 */
export const TEXT_BACKING_MIN_ALPHA = 0.88;

/* ---- M3-H: "Catch me up" in the overlay ---- */
/**
 * Height the overlay window grows by while it shows the catch-up card: a
 * header and five one-line bullets. Fixed, so the window is resized once when
 * the card appears and once when it goes, not with every line that streams in;
 * a summary that needs more (a narrow strip wraps its lines) scrolls inside the card.
 */
export const OVERLAY_CARD_HEIGHT = 150;

/**
 * Asks the main process for room above the captions while a card is wanted,
 * and gives it back afterwards. True once the window has grown: the card is
 * drawn only then, so it never squeezes the caption lines.
 */
function useOverlayCardRoom(api: NoteTakerApi, wanted: boolean): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    if (!wanted) {
      setReady(false);
      void api.insights.setOverlayCardHeight(0).catch(() => undefined);
      return;
    }
    // If the window cannot grow, the card is still shown (it then takes room from older lines).
    void api.insights
      .setOverlayCardHeight(OVERLAY_CARD_HEIGHT)
      .catch(() => undefined)
      .then(() => !cancelled && setReady(true));
    return () => {
      cancelled = true;
    };
  }, [api, wanted]);
  return wanted && ready;
}

/**
 * The card the overlay shows: none once the summary is older than CATCH_UP_STALE_MS.
 * "The last 2 minutes" from a while ago is not what the strip is for, and an overlay
 * opened later must not come up enlarged for it (M3-D-07). The age counts from when the
 * summary was asked for, which is the same in every window.
 */
function useFreshCard(card: CatchUpView | null): CatchUpView | null {
  const [now, setNow] = useState(() => Date.now());
  const startedAt = card?.startedAt;
  useEffect(() => {
    if (startedAt === undefined) return;
    setNow(Date.now());
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, startedAt + CATCH_UP_STALE_MS - Date.now()) + 50);
    const onShow = (): void => setNow(Date.now());
    document.addEventListener('visibilitychange', onShow);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onShow);
    };
  }, [startedAt]);
  if (!card) return null;
  if (card.status !== 'streaming' && startedAt !== undefined && now - startedAt > CATCH_UP_STALE_MS) return null;
  return card;
}
/* ---- end M3-H ---- */

/** How many of the latest turns the strip keeps; older text is clipped off the top. */
export const OVERLAY_TURNS = 3;

/**
 * The compact overlay (PRD 6.3, view A): a subtitle strip with the last lines,
 * each in the same turn row as the full window, so a per-turn control added to
 * the row appears here as well.
 *
 * Top to bottom: a slim bar (listening indicator, reserved "Catch me up" slot,
 * pause, expand, hide) that is also the handle to drag the window by, then the
 * captions, anchored to the bottom like subtitles.
 */
export function OverlayApp(): React.JSX.Element {
  const api = useApi();
  const { state } = useLiveSession(api);
  const [settings] = useSettings(api);
  const { session, live } = state;
  const active = isSessionActive(session);
  const bookmarks = useBookmarks(api, live.meetingId);
  // M4-A: input levels and the silent-input hint, in the bar (which has a fixed height).
  const audio = useAudioLevels(api);
  const audioHint = active && audio.hint && audio.hint.meetingId === session.meetingId ? HINT_COPY[audio.hint.code] : null;

  const latest = useMemo(() => visibleTurns(live.turns).slice(-OVERLAY_TURNS), [live.turns]);
  // M3-H: the catch-up card; no key-points subscription from here.
  const insights = useInsights(api, live.meetingId, false);
  const catchUpCard = useFreshCard(insights.state.catchUp);
  const cardRoom = useOverlayCardRoom(api, catchUpCard !== null);
  // Pause freezes the lines on screen so they can be read to the end; it does not stop listening.
  const [frozen, setFrozen] = useState<TurnView[] | null>(null);
  const latestRef = useRef(latest);
  latestRef.current = latest;
  const togglePause = useCallback(() => setFrozen((current) => (current ? null : latestRef.current)), []);
  // A different meeting, or the end of the session, ends the pause.
  useEffect(() => setFrozen(null), [live.meetingId, active]);
  // Paused lines keep their text, but which language a turn shows, and its translations,
  // still follow the live state: the translate button (and its hotkey) work during a pause.
  const turns = useMemo(() => {
    if (!frozen) return latest;
    const current = new Map(live.turns.map((view) => [view.turn.id, view]));
    return frozen.map((view) => {
      const now = current.get(view.turn.id);
      if (!now || (now.turn.displayLang === view.turn.displayLang && now.translations === view.translations)) return view;
      return { ...view, turn: { ...view.turn, displayLang: now.turn.displayLang }, translations: now.translations };
    });
  }, [frozen, latest, live.turns]);

  const scale = settings?.settings.overlayTextScale ?? DEFAULT_SETTINGS.overlayTextScale;
  const clickThrough = settings?.settings.overlayClickThrough ?? DEFAULT_SETTINGS.overlayClickThrough;
  const preferredLang = settings?.settings.preferredLang ?? DEFAULT_PREFERRED_LANG;
  const opacity = settings?.settings.overlayOpacity ?? DEFAULT_SETTINGS.overlayOpacity;
  const sizeVars = {
    '--caption-size': `${Math.round(CAPTION_FONT_PX * scale * 10) / 10}px`,
    '--caption-line': `${Math.round(CAPTION_LINE_PX * scale)}px`,
    // Opacity fades the strip's background only; text keeps its own, nearly solid backing.
    '--overlay-bg-alpha': String(opacity),
    '--overlay-backing-alpha': String(Math.max(opacity, TEXT_BACKING_MIN_ALPHA)),
  } as React.CSSProperties;

  // A session that ended in an error says why here too: after a start from the menu bar
  // or a hotkey, the overlay may be the only window on screen (M2-D-02).
  const [dismissed, setDismissed] = useState<SessionError | null>(null);
  const error = session.status === 'error' && session.error !== dismissed ? session.error : null;

  // Whole lines of the newest turns, from the bottom up (overlayFit.ts).
  const captionsRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<OverlayFit>(NO_FIT);
  const measure = useCallback(() => {
    const area = captionsRef.current;
    if (!area) return;
    const rows = [...area.querySelectorAll<HTMLElement>(':scope > .overlay-turn')];
    let next = NO_FIT;
    if (rows.length > 0) {
      const style = getComputedStyle(area);
      const available = area.clientHeight - parseFloat(style.paddingTop || '0') - parseFloat(style.paddingBottom || '0');
      next = planOverlayFit(
        rows.map((row) => {
          const texts = row.querySelectorAll<HTMLElement>('.turn-text');
          const text = texts[texts.length - 1];
          const box = row.getBoundingClientRect();
          const textBox = text?.getBoundingClientRect();
          return {
            height: box.height,
            lineHeight: text ? parseFloat(getComputedStyle(text).lineHeight) || 0 : 0,
            textHeight: textBox?.height ?? 0,
            belowText: textBox ? Math.max(0, box.bottom - textBox.bottom) : 0,
          };
        }),
        available,
      );
    }
    setFit((current) => (current.hidden === next.hidden && current.topInset === next.topInset ? current : next));
  }, []);
  useLayoutEffect(measure);
  useEffect(() => {
    const area = captionsRef.current;
    if (!area || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, [measure]);

  // Click-through: the window ignores the mouse except while the pointer is on the bar or
  // on a button (the main process keeps forwarding mouse moves so this can be told).
  const barRef = useRef<HTMLDivElement>(null);
  const interactive = useRef(false);
  useEffect(() => {
    if (!clickThrough) {
      if (interactive.current) void api.overlay.setInteractive(false);
      interactive.current = false;
      return;
    }
    const set = (value: boolean): void => {
      if (interactive.current === value) return;
      interactive.current = value;
      void api.overlay.setInteractive(value);
    };
    const onMove = (e: MouseEvent): void => {
      const bar = barRef.current?.getBoundingClientRect();
      const onBar = bar !== undefined && e.clientY >= bar.top && e.clientY <= bar.bottom && e.clientX >= bar.left && e.clientX <= bar.right;
      set(onBar || (e.target instanceof Element && e.target.closest('button, input, a') !== null));
    };
    const onLeave = (): void => set(false);
    document.addEventListener('mousemove', onMove);
    document.documentElement.addEventListener('mouseleave', onLeave);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.documentElement.removeEventListener('mouseleave', onLeave);
    };
  }, [api, clickThrough]);

  return (
    <div className="overlay" style={sizeVars} data-testid="overlay" data-paused={frozen !== null}>
      <div className="overlay-bar" ref={barRef}>
        <ListeningIndicator session={session} />
        {/* M4-A */}
        {active && audio.meetingId === session.meetingId && <LevelMeter channels={audio.channels} />}
        {audioHint && (
          <button type="button" className="overlay-hint badge badge-warn" data-testid="overlay-audio-hint" title={`${audioHint.long} Click to open the full window.`} onClick={() => void api.overlay.showMainWindow('live')}>
            {audioHint.short}
          </button>
        )}
        {frozen && <span className="badge badge-warn">Captions paused</span>}
        {/* M3-H: "Catch me up". */}
        <span className="overlay-slot" data-slot="catch-up">
          <CatchUpButton
            className="overlay-button overlay-catch-up"
            enabled={live.meetingId !== null && latest.length > 0}
            minutes={settings?.settings.catchUpMinutes ?? DEFAULT_SETTINGS.catchUpMinutes}
            onClick={insights.catchUp}
          />
        </span>
        <div className="overlay-controls">
          {/* M3 "After the meeting": mark this moment. */}
          {active && <BookmarkButton compact count={bookmarks.length} onAdd={() => void api.bookmarks.add().catch(() => undefined)} />}
          <button
            type="button"
            className="overlay-button"
            aria-pressed={frozen !== null}
            aria-label={frozen ? 'Resume captions' : 'Pause captions'}
            title={frozen ? 'Resume captions (still listening)' : 'Pause captions to read; listening continues'}
            onClick={togglePause}
          >
            <span aria-hidden="true">{frozen ? '▶' : '❙❙'}</span>
          </button>
          <button
            type="button"
            className="overlay-button"
            aria-label="Open the full window"
            title="Open the full window"
            onClick={() => void api.overlay.expand()}
          >
            <span aria-hidden="true">⤢</span>
          </button>
          <button
            type="button"
            className="overlay-button"
            aria-label="Hide the overlay"
            title="Hide the overlay"
            onClick={() => void api.overlay.setVisible(false)}
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      </div>
      {error && (
        <div className="overlay-error" role="alert" data-testid="overlay-error" data-error-code={error.code}>
          <p>
            <strong>Not listening.</strong> {errorCopy(error).brief}
          </p>
          <button type="button" className="overlay-action" onClick={() => void api.overlay.showMainWindow(errorCopy(error).fixIn)}>
            {errorCopy(error).fixIn === 'settings' ? 'Open Settings' : 'Show details'}
          </button>
          <button type="button" className="overlay-button" aria-label="Dismiss this message" title="Dismiss" onClick={() => setDismissed(error)}>
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      )}
      {/* M3-H: the window has grown by exactly this card's height, so the caption lines below do not move. */}
      {catchUpCard && cardRoom && (
        <div className="overlay-card" style={{ height: OVERLAY_CARD_HEIGHT }}>
          <CatchUpCard catchUp={catchUpCard} onDismiss={insights.dismissCatchUp} onRetry={insights.catchUp} />
        </div>
      )}
      <div
        ref={captionsRef}
        className="overlay-captions"
        role="log"
        aria-label="Live captions"
        aria-live="off"
        style={fit.topInset > 0 ? { clipPath: `inset(${fit.topInset}px 0 0 0)` } : undefined}
      >
        {turns.length === 0 ? (
          <p className="overlay-empty">{active ? 'Listening. Captions appear here as soon as someone speaks.' : error ? '' : 'Not listening.'}</p>
        ) : (
          turns.map((view, index) => (
            // A turn above the cut stays in the layout (so it can be measured) but is not shown.
            <div key={view.turn.id} className="overlay-turn" data-fits={index >= fit.hidden} style={index < fit.hidden ? { visibility: 'hidden' } : undefined}>
              <TurnRow
                view={view}
                speaker={live.speakers[view.turn.speakerKey]}
                meetingStartedAt={live.meeting?.startedAt ?? (active ? session.startedAt : null)}
                preferredLang={preferredLang}
              />
            </div>
          ))
        )}
      </div>
    </div>
  );
}
