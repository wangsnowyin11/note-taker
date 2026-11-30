/**
 * What the fake Claude backend (dev runs and `npm run test:e2e` only) answers
 * to a notes request: deterministic Markdown in the shape the real prompt asks
 * for, citing sentences that are in the request, so the notes view, the
 * citation links and the export can be checked without an account.
 */
import type { FakeAnswer } from '../llm/fakeClient';
import type { LlmRequest } from '../llm/types';
import { NOTES_PROMPT_MARKER, PART_PROMPT_MARKER } from './prompt';

export function isNotesRequest(req: Pick<LlmRequest, 'system'>): boolean {
  return req.system.startsWith(NOTES_PROMPT_MARKER) || req.system.startsWith(PART_PROMPT_MARKER);
}

export function fakeNotesAnswer(req: LlmRequest, options: { firstDelayMs?: number; chunkDelayMs?: number } = {}): FakeAnswer {
  const user = req.messages.at(-1)?.content ?? '';
  const lang = /\(([A-Za-z-]+)\)\. /.exec(req.system)?.[1] ?? '?';
  const refs = [...user.matchAll(/\[s(\d+)\]/g)].map((m) => Number(m[1]));
  const speakers = (/<speakers>([^<]*)<\/speakers>/.exec(user)?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const bookmarks = /<bookmarks\b[^>]*>\n([\s\S]*?)\n<\/bookmarks>/.exec(user)?.[1]?.split('\n') ?? [];
  const cite = (i: number): string => (refs.length > 0 ? `[s${refs[Math.min(i, refs.length - 1)]}]` : '');
  const lines = [
    `## Summary ⟦${lang}⟧`,
    '',
    `Fake notes for a meeting with ${refs.length} sentences and ${speakers.length} speakers.`,
    '',
    '## Key points by person',
    '',
    ...speakers.flatMap((name, i) => [`### ${name}`, '', `- Said something that matters ${cite(i)}`, '']),
    '## Decisions',
    '',
    `- A decision was recorded ${cite(1)}${cite(2)}`,
    '',
    '## Action items',
    '',
    `- **${speakers[0] ?? 'Someone'}**: follow up ${cite(refs.length - 1)} [s99999]`,
    '',
    ...(bookmarks.length > 0 ? ['## Bookmarked moments', '', ...bookmarks.map((b) => `- **${b.replace(/^- /, '').replace(/ \(being said then: (s\d+)\)$/, '** [$1]')}`), ''] : []),
  ];
  const full = lines.join('\n');
  const chunks: string[] = [];
  for (let i = 0; i < full.length; i += 23) chunks.push(full.slice(i, i + 23));
  return { chunks, firstDelayMs: options.firstDelayMs ?? 60, chunkDelayMs: options.chunkDelayMs ?? 4 };
}
