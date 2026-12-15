// Diagnostic branch only: load the connection-check page in Safari's engine (iPhone) and Chrome and print what it shows.
import { webkit, chromium, devices } from 'playwright-core';
const url = process.argv[2];
for (const [name, type, dev] of [['iphone-safari', webkit, devices['iPhone 13']], ['desktop-chrome', chromium, { viewport: { width: 1280, height: 900 } }]]) {
  const b = await type.launch(); const p = await (await b.newContext(dev)).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  const r = await p.goto(url, { waitUntil: 'load', timeout: 60000 });
  await p.waitForFunction(() => /Finished/.test(document.getElementById('foot').textContent), null, { timeout: 120000 }).catch(() => {});
  const text = await p.evaluate(() => [...document.querySelectorAll('.card')].slice(0, 4).map((c) => c.innerText.replace(/Full browser identification:[\s\S]*/, '')).join('\n') + '\n' + document.getElementById('foot').textContent);
  console.log(`\n== ${name}: page HTTP ${r && r.status()}\n${text}\nscript errors: ${errs.filter((e) => !/beacon|CORP|Cross-Origin|blocked/i.test(e)).join(' | ') || 'none'}`);
  await p.screenshot({ path: `check-${name}.png`, fullPage: true }); await b.close();
}
