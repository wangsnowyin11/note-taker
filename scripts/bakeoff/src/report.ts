import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseLog, type EndLine, type EventLine, type MetaLine } from './log.ts';
import { keytermRecall, wordErrorRate, type KeytermResult, type WerResult } from './metrics/wer.ts';
import {
  parseRttm,
  parseSpeakerLines,
  speakerAgreement,
  speakerStats,
  speakerWords,
  type SpeakerAgreement,
  type SpeakerStats,
} from './metrics/speakers.ts';
import { summarizeLatency, type Distribution, type LatencySummary } from './metrics/latency.ts';
import type { SttSegment } from './stt/types.ts';

export type Reference = {
  /** Plain transcript text (speaker prefixes removed), or null. */
  text: string | null;
  textPath: string | null;
  /** Reference speaker statistics, from RTTM if present, else from a speaker-per-line transcript. */
  speakers: SpeakerStats | null;
  speakersSource: 'rttm' | 'speaker-lines' | null;
  rttm: ReturnType<typeof parseRttm> | null;
};

function firstExisting(dirs: string[], names: string[]): string | null {
  for (const dir of dirs) {
    for (const name of names) {
      const p = join(dir, name);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

/** Finds `<name>.ref.txt` and `<name>.ref.rttm` (or `ref.txt` / `ref.rttm`) in the recording's folders. */
export function loadReference(name: string, refDirs: string[]): Reference {
  const ref: Reference = { text: null, textPath: null, speakers: null, speakersSource: null, rttm: null };
  const txt = firstExisting(refDirs, [`${name}.ref.txt`, 'ref.txt']);
  if (txt) {
    const raw = readFileSync(txt, 'utf8');
    const lines = parseSpeakerLines(raw);
    ref.textPath = txt;
    ref.text = lines ? lines.map((l) => l.text).join('\n') : raw;
    if (lines) {
      ref.speakers = speakerStats(lines);
      ref.speakersSource = 'speaker-lines';
    }
  }
  const rttm = firstExisting(refDirs, [`${name}.ref.rttm`, 'ref.rttm']);
  if (rttm) {
    ref.rttm = parseRttm(readFileSync(rttm, 'utf8'));
    ref.speakers = speakerStats(ref.rttm);
    ref.speakersSource = 'rttm';
  }
  return ref;
}

export type ProviderScore = {
  providerId: string;
  label: string;
  model: string;
  recording: string;
  channels: number;
  durationMs: number;
  ok: boolean;
  errors: string[];
  partials: number;
  finals: number;
  hypothesis: string;
  wer: WerResult | null;
  keyterms: KeytermResult | null;
  speakers: SpeakerStats;
  refSpeakers: SpeakerStats | null;
  refSpeakersSource: Reference['speakersSource'];
  speakerAgreement: SpeakerAgreement | null;
  latency: LatencySummary;
  /** False when the run was not paced at 1x, so latency numbers are meaningless. */
  latencyValid: boolean;
  maxLateMs: number | null;
  costPerHour: { low: number; high: number };
  pricingNote: string;
  languages: string[];
};

/** Final segments in time order across channels. */
function orderedFinals(events: EventLine[]): SttSegment[] {
  return events
    .filter((e) => e.type === 'final')
    .map((e) => e.seg)
    .sort((a, b) => a.startMs - b.startMs || a.channel - b.channel);
}

export function estimateCostPerHour(meta: MetaLine): { low: number; high: number } {
  const p = meta.provider;
  const one = p.usdPerHourPerStream;
  if (meta.channels === 1) return { low: one, high: one };
  if (!p.nativeMultichannel || p.twoChannelBilling === 'per-channel') return { low: one * 2, high: one * 2 };
  if (p.twoChannelBilling === 'per-session') return { low: one, high: one };
  return { low: one, high: one * 2 };
}

export function scoreLog(logText: string, reference?: Reference): ProviderScore | null {
  const lines = parseLog(logText);
  const meta = lines.find((l): l is MetaLine => l.type === 'meta');
  if (!meta) return null;
  const end = lines.find((l): l is EndLine => l.type === 'end');
  const events = lines.filter((l): l is EventLine => l.type === 'partial' || l.type === 'final');
  const errors = lines.flatMap((l) => (l.type === 'error' ? [l.message] : []));
  const ref = reference ?? loadReference(meta.recording, meta.refDirs);
  const finals = orderedFinals(events);
  const hypothesis = finals.map((s) => s.text).join('\n');
  const words = speakerWords(finals);

  return {
    providerId: meta.provider.id,
    label: meta.provider.label,
    model: meta.provider.model,
    recording: meta.recording,
    channels: meta.channels,
    durationMs: meta.durationMs,
    ok: end?.ok ?? false,
    errors,
    partials: events.filter((e) => e.type === 'partial').length,
    finals: finals.length,
    hypothesis,
    wer: ref.text !== null ? wordErrorRate(ref.text, hypothesis) : null,
    keyterms: meta.keyterms.length > 0 ? keytermRecall(meta.keyterms, hypothesis, ref.text) : null,
    speakers: speakerStats(words.map((w) => ({ speaker: w.speakerKey }))),
    refSpeakers: ref.speakers,
    refSpeakersSource: ref.speakersSource,
    speakerAgreement: ref.rttm ? speakerAgreement(words, ref.rttm) : null,
    latency: summarizeLatency(
      events.map((e) => ({
        kind: e.type,
        channel: e.seg.channel,
        audioSentMs: e.audioSentMs,
        startMs: e.seg.startMs,
        endMs: e.seg.endMs,
        hasText: e.seg.text.trim().length > 0,
        timed: e.seg.words.length > 0,
      })),
    ),
    latencyValid: meta.speed === 1,
    maxLateMs: end?.pace?.maxLateMs ?? null,
    costPerHour: estimateCostPerHour(meta),
    pricingNote: meta.provider.pricingNote,
    languages: [...new Set(finals.map((s) => s.language))],
  };
}

const pct = (v: number | null | undefined) => (v === null || v === undefined ? '–' : `${(v * 100).toFixed(1)}%`);
const ms = (v: number | null) => (v === null ? '–' : `${Math.round(v)}`);
const dist = (d: Distribution) => (d.n === 0 ? '–' : `${ms(d.median)} / ${ms(d.p95)}`);
const usd = (c: { low: number; high: number }) =>
  c.low === c.high ? `$${c.low.toFixed(2)}` : `$${c.low.toFixed(2)}–$${c.high.toFixed(2)}`;
const vsRef = (hyp: number, ref: number | undefined) => (ref === undefined ? `${hyp}` : `${hyp} (ref ${ref})`);

export function renderReport(scores: ProviderScore[], runName: string): string {
  const out: string[] = [];
  out.push(`# STT bake-off report — ${runName}`, '');
  out.push(`Generated ${new Date().toISOString()}.`, '');
  if (scores.length === 0) {
    out.push('No provider logs found in this run.', '');
    return out.join('\n');
  }
  out.push(
    'How to read the columns:',
    '',
    '- **WER**: word error rate against the reference transcript (lower is better). "–" means no `<name>.ref.txt`.',
    '- **Key terms**: of the times the listed terms are spoken in the reference, the share the provider wrote correctly.',
    '- **Speakers / Switches**: distinct speaker labels the provider produced and how many times the label changed, against the reference when one exists. More switches than the reference means unstable labels.',
    '- **Speaker match**: share of words attributed to the right person (needs `<name>.ref.rttm`).',
    '- **First text / Final / Lag**: milliseconds, median / 95th percentile. First text = from the start of an utterance until any of its text arrives. Final = from the end of an utterance until its text stops changing. Lag = how far the newest word on screen trails the audio.',
    '- **Cost/h**: list price for this configuration (speaker separation and key terms on), for the number of channels in the recording.',
    '',
  );

  const recordings = [...new Set(scores.map((s) => s.recording))];
  for (const rec of recordings) {
    const rows = scores.filter((s) => s.recording === rec);
    const first = rows[0]!;
    out.push(`## ${rec}`, '');
    out.push(`${(first.durationMs / 1000).toFixed(1)} s of audio, ${first.channels} channel(s).`, '');
    out.push('| Provider | Status | WER | Key terms | Speakers | Switches | Speaker match | First text ms | Final ms | Lag ms | Cost/h |');
    out.push('|---|---|---|---|---|---|---|---|---|---|---|');
    for (const s of rows) {
      const status = s.ok ? (s.errors.length ? `ok, ${s.errors.length} warning(s)` : 'ok') : '**failed**';
      const lat = (d: Distribution) => (s.latencyValid ? dist(d) : 'n/a');
      out.push(
        `| ${s.label} | ${status} | ${pct(s.wer?.wer)} | ${pct(s.keyterms?.recall)} | ` +
          `${vsRef(s.speakers.speakers, s.refSpeakers?.speakers)} | ${vsRef(s.speakers.switches, s.refSpeakers?.switches)} | ` +
          `${pct(s.speakerAgreement?.accuracy)} | ${lat(s.latency.firstPartialMs)} | ${lat(s.latency.finalMs)} | ` +
          `${lat(s.latency.partialLagMs)} | ${usd(s.costPerHour)} |`,
      );
    }
    out.push('');
    for (const s of rows) {
      out.push(`### ${s.label} — ${rec}`, '');
      out.push(`- Model \`${s.model}\`; ${s.partials} partial and ${s.finals} final events; languages reported: ${s.languages.join(', ') || '–'}.`);
      if (s.wer) {
        out.push(
          `- WER ${pct(s.wer.wer)}: ${s.wer.substitutions} substituted, ${s.wer.deletions} missed, ${s.wer.insertions} extra, of ${s.wer.refWords} reference words.`,
        );
      }
      if (s.refSpeakers) out.push(`- Speaker reference from ${s.refSpeakersSource === 'rttm' ? 'RTTM' : 'speaker-per-line transcript'}.`);
      if (!s.latencyValid) out.push('- Latency not reported: the run was not paced at 1x.');
      else if (s.maxLateMs !== null && s.maxLateMs > 100) {
        out.push(`- Warning: the sender fell up to ${Math.round(s.maxLateMs)} ms behind schedule; latency numbers may be inflated.`);
      }
      out.push(`- Cost basis: ${s.pricingNote}.`);
      for (const e of s.errors.slice(0, 5)) out.push(`- Error: ${e}`);
      if (s.errors.length > 5) out.push(`- … and ${s.errors.length - 5} more errors (see the log).`);
      if (s.keyterms && s.keyterms.terms.length > 0) {
        out.push('', '| Key term | In reference | Written by provider |', '|---|---|---|');
        for (const t of s.keyterms.terms) out.push(`| ${t.term} | ${t.inReference ?? '–'} | ${t.inHypothesis} |`);
      }
      out.push('');
    }
  }
  return out.join('\n');
}

/** Scores every `<recording>/<provider>.jsonl` under a run directory. */
export function scoreRun(runDir: string): ProviderScore[] {
  const scores: ProviderScore[] = [];
  for (const rec of readdirSync(runDir).sort()) {
    const recDir = join(runDir, rec);
    if (!statSync(recDir).isDirectory()) continue;
    for (const file of readdirSync(recDir).sort()) {
      if (!file.endsWith('.jsonl') || file.endsWith('.raw.jsonl')) continue;
      const score = scoreLog(readFileSync(join(recDir, file), 'utf8'));
      if (!score) continue;
      scores.push(score);
      writeFileSync(join(recDir, `${score.providerId}.hyp.txt`), score.hypothesis + '\n');
    }
  }
  return scores;
}

export function writeReport(runDir: string, runName: string): { path: string; scores: ProviderScore[] } {
  const scores = scoreRun(runDir);
  const path = join(runDir, 'report.md');
  writeFileSync(path, renderReport(scores, runName));
  return { path, scores };
}
