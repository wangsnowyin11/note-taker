/**
 * An Ask answer as pieces: plain text, and citations `[n]` that point at a
 * sentence. Accepts `[12]`, `[12][15]` and `[12, 15]`. Pure.
 */
import type { AskCitation } from '@shared/index';

export type AnswerPiece = { kind: 'text'; text: string } | { kind: 'cite'; n: number; citation: AskCitation | null };

const CITE = /\[(\d{1,5}(?:\s*[,，、]\s*\d{1,5})*)\]/g;

export function answerPieces(answer: string, citations: readonly AskCitation[]): AnswerPiece[] {
  const byNumber = new Map(citations.map((c) => [c.n, c]));
  const pieces: AnswerPiece[] = [];
  let at = 0;
  for (const match of answer.matchAll(CITE)) {
    if (match.index > at) pieces.push({ kind: 'text', text: answer.slice(at, match.index) });
    for (const part of match[1]!.split(/[,，、]/)) {
      const n = Number(part.trim());
      pieces.push({ kind: 'cite', n, citation: byNumber.get(n) ?? null });
    }
    at = match.index + match[0].length;
  }
  if (at < answer.length) pieces.push({ kind: 'text', text: answer.slice(at) });
  return pieces;
}
