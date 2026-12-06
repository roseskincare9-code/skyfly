// Video studio, foundation: the queue (video_jobs), the worker's FFmpeg analysis and rendering (real FFmpeg on
// tiny synthetic clips made here), the owner's approval of rendered videos, and isolation between businesses
// (routes, the worker, and the database's composite keys). No outside service is called.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';
import { runFfmpeg } from '../src/video/ffmpeg.js';
import { parseProbe, probe, summarise } from '../src/video/analyze.js';
import { validateSpec, assText, buildAss, buildRenderArgs } from '../src/video/render.js';
import { enqueueAnalysis, createConcept, enqueueRender, runNextJob, claimNextJob, heartbeat, workerStatus, DAILY_LIMITS } from '../src/services/videoJobs.js';

const { pool, app: expressApp } = setup();
const app = expressApp.listen(0);
let dir; let clip; let silentClip; let png; let mp3;
let ownerA; let ownerB; let staffA; let A; let B;
const mb = (biz) => `/businesses/${biz}/media-buyer`;
const post = async (agent, p, form = {}) => { const _csrf = await csrfToken(agent, `${p.match(/\/businesses\/\d+\/media-buyer/)[0]}?tab=creatives`); return agent.post(p).type('form').send({ _csrf, ...form }); };
const upload = async (agent, biz, { buf, filename, contentType, kind }) => {
  const _csrf = await csrfToken(agent, `${mb(biz)}?tab=creatives`);
  return agent.post(`${mb(biz)}/creatives`).field('_csrf', _csrf).field('kind', kind).attach('file', buf, { filename, contentType });
};
const idOf = async (biz, name) => (await pool.query('SELECT id FROM ad_creatives WHERE business_id = $1 AND name = $2 ORDER BY id DESC LIMIT 1', [biz, name])).rows[0].id;
const ff = async (args) => { const r = await runFfmpeg(['-y', ...args]); assert.equal(r.code, 0, r.stderr.slice(-500)); };

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'skyfly-video-test-'));
  // Two scenes (a test pattern, then a plain colour) with a tone, 4 s, small; a silent clip; a logo; a music file.
  await ff(['-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=30:duration=2', '-f', 'lavfi', '-i', 'color=c=0x2060C0:size=360x640:rate=30:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4:sample_rate=48000', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-map', '2:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(dir, 'clip.mp4')]);
  await ff(['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(dir, 'silent.mp4')]);
  await ff(['-f', 'lavfi', '-i', 'color=c=0xB0306A:size=200x100', '-frames:v', '1', path.join(dir, 'logo.png')]);
  await ff(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=2', '-c:a', 'libmp3lame', '-b:a', '64k', path.join(dir, 'music.mp3')]);
  [clip, silentClip, png, mp3] = await Promise.all(['clip.mp4', 'silent.mp4', 'logo.png', 'music.mp3'].map((f) => readFile(path.join(dir, f))));

  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  ownerA = await signUp(app, { name: 'Owner A', email: 'a@alpha.test', business: 'Alpha Glow' });
  ownerB = await signUp(app, { name: 'Owner B', email: 'b@beta.test', business: 'Beta Bakes' });
  [A, B] = await Promise.all(['Alpha Glow', 'Beta Bakes'].map(async (n) => (await pool.query('SELECT id FROM businesses WHERE name = $1', [n])).rows[0].id));
  const { rows: [s] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('staff@alpha.test', $1, 'Staff', now()) RETURNING id", [await hashPassword('correct-horse-battery')]);
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [A, s.id]);
  staffA = request.agent(app); const c = await csrfToken(staffA, '/login');
  await staffA.post('/login').type('form').send({ _csrf: c, email: 'staff@alpha.test', password: 'correct-horse-battery' }).expect(302);
});
after(async () => { app.close(); await pool.end(); await rm(dir, { recursive: true, force: true }); });

describe('analysis and render building blocks (no database)', () => {
  test('probe reads size, duration, sound and turns rotated phone videos upright', async () => {
    const p = await probe(path.join(dir, 'clip.mp4'));
    assert.deepEqual([p.width, p.height, p.has_audio, p.has_video, Math.round(p.duration)], [360, 640, true, true, 4]);
    assert.equal((await probe(path.join(dir, 'silent.mp4'))).has_audio, false);
    const rotated = parseProbe('  Duration: 00:00:10.50, start: 0\n  Stream #0:0[0x1](und): Video: h264 (High), yuv420p(tv), 1920x1080, 30 fps\n      displaymatrix: rotation of -90.00 degrees\n');
    assert.deepEqual([rotated.width, rotated.height, rotated.rotation, rotated.duration], [1080, 1920, 270, 10.5]);
    assert.throws(() => parseProbe('Invalid data found when processing input'), /not a video/);
  });

  test('moments: windows with movement, sound and light win; silent and dark ones are labelled', () => {
    const frames = []; const audioFrames = [];
    for (let t = 0; t < 10; t += 0.25) {
      frames.push({ t, 'lavfi.signalstats.YAVG': t < 5 ? 20 : 130, 'lavfi.scd.score': t >= 6 && t < 9 ? 8 : 0.5, ...(t === 5 ? { 'lavfi.scd.score': 40 } : {}) });
      audioFrames.push({ t, 'lavfi.astats.Overall.RMS_level': t < 5 ? -Infinity : -18 });
    }
    const s = summarise({ duration: 10, hasAudio: true, frames, audioFrames, silences: [{ start: 0, end: 5 }] });
    assert.deepEqual(s.scenes, [{ start: 0, end: 5 }, { start: 5, end: 10 }]);
    const best = [...s.moments].sort((a, b) => b.score - a.score)[0];
    assert.ok(best.start >= 5, 'the lit, moving, voiced part is the strongest');
    assert.ok(best.reasons.includes('movement') && best.reasons.includes('clear sound or speech'));
    const first = s.moments.find((m) => m.start < 5);
    assert.ok(first.reasons.includes('dark') && first.reasons.includes('mostly silent'));
    assert.equal(s.seconds[1].silent, 1); assert.equal(s.seconds[7].silent, 0);
  });

  test('plans are checked: lengths, times, formats, text limits and colours', () => {
    const ok = { clips: [{ creative_id: 1, start: 0, end: 2 }] };
    assert.deepEqual(validateSpec(ok).formats, ['9x16']);
    for (const [bad, msg] of [
      [{}, /at least one moment/], [{ clips: [{ creative_id: 'x', start: 0, end: 1 }] }, /choose a video/],
      [{ clips: [{ creative_id: 1, start: 2, end: 2.1 }] }, /not valid/], [{ clips: Array(9).fill({ creative_id: 1, start: 0, end: 1 }) }, /At most 8/],
      [{ clips: [{ creative_id: 1, start: 0, end: 61 }] }, /most is 60/], [{ ...ok, formats: ['16x9'] }, /Unknown format/],
      [{ ...ok, headline: { text: 'x'.repeat(61) } }, /longer than 60/], [{ ...ok, brand_color: 'red' }, /#1A2B3C/],
      [{ ...ok, captions: [{ text: 'hi', start: 5, end: 6 }] }, /times are not valid/], [{ ...ok, end_card: { image_creative_id: 2, seconds: 9 } }, /1\.5 and 4/],
      [{ ...ok, music: { creative_id: 3, volume: 5 } }, /between 0 and 2/],
    ]) assert.throws(() => validateSpec(bad), msg);
    const v = validateSpec({ ...ok, end_card: { image_creative_id: 2, seconds: 2 }, cta: { text: 'Order now', start: 1 } });
    assert.deepEqual([v.length, v.cta.end], [4, 4], 'the call to action stays to the end, over the end card');
  });

  test('text cannot inject subtitle commands or filter options', () => {
    assert.equal(assText('{\\fs200}Big\\Nnew\nline'), '(⧵fs200)Big⧵Nnew\\Nline');
    const spec = validateSpec({ clips: [{ creative_id: 1, start: 0, end: 2 }], headline: { text: "50% off: it's {here}" }, captions: [{ text: 'a,b;c[d]', start: 0, end: 1 }] });
    const ass = buildAss(spec, '9x16');
    assert.match(ass, /PlayResY: 1920/); assert.match(ass, /50% off: it's \(here\)/);
    const args = buildRenderArgs(spec, '9x16', new Map([['1', { path: '/x/clip;rm -rf.mp4', has_audio: true, duration: 4 }]]), 'out.mp4');
    const graph = args[args.indexOf('-filter_complex') + 1];
    assert.ok(!graph.includes('50%') && !graph.includes('a,b'), 'text is only in the subtitle file');
    assert.ok(args.includes('/x/clip;rm -rf.mp4'), 'file paths are separate arguments (no shell)');
  });
});

describe('library uploads, analysis queue and isolation', () => {
  test('owners upload videos and audio; audio must be typed as audio', async () => {
    assert.equal((await upload(ownerA, A, { buf: clip, filename: 'ugc.mp4', contentType: 'video/mp4', kind: 'video' })).status, 302);
    assert.equal((await upload(ownerA, A, { buf: silentClip, filename: 'silent.mp4', contentType: 'video/mp4', kind: 'video' })).status, 302);
    assert.equal((await upload(ownerA, A, { buf: png, filename: 'logo.png', contentType: 'image/png', kind: 'logo' })).status, 302);
    assert.equal((await upload(ownerA, A, { buf: mp3, filename: 'track.mp3', contentType: 'audio/mpeg', kind: 'audio' })).status, 302);
    assert.equal((await upload(ownerB, B, { buf: clip, filename: 'b.mp4', contentType: 'video/mp4', kind: 'video' })).status, 302);
    const wrong = await upload(ownerA, A, { buf: mp3, filename: 'x.mp3', contentType: 'audio/mpeg', kind: 'image' });
    assert.equal(wrong.status, 400); assert.match(wrong.text, /Music or voiceover/);
    const { rows } = await pool.query('SELECT kind, review_status FROM ad_creatives WHERE business_id = $1 ORDER BY id', [A]);
    assert.deepEqual(rows.map((r) => r.kind), ['video', 'video', 'logo', 'audio']);
    assert.ok(rows.every((r) => r.review_status === 'approved'), "the owner's own uploads are approved");
  });

  test('analysing: queued once, by the business only; staff and other businesses cannot', async () => {
    const v = await idOf(A, 'ugc.mp4');
    assert.equal((await post(ownerA, `${mb(A)}/creatives/${v}/analyze`)).headers.location, `${mb(A)}?tab=creatives&done=analysis_queued`);
    await post(ownerA, `${mb(A)}/creatives/${v}/analyze`); // already waiting: not queued twice
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM video_jobs WHERE creative_id = $1 AND status = 'queued'", [v])).rows[0].n, 1);
    assert.equal((await post(ownerB, `${mb(B)}/creatives/${v}/analyze`)).status, 404, "another business's video");
    assert.equal((await ownerB.get(`${mb(A)}/creatives/${v}/poster`)).status, 404);
    const staff = await staffA.get(`${mb(A)}?tab=creatives`);
    assert.ok([302, 403, 404].includes(staff.status), 'staff have no Media Buyer access');
    await assert.rejects(enqueueAnalysis(pool, { businessId: A, creativeId: await idOf(A, 'logo.png') }), /Only videos/);
    await assert.rejects(enqueueAnalysis(pool, { businessId: B, creativeId: v }), /not in this business/);
    // The database itself refuses a job that mixes two businesses.
    await assert.rejects(pool.query("INSERT INTO video_jobs (business_id, kind, creative_id, status) VALUES ($1, 'analyze', $2, 'done')", [B, v]), { code: '23503' });
  });

  test('the page says honestly when the video worker is not running', async () => {
    assert.match((await ownerA.get(`${mb(A)}?tab=creatives`)).text, /data-video-worker-off/);
    await heartbeat(pool, { test: true });
    assert.equal((await workerStatus(pool)).alive, true);
    const page = await ownerA.get(`${mb(A)}?tab=creatives`);
    assert.doesNotMatch(page.text, /data-video-worker-off/); assert.match(page.text, /Waiting for analysis/);
  });

  test('the worker analyses the video: scenes, strongest moments, poster and contact sheet', async () => {
    const v = await idOf(A, 'ugc.mp4');
    const done = await runNextJob(pool, { log: {} });
    assert.equal(done.status, 'done', done.error);
    const { rows: [c] } = await pool.query('SELECT video_analysis a, duration_ms, width, height, poster, contact_sheet FROM ad_creatives WHERE id = $1', [v]);
    assert.deepEqual([c.width, c.height, Math.round(c.duration_ms / 1000)], [360, 640, 4]);
    assert.equal(c.a.scenes.length, 2, 'the cut from pattern to plain colour is found');
    assert.ok(Math.abs(c.a.scenes[1].start - 2) < 0.5);
    assert.ok(c.a.moments.length >= 1 && c.a.has_audio);
    assert.ok(c.poster.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])) && c.contact_sheet.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])));
    const page = await ownerA.get(`${mb(A)}?tab=creatives`);
    assert.match(page.text, /Skyfly&#39;s analysis|Skyfly's analysis/); assert.match(page.text, /2 scenes/); assert.match(page.text, /Strongest moments/);
    const poster = await ownerA.get(`${mb(A)}/creatives/${v}/poster`).expect(200);
    assert.equal(poster.headers['content-type'], 'image/jpeg');
    assert.equal(await runNextJob(pool), null, 'queue empty');
  });

  test('a damaged video fails with a short reason (the job is not retried forever)', async () => {
    const { rows: [c] } = await pool.query("INSERT INTO ad_creatives (business_id, kind, name, mime, size_bytes, data) VALUES ($1, 'video', 'broken.mp4', 'video/mp4', 5, '\\x0001020304') RETURNING id", [A]);
    await enqueueAnalysis(pool, { businessId: A, creativeId: c.id });
    const r = await runNextJob(pool, { log: {} });
    assert.equal(r.status, 'failed'); assert.match(r.error, /not a video|could not|no picture/i);
    assert.match((await ownerA.get(`${mb(A)}?tab=creatives`)).text, /Analysis failed/);
  });

  test('a job cut off by a worker restart is put back once, then failed', async () => {
    const v = await idOf(A, 'silent.mp4');
    const { job } = await enqueueAnalysis(pool, { businessId: A, creativeId: v });
    await pool.query("UPDATE video_jobs SET status = 'running', attempts = 1, locked_at = now() - interval '20 minutes' WHERE id = $1", [job.id]);
    const again = await claimNextJob(pool);
    assert.equal(again.id, job.id); assert.equal(again.attempts, 2);
    await pool.query("UPDATE video_jobs SET locked_at = now() - interval '20 minutes' WHERE id = $1", [job.id]);
    assert.equal(await claimNextJob(pool), null);
    const { rows: [j] } = await pool.query('SELECT status, error FROM video_jobs WHERE id = $1', [job.id]);
    assert.equal(j.status, 'failed'); assert.match(j.error, /stopped while processing/);
  });

  test('each business has a daily limit', async () => {
    await pool.query("INSERT INTO video_jobs (business_id, kind, creative_id, status) SELECT $1, 'analyze', $2, 'done' FROM generate_series(1, $3)", [B, await idOf(B, 'b.mp4'), DAILY_LIMITS.analyze]);
    await assert.rejects(enqueueAnalysis(pool, { businessId: B, creativeId: await idOf(B, 'b.mp4') }), (e) => e.status === 429 && /limit of 30/.test(e.message));
  });
});

