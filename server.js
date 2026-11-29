// ClipForge — turn source footage into a short clip.
// Zero-dependency Node server; ffmpeg/ffprobe do the media work and an optional
// Python helper (faster-whisper) transcribes speech.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_BYTES || 2 * 1024 ** 3); // 2 GiB
const KEEP_MS = 24 * 3600 * 1000;
const LONG_VIDEO_S = 600; // above this, analyse keyframes only
const FINE_HZ = 20; // resolution of the loudness envelope used for cut points
const SPEECH_PY = process.env.SPEECH_PYTHON || path.join(__dirname, '.venv-speech', 'bin', 'python');
const SPEECH_MODEL = process.env.WHISPER_MODEL || 'base'; // "off" disables transcription
const SPEECH_MODEL_DIR = process.env.WHISPER_MODEL_DIR || path.join(__dirname, 'models');
const CAPTION_FONT = process.env.CAPTION_FONT || 'DejaVu Sans';
const TRACK_PY = path.join(__dirname, 'track.py'); // subject tracking for smart crop (needs opencv in the speech venv)
const FACE_MODEL = path.join(SPEECH_MODEL_DIR, 'face_detection_yunet_2023mar.onnx');
const MUSIC = { upbeat: 'upbeat.m4a', chill: 'chill.m4a', cinematic: 'cinematic.m4a' }; // built-in loops in public/music
const MAX_MUSIC = 40 * 1024 * 1024;
const PASSCODE = process.env.PASSCODE || ''; // when set, the app asks for it before anything else

fs.mkdirSync(DATA, { recursive: true });

const videos = new Map();
const jobs = new Map();
const newId = () => crypto.randomBytes(8).toString('hex');
const ID_RE = /^[a-f0-9]{16}$/;
const r2 = x => Math.round(x * 100) / 100;

// ---------- helpers ----------
function json(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s), 'Cache-Control': 'no-store' });
  res.end(s);
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => (out += d));
    p.stderr.on('data', d => { err = (err + d).slice(-4000); });
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `${cmd} exited ${code}`))));
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.mp4': 'video/mp4', '.ico': 'image/x-icon', '.m4a': 'audio/mp4', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
  '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.3gp': 'video/3gpp',
};

function serveFile(req, res, file, opts = {}) {
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) return json(res, 404, { error: 'Not found' });
    const headers = {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': opts.cache || 'no-cache',
    };
    if (opts.download) headers['Content-Disposition'] = `attachment; filename="${opts.download}"`;
    let start = 0, end = st.size - 1, code = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
      else start = Math.max(0, st.size - Number(m[2]));
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      code = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(code, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
  });
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > limit) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => resolve(s));
    req.on('error', reject);
  });
}

// ---------- probing & analysis ----------
async function probe(src) {
  const info = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', src]));
  const v = (info.streams || []).find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  if (!v) throw new Error('No video track found in this file.');
  const a = (info.streams || []).find(s => s.codec_type === 'audio');
  const duration = Number(info.format.duration || v.duration || 0);
  if (!(duration > 0)) throw new Error('Could not read the video duration.');
  let rot = Number((v.tags && v.tags.rotate) || 0);
  for (const sd of v.side_data_list || []) if (sd.rotation !== undefined) rot = Number(sd.rotation);
  const swap = Math.abs(rot) % 180 === 90;
  return { duration, width: swap ? v.height : v.width, height: swap ? v.width : v.height, hasAudio: !!a };
}

// Per-second motion score plus hard scene cuts, from ffmpeg's scene-change detector.
function analyseMotion(v, onProgress) {
  return new Promise((resolve, reject) => {
    const n = Math.ceil(v.duration);
    const sum = new Float32Array(n), cnt = new Uint32Array(n);
    const cuts = [];
    const long = v.duration > LONG_VIDEO_S; // keyframes only: fast, but too sparse to place cuts
    const args = ['-v', 'error', '-nostdin'];
    if (long) args.push('-skip_frame', 'nokey');
    args.push('-i', v.src, '-an', '-vf', `scale=160:-2,select='gte(scene,0)',metadata=print:file=-`, '-f', 'null', '-');
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '', t = 0;
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    readline.createInterface({ input: p.stdout }).on('line', line => {
      let m;
      if ((m = /pts_time:([\d.]+)/.exec(line))) {
        t = Number(m[1]);
        onProgress(Math.min(1, t / v.duration));
      } else if ((m = /lavfi\.scene_score=([\d.]+)/.exec(line))) {
        const i = Math.min(n - 1, Math.floor(t));
        const s = Number(m[1]);
        if (i >= 0) { sum[i] += s; cnt[i]++; }
        if (!long && s >= 0.3 && t > 0.3 && t < v.duration - 0.3 && (!cuts.length || t - cuts[cuts.length - 1] > 0.3)) cuts.push(t);
      }
    });
    p.on('error', reject);
    p.on('close', code => {
      if (code !== 0) return reject(new Error(err.trim() || 'Video analysis failed'));
      const motion = new Float32Array(n);
      let last = 0; // seconds with no sampled frame inherit the previous value
      for (let i = 0; i < n; i++) { if (cnt[i]) last = sum[i] / cnt[i]; motion[i] = last; }
      resolve({ motion, cuts });
    });
  });
}

