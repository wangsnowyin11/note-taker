# audio-helper

Native macOS capture process for the meeting note-taker. It captures the microphone and the Mac's
audio output and emits both as **16 kHz, mono, signed 16-bit little-endian PCM in 20 ms frames**,
either to WAV files or as a framed binary stream on stdout for the Electron main process.

All macOS-specific audio code lives in this package. A Windows helper must speak the same
[stream protocol](#stream-protocol).

Status: M0 spike. Findings, test results and known gaps are in
[docs/m0/audio-capture-findings.md](../../docs/m0/audio-capture-findings.md).

## Build

Swift Package Manager only; full Xcode is not needed. Requires macOS 14.4+.

```bash
swift build -c release
```

The binary is `.build/release/audio-helper`.

## Usage

```
audio-helper record --out <dir> [--seconds N] [--mode online|room|hybrid]
audio-helper stream [--seconds N] [--mode online|room|hybrid]
audio-helper check-permissions
```

| Mode | Channel 0 (microphone) | Channel 1 (system audio) |
|---|---|---|
| `online` (default) | yes | yes |
| `room` | yes | not captured |
| `hybrid` | yes, through Apple voice processing (echo cancellation) | yes |

- `record` writes `<dir>/ch0.wav` and, except in `room` mode, `<dir>/ch1.wav`. Both files share
  one timeline, so sample N in each file is the same moment.
- `stream` writes frames to stdout until it is stopped. It refuses to write to a terminal.
- Without `--seconds`, capture runs until SIGINT or SIGTERM.
- `SIGUSR1` forces both capture paths to restart, which is how device-change recovery is tested
  without unplugging anything.
- Everything human-readable goes to **stderr**. stdout carries only frames.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | stopped normally |
| 2 | bad command line |
| 10 | microphone permission missing |
| 11 | system-audio recording permission missing, or it cannot be requested |
| 12 | microphone could not be started |
| 13 | system-audio tap could not be started |
| 14 | output failed (stdout reader exited, or the output directory is not writable) |

## Stream protocol

Version 1. stdout is a sequence of frames with no padding between them. All integers are
little-endian.

| Offset | Size | Field | Value |
|---|---|---|---|
| 0 | 2 | magic | bytes `0x41 0x48` (ASCII `AH`) |
| 2 | 1 | version | `1` |
| 3 | 1 | channel | `0` microphone, `1` system audio, `255` event |
| 4 | 4 | timestampMs | u32, milliseconds since capture start, of the first sample in the frame |
| 8 | 4 | payloadLen | u32, number of payload bytes that follow |
| 12 | payloadLen | payload | see below |

**Audio frames (channel 0 and 1).** `payloadLen` is always 640: 320 samples of s16le mono at
16 kHz, which is 20 ms.

- Each channel is gap-free: consecutive frames on one channel are exactly 20 ms apart. When a
  source delivers nothing (nothing is playing, or capture is restarting after a device change) the
  helper inserts silent frames, so a consumer can forward frames to a speech service without
  tracking gaps.
- Both channels use the same clock, so timestamps are comparable across channels. The first
  timestamps of the two channels differ by up to a few hundred milliseconds.
- Frames of the two channels are interleaved in arrival order, not strictly by timestamp. The
  microphone arrives in bursts of about five frames every 100 ms.
- A consumer should skip frames whose channel id it does not know.

**Event frames (channel 255).** The payload is one UTF-8 JSON object with an `event` field:

| `event` | Other fields | Meaning |
|---|---|---|
| `started` | `mode`, `channels`, `sampleRate`, `frameMs`, `echoCancellation`, `input`, `output` | capture is running; first frame on the stream |
| `device-changed` | `kind` (`input` or `output`), `device` | the default device changed |
| `capture-interrupted` | `channel`, `error` | a restart failed; the helper retries every second |
| `capture-restarted` | `channel`, `reason` | the channel is capturing again |
| `stopped` | | last frame before a normal exit |

Minimal reader, in the shape the Electron main process will use:

```ts
// buf: Buffer accumulated from child.stdout
while (buf.length >= 12) {
  if (buf[0] !== 0x41 || buf[1] !== 0x48 || buf[2] !== 1) throw new Error("bad frame");
  const channel = buf[3];
  const timestampMs = buf.readUInt32LE(4);
  const len = buf.readUInt32LE(8);
  if (buf.length < 12 + len) break;
  const payload = buf.subarray(12, 12 + len);
  buf = buf.subarray(12 + len);
  if (channel === 255) onEvent(JSON.parse(payload.toString("utf8")), timestampMs);
  else onAudio(channel, timestampMs, payload); // 640 bytes of s16le
}
```

[tools/decode_stream.py](tools/decode_stream.py) is a complete reference decoder that also
validates a stream.

## Permissions

The helper needs two macOS permissions:

- **Microphone** (Privacy & Security > Microphone).
- **System Audio Recording Only** (Privacy & Security > Screen & System Audio Recording).

macOS attributes both to the *responsible app*, the app that launched the helper, not to the
helper binary. That app's `Info.plist` must contain `NSMicrophoneUsageDescription` and
`NSAudioCaptureUsageDescription`. **If `NSAudioCaptureUsageDescription` is missing, macOS refuses
the system-audio request without showing any prompt.** The helper detects that case and exits
with code 11 and a message naming the app.

The Electron app must therefore declare both keys in its own `Info.plist`.

Most terminals and IDEs do not declare `NSAudioCaptureUsageDescription`, so for development the
helper can run as its own small app bundle, which makes it its own responsible app:

```bash
tools/make-app.sh
```

```bash
open -n -W --stderr /tmp/ah.log .build/AudioHelper.app --args record --out /absolute/path/out --seconds 10 --mode online
```

Paths passed after `--args` must be absolute. For `stream`, add `--stdout <file>` to `open`. The
bundle is ad-hoc signed, so every rebuild is a new app to macOS and both prompts appear again.

## Tools

| Script | Purpose |
|---|---|
| [tools/check_wav.py](tools/check_wav.py) | checks WAV format and reports RMS, peak and per-second level; fails on silence |
| [tools/decode_stream.py](tools/decode_stream.py) | validates a `stream` capture and rebuilds WAV files from it |
| [tools/echo_check.py](tools/echo_check.py) | estimates how much system audio leaks into the microphone channel |
| [tools/make-app.sh](tools/make-app.sh) | wraps the binary in an ad-hoc signed app bundle |

All scripts use only the Python standard library.

## Source layout

| File | Contents |
|---|---|
| `main.swift` | command line, permission checks, session lifecycle, restart and retry logic |
| `MicCapture.swift` | microphone through `AVAudioEngine`, optional voice processing |
| `SystemAudioCapture.swift` | Core Audio process tap, aggregate device, device queries |
| `ChannelPipeline.swift` | down-mix, resample to 16 kHz, 20 ms framing, timeline and silence fill |
| `Sinks.swift` | stdout frame encoder and WAV writer |
| `Permissions.swift` | permission queries and user-facing error messages |
| `Support.swift` | exit codes, stderr logging, session clock |