describe('rendering finished videos, and approval', () => {
  let concept;
  test("a plan may only use this business's own library items", async () => {
    const spec = { clips: [{ creative_id: await idOf(B, 'b.mp4'), start: 0, end: 2 }] };
    await assert.rejects(createConcept(pool, { businessId: A, title: 'Stolen', spec }), /not in this business/);
    await assert.rejects(createConcept(pool, { businessId: A, title: 'Wrong kind', spec: { clips: [{ creative_id: await idOf(A, 'logo.png'), start: 0, end: 2 }] } }), /not a usable video/);
    await assert.rejects(createConcept(pool, { businessId: A, title: 'Music as logo', spec: { clips: [{ creative_id: await idOf(A, 'ugc.mp4'), start: 0, end: 2 }], logo_creative_id: await idOf(A, 'track.mp3') } }), /not a PNG/);
  });

  test('the worker renders each format: cuts, captions, logo, end card, music; saved as a draft', async () => {
    const [ugc, silent, logo, track] = await Promise.all(['ugc.mp4', 'silent.mp4', 'logo.png', 'track.mp3'].map((n) => idOf(A, n)));
    concept = await createConcept(pool, { businessId: A, title: 'Glow in 7 days', origin: 'owner', spec: {
      formats: ['9x16', '1x1'], clips: [{ creative_id: ugc, start: 0.5, end: 2.5 }, { creative_id: silent, start: 0, end: 1.5 }],
      headline: { text: 'Glow in 7 days', start: 0, end: 2 }, captions: [{ text: 'Real results — ₦12,500', start: 0.3, end: 2 }],
      cta: { text: 'Order now', start: 2 }, logo_creative_id: logo, end_card: { image_creative_id: logo, seconds: 1.5 }, music: { creative_id: track, volume: 0.3 }, brand_color: '#B0306A',
    } });
    const jobs = await enqueueRender(pool, { businessId: A, conceptId: concept.id });
    assert.equal(jobs.length, 2);
    assert.equal((await enqueueRender(pool, { businessId: A, conceptId: concept.id })).length, 0, 'not queued twice while waiting');
    await assert.rejects(enqueueRender(pool, { businessId: B, conceptId: concept.id }), /not in this business/);
    for (const _ of jobs) assert.equal((await runNextJob(pool, { log: {} })).status, 'done');
    const { rows } = await pool.query("SELECT id, name, format, review_status, mime, width, height, duration_ms, data, poster, source_creative_id, concept_id FROM ad_creatives WHERE business_id = $1 AND concept_id = $2 ORDER BY format", [A, concept.id]);
    assert.deepEqual(rows.map((r) => [r.format, r.review_status, r.mime, r.width, r.height, r.duration_ms]), [['1x1', 'draft', 'video/mp4', 1080, 1080, 5000], ['9x16', 'draft', 'video/mp4', 1080, 1920, 5000]]);
    for (const r of rows) {
      const f = path.join(dir, `out-${r.format}.mp4`); await writeFile(f, r.data);
      const p = await probe(f);
      assert.deepEqual([p.width, p.height, p.has_audio, p.codec, p.fps], [r.width, r.height, true, 'h264', 30]);
      assert.ok(Math.abs(p.duration - 5) < 0.15, `duration ${p.duration}`);
      assert.equal(String(r.source_creative_id), String(ugc)); assert.ok(r.poster.length > 1000);
    }
    assert.equal((await pool.query('SELECT status FROM video_concepts WHERE id = $1', [concept.id])).rows[0].status, 'done');
    // The caption is really drawn: the 9:16 frame at the caption's place differs from the same frame without text.
    const plain = await createConcept(pool, { businessId: A, title: 'No text', spec: { formats: ['9x16'], clips: [{ creative_id: ugc, start: 0.5, end: 2.5 }] } });
    await enqueueRender(pool, { businessId: A, conceptId: plain.id }); await runNextJob(pool, { log: {} });
    const { rows: [p2] } = await pool.query('SELECT data FROM ad_creatives WHERE concept_id = $1', [plain.id]);
    await writeFile(path.join(dir, 'plain.mp4'), p2.data);
    const crop = async (f) => { const o = path.join(dir, `${path.basename(f)}.gray`); await ff(['-ss', '1', '-i', f, '-frames:v', '1', '-vf', 'crop=1080:200:0:960,scale=108:20,format=gray', '-f', 'rawvideo', o]); return readFile(o); };
    const [withText, without] = await Promise.all([crop(path.join(dir, 'out-9x16.mp4')), crop(path.join(dir, 'plain.mp4'))]);
    let diff = 0; for (let k = 0; k < withText.length; k += 1) diff += Math.abs(withText[k] - without[k]);
    assert.ok(diff / withText.length > 5, `caption area changed (mean difference ${diff / withText.length})`);
  });

  test('rendered videos are drafts until the owner approves or rejects them', async () => {
    const { rows: [r] } = await pool.query("SELECT id FROM ad_creatives WHERE business_id = $1 AND concept_id = $2 AND format = '9x16'", [A, concept.id]);
    const page = await ownerA.get(`${mb(A)}?tab=creatives`);
    assert.match(page.text, new RegExp(`data-creative-row="${r.id}"[\\s\\S]*?Draft: waiting for your approval`));
    assert.equal((await post(ownerB, `${mb(B)}/creatives/${r.id}/approve`)).status, 404, 'another business cannot approve it');
    assert.equal((await post(ownerA, `${mb(A)}/creatives/${r.id}/approve`)).headers.location, `${mb(A)}?tab=creatives&done=approved`);
    assert.equal((await pool.query('SELECT review_status, reviewed_at FROM ad_creatives WHERE id = $1', [r.id])).rows[0].review_status, 'approved');
    assert.equal((await post(ownerA, `${mb(A)}/creatives/${r.id}/reject`)).status, 302);
    assert.equal((await pool.query('SELECT review_status FROM ad_creatives WHERE id = $1', [r.id])).rows[0].review_status, 'rejected');
    const { rows: log } = await pool.query("SELECT action FROM audit_log WHERE business_id = $1 AND action LIKE 'media_buyer.creative_%ed' ORDER BY id", [A]);
    assert.deepEqual(log.map((l) => l.action).slice(-2), ['media_buyer.creative_approved', 'media_buyer.creative_rejected']);
  });

  test('deleting a source video keeps the rendered videos (their link is cleared)', async () => {
    const ugc = await idOf(A, 'ugc.mp4');
    await post(ownerA, `${mb(A)}/creatives/${ugc}/delete`);
    const { rows } = await pool.query('SELECT source_creative_id FROM ad_creatives WHERE business_id = $1 AND concept_id = $2', [A, concept.id]);
    assert.equal(rows.length, 2); assert.ok(rows.every((r) => r.source_creative_id === null));
  });
});
