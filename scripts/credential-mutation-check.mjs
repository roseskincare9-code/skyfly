// Shows that the W6 tests really test the binding: each mutation below removes one part of it from a COPY of
// src/lib/credentials.js (in a temporary folder, never the real file), runs the tests against the copy, and expects
// them to FAIL. A mutation the tests do not catch is reported and the script exits 1.
//   node scripts/credential-mutation-check.mjs            unit tests (test/credentials.test.js), no database
//   node scripts/credential-mutation-check.mjs --db       also test/credential-binding.test.js (needs .env.test's
//                                                         database; do not run other test suites at the same time)
import { cpSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const withDb = process.argv.includes('--db');
const FILE = 'src/lib/credentials.js';

const MUTATIONS = [
  { name: 'business ID removed from the key and the authenticated data', from: 'scope: scopeOf(businessId),', to: "scope: (scopeOf(businessId), 'business/any')," },
  { name: 'credential record ID removed', from: 'record: String(record) };', to: "record: 'any' };" },
  { name: 'provider removed', from: 'provider: String(provider),', to: "provider: 'any'," },
  { name: 'credential type removed', from: 'type: spec.type,', to: "type: 'any'," },
  { name: 'table and column removed', from: 'field: `${spec.table}.${spec.column}`,', to: "field: 'any'," },
  { name: 'no authenticated data at all', from: '    decipher.setAAD(aadOf(kid, c));\n', to: '' , also: { from: '  cipher.setAAD(aadOf(ring.currentKid, c));\n', to: '' } },
  { name: 'full 16-byte tag no longer required', from: "    if (ivBuf.length !== 12 || tagBuf.length !== 16) throw new Error('size');\n", to: '', also: { from: ', { authTagLength: 16 }', to: '' } },
  { name: 'v1 reading no longer switched off or ended', from: "if (!allowLegacy && !legacyReadAllowed(config, now)) throw new CredentialError('legacy_refused');", to: '' },
  { name: 'version check removed', from: "if (parts[0] !== 'v2' || parts.length !== 5 || !/^[0-9a-f]{8}$/.test(parts[1])) throw new CredentialError('unknown_format');", to: '' },
];
const ALL = { name: 'the whole binding removed (business, record, provider, type, place)', many: MUTATIONS.slice(0, 5) };

function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'w6-mutation-'));
  for (const d of ['src', 'test', 'migrations']) cpSync(path.join(root, d), path.join(dir, d), { recursive: true });
  cpSync(path.join(root, 'package.json'), path.join(dir, 'package.json'));
  if (existsSync(path.join(root, '.env.test'))) cpSync(path.join(root, '.env.test'), path.join(dir, '.env.test'));
  symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
}
function apply(dir, list) {
  const p = path.join(dir, FILE);
  let s = readFileSync(p, 'utf8');
  for (const m of list) for (const step of [m, m.also].filter(Boolean)) {
    if (!s.includes(step.from)) throw new Error(`Mutation "${m.name}" no longer matches ${FILE}; update this script.`);
    s = s.replace(step.from, step.to);
  }
  writeFileSync(p, s);
}
const runTests = (dir, files) => spawnSync(process.execPath, ['--env-file-if-exists=.env.test', '--test', '--test-concurrency=1', ...files], { cwd: dir, encoding: 'utf8' });

const files = ['test/credentials.test.js', ...(withDb ? ['test/credential-binding.test.js'] : [])];
// The unmodified copy must pass, or the check means nothing.
{
  const dir = workspace();
  const r = runTests(dir, files);
  rmSync(dir, { recursive: true, force: true });
  if (r.status !== 0) { console.error('The tests fail without any mutation: fix them first.'); process.exit(1); }
  console.log('baseline (no mutation): tests pass');
}
let missed = 0;
for (const m of [...MUTATIONS, ALL]) {
  const dir = workspace();
  try {
    apply(dir, m.many ?? [m]);
    const r = runTests(dir, m.many ? files : ['test/credentials.test.js']);
    const failed = (r.stdout.match(/^# fail (\d+)/m) ?? [])[1];
    if (r.status === 0) { missed += 1; console.log(`NOT CAUGHT  ${m.name}`); } else console.log(`caught      ${m.name} (${failed ?? '?'} failing tests)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(missed ? `${missed} mutation(s) not caught` : 'every mutation was caught');
process.exit(missed ? 1 : 0);
