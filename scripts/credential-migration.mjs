// Command-line runner for the W6 credential migration (docs/credential-encryption.md): the same code as
// Platform admin → Credentials. Used for rehearsals on a restored copy of the database (restore-test.yml).
//   node scripts/credential-migration.mjs <inventory|dry-run|verify|migrate|rollback|finalize>
// Needs DATABASE_URL and SKYFLY_ENCRYPTION_KEY (plus SKYFLY_ENCRYPTION_KEYS_PREVIOUS during a key rotation).
// Prints counts, formats, key IDs and reason codes only: never a credential, a ciphertext or a key.
// The production database is not reachable from outside Render; production runs use the Super Admin page.
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { inventory, run, rollback, finalize, MODES } from '../src/services/credentialMigration.js';

const mode = process.argv[2] ?? 'inventory';
if (!MODES.includes(mode)) { console.error(`Usage: node scripts/credential-migration.mjs <${MODES.join('|')}>`); process.exit(2); }
const config = loadConfig();
if (!config.encryptionKey) { console.error('SKYFLY_ENCRYPTION_KEY is not set.'); process.exit(2); }
const pool = createPool(config.databaseUrl, config.databaseSsl);
try {
  let out;
  if (mode === 'inventory') {
    const inv = await inventory(pool, config);
    out = { mode, totals: inv.totals, keys: inv.keys, legacy: inv.legacy, quarantined: inv.quarantined.map((q) => ({ spec: q.spec, row: q.row_key, business: q.business_id, reason: q.reason, status: q.status })),
      places: inv.places.filter((p) => p.present && p.total).map((p) => ({ name: p.name, total: p.total, ...p.formats })), states: inv.states };
  } else if (mode === 'rollback') out = await rollback(pool, config);
  else if (mode === 'finalize') out = await finalize(pool, config);
  else out = await run(pool, config, { mode });
  console.log(JSON.stringify(out, null, 2));
} finally {
  await pool.end();
}
