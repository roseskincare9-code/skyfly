// Creative Studio: Cloudy's video ideas, the owner's edits to a video plan, and what the studio page shows.
// Everything is read and written for ONE business (every query carries business_id); the plan's library items
// are re-checked against that business before saving (checkSpecSources) and again by the worker.
import { createConcept, checkSpecSources, VideoError, libraryUsage, DAILY_LIMITS, MAX_ACTIVE_JOBS } from './videoJobs.js';
import { validateSpec, FORMATS, LIMITS } from '../video/render.js';
import { videoIdeas, ideaText } from '../video/ideas.js';

export const MAX_CONCEPTS = 60;

// Cloudy's ideas from the business's analysed videos (made by Skyfly's rules; no AI). Returns the new plans.
export async function cloudyIdeas(pool, { businessId, userId = null }) {
  const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM video_concepts WHERE business_id = $1', [businessId]);
  if (n + 3 > MAX_CONCEPTS) throw new VideoError(`This business has ${n} video plans (at most ${MAX_CONCEPTS}). Delete plans you no longer need first.`, 429);
  const [{ rows: videos }, { rows: [biz] }, { rows: [profile] }, { rows: products }, { rows: [logo] }] = await Promise.all([
    pool.query(`SELECT id, name, duration_ms, video_analysis FROM ad_creatives WHERE business_id = $1 AND kind = 'video' AND concept_id IS NULL
      AND analyzed_at IS NOT NULL AND review_status <> 'rejected' ORDER BY id DESC LIMIT 5`, [businessId]),
    pool.query('SELECT name, currency FROM businesses WHERE id = $1', [businessId]),
    pool.query('SELECT offer, prices, locations, goals FROM ad_profiles WHERE business_id = $1', [businessId]),
    pool.query('SELECT name, price_minor FROM products WHERE business_id = $1 ORDER BY id LIMIT 5', [businessId]),
    pool.query(`SELECT id FROM ad_creatives WHERE business_id = $1 AND kind IN ('logo', 'image') AND mime ~ '^image/(png|jpeg|webp)$'
      AND review_status = 'approved' ORDER BY (kind = 'logo') DESC, id DESC LIMIT 1`, [businessId]),
  ]);
  if (!videos.length) throw new VideoError('Analyse a video first: Cloudy builds ideas from the strongest moments of your analysed videos.', 409);
  const text = ideaText({ businessName: biz.name, profile: profile ?? {}, currency: biz.currency, products: products.map((p) => ({ name: p.name, price: Number(p.price_minor) / 100 })) });
  const ideas = videoIdeas({ videos, text, assets: { logoId: logo?.id ?? null, endCardId: logo?.id ?? null } });
  if (!ideas.length) throw new VideoError('Cloudy found no usable moments in the analysed videos (they may be too short). Make a plan by hand instead.', 409);
  const made = [];
  for (const idea of ideas) made.push(await createConcept(pool, { businessId, title: idea.title, spec: idea.spec, origin: 'cloudy', notes: idea.notes, userId }));
  return made;
}

// A plan the owner edited in the studio (the whole spec is re-checked; a plan being rendered cannot change).
export async function updateConcept(pool, { businessId, conceptId, title, spec, notes }) {
  const { rows: [c] } = await pool.query('SELECT * FROM video_concepts WHERE id = $1 AND business_id = $2', [conceptId, businessId]);
  if (!c) throw new VideoError('That video plan is not in this business.', 404);
  const { rows: [busy] } = await pool.query("SELECT 1 FROM video_jobs WHERE concept_id = $1 AND business_id = $2 AND status IN ('queued', 'running') LIMIT 1", [c.id, businessId]);
  if (busy) throw new VideoError('This plan is being rendered: wait until it finishes, then edit it.', 409);
  const clean = validateSpec(spec);
  await checkSpecSources(pool, businessId, clean);
  const t = String(title ?? c.title).trim().slice(0, 120) || c.title;
  const { rows: [u] } = await pool.query(
    "UPDATE video_concepts SET title = $3, spec = $4, notes = $5, origin = CASE WHEN origin = 'cloudy' THEN 'cloudy' ELSE 'owner' END, status = 'draft', error = NULL, updated_at = now() WHERE id = $1 AND business_id = $2 RETURNING *",
    [c.id, businessId, t, JSON.stringify(clean), notes == null ? c.notes : String(notes).slice(0, 2000) || null]);
  return u;
}

export async function deleteConcept(pool, { businessId, conceptId }) {
  const { rows: [busy] } = await pool.query("SELECT 1 FROM video_jobs WHERE concept_id = $1 AND business_id = $2 AND status = 'running' LIMIT 1", [conceptId, businessId]);
  if (busy) throw new VideoError('This plan is being rendered right now: wait until it finishes.', 409);
  // Finished videos stay in the library (their link to the plan is cleared); waiting renders are removed.
  const { rowCount } = await pool.query('DELETE FROM video_concepts WHERE id = $1 AND business_id = $2', [conceptId, businessId]);
  if (!rowCount) throw new VideoError('That video plan is not in this business.', 404);
}

