# M0 — Audio capture findings

Date: 2026-11-26 · Workstream A (audio spike) · Code: [native/audio-helper](../../native/audio-helper/README.md)

Test machine: MacBook Pro, macOS 26.7.3, Swift 6.3.3 (Command Line Tools, no Xcode), built-in
microphone and speakers.

## Summary

- Capturing microphone and system audio as two separate 16 kHz mono channels works, and so does
  echo cancellation for hybrid mode. All three modes were run and measured.
- System audio uses **Core Audio process taps**. ScreenCaptureKit was assessed on paper only.
- The biggest surprise is in the permission flow: macOS only shows the system-audio prompt if the
  **app that launched the helper** declares `NSAudioCaptureUsageDescription`. Otherwise the
  request is refused silently. The Electron app must declare it.
- Not tested: a real device change (only a simulated one), real meeting apps, Bluetooth headsets,
  someone talking over remote audio in hybrid mode, and the microphone-denied exit path.

## API choice

**Chosen: Core Audio process taps** (`CATapDescription`, `AudioHardwareCreateProcessTap`,
macOS 14.2+), wrapped in a private aggregate device with an IOProc.

| | Core Audio process tap | ScreenCaptureKit audio-only |
|---|---|---|
| Permission | "System Audio Recording Only" | "Screen & System Audio Recording", the screen-recording permission |
| What the user is told | the app wants to record audio from other apps | the app wants to record the screen and audio |
| Ongoing reminders | none seen during testing | macOS 15+ periodically asks the user to re-confirm screen-recording access |
| Excluding our own output | yes, by process | yes (`excludesCurrentProcessAudio`) |
| Minimum macOS | 14.2 | 13 for audio capture |
| Evidence | built and run in this spike | **not built or run**; assessed from Apple's documentation |

Reason for the choice: a note-taker should not ask for permission to record the screen. The tap
asks only for what it uses. The cost is the minimum version (14.4 in the design) and one piece of
missing public API, described under limitations. ScreenCaptureKit remains the fallback for macOS
13 to 14.1 if those versions ever need support; nothing here verifies it.

The tap is a global stereo tap that mixes every process except the helper itself.

## Permission flow

What a user sees, as observed on the test machine:

1. First start: a **Microphone** prompt. The helper waits for the answer.
2. Then, in `online` and `hybrid` modes, a **System Audio Recording** prompt when the tap starts.
   Capture is already running at that point; channel 1 is silent until the user allows it. After
   "Allow", system audio flowed in the same run without a restart.
3. Later starts: no prompts.

Findings that affect the product:

