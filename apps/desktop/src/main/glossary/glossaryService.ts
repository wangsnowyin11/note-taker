/**
 * The glossary (PRD 6.2): the rules around the `glossary` table.
 *
 *  - Global entries are reused in every meeting; meeting entries belong to one.
 *  - A term exists once per scope (case and spacing ignored): adding it again
 *    updates its note.
 *  - Earlier entries have priority. When a speech provider's limit cuts the
 *    list, the meeting's own terms go first, then the global ones in the
 *    order they were added.
 *
 * Claude features read the glossary from the store on every request (see
 * `src/main/llm/promptContext.ts`), so a change applies to them at once.
 * Speech recognition gets its key terms when a session starts.
 */
import type { GlossaryEntry, MeetingId } from '@shared/domain';
import {
  GLOSSARY_MAX_ENTRIES,
  GLOSSARY_SUGGESTIONS_MAX,
  MEETING_GLOSSARY_MAX_ENTRIES,
  cleanGlossaryInput,
  glossaryKey,
  parseGlossaryLine,
  parseGlossaryText,
  soundsLikeOf,
  type AddGlossaryRequest,
  type AddGlossaryResult,
  type GlossaryView,
  type ImportGlossaryRequest,
  type ImportGlossaryResult,
  type UpdateGlossaryRequest,
} from '@shared/glossary';
import type { Store } from '../store';

type GlossaryStore = Pick<
  Store,
  | 'getMeeting'
  | 'listGlossary'
  | 'listMeetingGlossary'
  | 'addGlossaryEntry'
  | 'updateGlossaryEntry'
  | 'removeGlossaryEntry'
  | 'getGlossaryEntry'
  | 'replaceGlossary'
  | 'listSpeakerDisplayNames'
>;

/** What a session's speech recognition is given. */
export type SessionKeyterms = {
  /** Every term, highest priority first; each provider takes as many as it can (see `planKeyterms`). */
  terms: string[];
  soundsLike: Record<string, string[]>;
};

export class GlossaryService {
  constructor(private readonly store: GlossaryStore) {}

  view(meetingId?: MeetingId | null): GlossaryView {
    const entries = this.store.listGlossary();
    const meetingEntries = meetingId ? this.store.listMeetingGlossary(meetingId) : [];
    const known = new Set([...entries, ...meetingEntries].map((e) => glossaryKey(e.term)));
    const suggestions: string[] = [];
    for (const name of this.store.listSpeakerDisplayNames(GLOSSARY_SUGGESTIONS_MAX * 4)) {
      const key = glossaryKey(name);
      if (!key || known.has(key)) continue;
      known.add(key);
      suggestions.push(name.trim());
      if (suggestions.length >= GLOSSARY_SUGGESTIONS_MAX) break;
    }
    return { entries, meetingEntries, suggestions };
  }

  add(req: AddGlossaryRequest): AddGlossaryResult {
    const clean = cleanGlossaryInput(req);
    if (!clean) throw new Error('A glossary term cannot be empty.');
    const meetingId = req.meetingId ?? null;
    if (meetingId && !this.store.getMeeting(meetingId)) throw new Error('Unknown meeting.');
    const scope = meetingId ? this.store.listMeetingGlossary(meetingId) : this.store.listGlossary();
    const existing = scope.find((e) => glossaryKey(e.term) === glossaryKey(clean.term));
    if (existing) {
      // Adding a term again is how its note is changed from a quick-add field. Its spelling is another matter
      // (M4-D-05): it is what speech recognition is given, so the saved one stays unless the user confirmed the new one.
      const term = req.replaceSpelling ? clean.term : existing.term;
      const next = { ...existing, term, note: req.note === undefined ? existing.note : clean.note };
      this.store.updateGlossaryEntry(next);
      return { ...next, updatedExisting: true, ...(clean.term !== term ? { typedSpelling: clean.term } : {}) };
    }
    const max = meetingId ? MEETING_GLOSSARY_MAX_ENTRIES : GLOSSARY_MAX_ENTRIES;
    if (scope.length >= max) {
      throw new Error(meetingId ? `A meeting can have at most ${max} terms of its own.` : `The glossary is full (${max} terms). Remove some first.`);
    }
    return this.store.addGlossaryEntry({ ...clean, meetingId });
  }

