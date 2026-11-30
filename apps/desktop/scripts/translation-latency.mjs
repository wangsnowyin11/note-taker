#!/usr/bin/env node
/**
 * Summary of the translation latency log (developer tool).
 *
 *   npm run latency:summary                       the dev build's log
 *   npm run latency:summary -- <file.jsonl>       another log (e.g. an installed app's)
 *   npm run latency:summary -- --since=2026-12-01 --json
 *
 * The app appends one line per translation the user asked for to
 * `translation-latency.jsonl` in its user-data directory (see
 * src/main/translation/latencyLog.ts). The question this answers: after a
 * click on a turn's translate button, how long until the first translated
 * text, and until the turn is complete? Target: first text under 1 second.
 *
 * The log holds numbers and codes only; no transcript text.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const TARGET_FIRST_TEXT_MS = 1000;

export function defaultLogFile(appName = 'Note Taker Dev') {
  const home = homedir();
  const base =
    process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? (process.env.APPDATA ?? join(home, 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME ?? join(home, '.config'));
  return join(base, appName, 'translation-latency.jsonl');
}

export function parseLog(text) {
  const entries = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry.at === 'number' && typeof entry.reason === 'string') entries.push(entry);
    } catch { /* a line cut short by a crash */ }
  }
  return entries;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function stats(values) {
  const sorted = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  return { n: sorted.length, p50: percentile(sorted, 50), p90: percentile(sorted, 90), max: sorted.at(-1) ?? null };
}

/** `stored`: nothing had to be translated. `warm` / `cold`: whether a helper was ready (subscription backend). */
export function startOf(entry) {
  if (entry.cached) return 'stored';
  if (entry.llm?.warm === true) return 'warm';
  if (entry.llm?.warm === false) return 'cold';
  return 'n/a';
}

function lengthBucket(sentences) {
  return sentences <= 1 ? '1 sentence' : sentences <= 3 ? '2-3 sentences' : sentences <= 8 ? '4-8 sentences' : '9+ sentences';
}

function group(entries, keyOf) {
  const groups = new Map();
  for (const entry of entries) {
    const key = keyOf(entry);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  return [...groups.entries()].map(([key, rows]) => {
    const ok = rows.filter((r) => r.outcome === 'ok');
    const first = stats(ok.map((r) => r.firstTextMs));
    const withinTarget = ok.filter((r) => typeof r.firstTextMs === 'number' && r.firstTextMs < TARGET_FIRST_TEXT_MS).length;
    return {
      key,
      count: rows.length,
      ok: ok.length,
      firstText: first,
      complete: stats(ok.map((r) => r.completeMs)),
      underTarget: ok.length === 0 ? null : withinTarget / ok.length,
    };
  }).sort((a, b) => a.key.localeCompare(b.key));
}

export function summarize(entries, { since } = {}) {
  const rows = entries.filter((e) => since === undefined || e.at >= since);
  // What the user feels: their own clicks (and retries). Following and "Translate all" are listed apart.
  const clicks = rows.filter((e) => e.reason === 'click' || e.reason === 'retry');
  const outcomes = {};
  for (const e of rows) outcomes[e.outcome] = (outcomes[e.outcome] ?? 0) + 1;
  return {
    entries: rows.length,
    from: rows.length ? new Date(Math.min(...rows.map((e) => e.at))).toISOString() : null,
    to: rows.length ? new Date(Math.max(...rows.map((e) => e.at))).toISOString() : null,
    targetFirstTextMs: TARGET_FIRST_TEXT_MS,
    clicksByBackendAndStart: group(clicks, (e) => `${e.backend} / ${e.model} / ${startOf(e)}`),
    clicksByTurnLength: group(clicks.filter((e) => !e.cached), (e) => `${e.backend} / ${lengthBucket(e.sentences)}`),
    following: group(rows.filter((e) => e.reason === 'follow'), (e) => `${e.backend} / ${startOf(e)}`),
    other: group(rows.filter((e) => e.reason === 'auto' || e.reason === 'batch'), (e) => `${e.backend} / ${e.reason}`),
    outcomes,
  };
}

const ms = (value) => (value === null || value === undefined ? '-' : `${Math.round(value)}`);

function table(title, rows) {
  if (rows.length === 0) return `${title}\n  (none)\n`;
  const header = ['', 'n', 'ok', 'first text p50', 'p90', 'max', 'complete p50', 'p90', `first < ${TARGET_FIRST_TEXT_MS} ms`];
  const body = rows.map((r) => [
    r.key, String(r.count), String(r.ok), ms(r.firstText.p50), ms(r.firstText.p90), ms(r.firstText.max), ms(r.complete.p50), ms(r.complete.p90),
    r.underTarget === null ? '-' : `${Math.round(r.underTarget * 100)}%`,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((row) => row[i].length)));
  const line = (cells) => `  ${cells.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join('  ')}`;
  return `${title}\n${line(header)}\n${body.map(line).join('\n')}\n`;
}

export function format(summary) {
  if (summary.entries === 0) return 'No translation latency entries yet. Click a translate button in the app first.\n';
  return [
    `Translation latency: ${summary.entries} entries, ${summary.from} to ${summary.to}. Times in milliseconds, successful requests only.`,
    '',
    table('Clicks on the translate button, by backend / model / start ("stored" = already translated)', summary.clicksByBackendAndStart),
    table('Clicks that needed the model, by turn length', summary.clicksByTurnLength),
    table('New sentences of a turn kept in translation ("following")', summary.following),
    table('Other (the window filling a gap, "Translate all")', summary.other),
    `Outcomes: ${Object.entries(summary.outcomes).map(([k, v]) => `${k} ${v}`).join(', ')}`,
    '',
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--')) ?? defaultLogFile();
  const sinceArg = args.find((a) => a.startsWith('--since='))?.slice('--since='.length);
  const since = sinceArg ? Date.parse(sinceArg) : undefined;
  if (sinceArg && Number.isNaN(since)) {
    console.error(`Not a date: ${sinceArg}`);
    process.exit(2);
  }
  if (!existsSync(file)) {
    console.error(`No latency log at ${file}`);
    process.exit(1);
  }
  const summary = summarize(parseLog(readFileSync(file, 'utf8')), { since });
  process.stdout.write(args.includes('--json') ? `${JSON.stringify(summary, null, 2)}\n` : format(summary));
}
