import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadRecording, resolveRecordings } from './audio/wav.ts';
import { DEFAULT_PROVIDER_IDS, PROVIDERS, findProvider } from './providers/registry.ts';
import { runProvider } from './run.ts';
import { writeReport } from './report.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RESULTS = join(ROOT, 'results');

const USAGE = `Usage:
  bakeoff run --audio <wav or dir> [--providers a,b] [--keyterms file] [--language en]
              [--out dir] [--no-raw] [--mock-log file]
  bakeoff report [--run dir]
  bakeoff providers

Providers: ${PROVIDERS.map((p) => p.info.id).join(', ')}
Keys are read from scripts/bakeoff/.env (see .env.example). A provider without a key is skipped.`;

function loadEnv(): void {
  const path = join(ROOT, '.env');
  if (existsSync(path)) process.loadEnvFile(path);
}

/** One term per line; blank lines and lines starting with # are ignored. */
export function readKeyterms(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

function latestRun(): string | null {
  if (!existsSync(RESULTS)) return null;
  const runs = readdirSync(RESULTS)
    .filter((d) => statSync(join(RESULTS, d)).isDirectory())
    .sort();
  const last = runs[runs.length - 1];
  return last ? join(RESULTS, last) : null;
}

async function cmdRun(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      audio: { type: 'string' },
      providers: { type: 'string' },
      keyterms: { type: 'string' },
      language: { type: 'string', default: 'en' },
      out: { type: 'string' },
      'no-raw': { type: 'boolean', default: false },
      'mock-log': { type: 'string' },
    },
  });
  if (!values.audio) {
    console.error('bakeoff run: --audio is required\n\n' + USAGE);
    return 2;
  }
  loadEnv();
  const ids = values.providers ? values.providers.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_PROVIDER_IDS;
  const unknown = ids.filter((id) => !findProvider(id));
  if (unknown.length > 0) {
    console.error(`Unknown provider(s): ${unknown.join(', ')}. Known: ${PROVIDERS.map((p) => p.info.id).join(', ')}`);
    return 2;
  }
  const keyterms = values.keyterms ? readKeyterms(values.keyterms) : [];
  const recordings = resolveRecordings(values.audio).map(loadRecording);
  const runDir = resolve(values.out ?? join(RESULTS, new Date().toISOString().replace(/[:.]/g, '-')));

  // Decide up front who runs, so missing keys are reported once and clearly.
  const active: { id: string; key: string }[] = [];
  for (const id of ids) {
    const envVar = findProvider(id)!.info.envVar;
    const key = envVar ? (process.env[envVar] ?? '').trim() : '';
    if (envVar && !key) console.log(`skip  ${id}: ${envVar} is not set in scripts/bakeoff/.env`);
    else active.push({ id, key });
  }
  if (active.length === 0) {
    console.log('\nNo provider has a key, so nothing was run. Add keys to scripts/bakeoff/.env, or try `--providers mock`.');
    return 0;
  }

  console.log(`\nRun directory: ${runDir}`);
  let failures = 0;
  for (const rec of recordings) {
    const secs = (rec.durationMs / 1000).toFixed(1);
    console.log(`\n${rec.name}: ${secs} s, ${rec.channels.length} channel(s), streaming in real time to ${active.length} provider(s)`);
    // Providers run at the same time: each gets its own connection and its own pacer.
    const outcomes = await Promise.all(
      active.map(async ({ id, key }) => {
        const provider = findProvider(id)!.create(key, { mockLog: values['mock-log'] });
        const outcome = await runProvider({
          provider,
          recording: rec,
          outDir: join(runDir, rec.name),
          language: values.language!,
          keyterms,
          rawLog: !values['no-raw'],
        });
        return { id, outcome };
      }),
    );
    for (const { id, outcome } of outcomes) {
      if (!outcome.ok) failures++;
      const status = outcome.ok ? 'ok  ' : 'FAIL';
      console.log(`${status}  ${id}: ${outcome.finals} final, ${outcome.partials} partial event(s)` + (outcome.errors.length ? `, ${outcome.errors.length} error(s)` : ''));
      for (const e of outcome.errors.slice(0, 3)) console.log(`        ${e}`);
    }
  }
  console.log(`\nNext: npm run bakeoff -- report --run ${runDir}`);
  return failures > 0 ? 1 : 0;
}

function cmdReport(argv: string[]): number {
  const { values } = parseArgs({ args: argv, options: { run: { type: 'string' } } });
  const runDir = values.run ? resolve(values.run) : latestRun();
  if (!runDir || !existsSync(runDir)) {
    console.error('bakeoff report: no run found. Run `bakeoff run` first, or pass --run <dir>.');
    return 2;
  }
  const { path, scores } = writeReport(runDir, basename(runDir));
  console.log(`Scored ${scores.length} provider log(s). Report: ${path}`);
  return 0;
}

function cmdProviders(): number {
  loadEnv();
  for (const p of PROVIDERS) {
    const { id, envVar, label, usdPerHourPerStream } = p.info;
    const key = envVar === null ? 'no key needed' : process.env[envVar]?.trim() ? `${envVar} set` : `${envVar} missing`;
    console.log(`${id.padEnd(13)} ${label.padEnd(30)} $${usdPerHourPerStream.toFixed(2)}/h per stream   ${key}`);
  }
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'run':
      return cmdRun(rest);
    case 'report':
      return cmdReport(rest);
    case 'providers':
      return cmdProviders();
    default:
      console.log(USAGE);
      return cmd === undefined || cmd === 'help' || cmd === '--help' ? 0 : 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    },
  );
}
