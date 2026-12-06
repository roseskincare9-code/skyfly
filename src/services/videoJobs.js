// The video worker's queue, in Skyfly's own database (table video_jobs). The web service only adds jobs; the
// separate background worker (src/worker.js) claims them one at a time, runs FFmpeg (src/video/) and saves the
// result to the business's own library. Every query is scoped to the job's business: a job can only read and
// write library items of the business that queued it (also enforced by composite foreign keys).
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyzeVideo } from '../video/analyze.js';
import { renderFormat, validateSpec, specCreativeIds, FORMATS } from '../video/render.js';
import { VideoError } from '../video/ffmpeg.js';

export { VideoError };
// Limits per business, so one business can never use up the worker or the database for the others:
//   - at most 30 analyses and 30 renders a day, and at most 6 jobs waiting or running at once;
//   - the worker takes the waiting job of the business whose last job started longest ago (fair turns);
//   - its library (uploads and finished videos) may hold at most 500 MB.
export const DAILY_LIMITS = { analyze: 30, render: 30 };
export const MAX_ACTIVE_JOBS = 6;
export const LIBRARY_LIMIT_BYTES = 500 * 1024 * 1024;
export const WORKER_NAME = 'video';
// A running job reports progress (and refreshes locked_at) at least every 30 s; one silent for 3 minutes was cut
// off (the worker restarted or crashed) and is put back in the queue once, then failed.
const STALE_MINUTES = 3;
const MAX_ATTEMPTS = 2;
export const TEMP_PREFIX = 'skyfly-';
const EXT = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav' };

async function underDailyLimit(db, businessId, kind, adding = 1) {
  const { rows: [r] } = await db.query(`SELECT count(*) FILTER (WHERE kind = $2 AND created_at > now() - interval '1 day')::int AS today,
      count(*) FILTER (WHERE status IN ('queued', 'running'))::int AS active FROM video_jobs WHERE business_id = $1`, [businessId, kind]);
  if (r.today + adding > DAILY_LIMITS[kind]) {
    throw new VideoError(`This business has reached today's limit of ${DAILY_LIMITS[kind]} video ${kind === 'analyze' ? 'analyses' : 'renders'}. Try again tomorrow.`, 429);
  }
  if (r.active + adding > MAX_ACTIVE_JOBS) {
    throw new VideoError(`This business already has ${r.active} videos waiting or being processed (at most ${MAX_ACTIVE_JOBS} at a time). Wait for them to finish.`, 429);
  }
}

// How much of its library allowance a business uses (uploads and finished videos).
export async function libraryUsage(db, businessId) {
  const { rows: [r] } = await db.query('SELECT coalesce(sum(size_bytes), 0)::bigint AS used FROM ad_creatives WHERE business_id = $1', [businessId]);
  return { used: Number(r.used), limit: LIBRARY_LIMIT_BYTES };
}
export async function assertLibraryRoom(db, businessId, adding) {
  const { used, limit } = await libraryUsage(db, businessId);
  if (used + adding > limit) {
    throw new VideoError(`This business's creative library is full (${Math.round(used / 1048576)} of ${Math.round(limit / 1048576)} MB used). Delete videos you no longer need first.`, 413);
  }
}

