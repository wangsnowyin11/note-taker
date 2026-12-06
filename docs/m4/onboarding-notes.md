# M4-A: guided setup and input checks

Branch `claude/m4a-onboarding-958997`, on top of `main` at `0a81bec`. Written 2026-11-29 to 2026-12-01.
Everything here is in `apps/desktop`; the audio helper was not changed.

## 1. What was built

| Piece | Where |
|---|---|
| Setup status, the one description of "what is ready" | `src/main/setup/status.ts` (`buildSetupStatus`), types in `src/shared/setup.ts` |
| Setup service: status inputs, onboarding progress, capture test, key check, sound check | `src/main/setup/` |
| Progress and what was proven, between runs | `setup-state.json` in the data directory (`src/main/setup/stateFile.ts`) |
| Input levels and the silent-input hint | `src/main/audio/levels.ts` (a wrapper around the pipeline factory; the pipeline is untouched) |
| Speech-key check | `src/main/stt/verify.ts`, one `verifyConnector` hook per entry of `src/main/stt/registry.ts` |
| OS-specific parts | `src/main/platform/` (`permissions`, `sound`, `claudeBinary`, `shellCommand`) |
| Guided setup, a page of the full window | `src/renderer/src/components/onboarding/`, state in `state/onboarding.ts` |
| Setup summary in Settings, level meter, hint | `components/SetupSummary.tsx`, `components/LevelMeter.tsx` |

Commands added: `setup.getStatus`, `setup.setProgress`, `setup.testCapture`, `setup.verifySpeech`,
`setup.soundCheck`, `setup.copySignInCommand`, `audio.getState`. Events added on the ui channel:
`audio.levels`, `audio.hint`, `setup.changed`. Menu action added: `open-onboarding`.

### The flow

1. **Welcome**: what the app does and the privacy statement of PRD 7 in five plain sentences.
2. **Languages**: "My language" (Simplified Chinese by default) and the meeting language.
3. **Microphone and sound**: why each is needed, the state the system reports, and a test per
   line. A test starts the same audio source a session uses, which is what makes macOS ask, and
   reports what arrived. The system-audio test plays a short tone and listens for it. A refusal
   shows the exact pane and a button that opens it (the existing privacy-pane command).
4. **Speech service**: choose one, paste its key ("Save and check" makes one real connection), or
   "Try without an account" (the mock, labelled as sample text everywhere it shows).
5. **Claude**: which connection is selected and its status. An unchecked connection is checked
   once with the existing one-word test request. Not signed in: the one-time command for the
   bundled executable, a Copy button and "Check again". The app never runs the command and has
   no field for a password or token. API key: a write-only field and a test.
6. **Sound check**: a real session titled "Sound check" (scenario Online) while an English
   sentence, spoken by the system voice, plays through the speakers. The step shows the levels,
   the captions as they arrive and a "Translate into ..." button. The session stops by itself; its
   meeting is deleted when the step is left, and it gets no meeting notes.
7. **Ready**: what is proven, what runs on a stand-in, what is missing (with the way to each),
   and "Start a meeting now".

Rules it keeps:

