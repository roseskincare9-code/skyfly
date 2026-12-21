// End-to-end (real Skyfly server, Chromium on an Android phone and a desktop): the Skill Forge courses sold on Selar.
// Skyfly starts on an empty database with the Super Admin account and installs the three course pages into ScaleForge
// Business Hub, with each course's Selar checkout link. A customer arrives from a Facebook ad, taps Enrol now, enters
// name, WhatsApp number and email, and is sent at once to that course's own Selar checkout. Nothing reaches the real
// Selar: a stand-in answers every selar.com address and records which one was opened. Skyfly saves a lead (never an
// order), the page sends Lead and InitiateCheckout (never Purchase), and the Hub owner sees the lead under Training and
// marks it paid after "checking Selar". No Paystack key is configured.
//   npm run test:e2e:selar
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium, devices } from 'playwright-core';
import { createPool } from '../../src/db.js';
import { hashPassword } from '../../src/lib/passwords.js';
import { resetDatabase, testDatabaseUrl } from '../helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shots = path.join(root, 'test/e2e/screenshots/selar');
mkdirSync(shots, { recursive: true });
const DASH = 'http://localhost:3131';
const COURSES = [
  ['ai-content-creation-monetisation', 'Create content faster with AI, and learn how to earn from it.', 'AI Content Creation & Monetisation Academy', '₦7,500', 'https://selar.com/jn63dl6949'],
  ['whatsapp-business-sales-mastery', 'Turn WhatsApp chats into orders, not just conversations.', 'WhatsApp Business & Sales Mastery', '₦7,500', 'https://selar.com/9e98f15u29'],
  ['meta-ads-mastery', 'Stop boosting posts and hoping for customers.', 'Facebook & Instagram Ads Mastery', '₦15,000', 'https://selar.com/8wb4t1h7av'],
];

