// Renders one finished advertising video from a concept, on Skyfly's own worker (FFmpeg; no outside service):
// cut the chosen moments from the business's own videos, fit them to the format (9:16, 4:5, 1:1), add captions,
// a headline, a call to action, the logo, an end card, music and an owner-recorded voiceover, and export an
// MP4 Meta accepts (H.264 + AAC, 30 fps, fast start). Text is drawn with ASS subtitles (the bundled FFmpeg has no
// drawtext), kept inside Meta's safe zones so Reels/Stories buttons never cover it.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runFfmpeg, ffmpegError, VideoError, FONTS_DIR, FONT_NAME } from './ffmpeg.js';
import { probe } from './analyze.js';

export const FORMATS = {
  '9x16': { w: 1080, h: 1920, label: 'Vertical 9:16 (Reels, Stories)' },
  '4x5': { w: 1080, h: 1350, label: 'Portrait 4:5 (Feed)' },
  '1x1': { w: 1080, h: 1080, label: 'Square 1:1 (Feed)' },
};
// Where text goes, as fractions of the frame. 9:16 keeps the top ~14% and bottom ~35% clear (Meta's safe zone).
const LAYOUT = {
  '9x16': { margin: 0.06, top: 0.14, logoW: 0.16, caption: 0.52, cta: 0.61 },
  '4x5': { margin: 0.06, top: 0.06, logoW: 0.13, caption: 0.70, cta: 0.85 },
  '1x1': { margin: 0.06, top: 0.06, logoW: 0.12, caption: 0.68, cta: 0.85 },
};
export const LIMITS = { clips: 8, totalSeconds: 60, captions: 20, captionChars: 90, headlineChars: 60, ctaChars: 40 };

const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
const r3 = (n) => Math.round(n * 1000) / 1000;
const isId = (v) => /^\d{1,19}$/.test(String(v ?? ''));
function text(v, max, what) {
  if (v == null) return null;
  if (typeof v !== 'string') throw new VideoError(`${what} must be text.`);
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/[ \t]+/g, ' ').trim();
  if (!s) return null;
  if (s.length > max) throw new VideoError(`${what} is longer than ${max} characters.`);
  return s;
}

