/**
 * What a turn row needs from the M3 assistant, through context so that the
 * rows in between (the virtualized list, the saved-transcript page) need no
 * new props. A window without the provider (the compact overlay) has neither
 * feature: its rows render exactly as before.
 */
import { createContext, useContext } from 'react';
import type { MeetingId, TurnId, UtteranceId } from '@shared/index';

/** A sentence to bring into view and mark (an Ask citation). `nonce` changes on every request, so asking twice works. */
export type SentenceFocus = { turnId: TurnId; utteranceId: UtteranceId; nonce: number };

export type AssistantContextValue = {
  /** A sentence was clicked (a plain click, no selection). The explanation opens shortly after unless a double-click follows. */
  sentenceClicked(target: { element: HTMLElement; meetingId: MeetingId; utteranceId: UtteranceId }): void;
  /** A double-click or the start of a selection: the click was not a request to explain. */
  cancelSentenceClick(): void;
  focus: SentenceFocus | null;
};

export const AssistantContext = createContext<AssistantContextValue | null>(null);

export function useAssistant(): AssistantContextValue | null {
  return useContext(AssistantContext);
}