// Queues an analysis of one of the business's videos. Returns the waiting/running job if there already is one.
export async function enqueueAnalysis(pool, { businessId, creativeId, userId = null }) {
  const { rows: [c] } = await pool.query("SELECT id, kind, mime FROM ad_creatives WHERE id = $1 AND business_id = $2", [creativeId, businessId]);
  if (!c) throw new VideoError('That video is not in this business\'s library.', 404);
  if (c.kind !== 'video' || !/^video\//.test(c.mime)) throw new VideoError('Only videos can be analysed.', 400);
  const { rows: [open] } = await pool.query("SELECT * FROM video_jobs WHERE business_id = $1 AND creative_id = $2 AND kind = 'analyze' AND status IN ('queued', 'running')", [businessId, c.id]);
  if (open) return { job: open, existing: true };
  await underDailyLimit(pool, businessId, 'analyze');
  try {
    const { rows: [job] } = await pool.query("INSERT INTO video_jobs (business_id, kind, creative_id, created_by) VALUES ($1, 'analyze', $2, $3) RETURNING *", [businessId, c.id, userId]);
    return { job, existing: false };
  } catch (err) {
    if (err.code !== '23505') throw err; // queued at the same moment by another request
    const { rows: [j] } = await pool.query("SELECT * FROM video_jobs WHERE business_id = $1 AND creative_id = $2 AND kind = 'analyze' AND status IN ('queued', 'running')", [businessId, c.id]);
    return { job: j, existing: true };
  }
}

// Checks that every library item a plan uses belongs to this business and is the right kind of file.
export async function checkSpecSources(db, businessId, spec) {
  const ids = specCreativeIds(spec);
  const all = [...new Set([...ids.video, ...ids.image, ...ids.audio])];
  const { rows } = await db.query('SELECT id, kind, mime, review_status FROM ad_creatives WHERE business_id = $1 AND id = ANY($2::bigint[])', [businessId, all]);
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const need = (set, ok, what) => {
    for (const id of set) {
      const r = byId.get(id);
      if (!r) throw new VideoError(`Library item ${id} is not in this business's library.`, 404);
      if (!ok(r)) throw new VideoError(`Library item ${id} is not ${what}.`, 400);
    }
  };
  need(ids.video, (r) => r.kind === 'video' && /^video\//.test(r.mime) && r.review_status !== 'rejected', 'a usable video');
  need(ids.image, (r) => ['image', 'logo'].includes(r.kind) && /^image\/(png|jpeg|webp)$/.test(r.mime), 'a PNG, JPEG or WebP image');
  need(ids.audio, (r) => r.kind === 'audio' && /^audio\//.test(r.mime), 'an audio file');
  return byId;
}

// Saves a video plan (concept) for the business after checking it. origin: 'owner' | 'skyfly' | 'cloudy'.
export async function createConcept(pool, { businessId, title, spec, origin = 'owner', notes = null, userId = null }) {
  const clean = validateSpec(spec);
  const t = String(title ?? '').trim().slice(0, 120);
  if (!t) throw new VideoError('Give the video a name.');
  await checkSpecSources(pool, businessId, clean);
  const { rows: [c] } = await pool.query(
    'INSERT INTO video_concepts (business_id, title, origin, spec, notes, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
    [businessId, t, origin, JSON.stringify(clean), notes ? String(notes).slice(0, 2000) : null, userId],
  );
  return c;
}

// Queues one render per format of the concept (a format already waiting or running is not queued twice).
export async function enqueueRender(pool, { businessId, conceptId, formats = null, userId = null }) {
  const { rows: [concept] } = await pool.query('SELECT * FROM video_concepts WHERE id = $1 AND business_id = $2', [conceptId, businessId]);
  if (!concept) throw new VideoError('That video plan is not in this business.', 404);
  const spec = validateSpec(concept.spec);
  const wanted = (formats?.length ? formats : spec.formats).filter((f) => FORMATS[f]);
  if (!wanted.length) throw new VideoError('Choose at least one format.');
  await checkSpecSources(pool, businessId, spec);
  await underDailyLimit(pool, businessId, 'render', wanted.length);
  const jobs = [];
  for (const f of wanted) {
    const { rows: [j] } = await pool.query(
      `INSERT INTO video_jobs (business_id, kind, concept_id, format, created_by) VALUES ($1, 'render', $2, $3, $4)
       ON CONFLICT (concept_id, format) WHERE kind = 'render' AND status IN ('queued', 'running') DO NOTHING RETURNING *`,
      [businessId, concept.id, f, userId],
    );
    if (j) jobs.push(j);
  }
  await pool.query("UPDATE video_concepts SET status = 'rendering', error = NULL, updated_at = now() WHERE id = $1 AND business_id = $2", [concept.id, businessId]);
  return jobs;
}

// Takes the oldest waiting job (several workers never take the same one). Jobs cut off by a restart are put
// back once, then failed.
export async function claimNextJob(pool) {
  await pool.query(`UPDATE video_jobs SET status = CASE WHEN attempts >= $1 THEN 'failed' ELSE 'queued' END,
      error = CASE WHEN attempts >= $1 THEN 'The worker stopped while processing this video (tried ${MAX_ATTEMPTS} times).' ELSE error END,
      finished_at = CASE WHEN attempts >= $1 THEN now() ELSE NULL END, locked_at = NULL
    WHERE status = 'running' AND locked_at < now() - make_interval(mins => $2)`, [MAX_ATTEMPTS, STALE_MINUTES]);
  // Fair turns: the waiting job of the business whose last job started longest ago (never started: first).
  const { rows: [job] } = await pool.query(`UPDATE video_jobs SET status = 'running', attempts = attempts + 1, started_at = now(), locked_at = now(),
      progress = 0, progress_at = now(), error = NULL
    WHERE id = (SELECT j.id FROM video_jobs j WHERE j.status = 'queued'
      ORDER BY (SELECT max(x.started_at) FROM video_jobs x WHERE x.business_id = j.business_id) ASC NULLS FIRST, j.id
      FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`);
  return job ?? null;
}

// Writes the business's library items to a private temporary folder (deleted afterwards).
async function materialise(pool, businessId, ids, dir) {
  const sources = new Map();
  for (const id of ids) {
    const { rows: [c] } = await pool.query('SELECT id, kind, mime, data, width, height FROM ad_creatives WHERE id = $1 AND business_id = $2', [id, businessId]);
    if (!c) throw new VideoError(`Library item ${id} is not in this business's library.`, 404);
    const file = path.join(dir, `${c.id}.${EXT[c.mime] ?? 'bin'}`);
    await writeFile(file, c.data);
    sources.set(String(c.id), { path: file, kind: c.kind, ...(c.kind !== 'video' && c.width ? { width: c.width, height: c.height } : {}) });
  }
  return sources;
}

// Writes a running job's progress at most every 2 s (and keeps its lock fresh).
function progressWriter(pool, job) {
  let last = 0;
  return (fraction) => {
    const now = Date.now();
    if (now - last < 2000) return;
    last = now;
    pool.query('UPDATE video_jobs SET progress = $2, progress_at = now(), locked_at = now() WHERE id = $1 AND status = \'running\'',
      [job.id, Math.max(0, Math.min(1, Number(fraction) || 0))]).catch(() => {});
  };
}

async function runAnalysis(pool, job, dir) {
  const sources = await materialise(pool, job.business_id, [job.creative_id], dir);
  const r = await analyzeVideo(sources.get(String(job.creative_id)).path, { onProgress: progressWriter(pool, job) });
  const a = r.analysis;
  await pool.query(`UPDATE ad_creatives SET video_analysis = $3, analyzed_at = now(), poster = $4, contact_sheet = $5,
      duration_ms = $6, width = $7, height = $8 WHERE id = $1 AND business_id = $2`,
  [job.creative_id, job.business_id, JSON.stringify(a), r.poster, r.contactSheet, Math.round(a.duration * 1000), a.width, a.height]);
  return { result_creative_id: null };
}

async function runRender(pool, job, dir) {
  const { rows: [concept] } = await pool.query('SELECT * FROM video_concepts WHERE id = $1 AND business_id = $2', [job.concept_id, job.business_id]);
  if (!concept) throw new VideoError('The video plan was deleted.', 404);
  const spec = validateSpec(concept.spec);
  await checkSpecSources(pool, job.business_id, spec);
  const ids = specCreativeIds(spec);
  const sources = await materialise(pool, job.business_id, [...new Set([...ids.video, ...ids.image, ...ids.audio])], dir);
  const r = await renderFormat(spec, job.format, sources, { onProgress: progressWriter(pool, job) });
  await assertLibraryRoom(pool, job.business_id, r.video.length);
  const label = { '9x16': '9:16', '4x5': '4:5', '1x1': '1:1' }[job.format];
  const { rows: [saved] } = await pool.query(
    `INSERT INTO ad_creatives (business_id, kind, name, mime, size_bytes, data, notes, created_by, review_status, source_creative_id, concept_id, format, duration_ms, width, height, poster)
     VALUES ($1, 'video', $2, 'video/mp4', $3, $4, $5, $6, 'draft', $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
    [job.business_id, `${concept.title} (${label}).mp4`.slice(0, 200), r.video.length, r.video, `Made by Skyfly from video plan #${concept.id}. Waiting for the owner's approval.`,
      job.created_by, spec.clips[0].creative_id, concept.id, job.format, r.duration_ms, r.width, r.height, r.poster],
  );
  return { result_creative_id: saved.id };
}

// Processes one claimed job and records the result (done or failed, with a short reason).
export async function processJob(pool, job, { log = console } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), `${TEMP_PREFIX}job-`));
  const t0 = Date.now();
  try {
    const out = job.kind === 'analyze' ? await runAnalysis(pool, job, dir) : await runRender(pool, job, dir);
    await pool.query("UPDATE video_jobs SET status = 'done', error = NULL, result_creative_id = $2, progress = 1, progress_at = now(), finished_at = now(), locked_at = NULL WHERE id = $1", [job.id, out.result_creative_id]);
    log.log?.(`Video job ${job.id} (${job.kind}) done in ${Date.now() - t0} ms`);
    return { ...job, status: 'done', ...out };
  } catch (err) {
    const message = err instanceof VideoError ? err.message : 'The video could not be processed (unexpected error).';
    if (!(err instanceof VideoError)) log.error?.(`Video job ${job.id} failed:`, err.message);
    await pool.query("UPDATE video_jobs SET status = 'failed', error = $2, finished_at = now(), locked_at = NULL WHERE id = $1", [job.id, message.slice(0, 500)]);
    return { ...job, status: 'failed', error: message };
  } finally {
    if (job.kind === 'render') {
      // The plan is finished when none of its renders are waiting: done if the newest render of each format worked.
      await pool.query(`UPDATE video_concepts c SET status = CASE
          WHEN EXISTS (SELECT 1 FROM video_jobs j WHERE j.concept_id = c.id AND j.status IN ('queued', 'running')) THEN 'rendering'
          WHEN EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (format) status FROM video_jobs WHERE concept_id = c.id AND kind = 'render' ORDER BY format, id DESC) l WHERE l.status = 'failed') THEN 'failed'
          ELSE 'done' END,
        error = (SELECT error FROM video_jobs WHERE concept_id = c.id AND status = 'failed' AND id = $2), updated_at = now()
        WHERE c.id = $1 AND c.business_id = $3`, [job.concept_id, job.id, job.business_id]).catch(() => {});
    }
    await rm(dir, { recursive: true, force: true });
  }
}