- **It never blocks.** Setup is a page like Settings: the top bar and the Start button stay.
  Every step can be skipped ("Skip for now" until the step's own job is done, "Continue" after).
- **It opens by itself once**: when it was never finished or closed and no live meeting is
  saved. A user who has meetings from before this version is a returning user and sees nothing.
  It can be reopened from the app menu ("Set Up Note Taker…"), from Settings ("Set up again", and
  each line of the summary), from a failed Start ("Check setup" in the error banner, at the step
  that fixes that error) and from the silent-input hint.
- **It shows what was observed.** Every badge comes from `buildSetupStatus`. A test that passes
  changes a badge only through the status the main process recomputes.

### What "ready" means per item

| Item | Ready | Not checked | Not set up | Needs attention |
|---|---|---|---|---|
| Audio capture | the helper is on disk | | | the helper is missing |
| Microphone | the system reports "granted" | the system cannot say | not asked yet | denied or restricted |
| System audio | **sound was actually captured** (a test, the sound check, or any session) | reported "granted" or unknown, never captured | not asked yet | reported denied |
| Speech service | the service accepted the stored key | a key is stored, unchecked, or the service was unreachable | no key | the service refused the key |
| Claude | a request worked in this run, or the last one did | not tried | not signed in, or no API key | any other error |

Two stand-ins have their own state, "Stand-in": the mock speech service, and (development runs
only) the fake Claude and a recording as audio input. A stand-in can start, but setup is never
"complete" with one.

`canStart` needs capture, a microphone that is not denied and a usable speech service. System
audio and Claude are not needed for a first caption.

## 2. Input levels and the silent-input hint

- The level monitor is one more frame listener on the session's audio source. It keeps a peak per
  channel and whether a channel ever carried anything but zeros. No audio leaves it.
- `audio.levels` is sent at most every 200 ms (five per second), driven by the frames: when
  capture stops, the events stop, and the meter disappears after 1.2 s without one.
- The meter is a fixed-size pair of bars (microphone above, this Mac's sound below) to the left
  of the listening indicator in the bottom bar, and in the overlay's bar. A channel that has
  delivered only zeros has a hollow track. The scale is in decibels (-60 dBFS empty, 0 full).
- The hint is decided 10 s after the first frame, from what was heard since Start:

  | Hint | Condition | What it says |
  |---|---|---|
  | `system-audio-zeros` | Online or Hybrid, system audio only zeros | nothing is playing, or the permission is missing (the two look the same); how to allow it; or choose "In room" |
  | `mic-zeros` | the microphone only zeros | muted or wrong input device, or no permission |
  | `no-sound` | samples arrive, nothing above about -40 dBFS on any channel | check the meeting type and the input device |

  It can only get milder and then go away; it never comes back in the middle of a meeting.
- Where it shows: in the notice strip of the side region (the full text on a wide window, a few
  words plus the tooltip on a narrow one, where that strip is one fixed row), and as a badge in
  the overlay's bar. It is never in the caption column and never over it; the e2e check measures
  that the first caption does not move when it appears.

## 3. Checking a speech key: what each adapter can do cheaply

The check is the adapter's own `connect` with one channel, no key terms and no audio, then a
clean close. `connect` already resolves only when the service has accepted the request.

| Provider | What proves the key | Cost | Run against the live service |
|---|---|---|---|
| Deepgram | the WebSocket handshake (HTTP 401 / 403 on a bad key) | none: billed by audio, none is sent | **refusal yes** (a made-up key: "did not accept this key" in 0.3 s, 2026-12-01); acceptance no, no real key was entered |
| Speechmatics | the handshake, then `RecognitionStarted` (so the start message is checked too) | none | no |
| Soniox | no refusal message within 0.8 s of the start message | none | no; "accepted" is inferred from the absence of a refusal, weaker than the others |
| AssemblyAI | the session's `Begin` | a second or two of billed connection time; `Terminate` is sent | no |
| Mock | nothing to check | | |

A refusal is remembered (the item needs attention) until the key is replaced. An unreachable
service is shown but not remembered: it says nothing about the key.

## 4. Permission behaviour observed on this Mac (macOS 26, Apple silicon)

Observed for real, in the dev app started with `npm run dev:app` (its own responsible app):

- **Both permissions were already granted** to the dev Electron app, and a fresh `npm ci` in a
  new worktree kept them: the Electron binary is the same, so macOS sees the same app.
- **Microphone state** from Electron's `systemPreferences.getMediaAccessStatus('microphone')`:
  `granted`. Reading it shows no prompt.
- **System-audio state** from `audio-helper check-permissions`, run as a child of the app (the
  private TCC preflight of the M0 findings): `granted`. It takes a few milliseconds.
- **Capture test, system audio**: the tone was played with `afplay` and captured; the test
  ended 1.1 s after the click. The helper excludes only its own process from the tap, so sound
  played by the app or by `afplay` is captured.
- **Sound check**: the sentence was synthesized with `say -v Samantha` (308 KB, about 7 s),
  played and captured (system audio peak -3 dBFS, microphone -22 dBFS through the speakers);
  first caption (mock) 3.6 s after the click; the session stopped by itself after 12.8 s.
  Translating the caption through the real Claude subscription: first Chinese text after 0.7 s.
- **Claude**: the subscription test from the Claude step answered in 2.9 s (first request of the run).
- **A silent Mac**: an Online session with nothing playing showed `system-audio-zeros` 10.3 s
  after Start; playing a tone removed the hint. So on a silent Mac the hint appears although the
  permission is fine, which is why its text names both causes.

**Not observed, tested with fakes only** (I may not answer or reset macOS prompts):

- Undetermined: the prompts, the capture test waiting for an answer (it gives the microphone
  prompt 60 s and keeps repeating the tone for 30 s while the system-audio prompt may be open).
- Denied microphone (helper exit code 10) and denied system audio (exit code 11).
- The M0 gap still applies: a system-audio denial is reported by the helper at its next start,
  not during the run. The capture test starts a new helper each time, so "Test" after "Don't
  Allow" should report the denial, and until then the test reports "the tone was played, but no
  sound arrived" with the way to the pane. This is the expected behaviour, not an observed one.
- Whether the tap still delivers sound when the output volume is zero or muted. If it does not,
  a muted Mac would fail the test with the permission granted; the result text mentions the
  sound output for that reason.
- The "not signed in" card of the Claude step in the running app (this Mac is signed in).

## 5. Time from install to first caption (target: under 2 minutes)

Measured:

- **Mock path, by script**: launch to first live caption through all seven steps, including a
  capture test, the sound check and a translation: **12.0 s** (e2e, a recording as audio input).
- The fixed waits inside that, measured in the real app: capture test 1.1 s, Claude check 2.9 s,
  sound check 12.8 s, first caption after Start 3.0 s.

Estimated for a person (not measured: no first-time user was timed):

| Step | Mock path | Real path, key at hand, already signed in to Claude |
|---|---|---|
| Open the app, read Welcome | 20 s | 20 s |
| Languages | 5 s | 5 s |
| Two macOS prompts and the test | 15 s | 15 s |
| Speech service | 5 s (one click) | 25 s (paste, check) |
| Claude | 5 s (skip or wait for the check) | 5 s |
| Sound check | 15 s | 15 s |
| Ready, Start, first caption | 8 s | 8 s |
| **Total** | **about 1 min 15 s** | **about 1 min 35 s** |

Both are inside the target. What is outside it, and not part of the app:

- **Creating a speech-service account and key**: several minutes on the provider's site. The
  mock path exists so that the first caption does not wait for it.
- **The one-time Claude sign-in** in Terminal and the browser: about a minute. Captions do not
  need it, so it does not delay the first caption; translation does.
- Skipping the sound check saves 15 s; every step can be skipped.

## 6. Windows equivalents

Everything OS-specific is behind `src/main/platform`; `generic.ts` returns "unknown" / no-op for
each until a `win32.ts` exists. None of the following was tried.

| Step | macOS (built) | Windows counterpart |
|---|---|---|
| Read the microphone permission | `systemPreferences.getMediaAccessStatus('microphone')` | the same Electron call works on Windows (Settings > Privacy & security > Microphone); returns granted / denied |
| Ask for the microphone | starting capture (the helper calls `AVCaptureDevice.requestAccess`) | no per-app prompt for desktop apps: capture just works unless the global or desktop-apps switch is off |
| Read the system-audio permission | helper `check-permissions` (private TCC preflight); a hint only | none exists: WASAPI loopback needs no permission. `permissions.systemAudio()` returns `not-needed`, and the item is ready without a test |
| Prove system audio works | play a tone (`afplay`), capture it | still worth doing (wrong output device, exclusive-mode apps): play the tone with `System.Media.SoundPlayer` or the helper itself |
| Open the settings page | `x-apple.systempreferences:...Privacy_Microphone` / `Privacy_ScreenCapture` | `ms-settings:privacy-microphone`; no page for system audio |
| Speak the sample | `say -v Samantha -o file --data-format=LEI16@22050` | `System.Speech.Synthesis.SpeechSynthesizer.SetOutputToWaveFile` through PowerShell, or SAPI `SpVoice` with an `SpFileStream` |
| Play a sound | `afplay` | `System.Media.SoundPlayer.PlaySync()` through PowerShell, or Media Foundation in the helper |
| Claude sign-in command | `'<app>/…/claude-agent-sdk-darwin-arm64/claude' auth login`, POSIX quoting | `& "<app>\…\claude-agent-sdk-win32-x64\claude.exe" auth login` for PowerShell: `shellCommand` needs a Windows version |
| Silent input signature | system audio all zeros = nothing playing or no permission | loopback delivers nothing while nothing plays (the helper fills silence), so the hint can only mean "nothing is playing" or "wrong output device"; its text needs a Windows variant |
| Capture helper present | `native/audio-helper` binary | the Windows helper, same protocol (M0 findings) |

## 7. Development switches

| Variable | Meaning |
|---|---|
| `NOTE_TAKER_ONBOARDING=off` | Never open guided setup by itself. The e2e runner sets it for every check that is not about setup. |
| `NOTE_TAKER_SILENCE_HINT_MS` | Dev runs only: the silence time before the hint, instead of 10 000. |

With `NOTE_TAKER_AUDIO_FILE` set, setup knows that audio is a recording: it claims no permission,
plays nothing through the speakers, and records no "system audio works" proof.

## 8. For the merge

- `Platform` gained `permissions`, `sound`, `claudeBinary`, `shellCommand`. A test that builds a
  whole `Platform` by hand needs them (`test/livePipeline.test.ts` shows the four lines).
- `NoteTakerApi` gained the groups `setup` and `audio`. A hand-written fake checked with
  `satisfies NoteTakerApi` needs `...fakeSetupApi()` from
  `src/renderer/src/components/onboarding/testSupport.ts`. A fake that is cast instead still
  mounts `App`: the two hooks tolerate the groups being absent.
- `test/ipcContract.test.ts` pins the command, event, menu and API lists: seven commands, three ui
  events, one menu action, two API groups were added there.
- `createCommandHandlers` takes an optional `setup`; without it the setup commands reject.
- `src/main/index.ts`: the pipeline factory is wrapped (`withLevelMonitor`), and
  `afterMeeting.sessionChanged` is skipped for a sound-check session.
- e2e: `launchApp` now sets `NOTE_TAKER_ONBOARDING: 'off'` by default. A new check that launches
  on a fresh data directory without it would find setup open.

## 9. Open risks and follow-ups

1. **Denied and undetermined paths are untested on a real Mac** (section 4). Worth one manual pass
   on a Mac, or a user account, where the app was never allowed.
2. **A silent Mac triggers the system-audio hint** after 10 s in every Online meeting that starts
   quietly. The text covers it, but it may be shown often. An option: skip the hint while setup
   holds a recent "sound was captured" proof and the system reports the permission as granted.
3. **Packaging**: the sign-in command needs the Claude Code executable outside the app archive
   (`asarUnpack`); the lookup already expects `app.asar.unpacked`. Until packaging does that, a
   packaged app falls back to the plain command `claude auth login`.
4. **Soniox key check** is an inference (no refusal within 0.8 s); three of four providers were
   never run against their live service, here or before.
5. **The sound check with a real speech service was not run** (no key was entered): through the
   speakers the microphone hears the sample too, so a "Me" turn with the same words may appear
   next to the remote speaker's. The step shows all turns of the check.
6. **Key points in the background**: with that setting on, the sound-check session can trigger
   one summary request before its meeting is deleted.
7. Settings > Claude still has its older, generic sign-in sentence ("install Claude Code ...").
   The exact command is in the Claude step of setup; the Settings text was left as it is (not
   this workstream's section).
8. English only: all setup text is in English, for a reader whose language is Chinese. Localizing
   the setup screens would matter more here than anywhere else in the app.

## 10. After merging main (workstreams B and C), 2026-12-01

- Merged `main` at `47df229` into this branch, keeping both sides everywhere. This workstream
  adds no migration, so the migration order on main is untouched.
- The last step of setup mentions the glossary as something optional for later, with a link that
  finishes setup and opens Settings. It is not a step.
- Keyboard: setup has no shortcuts of its own. The caption-list keys of workstream C live in the
  caption list, which is not mounted while setup shows. The global hotkey that explains the latest
  sentence goes to the live view, which leaves setup and ends a running sound check cleanly.
- Settings: the Setup summary is the first section, above Language; Glossary keeps its place.
- e2e: every launch of the runner goes through `launchApp`, whose common environment sets
  `NOTE_TAKER_ONBOARDING=off`, so setup never opens by itself in a check that is not about it,
  whatever data directory that check uses. The setup checks switch it back on and use their own
  data directory (`first-run-data`), so nothing they do reaches the directory the other checks
  share, and each of them closes or leaves setup before it ends.

## 11. Fixes from the M4 test pass, 2026-12-05

Written by the master session, which finished this work after the onboarding session stopped.

- **Flow.** Four screens to a first caption: welcome and languages, speech service, sound, ready. Translation and summaries (Claude) is offered after the first caption, not before it.
- **M4-D-02.** The speech screen recommends one service (Deepgram), links to its sign-up and pricing pages, and explains an API key in one sentence. Other services are folded away. No model names are shown.
- **M4-D-03.** With no account, the sound test captions the sentence it plays. Nothing claims live captioning works.
- **M4-D-06.** Start with no key says a key is needed and leads to the speech screen.
- **M4-D-09.** The microphone test asks for a few words and passes only on a voice above the room's noise. Padded silence before the device delivers and the first 0.3 s of the device are left out of the noise floor. A pass needs 0.3 s of sound within a second, at least about -30 dBFS and four times the floor, so a click, a cough or a few key presses do not pass. The log line of a capture test records the floor and the loudest frame.
- **Not checked on a real microphone** after the stricter thresholds: they come from unit tests with synthetic levels. If a quiet speaker fails the test, the log line shows which bar they missed.