// Loudness (RMS) per second and per 50 ms, from a mono 8 kHz PCM stream.
function analyseAudio(v) {
  return new Promise(resolve => {
    const n = Math.ceil(v.duration);
    const audio = new Float32Array(n);
    const fine = new Float32Array(Math.ceil(v.duration * FINE_HZ));
    if (!v.hasAudio) return resolve({ audio, fine });
    const RATE = 8000, BIN = RATE / FINE_HZ;
    const p = spawn('ffmpeg', ['-v', 'error', '-nostdin', '-i', v.src, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    let sec = 0, count = 0, sumsq = 0, bin = 0, bcount = 0, bsum = 0, carry = null;
    p.stdout.on('data', chunk => {
      if (carry) { chunk = Buffer.concat([carry, chunk]); carry = null; }
      const usable = chunk.length - (chunk.length % 2);
      if (usable < chunk.length) carry = chunk.subarray(usable);
      for (let i = 0; i < usable; i += 2) {
        const s = chunk.readInt16LE(i) / 32768, sq = s * s;
        sumsq += sq; bsum += sq;
        if (++bcount === BIN) { if (bin < fine.length) fine[bin] = Math.sqrt(bsum / BIN); bin++; bcount = 0; bsum = 0; }
        if (++count === RATE) { if (sec < n) audio[sec] = Math.sqrt(sumsq / RATE); sec++; count = 0; sumsq = 0; }
      }
    });
    const done = () => {
      if (count > RATE / 4 && sec < n) audio[sec] = Math.sqrt(sumsq / count);
      resolve({ audio, fine });
    };
    p.on('error', done);
    p.on('close', done);
  });
}

// Word-level transcript via the optional Python helper. Resolves null when
// transcription is unavailable or fails — the app then works without speech.
const speechAvailable = () => SPEECH_MODEL !== 'off' && fs.existsSync(SPEECH_PY);
let speechChain = Promise.resolve(); // one transcription at a time
function transcribe(v, onProgress) {
  if (!v.hasAudio || !speechAvailable()) return Promise.resolve(null);
  const job = () => new Promise(resolve => {
    const p = spawn(SPEECH_PY, [path.join(__dirname, 'transcribe.py'), v.src, SPEECH_MODEL, SPEECH_MODEL_DIR],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let result = null, err = '';
    p.stderr.on('data', d => { err = (err + d).slice(-1000); });
    readline.createInterface({ input: p.stdout }).on('line', line => {
      if (line.startsWith('P ')) onProgress(Math.min(1, Number(line.slice(2)) / v.duration));
      else if (line.startsWith('J ')) { try { result = JSON.parse(line.slice(2)); } catch {} }
    });
    p.on('error', () => resolve(null));
    p.on('close', code => {
      if (code !== 0) console.error('transcription failed:', err.trim().split('\n').pop());
      onProgress(1);
      resolve(code === 0 ? result : null);
    });
  });
  const out = speechChain.then(job, job);
  speechChain = out.catch(() => {});
  return out;
}

// Group words into sentences (punctuation, long gaps, or a length cap).
function buildSentences(words, duration) {
  const raw = [];
  let cur = null;
  words.forEach((w, i) => {
    if (!cur) cur = { i0: i, start: w[0] };
    const next = words[i + 1];
    const gap = next ? next[0] - w[1] : Infinity;
    const dur = w[1] - cur.start;
    if (/[.!?…。！？]["')\]]?$/.test(w[2]) || gap > 0.7 || (dur > 10 && (gap > 0.25 || /[,;:]$/.test(w[2]))) || dur > 15) {
      raw.push({ i0: cur.i0, i1: i, start: cur.start, end: w[1] });
      cur = null;
    }
  });
  // Pad a little so the first/last sounds are not clipped, without touching neighbours.
  return raw.map((s, k) => ({
    i0: s.i0, i1: s.i1,
    start: r2(Math.max(s.start - 0.1, k ? (raw[k - 1].end + s.start) / 2 : 0)),
    end: r2(Math.min(s.end + 0.15, k < raw.length - 1 ? (s.end + raw[k + 1].start) / 2 : duration)),
  }));
}

// Quiet stretches (>= 0.2 s) relative to this footage's own loudness range.
function findPauses(fine) {
  if (fine.length < FINE_HZ) return [];
  const db = Float32Array.from(fine, x => 20 * Math.log10(x + 1e-5));
  const sorted = Float32Array.from(db).sort();
  const lo = sorted[Math.floor(sorted.length * 0.1)], hi = sorted[Math.floor(sorted.length * 0.95)];
  if (hi - lo < 8) return []; // steady sound (music, constant noise): no natural pauses
  const thr = lo + 0.3 * (hi - lo);
  const out = [];
  let from = -1;
  for (let i = 0; i <= db.length; i++) {
    const quiet = i < db.length && db[i] < thr;
    if (quiet && from < 0) from = i;
    else if (!quiet && from >= 0) { if (i - from >= 4) out.push([from / FINE_HZ, i / FINE_HZ]); from = -1; }
  }
  return out;
}

// Good places to start or end a moment, best first: sentence boundaries (1),
// scene cuts (2), pauses in the sound (3), word boundaries (4).
function buildSnaps(v) {
  const starts = [], ends = [];
  if (v.speech) for (const s of v.speech.sentences) { starts.push({ t: s.start, tier: 1 }); ends.push({ t: s.end, tier: 1 }); }
  for (const c of v.cuts) { // start on the first frame of the new shot, end just before it
    starts.push({ t: Math.ceil(c * 100) / 100, tier: 2 });
    ends.push({ t: r2(Math.floor(c * 100) / 100 - 0.01), tier: 2 });
  }
  for (const [a, b] of v.pauses) {
    starts.push({ t: r2(Math.max(a, b - 0.08)), tier: 3 });
    ends.push({ t: r2(Math.min(b, a + 0.12)), tier: 3 });
  }
  if (v.speech) for (const w of v.speech.words) { starts.push({ t: r2(Math.max(0, w[0] - 0.03)), tier: 4 }); ends.push({ t: r2(w[1] + 0.05), tier: 4 }); }
  const tidy = arr => arr.filter(x => x.t >= 0 && x.t <= v.duration).sort((x, y) => x.t - y.t);
  return { starts: tidy(starts), ends: tidy(ends) };
}

function nearestSnap(list, t, lo, hi, radius) {
  for (let tier = 1; tier <= 4; tier++) {
    // sentence ends and scene cuts are worth reaching further for
    const r = tier <= 2 ? radius * 2 : tier === 4 ? Math.min(radius, 0.4) : radius;
    let best = null;
    for (const s of list) {
      if (s.t > t + r) break;
      if (s.tier !== tier || s.t < t - r || s.t < lo || s.t > hi) continue;
      if (best === null || Math.abs(s.t - t) < Math.abs(best - t)) best = s.t;
    }
    if (best !== null) return best;
  }
  return null;
}

// Map values to their percentile rank (0..1) so loudness and motion are comparable.
function rankNormalise(arr) {
  const sorted = Float32Array.from(arr).sort();
  const out = new Float32Array(arr.length);
  if (!arr.length || sorted[0] === sorted[sorted.length - 1]) return out;
  for (let i = 0; i < arr.length; i++) {
    let lo = 0, hi = sorted.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < arr[i]) lo = mid + 1; else hi = mid; }
    out[i] = lo / (sorted.length - 1);
  }
  return out;
}

async function analyse(v) {
  v.status = 'analyzing';
  v.progress = 0;
  const useSpeech = v.hasAudio && speechAvailable();
  let pm = 0, ps = 0;
  const update = () => { v.progress = Math.min(0.99, useSpeech ? 0.5 * pm + 0.5 * ps : pm); };
  const [{ motion, cuts }, { audio, fine }, transcript] = await Promise.all([
    analyseMotion(v, p => { pm = p; update(); }),
    analyseAudio(v),
    transcribe(v, p => { ps = p; update(); }),
  ]);
  const m = rankNormalise(motion), a = rankNormalise(audio);
  const audioUseful = v.hasAudio && a.some(x => x > 0);
  const scores = new Float32Array(m.length);
  for (let i = 0; i < scores.length; i++) scores[i] = audioUseful ? 0.6 * a[i] + 0.4 * m[i] : m[i];
  v.scores = scores;
  v.fine = fine;
  v.cuts = cuts;
  v.pauses = findPauses(fine);
  v.speech = null;
  if (transcript && transcript.words && transcript.words.length) {
    const words = transcript.words.filter(w => w[0] < v.duration);
    v.speech = { language: transcript.language, words };
  }
  finishAnalysis(v);
  saveAnalysis(v);
}

function finishAnalysis(v) {
  if (v.speech) v.speech.sentences = buildSentences(v.speech.words, v.duration);
  v.snaps = buildSnaps(v);
  v.status = 'ready';
  v.progress = 1;
}

// ---------- saved state (survives a restart) ----------
const writeJson = (file, data) => { try { fs.writeFileSync(file + '.tmp', JSON.stringify(data)); fs.renameSync(file + '.tmp', file); } catch (e) { console.error('save failed', file, e.message); } };
const saveMeta = v => writeJson(path.join(v.dir, 'meta.json'), {
  id: v.id, name: v.name, file: path.basename(v.src), created: v.created, duration: v.duration, width: v.width, height: v.height, hasAudio: v.hasAudio, music: v.music || null,
});
const saveAnalysis = v => writeJson(path.join(v.dir, 'analysis.json'), {
  scores: Array.from(v.scores, x => Math.round(x * 1000) / 1000),
  fine: Buffer.from(v.fine.buffer, v.fine.byteOffset, v.fine.byteLength).toString('base64'),
  cuts: v.cuts, pauses: v.pauses,
  speech: v.speech ? { language: v.speech.language, words: v.speech.words } : null,
});
const saveJob = (v, j) => writeJson(path.join(v.dir, `${j.id}.job.json`), j);

function loadState() {
  let restored = 0, resumed = 0;
  for (const name of fs.readdirSync(DATA)) {
    if (!ID_RE.test(name)) continue;
    const dir = path.join(DATA, name);
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      const src = path.join(dir, path.basename(meta.file));
      if (!fs.existsSync(src)) continue;
      const v = { id: name, dir, src, name: meta.name, created: meta.created, duration: meta.duration, width: meta.width, height: meta.height, hasAudio: meta.hasAudio, music: meta.music, status: 'analyzing', progress: 0 };
      const af = path.join(dir, 'analysis.json');
      if (fs.existsSync(af)) {
        const a = JSON.parse(fs.readFileSync(af, 'utf8'));
        const buf = Buffer.from(a.fine, 'base64');
        v.scores = Float32Array.from(a.scores);
        v.fine = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
        v.cuts = a.cuts; v.pauses = a.pauses; v.speech = a.speech;
        finishAnalysis(v);
        v.analysis = Promise.resolve();
        restored++;
      } else { // the restart interrupted its analysis: run it again
        v.analysis = analyse(v).catch(e => { v.status = 'error'; v.error = String(e.message || e).split('\n').pop(); });
        resumed++;
      }
      videos.set(name, v);
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.job.json')) continue;
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (j.url && fs.existsSync(path.join(dir, `${j.id}.mp4`))) jobs.set(j.id, j);
      }
    } catch {} // folders from before saved state, or half-written ones, are skipped
  }
  if (restored || resumed) console.log(`restored ${restored} video(s), re-analysing ${resumed}`);
}

