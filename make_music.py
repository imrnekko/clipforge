"""Generate the built-in royalty-free music loops (synthesised, so no licences involved).
Usage: python make_music.py public/music   -> upbeat.m4a, chill.m4a, cinematic.m4a"""
import subprocess
import sys

import numpy as np

SR = 44100
NOTE = {n: i for i, n in enumerate(["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"])}


def hz(name, octave):
    return 440.0 * 2 ** ((NOTE[name] + 12 * (octave + 1) - 69) / 12)


def env(n, a, d, s, r):
    """ADSR envelope of n samples (times in seconds, s = sustain level)."""
    a, d, r = int(a * SR), int(d * SR), int(r * SR)
    out = np.full(n, s, dtype=np.float32)
    a = min(a, n)
    out[:a] = np.linspace(0, 1, a, endpoint=False)
    d2 = min(d, n - a)
    out[a:a + d2] = np.linspace(1, s, d2, endpoint=False)
    r = min(r, n)
    out[n - r:] *= np.linspace(1, 0, r)
    return out


def lowpass(x, cutoff):
    """Cheap one-pole low-pass, applied twice."""
    k = 1 - np.exp(-2 * np.pi * cutoff / SR)
    for _ in range(2):
        y = np.empty_like(x)
        acc = 0.0
        for i in range(len(x)):
            acc += k * (x[i] - acc)
            y[i] = acc
        x = y
    return x


def tone(freq, dur, wave="sine", detune=0.0):
    t = np.arange(int(dur * SR)) / SR
    def osc(f):
        ph = 2 * np.pi * f * t
        if wave == "sine":
            return np.sin(ph)
        if wave == "tri":
            return 2 / np.pi * np.arcsin(np.sin(ph))
        if wave == "saw":
            return 2 * ((f * t) % 1) - 1
        if wave == "epiano":
            return np.sin(ph + 1.2 * np.exp(-3 * t) * np.sin(2 * ph))
    out = osc(freq)
    if detune:
        out = (out + osc(freq * (1 + detune)) + osc(freq * (1 - detune))) / 3
    return out.astype(np.float32)


def kick(dur=0.35, f0=110, f1=45):
    t = np.arange(int(dur * SR)) / SR
    f = f1 + (f0 - f1) * np.exp(-t * 28)
    return (np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t * 9)).astype(np.float32)


def noise_hit(dur, decay, cutoff=None, seed=1):
    rng = np.random.default_rng(seed)
    t = np.arange(int(dur * SR)) / SR
    x = rng.uniform(-1, 1, len(t)).astype(np.float32)
    if cutoff:
        x = lowpass(x, cutoff)
    else:
        x = np.diff(x, prepend=0).astype(np.float32)  # brighter
    return x * np.exp(-t * decay).astype(np.float32)


class Track:
    def __init__(self, bpm, bars):
        self.beat = 60.0 / bpm
        self.n = int(round(bars * 4 * self.beat * SR))
        self.l = np.zeros(self.n, dtype=np.float32)
        self.r = np.zeros(self.n, dtype=np.float32)

    def add(self, sound, beat, gain=1.0, pan=0.0):
        """Mix a sound in at a beat position; tails wrap round so the loop is seamless."""
        i = int(round(beat * self.beat * SR)) % self.n
        idx = (i + np.arange(len(sound))) % self.n
        np.add.at(self.l, idx, sound * gain * (1 - max(0, pan)))
        np.add.at(self.r, idx, sound * gain * (1 + min(0, pan)))

    def write(self, path):
        x = np.stack([self.l, self.r], axis=1)
        x = np.tanh(x / (np.abs(x).max() + 1e-9) * 1.4) * 0.8
        pcm = (x * 32767).astype("<i2").tobytes()
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(SR), "-ac", "2", "-i", "-",
                        "-c:a", "aac", "-b:a", "160k", path], input=pcm, check=True)


def chord(root, kind, octave):
    steps = {"maj": [0, 4, 7], "min": [0, 3, 7], "maj7": [0, 4, 7, 11], "min7": [0, 3, 7, 10]}[kind]
    base = hz(root, octave)
    return [base * 2 ** (s / 12) for s in steps]