// The owner asks again for a job that failed: a new job for the same video / plan and format (the failed one is
// kept as history). Counts towards the daily limit like any other job.
export async function retryJob(pool, { businessId, jobId, userId = null }) {
  const { rows: [j] } = await pool.query('SELECT * FROM video_jobs WHERE id = $1 AND business_id = $2', [jobId, businessId]);
  if (!j) throw new VideoError('That job is not in this business.', 404);
  if (j.status !== 'failed') throw new VideoError('Only a failed job can be tried again.', 409);
  if (j.kind === 'analyze') return (await enqueueAnalysis(pool, { businessId, creativeId: j.creative_id, userId })).job;
  const [n] = await enqueueRender(pool, { businessId, conceptId: j.concept_id, formats: [j.format], userId });
  if (!n) throw new VideoError('This format is already waiting or being made.', 409);
  return n;
}

// Removes temporary folders left behind by a worker that was stopped mid-job (they hold copies of videos).
export async function cleanTempFiles({ olderThanMs = 60 * 60 * 1000, dir = os.tmpdir() } = {}) {
  let removed = 0;
  for (const name of await readdir(dir).catch(() => [])) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const full = path.join(dir, name);
    const st = await stat(full).catch(() => null);
    if (st?.isDirectory() && Date.now() - st.mtimeMs > olderThanMs) { await rm(full, { recursive: true, force: true }); removed += 1; }
  }
  return removed;
}

