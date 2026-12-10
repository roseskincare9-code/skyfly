// The public "Two ways to get started" choice: self-service registration (free to create, honest about what is free
// from the trial-days setting) and personal help on WhatsApp. Both go to the one official registration; the
// self-service button follows the real registration state (never "Create" while closed). No new way to make accounts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, signUp } from './helpers.js';
import { SUPPORT } from '../src/lib/support.js';

const turnstile = { siteKey: '1x00000000000000000000AA', secretKey: 'test-secret-not-real' };
const sender = { provider: 'resend', apiKey: 're_test_0123456789abcdef', fromEmail: 'accounts@skyfly.test', fromName: 'Skyfly' };
const { pool, config, app } = setup({ allowSignup: true, signupFirstOnly: true, requireEmailForSignup: true, requireCaptchaForSignup: true, emailApiBase: 'http://127.0.0.1:9', authIpLimit: 1000 });
before(async () => {
  await resetDatabase(pool);
  config.requireEmailForSignup = false; config.requireCaptchaForSignup = false;
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  config.requireEmailForSignup = true; config.requireCaptchaForSignup = true;
});
after(async () => { await pool.end(); });

const setting = (key, v) => pool.query('INSERT INTO platform_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify(v)]);
const closed = async () => { config.notifyEmail = null; config.turnstile = null; await setting('client_signup', 'open'); };
const open = async () => { config.notifyEmail = sender; config.turnstile = turnstile; await setting('client_signup', 'open'); };
const section = (html) => (html.match(/<section data-get-started>([\s\S]*?)<\/section>/) || [])[1] || '';

test('closed: both options are shown; self-service says "opening soon" and still leads to /signup; personal help is WhatsApp', async () => {
  await closed();
  const s = section((await request(app).get('/').expect(200)).text);
  assert.match(s, /data-start-self[\s\S]*Create Your Business — It(&#39;|')s Free/);
  assert.match(s, /Discover a smarter way to manage, market and grow your business\./);
  assert.match(s, /<a class="btn" href="\/signup" data-start-signup data-open="no">Free Registration — Opening Soon<\/a>/);
  assert.doesNotMatch(s, /Create Your Free Business Account/, 'never "create" while registration is closed');
  assert.match(s, /data-start-assisted[\s\S]*Would you like personal assistance getting started\? Contact our team and we(&#39;|')ll help you\./);
  assert.ok(s.includes(`href="${SUPPORT.whatsappLink.replace(/&/g, '&amp;')}"`) || s.includes(`href="${SUPPORT.whatsappLink}"`), 'the existing WhatsApp link');
  assert.ok(s.includes(SUPPORT.whatsappDisplay));
  assert.equal((await request(app).get('/signup')).status, 404, 'the button leads to the closed page, not a form');
});

test('open: the self-service button is "Create Your Free Business Account" and opens the one official registration form', async () => {
  await open();
  const home = (await request(app).get('/').expect(200)).text;
  assert.match(section(home), /<a class="btn" href="\/signup" data-start-signup data-open="yes">Create Your Free Business Account<\/a>/);
  assert.match(home, /data-home-signup data-open="yes"[^>]*>Create Your Free Business Account</);
  const form = await request(app).get('/signup').expect(200);
  for (const field of ['name', 'business_name', 'email', 'password', 'confirm', 'accept_terms']) assert.match(form.text, new RegExp(`name="${field}"`), field);
  assert.doesNotMatch(form.text, /name="phone"/, 'no phone or WhatsApp number is asked for');
  // Exactly the approved registration details; the rest is hidden (CSRF token, time zone, bot trap, bot check).
  const fields = [...new Set([...form.text.matchAll(/<(?:input|select|textarea)\b[^>]*\bname="([^"]+)"/g)].map((m) => m[1]))].sort();
  assert.deepEqual(fields, ['_csrf', 'accept_terms', 'business_name', 'confirm', 'email', 'name', 'password', 'timezone', 'website'].sort());
  // The home page describes the same details: never that a phone number is needed.
  const steps = (home.match(/<ol class="steps">([\s\S]*?)<\/ol>/) || [])[1] || '';
  assert.match(steps, /with your name, business name, email address and a password, then confirm your email address/);
  assert.doesNotMatch(home, /phone number|email, phone|phone and a password|WhatsApp number/i, 'the home page does not ask for a phone number');
  assert.match(form.text, /class="cf-turnstile"/, 'the bot check');
  assert.match(form.text, /data-signup-free[\s\S]*90-day free trial/, "the default free access is 90 days");
  await closed();
});

test('"free" is said exactly as the rules are: registration is free; the trial length comes from Platform settings', async () => {
  await closed();
  for (const days of [7, 14, 0]) {
    await setting('trial_days', days);
    for (const path of ['/', '/pricing']) {
      const html = (await request(app).get(path).expect(200)).text;
      assert.match(html, /Free to create — no payment details needed\./, path);
      assert.match(html, new RegExp(`data-trial-days="${days}"`), path);
      if (days > 0) assert.match(html, new RegExp(`${days}-day free trial of the full workspace`), `${path} ${days}`);
      else { assert.match(html, /switched on by the Skyfly team/, path); assert.doesNotMatch(html, /day free trial/, path); }
      assert.doesNotMatch(html, /unlimited/i, `${path}: no unlimited promises`);
    }
  }
  await setting('trial_days', 7);
});

test('prices and plans are unchanged on the public pages', async () => {
  const { PLANS } = await import('../src/lib/plans.js');
  const pricing = (await request(app).get('/pricing').expect(200)).text;
  assert.match(pricing, /₦199,000/); assert.match(pricing, /₦399,000/);
  assert.equal(PLANS.business_pro.priceMinor, 19900000);
  assert.equal(PLANS.agency_vip.priceMinor, 39900000);
});

test('no new way to create accounts: the only registration routes are the existing ones', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const files = readdirSync(new URL('../src/routes/', import.meta.url)).filter((f) => f.endsWith('.js'));
  const posts = files.flatMap((f) => [...readFileSync(new URL(`../src/routes/${f}`, import.meta.url), 'utf8').matchAll(/router\.post\('(\/(?:signup|register|join|start)[^']*)'/g)].map((m) => `${f} ${m[1]}`));
  assert.deepEqual(posts, ['auth.js /signup']);
  for (const path of ['/', '/pricing', '/signup', '/login']) assert.doesNotMatch((await request(app).get(path)).text, /href="\/admin/, path);
});
