// The Selar payment links the Larose UK page sends customers to (from the shipped page update), for the tests.
import { readFileSync } from 'node:fs';
import path from 'node:path';

const m = JSON.parse(readFileSync(path.resolve('landing-pages/install/larose-uk/manifest.json'), 'utf8'));
export const selarUpdate = m.updates.find((u) => u.id === '2026-12-21-selar-online-payment');
const pay = selarUpdate.edits.find((e) => e.find.includes('buy.stripe.com')).replace;
const link = (pkg) => pay.match(new RegExp(`"Package ${pkg} [^"]+":"([^"]+)"`))[1];
export const selarLinks = { p1: link(1), p2: link(2) };
