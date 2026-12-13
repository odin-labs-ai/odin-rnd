// Rows for the docs-and-tests round (row 26d739ca). Tests only: each pins shipped behaviour so that a mutated copy of
// the tool fails it. No database and no network: the pg driver is an in-process fake, or the real driver with its
// connect replaced so nothing is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUri } from '../src/connection.mjs';
import { measureSettle } from '../src/meter.mjs';
import { pgvectorAdapter, statementTimeoutFor } from '../src/adapters/pgvector.mjs';
import { main } from '../bin/search-settle-meter.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const quiet = () => { const out = []; return { out, log: (s) => out.push(s), err: (s) => out.push(s) }; };

// ---- pos 23: --connection-file together with PG_CONNECTION_FILE / ATLAS_CONNECTION_FILE is two sources -----------
test('pos 23: with --connection-file and the target\'s connection-file variable both set, neither file is read: refused', () => {
  for (const [target, key, fileVar, uri] of [
    ['pgvector', 'PG_URI', 'PG_CONNECTION_FILE', 'postgresql://flag.example:5432/flagdb'],
    ['atlas', 'ATLAS_URI', 'ATLAS_CONNECTION_FILE', 'mongodb://flag.example:27017/'],
  ]) {
    const reads = [];
    const files = { 'flag.env': `${key}=${uri}\n`, 'var.env': `${key}=${uri.replace('flag', 'other')}\n` };
    assert.throws(
      () => resolveUri(target, { env: { [fileVar]: 'var.env' }, connectionFile: 'flag.env', readFile: (p) => { reads.push(p); return files[p]; } }),
      new RegExp(`^Error: two connection sources \\(--connection-file and env ${fileVar}\\); unset one$`),
    );
    assert.deepEqual(reads, [], `${target}: read ${JSON.stringify(reads)}`);
  }
});

test('pos 23: the CLI exits 2 for two connection files, before the report file is claimed', async () => {
  const q = quiet();
  const code = await main(['--target', 'pgvector', '--connection-file', 'flag.env'], { ...q, env: { PG_CONNECTION_FILE: 'var.env' } });
  assert.equal(code, 2);
  assert.equal(q.out.join('\n'), 'two connection sources (--connection-file and env PG_CONNECTION_FILE); unset one');
});

// ---- pos 34: the CLI wires --give-up-ms into the client's statement_timeout ------------------------------------
test('pos 34: the CLI with --give-up-ms 45000 constructs a pg client that requests statement_timeout 115000', async () => {
  const pg = (await import('pg')).default;
  const original = pg.Client.prototype.connect;
  let startup;
  pg.Client.prototype.connect = async function connect() {
    startup = this.getStartupConf();
    throw Object.assign(new Error('not connecting in a unit test'), { code: 'ECONNREFUSED' });
  };
  try {
    const q = quiet();
    const code = await main(['--target', 'pgvector', '--give-up-ms', '45000', '--n', '1'], { ...q, env: { PG_URI: 'postgresql://h.example:5432/d' } });
    assert.equal(code, 1, q.out.join('\n'));
  } finally { pg.Client.prototype.connect = original; }
  assert.equal(statementTimeoutFor(45000), 115000);
  assert.equal(startup?.statement_timeout, '115000', JSON.stringify(startup));
  assert.equal(startup?.lock_timeout, '30000');
});

// ---- pos 28: both effective timeouts on the meter's session right before CREATE SCHEMA ---------------------------
// A stateful fake: SET changes what SHOW answers, and the session's timeouts are read at the moment CREATE SCHEMA
// arrives, with a non-default give-up window (45 s -> 115 s).
test('pos 28: lock_timeout and statement_timeout are still the configured values when CREATE SCHEMA runs', async () => {
  const statementTimeoutMs = statementTimeoutFor(45000);
  let atDdl;
  class Client extends EventEmitter {
    constructor(cfg) {
      super();
      this.state = { lock_timeout: `${cfg.lock_timeout}ms`, statement_timeout: `${cfg.statement_timeout}ms`, search_path: 'pg_catalog,public' };
    }
    async connect() {}
    async end() {}
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.text;
      const show = /^SHOW (\w+)$/.exec(sql);
      if (show) return { rows: [{ [show[1]]: this.state[show[1]] }] };
      const set = /^SET (lock_timeout|statement_timeout)\s*(?:=|TO)\s*'?([^']+?)'?$/i.exec(sql);
      if (set) { this.state[set[1]] = set[2]; return { rows: [] }; }
      if (sql.startsWith('SELECT e.extversion')) return { rows: [{ extversion: '0.8.0', nspname: 'public' }] };
      if (sql.startsWith('SELECT pg_catalog.current_setting')) return { rows: [{ v: '17' }] };
      if (/to_regtype/.test(sql)) return { rows: [{ ok: true }] };
      if (sql.startsWith('CREATE SCHEMA')) atDdl = { ...this.state };
      if (sql.startsWith('SELECT probe')) return { rows: [{ probe: params[0] }] };
      return { rows: [] };
    }
  }
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_ddl', statementTimeoutMs, loadDriver: async () => ({ Client }) }), { n: 1, dims: 4 });
  assert.equal(r.verdict, 'OK', r.reason);
  assert.ok(atDdl, 'no CREATE SCHEMA was issued');
  assert.equal(atDdl.lock_timeout, '30000ms');
  assert.equal(atDdl.statement_timeout, '115000ms');
});