def upbeat(path):
    t = Track(120, 16)
    prog = [("C", "maj"), ("G", "maj"), ("A", "min"), ("F", "maj")]
    k, hat, clap = kick(), noise_hit(0.06, 70, seed=2), noise_hit(0.18, 22, 3500, seed=3)
    for bar in range(16):
        root, kind = prog[bar % 4]
        notes = chord(root, kind, 4)
        b = bar * 4
        for q in range(4):
            t.add(k, b + q, 0.9)
            t.add(hat, b + q + 0.5, 0.25, pan=0.3)
            if q % 2:
                t.add(clap, b + q, 0.5)
        bass = hz(root, 2)
        for e in range(8):
            s = tone(bass, 0.22, "saw")
            t.add(lowpass(s, 500) * env(len(s), 0.005, 0.08, 0.5, 0.05), b + e * 0.5, 0.45)
        for s16 in range(16):  # plucked arpeggio
            f = notes[[0, 1, 2, 1][s16 % 4]] * (2 if s16 % 8 >= 4 else 1)
            s = tone(f, 0.2, "tri")
            t.add(s * env(len(s), 0.003, 0.1, 0.0, 0.02), b + s16 * 0.25, 0.22, pan=-0.4 if s16 % 2 else 0.4)
        for f in notes:  # soft pad
            s = tone(f, 4 * t.beat, "sine", 0.004)
            t.add(s * env(len(s), 0.3, 0.3, 0.8, 0.4), b, 0.08)
    t.write(path)


def chill(path):
    t = Track(84, 12)
    prog = [("F", "maj7"), ("E", "min7"), ("D", "min7"), ("C", "maj7")]
    k, snare, hat = kick(0.4, 90, 40), noise_hit(0.22, 16, 2600, seed=4), noise_hit(0.05, 80, seed=5)
    for bar in range(12):
        root, kind = prog[bar % 4]
        b = bar * 4
        t.add(k, b, 0.8); t.add(k, b + 2.5, 0.6)
        t.add(snare, b + 1, 0.35); t.add(snare, b + 3, 0.35)
        for e in range(8):
            t.add(hat, b + e * 0.5 + (0.08 if e % 2 else 0), 0.12, pan=0.3)  # lazy swing
        for i, f in enumerate(chord(root, kind, 3)):
            s = tone(f * 2, 3.6 * t.beat, "epiano")
            t.add(s * env(len(s), 0.01, 0.8, 0.35, 0.5), b + i * 0.04, 0.16, pan=(i - 1.5) * 0.25)
        s = tone(hz(root, 2), 1.6 * t.beat, "sine")
        t.add(s * env(len(s), 0.01, 0.3, 0.6, 0.2), b, 0.5)
        t.add(s * env(len(s), 0.01, 0.3, 0.6, 0.2), b + 2.5, 0.35)
    t.write(path)


def cinematic(path):
    t = Track(70, 8)
    prog = [("A", "min"), ("F", "maj"), ("C", "maj"), ("G", "maj")]
    boom = kick(1.2, 70, 32)
    for bar in range(8):
        root, kind = prog[bar % 4]
        b = bar * 4
        t.add(boom, b, 0.9)
        if bar % 2:
            t.add(boom, b + 2.5, 0.5)
        for i, f in enumerate(chord(root, kind, 3) + [hz(root, 2)]):
            s = lowpass(tone(f, 4.4 * t.beat, "saw", 0.006), 1400)
            t.add(s * env(len(s), 1.0, 0.5, 0.85, 1.2), b, 0.2, pan=(i - 1.5) * 0.3)
        top = chord(root, kind, 5)
        for q in range(4):  # slow bell motif
            s = tone(top[[0, 2, 1, 2][q]], 0.9, "sine")
            t.add(s * env(len(s), 0.005, 0.5, 0.0, 0.1), b + q, 0.14, pan=0.5 if q % 2 else -0.5)
    t.write(path)


if __name__ == "__main__":
    out = sys.argv[1]
    upbeat(f"{out}/upbeat.m4a")
    chill(f"{out}/chill.m4a")
    cinematic(f"{out}/cinematic.m4a")