// The studio's library choices: analysed / usable videos, images (logo, end card) and audio of THIS business.
export async function studioLibrary(pool, businessId) {
  const { rows } = await pool.query(`SELECT id, kind, name, mime, duration_ms, width, height, analyzed_at, concept_id, review_status,
      video_analysis->'moments' AS moments, video_analysis->'scenes' AS scenes, poster IS NOT NULL AS has_poster, contact_sheet IS NOT NULL AS has_sheet
    FROM ad_creatives WHERE business_id = $1 AND review_status <> 'rejected' ORDER BY id DESC LIMIT 200`, [businessId]);
  return {
    videos: rows.filter((r) => r.kind === 'video' && /^video\//.test(r.mime)),
    sources: rows.filter((r) => r.kind === 'video' && /^video\//.test(r.mime) && r.concept_id == null),
    images: rows.filter((r) => ['image', 'logo'].includes(r.kind) && /^image\/(png|jpeg|webp)$/.test(r.mime)),
    audio: rows.filter((r) => r.kind === 'audio'),
  };
}

// Plans with their renders (newest job per format) and finished videos; recent jobs with progress.
export async function studioData(pool, businessId, { conceptId = null } = {}) {
  const { rows: concepts } = await pool.query(
    `SELECT * FROM video_concepts WHERE business_id = $1 ${conceptId ? 'AND id = $2' : ''} ORDER BY id DESC LIMIT ${MAX_CONCEPTS}`,
    conceptId ? [businessId, conceptId] : [businessId]);
  const ids = concepts.map((c) => c.id);
  const [{ rows: jobs }, { rows: outputs }, { rows: analyses }] = await Promise.all([
    pool.query(`SELECT DISTINCT ON (concept_id, format) id, concept_id, format, status, progress, error, attempts, created_at, started_at, finished_at, result_creative_id
      FROM video_jobs WHERE business_id = $1 AND kind = 'render' AND concept_id = ANY($2::bigint[]) ORDER BY concept_id, format, id DESC`, [businessId, ids]),
    pool.query(`SELECT id, name, format, review_status, reviewed_at, duration_ms, width, height, size_bytes, concept_id, poster IS NOT NULL AS has_poster, created_at
      FROM ad_creatives WHERE business_id = $1 AND concept_id = ANY($2::bigint[]) ORDER BY id DESC`, [businessId, ids]),
    pool.query(`SELECT DISTINCT ON (creative_id) j.id, j.creative_id, j.status, j.progress, j.error, c.name FROM video_jobs j JOIN ad_creatives c ON c.id = j.creative_id AND c.business_id = j.business_id
      WHERE j.business_id = $1 AND j.kind = 'analyze' AND j.created_at > now() - interval '7 days' ORDER BY creative_id, j.id DESC`, [businessId]),
  ]);
  for (const c of concepts) {
    c.jobs = jobs.filter((j) => String(j.concept_id) === String(c.id));
    c.outputs = outputs.filter((o) => String(o.concept_id) === String(c.id));
  }
  const { rows: [counts] } = await pool.query(`SELECT count(*) FILTER (WHERE kind = 'analyze' AND created_at > now() - interval '1 day')::int AS analyze_today,
      count(*) FILTER (WHERE kind = 'render' AND created_at > now() - interval '1 day')::int AS render_today,
      count(*) FILTER (WHERE status IN ('queued', 'running'))::int AS active FROM video_jobs WHERE business_id = $1`, [businessId]);
  return {
    concepts, analyses, usage: await libraryUsage(pool, businessId),
    limits: { ...counts, daily: DAILY_LIMITS, maxActive: MAX_ACTIVE_JOBS },
    busy: jobs.some((j) => ['queued', 'running'].includes(j.status)) || analyses.some((a) => ['queued', 'running'].includes(a.status)),
  };
}

// The studio's edit form → a plan spec (validated afterwards by validateSpec).
const n = (v) => (v === undefined || v === null || String(v).trim() === '' ? undefined : Number(v));
export function specFromForm(body) {
  const clips = [];
  for (let i = 0; i < LIMITS.clips; i += 1) {
    const id = String(body[`clip_${i}_video`] ?? '').trim();
    if (!id) continue;
    clips.push({ creative_id: id, start: n(body[`clip_${i}_start`]), end: n(body[`clip_${i}_end`]) });
  }
  // Captions: one per line, "start-end | text" (e.g. "0.5-3 | Glow in 7 days").
  const captions = String(body.captions ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l, i) => {
    const m = /^(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*\|\s*(.+)$/.exec(l);
    if (!m) throw new VideoError(`Caption line ${i + 1}: write it as "start-end | text", e.g. "0.5-3 | Glow in 7 days".`);
    return { start: Number(m[1]), end: Number(m[2]), text: m[3] };
  });
  const formats = Object.keys(FORMATS).filter((f) => body[`format_${f}`] === 'on' || (Array.isArray(body.formats) ? body.formats.includes(f) : body.formats === f));
  const spec = {
    formats, clips, captions,
    headline: String(body.headline ?? '').trim() ? { text: body.headline, start: n(body.headline_start) ?? 0, end: n(body.headline_end) ?? 3 } : null,
    cta: String(body.cta ?? '').trim() ? { text: body.cta, start: n(body.cta_start) ?? 0 } : null,
    logo_creative_id: String(body.logo ?? '').trim() || null,
    end_card: String(body.end_card ?? '').trim() ? { image_creative_id: body.end_card, seconds: n(body.end_card_seconds) ?? 2 } : null,
    music: String(body.music ?? '').trim() ? { creative_id: body.music, volume: n(body.music_volume) ?? 0.3 } : null,
    voiceover: String(body.voiceover ?? '').trim() ? { creative_id: body.voiceover, volume: n(body.voiceover_volume) ?? 1 } : null,
    keep_original_audio: body.keep_original_audio === 'on',
    original_volume: n(body.original_volume) ?? 1,
    brand_color: String(body.brand_color ?? '#111111').trim() || '#111111',
  };
  if (!formats.length) throw new VideoError('Choose at least one format.');
  return spec;
}
