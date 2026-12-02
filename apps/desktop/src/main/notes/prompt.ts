/**
 * Prompts for meeting notes (TECH_DESIGN 3.6, "Final notes").
 *
 * Budget, stated once here:
 *  - A meeting whose transcript is up to SINGLE_REQUEST_TOKENS (estimated) goes to
 *    the model in ONE request. That covers roughly three hours of English speech,
 *    so the usual meeting is one request and one streamed answer.
 *  - A longer meeting is cut at turn boundaries into parts of at most
 *    CHUNK_TOKENS. Each part is condensed to bullets (with sentence references
 *    kept) by its own request, two at a time; a last request writes the notes
 *    from those bullets. That takes longer than the 30 s the PRD asks for;
 *    it only happens for meetings well over three hours.
 *  - The answer is capped at NOTES_MAX_OUTPUT_TOKENS.
 */
import type { LangCode } from '@shared/lang';
import { GLOSSARY_RULE } from '../llm/promptContext';

export const SINGLE_REQUEST_TOKENS = 60_000;
export const CHUNK_TOKENS = 30_000;
export const CHUNK_CONCURRENCY = 2;
export const NOTES_MAX_OUTPUT_TOKENS = 4_096;
export const PART_MAX_OUTPUT_TOKENS = 2_500;

/** Present in every notes system prompt; the dev fake backend recognises a notes request by it. */
export const NOTES_PROMPT_MARKER = 'You write the notes of a meeting';
export const PART_PROMPT_MARKER = 'You condense one part of a long meeting';

/** "Chinese (Simplified)" for `zh-Hans`; the code itself if the runtime does not know it. */
export function languageName(lang: LangCode): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(lang) ?? lang;
  } catch {
    return lang;
  }
}

const CITATION_RULES = `Sentence references: every transcript sentence starts with a reference like [s12]. After each bullet, cite the one to three sentences it rests on, in that same form: [s12] or [s12][s15]. Cite only references that occur in the transcript, and copy them exactly. Do not cite in the summary paragraph.`;

export function notesSystemPrompt(lang: LangCode): string {
  const name = languageName(lang);
  return `${NOTES_PROMPT_MARKER} from its transcript, for a participant who may have missed parts of it.

Write everything, including the section headings, in ${name} (${lang}). The meeting may have been held in another language or in several; turn headers show each turn's language. Keep names of people, products and companies, and technical terms and acronyms, as they were said.

Use exactly these sections, in this order, as Markdown "##" headings (translated into ${name}):
1. Summary: one short paragraph, three to five sentences: what the meeting was about and how it ended.
2. Key points by person: a "###" heading with each speaker's name as given in the transcript, then one to five bullets with what that person said, wanted or was worried about. Leave out people who said nothing of substance.
3. Decisions: one bullet per decision that was actually made. If there was none, one line saying so.
4. Action items: one bullet per task, starting with the owner in bold ("**Name**:"), then the task and the deadline if one was said. If nobody was named, say so instead of guessing. If there was none, one line saying so.
5. Bookmarked moments: only if bookmarks are given. One bullet per bookmark: its time in bold, the user's label if there is one, then one sentence on what was being said at that moment.

${CITATION_RULES}

If a <reader> element is given, the speaker it names is the person these notes are for. Write about that person in the first person, in ${name} (as one writes notes for oneself), also in their heading and as an action-item owner; never leave their transcript label untranslated.

Speakers appear under the names to use for them; someone the user has not named has a numbered label in ${name}, which you write exactly as given. ${GLOSSARY_RULE}

Report only what is in the transcript. Do not add advice, opinions or anything that was not said. Be concrete and brief: the whole of the notes should read in about a minute. Output only the Markdown, with no preface and no closing remark.`;
}

export function partSystemPrompt(lang: LangCode): string {
  const name = languageName(lang);
  return `${PART_PROMPT_MARKER} into working notes that another pass will turn into the final notes.

Write in ${name} (${lang}). Keep names and technical terms as they were said.

Output plain Markdown bullets under these four "##" headings: Topics, Points by person (prefix each bullet with the speaker's name), Decisions, Action items (owner and deadline if said). Keep every fact that could matter for the final notes; drop small talk.

${CITATION_RULES}

${GLOSSARY_RULE}

Report only what is in this part. Output only the Markdown.`;
}

export type NotesContext = {
  title: string;
  /** Local date and time the meeting started, already formatted. */
  startedAt: string;
  duration: string;
  speakers: string[];
  /** The transcript label of the user's own voice ("Me"), when the meeting has one that was not renamed. */
  reader: string | null;
  keyPoints: string[];
  bookmarks: string[];
  /** The `<glossary>` block as lines (M4); empty when the user defined no terms. */
  glossary?: string[];
};

function header(context: NotesContext): string {
  const parts = [
    `<meeting title=${JSON.stringify(context.title)} started=${JSON.stringify(context.startedAt)} duration=${JSON.stringify(context.duration)} />`,
    `<speakers>${context.speakers.join(', ')}</speakers>`,
  ];
  if (context.reader) parts.push(`<reader speaker=${JSON.stringify(context.reader)} note="the person these notes are for" />`);
  if (context.glossary && context.glossary.length > 0) parts.push(...context.glossary);
  if (context.keyPoints.length > 0) {
    parts.push(`<key_points_so_far note="taken during the meeting; the transcript is the authority">\n${context.keyPoints.join('\n')}\n</key_points_so_far>`);
  }
  if (context.bookmarks.length > 0) {
    parts.push(`<bookmarks note="moments the user marked as important">\n${context.bookmarks.join('\n')}\n</bookmarks>`);
  }
  return parts.join('\n');
}

/** The one-request case: the whole transcript. */
export function notesUserMessage(context: NotesContext, transcript: string): string {
  return `${header(context)}\n<transcript>\n${transcript}\n</transcript>\nWrite the meeting notes.`;
}

/** One part of a long meeting. */
export function partUserMessage(context: NotesContext, transcript: string, part: number, parts: number): string {
  const glossary = context.glossary && context.glossary.length > 0 ? `${context.glossary.join('\n')}\n` : '';
  return `<meeting title=${JSON.stringify(context.title)} />\n<speakers>${context.speakers.join(', ')}</speakers>\n${glossary}<transcript part="${part} of ${parts}">\n${transcript}\n</transcript>\nCondense this part.`;
}

/** The last request of a long meeting: the notes from the parts' working notes. */
export function mergeUserMessage(context: NotesContext, partNotes: readonly string[]): string {
  const body = partNotes.map((notes, i) => `<part number="${i + 1}">\n${notes.trim()}\n</part>`).join('\n');
  return `${header(context)}\n<working_notes note="condensed from the transcript, in order; the [sN] references point into the transcript">\n${body}\n</working_notes>\nWrite the meeting notes from these working notes. Keep the sentence references.`;
}
