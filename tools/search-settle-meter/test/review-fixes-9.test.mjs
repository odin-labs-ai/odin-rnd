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

// ---- pos 23: --connection-file takes precedence over PG_CONNECTION_FILE / ATLAS_CONNECTION_FILE ------------------
test('pos 23: with --connection-file and the target\'s connection-file variable both set, only the flag\'s file is read', () => {
  for (const [target, key, fileVar, uri] of [
    ['pgvector', 'PG_URI', 'PG_CONNECTION_FILE', 'postgresql://flag.example:5432/flagdb'],
    ['atlas', 'ATLAS_URI', 'ATLAS_CONNECTION_FILE', 'mongodb://flag.example:27017/'],
  ]) {
    const reads = [];
    const files = { 'flag.env': `${key}=${uri}\n`, 'var.env': `${key}=${uri.replace('flag', 'other')}\n` };
    const r = resolveUri(target, { env: { [fileVar]: 'var.env' }, connectionFile: 'flag.env', readFile: (p) => { reads.push(p); return files[p]; } });
    assert.deepEqual(reads, ['flag.env'], `${target}: read ${JSON.stringify(reads)}`);
    assert.equal(r.uri, uri);
    assert.equal(r.source, '--connection-file');
  }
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
test('pos 35: the live shadow case runs exactly one IN DATABASE SET, then one IN DATABASE RESET, then checks the setting', () => {
  const src = readFileSync(join(here, 'live-support.mjs'), 'utf8');
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const sets = [...code.matchAll(/ALTER ROLE CURRENT_USER IN DATABASE \$\{db\} SET search_path/g)];
  const resets = [...code.matchAll(/ALTER ROLE CURRENT_USER IN DATABASE \$\{db\} RESET search_path/g)];
  assert.equal(sets.length, 1, 'expected exactly one SET');
  assert.equal(resets.length, 1, 'expected exactly one RESET');
  assert.ok(sets[0].index < resets[0].index, 'the RESET must come after the SET');
  const verify = code.indexOf('leftover = await other.query(ROLE_DB_SEARCH_PATH)');
  assert.ok(verify > resets[0].index, 'the cleanup is not verified after the RESET');
  assert.match(code, /assert\.equal\(leftover, 0,/);
  assert.match(code, /pg_catalog\.pg_db_role_setting/);
});
