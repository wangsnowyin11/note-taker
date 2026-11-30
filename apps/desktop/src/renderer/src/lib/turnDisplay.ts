/**
 * What one turn shows: its source text or its translation, never both
 * (PRD 6.3, TECH_DESIGN 3.4). Pure; tested in test/rendererState.test.ts.
 *
 * Whether a turn can be translated at all is `!sameLang(sourceLang,
 * preferredLang)`; nothing here looks at which language it is.
 */
import { sameLang, type DisplayLang, type LangCode, type LlmError, type UtteranceId } from '@shared/index';
import { langKey, type TurnView } from '../state/transcript';

export type SentenceView = {
  id: UtteranceId;
  text: string;
  /** Language of `text`, for the `lang` attribute (fonts, line breaking, screen readers). */
  lang: LangCode;
  /**
   * `source`: the original, as spoken, in a turn showing its source.
   * `translated`: the complete translation.
   * `streaming`: the translation as far as it has arrived.
   * `waiting`: the original of a sentence whose translation is on its way. It
   *   is drawn in the grey in-progress style, like a line still being spoken:
   *   in a turn kept in translation a new sentence is never shown as finished
   *   source text and then rewritten (PRD 5: finalized text never rewrites itself).
   * `failed`: the original of a sentence whose translation failed: finished
   *   source text, with the retry under the turn.
   */
  state: 'source' | 'translated' | 'streaming' | 'waiting' | 'failed';
};

export type TurnDisplay = {
  /** False when the turn is already in the preferred language: no button. */
  canTranslate: boolean;
  /** The view the turn is set to (`turn.displayLang`, where translation applies). */
  showing: DisplayLang;
  /**
   * What the button says the turn is in, which is what the reader sees: a
   * turn set to translated view in which nothing is translated or on its way
   * (everything failed) reads as "original", and its button offers the
   * translation again.
   */
  reads: DisplayLang;
  sentences: SentenceView[];
  /** Translation is on its way for at least one sentence. */
  busy: boolean;
  /** In translated view: sentences on their way that no request has announced yet. */
  missing: UtteranceId[];
  /** In translated view: why the `failed` sentences have no translation. */
  error: LlmError | null;
};

export function turnDisplay(view: TurnView, preferredLang: LangCode): TurnDisplay {
  const { turn, utterances } = view;
  const canTranslate = !sameLang(turn.sourceLang, preferredLang);
  const showing: DisplayLang = canTranslate && turn.displayLang === 'preferred' ? 'preferred' : 'source';
  if (showing === 'source') {
    return {
      canTranslate,
      showing,
      reads: 'source',
      sentences: utterances.map((u) => ({ id: u.id, text: u.text, lang: turn.sourceLang, state: 'source' })),
      busy: false,
      missing: [],
      error: null,
    };
  }

  const tr = view.translations?.[langKey(preferredLang)];
  const pending = new Set(tr?.pending);
  const failed = new Set(tr?.failed);
  const missing: UtteranceId[] = [];
  let busy = false;
  let anyFailed = false;
  let anyInTranslation = false;
  const sentences = utterances.map((u): SentenceView => {
    const known = tr?.sentences[u.id];
    if (known?.done) {
      anyInTranslation = true;
      return { id: u.id, text: known.text, lang: preferredLang, state: 'translated' };
    }
    if (known && known.text !== '') {
      busy = anyInTranslation = true;
      return { id: u.id, text: known.text, lang: preferredLang, state: 'streaming' };
    }
    if (failed.has(u.id) && !pending.has(u.id)) {
      anyFailed = true;
      return { id: u.id, text: u.text, lang: turn.sourceLang, state: 'failed' };
    }
    // On its way: announced by a request, or about to be asked for (main follows the turn, or TurnRow asks).
    busy = anyInTranslation = true;
    if (!pending.has(u.id)) missing.push(u.id);
    return { id: u.id, text: u.text, lang: turn.sourceLang, state: 'waiting' };
  });
  // A turn with no finished sentence yet (only an in-progress line) reads as translated: it is being followed.
  const reads: DisplayLang = anyInTranslation || utterances.length === 0 ? 'preferred' : 'source';
  return { canTranslate, showing, reads, sentences, busy, missing, error: anyFailed ? (tr?.error ?? null) : null };
}

/** Turns of a list that could be shown in `preferredLang` and have text. */
export function translatableTurns(turns: readonly TurnView[], preferredLang: LangCode): TurnView[] {
  return turns.filter((view) => view.utterances.length > 0 && !sameLang(view.turn.sourceLang, preferredLang));
}
