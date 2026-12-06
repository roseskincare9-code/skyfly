// Creative Studio, end to end on synthetic video (real FFmpeg, no outside service, no AI): upload → analysis →
// Cloudy's ideas → the owner's edits → render with progress → preview, approve → Media Buyer campaign draft;
// plus retries, fair turns between businesses, limits, temporary-file clean-up and isolation of every route.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { runFfmpeg } from '../src/video/ffmpeg.js';
import { probe } from '../src/video/analyze.js';
import { videoIdeas, ideaText } from '../src/video/ideas.js';
import { validateSpec } from '../src/video/render.js';
import { runNextJob, claimNextJob, enqueueAnalysis, assertLibraryRoom, cleanTempFiles, MAX_ACTIVE_JOBS, LIBRARY_LIMIT_BYTES, heartbeat } from '../src/services/videoJobs.js';
import { specFromForm } from '../src/services/videoStudio.js';

const { pool, app: expressApp } = setup();
const app = expressApp.listen(0);
let dir; let clip; let logo; let ownerA; let ownerB; let A; let B;
const mb = (biz) => `/businesses/${biz}/media-buyer`;
const post = async (agent, p, form = {}) => { const _csrf = await csrfToken(agent, `${p.match(/\/businesses\/\d+\/media-buyer/)[0]}?tab=creatives`); return agent.post(p).type('form').send({ _csrf, ...form }); };
const upload = async (agent, biz, buf, filename, contentType, kind) => { const _csrf = await csrfToken(agent, `${mb(biz)}?tab=creatives`); return agent.post(`${mb(biz)}/creatives`).field('_csrf', _csrf).field('kind', kind).attach('file', buf, { filename, contentType }); };
const ff = async (args) => { const r = await runFfmpeg(['-y', ...args]); assert.equal(r.code, 0, r.stderr.slice(-400)); };
const quiet = { log: {} };

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'video-flow-test-'));
  // 6 s, two scenes, with sound: a moving pattern, then moving colour bars.
  await ff(['-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=30:duration=3', '-f', 'lavfi', '-i', 'smptebars=size=360x640:rate=30:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=500:duration=6:sample_rate=48000', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-map', '2:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(dir, 'clip.mp4')]);
  await ff(['-f', 'lavfi', '-i', 'color=c=0x2E7D32:size=240x120', '-frames:v', '1', path.join(dir, 'logo.png')]);
  [clip, logo] = await Promise.all([readFile(path.join(dir, 'clip.mp4')), readFile(path.join(dir, 'logo.png'))]);
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  ownerA = await signUp(app, { name: 'Owner A', email: 'a@demo.test', business: 'Video Demo' });
  ownerB = await signUp(app, { name: 'Owner B', email: 'b@other.test', business: 'Other Biz' });
  [A, B] = await Promise.all(['Video Demo', 'Other Biz'].map(async (n) => (await pool.query('SELECT id FROM businesses WHERE name = $1', [n])).rows[0].id));
  await pool.query("INSERT INTO ad_profiles (business_id, offer, locations) VALUES ($1, 'Glow serum, 7-day results', 'Lagos, Abuja')", [A]);
  await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'serum', 'Glow serum', 1250000)", [A]);
  await heartbeat(pool, { test: true });
});
after(async () => { app.close(); await pool.end(); await rm(dir, { recursive: true, force: true }); });