export async function runNextJob(pool, opts) {
  const job = await claimNextJob(pool);
  return job ? processJob(pool, job, opts) : null;
}

export async function heartbeat(pool, info = {}) {
  await pool.query(`INSERT INTO worker_heartbeats (name, seen_at, info) VALUES ($1, now(), $2)
    ON CONFLICT (name) DO UPDATE SET seen_at = now(), info = EXCLUDED.info`, [WORKER_NAME, JSON.stringify(info)]);
}

// Is the worker running? (Its last sign of life; pages say honestly when videos will not be processed.)
export async function workerStatus(pool) {
  const { rows: [r] } = await pool.query("SELECT seen_at, info, now() - seen_at < interval '2 minutes' AS alive FROM worker_heartbeats WHERE name = $1", [WORKER_NAME]);
  return r ? { alive: r.alive, seenAt: r.seen_at, info: r.info } : { alive: false, seenAt: null, info: null };
}

// The worker loop: one job at a time; checks for work every few seconds and says it is alive every 30 s.
export function startVideoWorker(pool, { pollMs = 3000, heartbeatMs = 30000, log = console, info = {} } = {}) {
  let stopping = false; let busy = null; let current = null;
  const status = { startedAt: new Date().toISOString(), processed: 0, failed: 0, lastJobAt: null };
  const beat = () => {
    if (current) pool.query("UPDATE video_jobs SET locked_at = now() WHERE id = $1 AND status = 'running'", [current.id]).catch(() => {});
    return heartbeat(pool, { ...info, ...status, busy: current }).catch((err) => log.error('Video worker heartbeat failed:', err.message));
  };
  // Folders left by an earlier run that was stopped mid-job (none are in use at start).
  cleanTempFiles({ olderThanMs: 0 }).then((n) => { if (n) log.log(`Video worker: removed ${n} leftover temporary folder(s)`); }).catch(() => {});
  const tick = async () => {
    if (stopping || busy) return;
    busy = (async () => {
      try {
        for (;;) { // drain the queue, then wait for the next tick
          if (stopping) break;
          const job = await claimNextJob(pool);
          if (!job) break;
          current = { id: job.id, kind: job.kind };
          const r = await processJob(pool, job, { log });
          status.processed += 1; if (r.status === 'failed') status.failed += 1; status.lastJobAt = new Date().toISOString();
          current = null;
        }
      } catch (err) { log.error('Video worker error:', err.message); } finally { busy = null; }
    })();
    await busy;
  };
  beat();
  const t1 = setInterval(tick, pollMs); const t2 = setInterval(beat, heartbeatMs);
  setTimeout(tick, 500);
  return {
    status,
    async stop() { stopping = true; clearInterval(t1); clearInterval(t2); if (busy) await busy; },
  };
}
