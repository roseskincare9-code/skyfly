// The start-up "Orders check" log lines: latest test orders, by Skyfly's internal ID, with statuses and counts.
// No order reference, amount, product or customer details (application logs are printed by public checks).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, signUp } from './helpers.js';
import { seedLarose } from '../src/scripts/seed-larose.js';
import { testOrderSummary } from '../src/services/orders.js';

const { pool, app } = setup({ allowedOrigins: ['https://roseskincare9-code.github.io'] });
const order = (name, key) => request(app).post('/api/public/orders').set('Origin', 'https://roseskincare9-code.github.io').send({
  landingPage: 'larosenigeria', idempotencyKey: key,
  customer: { name, phone: '08031234567', address: '1 Test Road, Ikeja' }, items: [{ product: 'package-3', quantity: 2 }],
});

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { email: 'owner@larose.test' });
  await seedLarose(pool, 'owner@larose.test');
});
after(() => pool.end());

test('lists only test orders, by internal ID, with business, status and how many orders the business list shows; no order data', async () => {
  const t = await order('TEST ORDER summary check', 'summary-check-000001').expect(201);
  await order('TEST ORDER summary check', 'summary-check-000001').expect(200); // replay: same order
  await order('Real Customer', 'summary-check-000002').expect(201);
  const lines = await testOrderSummary(pool);
  assert.equal(lines.length, 1, lines.join('\n'));
  const { rows: [o] } = await pool.query('SELECT id FROM orders WHERE reference = $1', [t.body.reference]);
  assert.match(lines[0], new RegExp(`^Orders check \\(test orders, read-only\\): order #${o.id} — business larose-nigeria, 1 item line\\(s\\), status \\w+, sheet copy \\w+, listed 1x in larose-nigeria Orders, 1 order\\(s\\) for this submission, saved `));
  assert.ok(!lines[0].includes(t.body.reference), 'no order reference');
  assert.doesNotMatch(lines[0], /Power Glow|116,000|NGN|TEST ORDER summary|Real Customer|08031234567|Test Road/);
});
