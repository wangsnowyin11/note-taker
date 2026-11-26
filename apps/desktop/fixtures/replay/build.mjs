#!/usr/bin/env node
/**
 * Generates the sample replay logs from the hand-written scripts below.
 *
 *   npm run fixtures:replay
 *
 * The dialogue, speakers, languages and pauses are written by hand; this
 * script only expands each sentence into the partial/final events a
 * TranscriptAssembler would emit, with plausible timing. Output is
 * deterministic, so regenerating without editing a script changes nothing.
 *
 * Log format: src/shared/replay.ts. Event rules: src/shared/events.ts.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MEETING_ID = 'replay';
const PARTIAL_LATENCY_MS = 300; // spoken -> in-progress text on screen
const FINAL_LATENCY_MS = 650; // end of sentence -> finalized
const SENTENCE_PAUSE_MS = 900; // same speaker, between sentences
const TURN_GAP_MS = 700; // default pause before the next speaker

/** How fast text is spoken and how partials are chunked, per writing system. */
const PACE = {
  spaced: { split: (text) => text.split(' '), join: ' ', msPerUnit: 310, unitsPerPartial: 3 },
  cjk: { split: (text) => [...text], join: '', msPerUnit: 210, unitsPerPartial: 4 },
};
const paceFor = (lang) => (/^(zh|ja)/.test(lang) ? PACE.cjk : PACE.spaced);

const ME = { speakerKey: 'ch0:0', displayName: null, isSelf: true, ordinal: 0 };
const S1 = { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 };
const S2 = { speakerKey: 'ch1:1', displayName: null, isSelf: false, ordinal: 2 };

/**
 * A script is a list of turns: { who, lang, say: [sentences], gap?, overlap? }.
 *   gap      pause in ms before this turn (default TURN_GAP_MS)
 *   overlap  start this many ms BEFORE the previous turn ends (two people talking at once)
 */
const LOGS = [
  {
    file: 'english-3-speakers.jsonl',
    header: { replay: 1, title: 'Sample: launch planning (English, 3 speakers)', scenario: 'online', sourceLang: 'en' },
    turns: [
      { who: S1, lang: 'en', gap: 1000, say: [
        'Okay, I think everyone is here, so let us get started.',
        'The main topic today is the launch date for the new billing dashboard.',
      ] },
      { who: S2, lang: 'en', say: [
        'Before we go into that, can I give a quick update on the vendor contract?',
      ] },
      { who: S1, lang: 'en', gap: 400, say: ['Sure, go ahead.'] },
      { who: S2, lang: 'en', say: [
        'So the contract with the payment provider is still not signed.',
        'Their legal team sent back a new round of comments on Friday, mostly about data retention.',
        'Realistically we will not have a signature before the end of the month.',
      ] },
      { who: ME, lang: 'en', gap: 900, say: [
        'Does that block the whole launch, or only the invoicing part?',
      ] },
      { who: S2, lang: 'en', say: [
        'Only invoicing.',
        'The reporting pages do not touch the provider at all.',
      ] },
      { who: S1, lang: 'en', say: [
        'That is helpful.',
        'My worry is the board review in the second week of April.',
        'If we move everything to the second quarter, we show up to that review with nothing live.',
      ] },
      { who: ME, lang: 'en', say: [
        'What if we split it?',
        'We ship reporting on the original date, and invoicing follows once the contract is done.',
      ] },
      { who: S2, lang: 'en', gap: 500, say: ['I like that, but'] , cutOff: true },
      { who: S1, lang: 'en', overlap: 600, say: [
        'Sorry, one thing.',
        'Sales has already told two customers that invoicing is part of the launch.',
      ] },
      { who: S2, lang: 'en', say: [
        'Right, that is what I was going to say.',
        'We need to tell the sales team before anything goes out, otherwise they hear it from the customer.',
      ] },
      { who: ME, lang: 'en', say: [
        'I can write a short note for sales today and share it in the channel for review.',
      ] },
      { who: S1, lang: 'en', say: [
        'Great.',
        'So the decision is: reporting ships on March the twentieth, invoicing moves to the second quarter.',
        'Could you also check with engineering whether the split needs extra work on the feature flags?',
      ] },
      { who: ME, lang: 'en', gap: 600, say: ['Yes, I will ask them this afternoon.'] },
      { who: S2, lang: 'en', say: [
        'And I will chase legal again and send an update by Wednesday.',
      ] },
      { who: S1, lang: 'en', say: [
        'Perfect.',
        'Anything else?',
        'Okay, thanks everyone, talk next week.',
      ] },
    ],
  },
  {
    file: 'mixed-language.jsonl',
    header: { replay: 1, title: 'Sample: mixed languages (English + Chinese)', scenario: 'online', sourceLang: 'auto' },
    turns: [
      { who: S1, lang: 'en', gap: 800, say: [
        'We need to move the launch to the second quarter because the vendor contract is not signed yet.',
      ] },
      { who: S2, lang: 'zh-Hans', say: [
        '我同意，不过我们得先通知销售团队。',
        '他们已经跟两个客户承诺过上线时间了。',
      ] },
      { who: ME, lang: 'en', say: ['Good point, I will send them a note today.'] },
      // Same speaker, language change: a new turn, because a turn has exactly one source language.
      { who: S2, lang: 'en', say: ['Thanks.'] },
      { who: S2, lang: 'zh-Hans', gap: 300, say: ['合同的事情我周三之前给大家更新。'] },
      { who: S1, lang: 'en', say: ['Sounds good, talk next week.'] },
    ],
  },
];

