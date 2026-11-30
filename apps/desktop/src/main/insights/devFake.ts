/**
 * A deterministic stand-in for Claude for the two insights prompts, used when
 * the app runs with `NOTE_TAKER_LLM_BACKEND=fake` (UI work and `test:e2e`: no
 * account, no network). It reads the numbered transcript lines of a request
 * and answers in the real output formats, marking text as `⟦lang⟧ original`
 * the same way the fake translation does.
 *
 *   NOTE_TAKER_FAKE_LLM_DELAY_MS        time to the first text (default 120)
 *   NOTE_TAKER_FAKE_INSIGHTS_FAIL_ONCE  the first request containing this text fails once ("overloaded")
 *   NOTE_TAKER_FAKE_INSIGHTS_BAD_ONCE   the first request containing this text gets an unusable answer once
 */
import { FakeLlmClient, type FakeScript } from '../llm/fakeClient';
import { LlmFailure } from '../llm/types';

type Line = { n: number; speaker: string; text: string };

function transcriptLines(user: string, tag: string): Line[] {
  const block = new RegExp(`<${tag}\\b[^>]*>\\n([\\s\\S]*?)\\n</${tag}>`).exec(user)?.[1] ?? '';
  const lines: Line[] = [];
  for (const line of block.split('\n')) {
    const m = /^\[(\d+)\] (S\d+) \([^)]*\): (.*)$/.exec(line);
    if (m) lines.push({ n: Number(m[1]), speaker: m[2]!, text: m[3]! });
  }
  return lines;
}

const langOf = (user: string): string => /write_in="([^"]+)"/.exec(user)?.[1] ?? '?';
const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;
const chunked = (text: string, size = 9): string[] => {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
};

/** Key points: a point for every longer sentence, an action item for "I will …", a decision for "we agreed / decided …". */
export function fakeKeyPointsAnswer(user: string): string {
  const lang = langOf(user);
  const mark = (text: string): string => `⟦${lang}⟧ ${text}`;
  const add: unknown[] = [];
  for (const line of transcriptLines(user, 'new_transcript')) {
    if (/\b(I will|I'll|I can take)\b/i.test(line.text)) add.push({ type: 'action', owner: line.speaker, text: mark(line.text), due: null, src: [line.n] });
    else if (/\b(we agreed|we decided|it is decided|let us go with)\b/i.test(line.text)) add.push({ type: 'decision', text: mark(line.text), src: [line.n] });
    else if (words(line.text) >= 9 || [...line.text].length >= 12 && !/\s/.test(line.text)) add.push({ type: 'point', speaker: line.speaker, text: mark(line.text), src: [line.n] });
  }
  return JSON.stringify({ add, update: [], remove: [] });
}

/** Catch-up: the last four sentences as bullets, each with its line number. */
export function fakeCatchUpAnswer(user: string): string {
  const lang = langOf(user);
  return transcriptLines(user, 'recent_transcript')
    .slice(-4)
    .map((line) => `- ⟦${lang}⟧ ${line.text.slice(0, 70)} [${line.n}]`)
    .join('\n');
}

export function insightsFakeScript(env: NodeJS.ProcessEnv): FakeScript {
  const delay = Number(env.NOTE_TAKER_FAKE_LLM_DELAY_MS ?? 120);
  const firstDelayMs = Number.isFinite(delay) ? delay : 120;
  let failOnce = env.NOTE_TAKER_FAKE_INSIGHTS_FAIL_ONCE || null;
  let badOnce = env.NOTE_TAKER_FAKE_INSIGHTS_BAD_ONCE || null;
  return (req) => {
    const user = req.messages[0]?.content ?? '';
    if (failOnce && user.includes(failOnce)) {
      failOnce = null;
      return { firstDelayMs: 60, error: new LlmFailure('overloaded') };
    }
    if (user.includes('<recent_transcript')) return { chunks: chunked(fakeCatchUpAnswer(user)), firstDelayMs, chunkDelayMs: 15 };
    // M4: key points into the meeting's language: every numbered note comes back marked with the language.
    if (user.includes('<notes ')) {
      const lang = langOf(user);
      const lines = [...user.matchAll(/^\[(\d+)\] (.*)$/gm)].map((m) => `[${m[1]}] ⟦${lang}⟧ ${m[2]}`);
      return { chunks: chunked(lines.join('\n'), 40), firstDelayMs, chunkDelayMs: 5 };
    }
    if (user.includes('<new_transcript')) {
      // Only the first answer is unusable: the repair request (three messages) gets a good one.
      if (badOnce && user.includes(badOnce) && req.messages.length === 1) {
        badOnce = null;
        return { chunks: ['Here are the key points you asked for:'], firstDelayMs };
      }
      return { chunks: chunked(fakeKeyPointsAnswer(user), 40), firstDelayMs, chunkDelayMs: 5 };
    }
    return { chunks: ['OK'], firstDelayMs };
  };
}

export function createInsightsFake(env: NodeJS.ProcessEnv): FakeLlmClient {
  return new FakeLlmClient(insightsFakeScript(env));
}
