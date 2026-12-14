// Skyfly's video worker: a separate Render Background Worker (npm run worker). It only needs the database
// (DATABASE_URL, DATABASE_SSL); it processes the video queue (analyse uploaded videos, render advertising
// variations) with the bundled FFmpeg, one job at a time, so the web service stays fast. No outside service
// is called: the videos never leave Skyfly's own servers and database.
import { installLogRedaction } from './lib/logSafety.js';
import { createPool } from './db.js';
import { startVideoWorker } from './services/videoJobs.js';
import { ffmpegPath } from './video/ffmpeg.js';

// Application logs never carry order references, amounts or customer details (src/lib/logSafety.js).
installLogRedaction();

const url = process.env.DATABASE_URL;
if (!url) { console.error('Missing required environment variable: DATABASE_URL'); process.exit(1); }
const ssl = process.env.DATABASE_SSL ? process.env.DATABASE_SSL === 'true' : process.env.NODE_ENV === 'production';
const pool = createPool(url, ssl, { max: 3 });
const commit = (process.env.RENDER_GIT_COMMIT ?? '').slice(0, 7) || null;
const worker = startVideoWorker(pool, { info: { commit, ffmpeg: ffmpegPath() === 'ffmpeg' ? 'system' : 'bundled' } });
console.log(`Skyfly video worker started${commit ? ` (${commit})` : ''}`);

let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    console.log(`Video worker: ${sig}, finishing the current job`);
    // A job still running after 25 s is cut off; it is put back in the queue on the next start (src/services/videoJobs.js).
    setTimeout(() => process.exit(0), 25000).unref();
    await worker.stop();
    await pool.end().catch(() => {});
    process.exit(0);
  });
}
