// Runs FFmpeg for the video worker: the bundled static build (ffmpeg-static), or FFMPEG_PATH. Arguments are
// passed as an array (never through a shell), text never goes into a filter string (it is written to subtitle
// files), and every run has a time limit and runs single-threaded, so a render fits the worker's 512 MB.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const FONTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fonts');
export const FONT_NAME = 'DejaVu Sans';

export class VideoError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function ffmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try { return require('ffmpeg-static'); } catch { return 'ffmpeg'; }
}

// Runs ffmpeg with args; resolves { code, stderr } (stderr capped). Rejects on spawn failure or time-out.
// onProgress(seconds): called as FFmpeg reports how much of the output it has written (-progress on stdout).
export function runFfmpeg(args, { timeoutMs = 300000, cwd, onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    const full = ['-hide_banner', '-nostdin', ...(onProgress ? ['-progress', 'pipe:1', '-nostats'] : []), ...args];
    const child = spawn(ffmpegPath(), full, { cwd, stdio: ['ignore', onProgress ? 'pipe' : 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 400000) stderr = stderr.slice(-200000); });
    if (onProgress) {
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d;
        const lines = buf.split('\n'); buf = lines.pop();
        for (const l of lines) {
          const m = /^out_time_(?:us|ms)=(\d+)/.exec(l);
          if (m) { try { onProgress(Number(m[1]) / 1e6); } catch { /* progress is best effort */ } }
        }
      });
    }
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new VideoError(`Video processing took longer than ${Math.round(timeoutMs / 1000)} s and was stopped.`, 504)); }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); reject(new VideoError(`FFmpeg could not start (${err.code ?? err.message}).`, 500)); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr }); });
  });
}

// The last meaningful FFmpeg error line, for a short message (never a whole log).
export function ffmpegError(stderr) {
  const lines = String(stderr).split('\n').map((l) => l.trim()).filter((l) => l && !/^(frame=|size=|video:|\[out#|Stream mapping|Press \[q\])/.test(l));
  return (lines.at(-1) ?? 'unknown error').slice(0, 300);
}