// ---------- moment selection ----------
function avgScore(v, a, b) {
  const s = v.scores;
  const i0 = Math.max(0, Math.floor(a)), i1 = Math.min(s.length, Math.max(i0 + 1, Math.ceil(b)));
  let t = 0;
  for (let i = i0; i < i1; i++) t += s[i];
  return t / Math.max(1, i1 - i0);
}

// Talking footage: build moments out of whole sentences.
function pickSpeech(v, target, style) {
  const S = v.speech.sentences;
  const spoken = S.reduce((t, s) => t + (s.end - s.start), 0);
  if (S.length < 3 || spoken < 0.2 * v.duration) return null;
  const single = style === 'single';
  const seg = single ? target : target <= 15 ? 5 : target <= 30 ? 8 : 10;
  const minD = single ? target * 0.6 : seg * 0.5, maxD = single ? target + 0.5 : seg * 1.6;
  const cands = [];
  for (let i = 0; i < S.length; i++) {
    for (let j = i; j < S.length; j++) {
      if (j > i && S[j].start - S[j - 1].end > 1.5) break; // don't bridge dead air
      const d = S[j].end - S[i].start;
      if (d > maxD) break;
      if (d < minD) continue;
      const wps = (S[j].i1 - S[i].i0 + 1) / d;
      const score = (avgScore(v, S[i].start, S[j].end) + 0.15 * Math.min(1, wps / 3.5)) * (0.85 + 0.15 * Math.min(1, d / seg));
      cands.push({ start: S[i].start, end: S[j].end, d, score });
    }
  }
  cands.sort((x, y) => y.score - x.score);
  const picked = [];
  let total = 0;
  for (const c of cands) {
    if (total >= target - 1.5) break;
    if (total + c.d > target + 0.5) continue;
    if (picked.some(p => c.start < p.end && p.start < c.end)) continue;
    picked.push(c);
    total += c.d;
    if (single) break;
  }
  if (!picked.length || total < target * 0.5) return null;
  return picked.sort((x, y) => x.start - y.start).map(p => ({ start: p.start, len: r2(p.end - p.start) }));
}

// Any footage: the highest-scoring fixed windows.
function pickWindows(v, target, style) {
  const D = v.duration;
  const segLen = style === 'single' ? target : target <= 15 ? 3 : target <= 30 ? 5 : 6;
  const want = style === 'single' ? 1 : Math.round(target / segLen);
  const s = v.scores;
  const prefix = new Float64Array(s.length + 1);
  for (let i = 0; i < s.length; i++) prefix[i + 1] = prefix[i] + s[i];
  const maxStart = Math.floor(D - segLen);
  const cands = [];
  for (let t = 0; t <= maxStart; t++) cands.push({ start: t, score: (prefix[Math.min(s.length, t + segLen)] - prefix[t]) / segLen });
  cands.sort((x, y) => y.score - x.score);
  const picked = [];
  // First spread the strongest moments apart; then fill what's left purely by
  // score, so footage next to a strong moment beats a weak moment elsewhere.
  const best = cands.length ? cands[0].score : 0;
  for (const [gap, floor] of [[segLen, 0.75 * best], [0, 0]]) {
    for (const c of cands) {
      if (picked.length >= want) break;
      if (c.score < floor) break;
      if (picked.every(p => c.start + segLen + gap <= p.start || p.start + segLen + gap <= c.start)) picked.push(c);
    }
  }
  picked.sort((x, y) => x.start - y.start);
  const merged = [];
  for (const p of picked) {
    const last = merged[merged.length - 1];
    if (last && last.start + last.len === p.start) last.len += segLen;
    else merged.push({ start: p.start, len: segLen });
  }
  return merged;
}