describe("Cloudy's ideas (rules, not AI)", () => {
  test('ideas use the strongest moments and only the business\'s own text; every idea is a valid plan', () => {
    const videos = [{ id: 7, duration_ms: 12000, video_analysis: { duration: 12, moments: [{ start: 1, end: 5, score: 0.9, reasons: [] }, { start: 7, end: 11, score: 0.6, reasons: [] }] } }];
    const text = ideaText({ businessName: 'Video Demo', profile: { offer: 'Glow serum', locations: 'Lagos, Abuja' }, products: [{ name: 'Glow serum', price: 12500 }], currency: 'NGN' });
    assert.deepEqual([text.headline, text.price, text.delivery, text.cta], ['Glow serum', 'Glow serum · ₦12,500', 'Delivery in Lagos', 'Order now']);
    const ideas = videoIdeas({ videos, text, assets: { logoId: 9, endCardId: 9 } });
    assert.deepEqual(ideas.map((i) => i.title.split(':')[0]), ['Hook first', '6-second', 'Story']);
    assert.equal(ideas[0].spec.clips[0].start, 1, 'opens on the strongest moment');
    for (const i of ideas) { const v = validateSpec(i.spec); assert.ok(v.length <= 60); assert.ok(v.clips.every((c) => c.creative_id === '7')); }
    assert.deepEqual(videoIdeas({ videos: [], text }), []);
  });

  test('the edit form becomes a plan; a badly written caption line is explained', () => {
    const spec = specFromForm({ format_9x16: 'on', clip_0_video: '5', clip_0_start: '0.5', clip_0_end: '3', captions: '0.5-2 | Hello\n2-3.5 | ₦12,500', headline: 'Hi', cta: 'Order now', cta_start: '2', keep_original_audio: 'on' });
    assert.deepEqual(spec.clips, [{ creative_id: '5', start: 0.5, end: 3 }]);
    assert.equal(spec.captions[1].text, '₦12,500');
    assert.throws(() => specFromForm({ format_9x16: 'on', captions: 'no times here' }), /start-end \| text/);
    assert.throws(() => specFromForm({ clip_0_video: '5' }), /at least one format/);
  });
});

