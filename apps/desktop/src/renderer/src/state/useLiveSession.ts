import { useEffect, useReducer, useState } from 'react';
import type { NoteTakerApi, SettingsView } from '@shared/index';
import { appReducer, INITIAL_APP_STATE, type AppAction, type AppState } from './app';

/**
 * The session in progress, as any window sees it: the same event stream, the
 * same reducer, the same catch-up. The full window and the compact overlay
 * both use this, so they cannot drift apart.
 */
export function useLiveSession(api: NoteTakerApi): { state: AppState; dispatch: React.Dispatch<AppAction> } {
  const [state, dispatch] = useReducer(appReducer, INITIAL_APP_STATE);

  // Events first, then the current state: nothing that happens in between is lost,
  // because hydration (below) re-reads everything that was saved.
  useEffect(() => {
    const unsubscribe = api.events.subscribe((event) => dispatch({ kind: 'event', event }));
    void api.session.getState().then((snapshot) => dispatch({ kind: 'event', event: { type: 'session.state', session: snapshot } }));
    return unsubscribe;
  }, [api]);

  // Catch up whenever a meeting comes into session: on mount or reload mid-session,
  // and at session start (which also brings the meeting's title).
  const liveMeetingId = state.live.meetingId;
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

  return { state, dispatch };
}

/** Settings, kept current when any window (or the main process) changes them. null while loading. */
export function useSettings(api: NoteTakerApi): [SettingsView | null, (view: SettingsView) => void] {
  const [settings, setSettings] = useState<SettingsView | null>(null);
  useEffect(() => {
    void api.settings.get().then(setSettings);
    return api.ui.subscribe((event) => {
      if (event.type === 'settings.changed') setSettings(event.view);
    });
  }, [api]);
  return [settings, setSettings];
}

/** Whether the compact overlay is on screen, kept current. */
export function useOverlayVisible(api: NoteTakerApi): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    void api.overlay.getState().then((state) => setVisible(state.visible));
    return api.ui.subscribe((event) => {
      if (event.type === 'overlay.state') setVisible(event.state.visible);
    });
  }, [api]);
  return visible;
}