  update(req: UpdateGlossaryRequest): GlossaryEntry {
    const current = this.store.getGlossaryEntry(req.id);
    if (!current) throw new Error('This glossary entry no longer exists.');
    const clean = cleanGlossaryInput(req);
    if (!clean) throw new Error('A glossary term cannot be empty.');
    const scope = current.meetingId ? this.store.listMeetingGlossary(current.meetingId) : this.store.listGlossary();
    if (scope.some((e) => e.id !== current.id && glossaryKey(e.term) === glossaryKey(clean.term))) {
      throw new Error(`"${clean.term}" is already in the glossary.`);
    }
    const next: GlossaryEntry = { ...current, ...clean };
    this.store.updateGlossaryEntry(next);
    return next;
  }

  remove(id: string): void {
    this.store.removeGlossaryEntry(id);
  }

  /** Reads plain text into the global glossary. */
  import(req: ImportGlossaryRequest): ImportGlossaryResult {
    const parsed = parseGlossaryText(req.text);
    let { skipped } = parsed;
    let added = 0;
    let updated = 0;
    if (req.mode === 'replace') {
      const kept = parsed.entries.slice(0, GLOSSARY_MAX_ENTRIES);
      skipped += parsed.entries.length - kept.length;
      const before = new Set(this.store.listGlossary().map((e) => glossaryKey(e.term)));
      for (const entry of kept) before.has(glossaryKey(entry.term)) ? updated++ : added++;
      this.store.replaceGlossary(kept);
    } else {
      const byKey = new Map(this.store.listGlossary().map((e) => [glossaryKey(e.term), e]));
      for (const entry of parsed.entries) {
        const existing = byKey.get(glossaryKey(entry.term));
        if (existing) {
          // A line without a note does not erase the note that is there.
          if (entry.note && entry.note !== existing.note) {
            this.store.updateGlossaryEntry({ ...existing, note: entry.note });
            updated++;
          }
        } else if (byKey.size >= GLOSSARY_MAX_ENTRIES) {
          skipped++;
        } else {
          byKey.set(glossaryKey(entry.term), this.store.addGlossaryEntry(entry));
          added++;
        }
      }
    }
    return { added, updated, skipped, view: this.view() };
  }

  /**
   * Called when a session starts. `requested` are the terms typed for this
   * meeting before Start, each `term` or `term = note`; they are saved as the
   * meeting's own terms so the Claude features see them too.
   */
  startSession(meetingId: MeetingId | null, requested: readonly string[]): SessionKeyterms {
    const own: { term: string; note: string }[] = [];
    const seen = new Set<string>();
    for (const line of requested) {
      const entry = parseGlossaryLine(line);
      if (!entry || seen.has(glossaryKey(entry.term)) || own.length >= MEETING_GLOSSARY_MAX_ENTRIES) continue;
      seen.add(glossaryKey(entry.term));
      own.push(entry);
      if (meetingId) this.store.addGlossaryEntry({ ...entry, meetingId });
    }
    const terms: string[] = [];
    const soundsLike: Record<string, string[]> = {};
    const taken = new Set<string>();
    for (const entry of [...own, ...this.store.listGlossary()]) {
      const key = glossaryKey(entry.term);
      if (taken.has(key)) continue;
      taken.add(key);
      terms.push(entry.term);
      const sounds = soundsLikeOf(entry.note);
      if (sounds.length > 0) soundsLike[entry.term] = sounds;
    }
    return { terms, soundsLike };
  }
}
