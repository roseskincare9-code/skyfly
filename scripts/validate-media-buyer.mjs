// Phase 1 real-account validation of the AI Media Buyer, run INSIDE the deployed Skyfly service (a Render
// one-off job: same code, database and server keys as the app; see scripts/render-job.mjs). It acts for ONE
// business on ONE of its own connected ad accounts, through Skyfly's own services, and prints evidence.
// Tokens and keys are never printed.
//
// Steps (STEPS, comma-separated, run in order; stops at the first failure):
//   check     read the connection, permissions, Pages (+ Instagram), pixels; confirm the expected assets are
//             THIS ad account's and linked to each other (Instagram ↔ Page). Read only.
//   identity  save the expected Page / Instagram / pixel as this account's identity (checked live with Meta;
//             refused, never substituted, if Meta does not list them for this account).
//   plan      one campaign plan by the AI Media Buyer, then reduced to ONE ad set with ONE ad at Meta's minimum
//             daily budget for the account. Uses the business's own image (Creative Library, or one copied from
//             its own published landing page) and its own landing page as the destination. Nothing in Meta.
//   build     builds that ONE plan in Meta: campaign, ad set, creative and ad, ALL PAUSED, read back from Meta.
//             Refused if this business already has another Skyfly build (one test campaign only).
//   sync      reads the build's real status back from Meta (review, delivery, spend). Read only.
// Never launches, activates, changes budgets of, or touches any other campaign. There is no launch step.
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { connectionFor, connectionHealth, setIdentity, resolveIdentity } from '../src/services/metaAds.js';
import { generatePlan, buildPlan, syncBuild, validatePlan, planContext, STAGE_LABEL } from '../src/services/builder.js';

const env = (k, re) => { const v = String(process.env[k] ?? '').trim(); if (!re.test(v)) throw new Error(`Set ${k}`); return v; };
const BUSINESS = env('BUSINESS_ID', /^\d+$/);
const ACCOUNT = env('AD_ACCOUNT', /^\d{5,20}$/);
const PAGE = env('PAGE_ID', /^\d{5,30}$/);
const IG = env('INSTAGRAM_ID', /^(\d{5,30}|none)$/);
const PIXEL = env('PIXEL_ID', /^\d{5,30}$/);
const DEST = String(process.env.DESTINATION_SLUG ?? 'larose-uk');
const STEPS = String(process.env.STEPS ?? 'check').split(',').map((s) => s.trim()).filter(Boolean);
const TAG = '[Phase 1 validation]';

const config = loadConfig();
const pool = createPool(config.databaseUrl, config.databaseSsl, { max: 2 });
// Every line carries the marker "mbv" so the runner can find it in Render's logs.
const out = (k, v) => console.log(`mbv ${k.padEnd(10)} ${typeof v === 'string' ? v : JSON.stringify(v)}`);
const fail = (m) => { const e = new Error(m); e.validation = true; throw e; };
const log = (action, details, entity = {}) => pool.query(
  'INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details) VALUES ($1, $2, $3, $4, $5, $6)',
  [BUSINESS, ownerId, action, entity.type ?? null, entity.id == null ? null : String(entity.id), JSON.stringify({ ...details, by: 'Phase 1 validation job (owner-authorised)' })]);

const { rows: [biz] } = await pool.query('SELECT id, name, owner_id FROM businesses WHERE id = $1', [BUSINESS]);
if (!biz) throw new Error(`Business #${BUSINESS} not found`);
const ownerId = biz.owner_id;
out('BUSINESS', `#${biz.id} ${biz.name}`);