// Move every boundary to the nearest natural cut point (within `radius` seconds).
function snapSegments(v, segs, target, radius = 1) {
  const out = [];
  segs.forEach((seg, i) => {
    let s = seg.start, e = seg.start + seg.len;
    const lo = out.length ? out[out.length - 1].end : 0;
    const hi = i < segs.length - 1 ? segs[i + 1].start : v.duration;
    const ns = nearestSnap(v.snaps.starts, s, lo, e - 1, radius);
    if (ns !== null) s = ns;
    const ne = nearestSnap(v.snaps.ends, e, s + 1, hi, radius);
    if (ne !== null) e = ne;
    s = Math.max(lo, s); e = Math.min(v.duration, e);
    const last = out[out.length - 1];
    if (last && s - last.end <= 0.15) last.end = e; // touching moments become one
    else out.push({ start: s, end: e });
  });
  // If snapping made the clip longer than asked for, pull the weakest endings in.
  let total = out.reduce((t, x) => t + x.end - x.start, 0);
  if (target && total > target + 0.5) {
    for (const x of [...out].sort((p, q) => avgScore(v, p.start, p.end) - avgScore(v, q.start, q.end))) {
      if (total <= target + 0.5) break;
      const want = Math.max(x.start + 1, x.end - (total - target));
      const ne = nearestSnap(v.snaps.ends, want, x.start + 1, x.end - 0.1, 1);
      if (ne !== null) { total -= x.end - ne; x.end = ne; }
    }
  }
  return out.map(x => ({ start: r2(x.start), len: r2(x.end - x.start) }));
}

function pickSegments(v, target, style) {
  if (v.duration <= target + 0.5) return [{ start: 0, len: r2(v.duration) }];
  const spoken = v.speech ? pickSpeech(v, target, style) : null;
  return snapSegments(v, spoken || pickWindows(v, target, style), target);
}

// ---------- captions ----------
const ASPECTS = { '9:16': [1080, 1920], '1:1': [1080, 1080], '4:5': [1080, 1350], '16:9': [1920, 1080] };

function outputSize(v, aspect) {
  if (ASPECTS[aspect]) return ASPECTS[aspect];
  const k = Math.min(1, 1920 / Math.max(v.width, v.height));
  return [2 * Math.trunc((k * v.width) / 2), 2 * Math.trunc((k * v.height) / 2)];
}

// Caption looks. `name` is the font's family name inside the file in public/fonts;
// `scale` evens out how big each font looks, `width` is how wide its letters run.
const CAP_FONTS = {
  classic: { name: CAPTION_FONT, bold: -1, scale: 1, width: 1 },
  modern: { name: 'Poppins ExtraBold', bold: 0, scale: 1.35, width: 1.2 },
  impact: { name: 'Anton', bold: 0, scale: 1.35, width: 0.8 },
  tall: { name: 'Bebas Neue', bold: 0, scale: 1.3, width: 0.75 },
  comic: { name: 'Bangers', bold: 0, scale: 1.45, width: 0.9 },
  serif: { name: 'DM Serif Display', bold: 0, scale: 1.3, width: 1 },
};
// ASS colours are BGR. `box` draws the text on a solid plate instead of an outline.
const CAP_COLORS = {
  yellow: { text: 'FFFFFF', hl: '3CE1FF', edge: '000000' },
  green: { text: 'FFFFFF', hl: '88FF4D', edge: '000000' },
  pink: { text: 'FFFFFF', hl: '8A5CFF', edge: '000000' },
  gold: { text: '3CE1FF', hl: 'FFFFFF', edge: '000000' },
  plain: { text: 'FFFFFF', hl: 'FFFFFF', edge: '000000' },
  box: { text: '101010', hl: 'FF5C7C', edge: 'FFFFFF', box: true },
};
const CAP_SIZES = { s: 0.8, m: 1, l: 1.25 };
const CAP_POS = ['bottom', 'middle', 'top'];
const FONTS_DIR = path.join(PUBLIC, 'fonts');

const assTime = t => {
  const cs = Math.max(0, Math.round(t * 100));
  const p = n => String(n).padStart(2, '0');
  return `${Math.floor(cs / 360000)}:${p(Math.floor(cs / 6000) % 60)}:${p(Math.floor(cs / 100) % 60)}.${p(cs % 100)}`;
};
const assText = s => s.replace(/[{}\\]/g, '').replace(/\s+/g, ' ');

