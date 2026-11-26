/**
 * Latency maths.
 *
 * Every logged event carries `audioSentMs`: how much audio had been sent to
 * the provider at the moment the event arrived. Audio is paced at 1x, so
 * "audioSentMs - segment time" is how long after those words were *played*
 * the text arrived. This is what the user experiences as caption delay.
 *
 *  - first partial: for each utterance (the stretch between two finals on a
 *    channel), `audioSentMs` of the first event that showed any of its text,
 *    minus the utterance's start. "They began speaking; how long until I see
 *    something?"
 *  - final: `audioSentMs` of the final event minus the end of its last word.
 *    "They finished the sentence; how long until the text stops changing?"
 *  - partial lag: for every partial, `audioSentMs` minus the end of its
 *    newest word. "How far behind live is the newest word on screen?"
 */

export type LatencyEvent = {
  kind: 'partial' | 'final';
  channel: number;
  /** Audio already sent when the event arrived, ms. */
  audioSentMs: number;
  startMs: number;
  endMs: number;
  hasText: boolean;
  /** False when the provider gave no word timings for this event (its end time is not known). */
  timed?: boolean;
};

export type Distribution = { n: number; median: number | null; p95: number | null; min: number | null; max: number | null };

export type LatencySummary = {
  firstPartialMs: Distribution;
  finalMs: Distribution;
  partialLagMs: Distribution;
};

/** Linear-interpolated percentile (p in 0..100) of unsorted values. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const a = sorted[lo]!;
  const b = sorted[hi]!;
  return a + (b - a) * (rank - lo);
}

export function distribution(values: number[]): Distribution {
  return {
    n: values.length,
    median: percentile(values, 50),
    p95: percentile(values, 95),
    min: values.length ? Math.min(...values) : null,
    max: values.length ? Math.max(...values) : null,
  };
}

export type LatencySamples = { firstPartial: number[]; final: number[]; partialLag: number[] };

/** Events must be in arrival order. */
export function latencySamples(events: LatencyEvent[]): LatencySamples {
  const firstPartial: number[] = [];
  const final: number[] = [];
  const partialLag: number[] = [];
  /** Per channel: arrival clock and start time of the first text seen since the last final. */
  const open = new Map<number, { audioSentMs: number; startMs: number }>();

  for (const ev of events) {
    if (!ev.hasText) continue;
    if (ev.kind === 'partial') {
      if (ev.timed !== false) partialLag.push(ev.audioSentMs - ev.endMs);
      if (!open.has(ev.channel)) open.set(ev.channel, { audioSentMs: ev.audioSentMs, startMs: ev.startMs });
      continue;
    }
    const first = open.get(ev.channel);
    if (ev.timed === false) {
      // No word timings: the utterance's position in the audio is unknown, so it cannot be scored.
      open.delete(ev.channel);
      continue;
    }
    final.push(ev.audioSentMs - ev.endMs);
    // A partial that began after this final ended belongs to the next utterance
    // (providers may deliver a final late, after the next partial has started).
    if (first && first.startMs < ev.endMs) {
      firstPartial.push(first.audioSentMs - Math.min(first.startMs, ev.startMs));
      open.delete(ev.channel);
    } else {
      // No partial preceded it: the final itself was the first text shown.
      firstPartial.push(ev.audioSentMs - ev.startMs);
    }
  }
  return { firstPartial, final, partialLag };
}

export function summarizeLatency(events: LatencyEvent[]): LatencySummary {
  const s = latencySamples(events);
  return {
    firstPartialMs: distribution(s.firstPartial),
    finalMs: distribution(s.final),
    partialLagMs: distribution(s.partialLag),
  };
}