// Checks a concept's spec and returns a clean copy (or throws a VideoError saying what is wrong).
export function validateSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new VideoError('The video plan is missing.');
  const formats = [...new Set(Array.isArray(spec.formats) && spec.formats.length ? spec.formats : ['9x16'])];
  for (const f of formats) if (!FORMATS[f]) throw new VideoError(`Unknown format "${String(f).slice(0, 10)}" (use 9x16, 4x5 or 1x1).`);
  if (!Array.isArray(spec.clips) || !spec.clips.length) throw new VideoError('Choose at least one moment from a video.');
  if (spec.clips.length > LIMITS.clips) throw new VideoError(`At most ${LIMITS.clips} moments per video.`);
  let total = 0;
  const clips = spec.clips.map((c, i) => {
    const start = num(c?.start); const end = num(c?.end);
    if (!isId(c?.creative_id)) throw new VideoError(`Moment ${i + 1}: choose a video.`);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 0.3) throw new VideoError(`Moment ${i + 1}: the start and end times are not valid.`);
    total += end - start;
    return { creative_id: String(c.creative_id), start: r3(start), end: r3(end) };
  });
  if (total > LIMITS.totalSeconds + 1e-6) throw new VideoError(`The moments add up to ${Math.round(total)} s; the most is ${LIMITS.totalSeconds} s.`);
  let endCard = null;
  if (spec.end_card) {
    const secs = num(spec.end_card.seconds ?? 2.5);
    if (!isId(spec.end_card.image_creative_id)) throw new VideoError('End card: choose an image.');
    if (!(secs >= 1.5 && secs <= 4)) throw new VideoError('End card: between 1.5 and 4 seconds.');
    endCard = { image_creative_id: String(spec.end_card.image_creative_id), seconds: r3(secs) };
  }
  const length = r3(total + (endCard?.seconds ?? 0));
  const timed = (o, what, max, needEnd = true) => {
    const t = text(o?.text, max, what);
    if (!t) return null;
    const start = num(o.start ?? 0); const end = needEnd ? num(o.end ?? length) : length;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || start >= length) throw new VideoError(`${what}: the times are not valid.`);
    return { text: t, start: r3(start), end: r3(Math.min(end, length)) };
  };
  const captions = (Array.isArray(spec.captions) ? spec.captions : []).map((c, i) => timed(c, `Caption ${i + 1}`, LIMITS.captionChars)).filter(Boolean);
  if (captions.length > LIMITS.captions) throw new VideoError(`At most ${LIMITS.captions} captions.`);
  const audio = (o, what) => {
    if (!o) return null;
    if (!isId(o.creative_id)) throw new VideoError(`${what}: choose an audio file.`);
    const volume = num(o.volume ?? 0.5);
    if (!(volume >= 0 && volume <= 2)) throw new VideoError(`${what}: volume must be between 0 and 2.`);
    return { creative_id: String(o.creative_id), volume };
  };
  const color = spec.brand_color ?? '#111111';
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new VideoError('Brand colour must look like #1A2B3C.');
  const originalVolume = num(spec.original_volume ?? 1);
  if (!(originalVolume >= 0 && originalVolume <= 2)) throw new VideoError('Original sound volume must be between 0 and 2.');
  if (spec.logo_creative_id != null && !isId(spec.logo_creative_id)) throw new VideoError('Logo: choose an image.');
  return {
    formats, clips, captions,
    headline: timed(spec.headline, 'Headline', LIMITS.headlineChars),
    cta: timed(spec.cta, 'Call to action', LIMITS.ctaChars, false),
    logo_creative_id: spec.logo_creative_id != null ? String(spec.logo_creative_id) : null,
    end_card: endCard,
    music: audio(spec.music, 'Music'),
    voiceover: audio(spec.voiceover, 'Voiceover'),
    keep_original_audio: spec.keep_original_audio !== false,
    original_volume: originalVolume,
    brand_color: color.toUpperCase(),
    length,
  };
}

// Every library item a spec uses, by role (the caller checks they all belong to the job's business).
export function specCreativeIds(spec) {
  const ids = { video: new Set(spec.clips.map((c) => c.creative_id)), image: new Set(), audio: new Set() };
  if (spec.logo_creative_id) ids.image.add(spec.logo_creative_id);
  if (spec.end_card) ids.image.add(spec.end_card.image_creative_id);
  if (spec.music) ids.audio.add(spec.music.creative_id);
  if (spec.voiceover) ids.audio.add(spec.voiceover.creative_id);
  return ids;
}

// ASS text: no override tags from user text (braces and backslashes are replaced), line breaks become \N.
export function assText(s) {
  return String(s).replace(/\\/g, '\u29F5').replace(/\{/g, '(').replace(/\}/g, ')').replace(/\r?\n/g, '\\N');
}
const assTime = (t) => {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000); const m = Math.floor((cs % 360000) / 6000); const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
// '#RRGGBB' → ASS '&HAABBGGRR' (alpha 00 = opaque).
const assColor = (hex, alpha = '00') => `&H${alpha}${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}`.toUpperCase();

export function buildAss(spec, format, { logoHeight = 0 } = {}) {
  const { w, h } = FORMATS[format]; const L = LAYOUT[format];
  const m = Math.round(w * L.margin);
  const fs = (k) => Math.round(w * k);
  const style = (name, size, primary, outline, back, bold, border, outlineW, shadow, align) =>
    `Style: ${name},${FONT_NAME},${size},${primary},&H000000FF,${outline},${back},${bold ? -1 : 0},0,0,0,100,100,0,0,${border},${outlineW},${shadow},${align},${m},${m},0,1`;
  const white = '&H00FFFFFF'; const black = '&H00000000';
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${w}`, `PlayResY: ${h}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    style('Headline', fs(0.062), white, black, '&H80000000', true, 1, 4, 2, 7),
    style('Caption', fs(0.055), white, '&H64000000', '&H64000000', true, 3, 12, 0, 8),
    style('Cta', fs(0.052), white, assColor(spec.brand_color), assColor(spec.brand_color), true, 3, 22, 0, 8),
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const ev = (st, en, styleName, x, y, t) => lines.push(`Dialogue: 0,${assTime(st)},${assTime(en)},${styleName},,0,0,0,,{\\pos(${x},${y})}${assText(t)}`);
  const headY = Math.round(h * L.top + (logoHeight ? logoHeight + h * 0.015 : 0));
  if (spec.headline) ev(spec.headline.start, spec.headline.end, 'Headline', m, headY, spec.headline.text);
  for (const c of spec.captions) ev(c.start, c.end, 'Caption', Math.round(w / 2), Math.round(h * L.caption), c.text);
  if (spec.cta) ev(spec.cta.start, spec.cta.end, 'Cta', Math.round(w / 2), Math.round(h * L.cta), spec.cta.text);
  return `${lines.join('\n')}\n`;
}

