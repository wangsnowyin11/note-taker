import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_PREFERRED_LANG, DEFAULT_SETTINGS } from '@shared/index';
import { useApi } from '../api';
import { ListeningIndicator } from '../components/SessionBar';
import { TurnRow } from '../components/TurnRow';
import { CAPTION_FONT_PX, CAPTION_LINE_PX } from '../lib/text';
import { isSessionActive } from '../state/app';
import { visibleTurns, type TurnView } from '../state/transcript';
import { useLiveSession, useSettings } from '../state/useLiveSession';
import './overlay.css';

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

  const latest = useMemo(() => visibleTurns(live.turns).slice(-OVERLAY_TURNS), [live.turns]);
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
  const sizeVars = {
    '--caption-size': `${Math.round(CAPTION_FONT_PX * scale * 10) / 10}px`,
    '--caption-line': `${Math.round(CAPTION_LINE_PX * scale)}px`,
  } as React.CSSProperties;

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
        {frozen && <span className="badge badge-warn">Captions paused</span>}
        {/* Reserved for M3: "Catch me up" goes here. */}
        <span className="overlay-slot" data-slot="catch-up" />
        <div className="overlay-controls">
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
      <div className="overlay-captions" role="log" aria-label="Live captions" aria-live="off">
        {turns.length === 0 ? (
          <p className="overlay-empty">{active ? 'Listening. Captions appear here as soon as someone speaks.' : 'Not listening.'}</p>
        ) : (
          turns.map((view) => (
            <TurnRow
              key={view.turn.id}
              view={view}
              speaker={live.speakers[view.turn.speakerKey]}
              meetingStartedAt={live.meeting?.startedAt ?? (active ? session.startedAt : null)}
              preferredLang={preferredLang}
            />
          ))
        )}
      </div>
    </div>
  );
}