describe('upload → analysis → ideas → edit → render → approve → campaign draft', () => {
  let video; let logoId; let concept; let output;
  test('upload and analysis, with progress', async () => {
    assert.equal((await upload(ownerA, A, clip, 'demo.mp4', 'video/mp4', 'video')).status, 302);
    assert.equal((await upload(ownerA, A, logo, 'logo.png', 'image/png', 'logo')).status, 302);
    video = (await pool.query("SELECT id FROM ad_creatives WHERE business_id = $1 AND kind = 'video'", [A])).rows[0].id;
    logoId = (await pool.query("SELECT id FROM ad_creatives WHERE business_id = $1 AND kind = 'logo'", [A])).rows[0].id;
    await post(ownerA, `${mb(A)}/creatives/${video}/analyze`);
    const studio = await ownerA.get(`${mb(A)}/studio`).expect(200);
    assert.match(studio.text, /data-analysis-progress/); assert.match(studio.text, /http-equiv="refresh"/, 'the page refreshes while work is waiting');
    const r = await runNextJob(pool, quiet);
    assert.equal(r.status, 'done', r.error);
    const { rows: [j] } = await pool.query('SELECT progress, progress_at FROM video_jobs WHERE id = $1', [r.id]);
    assert.equal(j.progress, 1); assert.ok(j.progress_at);
  });

  test("Cloudy's ideas appear; another business cannot see or use them", async () => {
    assert.equal((await post(ownerA, `${mb(A)}/studio/ideas`)).headers.location, `${mb(A)}/studio?done=ideas`);
    const { rows } = await pool.query('SELECT id, origin, spec FROM video_concepts WHERE business_id = $1 ORDER BY id', [A]);
    assert.ok(rows.length >= 2); assert.ok(rows.every((c) => c.origin === 'cloudy'));
    assert.ok(rows.every((c) => c.spec.clips.every((x) => x.creative_id === String(video))));
    assert.equal(rows[0].spec.logo_creative_id, String(logoId));
    concept = rows[0].id;
    const page = await ownerA.get(`${mb(A)}/studio`).expect(200);
    assert.match(page.text, /Hook first: Glow serum, 7-day results/);
    assert.equal((await ownerB.get(`${mb(B)}/studio/concepts/${concept}`)).status, 404);
    assert.equal((await ownerB.get(`${mb(A)}/studio`)).status === 200, false);
    assert.equal((await post(ownerB, `${mb(B)}/studio/concepts/${concept}/render`)).status, 404);
    assert.equal((await post(ownerB, `${mb(B)}/studio/concepts/${concept}/delete`)).status, 404);
    assert.equal((await post(ownerB, `${mb(B)}/studio/ideas`)).status, 409, 'B has no analysed videos of its own');
  });

  test('the owner edits the plan (trim, combine, captions, text, logo, formats); mistakes are shown with what was typed', async () => {
    const form = { title: 'Demo ad', format_9x16: 'on', format_1x1: 'on', clip_0_video: String(video), clip_0_start: '0.5', clip_0_end: '2.5', clip_1_video: String(video), clip_1_start: '3.5', clip_1_end: '5.5',
      headline: 'Glow in 7 days', headline_start: '0', headline_end: '2', captions: '0.3-1.8 | Real results\n2-3.8 | Glow serum · ₦12,500', cta: 'Order now', cta_start: '2.5', logo: String(logoId), brand_color: '#2E7D32', keep_original_audio: 'on', original_volume: '0.8', then: 'save' };
    const bad = await post(ownerA, `${mb(A)}/studio/concepts/${concept}`, { ...form, captions: '5-6 | Too late' });
    assert.equal(bad.status, 400); assert.match(bad.text, /Caption 1: the times are not valid/); assert.match(bad.text, /Too late/, 'typed text kept');
    const stolen = await post(ownerA, `${mb(A)}/studio/concepts/${concept}`, { ...form, clip_1_video: '999999' });
    assert.equal(stolen.status, 404);
    assert.equal((await post(ownerA, `${mb(A)}/studio/concepts/${concept}`, form)).headers.location, `${mb(A)}/studio/concepts/${concept}?done=saved`);
    const { rows: [c] } = await pool.query('SELECT title, spec FROM video_concepts WHERE id = $1', [concept]);
    assert.equal(c.title, 'Demo ad'); assert.deepEqual(c.spec.formats, ['9x16', '1x1']); assert.equal(c.spec.length, 4); assert.equal(c.spec.captions.length, 2);
  });

  test('render: queued once per format, progress shown, real MP4s (trimmed, combined, captioned, resized)', async () => {
    assert.match((await post(ownerA, `${mb(A)}/studio/concepts/${concept}/render`)).headers.location, /done=rendering/);
    await post(ownerA, `${mb(A)}/studio/concepts/${concept}/render`);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM video_jobs WHERE concept_id = $1 AND status = 'queued'", [concept])).rows[0].n, 2, 'no duplicate jobs');
    const editing = await post(ownerA, `${mb(A)}/studio/concepts/${concept}`, { title: 'x', format_9x16: 'on', clip_0_video: String(video), clip_0_start: '0', clip_0_end: '1' });
    assert.equal(editing.status, 409, 'a plan being rendered cannot change');
    const status = await ownerA.get(`${mb(A)}/studio/status.json`).expect(200);
    assert.equal(status.body.jobs.filter((j) => j.kind === 'render').length, 2);
    assert.ok(!(await ownerB.get(`${mb(B)}/studio/status.json`)).body.jobs.length, 'B sees none of A\'s jobs');
    for (let k = 0; k < 2; k += 1) assert.equal((await runNextJob(pool, quiet)).status, 'done');
    const { rows } = await pool.query("SELECT id, format, data, review_status, width, height FROM ad_creatives WHERE business_id = $1 AND concept_id = $2 ORDER BY format", [A, concept]);
    assert.deepEqual(rows.map((r) => [r.format, r.review_status, r.width, r.height]), [['1x1', 'draft', 1080, 1080], ['9x16', 'draft', 1080, 1920]]);
    for (const r of rows) {
      const f = path.join(dir, `${r.format}.mp4`); await writeFile(f, r.data);
      const p = await probe(f);
      assert.deepEqual([p.codec, p.width, p.height, p.has_audio], ['h264', r.width, r.height, true]);
      assert.ok(Math.abs(p.duration - 4) < 0.15);
    }
    output = rows.find((r) => r.format === '9x16').id;
    const page = await ownerA.get(`${mb(A)}/studio/concepts/${concept}`).expect(200);
    assert.match(page.text, new RegExp(`data-output="${output}" data-review-status="draft"`));
    assert.match(page.text, /data-job-status="done"/);
  });

  test('a failed render is shown with its reason and can be tried again (by this business only)', async () => {
    const { rows: [j] } = await pool.query("INSERT INTO video_jobs (business_id, kind, concept_id, format, status, error, attempts) VALUES ($1, 'render', $2, '4x5', 'failed', 'The video could not be rendered: test', 1) RETURNING id", [A, concept]);
    assert.match((await ownerA.get(`${mb(A)}/studio/concepts/${concept}`)).text, /The video could not be rendered: test/);
    assert.equal((await post(ownerB, `${mb(B)}/studio/jobs/${j.id}/retry`)).status, 404);
    assert.match((await post(ownerA, `${mb(A)}/studio/jobs/${j.id}/retry`)).headers.location, /done=retrying/);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM video_jobs WHERE concept_id = $1 AND format = '4x5' AND status = 'queued'", [concept])).rows[0].n, 1);
    assert.equal((await post(ownerA, `${mb(A)}/studio/jobs/${j.id}/retry`)).status, 409, 'already waiting');
    assert.equal((await runNextJob(pool, quiet)).status, 'done');
  });

  test('the owner approves the finished video; the Media Buyer receives it and drafts a campaign (nothing in Meta)', async () => {
    const draftTry = await post(ownerA, `${mb(A)}/creatives/${output}/campaign-draft`);
    assert.equal(draftTry.status, 400, 'a draft video cannot enter a campaign');
    assert.equal((await post(ownerB, `${mb(B)}/creatives/${output}/approve`, { concept: String(concept) })).status, 404);
    assert.equal((await post(ownerA, `${mb(A)}/creatives/${output}/approve`, { concept: String(concept) })).headers.location, `${mb(A)}/studio/concepts/${concept}?done=approved`);
    assert.match((await ownerA.get(`${mb(A)}/studio/concepts/${concept}`)).text, new RegExp(`data-draft-campaign="${output}"`));
    const r = await post(ownerA, `${mb(A)}/creatives/${output}/campaign-draft`);
    const itemId = r.headers.location.split('/').pop();
    const { rows: [it] } = await pool.query('SELECT kind, status, ad_account_id, body FROM ad_items WHERE id = $1 AND business_id = $2', [itemId, A]);
    assert.deepEqual([it.kind, it.status, it.ad_account_id], ['campaign_draft', 'proposed', null]);
    assert.equal(it.body.plan.ad_sets[0].ads[0].creative_id, String(output));
    assert.match(it.body.check.errors.join(' '), /Connect this business's Meta ad account/);
    const page = await ownerA.get(`${mb(A)}/items/${itemId}`).expect(200);
    assert.match(page.text, new RegExp(`data-plan-video="${output}"`)); assert.match(page.text, /data-no-account/);
    assert.equal((await post(ownerA, `${mb(A)}/items/${itemId}/approve`)).status, 409, 'nothing can be built (or spent) without a connected account and approval');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM ad_builds WHERE business_id = $1', [A])).rows[0].n, 0);
  });
});

describe('fair use, limits and clean-up', () => {
  test('fair turns: a business that just had a job waits behind one that has not', async () => {
    const vA = (await pool.query("SELECT id FROM ad_creatives WHERE business_id = $1 AND kind = 'video' AND concept_id IS NULL", [A])).rows[0].id;
    assert.equal((await upload(ownerB, B, clip, 'b.mp4', 'video/mp4', 'video')).status, 302);
    const vB = (await pool.query("SELECT id FROM ad_creatives WHERE business_id = $1 AND kind = 'video'", [B])).rows[0].id;
    await enqueueAnalysis(pool, { businessId: A, creativeId: vA });   // A queued first...
    await enqueueAnalysis(pool, { businessId: B, creativeId: vB });   // ...but B has never had a turn
    const first = await claimNextJob(pool);
    assert.equal(String(first.business_id), String(B));
    await pool.query("UPDATE video_jobs SET status = 'failed', locked_at = NULL WHERE status IN ('queued', 'running')");
  });

  test(`at most ${MAX_ACTIVE_JOBS} jobs waiting per business, and a library allowance`, async () => {
    const { rows: [c] } = await pool.query("SELECT id FROM video_concepts WHERE business_id = $1 LIMIT 1", [A]);
    await pool.query(`INSERT INTO video_jobs (business_id, kind, concept_id, format, status) SELECT $1, 'render', $2, '1x1', 'done' FROM generate_series(1, 1)`, [A, c.id]);
    const vA = (await pool.query("SELECT id FROM ad_creatives WHERE business_id = $1 AND kind = 'video' AND concept_id IS NULL", [A])).rows[0].id;
    // Fill the queue with other businesses' style placeholders for A: distinct analysis jobs need distinct videos.
    for (let k = 0; k < MAX_ACTIVE_JOBS; k += 1) {
      const { rows: [v] } = await pool.query("INSERT INTO ad_creatives (business_id, kind, name, mime, size_bytes, data) VALUES ($1, 'video', $2, 'video/mp4', 1, '\\x00') RETURNING id", [A, `filler${k}.mp4`]);
      await enqueueAnalysis(pool, { businessId: A, creativeId: v.id });
    }
    await assert.rejects(enqueueAnalysis(pool, { businessId: A, creativeId: vA }), (e) => e.status === 429 && /at most 6/.test(e.message));
    await enqueueAnalysis(pool, { businessId: B, creativeId: (await pool.query("SELECT id FROM ad_creatives WHERE business_id = $1", [B])).rows[0].id }); // B unaffected
    await assert.rejects(assertLibraryRoom(pool, A, LIBRARY_LIMIT_BYTES), (e) => e.status === 413 && /library is full/.test(e.message));
    await pool.query("UPDATE video_jobs SET status = 'failed' WHERE status = 'queued'");
  });

  test('temporary folders left by a stopped worker are removed; others are kept', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'tmpclean-'));
    await mkdir(path.join(tmp, 'skyfly-job-old')); await mkdir(path.join(tmp, 'skyfly-job-new')); await mkdir(path.join(tmp, 'someone-else'));
    const old = new Date(Date.now() - 2 * 3600 * 1000);
    await utimes(path.join(tmp, 'skyfly-job-old'), old, old); await utimes(path.join(tmp, 'someone-else'), old, old);
    assert.equal(await cleanTempFiles({ dir: tmp }), 1);
    assert.deepEqual((await readdir(tmp)).sort(), ['skyfly-job-new', 'someone-else']);
    await rm(tmp, { recursive: true, force: true });
  });

  test('a running job reports progress and keeps its lock; a silent one is put back', async () => {
    const { rows: [v] } = await pool.query("INSERT INTO ad_creatives (business_id, kind, name, mime, size_bytes, data) VALUES ($1, 'video', 'p.mp4', 'video/mp4', 1, '\\x00') RETURNING id", [B]);
    const { job } = await enqueueAnalysis(pool, { businessId: B, creativeId: v.id });
    await pool.query("UPDATE video_jobs SET status = 'running', attempts = 1, locked_at = now() - interval '2 minutes' WHERE id = $1", [job.id]);
    assert.equal(await claimNextJob(pool), null, 'still within its time: not taken over');
    await pool.query("UPDATE video_jobs SET locked_at = now() - interval '4 minutes' WHERE id = $1", [job.id]);
    assert.equal((await claimNextJob(pool)).id, job.id, 'silent for 3+ minutes: put back and taken again');
  });
});
