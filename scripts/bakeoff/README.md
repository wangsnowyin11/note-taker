# STT bake-off (M0)

Streams the same recordings to each candidate speech-to-text provider in real time and reports accuracy, key-term recall, speaker-label stability, delay and cost, so the provider for the app can be chosen on evidence.

Background and sources for every provider claim: [docs/m0/stt-provider-research.md](../../docs/m0/stt-provider-research.md).

> **Status:** the harness, the five adapters and the tests are complete, but **no adapter has been run against a live provider yet** (no API keys were available). The adapters follow the providers' documentation as of 2026-11-26 and are tested against local fake servers. Expect to fix small protocol details on the first live run; the raw log (below) is there for that.

## Setup

Needs Node 22.18 or newer (TypeScript runs directly, no build step).

```bash
cd scripts/bakeoff
```

```bash
npm install
```

```bash
cp .env.example .env
```

Then put the keys you have into `.env`. It is git-ignored; never commit it. A provider without a key is skipped with a message.

## Getting a key

Sign-up is yours to do; each takes a few minutes and the free allowance is far more than a bake-off needs (one hour of two-channel audio costs under $2 on the most expensive provider).

| Provider | Variable | Where | Free allowance |
|---|---|---|---|
| Deepgram | `DEEPGRAM_API_KEY` | <https://console.deepgram.com> → Settings → API Keys → Create a New API Key. Shown once. | $200 credit, no card |
| Speechmatics | `SPEECHMATICS_API_KEY` | <https://portal.speechmatics.com/settings/api-keys/> → Create new key. Shown once. | $100 credit, no card |
| AssemblyAI | `ASSEMBLYAI_API_KEY` | <https://www.assemblyai.com/dashboard> — the key is on the dashboard home. | $50 credit, no card |
| Soniox | `SONIOX_API_KEY` | <https://console.soniox.com> → your project → API Keys. Keys belong to a project and its region. | none found; about $0.12 per hour |
| ElevenLabs | `ELEVENLABS_API_KEY` | <https://elevenlabs.io/app/settings/api-keys> → Create API Key (location not verified against the docs). | not confirmed |

Before sending real meetings, set the privacy options that are account-level rather than per request:

- **Deepgram**: nothing to do. The harness sends `mip_opt_out=true`, which stops Deepgram keeping the audio.
- **AssemblyAI**: opting out of model training needs a paid plan (Dashboard → Settings → Data controls). On a free account, use the EU endpoint instead, which is excluded from training: set `ASSEMBLYAI_STREAMING_URL=wss://streaming.eu.assemblyai.com/v3/ws` in `.env`.
- **Speechmatics**: leave the "Model training" discount setting off (it is off by default).
- **Soniox**: real-time audio is not stored or used for training.
- **ElevenLabs**: retention terms were not confirmed. Check them, or use non-sensitive audio.

## Recordings

Put recordings in the repository's `fixtures/audio/` folder. Everything there is git-ignored.

Audio must be **16 kHz, mono, 16-bit PCM WAV**. To convert anything else:

```bash
ffmpeg -i input.m4a -ac 1 -ar 16000 -c:a pcm_s16le fixtures/audio/standup/ch0.wav
```

One folder per recording:

```
fixtures/audio/
  standup/                  two channels (online / hybrid meeting)
    ch0.wav                 your microphone
    ch1.wav                 system audio (the other participants)
    standup.ref.txt         optional reference transcript
    standup.ref.rttm        optional speaker reference
  in-room/                  one channel (in-room meeting)
    ch0.wav
    in-room.ref.txt
  quick-test.wav            a single file also works; its references sit beside it
  quick-test.ref.txt
```

These are the same `ch0.wav` / `ch1.wav` files the audio helper writes, so its captures can be dropped in as they are. If the two files differ in length the shorter is padded with silence.

### Reference files (all optional)

Without references the report still gives delay, speaker counts and cost; with them it adds accuracy.

**`<name>.ref.txt`** — what was actually said. Either plain text:

```
Good morning everyone, let us review the Kubernetes migration.
Sure. The rollout is on track for Friday.
```

or one line per turn with the speaker's name, which also gives a speaker reference:

```
Alex: Good morning everyone, let us review the Kubernetes migration.
Priya: Sure. The rollout is on track for Friday.
Alex: Great, thanks Priya.
```

Every line must have the `Name: ` prefix for the file to be read as speaker-per-line. Write words as spoken ("twenty five", not "25"): scoring ignores case and punctuation but does not convert numbers. For a two-channel recording, write one transcript covering both channels in the order things were said.

**`<name>.ref.rttm`** — who spoke when, standard RTTM, one line per stretch of speech (start and length in seconds):

```
SPEAKER standup 1 0.20 3.20 <NA> <NA> alex <NA> <NA>
SPEAKER standup 1 4.00 2.20 <NA> <NA> priya <NA> <NA>
```

When present it is used instead of the speaker-per-line names and adds the "speaker match" score.

