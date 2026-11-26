#!/usr/bin/env python3
"""Check audio-helper WAV output: format (16 kHz mono s16le) and loudness per file.

usage: check_wav.py <file.wav> [<file.wav> ...]

Prints duration, overall RMS / peak in dBFS, the share of 20 ms frames above -60 dBFS, and
RMS per second so silent stretches are visible. Exits 1 if any file has the wrong format
or is silent (RMS below -70 dBFS).
"""
import math
import struct
import sys
import wave

SILENCE_DB = -70.0


def db(value):
    return 20 * math.log10(value / 32768.0) if value > 0 else -120.0


def rms(samples):
    return math.sqrt(sum(s * s for s in samples) / len(samples)) if samples else 0.0


def check(path):
    with wave.open(path, "rb") as w:
        rate, channels, width, frames = w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()
        data = w.readframes(frames)
    format_ok = (rate, channels, width) == (16000, 1, 2)
    samples = struct.unpack("<%dh" % (len(data) // 2), data)
    overall = db(rms(samples))
    peak = db(max((abs(s) for s in samples), default=0))
    frame_levels = [db(rms(samples[i:i + 320])) for i in range(0, len(samples) - 319, 320)]
    active = sum(1 for level in frame_levels if level > -60) / max(1, len(frame_levels))
    per_second = [db(rms(samples[i:i + rate])) for i in range(0, len(samples), rate)]
    silent = overall < SILENCE_DB
    print(f"{path}")
    print(f"  format: {rate} Hz, {channels} ch, {width * 8}-bit  -> {'OK' if format_ok else 'WRONG (want 16000 Hz, 1 ch, 16-bit)'}")
    print(f"  duration: {len(samples) / rate:.2f} s ({len(samples)} samples)")
    print(f"  RMS {overall:.1f} dBFS, peak {peak:.1f} dBFS, {active * 100:.0f}% of 20 ms frames above -60 dBFS"
          f"  -> {'SILENT' if silent else 'non-silent'}")
    print("  RMS per second (dBFS): " + " ".join(f"{v:.0f}" for v in per_second))
    return format_ok and not silent


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    results = [check(p) for p in sys.argv[1:]]
    sys.exit(0 if all(results) else 1)
