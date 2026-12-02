/**
 * The keyboard's place in the transcript (M4): one finished sentence at a
 * time. Pure helpers; the list holds the state and does the scrolling.
 */
import type { TurnView } from '../state/transcript';

export type CursorSentence = { utteranceId: string; turnIndex: number; turnId: string; meetingId: string; speakerKey: string; text: string };

/** Every finished sentence in display order. The in-progress line is not one: it cannot be explained yet. */
export function cursorSentences(turns: readonly TurnView[]): CursorSentence[] {
  const out: CursorSentence[] = [];
  turns.forEach((view, turnIndex) => {
    for (const u of view.utterances) {
      out.push({ utteranceId: u.id, turnIndex, turnId: view.turn.id, meetingId: view.turn.meetingId, speakerKey: view.turn.speakerKey, text: u.text });
    }
  });
  return out;
}

/**
 * Where the cursor goes for a key. With no cursor yet, any arrow puts it on
 * `start` (the newest sentence in view), so the first press never scrolls.
 * At either end it stays where it is.
 */
export function moveCursor(sentences: readonly CursorSentence[], current: string | null, step: -1 | 1, start: string | null): CursorSentence | null {
  if (sentences.length === 0) return null;
  const at = current === null ? -1 : sentences.findIndex((s) => s.utteranceId === current);
  if (at === -1) return sentences.find((s) => s.utteranceId === start) ?? sentences.at(-1)!;
  return sentences[Math.max(0, Math.min(sentences.length - 1, at + step))]!;
}
