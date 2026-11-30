/**
 * One translation job: some sentences (of one turn, or of several consecutive
 * turns for "Translate all"), one language pair, one model request, plus a
 * second attempt for sentences the answer did not cover.
 */
import type { GlossaryEntry, Utterance } from '@shared/domain';
import type { LangCode } from '@shared/lang';
import { LlmFailure, toLlmFailure, type LlmClient, type LlmResult } from '../llm/types';
import { NumberedOutputParser } from './outputParser';
import { StreamingPunctuation, usesFullWidthPunctuation } from './punctuation';
import { maxTokensFor, translationSystemPrompt, translationUserMessage, type PromptContextLine } from './prompt';

export type TranslationItem = { utterance: Utterance; speaker: string };

export type TranslateItemsInput = {
  llm: LlmClient;
  model: string;
  sourceLang: LangCode;
  targetLang: LangCode;
  items: readonly TranslationItem[];
  context: readonly PromptContextLine[];
  glossary: readonly Pick<GlossaryEntry, 'term' | 'note'>[];
  signal?: AbortSignal;
  /** A piece of one sentence's translation, as it streams. */
  onDelta: (item: TranslationItem, delta: string) => void;
  /** One sentence is complete. `text` is the whole translation. */
  onDone: (item: TranslationItem, text: string) => void;
  /** A sentence whose streamed text must be thrown away: it is being asked for again. */
  onReset: (item: TranslationItem) => void;
};

export type TranslateItemsOutput = {
  /** Sentences that still have no translation, with the reason. Empty on full success. */
  failed: { item: TranslationItem; error: LlmFailure }[];
  /** Model requests made (1 normally). */
  requests: number;
  /** Measurements of the first request. */
  first: LlmResult | null;
  /** Characters of the first answer that belonged to no sentence. Large means the model wrote something before the translations, which delays the first text. */
  droppedChars: number;
};

/** Sentences missing from an answer are asked for one by one up to this many; more than that are asked for together. */
const RETRY_INDIVIDUALLY_UP_TO = 3;

export async function translateItems(input: TranslateItemsInput): Promise<TranslateItemsOutput> {
  const out: TranslateItemsOutput = { failed: [], requests: 0, first: null, droppedChars: 0 };
  if (input.items.length === 0) return out;

  let missing: TranslationItem[];
  try {
    const pass = await requestOnce(input, input.items, input.context);
    out.requests++;
    out.first = pass.result;
    out.droppedChars = pass.droppedChars;
    missing = pass.missing;
  } catch (err) {
    out.requests++;
    const failure = toLlmFailure(err);
    // Whatever completed before the failure was delivered through onDone and stays.
    out.failed = (err instanceof PartialFailure ? err.missing : [...input.items]).map((item) => ({ item, error: failure }));
    return out;
  }
  if (missing.length === 0) return out;

  // Second attempt, only for what is missing. A single sentence cannot be mis-mapped.
  const groups: TranslationItem[][] = missing.length <= RETRY_INDIVIDUALLY_UP_TO ? missing.map((item) => [item]) : [missing];
  for (const group of groups) {
    for (const item of group) input.onReset(item);
    try {
      // The sentences just before the first missing one, including translated neighbours, are its context.
      const at = input.items.indexOf(group[0]!);
      const before = input.items.slice(Math.max(0, at - 3), at).map((item) => ({ speaker: item.speaker, text: item.utterance.text }));
      const pass = await requestOnce(input, group, [...input.context.slice(-3), ...before]);
      out.requests++;
      for (const item of pass.missing) out.failed.push({ item, error: new LlmFailure('bad-output') });
    } catch (err) {
      out.requests++;
      const failure = toLlmFailure(err);
      for (const item of err instanceof PartialFailure ? err.missing : group) out.failed.push({ item, error: failure });
      if (failure.code !== 'bad-output') {
        // A real failure (sign-in, limit, network, cancel): the remaining groups would fail the same way.
        const rest = groups.slice(groups.indexOf(group) + 1).flat();
        for (const item of rest) out.failed.push({ item, error: failure });
        break;
      }
    }
  }
  return out;
}

/** The request failed part-way: `missing` did not complete; the others did. */
class PartialFailure extends LlmFailure {
  constructor(
    cause: LlmFailure,
    readonly missing: TranslationItem[],
  ) {
    super(cause.code, cause.message, cause.detail);
  }
}

async function requestOnce(
  input: TranslateItemsInput,
  items: readonly TranslationItem[],
  context: readonly PromptContextLine[],
): Promise<{ missing: TranslationItem[]; result: LlmResult; droppedChars: number }> {
  // Chinese and Japanese: half-width marks the model left after target-script text become full-width, as the text streams.
  const punctuation = usesFullWidthPunctuation(input.targetLang) ? items.map(() => new StreamingPunctuation()) : null;
  const parser = new NumberedOutputParser(
    items.length,
    (index, delta) => {
      const piece = punctuation ? punctuation[index]!.push(delta) : delta;
      if (piece !== '') input.onDelta(items[index]!, piece);
    },
    (index, text) => {
      if (!punctuation) return input.onDone(items[index]!, text);
      const rest = punctuation[index]!.finish(text);
      if (rest !== '') input.onDelta(items[index]!, rest);
      input.onDone(items[index]!, punctuation[index]!.text);
    },
  );
  const sentences = items.map((item) => ({ text: item.utterance.text, speaker: item.speaker }));
  const stream = input.llm.stream({
    system: translationSystemPrompt(input.sourceLang, input.targetLang),
    messages: [
      {
        role: 'user',
        content: translationUserMessage({ sourceLang: input.sourceLang, targetLang: input.targetLang, sentences, context, glossary: input.glossary }),
      },
    ],
    model: input.model,
    maxTokens: maxTokensFor(sentences),
    reasoning: 'none',
    signal: input.signal,
  });
  try {
    for await (const delta of stream) parser.push(delta);
    const result = await stream.result;
    const missing = parser.end().map((index) => items[index]!);
    return { missing, result, droppedChars: parser.droppedChars };
  } catch (err) {
    // Sentences that were complete before the failure keep their translation; the one in progress does not.
    throw new PartialFailure(
      toLlmFailure(err),
      items.filter((_, index) => !parser.isDone(index)),
    );
  }
}
