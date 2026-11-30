/**
 * Turns the model's sentence references (`[s12]`, `[s12][s15]`, `[s12, s15]`)
 * into the stored citation links `[0:42](#u-<utteranceId>)`. A reference to a
 * sentence that does not exist is dropped. Pure.
 */
import { citationHref, formatTimelinePosition } from '@shared/afterMeeting';
import type { SentenceRef } from './transcript';

const GROUP = /\[\s*s\d+(?:\s*[,;，；、]\s*s?\d+)*\s*\]/gi;

export function linkCitations(raw: string, refs: ReadonlyMap<number, SentenceRef>): string {
  return raw.replace(GROUP, (group) => {
    const links: string[] = [];
    for (const match of group.matchAll(/\d+/g)) {
      const ref = refs.get(Number(match[0]));
      if (ref) links.push(`[${formatTimelinePosition(ref.startMs)}](${citationHref(ref.utteranceId)})`);
    }
    return links.join(' ');
  });
}

/**
 * While the answer is still streaming its last characters can be the start of
 * a reference (`[s1`); that fragment is held back so it never shows as text.
 */
export function withoutOpenReference(raw: string): string {
  return raw.replace(/\[\s*(?:s[\d\s,;，；、s]*)?$/i, '');
}

/** What a window shows and what is stored: references linked, edges trimmed. */
export function renderNotes(raw: string, refs: ReadonlyMap<number, SentenceRef>, streaming: boolean): string {
  const text = linkCitations(streaming ? withoutOpenReference(raw) : raw, refs);
  // Tidy what dropped references leave behind, and a model's occasional code fence around the whole answer.
  return text
    .replace(/^```(?:markdown|md)?\n/i, '')
    .replace(/\n```\s*$/i, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
