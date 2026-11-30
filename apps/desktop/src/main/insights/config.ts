/** Tunables of the rolling key points and "Catch me up" (TECH_DESIGN 3.5, 3.6). */

/** Both run on Sonnet: the summary has to be right about who said what, and neither is on the per-sentence path. */
export const INSIGHTS_MODEL = 'claude-sonnet-5-5';

export const KEY_POINTS = {
  /** A running meeting's key points are refreshed this long after the previous update started (PRD: every 60 to 90 s). */
  intervalMs: 75_000,
  /** ...or sooner, once this many new words were said, */
  wordTrigger: 250,
  /** but never more often than this. */
  minGapMs: 20_000,
  /** A timed update is skipped while fewer new words than this were said (nothing worth a request). */
  minWordsTimer: 15,
  /** The update at Stop needs at least this many new words. */
  minWordsFinal: 4,
  /**
   * Opening the panel summarizes at once only when this much is waiting; with
   * less (the panel was opened as the meeting began) the first timed update does it.
   */
  minWordsOpen: 40,
  /** One request carries at most this many words of transcript; a longer backlog is worked off in several requests. */
  maxWordsPerRequest: 3_000,
  maxTokens: 1_500,
  /** How often a running meeting is checked for a due update. */
  tickMs: 5_000,
  /** Longest text of one item that is accepted from the model. */
  maxItemChars: 400,
  /** Source sentences kept per item. */
  maxSources: 6,
} as const;

export const CATCH_UP = {
  maxTokens: 500,
  maxBullets: 5,
  /** The window is cut to its last words beyond this (very fast talk, or 5 minutes of it). */
  maxWords: 1_600,
  /** How much of the key points is sent along as background, in characters. */
  backgroundChars: 1_200,
} as const;
