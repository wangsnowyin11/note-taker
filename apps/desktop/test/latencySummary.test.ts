import { describe, expect, it } from 'vitest';
import type { LatencyEntry } from '../src/main/translation/latencyLog';
// The developer script is plain JavaScript so it runs without a build.
// @ts-expect-error no type declarations for the script
import { format, parseLog, startOf, summarize } from '../scripts/translation-latency.mjs';

const entry = (patch: Partial<LatencyEntry>): LatencyEntry => ({
  at: Date.UTC(2026, 10, 29, 10, 0),
  reason: 'click',
  backend: 'claude-subscription',
  model: 'claude-haiku-5-5',
  sourceLang: 'en',
  targetLang: 'zh-Hans',
  sentences: 2,
  chars: 80,
  cached: false,
  firstTextMs: 700,
  completeMs: 1500,
  outcome: 'ok',
  queuedMs: 0,
  requests: 1,
  llm: { warm: true },
  ...patch,
});

describe('translation latency summary (npm run latency:summary)', () => {
  const entries: LatencyEntry[] = [
    entry({ firstTextMs: 600, completeMs: 1200 }),
    entry({ firstTextMs: 800, completeMs: 1600 }),
    entry({ firstTextMs: 1400, completeMs: 2600, llm: { warm: false } }),
    entry({ cached: true, firstTextMs: 0, completeMs: 0, sentences: 0, llm: {} }),
    entry({ outcome: 'usage-limit', firstTextMs: null, completeMs: null }),
    entry({ reason: 'follow', sentences: 1, firstTextMs: 500, completeMs: 700 }),
    entry({ reason: 'batch', sentences: 40, firstTextMs: 900, completeMs: 9000 }),
    entry({ backend: 'anthropic-api', llm: {}, firstTextMs: 450, completeMs: 900, at: Date.UTC(2026, 11, 2) }),
  ];

  it('reads the log, skipping a line cut short', () => {
    const text = `${entries.map((e) => JSON.stringify(e)).join('\n')}\n{"at": 1, "reason": "cli`;
    expect(parseLog(text)).toHaveLength(entries.length);
    expect(parseLog('')).toEqual([]);
  });

  it('separates stored, warm and cold starts, and clicks from following and batches', () => {
    expect(entries.map(startOf)).toEqual(['warm', 'warm', 'cold', 'stored', 'warm', 'warm', 'warm', 'n/a']);
    const summary = summarize(entries);
    const byKey = Object.fromEntries(summary.clicksByBackendAndStart.map((row: { key: string }) => [row.key, row]));
    expect(byKey['claude-subscription / claude-haiku-5-5 / warm']).toMatchObject({ count: 3, ok: 2, firstText: { n: 2, p50: 600, p90: 800, max: 800 }, complete: { p50: 1200 }, underTarget: 1 });
    expect(byKey['claude-subscription / claude-haiku-5-5 / cold']).toMatchObject({ count: 1, firstText: { p50: 1400 }, underTarget: 0 });
    expect(byKey['claude-subscription / claude-haiku-5-5 / stored']).toMatchObject({ count: 1, firstText: { p50: 0 } });
    expect(byKey['anthropic-api / claude-haiku-5-5 / n/a']).toMatchObject({ count: 1 });
    expect(summary.following).toHaveLength(1);
    expect(summary.other.map((row: { key: string }) => row.key)).toEqual(['claude-subscription / batch']);
    expect(summary.outcomes).toEqual({ ok: 7, 'usage-limit': 1 });
    expect(summarize(entries, { since: Date.UTC(2026, 11, 1) }).entries).toBe(1);
  });

  it('prints a readable table, and says so when there is nothing yet', () => {
    const text = format(summarize(entries));
    expect(text).toContain('Clicks on the translate button');
    expect(text).toMatch(/claude-subscription \/ claude-haiku-5-5 \/ warm\s+3\s+2\s+600\s+800\s+800\s+1200\s+1600\s+100%/);
    expect(text).toContain('Outcomes: ok 7, usage-limit 1');
    expect(format(summarize([]))).toContain('No translation latency entries yet');
  });
});
