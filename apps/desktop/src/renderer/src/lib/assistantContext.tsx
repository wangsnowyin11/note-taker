/**
 * What a turn row needs from the M3 assistant, through context so that the
 * rows in between (the virtualized list, the saved-transcript page) need no
 * new props. A window without the provider (the compact overlay) has neither
 * feature: its rows render exactly as before.
 */
import { createContext, useContext } from 'react';
import type { MeetingId, UtteranceId } from '@shared/index';

export type AssistantContextValue = {
  /** A sentence was clicked (a plain click, no selection). The explanation opens shortly after unless a double-click follows. */
  sentenceClicked(target: { element: HTMLElement; meetingId: MeetingId; utteranceId: UtteranceId }): void;
  /** A double-click or the start of a selection: the click was not a request to explain. */
  cancelSentenceClick(): void;
  /** M4: explain this sentence now (the keyboard, or the global hotkey): no wait, since no double-click can follow. */
  explainSentence?(target: { element: HTMLElement; meetingId: MeetingId; utteranceId: UtteranceId }): void;
};

export const AssistantContext = createContext<AssistantContextValue | null>(null);

export function useAssistant(): AssistantContextValue | null {
  return useContext(AssistantContext);
}