function build({ header, turns }) {
  const records = [];
  let cursor = 0; // audio-timeline position, ms
  let turnNo = 0;
  let utteranceNo = 0;

  for (const spec of turns) {
    const pace = paceFor(spec.lang);
    const turnId = `t${++turnNo}`;
    const startMs = spec.overlap ? cursor - spec.overlap : cursor + (spec.gap ?? TURN_GAP_MS);
    let t = startMs;

    records.push({
      atMs: t + PARTIAL_LATENCY_MS,
      event: {
        type: 'turn.started',
        meetingId: MEETING_ID,
        turn: { id: turnId, meetingId: MEETING_ID, speakerKey: spec.who.speakerKey, sourceLang: spec.lang, startMs, endMs: null, displayLang: 'source' },
        speaker: spec.who,
      },
    });

    spec.say.forEach((sentence, index) => {
      const units = pace.split(sentence);
      const sentenceStart = t;
      for (let n = pace.unitsPerPartial; n < units.length; n += pace.unitsPerPartial) {
        const spokenUntil = sentenceStart + n * pace.msPerUnit;
        records.push({
          atMs: spokenUntil + PARTIAL_LATENCY_MS,
          event: { type: 'utterance.partial', meetingId: MEETING_ID, turnId, text: units.slice(0, n).join(pace.join), startMs: sentenceStart, endMs: spokenUntil },
        });
      }
      const sentenceEnd = sentenceStart + units.length * pace.msPerUnit;
      const isCutOff = spec.cutOff && index === spec.say.length - 1;
      if (isCutOff) {
        // The speaker was interrupted: the whole fragment shows as in-progress first, then finalizes as is.
        records.push({
          atMs: sentenceEnd + PARTIAL_LATENCY_MS,
          event: { type: 'utterance.partial', meetingId: MEETING_ID, turnId, text: sentence, startMs: sentenceStart, endMs: sentenceEnd },
        });
      }
      records.push({
        atMs: sentenceEnd + FINAL_LATENCY_MS + (isCutOff ? 400 : 0),
        event: {
          type: 'utterance.final',
          meetingId: MEETING_ID,
          turnId,
          utterance: { id: `u${++utteranceNo}`, turnId, startMs: sentenceStart, endMs: sentenceEnd, text: sentence },
        },
      });
      t = sentenceEnd + (index < spec.say.length - 1 ? SENTENCE_PAUSE_MS : 0);
    });
    cursor = Math.max(cursor, t);
  }

  // Stable sort: overlapping turns interleave by time, ties keep script order.
  records.sort((a, b) => a.atMs - b.atMs);
  return [header, ...records].map((line) => JSON.stringify(line)).join('\n') + '\n';
}

for (const log of LOGS) {
  const text = build(log);
  writeFileSync(join(import.meta.dirname, log.file), text);
  const lines = text.trim().split('\n');
  const last = JSON.parse(lines.at(-1));
  console.log(`${log.file}: ${lines.length - 1} events, ${(last.atMs / 1000).toFixed(1)} s`);
}
