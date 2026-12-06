// Analyses one uploaded video on Skyfly's own worker (FFmpeg; no outside service, no AI):
//   - what it is: duration, size, frame rate, rotation, whether it has sound;
//   - where the scenes change (scdet), per second: brightness, movement, loudness, silence;
//   - the strongest moments: short windows with movement, sound and good light, one or more per scene;
//   - a poster frame (the strongest moment) and a contact sheet (one frame per moment / scene) as JPEG.
// The numbers and the frames are what Cloudy (and the owner) use to choose what to cut.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runFfmpeg, ffmpegError, VideoError } from './ffmpeg.js';

export const MAX_ANALYSED_SECONDS = 180;
export const MAX_SOURCE_SECONDS = 600; // longer videos are refused (they would not fit the upload limit at a usable quality anyway)
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

// Reads what FFmpeg says about the file (no ffprobe needed). Throws when it is not a readable video.
export async function probe(file, { timeoutMs = 60000 } = {}) {
  const { stderr } = await runFfmpeg(['-i', file], { timeoutMs });
  return parseProbe(stderr);
}
export function parseProbe(stderr) {
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const v = /Stream #\d+:\d+[^:\n]*: Video: ([^,\s]+)[^\n]*?, (\d{2,5})x(\d{2,5})/.exec(stderr);
  const audio = /Stream #\d+:\d+[^:\n]*: Audio: /.test(stderr);
  if (!d && !v && !audio) throw new VideoError('This file is not a video or audio file Skyfly can read.', 422);
  const duration = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null;
  const rot = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(stderr) ?? /rotate\s*:\s*(-?\d+)/.exec(stderr);
  const rotation = rot ? ((Math.round(Number(rot[1])) % 360) + 360) % 360 : 0;
  let width = v ? Number(v[2]) : null; let height = v ? Number(v[3]) : null;
  if (v && (rotation === 90 || rotation === 270)) [width, height] = [height, width]; // FFmpeg turns the picture upright
  const fps = /, (\d+(?:\.\d+)?) fps/.exec(stderr);
  return { duration, has_video: Boolean(v), has_audio: audio, codec: v?.[1] ?? null, width, height, rotation, fps: fps ? Number(fps[1]) : null };
}

// "frame:3 pts:3 pts_time:0.75" followed by "key=value" lines → [{ t, key: value }].
function parseMetadata(text) {
  const out = []; let cur = null;
  for (const line of String(text).split('\n')) {
    const f = /pts_time:(-?\d+(?:\.\d+)?)/.exec(line);
    if (f) { cur = { t: Number(f[1]) }; out.push(cur); continue; }
    const kv = /^(lavfi\.[\w.]+)=(.*)$/.exec(line.trim());
    if (kv && cur) cur[kv[1]] = kv[2] === '-inf' || kv[2] === 'inf' ? -Infinity : Number(kv[2]);
  }
  return out;
}

