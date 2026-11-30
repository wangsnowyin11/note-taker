/**
 * The Markdown a meeting is exported or copied as: a short header, the notes,
 * and optionally the full transcript with speaker names, times, bookmarks and
 * any stored translations. Pure.
 */
import { formatTimelinePosition, nearestTurnId, type StoredBookmark } from '@shared/afterMeeting';
import type { MeetingDetail } from '@shared/domain';
import { speakerNames } from './transcript';

export type ExportInput = {
  detail: MeetingDetail;
  /** Notes as stored (citations as links), or null to leave them out. */
  notesMarkdown: string | null;
  includeTranscript: boolean;
  bookmarks: readonly StoredBookmark[];
  /** Formats the meeting's start for the header. */
  formatDate: (at: number) => string;
};

/** In a file the app's own `#u-…` targets lead nowhere: a citation becomes its time in brackets. */
export function plainCitations(markdown: string): string {
  const text = markdown.replace(/\[(\d{1,2}(?::\d{2}){1,2})\]\(#u-[^)]*\)/g, '($1)');
  // Neighbouring citations read better as one bracket: (0:05, 0:42).
  let merged = text;
  for (let before = ''; before !== merged; ) {
    before = merged;
    merged = merged.replace(/\((\d[\d:, ]*)\) ?\((\d[\d:]*)\)/g, '($1, $2)');
  }
  return merged;
}

function durationText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

export function exportMarkdown(input: ExportInput): string {
  const { detail, bookmarks } = input;
  const { meeting } = detail;
  const names = speakerNames(detail.speakers);
  const spoken = detail.turns.filter((turn) => turn.utterances.length > 0);
  const people = [...new Set(spoken.map((turn) => names.get(turn.speakerKey) ?? turn.speakerKey))];

  const out: string[] = [`# ${meeting.title}`, ''];
  const facts = [input.formatDate(meeting.startedAt)];
  if (meeting.endedAt !== null) facts.push(durationText(meeting.endedAt - meeting.startedAt));
  if (people.length > 0) facts.push(people.join(', '));
  out.push(facts.join(' · '), '');

  if (input.notesMarkdown && input.notesMarkdown.trim() !== '') out.push(plainCitations(input.notesMarkdown.trim()), '');

  if (input.includeTranscript) {
    out.push('## Transcript', '');
    const marksByTurn = new Map<string, StoredBookmark[]>();
    for (const bookmark of bookmarks) {
      const turnId = nearestTurnId(bookmark.atMs, spoken);
      if (turnId) marksByTurn.set(turnId, [...(marksByTurn.get(turnId) ?? []), bookmark]);
    }
    const translations = new Map<string, Map<string, string>>();
    for (const t of detail.translations) {
      if (!translations.has(t.utteranceId)) translations.set(t.utteranceId, new Map());
      translations.get(t.utteranceId)!.set(t.lang, t.text);
    }
    for (const turn of spoken) {
      for (const bookmark of marksByTurn.get(turn.id) ?? []) {
        out.push(`> ★ Bookmark ${formatTimelinePosition(bookmark.atMs)}${bookmark.label.trim() ? `: ${bookmark.label.trim()}` : ''}`, '');
      }
      out.push(`**${names.get(turn.speakerKey) ?? turn.speakerKey}** · ${formatTimelinePosition(turn.startMs)}`, '');
      out.push(turn.utterances.map((u) => u.text.trim()).join(' '), '');
      // A stored translation is shown only when the whole turn has one in that language.
      const langs = new Set<string>();
      for (const u of turn.utterances) for (const lang of translations.get(u.id)?.keys() ?? []) langs.add(lang);
      for (const lang of [...langs].sort()) {
        const parts = turn.utterances.map((u) => translations.get(u.id)?.get(lang));
        if (parts.every((p): p is string => typeof p === 'string')) out.push(`> ${lang}: ${parts.map((p) => p.trim()).join(' ')}`, '');
      }
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

/** A file name from a meeting title: no path separators or characters a file system refuses. */
export function exportFileName(title: string): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${base || 'Meeting'}.md`;
}
