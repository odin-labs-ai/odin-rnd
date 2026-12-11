// Docs-and-tests round (row 26d739ca), then the code round (pool row 6361a576): pins behaviour the README states.
import test from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../bin/pgvector-filter-recall.mjs';
import { resolvePgUri } from '../src/connection.mjs';
import { fakePg } from './fake-pg.mjs';
import { nameScratch, refuseExistingRolePath, resetFailedDiagnostic, ROLE_PATH, ROLE_PATH_REFUSED } from './live-names.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const quiet = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };

// pos 23 (code round, sibling of the meter's item): --connection-file and PG_CONNECTION_FILE together are two
// sources, refused before either file is read; neither is silently chosen.
test('pos 23 two files: --connection-file with PG_CONNECTION_FILE is refused before either file is read', () => {
  const reads = [];
  const readFile = (p) => { reads.push(p); return `PG_URI=${cred('postgresql', 'u', 'p')}flag.example:5432/d\n`; };
  assert.throws(() => resolvePgUri({ env: { PG_CONNECTION_FILE: 'envvar.env' }, connectionFile: 'flag.env', readFile }), /^Error: two connection sources; unset one \(--connection-file and env PG_CONNECTION_FILE\)$/);
  assert.deepEqual(reads, [], 'neither file was read');
});
test('pos 23 two files: the CLI exits 2 with no client made and no path printed', async () => {
  const o = quiet(); let made = 0;
  const code = await main(['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '4', '--builds', '1', '--arms', 'forced', '--ef', '40', '--iterative', 'relaxed_order', '--seed', '3', '--topics', '20', '--schema', 'pgfr_prec', '--connection-file', 'flag.env'],
    { ...o, env: { PG_CONNECTION_FILE: 'envvar.env' }, makeClient: () => { made++; return fakePg(); } });
  assert.equal(code, 2);
  assert.equal(made, 0);
  const text = o.out.join('\n');
  assert.equal(text, 'two connection sources; unset one (--connection-file and env PG_CONNECTION_FILE)');
  assert.ok(!text.includes('flag.env') && !text.includes('envvar.env'));
});

// pos 16: the live diagnostic names an unconfirmed scratch schema too, as inspection only.
test('pos 16 live diagnostic: a created, an unconfirmed and a refused CREATE SCHEMA', () => {
  const lines = [];
  const t = { diagnostic: (s) => lines.push(s) };
  nameScratch(t, { schemaCreated: true }, 'pgfr_a');
  nameScratch(t, { schemaCreated: null }, 'pgfr_b');
  nameScratch(t, { schemaCreated: false }, 'pgfr_c');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^scratch schema left in place: pgfr_a/);
  assert.match(lines[1], /^attempted scratch schema pgfr_b: .*inspect only, remove nothing unless ownership is confirmed independently/);
});

// Mirror e4a5f19 (A/B): the live shadow test never replays a prior setting. Pinned here on the helper and on the
// live test's source, offline (the live test itself runs only with PGFR_LIVE=1).
test('e4a5f19 A: a role with any per-database search_path is refused; none passes', () => {
  for (const prior of ['"$user", public', 'pgfrshadow_abc_1, pg_catalog, public', '']) {
    assert.throws(() => refuseExistingRolePath(prior), (e) => e.message === ROLE_PATH_REFUSED, JSON.stringify(prior));
  }
  assert.doesNotThrow(() => refuseExistingRolePath(null));
  assert.equal(ROLE_PATH_REFUSED, 'this role already has a per-database search_path in this database; run the live test on a throwaway database');
});
test('e4a5f19 A: the role-setting read matches with starts_with, not LIKE', () => {
  assert.match(ROLE_PATH, /pg_catalog\.starts_with\(c, 'search_path='::pg_catalog\.text\)$/);
  assert.doesNotMatch(ROLE_PATH, /\bLIKE\b/);
});
test('e4a5f19 A/B: the live test resets only, never sets a prior value back, and reports a failed reset at once', () => {
  const src = readFileSync(fileURLToPath(new URL('./live.test.mjs', import.meta.url)), 'utf8');
  assert.match(src, /refuseExistingRolePath\(await readRolePath\(other\)\);\n\s+await other\.query\(`CREATE SCHEMA \$\{shadow\}`\)/, 'the refusal comes before the first CREATE');
  assert.doesNotMatch(src, /SET search_path = \$\{prior\}/, 'no SET-to-prior branch');
  assert.doesNotMatch(src, /\[A-Za-z0-9_\$", \]/, 'no character-check regex');
  assert.match(src, /RESET search_path`\);\n\s+restored = await readRolePath\(other\);\n\s+\} catch \(e\) \{\n\s+restoreError = e;\n\s+t\.diagnostic\(resetFailedDiagnostic\(\{ db, shadow \}\)\);/);
  assert.match(src, /assert\.equal\(restored, null, /);
  assert.equal(resetFailedDiagnostic({ db: 'scratchdb', shadow: 'pgfrshadow_x' }), "the role's per-database search_path was NOT reset: database scratchdb, shadow schema pgfrshadow_x still first on it. Reset it by hand: ALTER ROLE CURRENT_USER IN DATABASE scratchdb RESET search_path");
});