// Pure: per-second buckets, scenes and strongest moments from FFmpeg's measurements (tested on its own).
export function summarise({ duration, hasAudio, frames, audioFrames, silences }) {
  const n = Math.max(1, Math.ceil(duration));
  const seconds = Array.from({ length: n }, (_, t) => ({ t, brightness: null, motion: 0, loudness: null, silent: hasAudio ? 0 : null }));
  const acc = seconds.map(() => ({ y: [], m: [], l: [] }));
  for (const f of frames) {
    const i = Math.min(n - 1, Math.max(0, Math.floor(f.t)));
    if (Number.isFinite(f['lavfi.signalstats.YAVG'])) acc[i].y.push(f['lavfi.signalstats.YAVG']);
    if (Number.isFinite(f['lavfi.scd.score'])) acc[i].m.push(f['lavfi.scd.score']);
  }
  for (const f of audioFrames) {
    const i = Math.min(n - 1, Math.max(0, Math.floor(f.t)));
    const v = f['lavfi.astats.Overall.RMS_level'];
    acc[i].l.push(Number.isFinite(v) ? Math.max(-90, v) : -90);
  }
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  seconds.forEach((s, i) => {
    s.brightness = acc[i].y.length ? round(mean(acc[i].y), 1) : null;
    s.motion = acc[i].m.length ? round(Math.max(...acc[i].m), 2) : 0;
    s.loudness = acc[i].l.length ? round(mean(acc[i].l), 1) : null;
    if (hasAudio) {
      let quiet = 0;
      for (const q of silences) quiet += Math.max(0, Math.min(i + 1, q.end ?? duration) - Math.max(i, q.start));
      s.silent = round(Math.min(1, quiet), 2);
    }
  });
  // Scene cuts: frames scdet marked as a change (score ≥ 10), at least 0.8 s apart.
  const cuts = [];
  for (const f of frames) if (Number.isFinite(f['lavfi.scd.time']) || (f['lavfi.scd.score'] ?? 0) >= 10) {
    const t = round(f.t, 2);
    if (t > 0.4 && t < duration - 0.4 && (!cuts.length || t - cuts.at(-1) >= 0.8)) cuts.push(t);
  }
  const bounds = [0, ...cuts, round(duration, 2)];
  const scenes = bounds.slice(0, -1).map((start, i) => ({ start, end: bounds[i + 1] }));
  // Window score: movement, sound (not silent, loud enough) and good light, each 0..1.
  const maxMotion = Math.max(1, ...seconds.map((s) => s.motion));
  const window = (start, end) => {
    const sec = seconds.filter((s) => s.t + 1 > start && s.t < end);
    const motion = mean(sec.map((s) => s.motion)) / maxMotion;
    const light = mean(sec.map((s) => (s.brightness == null ? 0.5 : s.brightness < 35 ? 0 : 1 - Math.abs(s.brightness - 128) / 160)));
    const sound = hasAudio ? mean(sec.map((s) => (s.loudness == null ? 0 : Math.min(1, Math.max(0, (s.loudness + 50) / 35))))) : 0;
    const voiced = hasAudio ? 1 - mean(sec.map((s) => s.silent ?? 0)) : 0;
    const score = hasAudio ? 0.35 * motion + 0.3 * sound + 0.15 * light + 0.2 * voiced : 0.6 * motion + 0.4 * light;
    const reasons = [];
    if (motion >= 0.35) reasons.push('movement');
    if (hasAudio && voiced >= 0.7 && sound >= 0.4) reasons.push('clear sound or speech');
    if (light >= 0.6) reasons.push('well lit');
    if (light < 0.3) reasons.push('dark');
    if (hasAudio && voiced < 0.3) reasons.push('mostly silent');
    return { start: round(start), end: round(end), score: round(score, 3), reasons };
  };
  const candidates = [];
  for (const sc of scenes) {
    const len = Math.min(4, sc.end - sc.start);
    if (len < 1) continue;
    for (let s = sc.start; s + len <= sc.end + 1e-6; s += 0.5) candidates.push(window(s, s + len));
  }
  candidates.sort((a, b) => b.score - a.score || a.start - b.start);
  const moments = [];
  for (const c of candidates) {
    if (moments.length >= 5) break;
    if (moments.every((m) => c.end <= m.start || c.start >= m.end)) moments.push(c);
  }
  moments.sort((a, b) => a.start - b.start);
  const loud = seconds.map((s) => s.loudness).filter((x) => x != null);
  return { scenes, moments, seconds, mean_loudness: loud.length ? round(mean(loud), 1) : null };
}

