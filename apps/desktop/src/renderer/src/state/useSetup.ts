/** Setup status and input levels, kept current from the main process (M4-A). */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AudioHint, ChannelLevel, MeetingId, NoteTakerApi, SetupView } from '@shared/index';

/** The setup status and onboarding progress; null while loading. `refresh` re-reads it. */
export function useSetup(api: NoteTakerApi): [SetupView | null, () => Promise<SetupView | null>] {
  const [view, setView] = useState<SetupView | null>(null);
  const refresh = useCallback(
    () =>
      // `api.setup` is absent only in a test double written before this group existed: then there is no status.
      (api.setup ? api.setup.getStatus() : Promise.reject(new Error('no setup API'))).then(
        (next) => {
          setView(next);
          return next as SetupView | null;
        },
        () => null,
      ),
    [api],
  );
  useEffect(() => {
    void refresh();
    return api.ui.subscribe((event) => {
      if (event.type === 'setup.changed') setView(event.view);
    });
  }, [api, refresh]);
  return [view, refresh];
}

export type AudioLevels = {
  /** Latest level per channel; null when nothing is capturing. */
  channels: ChannelLevel[] | null;
  /** The meeting the levels belong to; null for onboarding's capture test. */
  meetingId: MeetingId | null;
  hint: AudioHint | null;
};

/** Levels stop arriving when capture stops; after this long without one the meter goes away. */
export const LEVELS_STALE_MS = 1200;

/** Input levels (a few per second while capturing) and the silent-input hint. */
export function useAudioLevels(api: NoteTakerApi): AudioLevels {
  const [state, setState] = useState<AudioLevels>({ channels: null, meetingId: null, hint: null });
  const lastAt = useRef(0);
  useEffect(() => {
    let cancelled = false;
    void (api.audio ? api.audio.getState() : Promise.reject(new Error('no audio API'))).then(
      (now) => {
        if (cancelled) return;
        if (now.levels) lastAt.current = Date.now();
        setState((current) => ({ channels: current.channels ?? now.levels, meetingId: current.meetingId ?? now.hint?.meetingId ?? null, hint: current.hint ?? now.hint }));
      },
      () => undefined,
    );
    const unsubscribe = api.ui.subscribe((event) => {
      if (event.type === 'audio.levels') {
        lastAt.current = Date.now();
        setState((current) => ({ ...current, channels: event.channels, meetingId: event.meetingId }));
      } else if (event.type === 'audio.hint') {
        setState((current) => ({ ...current, hint: event.hint }));
      }
    });
    const timer = setInterval(() => {
      if (lastAt.current !== 0 && Date.now() - lastAt.current > LEVELS_STALE_MS) {
        lastAt.current = 0;
        setState((current) => (current.channels ? { ...current, channels: null } : current));
      }
    }, 400);
    return () => {
      cancelled = true;
      unsubscribe();
      clearInterval(timer);
    };
  }, [api]);
  return state;
}