**Key terms** — a text file, one name or piece of jargon per line (`#` starts a comment). The same list is sent to every provider as its custom vocabulary and then used to score key-term recall. Keep it to 20–50 terms of at most 6 words each so no provider's limit is hit.

```
# fixtures/audio/keyterms.txt
Kubernetes
Priya
Azure DevOps
```

## Run the bake-off

All commands are run from `scripts/bakeoff/`.

See which providers have a key:

```bash
npm run bakeoff -- providers
```

Try the whole flow with no key (replays a canned 9-second transcript against any recording):

```bash
npm run bakeoff -- run --audio ../../fixtures/audio/standup --providers mock
```

Run every provider that has a key on every recording:

```bash
npm run bakeoff -- run --audio ../../fixtures/audio --keyterms ../../fixtures/audio/keyterms.txt
```

Or one recording and chosen providers:

```bash
npm run bakeoff -- run --audio ../../fixtures/audio/standup --providers deepgram,soniox --keyterms ../../fixtures/audio/keyterms.txt
```

Audio is sent at real-time speed in 20 ms frames, so a 30-minute recording takes 30 minutes. Providers run side by side, each on its own connection, so adding providers does not add time. Recordings run one after another.

Options: `--language en` (default; any code, or `auto` for mixed languages), `--out <dir>` (default `results/<timestamp>/`), `--no-raw` (skip the raw log), `--mock-log <file>` (a different canned log for the mock).

Then build the report for the latest run:

```bash
npm run bakeoff -- report
```

or for a specific run: `npm run bakeoff -- report --run results/<timestamp>`. Reports can be rebuilt at any time, for example after adding a reference transcript; nothing is re-sent to the providers.

## Read the results

```
results/<timestamp>/
  report.md                       the comparison
  <recording>/
    <provider>.jsonl              every partial and final event, with wall-clock time
    <provider>.raw.jsonl          every message the provider sent, untouched
    <provider>.hyp.txt            the provider's final transcript, for reading
```

`results/` is git-ignored: it contains transcripts of your meetings.

`report.md` has one table per recording, one row per provider:

| Column | Meaning | Good |
|---|---|---|
| WER | Word error rate against `ref.txt` | lower |
| Key terms | Share of spoken key terms the provider wrote correctly | higher |
| Speakers | Distinct speaker labels produced (reference count in brackets) | equal to the reference |
| Switches | Times the speaker label changed (reference in brackets) | equal to the reference; many more means labels are unstable |
| Speaker match | Share of words given to the right person (needs RTTM) | higher |
| First text ms | From the start of an utterance until any of its text arrives, median / 95th percentile | lower |
| Final ms | From the end of an utterance until its text stops changing | lower |
| Lag ms | How far the newest word on screen trails the audio | lower |
| Cost/h | List price for this setup and channel count | lower |

Numbers do not capture everything. Also read the `.hyp.txt` files side by side for gist: whether you could have followed the meeting from that text.

Things to know when comparing:

- **Finals are cut differently.** Speechmatics finalizes a few words at a time; AssemblyAI and ElevenLabs finalize whole turns. "Final ms" is comparable (it is measured from the end of each final's last word), but "First text ms" favours providers with long utterances less than it seems; use "Lag ms" as the fairest view of live delay.
- **ElevenLabs** finals wait for speaker labels, so its "Final ms" includes that wait, and its partials may carry no word timings (then they are left out of "Lag ms").
- **Two-channel recordings** use one connection for Deepgram and Speechmatics and two for the others. Speaker labels are per channel, so "Speakers" counts channel-and-speaker pairs.
- **Delay depends on your network** and on settings chosen in each adapter (for example Speechmatics `max_delay: 2`, Deepgram `endpointing: 300`). They are set to sensible captioning values, not tuned per provider.

## If a provider fails

The run prints `FAIL` with the first errors and carries on with the others. Open `results/<run>/<recording>/<provider>.raw.jsonl` to see exactly what the provider sent. A 401 or 403 means the key is wrong or lacks permission. Adapters most likely to need a fix on first contact, with the open question for each, are listed in section 6 of the research doc.

## Tests

```bash
npm test
```

```bash
npm run typecheck
```

No network and no keys needed. Tests cover the WAV reader and pacer, word error rate, key-term recall, speaker counting, delay maths, each adapter's message parsing, each adapter's connection flow against a local fake server, and an end-to-end mock run and report. The audio used is a tone generated at test time; no audio is committed. The suite takes about 11 seconds because one test streams 9 seconds in real time.

## Layout

```
src/stt/types.ts        SttProvider / SttSegment contract (TECH_DESIGN 3.2); no imports, moves into the app unchanged
src/providers/          one adapter per provider, the per-channel wrapper, the mock, the registry
src/audio/              WAV reader and real-time pacer
src/metrics/            word error rate, key terms, speakers, delay
src/run.ts              streams one recording to one provider and writes the log
src/report.ts           scores logs and renders report.md
src/cli.ts              command line
```

To add a provider: implement `BaseProvider` in `src/providers/`, add it to `registry.ts`, and add its variable to `.env.example`.