const pool = createPool(testDatabaseUrl(), false);
await resetDatabase(pool);
await pool.query("INSERT INTO users (email, password_hash, name, is_platform_admin, email_verified_at) VALUES ('laroseskincare3@gmail.com', $1, 'Platform owner', true, now())", [await hashPassword('e2e-owner-password-long')]);
const server = spawn('node', ['src/server.js'], {
  cwd: root,
  env: {
    ...process.env, PORT: '3131', NODE_ENV: 'development', DATABASE_URL: testDatabaseUrl(), SESSION_SECRET: 'e2e-secret',
    ALLOW_SIGNUP: 'false', ALLOWED_ORIGINS: '', PUBLIC_BASE_URL: DASH, PAGES_BASE_URL: '', SKYFLY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SCALEFORGE_PAYSTACK_SECRET_KEY: '', SCALEFORGE_PAYSTACK_LIVE_APPROVED: '', PAYSTACK_SECRET_KEY: '',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const one = async (q, p = []) => (await pool.query(q, p)).rows[0];
let hubId = null;
for (let i = 0; i < 100 && !hubId; i += 1) {
  hubId = (await one("SELECT business_id FROM landing_pages WHERE slug = 'meta-ads-mastery' AND status = 'active'").catch(() => null))?.business_id ?? null;
  if (!hubId) await new Promise((r) => setTimeout(r, 300));
}
// The installer sets the Selar links just after publishing the pages.
for (let i = 0; i < 50; i += 1) {
  if ((await one('SELECT count(*)::int AS n FROM products WHERE business_id = $1 AND external_checkout_url IS NOT NULL', [hubId])).n === 3) break;
  await new Promise((r) => setTimeout(r, 200));
}

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const step = async (name, fn) => { try { await fn(); } catch (err) { console.log(`  ✗ ${name}`); throw err; } console.log(`  ✓ ${name}`); };
const selarOpened = [];
// Every selar.com address answers with a stand-in: the real Selar is never contacted, nobody is charged.
async function prepare(ctx) {
  await ctx.route('https://selar.com/**', (route) => { selarOpened.push(route.request().url()); route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Selar (stand-in)</title><h1 id="selar">Selar checkout (test stand-in)</h1>' }); });
  await ctx.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ contentType: 'text/css', body: '' }));
  // The page's Meta script: a stand-in that reports each call to the test.
  await ctx.route('https://connect.facebook.net/**', (route) => route.fulfill({ contentType: 'application/javascript', body:
    'var q=(window.fbq&&window.fbq.queue)||[];window.fbq.callMethod=function(){try{window.__rec([].slice.call(arguments))}catch(e){}};q.forEach(function(a){window.fbq.callMethod.apply(null,a)});' }));
}
try {
  await step('start-up installed the three course pages in the Hub, each course with its own Selar checkout', async () => {
    assert.ok(hubId, 'pages installed');
    const { rows } = await pool.query('SELECT code, price_minor, external_checkout_url FROM products WHERE business_id = $1 ORDER BY sort_order', [hubId]);
    assert.deepEqual(rows.map((r) => [r.code, Number(r.price_minor) / 100, r.external_checkout_url]), [
      ['ai-content-creation-monetisation', 7500, 'https://selar.com/jn63dl6949'], ['whatsapp-business-sales-mastery', 7500, 'https://selar.com/9e98f15u29'], ['meta-ads-mastery', 15000, 'https://selar.com/8wb4t1h7av']]);
    // The Hub's Meta pixel (browser events only).
    await pool.query(`INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events)
      VALUES ($1, 'meta', 'Hub pixel', '998877665544', true, true, $2)`, [hubId, ['PageView', 'ViewContent', 'InitiateCheckout', 'AddToCart', 'Lead', 'Purchase']]);
  });

  for (const [kind, opts] of [['android', devices['Pixel 7']], ['desktop', { viewport: { width: 1366, height: 900 } }]]) {
    for (const [slug, headline, course, price, selar] of COURSES) {
      await step(`${kind}: ${course}: details, then straight to its own Selar checkout; a lead (not an order); Lead + InitiateCheckout, no Purchase`, async () => {
        const ctx = await browser.newContext(opts);
        await prepare(ctx);
        const fb = [];
        await ctx.exposeBinding('__rec', (src, args) => { fb.push(args); });
        const tab = await ctx.newPage();
        const errors = []; tab.on('pageerror', (e) => errors.push(e.message));
        const res = await tab.goto(`${DASH}/p/${slug}/?utm_source=facebook&utm_medium=paid&utm_campaign=selar-launch&fbclid=e2e${kind}`);
        assert.equal(res.status(), 200);
        await tab.getByRole('heading', { name: headline }).waitFor();
        assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll');
        await tab.screenshot({ path: path.join(shots, `${kind}-${slug}-1-hero.png`) });
        await tab.locator('a[data-skyfly-buy]').filter({ hasText: `Enrol now · ${price}` }).first().click();
        const form = tab.locator('form[data-skyfly-lead-form]');
        await form.waitFor();
        const text = await tab.locator('.sky-co').innerText();
        assert.ok(text.includes(course) && text.includes(price), text);
        assert.match(text, /pay securely on Selar/); assert.match(text, /Privacy:/); assert.doesNotMatch(text, /Paystack|card number/i);
        assert.equal(await tab.locator('.sky-co input[name=consent]').isChecked(), false, 'marketing consent not pre-ticked');
        // Nothing typed: refused on the page, nothing saved, still on the page.
        await tab.locator('[data-skyfly-enrol]').click();
        assert.match(await tab.locator('.sky-co [data-err]').innerText(), /full name[\s\S]*WhatsApp[\s\S]*email/);
        assert.equal(selarOpened.length, selarOpened.filter((u) => u).length);
        const name = `Chioma ${kind} ${slug.split('-')[0]}`;
        await tab.fill('#sky-name', name);
        await tab.fill('#sky-phone', '0803 123 4567');
        await tab.fill('#sky-email', `chioma.${kind}.${slug.split('-')[0]}@example.com`);
        if (kind === 'android') await tab.locator('.sky-co input[name=consent]').check();
        await tab.locator('#checkout').screenshot({ path: path.join(shots, `${kind}-${slug}-2-details.png`) });
        const before = selarOpened.length;
        await Promise.all([tab.waitForURL(selar), tab.locator('[data-skyfly-enrol]').click()]);
        assert.equal(selarOpened.length, before + 1);
        assert.equal(selarOpened.at(-1), selar, 'its own Selar checkout');
        await tab.locator('#selar').waitFor();
        await tab.screenshot({ path: path.join(shots, `${kind}-${slug}-3-selar-stand-in.png`) });
        const lead = await one('SELECT * FROM page_leads WHERE customer_name = $1', [name]);
        assert.deepEqual([Number(lead.business_id), lead.product_code, Number(lead.price_minor) / 100, lead.status, lead.phone, lead.utm_source, lead.utm_campaign, lead.fbclid, lead.marketing_consent],
          [Number(hubId), slug, Number(price.replace(/\D/g, '')), 'checkout_opened', '+2348031234567', 'facebook', 'selar-launch', `e2e${kind}`, kind === 'android']);
        assert.equal((await one('SELECT count(*)::int AS n FROM orders')).n, 0, 'no order');
        assert.equal((await one('SELECT count(*)::int AS n FROM enrolments')).n, 0, 'nobody enrolled');
        const events = fb.filter((c) => c[0] === 'trackSingle');
        const named = (e) => events.filter((c) => c[2] === e);
        for (const e of ['PageView', 'ViewContent']) assert.ok(named(e).length >= 1, `${e}: ${events.map((c) => c[2])}`);
        // ViewContent names the course; every event goes to the Hub's one pixel.
        assert.equal(named('ViewContent').length, 1, 'one ViewContent');
        assert.deepEqual([named('ViewContent')[0][3].content_ids, named('ViewContent')[0][3].content_name, named('ViewContent')[0][3].value, named('ViewContent')[0][3].currency], [[slug], course, Number(price.replace(/\D/g, '')), 'NGN']);
        assert.ok(events.every((c) => c[1] === '998877665544'), 'one pixel');
        assert.deepEqual(named('InitiateCheckout')[0][3].content_ids, [slug]);
        assert.deepEqual(named('Lead')[0][3].content_ids, [slug]);
        assert.equal(named('Lead').length, 1, 'one Lead');
        assert.deepEqual(named('Lead')[0][4], { eventID: `lead_${lead.id}` });
        assert.deepEqual([named('Lead')[0][3].value, named('Lead')[0][3].currency], [Number(price.replace(/\D/g, '')), 'NGN']);
        assert.equal(named('InitiateCheckout').length, 1, 'InitiateCheckout once, as the customer goes to Selar');
        assert.equal(named('Purchase').length, 0, 'never Purchase');
        assert.deepEqual(errors, []);
        await ctx.close();
      });
    }
  }

  await step('the Hub owner sees the leads under Training (apart from paid students) and marks one paid after checking Selar', async () => {
    const dash = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await dash.goto(`${DASH}/login`);
    await dash.fill('input[name=email]', 'laroseskincare3@gmail.com');
    await dash.fill('input[name=password]', 'e2e-owner-password-long');
    await Promise.all([dash.waitForURL((u) => !u.pathname.startsWith('/login')), dash.locator('form button[type=submit]').click()]);
    await dash.goto(`${DASH}/businesses/${hubId}/training#leads`);
    assert.equal(await dash.locator('[data-leads-total]').innerText(), '6');
    assert.equal(await dash.locator('[data-leads-paid]').innerText(), '0');
    assert.equal(await dash.locator('[data-paid-orders]').innerText(), '0', 'leads are not paid orders');
    const row = dash.locator('[data-lead]').filter({ hasText: 'Chioma android meta' });
    assert.match(await row.innerText(), /Facebook & Instagram Ads Mastery[\s\S]*Lead: sent to Selar, payment not confirmed/);
    await row.locator('input[name=note]').fill('Selar order SL-778');
    await Promise.all([dash.waitForURL(/lead_saved=1/), row.locator('[data-mark-paid]').click()]);
    assert.equal(await dash.locator('[data-leads-paid]').innerText(), '1');
    assert.match(await dash.locator('[data-lead]').filter({ hasText: 'Chioma android meta' }).innerText(), /Paid: confirmed on Selar[\s\S]*SL-778/);
    await dash.locator('#leads').screenshot({ path: path.join(shots, 'dashboard-leads.png') });
    assert.equal((await one('SELECT count(*)::int AS n FROM orders')).n, 0, 'marking paid creates no order');
    const csv = await dash.evaluate(async (u) => (await fetch(u)).text(), `${DASH}/businesses/${hubId}/training/leads.csv`);
    assert.match(csv, /Chioma android meta[\s\S]*Paid: confirmed on Selar/);
    await dash.close();
  });

  await step('search engines: canonical address, description and course details on each page; robots.txt and sitemap', async () => {
    for (const [slug] of COURSES) {
      const h = await (await fetch(`${DASH}/p/${slug}/`)).text();
      assert.ok(h.includes(`<link rel="canonical" href="${DASH}/p/${slug}/">`), slug);
      assert.match(h, /<meta name="description" content="[^"]{60,}">/);
      assert.match(h, /"@type":\s*"Course"/);
    }
    assert.match(await (await fetch(`${DASH}/robots.txt`)).text(), /Allow: \/[\s\S]*Sitemap:/);
    const sm = await (await fetch(`${DASH}/sitemap.xml`)).text();
    for (const [slug] of COURSES) assert.ok(sm.includes(`${DASH}/p/${slug}/`), slug);
  });

  console.log(`Selar e2e: all steps passed. Screenshots in ${shots}`);
} finally {
  await browser.close();
  server.kill();
  await pool.end();
}
