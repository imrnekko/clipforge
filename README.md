# ClipForge

Mobile-first web app: upload source footage, get back a short clip of its best moments.

    node server.js            # http://127.0.0.1:8787  (needs Node 18+ and ffmpeg on PATH)

Env: `PORT`, `HOST` (default 127.0.0.1), `DATA_DIR`, `MAX_UPLOAD_BYTES` (default 2 GiB).

Run it for real with `./start.sh` (reads the passcode from `.passcode`), or as a service:
`cp clipforge.service /etc/systemd/system/ && systemctl enable --now clipforge`.

Optional helpers (one Python venv; the app works without them, minus those features):
`python3 -m venv .venv-speech && .venv-speech/bin/pip install faster-whisper opencv-python-headless`
- speech: transcripts, sentence-aligned moments, captions (`transcribe.py`)
- smart crop: face/motion tracking for the Fill framing (`track.py`, needs
  `models/face_detection_yunet_2023mar.onnx` from the OpenCV model zoo)
- `make_music.py public/music` regenerates the built-in (synthesised) music loops

Env: `PASSCODE`, `WHISPER_MODEL` (default `base`, `off` to disable), `CAPTION_FONT`.

How it works
- `POST /api/upload` streams the file to `data/<id>/` and starts analysis:
  loudness (per second and per 50 ms), motion and scene cuts (ffmpeg scene score),
  and a word-timed transcript. Videos over 10 min are analysed on keyframes only,
  so they get no scene-cut snapping.
- `POST /api/videos/:id/moments` proposes moments. Talking footage is cut into whole
  sentences; other footage uses the top-scoring windows. Every boundary is then snapped
  to the nearest sentence end, scene cut or pause in the sound.
- The editor (`GET /api/videos/:id/analysis`) lets the user trim, move, add and remove
  moments, fix caption words, and preview the cut before anything is rendered.
- `POST /api/videos/:id/clips` renders the moments (H.264/AAC; 9:16, 1:1, 16:9 or original):
  subject-following crop, cuts or cross-fades, optional title, captions with the spoken
  word highlighted, and a music bed (built-in loop or the user's own file via
  `POST /api/videos/:id/music`). Renders run one at a time.
- State is saved next to each video (`meta.json`, `analysis.json`, `<job>.job.json`) and
  reloaded on start; the browser remembers the current project in localStorage.
  Uploads and clips are deleted after 24 h.

Caption styles: six fonts (in `public/fonts`, each with its licence file: five under the
SIL Open Font License from Google Fonts, plus DejaVu Sans Bold), six colour schemes,
three sizes and three positions, with a live preview on the setup screen.

Android app (`android/`): a thin WebView shell that opens the deployed site and adds file
picking, saving clips to Movies/ClipForge and the native share sheet. No video work happens
on the phone. Build with Android Studio, or
`cd android && ./gradlew assembleDebug` (JDK 17, Android SDK 34; `local.properties` with `sdk.dir`).
The site address is `clipforgeUrl` in `android/gradle.properties`.

iOS app (`ios/`): the same kind of shell in Swift (WKWebView), saving clips to Photos and
opening the share sheet. It needs a Mac: `brew install xcodegen`, then
`cd ios && xcodegen generate && open ClipForge.xcodeproj`, pick your team under Signing and
run. The site address is `CLIPFORGE_URL` in `ios/project.yml`. The "iOS build" GitHub Action
(started by hand) compiles it on a hosted Mac without signing, as a check.

The passcode is a single shared code, not user accounts.
