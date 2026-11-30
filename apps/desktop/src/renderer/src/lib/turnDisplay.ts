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
   * `source`: the original, as spoken. `translated`: the complete translation.
   * `streaming`: the translation as far as it has arrived. `waiting`: the
   * original, shown until its translation starts to arrive.
   */
  state: 'source' | 'translated' | 'streaming' | 'waiting';
};

export type TurnDisplay = {
  /** False when the turn is already in the preferred language: no button. */
  canTranslate: boolean;
  showing: DisplayLang;
  sentences: SentenceView[];
  /** Translation is on its way for at least one sentence. */
  busy: boolean;
  /** In translated view: sentences with no translation that nothing is working on. */
  missing: UtteranceId[];
  /** In translated view: why sentences are missing. */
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
      sentences: utterances.map((u) => ({ id: u.id, text: u.text, lang: turn.sourceLang, state: 'source' })),
      busy: false,
      missing: [],
      error: null,
    };
  }

  const tr = view.translations?.[langKey(preferredLang)];
  const pending = new Set(tr?.pending);
  const missing: UtteranceId[] = [];
  let busy = false;
  const sentences = utterances.map((u): SentenceView => {
    const known = tr?.sentences[u.id];
    if (known?.done) return { id: u.id, text: known.text, lang: preferredLang, state: 'translated' };
    if (known && known.text !== '') {
      busy = true;
      return { id: u.id, text: known.text, lang: preferredLang, state: 'streaming' };
    }
    if (pending.has(u.id)) busy = true;
    else missing.push(u.id);
    return { id: u.id, text: u.text, lang: turn.sourceLang, state: 'waiting' };
  });
  const error = missing.length > 0 ? (tr?.error ?? null) : null;
  // Missing sentences without an error are about to be requested (TurnRow does it): that is "busy" too.
  if (missing.length > 0 && !error) busy = true;
  return { canTranslate, showing, sentences, busy, missing, error };
}

/** Turns of a list that could be shown in `preferredLang` and have text. */
export function translatableTurns(turns: readonly TurnView[], preferredLang: LangCode): TurnView[] {
  return turns.filter((view) => view.utterances.length > 0 && !sameLang(view.turn.sourceLang, preferredLang));
}
