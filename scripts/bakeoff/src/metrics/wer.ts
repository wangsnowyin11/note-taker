/**
 * Text normalisation and word error rate.
 *
 * Normalisation is deliberately simple and the same for every provider:
 * lower-case, unify apostrophes, drop punctuation, split on whitespace.
 * It does not expand numbers ("twenty" vs "20") or contractions, so write
 * reference transcripts the way the words are spoken.
 */
export function normalizeWords(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’ʼ`]/g, "'")
    // keep letters, digits, apostrophes inside words; everything else is a separator
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter((w) => w.length > 0);
}

export type WerResult = {
  /** (S + D + I) / N. `null` when the reference is empty. */
  wer: number | null;
  substitutions: number;
  deletions: number;
  insertions: number;
  hits: number;
  refWords: number;
  hypWords: number;
};

/** Word-level Levenshtein alignment of hypothesis against reference. */
export function wordErrorRate(reference: string | string[], hypothesis: string | string[]): WerResult {
  const ref = typeof reference === 'string' ? normalizeWords(reference) : reference;
  const hyp = typeof hypothesis === 'string' ? normalizeWords(hypothesis) : hypothesis;
  const n = ref.length;
  const m = hyp.length;
  const w = m + 1;
  // cost and back-pointer tables; op: 0 hit, 1 substitution, 2 deletion, 3 insertion
  const cost = new Uint32Array((n + 1) * w);
  const op = new Uint8Array((n + 1) * w);
  for (let i = 1; i <= n; i++) {
    cost[i * w] = i;
    op[i * w] = 2;
  }
  for (let j = 1; j <= m; j++) {
    cost[j] = j;
    op[j] = 3;
  }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const same = ref[i - 1] === hyp[j - 1];
      const diag = cost[(i - 1) * w + (j - 1)]! + (same ? 0 : 1);
      const del = cost[(i - 1) * w + j]! + 1;
      const ins = cost[i * w + (j - 1)]! + 1;
      let best = diag;
      let o = same ? 0 : 1;
      if (del < best) {
        best = del;
        o = 2;
      }
      if (ins < best) {
        best = ins;
        o = 3;
      }
      cost[i * w + j] = best;
      op[i * w + j] = o;
    }
  }
  let i = n;
  let j = m;
  let substitutions = 0;
  let deletions = 0;
  let insertions = 0;
  let hits = 0;
  while (i > 0 || j > 0) {
    const o = op[i * w + j]!;
    if (o === 0) {
      hits++;
      i--;
      j--;
    } else if (o === 1) {
      substitutions++;
      i--;
      j--;
    } else if (o === 2) {
      deletions++;
      i--;
    } else {
      insertions++;
      j--;
    }
  }
  return {
    wer: n === 0 ? null : (substitutions + deletions + insertions) / n,
    substitutions,
    deletions,
    insertions,
    hits,
    refWords: n,
    hypWords: m,
  };
}

/** Counts non-overlapping occurrences of the word sequence `needle` in `haystack`. */
export function countPhrase(haystack: string[], needle: string[]): number {
  if (needle.length === 0) return 0;
  let count = 0;
  for (let i = 0; i + needle.length <= haystack.length; ) {
    let match = true;
    for (let k = 0; k < needle.length; k++) {
      if (haystack[i + k] !== needle[k]) {
        match = false;
        break;
      }
    }
    if (match) {
      count++;
      i += needle.length;
    } else {
      i++;
    }
  }
  return count;
}

export type KeytermScore = {
  term: string;
  /** Occurrences in the reference, or null when there is no reference. */
  inReference: number | null;
  inHypothesis: number;
};

export type KeytermResult = {
  terms: KeytermScore[];
  /**
   * Sum over terms of min(hyp, ref) / sum of ref occurrences.
   * `null` when there is no reference or no term occurs in it.
   */
  recall: number | null;
};

/**
 * Key-term recall: of the times each term is spoken (per the reference),
 * how many times the provider wrote it. Matching is on normalised words, so
 * "Kubernetes." matches "kubernetes" but "Kubernetis" does not.
 */
export function keytermRecall(keyterms: string[], hypothesis: string, reference: string | null): KeytermResult {
  const hyp = normalizeWords(hypothesis);
  const ref = reference === null ? null : normalizeWords(reference);
  let refTotal = 0;
  let found = 0;
  const terms: KeytermScore[] = [];
  for (const term of keyterms) {
    const needle = normalizeWords(term);
    if (needle.length === 0) continue;
    const inHypothesis = countPhrase(hyp, needle);
    const inReference = ref ? countPhrase(ref, needle) : null;
    if (inReference !== null) {
      refTotal += inReference;
      found += Math.min(inHypothesis, inReference);
    }
    terms.push({ term, inReference, inHypothesis });
  }
  return { terms, recall: ref && refTotal > 0 ? found / refTotal : null };
}