// Full analysis of one file. Returns { analysis, poster (JPEG), contactSheet (JPEG) }.
export async function analyzeVideo(file, { timeoutMs = 180000, onProgress = null } = {}) {
  const info = await probe(file);
  if (!info.has_video || !info.duration) throw new VideoError('This file has no picture Skyfly can read.', 422);
  if (info.duration > MAX_SOURCE_SECONDS) throw new VideoError(`This video is ${Math.round(info.duration / 60)} minutes long; Skyfly works with videos up to ${MAX_SOURCE_SECONDS / 60} minutes.`, 422);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'skyfly-analyse-'));
  try {
    const seconds = Math.min(info.duration, MAX_ANALYSED_SECONDS);
    const v = path.join(dir, 'v.txt'); const a = path.join(dir, 'a.txt');
    const graph = [`[0:v:0]fps=4,scale=160:-2,signalstats,scdet=threshold=10,metadata=print:file=${v}[vo]`];
    if (info.has_audio) graph.push(`[0:a:0]aresample=16000,asetnsamples=n=4000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=${a},silencedetect=noise=-35dB:d=0.6[ao]`);
    const r = await runFfmpeg(['-t', String(seconds), '-i', file, '-filter_complex', graph.join(';'), '-map', '[vo]', ...(info.has_audio ? ['-map', '[ao]'] : []), '-f', 'null', '-'], { timeoutMs, onProgress: onProgress ? (t) => onProgress(Math.min(0.9, (t / seconds) * 0.9)) : null });
    if (r.code !== 0) throw new VideoError(`The video could not be analysed: ${ffmpegError(r.stderr)}`, 422);
    const silences = [];
    for (const m of r.stderr.matchAll(/silence_(start|end): (-?\d+(?:\.\d+)?)/g)) {
      if (m[1] === 'start') silences.push({ start: Number(m[2]), end: null }); else if (silences.length) silences.at(-1).end = Number(m[2]);
    }
    const s = summarise({ duration: seconds, hasAudio: info.has_audio, frames: parseMetadata(await readFile(v, 'utf8').catch(() => '')),
      audioFrames: info.has_audio ? parseMetadata(await readFile(a, 'utf8').catch(() => '')) : [], silences });
    // Frames: the strongest moment for the poster; moments and scene middles for the contact sheet.
    const best = [...s.moments].sort((x, y) => y.score - x.score)[0] ?? { start: 0 };
    const posterAt = Math.min(seconds - 0.1, best.start + 0.3);
    const times = [...new Set([...s.moments.map((m) => round(m.start + 0.3, 1)), ...s.scenes.map((sc) => round((sc.start + sc.end) / 2, 1))])]
      .filter((t) => t < seconds - 0.05).sort((x, y) => x - y).slice(0, 6);
    const poster = path.join(dir, 'poster.jpg'); const sheet = path.join(dir, 'sheet.jpg');
    const p = await runFfmpeg(['-ss', String(posterAt), '-i', file, '-frames:v', '1', '-vf', 'scale=w=720:h=720:force_original_aspect_ratio=decrease', '-q:v', '4', poster], { timeoutMs: 60000 });
    if (p.code !== 0) throw new VideoError(`The poster frame could not be made: ${ffmpegError(p.stderr)}`, 422);
    const tiles = times.length ? times : [0];
    const ins = tiles.flatMap((t) => ['-ss', String(t), '-i', file]);
    const fg = `${tiles.map((_, i) => `[${i}:v:0]trim=end_frame=1,scale=w=200:h=200:force_original_aspect_ratio=decrease,pad=200:200:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[t${i}]`).join(';')};${tiles.map((_, i) => `[t${i}]`).join('')}${tiles.length > 1 ? `hstack=inputs=${tiles.length}` : 'null'}[out]`;
    const c = await runFfmpeg([...ins, '-filter_complex', fg, '-map', '[out]', '-frames:v', '1', '-q:v', '5', sheet], { timeoutMs: 60000 });
    if (c.code !== 0) throw new VideoError(`The contact sheet could not be made: ${ffmpegError(c.stderr)}`, 422);
    return {
      analysis: { ...info, analysed_seconds: round(seconds), ...s, contact_sheet_times: tiles, poster_at: round(posterAt), analysed_at: new Date().toISOString() },
      poster: await readFile(poster), contactSheet: await readFile(sheet),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function analyzeBuffer(buf, ext = 'mp4') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'skyfly-src-'));
  try {
    const f = path.join(dir, `source.${ext}`);
    await writeFile(f, buf);
    return await analyzeVideo(f);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
