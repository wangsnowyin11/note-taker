/**
 * The streamed answer of an Ask request. The model's first line says whether
 * the meeting contains the answer (FOUND / NOT_FOUND); the rest is the answer
 * with `[n]` citations. The first line is held back and never shown.
 */
import type { AskCitation } from '@shared/assistant';
import { ASK_FOUND, ASK_NOT_FOUND } from './prompts';

export class AskAnswerStream {
  private head = '';
  private decided = false;
  private text = '';
  notInMeeting = false;

  /** @returns the part of the answer that can be shown now. */
  push(delta: string): string {
    if (this.decided) return this.append(delta);
    this.head += delta;
    const nl = this.head.indexOf('\n');
    const first = (nl === -1 ? this.head : this.head.slice(0, nl)).trim();
    if (nl === -1) {
      // Still on the first line: wait while it can become one of the two words.
      if (first === '' || ASK_FOUND.startsWith(first) || ASK_NOT_FOUND.startsWith(first)) return '';
      // The model skipped the flag: everything is answer.
      this.decided = true;
      return this.append(this.head);
    }
    this.decided = true;
    if (first === ASK_NOT_FOUND) this.notInMeeting = true;
    else if (first !== ASK_FOUND) return this.append(this.head); // no flag: the first line is answer too
    return this.append(this.head.slice(nl + 1));
  }

  /** The answer is complete. @returns the whole answer text, trimmed. */
  finish(): string {
    if (!this.decided) {
      const first = this.head.trim();
      if (first === ASK_NOT_FOUND) this.notInMeeting = true;
      else if (first !== ASK_FOUND) this.text = this.head;
      this.decided = true;
    }
    return this.text.trim();
  }

  private append(piece: string): string {
    // Leading blank lines after the flag are not part of the answer.
    const shown = this.text === '' ? piece.replace(/^\s+/, '') : piece;
    this.text += shown;
    return shown;
  }
}

/** `[12]`, `[12, 15]`, `[12][15]`: the numbers cited, in order of first appearance. */
export function citedNumbers(answer: string): number[] {
  const seen: number[] = [];
  for (const m of answer.matchAll(/\[(\d{1,5}(?:\s*[,，、]\s*\d{1,5})*)\]/g)) {
    for (const part of m[1]!.split(/[,，、]/)) {
      const n = Number(part.trim());
      if (!seen.includes(n)) seen.push(n);
    }
  }
  return seen;
}

/** Keeps only citations of lines that were really given to the model. */
export function resolveCitations(answer: string, byNumber: ReadonlyMap<number, { utteranceId: string; turnId: string }>): AskCitation[] {
  return citedNumbers(answer).flatMap((n) => {
    const hit = byNumber.get(n);
    return hit ? [{ n, utteranceId: hit.utteranceId, turnId: hit.turnId }] : [];
  });
}
