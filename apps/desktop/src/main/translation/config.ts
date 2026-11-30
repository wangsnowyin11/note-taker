/** Tunables of per-turn translation (TECH_DESIGN 3.4). */

/** Small fast model on the latency-critical path. */
export const TRANSLATION_MODEL = 'claude-haiku-5-5';

/** Sentences said just before, sent along as context. */
export const CONTEXT_SENTENCES = 6;

/** One request carries at most this many sentences / characters; a longer turn is translated in several requests. */
export const MAX_SENTENCES_PER_REQUEST = 24;
export const MAX_CHARS_PER_REQUEST = 3_000;

/** Requests to the model running at once, over everything (clicks, following, "Translate all"). */
export const MAX_CONCURRENT_REQUESTS = 3;
/** Of those, how many "Translate all" may use, so a click always finds a free slot soon. */
export const TRANSLATE_ALL_WORKERS = 2;

/** Glossary entries sent with one request, at most. */
export const MAX_GLOSSARY_ENTRIES = 40;

/** Queue priorities: a click goes before a followed sentence, which goes before "Translate all". */
export const PRIORITY = { click: 0, follow: 1, batch: 2 } as const;
