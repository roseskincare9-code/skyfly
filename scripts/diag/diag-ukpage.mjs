// DIAGNOSTIC BRANCH ONLY. Fetches the PUBLIC Larose UK landing page (no sign-in, no customer data) and saves it
// for comparison; prints only a summary of payment-related wording.
import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('diag-evidence', { recursive: true });
for (const u of ['https://getskyfly.com/p/larose-uk/', 'https://getskyfly.com/p/larose-uk/thank-you.html']) {
  const r = await fetch(u, { redirect: 'manual' });
  const t = await r.text();
  const name = u.endsWith('/') ? 'larose-uk-index.html' : 'larose-uk-thank-you.html';
  writeFileSync(`diag-evidence/${name}`, t);
  const plain = t.replace(/data:[a-z]+\/[a-z+.-]+;base64,[A-Za-z0-9+/=]+/g, 'DATA');
  console.log(`${u} → HTTP ${r.status}, ${t.length} bytes, location ${r.headers.get('location')}`);
  for (const re of [/sort.?code/gi, /iban/gi, /swift|\bbic\b/gi, /account (no|number|name)/gi, /bank/gi, /buy\.stripe\.com\/[A-Za-z0-9]+/g, /payoneer/gi, /transfer/gi])
    console.log(`  ${re.source}: ${[...new Set(plain.match(re) ?? [])].slice(0, 6).join(' | ') || '-'}`);
}