const steps = {
  async check() {
    const c = await connectionFor(pool, BUSINESS, ACCOUNT);
    if (!c) fail(`act_${ACCOUNT} is not connected to business #${BUSINESS} yet (Advertising Settings → connect).`);
    out('CONNECTED', `act_${c.ad_account_id} "${c.ad_account_name}" · ${c.currency} · ${c.status} · via ${c.connected_via === 'facebook_login' ? 'Facebook Login' : 'System User token'} · token …${String(c.token_hint ?? '').slice(-4)} (encrypted) · since ${c.created_at?.toISOString?.() ?? c.created_at}`);
    const others = (await pool.query('SELECT business_id FROM ad_connections WHERE ad_account_id = $1 AND business_id <> $2', [ACCOUNT, BUSINESS])).rows;
    out('ELSEWHERE', others.length ? `also connected to business(es) ${others.map((r) => `#${r.business_id}`).join(', ')} (each with its own token)` : 'not connected to any other business');
    const h = await connectionHealth(pool, config, BUSINESS, ACCOUNT);
    if (!h.ok) fail(`Meta refused the health check: ${h.error}`);
    out('ACCOUNT', { name: h.account.name, status: h.account.status, currency: h.account.currency, timezone: h.account.timezone, min_daily_budget: h.account.min_daily_budget, spend_cap: h.account.spend_cap });
    out('PERMS', h.permissions ?? 'not reported for this token type');
    out('PAGES', Array.isArray(h.pages) ? h.pages.map((p) => `${p.id} "${p.name}"${p.instagram ? ` ↔ Instagram ${p.instagram.id} @${p.instagram.username ?? '?'}` : ''}`) : h.pages);
    out('PIXELS', Array.isArray(h.pixels) ? h.pixels.map((p) => `${p.id} "${p.name}" last fired ${p.last_fired_time ?? 'never'}`) : h.pixels);
    out('CAN', h.capabilities);
    if (h.problems?.length) out('PROBLEMS', h.problems);
    const page = Array.isArray(h.pages) ? h.pages.find((p) => p.id === PAGE) : null;
    const pixel = Array.isArray(h.pixels) ? h.pixels.find((p) => p.id === PIXEL) : null;
    const checks = [
      [`Page ${PAGE} is listed by Meta for act_${ACCOUNT}`, Boolean(page)],
      [`Pixel ${PIXEL} is listed by Meta for act_${ACCOUNT}`, Boolean(pixel)],
      ...(IG === 'none' ? [] : [[`Instagram ${IG} is linked to Page ${PAGE}`, String(page?.instagram?.id ?? '') === IG]]),
      ['Token can create drafts (ads_management, active account, a Page)', h.capabilities?.build_drafts === true],
    ];
    for (const [name, okay] of checks) out(okay ? 'PASS' : 'FAIL', name);
    if (checks.some(([, okay]) => !okay)) fail('The expected assets are not all available to this ad account (see FAIL above). Nothing was changed.');
  },
  async identity() {
    const r = await setIdentity(pool, config, BUSINESS, ACCOUNT, { pageId: PAGE, pixelId: PIXEL, instagramId: IG });
    out('IDENTITY', { page: `${r.page.id} ${r.page.name}`, instagram: r.instagram ? `${r.instagram.id} @${r.instagram.username}` : 'none', pixel: r.pixel ? `${r.pixel.id} ${r.pixel.name}` : 'none' });
    await log('media_buyer.identity_chosen', { adAccount: ACCOUNT, page: PAGE, pixel: PIXEL, instagram: IG });
  },
  async plan() {
    const existing = (await pool.query("SELECT id FROM ad_items WHERE business_id = $1 AND ad_account_id = $2 AND kind = 'campaign_draft' AND title LIKE $3 ORDER BY id DESC LIMIT 1", [BUSINESS, ACCOUNT, `%${TAG}%`])).rows[0];
    if (existing) { out('PLAN', `#${existing.id} already exists (reused)`); return; }
    // The business's own image: its Creative Library, or else one copied from its own published landing page.
    let img = (await pool.query("SELECT id, name FROM ad_creatives WHERE business_id = $1 AND mime ~ '^image/(png|jpeg)$' ORDER BY id DESC LIMIT 1", [BUSINESS])).rows[0];
    if (!img) {
      const { rows: [f] } = await pool.query(
        `SELECT pf.path, pf.content_type, b.data FROM landing_pages lp JOIN page_files pf ON pf.version_id = lp.published_version_id JOIN page_blobs b ON b.sha256 = pf.sha256
          WHERE lp.business_id = $1 AND lp.slug = $2 AND pf.content_type ~ '^image/(png|jpeg|webp)' AND pf.path NOT LIKE '_skyfly/%' AND octet_length(b.data) BETWEEN 20000 AND 8000000
          ORDER BY (pf.content_type ~ '^image/(png|jpeg)') DESC, octet_length(b.data) DESC LIMIT 1`, [BUSINESS, DEST]);
      if (!f) fail(`No image in business #${BUSINESS}'s Creative Library or on its page /p/${DEST}/: add one image to the Creative Library.`);
      let data = f.data; let mime = f.content_type.split(';')[0]; let name = f.path.split('/').pop();
      if (mime === 'image/webp') { // Meta takes PNG/JPG: converted with the same library Skyfly hosting uses.
        const sharp = (await import('sharp')).default;
        data = await sharp(f.data).jpeg({ quality: 90 }).toBuffer(); mime = 'image/jpeg'; name = name.replace(/\.webp$/i, '.jpg');
      }
      img = (await pool.query("INSERT INTO ad_creatives (business_id, kind, name, mime, size_bytes, data, notes, created_by) VALUES ($1, 'image', $2, $3, $4, $5, $6, $7) RETURNING id, name",
        [BUSINESS, `validation-${name}`, mime, data.length, data, `Copied from this business's own page /p/${DEST}/ for the Phase 1 validation build`, ownerId])).rows[0];
      out('IMAGE', `#${img.id} ${img.name} (copied from /p/${DEST}/)`);
    } else out('IMAGE', `#${img.id} ${img.name} (Creative Library)`);
    const dest = `${config.publicBaseUrl}/p/${DEST}/`;
    const id = await generatePlan(pool, config, { businessId: BUSINESS, userId: ownerId, adAccountId: ACCOUNT,
      note: `Validation test: one sales campaign optimising for PURCHASE, ONE ad set with ONE ad, destination ${dest}, image id ${img.id}. It stays paused.` });
    // Reduce to one ad set / one ad at Meta's minimum, with the business's image and page (the owner may edit any plan).
    const { rows: [item] } = await pool.query('SELECT * FROM ad_items WHERE id = $1 AND business_id = $2', [id, BUSINESS]);
    const plan = item.body.plan;
    const c = await connectionFor(pool, BUSINESS, ACCOUNT);
    const min = c.health?.account?.min_daily_budget;
    if (!min) fail('Meta did not report the minimum daily budget for this account.');
    plan.name = `${plan.name} ${TAG}`.slice(0, 200);
    plan.destination_url = dest;
    plan.ad_sets = [{ ...plan.ad_sets[0], daily_budget: min, ads: [{ ...plan.ad_sets[0].ads[0], creative_id: String(img.id) }] }];
    const check = validatePlan(plan, { ...(await planContext(pool, BUSINESS)), health: c.health, publicBaseUrl: config.publicBaseUrl, connection: c });
    await pool.query('UPDATE ad_items SET title = $3, body = $4 WHERE id = $1 AND business_id = $2',
      [id, BUSINESS, `Campaign plan: ${plan.name}`.slice(0, 200), JSON.stringify({ ...item.body, plan, check, edited_at: new Date().toISOString() })]);
    out('PLAN', { id, name: plan.name, objective: plan.objective, event: plan.conversion_event, daily_budget: `${min} ${c.currency}`, ad_sets: 1, ads: 1, country: plan.ad_sets[0].country, destination: dest, engine: item.body.engine, model: item.body.model, tokens: item.body.usage });
    out('CHECK', { errors: check.errors, warnings: check.warnings, identity: check.identity });
    await log('media_buyer.plan_generated', { adAccount: ACCOUNT, validation: true }, { type: 'ad_item', id });
    if (check.errors.length) fail(`The plan does not pass validation: ${check.errors.join(' ')}`);
  },
  async build() {
    const { rows: [item] } = await pool.query("SELECT id FROM ad_items WHERE business_id = $1 AND ad_account_id = $2 AND kind = 'campaign_draft' AND title LIKE $3 ORDER BY id DESC LIMIT 1", [BUSINESS, ACCOUNT, `%${TAG}%`]);
    if (!item) fail('No validation plan yet (run the plan step).');
    const other = (await pool.query('SELECT id, ad_item_id FROM ad_builds WHERE business_id = $1 AND ad_item_id <> $2', [BUSINESS, item.id])).rows;
    if (other.length) fail(`Business #${BUSINESS} already has another Skyfly build (#${other.map((b) => b.id).join(', #')}): only one test campaign is allowed.`);
    const b = await buildPlan(pool, config, { businessId: BUSINESS, userId: ownerId, itemId: item.id });
    out('BUILD', { id: b.id, status: b.status, error: b.error, daily_budget_minor: b.daily_budget_minor });
    for (const s of b.steps) out('STEP', `${s.key.padEnd(14)} ${s.status.padEnd(8)} ${s.meta_id ?? '—'}${s.error ? ` · ${s.error}` : ''}`);
    for (const v of b.launch_result?.verify ?? []) out('READBACK', `${v.key.padEnd(14)} ${v.id} status ${v.status} / ${v.effective_status}${v.error ? ` · ${v.error}` : ''}`);
    if (b.launch_result?.identity) out('USED', b.launch_result.identity);
    await log(b.status === 'built' ? 'media_buyer.build_done' : 'media_buyer.build_failed', { status: b.status, error: b.error, validation: true }, { type: 'ad_build', id: b.id });
    if (b.status !== 'built') fail(`Build ${b.status}: ${b.error}`);
  },
  async sync() {
    const { rows: [b] } = await pool.query("SELECT b.id FROM ad_builds b JOIN ad_items i ON i.id = b.ad_item_id WHERE b.business_id = $1 AND i.title LIKE $2 ORDER BY b.id DESC LIMIT 1", [BUSINESS, `%${TAG}%`]);
    if (!b) fail('No validation build yet.');
    const s = await syncBuild(pool, config, { businessId: BUSINESS, buildId: b.id });
    out('STAGE', `${s.stage} — ${STAGE_LABEL[s.stage]}`);
    out('CAMPAIGN', s.campaign); out('ADSETS', s.adsets); out('ADS', s.ads);
    out('DELIVERY', { impressions_today: s.impressions_today, spend_today: s.spend_today, impressions_lifetime: s.impressions_lifetime, spend_lifetime: s.spend_lifetime });
    const paused = s.campaign?.status === 'PAUSED' && s.adsets.every((x) => x.status === 'PAUSED') && s.ads.every((x) => x.status === 'PAUSED');
    out(paused ? 'PASS' : 'FAIL', 'campaign, ad set and ad are PAUSED in Meta');
    out(!s.spend_lifetime ? 'PASS' : 'FAIL', `no spend (lifetime spend ${s.spend_lifetime ?? 0})`);
    const { rows: [item] } = await pool.query('SELECT i.id FROM ad_items i JOIN ad_builds b ON b.ad_item_id = i.id WHERE b.id = $1', [b.id]);
    out('IDS', `business=${BUSINESS} ad_account=${ACCOUNT} item=${item.id} build=${b.id}`);
    if (!paused || s.spend_lifetime) fail('The validation campaign is not fully paused or has spend.');
  },
};

let code = 0;
try {
  for (const s of STEPS) {
    if (!steps[s]) throw new Error(`Unknown step ${s}`);
    console.log(`mbv == ${s}`);
    await steps[s]();
  }
  console.log('mbv VALIDATION STEPS PASSED');
} catch (err) {
  code = 1;
  console.log(`mbv VALIDATION STOPPED: ${String(err.message).slice(0, 600)}`);
} finally { await pool.end(); }
process.exit(code);
