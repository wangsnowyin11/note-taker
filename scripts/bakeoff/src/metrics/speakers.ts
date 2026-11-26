import type { SttSegment } from '../stt/types.ts';

/** A stretch of speech attributed to one speaker. Times are optional (speaker-per-line references have none). */
export type SpeakerTurn = { speaker: string; startMs?: number; endMs?: number };

export type RttmSegment = { speaker: string; startMs: number; endMs: number };

/**
 * Parses RTTM: `SPEAKER <file> <chan> <onset s> <duration s> <NA> <NA> <speaker> <NA> <NA>`.
 * Other record types and blank/comment lines are ignored.
 */
export function parseRttm(text: string): RttmSegment[] {
  const out: RttmSegment[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const f = line.split(/\s+/);
    if (f[0] !== 'SPEAKER' || f.length < 8) continue;
    const onset = Number(f[3]);
    const dur = Number(f[4]);
    if (!Number.isFinite(onset) || !Number.isFinite(dur)) continue;
    out.push({ speaker: f[7]!, startMs: Math.round(onset * 1000), endMs: Math.round((onset + dur) * 1000) });
  }
  return out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

const SPEAKER_LINE = /^\s*([^:\n]{1,40}?)\s*:\s+(\S.*)$/;

/**
 * Parses a speaker-per-line transcript:
 *
 *   Alice: Good morning everyone.
 *   Bob: Morning. Shall we start?
 *
 * Returns null unless every non-empty line has a `Name: text` prefix, so a
 * plain transcript that happens to contain a colon is not misread.
 */
export function parseSpeakerLines(text: string): { speaker: string; text: string }[] | null {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return null;
  const out: { speaker: string; text: string }[] = [];
  for (const line of lines) {
    const m = SPEAKER_LINE.exec(line);
    if (!m) return null;
    out.push({ speaker: m[1]!, text: m[2]! });
  }
  return out;
}

export type SpeakerStats = {
  speakers: number;
  /** Number of times the speaker label changes between consecutive turns. */
  switches: number;
};

/** Counts distinct speakers and label changes in a time-ordered list of turns. */
export function speakerStats(turns: SpeakerTurn[]): SpeakerStats {
  const seen = new Set<string>();
  let switches = 0;
  let prev: string | null = null;
  for (const t of turns) {
    seen.add(t.speaker);
    if (prev !== null && t.speaker !== prev) switches++;
    prev = t.speaker;
  }
  return { speakers: seen.size, switches };
}

export type TimedSpeakerWord = { speakerKey: string; startMs: number; endMs: number };

/**
 * Flattens final segments into time-ordered words tagged with
 * `channel:speaker` (the app's speakerKey rule). Words without a speaker
 * inherit the segment's; segments with no words count as one unit.
 */
export function speakerWords(finals: SttSegment[]): TimedSpeakerWord[] {
  const out: TimedSpeakerWord[] = [];
  for (const seg of finals) {
    if (seg.words.length === 0) {
      if (seg.text.trim()) {
        out.push({ speakerKey: `${seg.channel}:${seg.speaker ?? '?'}`, startMs: seg.startMs, endMs: seg.endMs });
      }
      continue;
    }
    for (const w of seg.words) {
      out.push({ speakerKey: `${seg.channel}:${w.speaker ?? seg.speaker ?? '?'}`, startMs: w.start, endMs: w.end });
    }
  }
  return out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export type SpeakerAgreement = {
  /** Hypothesis words whose midpoint falls inside a reference segment. */
  scoredWords: number;
  /** Of those, words whose speaker maps to the reference speaker. */
  correctWords: number;
  accuracy: number | null;
  /** hypothesis speakerKey -> reference speaker */
  mapping: Record<string, string>;
};

/**
 * Word-level speaker agreement against an RTTM reference. Each hypothesis
 * speaker is mapped to the reference speaker it overlaps most (several
 * hypothesis speakers may map to the same reference speaker, so splitting one
 * person into two labels is not penalised here; it shows up in the speaker
 * count and switch count instead). Words in reference silence are skipped.
 */
export function speakerAgreement(words: TimedSpeakerWord[], rttm: RttmSegment[]): SpeakerAgreement {
  const counts = new Map<string, Map<string, number>>();
  let scored = 0;
  for (const w of words) {
    const mid = (w.startMs + w.endMs) / 2;
    // On overlap, credit the reference segment that started last (the interrupter).
    let ref: string | null = null;
    for (const s of rttm) {
      if (s.startMs > mid) break;
      if (mid < s.endMs) ref = s.speaker;
    }
    if (ref === null) continue;
    scored++;
    let row = counts.get(w.speakerKey);
    if (!row) counts.set(w.speakerKey, (row = new Map()));
    row.set(ref, (row.get(ref) ?? 0) + 1);
  }
  let correct = 0;
  const mapping: Record<string, string> = {};
  for (const [hyp, row] of counts) {
    let best = '';
    let bestN = -1;
    for (const [ref, n] of row) {
      if (n > bestN) {
        best = ref;
        bestN = n;
      }
    }
    mapping[hyp] = best;
    correct += bestN;
  }
  return { scoredWords: scored, correctWords: correct, accuracy: scored > 0 ? correct / scored : null, mapping };
}