- **Permissions belong to the responsible app, not the helper.** When the helper was started from
  the Claude Code runtime, macOS attributed requests to that app. Its `Info.plist` has a
  microphone usage string but no `NSAudioCaptureUsageDescription`, and the system log showed
  `Refusing authorization request for service kTCCServiceAudioCapture ... without
  NSAudioCaptureUsageDescription key`. No prompt appeared and the tap delivered only zeros.
  **The Electron app must declare both `NSMicrophoneUsageDescription` and
  `NSAudioCaptureUsageDescription`** (for example through electron-builder's `extendInfo`).
- For the spike, the helper was packaged as its own app bundle (`tools/make-app.sh`) and started
  with `open`, which makes it its own responsible app. Both prompts then appeared under the name
  "audio-helper" and capture worked.
- **There is no public API to read the system-audio permission.** A tap without permission looks
  identical to a tap on a silent Mac. The helper reads the state with the private
  `TCCAccessPreflight` function, loaded at run time; if the symbol is missing it logs a warning
  and continues.
- The ad-hoc signed development bundle is a new app to macOS after every rebuild, so both prompts
  return. A properly signed app does not have this problem.

Error exits:

| Situation | Exit code | Tested |
|---|---|---|
| Microphone denied | 10, message naming the Settings pane | **no**; the permission was never denied during testing |
| System audio denied | 11, message naming the Settings pane | **no**, same reason |
| System audio cannot be requested (launching app lacks the usage string) | 11, message naming the app | yes |

One gap: after "Allow" on the system-audio prompt the helper is meant to log the grant and, after
"Don't Allow", to exit with code 11 straight away. Neither log line appeared in testing; the
in-process permission query appears to keep returning its first answer. A denial is therefore
only reported on the next start.

## Results by mode

Test signal: `say` speaking a 7-second sentence through the built-in speakers, 2.5 s after capture
start. The room was not controlled; an earlier hybrid run that picked up loud unrelated sound was
repeated. Recordings were 12 s. Format and loudness were
checked with `tools/check_wav.py`; every file was 16 kHz, mono, 16-bit.

| Mode | ch0 microphone | ch1 system audio | Result |
|---|---|---|---|
| `room` | RMS -39.6 dBFS, peak -19.3 | not written | pass (10 s run) |
| `online` | RMS -39.0 dBFS, peak -19.0 | RMS -21.5 dBFS, peak -2.6 | pass |
| `hybrid` | RMS -59.2 dBFS, peak -26.8 | RMS -29.6 dBFS, peak -10.6 | pass, see echo figures |

In `room` mode the microphone was picking up the speakers, which stands in for people in the
room.

**Echo cancellation (hybrid).** Measured with `tools/echo_check.py` on the same sentence:

| | `online` | `hybrid` |
|---|---|---|
| Microphone level while system audio plays | -36.5 dBFS | -59.1 dBFS |
| Microphone level while system audio is silent | -52.2 dBFS | -58.6 dBFS |
| Loudness correlation, microphone vs system audio | 0.88 | 0.00 |

In `online` mode the microphone clearly hears the speakers. In `hybrid` mode the speaker audio is
gone from the microphone channel, down to the noise floor. Apple's voice processing uses the
output device as its echo reference on its own; the helper does not have to feed it the tap.

Side effects of voice processing seen in the same runs:

- **Other audio is turned down.** System audio was captured about 8 dB quieter in `hybrid` than in
  `online` (-29.6 vs -21.5 dBFS), although the helper asks for the minimum ducking level. The user
  probably hears remote participants quieter too; this was measured on the captured channel, not
  by ear.
- Noise suppression and gain control are also active, so the microphone noise floor drops.
- The microphone format becomes 9 channels at 48 kHz. All nine carried the same signal; the helper
  uses the first.
- The tap's aggregate device gains an extra 6-channel input stream. The helper always reads the
  tap from the last stream.

**Stream mode.** `stream --mode room` was piped straight into `tools/decode_stream.py`, and
`stream --mode online` was captured to a file and decoded. Both decoded without errors: 12-byte
headers valid, every audio frame 640 bytes, zero timestamp steps other than 20 ms on either
channel, both channels non-silent, `started` and `stopped` events present. When the reader exits
early the helper stops with code 14.

**Idle tap.** The tap's IOProc is not called while nothing on the Mac is playing. The helper fills
those stretches with silent frames so channel 1 stays continuous.

## Device changes

Implemented:

- The helper listens for default input and output device changes and for `AVAudioEngine`
  configuration changes. Changes are debounced by 0.4 s.
- Input change: the microphone path is rebuilt. Output change: the tap and its aggregate device
  are rebuilt (the aggregate is clocked by the output device), and in `hybrid` mode the microphone
  path too.
- If a rebuild fails, for example because no input device exists for a moment, the helper stays
  alive, emits `capture-interrupted` and retries every second.
- The missing audio is replaced by silence and the timeline continues, so timestamps stay valid.

Tested: **only a simulated change.** `SIGUSR1` forces the same rebuild of both paths. In an
`online` stream the microphone was back after about 110 ms and system audio after about 20 ms,
timestamps stayed continuous, and `capture-restarted` events were emitted for both channels.

Not tested: actually connecting headphones or AirPods. In particular the listener wiring, a
Bluetooth headset switching the microphone to a low sample rate, and voice processing with a
Bluetooth output have not been exercised.

## Known limitations

- **Private API.** `TCCAccessPreflight` (permission state) and
  `responsibility_get_pid_responsible_for_pid` (which app is responsible) are not public. Both are
  looked up at run time and the helper degrades to a warning if they disappear. Acceptable for a
  directly distributed app, not for the Mac App Store.
- **The tap captures everything**: music, notification sounds, other calls. Restricting it to the
  meeting app's processes is possible with the same API and not done here.
- **Latency.** The microphone arrives in buffers of about 100 ms, so its frames come in bursts of
  five. System audio arrives in roughly 10 ms buffers.
- **Not real-time safe.** The capture callbacks allocate and hand off to queues. No dropouts were
  seen in 12 to 40 s runs; long sessions under load are untested.
- **Clock drift** between the two devices is not corrected beyond inserting silence or dropping a
  buffer if a channel strays more than 250 ms. Not observed in short runs; hour-long runs are
  untested.
- **Hybrid ducking** of about 8 dB, described above.
- **Only speech synthesis was used as the source.** Zoom, Meet in Chrome and Teams were not
  tested, and neither was a person speaking while remote audio plays (double-talk).

## What a Windows helper needs to match

Same process contract, so the Electron side does not change:

- Same command line, modes, exit codes and stderr-only logging.
- Same stream protocol, version 1: 12-byte header, channel 0 microphone, channel 1 system audio,
  channel 255 JSON events with the same event names, 640-byte audio frames of 16 kHz mono s16le.
- Same timeline rules: one clock for both channels, gap-free 20 ms frames per channel, silence
  inserted when a source is idle or restarting.

Likely building blocks, **none of them tried here**:

| Need | Windows counterpart |
|---|---|
| System audio | WASAPI loopback capture on the default render endpoint; process loopback (Windows 10 2004+) to exclude the helper's own output |
| Microphone | WASAPI capture on the default capture endpoint |
| Echo cancellation | the communications audio effects (AEC) on the capture stream, with the render endpoint as reference |
| Resampling | Media Foundation resampler or a bundled resampler, to 16 kHz mono 16-bit |
| Idle source | WASAPI loopback also delivers nothing while nothing plays, so the same silence fill is needed |
| Device changes | `IMMNotificationClient` default-device notifications, then rebuild the affected path |
| Permissions | microphone privacy setting only; loopback capture has no prompt |

## Follow-ups for later phases

- Declare both usage strings in the Electron app's `Info.plist`, and sign the helper with the app.
- Test a real headphone and AirPods connection, and the three meeting apps.
- Decide whether hybrid mode's 8 dB ducking is acceptable or whether to advise headphones instead.
- Detect a system-audio denial during the session rather than at the next start.