// Filter-graph option values: escape the characters FFmpeg's parser treats specially.
const fval = (s) => String(s).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/,/g, '\\,').replace(/;/g, '\\;').replace(/\[/g, '\\[').replace(/\]/g, '\\]');

// Builds FFmpeg's arguments. sources: id → { path, has_audio, duration } (videos), { path } (images, audio).
export function buildRenderArgs(spec, format, sources, outFile, { assFile = 'text.ass', logoHeight = 0 } = {}) {
  const { w, h } = FORMATS[format]; const L = LAYOUT[format];
  const args = ['-y', '-filter_complex_threads', '1'];
  const graph = []; const vParts = []; const aParts = [];
  let i = 0;
  const src = (id) => { const s = sources.get(String(id)); if (!s) throw new VideoError(`Library item ${id} is missing.`, 422); return s; };
  for (const c of spec.clips) {
    const s = src(c.creative_id); const dur = r3(c.end - c.start);
    if (s.duration != null && c.start >= s.duration - 0.1) throw new VideoError(`A moment starts after the end of its video (${Math.floor(s.duration)} s long).`, 422);
    args.push('-ss', String(c.start), '-t', String(dur), '-i', s.path);
    graph.push(`[${i}:v:0]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1,fps=30,format=yuv420p,trim=duration=${dur},setpts=PTS-STARTPTS[v${i}]`);
    if (s.has_audio && spec.keep_original_audio) {
      graph.push(`[${i}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${spec.original_volume},apad,atrim=duration=${dur},asetpts=PTS-STARTPTS[a${i}]`);
    } else {
      graph.push(`anullsrc=r=48000:cl=stereo,aformat=sample_fmts=fltp,atrim=duration=${dur}[a${i}]`);
    }
    vParts.push(`[v${i}]`); aParts.push(`[a${i}]`); i += 1;
  }
  if (spec.end_card) {
    const s = src(spec.end_card.image_creative_id); const dur = spec.end_card.seconds;
    args.push('-loop', '1', '-t', String(dur), '-i', s.path);
    const bw = Math.round(w * 0.8); const bh = Math.round(h * 0.6);
    graph.push(`[${i}:v:0]scale=${bw}:${bh}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=0x${spec.brand_color.slice(1)},setsar=1,fps=30,format=yuv420p,trim=duration=${dur},setpts=PTS-STARTPTS[v${i}]`);
    graph.push(`anullsrc=r=48000:cl=stereo,aformat=sample_fmts=fltp,atrim=duration=${dur}[a${i}]`);
    vParts.push(`[v${i}]`); aParts.push(`[a${i}]`); i += 1;
  }
  const n = vParts.length;
  graph.push(`${vParts.map((v, k) => v + aParts[k]).join('')}concat=n=${n}:v=1:a=1[vc][ac]`);
  const hasText = Boolean(spec.headline || spec.cta || spec.captions.length);
  let vLast = '[vc]';
  if (hasText) { graph.push(`${vLast}ass=filename=${fval(assFile)}:fontsdir=${fval(FONTS_DIR)}[vt]`); vLast = '[vt]'; }
  if (spec.logo_creative_id) {
    const s = src(spec.logo_creative_id);
    args.push('-i', s.path);
    const lw = Math.round(w * L.logoW);
    graph.push(`[${i}:v:0]scale=${lw}:${logoHeight || -1},format=rgba[lg]`);
    const clipsEnd = r3(spec.length - (spec.end_card?.seconds ?? 0)); // the end card shows the brand image on its own
    graph.push(`${vLast}[lg]overlay=${Math.round(w * L.margin)}:${Math.round(h * L.top)}:format=auto:enable='lt(t\\,${clipsEnd})',format=yuv420p[vl]`);
    vLast = '[vl]'; i += 1;
  }
  const mix = ['[ac]'];
  const fadeAt = Math.max(0, spec.length - 0.6);
  for (const [key, label] of [['music', 'mu'], ['voiceover', 'vo']]) {
    if (!spec[key]) continue;
    const s = src(spec[key].creative_id);
    if (key === 'music') args.push('-stream_loop', '-1');
    args.push('-i', s.path);
    graph.push(`[${i}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${spec[key].volume},apad,atrim=duration=${spec.length}${key === 'music' ? `,afade=t=out:st=${fadeAt}:d=0.6` : ''},asetpts=PTS-STARTPTS[${label}]`);
    mix.push(`[${label}]`); i += 1;
  }
  if (mix.length > 1) graph.push(`${mix.join('')}amix=inputs=${mix.length}:duration=first:normalize=0,alimiter=limit=0.95[am]`);
  else graph.push('[ac]alimiter=limit=0.95[am]');
  args.push('-filter_complex', graph.join(';'), '-map', vLast, '-map', '[am]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-maxrate', '4M', '-bufsize', '8M', '-pix_fmt', 'yuv420p', '-r', '30', '-g', '60',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', '-threads', '1', '-t', String(spec.length), outFile);
  return args;
}

// The logo's height once scaled to the layout's width (so the headline sits just under it).
async function logoHeightFor(spec, format, sources) {
  if (!spec.logo_creative_id) return 0;
  const s = sources.get(String(spec.logo_creative_id));
  if (!s) return 0;
  const info = s.width && s.height ? s : await probe(s.path).catch(() => null);
  if (!info?.width || !info?.height) return 0;
  const lw = Math.round(FORMATS[format].w * LAYOUT[format].logoW);
  return Math.max(2, Math.round((lw * info.height) / info.width / 2) * 2);
}

// Renders one format. sources: Map id → { path, kind } (files already on disk). Returns { video, poster, ... }.
export async function renderFormat(rawSpec, format, sources, { timeoutMs = 600000, onProgress = null } = {}) {
  const spec = validateSpec(rawSpec);
  if (!FORMATS[format]) throw new VideoError('Unknown format.');
  for (const c of spec.clips) {
    const s = sources.get(c.creative_id);
    if (s && s.duration === undefined) Object.assign(s, await probe(s.path));
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'skyfly-render-'));
  try {
    const logoHeight = await logoHeightFor(spec, format, sources);
    await writeFile(path.join(dir, 'text.ass'), buildAss(spec, format, { logoHeight }));
    const out = path.join(dir, 'out.mp4');
    const t0 = Date.now();
    const r = await runFfmpeg(buildRenderArgs(spec, format, sources, out, { logoHeight }), { timeoutMs, cwd: dir, onProgress: onProgress ? (t) => onProgress(Math.min(0.99, t / spec.length)) : null });
    if (r.code !== 0) throw new VideoError(`The video could not be rendered: ${ffmpegError(r.stderr)}`, 422);
    const posterFile = path.join(dir, 'poster.jpg');
    const p = await runFfmpeg(['-ss', String(Math.min(1, spec.length / 3)), '-i', out, '-frames:v', '1', '-vf', 'scale=w=540:h=960:force_original_aspect_ratio=decrease', '-q:v', '4', posterFile], { timeoutMs: 60000, cwd: dir });
    const { w, h } = FORMATS[format];
    return {
      video: await readFile(out),
      poster: p.code === 0 ? await readFile(posterFile) : null,
      width: w, height: h, duration_ms: Math.round(spec.length * 1000), render_ms: Date.now() - t0, spec,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
