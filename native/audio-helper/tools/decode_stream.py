#!/usr/bin/env python3
"""Reference decoder for the `audio-helper stream` frame format (see ../README.md).

usage: audio-helper stream --seconds 10 | decode_stream.py [--out <dir>]

Validates every frame header, prints JSON events, reports per-channel frame counts, timestamp
continuity and RMS, and with --out writes ch0.wav / ch1.wav rebuilt from the stream (gaps are
filled with silence). Exits 1 if the stream is malformed.
"""
import json
import math
import os
import struct
import sys
import wave

HEADER = struct.Struct("<2sBBII")  # magic, version, channel, timestampMs, payloadLen
EVENT_CHANNEL = 255
FRAME_BYTES = 640


def read_exact(stream, n):
    chunks = []
    while n > 0:
        chunk = stream.read(n)
        if not chunk:
            return None if not chunks else b"".join(chunks)
        chunks.append(chunk)
        n -= len(chunk)
    return b"".join(chunks)


def main():
    out_dir = None
    if len(sys.argv) == 3 and sys.argv[1] == "--out":
        out_dir = sys.argv[2]
    elif len(sys.argv) != 1:
        sys.exit(__doc__)

    channels = {}  # id -> dict(frames, first, last, gaps, sumsq, n, pcm=[(ts, bytes)])
    events = 0
    stream = sys.stdin.buffer
    while True:
        header = read_exact(stream, HEADER.size)
        if header is None:
            break
        if len(header) < HEADER.size:
            sys.exit("malformed stream: truncated header")
        magic, version, channel, ts, length = HEADER.unpack(header)
        if magic != b"AH" or version != 1:
            sys.exit(f"malformed stream: bad magic/version {magic!r}/{version}")
        payload = read_exact(stream, length) if length else b""
        if payload is None or len(payload) < length:
            sys.exit("malformed stream: truncated payload")
        if channel == EVENT_CHANNEL:
            events += 1
            print(f"event @{ts} ms: {json.dumps(json.loads(payload), sort_keys=True)}")
            continue
        if length != FRAME_BYTES:
            sys.exit(f"malformed stream: audio frame of {length} bytes on channel {channel}")
        c = channels.setdefault(channel, dict(frames=0, first=ts, last=None, gaps=[], sumsq=0, n=0, pcm=[]))
        if c["last"] is not None and ts - c["last"] != 20:
            c["gaps"].append((c["last"], ts))
        c["last"] = ts
        c["frames"] += 1
        samples = struct.unpack("<320h", payload)
        c["sumsq"] += sum(s * s for s in samples)
        c["n"] += 320
        if out_dir:
            c["pcm"].append((ts, payload))

    print(f"{events} events")
    for channel in sorted(channels):
        c = channels[channel]
        rms = math.sqrt(c["sumsq"] / c["n"])
        level = 20 * math.log10(rms / 32768) if rms > 0 else -120.0
        print(f"channel {channel}: {c['frames']} frames, timestamps {c['first']}..{c['last']} ms, "
              f"{len(c['gaps'])} timestamp steps != 20 ms {c['gaps'][:5]}, RMS {level:.1f} dBFS")
        if out_dir:
            os.makedirs(out_dir, exist_ok=True)
            with wave.open(os.path.join(out_dir, f"ch{channel}.wav"), "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(16000)
                written = 0
                for ts, payload in c["pcm"]:
                    target = ts * 16
                    if target - written > 320:
                        w.writeframes(b"\0\0" * (target - written))
                        written = target
                    w.writeframes(payload)
                    written += 320
    if not channels:
        sys.exit("no audio frames received")


if __name__ == "__main__":
    main()
