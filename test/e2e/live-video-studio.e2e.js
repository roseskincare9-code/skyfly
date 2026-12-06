// Live Creative Studio check on the deployed Skyfly, in the dedicated demo business "Skyfly Video Demo (test)"
// (signed in as its restricted live-test owner), with synthetic videos made here by FFmpeg. Exercises the real
// production worker: upload → analysis → Cloudy's ideas → edit → render (two formats) → download, reopen and
// verify the MP4s → owner approval → Media Buyer campaign draft. The demo business has no Meta ad account, so
// nothing is created in Meta, nothing is launched and nothing can spend. Another test business's owner tries to
// reach the demo business's videos, plans and jobs and must be refused every time.
//   SKYFLY_URL=https://getskyfly.com SKYFLY_OWNER_PASSWORD=… OUT=dir node test/e2e/live-video-studio.e2e.js
import { chromium } from 'playwright-core';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runFfmpeg } from '../../src/video/ffmpeg.js';
import { probe } from '../../src/video/analyze.js';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD;
if (!PASSWORD) throw new Error('No live-test sign-in: run this through the "Live video studio check" workflow');
const OUT = process.env.OUT || 'video-evidence';
const RUN = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
await mkdir(OUT, { recursive: true });
let failed = 0;
const step = async (name, fn) => { try { const i = await fn(); console.log(`PASS  ${name}${i ? ` — ${i}` : ''}`); return true; } catch (e) { failed += 1; console.log(`FAIL  ${name} — ${String(e.message).split('\n')[0].slice(0, 500)}`); return false; } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const ff = async (args) => { const r = await runFfmpeg(['-y', ...args]); ok(r.code === 0, r.stderr.slice(-300)); };

// Synthetic source material (no real person, product or customer).
const src = path.join(OUT, 'source.mp4'); const logoFile = path.join(OUT, 'logo.png');
await ff(['-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=5', '-f', 'lavfi', '-i', 'smptebars=size=720x1280:rate=30:duration=5',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10:sample_rate=48000', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-map', '2:a',
  '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
await ff(['-f', 'lavfi', '-i', 'color=c=0x1565C0:size=300x150', '-frames:v', '1', logoFile]);

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
async function signIn(email) {
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await p.goto(`${SKYFLY}/login`);
  await p.fill('#email', email); await p.fill('#password', PASSWORD);
  await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
  ok(!p.url().endsWith('/login'), `sign-in refused for ${email}`);
  return { p, own: p.url().match(/\/businesses\/(\d+)/)?.[1] ?? null };
}
const csrfOf = async (p, url) => { const r = await p.request.get(url); return /name="_csrf" value="([^"]+)"/.exec(await r.text())?.[1] ?? ''; };

const { p, own: D } = await signIn('e2e-video-owner@skyfly.invalid');
ok(D, 'the demo owner has no business');
const MB = `${SKYFLY}/businesses/${D}/media-buyer`;
const form = async (url, data, from = `${MB}?tab=creatives`) => p.request.post(url, { form: { _csrf: await csrfOf(p, from), ...data }, maxRedirects: 0 });
const status = async () => (await (await p.request.get(`${MB}/studio/status.json`)).json());
const evidence = { business: D, run: RUN };

await step('the demo business is the dedicated test business, with no Meta ad account', async () => {
  const page = await (await p.request.get(`${MB}?tab=settings`)).text();
  ok(/Skyfly Video Demo \(test\)/.test(page), 'not the demo business');
  ok(!/Verified with Meta/.test(page), 'a Meta account is connected: this check must run without one');
  return `business #${D}`;
});
await step('advertising profile for the demo (offer, delivery areas)', async () => {
  const r = await form(`${MB}/profile`, { industry: 'Demo (synthetic test)', offer: 'Demo glow serum', locations: 'Lagos, Abuja', audience: 'Test audience', goals: 'Online sales', website: 'https://getskyfly.com' }, `${MB}?tab=settings`);
  ok(r.status() === 302, `HTTP ${r.status()}`);
});

let videoId; let logoId;
await step('upload a synthetic video and a logo (stored in the demo business only)', async () => {
  for (const [file, name, type, kind] of [[src, `demo-${RUN}.mp4`, 'video/mp4', 'video'], [logoFile, `logo-${RUN}.png`, 'image/png', 'logo']]) {
    const r = await p.request.post(`${MB}/creatives`, { multipart: { _csrf: await csrfOf(p, `${MB}?tab=creatives`), kind, file: { name, mimeType: type, buffer: await readFile(file) } }, maxRedirects: 0 });
    ok(r.status() === 302 && /done=uploaded/.test(r.headers().location ?? ''), `${name}: HTTP ${r.status()}`);
  }
  const page = await (await p.request.get(`${MB}?tab=creatives`)).text();
  const idFor = (name) => new RegExp(`data-creative-row="(\\d+)"><td><a [^>]*>${name.replace('.', '\\.')}<`).exec(page)?.[1];
  videoId = idFor(`demo-${RUN}.mp4`); logoId = idFor(`logo-${RUN}.png`);
  ok(videoId && logoId, 'uploaded items not listed');
  return `video #${videoId}, logo #${logoId}`;
});

async function waitJobs(match, label, timeoutMs = 600000) {
  const seen = new Set(); const t0 = Date.now();
  for (;;) {
    const s = await status();
    const jobs = s.jobs.filter(match);
    for (const j of jobs) if (j.status === 'running') seen.add(Math.round(j.progress * 100));
    if (jobs.length && jobs.every((j) => ['done', 'failed'].includes(j.status))) return { jobs, progress: [...seen].sort((a, b) => a - b), seconds: Math.round((Date.now() - t0) / 1000), worker: s.worker };
    if (Date.now() - t0 > timeoutMs) throw new Error(`${label}: not finished after ${timeoutMs / 1000} s (worker ${s.worker.alive ? 'alive' : 'NOT running'}; statuses ${jobs.map((j) => j.status).join(', ')})`);
    await sleep(3000);
  }
}

await step('Cloudy analyses the video on the production worker (scenes, strongest moments, poster, contact sheet)', async () => {
  const r = await form(`${MB}/creatives/${videoId}/analyze`);
  ok(/done=analysis_queued/.test(r.headers().location ?? ''), `HTTP ${r.status()}`);
  const w = await waitJobs((j) => j.kind === 'analyze' && String(j.creative_id) === String(videoId), 'analysis');
  ok(w.jobs.every((j) => j.status === 'done'), `analysis failed: ${w.jobs.map((j) => j.error).join('; ')}`);
  const page = await (await p.request.get(`${MB}?tab=creatives`)).text();
  const row = page.slice(page.indexOf(`data-creative-row="${videoId}"`)).split('</tr>')[0];
  ok(/2 scenes/.test(row), 'the cut between the two synthetic scenes was not found');
  ok(/Strongest moments/.test(row), 'no strongest moments');
  for (const [u, f] of [['poster', 'analysis-poster.jpg'], ['contact-sheet', 'analysis-contact-sheet.jpg']]) {
    const img = await p.request.get(`${MB}/creatives/${videoId}/${u}`);
    ok(img.status() === 200 && img.headers()['content-type'] === 'image/jpeg', `${u}: HTTP ${img.status()}`);
    await writeFile(path.join(OUT, f), await img.body());
  }
  evidence.analysis = { seconds: w.seconds, progress: w.progress, worker: w.worker };
  return `done in ${w.seconds} s; ${/Strongest moments: ([^<]*)/.exec(row)?.[1]?.trim()}`;
});

let concept;
await step("Cloudy's video ideas are created from the analysis", async () => {
  const r = await form(`${MB}/studio/ideas`, {}, `${MB}/studio`);
  ok(/done=ideas/.test(r.headers().location ?? ''), `HTTP ${r.status()} ${(await r.text()).match(/data-studio-error>([^<]*)/)?.[1] ?? ''}`);
  const page = await (await p.request.get(`${MB}/studio`)).text();
  const ids = [...page.matchAll(/data-concept="(\d+)"><a href="[^"]+"><strong>([^<]+)<\/strong>/g)];
  ok(ids.length >= 2, 'fewer than 2 ideas');
  concept = ids.find((m) => /^Hook first/.test(m[2]))?.[1] ?? ids[0][1];
  await p.goto(`${MB}/studio`); await p.screenshot({ path: path.join(OUT, '1-studio-ideas.png'), fullPage: true });
  return ids.map((m) => m[2]).slice(0, 3).join(' | ');
});

let outputs = [];
await step('Creative Studio edit (trim + combine two moments, captions, headline, call to action, logo) and render 9:16 and 1:1', async () => {
  const r = await form(`${MB}/studio/concepts/${concept}`, {
    title: `Demo ad ${RUN}`, format_9x16: 'on', format_1x1: 'on',
    clip_0_video: videoId, clip_0_start: '0.5', clip_0_end: '3.5', clip_1_video: videoId, clip_1_start: '6', clip_1_end: '9',
    headline: 'Demo glow serum', headline_start: '0', headline_end: '2.5', captions: '0.3-2.8 | Synthetic demo clip\n3.1-5.8 | ₦12,500 · Lagos delivery',
    cta: 'Order now', cta_start: '4', logo: logoId, end_card: logoId, end_card_seconds: '2', brand_color: '#1565C0', keep_original_audio: 'on', original_volume: '0.8', then: 'render',
  }, `${MB}/studio/concepts/${concept}`);
  ok(/done=rendering/.test(r.headers().location ?? ''), `HTTP ${r.status()} ${(await r.text()).match(/data-studio-error>([^<]*)/)?.[1] ?? ''}`);
  await p.goto(`${MB}/studio/concepts/${concept}`); await p.screenshot({ path: path.join(OUT, '2-rendering.png'), fullPage: true });
  const w = await waitJobs((j) => j.kind === 'render' && String(j.concept_id) === String(concept), 'render');
  ok(w.jobs.length === 2, `${w.jobs.length} render jobs (expected 2, no duplicates)`);
  ok(w.jobs.every((j) => j.status === 'done'), `render failed: ${w.jobs.map((j) => j.error).join('; ')}`);
  outputs = w.jobs.map((j) => ({ id: String(j.result_creative_id), format: j.format }));
  evidence.render = { seconds: w.seconds, progress_seen: w.progress, jobs: w.jobs.map((j) => ({ id: j.id, format: j.format, attempts: j.attempts })) };
  return `both formats done in ${w.seconds} s; progress seen: ${w.progress.join('%, ') || 'n/a'}%`;
});

await step('exported MP4s downloaded, reopened and verified (H.264 + AAC, size, length, captions drawn)', async () => {
  const res = [];
  for (const o of outputs) {
    const r = await p.request.get(`${MB}/creatives/${o.id}/file`);
    ok(r.status() === 200 && r.headers()['content-type'] === 'video/mp4', `#${o.id}: HTTP ${r.status()}`);
    const f = path.join(OUT, `export-${o.format}.mp4`); await writeFile(f, await r.body());
    const info = await probe(f);
    const want = { '9x16': [1080, 1920], '1x1': [1080, 1080] }[o.format];
    ok(info.codec === 'h264' && info.has_audio && info.width === want[0] && info.height === want[1], `${o.format}: ${JSON.stringify(info)}`);
    ok(Math.abs(info.duration - 8) < 0.2, `${o.format}: ${info.duration} s (expected 8: 3 + 3 + 2 s end card)`);
    await ff(['-ss', '1', '-i', f, '-frames:v', '1', '-q:v', '3', path.join(OUT, `frame-${o.format}-1s.jpg`)]);
    await ff(['-ss', '6.8', '-i', f, '-frames:v', '1', '-q:v', '3', path.join(OUT, `frame-${o.format}-endcard.jpg`)]);
    res.push(`${o.format} ${info.width}×${info.height} ${info.duration.toFixed(2)} s ${(r.body ? (await r.body()).length / 1048576 : 0).toFixed(1)} MB`);
    o.file = f; o.info = info;
  }
  // Captions really drawn: the caption band of the 9:16 export at 1 s differs clearly from the same band of the
  // source frame (t = 1.5 s) fitted to 9:16 the same way.
  const nine = outputs.find((o) => o.format === '9x16');
  const band = async (input, ss, extra) => { const out = path.join(OUT, `band-${extra}.gray`); await ff(['-ss', String(ss), '-i', input, '-frames:v', '1', '-vf', `scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,crop=1080:220:0:980,scale=108:22,format=gray`, '-f', 'rawvideo', out]); return readFile(out); };
  const [a, b] = [await band(nine.file, 1, 'export'), await band(src, 1.5, 'source')];
  let diff = 0; for (let k = 0; k < a.length; k += 1) diff += Math.abs(a[k] - b[k]);
  ok(diff / a.length > 6, `caption band unchanged (mean difference ${(diff / a.length).toFixed(1)})`);
  evidence.exports = outputs.map((o) => ({ id: o.id, format: o.format, width: o.info.width, height: o.info.height, duration: o.info.duration, codec: o.info.codec, audio: o.info.has_audio }));
  evidence.caption_band_difference = Math.round((diff / a.length) * 10) / 10;
  return `${res.join('; ')}; caption band difference ${(diff / a.length).toFixed(1)}`;
});

await step('finished videos start as drafts; a draft cannot enter a campaign', async () => {
  const page = await (await p.request.get(`${MB}/studio/concepts/${concept}`)).text();
  for (const o of outputs) ok(new RegExp(`data-output="${o.id}" data-review-status="draft"`).test(page), `#${o.id} is not a draft`);
  const r = await form(`${MB}/creatives/${outputs[0].id}/campaign-draft`);
  ok(r.status() === 400, `draft accepted: HTTP ${r.status()}`);
});

// Another business's owner (the isolation test business) must be refused everything.
await step('another business cannot reach the demo business\'s videos, plans, jobs or approvals', async () => {
  const { p: q, own: other } = await signIn('e2e-iso-new@skyfly.invalid');
  ok(other && other !== D, 'second owner has no separate business');
  const res = [];
  const tryGet = async (u) => { const r = await q.request.get(u, { maxRedirects: 0 }); const body = r.status() === 200 ? await r.text() : ''; ok([302, 403, 404].includes(r.status()) && !body.includes(`demo-${RUN}`), `GET ${u.replace(SKYFLY, '')} → ${r.status()}`); res.push(r.status()); };
  for (const u of [`${MB}/studio`, `${MB}/studio/concepts/${concept}`, `${MB}/studio/status.json`, `${MB}/creatives/${videoId}/file`, `${MB}/creatives/${outputs[0].id}/file`, `${MB}/creatives/${videoId}/poster`]) await tryGet(u);
  const OB = `${SKYFLY}/businesses/${other}/media-buyer`;
  for (const u of [`${OB}/studio/concepts/${concept}`, `${OB}/creatives/${outputs[0].id}/file`, `${OB}/creatives/${videoId}/contact-sheet`]) await tryGet(u);
  const token = await csrfOf(q, `${OB}?tab=creatives`);
  for (const u of [`${OB}/creatives/${outputs[0].id}/approve`, `${OB}/studio/concepts/${concept}/render`, `${OB}/studio/concepts/${concept}/delete`, `${OB}/creatives/${videoId}/analyze`, `${OB}/creatives/${outputs[0].id}/campaign-draft`, `${MB}/creatives/${outputs[0].id}/approve`]) {
    const r = await q.request.post(u, { form: { _csrf: token }, maxRedirects: 0 });
    ok([400, 403, 404].includes(r.status()) || (r.status() === 302 && !/done=approved/.test(r.headers().location ?? '')), `POST ${u.replace(SKYFLY, '')} → ${r.status()}`);
    res.push(r.status());
  }
  const s = await (await q.request.get(`${OB}/studio/status.json`)).json().catch(() => ({ jobs: [] }));
  ok(!s.jobs?.some((j) => String(j.concept_id) === String(concept)), 'the other business sees the demo jobs');
  const page = await (await p.request.get(`${MB}/studio/concepts/${concept}`)).text();
  ok(outputs.every((o) => new RegExp(`data-output="${o.id}" data-review-status="draft"`).test(page)), 'a video changed status');
  return `refused: HTTP ${[...new Set(res)].join('/')} for ${res.length} requests`;
});

await step('the owner previews and approves the 9:16 video (the 1:1 stays a draft)', async () => {
  const nine = outputs.find((o) => o.format === '9x16');
  const r = await form(`${MB}/creatives/${nine.id}/approve`, { concept }, `${MB}/studio/concepts/${concept}`);
  ok(/done=approved/.test(r.headers().location ?? ''), `HTTP ${r.status()}`);
  const page = await (await p.request.get(`${MB}/studio/concepts/${concept}`)).text();
  ok(new RegExp(`data-output="${nine.id}" data-review-status="approved"`).test(page), 'not approved');
  await p.goto(`${MB}/studio/concepts/${concept}`); await p.screenshot({ path: path.join(OUT, '3-approved.png'), fullPage: true });
});

await step('the Media Buyer receives the approved video and a campaign draft is created (nothing in Meta, nothing launched)', async () => {
  const nine = outputs.find((o) => o.format === '9x16');
  const r = await form(`${MB}/creatives/${nine.id}/campaign-draft`, {}, `${MB}/studio/concepts/${concept}`);
  const loc = r.headers().location ?? '';
  ok(r.status() === 302 && /\/items\/\d+$/.test(loc), `HTTP ${r.status()}`);
  const item = loc.split('/').pop();
  await p.goto(`${SKYFLY}${loc.startsWith('http') ? new URL(loc).pathname : loc}`);
  const html = await p.content();
  ok(html.includes(`data-plan-video="${nine.id}"`), 'the plan does not show the approved video');
  ok(/data-no-account/.test(html), 'expected "not connected" (the demo business has no ad account)');
  ok(!html.includes(`<option value="${outputs.find((o) => o.format === '1x1').id}"`), 'the draft 1:1 video is offered');
  await p.screenshot({ path: path.join(OUT, '4-campaign-draft.png'), fullPage: true });
  const build = await form(`${MB}/items/${item}/approve`, {}, `${MB}/items/${item}`);
  ok([400, 409].includes(build.status()), `building without an ad account was not refused: HTTP ${build.status()}`);
  evidence.campaign_draft = { item, video: nine.id, build_refused_without_account: build.status() };
  return `campaign draft #${item} with video #${nine.id}; build refused (HTTP ${build.status()}) — no ad account, nothing sent to Meta`;
});

await step('the production video worker reports itself on /healthz', async () => {
  const h = await (await p.request.get(`${SKYFLY}/healthz`)).json();
  ok(h.videoWorker?.alive, `video worker not alive: ${JSON.stringify(h.videoWorker)}`);
  evidence.worker = h.videoWorker;
  return `alive, commit ${h.videoWorker.commit}, FFmpeg ${h.videoWorker.ffmpeg}, ${h.videoWorker.processed} jobs processed (${h.videoWorker.failed} failed) since start`;
});

await writeFile(path.join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 2));
await browser.close();
console.log(`\n${failed ? `${failed} check(s) FAILED` : 'All checks passed'}`);
process.exit(failed ? 1 : 0);