// ---- pos 35: the live shadow cleanup is a RESET after the SET, and it is verified --------------------------------
test('pos 35 / 27 (e4a5f19): the live shadow case refuses an existing setting, sets the shadow, RESETs only, and verifies none is left', () => {
  const src = readFileSync(join(here, 'live-support.mjs'), 'utf8');
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const at = (s) => { const i = code.indexOf(s); assert.ok(i >= 0, `missing: ${s}`); return i; };
  const refuse = at('refuseExistingRolePath(await readRolePath(other));');
  const firstCreate = at('CREATE SCHEMA ${shadow}');
  const setShadow = at('ALTER ROLE CURRENT_USER IN DATABASE ${db} SET search_path = ${shadow}, pg_catalog, public');
  const reset = at('await other.query(`ALTER ROLE CURRENT_USER IN DATABASE ${db} RESET search_path`);');
  const verify = at('restored = await readRolePath(other);');
  assert.ok(refuse < firstCreate, 'the refusal comes before the first CREATE');
  assert.ok(firstCreate < setShadow && setShadow < reset && reset < verify, 'the order is refuse, create, set, reset, verify');
  // exactly one ALTER ROLE that sets the shadow and one that resets it, and none after the verification read
  // every ALTER ROLE the helper sends (any client's .query); the reset diagnostic's text only quotes the command
  const alters = [...code.matchAll(/\.query\(`ALTER ROLE ([^`]*)`/g)];
  assert.deepEqual(alters.map((m) => m[1].replace(/ search_path.*$/, '')), ['CURRENT_USER IN DATABASE ${db} SET', 'CURRENT_USER IN DATABASE ${db} RESET'], 'the ALTER ROLE statements are exactly one SET, then one RESET');
  assert.ok(alters.every((m) => m.index < verify), 'an ALTER ROLE follows the verification read');
  // no replay of a prior value, no character check
  assert.doesNotMatch(code, /SET search_path = \$\{prior\}/);
  assert.doesNotMatch(code, /\[A-Za-z0-9_\$", \]/);
  // a failed reset is reported at once and still fails the test; the verified value is "none"
  assert.ok(at('t.diagnostic(resetFailedDiagnostic({ db, shadow }));') > reset);
  assert.match(code, /assert\.equal\(restoreError, null,/);
  assert.match(code, /assert\.equal\(restored, null,/);
  assert.match(code, /pg_catalog\.starts_with\(c, 'search_path='::pg_catalog\.text\)/);
  assert.doesNotMatch(code, /LIKE 'search/);
});

test('e4a5f19 A/B: a role with any per-database search_path is refused; none passes; the reset diagnostic names the manual command', async () => {
  const { ROLE_PATH_REFUSED, refuseExistingRolePath, resetFailedDiagnostic } = await import('./live-support.mjs');
  for (const prior of ['"$user", public', 'settleshadow_abc_1, pg_catalog, public', '']) {
    assert.throws(() => refuseExistingRolePath(prior), (e) => e.message === ROLE_PATH_REFUSED, JSON.stringify(prior));
  }
  assert.doesNotThrow(() => refuseExistingRolePath(null));
  assert.equal(ROLE_PATH_REFUSED, 'this role already has a per-database search_path in this database; run the live test on a throwaway database');
  assert.equal(resetFailedDiagnostic({ db: 'scratch', shadow: 'settleshadow_x' }), "the role's per-database search_path was NOT reset: database scratch, shadow schema settleshadow_x still first on it. Reset it by hand: ALTER ROLE CURRENT_USER IN DATABASE scratch RESET search_path");
});
