#!/usr/bin/env python3
"""Estimate how much of the system audio (ch1.wav) leaks into the microphone (ch0.wav).

usage: echo_check.py <recording-dir> [<recording-dir> ...]

Meant for comparing an `online` recording with a `hybrid` (echo-cancelled) one made while the
same audio played through the speakers and nobody spoke. Per directory it prints:
  - mic level while system audio is active vs while it is silent
  - the correlation between the two channels' loudness envelopes (10 ms frames, best lag within
    +-300 ms): near 1 means the mic is mostly hearing the speakers, near 0 means it is not.
Standard library only, so the numbers are coarse; treat them as evidence, not as an ERLE figure.
"""
import math
import os
import struct
import sys
import wave

FRAME = 160  # 10 ms at 16 kHz


def envelope(path):
    with wave.open(path, "rb") as w:
        data = w.readframes(w.getnframes())
    samples = struct.unpack("<%dh" % (len(data) // 2), data)
    out = []
    for i in range(0, len(samples) - FRAME + 1, FRAME):
        chunk = samples[i:i + FRAME]
        out.append(math.sqrt(sum(s * s for s in chunk) / FRAME))
    return out


def db(v):
    return 20 * math.log10(v / 32768) if v > 0 else -120.0


def mean_db(values):
    return db(math.sqrt(sum(v * v for v in values) / len(values))) if values else float("nan")


def correlation(a, b):
    n = len(a)
    ma, mb = sum(a) / n, sum(b) / n
    cov = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    va = sum((x - ma) ** 2 for x in a)
    vb = sum((y - mb) ** 2 for y in b)
    return cov / math.sqrt(va * vb) if va > 0 and vb > 0 else 0.0


def check(directory):
    mic = envelope(os.path.join(directory, "ch0.wav"))
    ref = envelope(os.path.join(directory, "ch1.wav"))
    n = min(len(mic), len(ref))
    mic, ref = mic[:n], ref[:n]
    active = [i for i in range(n) if db(ref[i]) > -50]
    quiet = [i for i in range(n) if db(ref[i]) < -80]
    if not active:
        print(f"{directory}: system audio channel is silent, nothing to compare")
        return
    lo, hi = active[0], active[-1] + 1
    best = (0.0, 0)
    log_mic = [db(v) for v in mic]
    log_ref = [max(db(v), -80) for v in ref]
    for lag in range(-30, 31):  # mic delayed by `lag` frames relative to the reference
        a = log_ref[lo:hi]
        start = lo + lag
        if start < 0 or start + len(a) > n:
            continue
        c = correlation(a, log_mic[start:start + len(a)])
        if c > best[0]:
            best = (c, lag)
    print(f"{directory}")
    print(f"  system audio active in {len(active) / 100:.1f} s, silent in {len(quiet) / 100:.1f} s")
    print(f"  mic level while system audio active: {mean_db([mic[i] for i in active]):.1f} dBFS")
    print(f"  mic level while system audio silent: {mean_db([mic[i] for i in quiet]):.1f} dBFS")
    print(f"  loudness-envelope correlation mic vs system audio: {best[0]:.2f} (lag {best[1] * 10} ms)")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    for d in sys.argv[1:]:
        check(d)
