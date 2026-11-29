"""Transcribe a media file with word timestamps. Prints progress lines
("P <seconds>") and one final line "J <json>" on stdout."""
import json
import os
import subprocess
import sys

import numpy as np

from faster_whisper import WhisperModel

src, model_name, model_dir = sys.argv[1], sys.argv[2], sys.argv[3]
model = WhisperModel(model_name, device="cpu", compute_type="int8",
                     cpu_threads=int(os.environ.get("SPEECH_THREADS", "4")), download_root=model_dir)
# Decode with the system ffmpeg (handles every container/codec the app accepts).
pcm = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-i", src, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
                     stdout=subprocess.PIPE, check=True).stdout
audio = np.frombuffer(pcm, dtype=np.float32)
segments, info = model.transcribe(audio, word_timestamps=True, vad_filter=True,
                                  condition_on_previous_text=False, beam_size=5)
words = []
for seg in segments:
    print(f"P {seg.end:.2f}", flush=True)
    if seg.no_speech_prob > 0.8 and seg.avg_logprob < -1.0:
        continue
    for w in seg.words or []:
        text = w.word.strip()
        if text and w.end > w.start:
            words.append([round(w.start, 2), round(w.end, 2), text])
print("J " + json.dumps({"language": info.language, "words": words}, ensure_ascii=False), flush=True)
