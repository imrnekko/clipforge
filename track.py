"""Find where the subject is during each moment, so a crop can follow it.
Usage: track.py <src> <yunet.onnx> <width> <height> <crop_w_frac> <crop_h_frac> '<[{"start":..,"len":..}]>'
Prints one JSON list: per moment {"kind": "face"|"motion"|"none", "keys": [[t, cx, cy], ...]}
with cx/cy the subject centre as a fraction of the frame (one key = hold still)."""
import json
import subprocess
import sys

import cv2
import numpy as np

src, model = sys.argv[1], sys.argv[2]
W, H = int(sys.argv[3]), int(sys.argv[4])
crop_w, crop_h = float(sys.argv[5]), float(sys.argv[6])
segments = json.loads(sys.argv[7])
FPS = 4
SW = 320
SH = max(2, int(round(SW * H / W / 2)) * 2)
detector = cv2.FaceDetectorYN.create(model, "", (SW, SH), 0.6, 0.3, 50)


def frames(start, length):
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-ss", str(start), "-t", str(length), "-i", src, "-an",
           "-vf", f"fps={FPS},scale={SW}:{SH}", "-pix_fmt", "bgr24", "-f", "rawvideo", "-"]
    raw = subprocess.run(cmd, stdout=subprocess.PIPE, check=True).stdout
    n = len(raw) // (SW * SH * 3)
    return np.frombuffer(raw[: n * SW * SH * 3], dtype=np.uint8).reshape(n, SH, SW, 3)


def smooth(x, win):
    if len(x) < 3:
        return x
    pad = win // 2
    padded = np.pad(x, pad, mode="edge")
    med = np.array([np.median(padded[i:i + 3]) for i in range(len(padded) - 2)])  # drop one-frame jumps
    med = np.pad(med, 1, mode="edge")
    return np.convolve(med, np.ones(win) / win, mode="valid")[: len(x)]


def best_window(energy, frac):
    """Centre (0..1) of the window of width `frac` holding the most energy, and its share."""
    n = len(energy)
    w = max(1, int(round(n * frac)))
    total = energy.sum()
    if total <= 0 or w >= n:
        return 0.5, 0.0
    sums = np.convolve(energy, np.ones(w), mode="valid")
    i = int(np.argmax(sums))
    return (i + w / 2) / n, float(sums[i] / total)


def track(seg):
    fr = frames(seg["start"], seg["len"])
    if len(fr) == 0:
        return {"kind": "none", "keys": [[0, 0.5, 0.5]]}
    cx, cy, prev = [], [], None
    for f in fr:
        _, faces = detector.detect(f)
        pick = None
        if faces is not None and len(faces):
            def worth(face):  # big faces win; stay with the face we were already following
                x, y, w, h = face[:4]
                score = w * h * face[14]
                if prev is not None:
                    score /= 1 + 4 * abs((x + w / 2) / SW - prev[0])
                return score
            x, y, w, h = max(faces, key=worth)[:4]
            pick = ((x + w / 2) / SW, (y + h / 2) / SH)
            prev = pick
        cx.append(pick[0] if pick else np.nan)
        cy.append(pick[1] if pick else np.nan)
    cx, cy = np.array(cx), np.array(cy)
    seen = ~np.isnan(cx)
    if seen.mean() >= 0.3:
        idx = np.arange(len(cx))
        cx = np.interp(idx, idx[seen], cx[seen])
        cy = np.interp(idx, idx[seen], cy[seen])
        win = max(3, int(FPS * 1.5) | 1)
        cx, cy = smooth(cx, win), smooth(cy, win)
        moving = (cx.max() - cx.min() > 0.06 and crop_w < 1) or (cy.max() - cy.min() > 0.06 and crop_h < 1)
        if not moving:
            return {"kind": "face", "keys": [[0, float(np.median(cx)), float(np.median(cy))]]}
        step = FPS  # one key per second, plus the last frame
        picks = sorted(set(list(range(0, len(cx), step)) + [len(cx) - 1]))
        if len(picks) > 30:
            picks = [picks[int(i)] for i in np.linspace(0, len(picks) - 1, 30)]
        return {"kind": "face", "keys": [[round(i / FPS, 2), float(cx[i]), float(cy[i])] for i in picks]}
    # No faces: if the movement is concentrated in one place, frame that; otherwise stay centred.
    if len(fr) >= 3:
        gray = fr.mean(axis=3).astype(np.float32)
        diff = np.abs(np.diff(gray, axis=0))
        diff[diff < 12] = 0
        px, share_x = best_window(diff.sum(axis=(0, 1)), crop_w)
        py, share_y = best_window(diff.sum(axis=(0, 2)), crop_h)
        active = (diff > 0).mean()
        if active > 0.002:
            kx = px if crop_w < 1 and share_x >= 0.6 else 0.5
            ky = py if crop_h < 1 and share_y >= 0.6 else 0.5
            if (kx, ky) != (0.5, 0.5):
                return {"kind": "motion", "keys": [[0, float(kx), float(ky)]]}
    return {"kind": "none", "keys": [[0, 0.5, 0.5]]}


out = []
for s in segments:
    try:
        out.append(track(s))
    except Exception as e:  # one bad moment must not break the render
        print(f"track failed: {e}", file=sys.stderr)
        out.append({"kind": "none", "keys": [[0, 0.5, 0.5]]})
print(json.dumps(out))