// Short caption lines timed to the clip, with the word being spoken highlighted,
// plus an optional title over the opening seconds. `offsets[i]` is where moment i starts in the clip.
function buildAss(v, segments, offsets, W, H, { captions, edits = {}, title = '', total, style = {} }) {
  const wide = W > H;
  const font = CAP_FONTS[style.font] || CAP_FONTS.classic, col = CAP_COLORS[style.color] || CAP_COLORS.yellow;
  const mul = CAP_SIZES[style.size] || 1, pos = CAP_POS.includes(style.pos) ? style.pos : 'bottom';
  const base = Math.round(wide ? H * 0.062 : W * 0.074); // the title keeps this size whatever the caption size
  const size = Math.round(base * font.scale * mul);
  const maxChars = Math.max(8, Math.round((wide ? 34 : 18) / mul / font.width)), maxWords = wide ? 6 : 4;
  const align = pos === 'top' ? 8 : pos === 'middle' ? 5 : 2;
  const marginV = Math.round(H * (pos === 'top' ? (title ? 0.26 : 0.12) : wide ? 0.08 : 0.17));
  const edge = col.box ? Math.round(size * 0.18) : Math.max(3, Math.round(size * 0.09));
  const head = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Title,${font.name},${Math.round(base * font.scale * 1.15)},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,${font.bold},0,0,0,100,100,0,0,1,${Math.max(3, Math.round(base * 0.1))},${Math.round(base * 0.05)},8,${Math.round(W * 0.07)},${Math.round(W * 0.07)},${Math.round(H * (wide ? 0.07 : 0.11))},1`,
    `Style: Cap,${font.name},${size},&H00${col.text},&H00${col.text},&H00${col.edge},&H96000000,${font.bold},0,0,0,100,100,0,0,${col.box ? 3 : 1},${edge},${col.box ? 0 : Math.round(size * 0.04)},${align},${Math.round(W * 0.06)},${Math.round(W * 0.06)},${marginV},1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const events = [];
  if (title) events.push(`Dialogue: 1,${assTime(0.15)},${assTime(Math.min(3.4, Math.max(1, total - 0.2)))},Title,,0,0,0,,{\\fad(250,350)}${assText(title)}`);
  segments.forEach((seg, si) => {
    if (!captions || !v.speech) return;
    const offset = offsets[si];
    const segEnd = seg.start + seg.len;
    const words = v.speech.words
      .map((w, i) => ({ w, text: assText(edits[i] !== undefined ? edits[i] : w[2]).trim() }))
      .filter(x => (x.w[0] + x.w[1]) / 2 >= seg.start && (x.w[0] + x.w[1]) / 2 <= segEnd && x.text)
      .map(({ w, text }) => ({ s: offset + Math.max(0, w[0] - seg.start), e: offset + Math.min(seg.len, w[1] - seg.start), text }));
    const groups = [];
    let g = [];
    words.forEach((w, i) => {
      g.push(w);
      const next = words[i + 1];
      const chars = g.reduce((n, x) => n + x.text.length + 1, 0);
      if (!next || g.length >= maxWords || chars + next.text.length > maxChars || next.s - w.e > 0.5 || /[.!?…。！？]["')\]]?$/.test(w.text)) { groups.push(g); g = []; }
    });
    groups.forEach((grp, gi) => {
      const nextStart = gi < groups.length - 1 ? groups[gi + 1][0].s : offset + seg.len;
      const groupEnd = Math.min(grp[grp.length - 1].e + 0.3, nextStart);
      grp.forEach((w, wi) => {
        const from = wi === 0 ? w.s : grp[wi].s, to = wi < grp.length - 1 ? grp[wi + 1].s : groupEnd;
        if (to - from < 0.01) return;
        const text = grp.map((x, xi) => (xi === wi && col.hl !== col.text ? `{\\c&H${col.hl}&}${x.text}{\\c&H${col.text}&}` : x.text)).join(' ');
        events.push(`Dialogue: 0,${assTime(from)},${assTime(to)},Cap,,0,0,0,,${text}`);
      });
    });
  });
  return events.length ? head.concat(events).join('\n') + '\n' : null;
}

// ---------- rendering ----------
// Piecewise-linear ffmpeg expression through tracker keys [[t, cx, cy], ...].
function trackExpr(keys, idx) {
  let e = keys[keys.length - 1][idx].toFixed(4);
  for (let k = keys.length - 2; k >= 0; k--) {
    const t0 = keys[k][0], t1 = keys[k + 1][0], a = keys[k][idx], b = keys[k + 1][idx];
    if (t1 <= t0) continue;
    e = `if(lt(t,${t1.toFixed(2)}),${a.toFixed(4)}+(${((b - a) / (t1 - t0)).toFixed(5)})*(t-${t0.toFixed(2)}),${e})`;
  }
  return e;
}

function videoChain(aspect, fit, subjects) {
  const tail = 'setsar=1,fps=30,format=yuv420p';
  if (aspect === 'original') {
    const k = 'min(1,1920/max(iw,ih))';
    return i => `[${i}:v]scale=w='2*trunc(${k}*iw/2)':h='2*trunc(${k}*ih/2)',${tail}[v${i}]`;
  }
  const [W, H] = ASPECTS[aspect];
  const bw = 2 * Math.round(W / 8), bh = 2 * Math.round(H / 8);
  if (fit === 'fit') {
    return i => `[${i}:v]split[bg${i}][fg${i}];` +
      `[bg${i}]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},boxblur=8:2,scale=${W}:${H}[bb${i}];` +
      `[fg${i}]scale=${W}:${H}:force_original_aspect_ratio=decrease[ff${i}];` +
      `[bb${i}][ff${i}]overlay=(W-w)/2:(H-h)/2,${tail}[v${i}]`;
  }
  return i => {
    const keys = subjects && subjects[i] && subjects[i].keys;
    const pos = keys ? `:x='max(0,min(iw-ow,(${trackExpr(keys, 1)})*iw-ow/2))':y='max(0,min(ih-oh,(${trackExpr(keys, 2)})*ih-oh/2))'` : '';
    return `[${i}:v]crop=w='min(iw,ih*${W}/${H})':h='min(ih,iw*${H}/${W})'${pos},scale=${W}:${H},${tail}[v${i}]`;
  };
}

const filterPath = p => p.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");

// Where the subject is in each moment (null when tracking is unavailable or not needed).
function trackSubjects(v, segments, aspect, fit) {
  if (fit !== 'fill' || !ASPECTS[aspect] || !fs.existsSync(SPEECH_PY) || !fs.existsSync(FACE_MODEL)) return Promise.resolve(null);
  const [W, H] = ASPECTS[aspect];
  const cw = Math.min(1, (v.height * W) / H / v.width), ch = Math.min(1, (v.width * H) / W / v.height);
  if (cw > 0.97 && ch > 0.97) return Promise.resolve(null); // nothing to crop
  return run(SPEECH_PY, [TRACK_PY, v.src, FACE_MODEL, String(v.width), String(v.height), cw.toFixed(4), ch.toFixed(4), JSON.stringify(segments)])
    .then(out => { const r = JSON.parse(out.trim().split('\n').pop()); return r.length === segments.length ? r : null; })
    .catch(e => { console.error('tracking failed:', String(e.message).split('\n').pop()); return null; });
}

function musicFile(v, choice) {
  if (MUSIC[choice]) return path.join(PUBLIC, 'music', MUSIC[choice]);
  if (choice === 'custom' && v.music && fs.existsSync(path.join(v.dir, v.music))) return path.join(v.dir, v.music);
  return null;
}

function render(v, job, segments, out, subjects) {
  return new Promise((resolve, reject) => {
    const o = job.opts, n = segments.length;
    const args = ['-v', 'error', '-nostdin', '-y'];
    const chain = videoChain(o.aspect, o.fit, subjects);
    const parts = [];
    const minLen = Math.min(...segments.map(s => s.len));
    const fade = o.transitions === 'fade';
    const xf = fade && n > 1 ? Math.min(0.35, minLen / 3) : 0; // overlap between moments
    const af = 0.04; // tiny audio fade at every hard cut, to avoid clicks
    segments.forEach((seg, i) => {
      args.push('-ss', String(seg.start), '-t', String(seg.len), '-i', v.src);
      parts.push(chain(i));
      if (v.hasAudio) {
        const edge = xf ? '' : `afade=t=in:d=${af},afade=t=out:st=${Math.max(0, seg.len - af).toFixed(2)}:d=${af},`;
        parts.push(`[${i}:a]${edge}aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
      }
    });
    // join the moments: straight cuts, or cross-fades
    const offsets = [];
    let total = 0;
    segments.forEach((seg, i) => { offsets.push(total); total += seg.len - (i < n - 1 ? xf : 0); });
    let vl = 'vj', al = v.hasAudio ? 'aj' : null;
    if (xf) {
      let cv = 'v0', ca = 'a0';
      for (let i = 1; i < n; i++) {
        const last = i === n - 1;
        parts.push(`[${cv}][v${i}]xfade=transition=fade:duration=${xf.toFixed(3)}:offset=${offsets[i].toFixed(3)}[${last ? 'vj' : 'xv' + i}]`);
        cv = 'xv' + i;
        if (v.hasAudio) { parts.push(`[${ca}][a${i}]acrossfade=d=${xf.toFixed(3)}:c1=tri:c2=tri[${last ? 'aj' : 'xa' + i}]`); ca = 'xa' + i; }
      }
    } else {
      const labels = segments.map((_, i) => `[v${i}]` + (v.hasAudio ? `[a${i}]` : '')).join('');
      parts.push(`${labels}concat=n=${n}:v=1:a=${v.hasAudio ? 1 : 0}[vj]${v.hasAudio ? '[aj]' : ''}`);
    }
    // titles and captions
    const [W, H] = outputSize(v, o.aspect);
    const ass = buildAss(v, segments, offsets, W, H, { captions: o.captions, edits: o.wordEdits, title: o.title, total, style: { font: o.capFont, color: o.capColor, size: o.capSize, pos: o.capPos } });
    job.captioned = !!(o.captions && v.speech && ass && /,Cap,/.test(ass));
    if (ass) {
      const assFile = out.replace(/\.mp4$/, '.ass');
      fs.writeFileSync(assFile, ass);
      parts.push(`[${vl}]ass='${filterPath(assFile)}':fontsdir='${filterPath(FONTS_DIR)}'[vt]`);
      vl = 'vt';
    }
    if (fade) {
      const fo = Math.min(0.4, total / 4);
      parts.push(`[${vl}]fade=t=in:d=0.3,fade=t=out:st=${(total - fo).toFixed(2)}:d=${fo.toFixed(2)}[vf]`);
      vl = 'vf';
    }
    // music bed, kept low under speech
    const music = musicFile(v, o.music);
    if (music) {
      args.push('-stream_loop', '-1', '-i', music);
      const gain = v.speech ? 0.14 : v.hasAudio ? 0.45 : 0.8;
      parts.push(`[${n}:a]atrim=0:${total.toFixed(2)},asetpts=PTS-STARTPTS,aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${gain},afade=t=in:d=0.4,afade=t=out:st=${Math.max(0, total - 1).toFixed(2)}:d=1[mu]`);
      if (al) {
        parts.push(`[${al}]volume=${v.speech ? 1 : 0.7}[av];[av][mu]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[am]`);
        al = 'am';
      } else al = 'mu';
      job.music = true;
    }
    if (fade && al) {
      const fo = Math.min(0.4, total / 4);
      parts.push(`[${al}]afade=t=out:st=${(total - fo).toFixed(2)}:d=${fo.toFixed(2)}[af]`);
      al = 'af';
    }
    args.push('-filter_complex', parts.join(';'), '-map', `[${vl}]`);
    if (al) args.push('-map', `[${al}]`, '-c:a', 'aac', '-b:a', '160k');
    args.push('-t', total.toFixed(2), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-movflags', '+faststart',
      '-progress', 'pipe:1', '-nostats', out);
    job.duration = r2(total);
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    readline.createInterface({ input: p.stdout }).on('line', line => {
      const m = /^out_time_us=(\d+)/.exec(line);
      if (m) job.progress = Math.min(0.99, 0.1 + 0.9 * (Number(m[1]) / 1e6 / total));
    });
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve() : reject(new Error(err.trim() || 'Render failed'))));
  });
}

let renderChain = Promise.resolve(); // one render at a time
function queueRender(fn) {
  const out = renderChain.then(fn, fn);
  renderChain = out.catch(() => {});
  return out;
}

// kind "moments": analyse and propose moments. kind "clip": (propose and) render.
async function runJob(job) {
  const v = videos.get(job.videoId);
  try {
    job.status = 'analyzing';
    await v.analysis;
    if (v.status !== 'ready') throw new Error(v.error || 'Analysis failed');
    const segments = job.segments || pickSegments(v, job.opts.length, job.opts.style);
    job.segments = segments;
    if (job.kind === 'clip') {
      job.status = 'queued';
      job.progress = 0;
      await queueRender(async () => {
        job.status = 'rendering';
        const file = `${job.id}.mp4`;
        const subjects = await trackSubjects(v, segments, job.opts.aspect, job.opts.fit);
        job.followed = !!subjects && subjects.some(x => x.kind !== 'none');
        job.progress = 0.1;
        await render(v, job, segments, path.join(v.dir, file), subjects);
        job.url = `/media/${v.id}/${file}`;
      });
    }
    if (job.duration === undefined) job.duration = r2(segments.reduce((t, s) => t + s.len, 0));
    job.progress = 1;
    job.status = 'done';
    if (job.kind === 'clip') saveJob(v, job);
  } catch (e) {
    job.status = 'error';
    job.error = String(e.message || e).split('\n').pop();
    console.error('job failed', job.id, e.message);
  }
}

// ---------- routes ----------
function handleUpload(req, res, url) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_UPLOAD) { json(res, 413, { error: 'That file is too large (2 GB max).' }); return req.destroy(); }
  const name = String(url.searchParams.get('name') || 'video.mp4').slice(0, 200);
  const extMatch = /\.(mp4|mov|m4v|webm|mkv|avi|3gp|mts|ts)$/i.exec(name);
  const id = newId();
  const dir = path.join(DATA, id);
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, 'source' + (extMatch ? extMatch[0].toLowerCase() : '.mp4'));
  const ws = fs.createWriteStream(src);
  let bytes = 0, failed = false;
  const fail = (code, msg) => {
    if (failed) return;
    failed = true;
    ws.destroy();
    fs.rm(dir, { recursive: true, force: true }, () => {});
    if (!res.headersSent) json(res, code, { error: msg });
    req.destroy();
  };
  req.on('data', d => { bytes += d.length; if (bytes > MAX_UPLOAD) fail(413, 'That file is too large (2 GB max).'); });
  req.on('aborted', () => fail(400, 'Upload interrupted.'));
  req.on('error', () => fail(400, 'Upload interrupted.'));
  ws.on('error', () => fail(500, 'Could not store the upload.'));
  req.pipe(ws);
  ws.on('finish', async () => {
    if (failed) return;
    try {
      const info = await probe(src);
      const v = { id, dir, src, name, status: 'analyzing', progress: 0, created: Date.now(), ...info };
      v.analysis = analyse(v).catch(e => { v.status = 'error'; v.error = String(e.message || e).split('\n').pop(); console.error('analysis failed', e.message); });
      videos.set(id, v);
      saveMeta(v);
      json(res, 200, publicVideo(v));
    } catch (e) {
      fail(400, /No video track|duration/.test(e.message) ? e.message : 'That file could not be read as a video.');
    }
  });
}

// The user's own music track for a video (raw request body).
function handleMusic(req, res, v) {
  if (Number(req.headers['content-length'] || 0) > MAX_MUSIC) { json(res, 413, { error: 'That music file is too large (40 MB max).' }); return req.destroy(); }
  const tmp = path.join(v.dir, 'music.upload');
  const ws = fs.createWriteStream(tmp);
  let bytes = 0, failed = false;
  const fail = (code, msg) => { if (failed) return; failed = true; ws.destroy(); fs.rm(tmp, { force: true }, () => {}); if (!res.headersSent) json(res, code, { error: msg }); req.destroy(); };
  req.on('data', d => { bytes += d.length; if (bytes > MAX_MUSIC) fail(413, 'That music file is too large (40 MB max).'); });
  req.on('aborted', () => fail(400, 'Upload interrupted.'));
  req.on('error', () => fail(400, 'Upload interrupted.'));
  ws.on('error', () => fail(500, 'Could not store the music.'));
  req.pipe(ws);
  ws.on('finish', async () => {
    if (failed) return;
    try {
      const info = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', tmp]));
      if (!(info.streams || []).some(x => x.codec_type === 'audio')) throw new Error('no audio');
      fs.renameSync(tmp, path.join(v.dir, 'music.bin'));
      v.music = 'music.bin';
      saveMeta(v);
      json(res, 200, { ok: true });
    } catch { fail(400, 'That file could not be read as music.'); }
  });
}

const publicVideo = v => ({
  id: v.id, name: v.name, status: v.status, progress: v.progress, duration: v.duration, width: v.width, height: v.height,
  hasAudio: v.hasAudio, hasSpeech: !!v.speech, hasMusic: !!v.music, error: v.error,
});

// Everything the moment editor needs: interest curve, loudness envelope, cut points, words.
function analysisData(v) {
  const bins = Math.min(160, v.scores.length), curve = [];
  for (let b = 0; b < bins; b++) {
    const from = Math.floor((b * v.scores.length) / bins), to = Math.max(from + 1, Math.floor(((b + 1) * v.scores.length) / bins));
    let mx = 0;
    for (let i = from; i < to; i++) mx = Math.max(mx, v.scores[i]);
    curve.push(r2(mx));
  }
  let peak = 1e-6;
  for (const x of v.fine) if (x > peak) peak = x;
  const wave = Buffer.from(Uint8Array.from(v.fine, x => Math.round(255 * Math.sqrt(x / peak)))).toString('base64');
  const ts = arr => [...new Set(arr.filter(s => s.tier <= 3).map(s => s.t))];
  return {
    duration: v.duration, curve, wave, waveHz: FINE_HZ,
    snaps: { starts: ts(v.snaps.starts), ends: ts(v.snaps.ends) },
    cuts: v.cuts.map(r2),
    words: v.speech ? v.speech.words : [],
    language: v.speech ? v.speech.language : null,
  };
}

function cleanSegments(v, raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 40) return null;
  const out = [];
  for (const s of raw) {
    const start = Number(s && s.start), len = Number(s && s.len);
    if (!Number.isFinite(start) || !Number.isFinite(len) || start < 0 || len < 0.3 || start >= v.duration) return null;
    out.push({ start: r2(start), len: r2(Math.min(len, v.duration - start)) });
  }
  if (out.reduce((t, s) => t + s.len, 0) > 600) return null;
  return out;
}

const publicJob = j => ({ id: j.id, kind: j.kind, status: j.status, progress: j.progress, segments: j.segments, url: j.url, duration: j.duration, captioned: !!j.captioned, followed: !!j.followed, music: !!j.music, error: j.error, opts: j.opts });

function frame(res, v, t) {
  const p = spawn('ffmpeg', ['-v', 'error', '-nostdin', '-ss', String(t), '-i', v.src, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '6', '-f', 'mjpeg', '-'],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  const chunks = [];
  p.stdout.on('data', d => chunks.push(d));
  p.on('error', () => json(res, 500, { error: 'Frame failed' }));
  p.on('close', () => {
    const buf = Buffer.concat(chunks);
    if (!buf.length) return json(res, 404, { error: 'No frame' });
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600' });
    res.end(buf);
  });
}

// ---------- passcode gate ----------
const AUTH_TOKEN = PASSCODE ? crypto.createHmac('sha256', PASSCODE).update('clipforge-session').digest('hex') : '';
const sameText = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const authed = req => !PASSCODE || (req.headers.cookie || '').split(/;\s*/).some(c => c.startsWith('cf_auth=') && sameText(c.slice(8), AUTH_TOKEN));
let failures = []; // timestamps of recent wrong passcodes (all visitors)
const LOGIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0b0b10"><title>ClipForge</title><style>
body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#0b0b10;color:#f3f3f7;font:16px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;padding:16px}
form{width:100%;max-width:340px;background:#16161f;border:1px solid #262633;border-radius:18px;padding:24px;text-align:center}
img{width:56px;height:56px;border-radius:14px}h1{font-size:20px;margin:12px 0 4px}p{color:#9a9ab0;font-size:14px;margin:0 0 16px}
input{width:100%;box-sizing:border-box;min-height:52px;border-radius:14px;border:1px solid #34344a;background:#0f0f17;color:#fff;font:inherit;font-size:22px;text-align:center;letter-spacing:4px}
button{width:100%;min-height:52px;margin-top:12px;border:0;border-radius:14px;font:inherit;font-weight:700;color:#fff;background:linear-gradient(135deg,#7c5cff,#ff5c8a)}
.e{color:#ffb3c4;font-size:14px;margin-top:12px}</style></head><body>
<form method="post" action="/login"><img src="/icon.svg" alt=""><h1>ClipForge</h1><p>Enter the passcode to continue.</p>
<input name="passcode" inputmode="numeric" autocomplete="off" autofocus required><button>Continue</button>__ERR__</form></body></html>`;
const loginPage = (res, code, err) => {
  const html = LOGIN_PAGE.replace('__ERR__', err ? `<div class="e">${err}</div>` : '');
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Cache-Control': 'no-store' });
  res.end(html);
};
async function gate(req, res, p) {
  if (authed(req) || ['/icon.svg', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest'].includes(p)) return false;
  if (req.method === 'POST' && p === '/login') {
    failures = failures.filter(t => Date.now() - t < 60000);
    if (failures.length >= 8) { loginPage(res, 429, 'Too many tries. Wait a minute and try again.'); return true; }
    const given = new URLSearchParams(await readBody(req, 2048).catch(() => '')).get('passcode') || '';
    if (sameText(given.trim(), PASSCODE)) {
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.writeHead(303, { Location: '/', 'Set-Cookie': `cf_auth=${AUTH_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}` });
      res.end();
    } else { failures.push(Date.now()); loginPage(res, 401, 'That passcode is not right.'); }
    return true;
  }
  if (p.startsWith('/api/') || p.startsWith('/media/')) { json(res, 401, { error: 'Please reload and enter the passcode.' }); req.resume(); return true; }
  loginPage(res, 200);
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (await gate(req, res, p)) return;
    const gone = () => json(res, 404, { error: 'Video not found — please upload it again.' });
    let m;
    if (req.method === 'POST' && p === '/api/upload') return handleUpload(req, res, url);
    if (req.method === 'GET' && (m = /^\/api\/videos\/([a-f0-9]{16})$/.exec(p))) {
      const v = videos.get(m[1]);
      return v ? json(res, 200, publicVideo(v)) : gone();
    }
    if (req.method === 'GET' && (m = /^\/api\/videos\/([a-f0-9]{16})\/analysis$/.exec(p))) {
      const v = videos.get(m[1]);
      if (!v) return gone();
      return v.status === 'ready' ? json(res, 200, analysisData(v)) : json(res, 409, { error: 'Still analysing.' });
    }
    if (req.method === 'GET' && (m = /^\/api\/videos\/([a-f0-9]{16})\/frame$/.exec(p))) {
      const v = videos.get(m[1]);
      if (!v) return gone();
      const t = Math.max(0, Math.min(v.duration - 0.05, Number(url.searchParams.get('t')) || 0));
      return frame(res, v, r2(t));
    }
    if (req.method === 'POST' && (m = /^\/api\/videos\/([a-f0-9]{16})\/(moments|clips)$/.exec(p))) {
      const v = videos.get(m[1]);
      if (!v) return gone();
      let body;
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return json(res, 400, { error: 'Invalid request.' }); }
      const opts = {
        length: Math.max(5, Math.min(180, Math.round(Number(body.length) || 30))),
        aspect: ASPECTS[body.aspect] || body.aspect === 'original' ? body.aspect : '9:16',
        style: body.style === 'single' ? 'single' : 'highlights',
        fit: body.fit === 'fit' ? 'fit' : 'fill',
        captions: body.captions !== false,
        transitions: body.transitions === 'fade' ? 'fade' : 'cut',
        music: MUSIC[body.music] || body.music === 'custom' ? body.music : 'none',
        title: typeof body.title === 'string' ? body.title.replace(/\s+/g, ' ').trim().slice(0, 60) : '',
        capFont: CAP_FONTS[body.capFont] ? body.capFont : 'classic',
        capColor: CAP_COLORS[body.capColor] ? body.capColor : 'yellow',
        capSize: CAP_SIZES[body.capSize] ? body.capSize : 'm',
        capPos: CAP_POS.includes(body.capPos) ? body.capPos : 'bottom',
        wordEdits: {},
      };
      if (body.wordEdits && typeof body.wordEdits === 'object') {
        for (const [k, val] of Object.entries(body.wordEdits).slice(0, 5000)) {
          if (/^\d+$/.test(k) && typeof val === 'string') opts.wordEdits[k] = val.slice(0, 40);
        }
      }
      const job = { id: newId(), kind: m[2] === 'clips' ? 'clip' : 'moments', videoId: v.id, status: 'queued', progress: 0, opts };
      if (job.kind === 'clip' && body.segments !== undefined) {
        job.segments = cleanSegments(v, body.segments);
        if (!job.segments) return json(res, 400, { error: 'Those moments are not valid for this video.' });
      }
      jobs.set(job.id, job);
      runJob(job);
      return json(res, 200, publicJob(job));
    }
    if (req.method === 'POST' && (m = /^\/api\/videos\/([a-f0-9]{16})\/music$/.exec(p))) {
      const v = videos.get(m[1]);
      if (!v) { req.resume(); return gone(); }
      return handleMusic(req, res, v);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (m = /^\/media\/([a-f0-9]{16})\/source$/.exec(p))) {
      const v = videos.get(m[1]);
      return v ? serveFile(req, res, v.src) : gone();
    }
    if (req.method === 'GET' && (m = /^\/api\/jobs\/([a-f0-9]{16})$/.exec(p))) {
      const j = jobs.get(m[1]);
      if (!j) return json(res, 404, { error: 'Job not found.' });
      const v = videos.get(j.videoId);
      const out = publicJob(j);
      if (j.status === 'analyzing' && v) out.progress = v.progress;
      if (v) out.video = publicVideo(v);
      return json(res, 200, out);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (m = /^\/media\/([a-f0-9]{16})\/([a-f0-9]{16})\.mp4$/.exec(p))) {
      return serveFile(req, res, path.join(DATA, m[1], m[2] + '.mp4'), { download: url.searchParams.has('dl') ? `clip-${m[2].slice(0, 6)}.mp4` : null });
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const rel = p === '/' ? 'index.html' : p.slice(1);
      const file = path.join(PUBLIC, rel);
      if (!file.startsWith(PUBLIC + path.sep)) return json(res, 404, { error: 'Not found' });
      return serveFile(req, res, file);
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong.' });
  }
});

// Remove footage and clips older than a day.
function cleanup() {
  for (const name of fs.readdirSync(DATA)) {
    if (!ID_RE.test(name)) continue;
    const dir = path.join(DATA, name);
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs > KEEP_MS) {
        fs.rmSync(dir, { recursive: true, force: true });
        videos.delete(name);
        for (const [id, j] of jobs) if (j.videoId === name) jobs.delete(id);
      }
    } catch {}
  }
}
cleanup();
loadState();
setInterval(cleanup, 3600 * 1000).unref();

server.requestTimeout = 0; // large uploads over slow mobile links
server.listen(PORT, HOST, () => console.log(`ClipForge listening on http://${HOST}:${PORT} (speech: ${speechAvailable() ? SPEECH_MODEL : 'off'}, passcode: ${PASSCODE ? 'on' : 'off'})`));
