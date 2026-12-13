// Rows for the mirror survivors on b365f04. No database and no network: the pg driver is an in-process fake (the
// real driver only builds its startup settings). Each row is red on the previous head unless its comment says GUARD.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureSettle, renderText } from '../src/meter.mjs';
import { fakeClock, simulatedAdapter } from '../src/adapters/simulated.mjs';
import { EXTENSION_READ, VECTOR_TYPE_CHECK, pgvectorAdapter, statementTimeoutFor } from '../src/adapters/pgvector.mjs';
import { MeterError } from '../src/errors.mjs';
import { sessionAnswer } from './pg-fake-session.mjs';

const MARKER = ['marker', 'db', 'q7z'].join('_'); // a database name that must never reach the output

function pgFake({ queries = [], show = {} } = {}) {
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.text;
      queries.push(sql);
      const session = sessionAnswer(sql, { show });
      if (session) return session;
      if (/to_regtype/.test(sql)) return { rows: [{ ok: true }] };
      if (sql.startsWith('SELECT probe')) return { rows: [{ probe: params[0] }] };
      return { rows: [] };
    }
  }
  return async () => ({ Client });
}

// ---- new-3 -------------------------------------------------------------------------------------------------------
test('new-3: a fractional --give-up-ms (20000.5) gives a whole-millisecond statement_timeout that the SHOW check accepts', async () => {
  const st = statementTimeoutFor(20000.5);
  assert.ok(Number.isInteger(st), `statement_timeout ${st} is not a whole number of ms`);
  // what the real driver sends at startup for that value, and so what the session then shows
  const pg = (await import('pg')).default;
  const sent = new pg.Client({ connectionString: 'postgresql://h:5432/d', statement_timeout: st }).getStartupConf().statement_timeout;
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_frac', statementTimeoutMs: st, loadDriver: pgFake({ show: { statement_timeout: `${sent}ms` } }) }), { n: 1, dims: 4 });
  assert.equal(r.verdict, 'OK', r.reason);
});

// ---- full-1 ------------------------------------------------------------------------------------------------------
test('full-1: an error with an empty message never ends as OK or exit 0', async () => {
  const c = fakeClock();
  const sim = simulatedAdapter({ now: c.now });
  const failing = { ...sim, async write(id, v) { if (id === 1) throw new Error(''); return sim.write(id, v); } };
  const r = await measureSettle(failing, { n: 2, pollMs: 25, ...c });
  assert.equal(r.verdict, 'ERROR');
  assert.equal(r.exitCode, 1);
  assert.match(r.error, /^the run stopped on an error with no message \(no code\)$/);
  // an empty-message teardown failure after a complete run, which used to read as no error at all
  const c2 = fakeClock();
  const tornBadly = { ...simulatedAdapter({ now: c2.now }), async teardown() { throw new MeterError(''); } };
  const t = await measureSettle(tornBadly, { n: 2, pollMs: 25, ...c2 });
  assert.equal(t.latenciesMs.length, 2);
  assert.notEqual(t.verdict, 'OK');
  assert.equal(t.exitCode, 1);
  assert.equal(t.suggestedSettleMs, null);
  assert.match(renderText(t), /teardown: teardown failed/);
});

// ---- full-2 ------------------------------------------------------------------------------------------------------
test('full-2: an adapter error that quotes the database name reaches the report by class and code only', async () => {
  const c = fakeClock();
  const sim = simulatedAdapter({ now: c.now });
  const leaky = { ...sim, name: 'custom', async write() { throw Object.assign(new Error(`database "${MARKER}" does not exist`), { code: '3D000' }); } };
  const r = await measureSettle(leaky, { n: 1, ...c });
  assert.equal(r.exitCode, 1);
  assert.match(r.error, /\(3D000\)/);
  assert.ok(!(renderText(r) + JSON.stringify(r)).includes(MARKER), r.error);
  // GUARD: the pgvector adapter already wraps a driver error (here at connect) the same way
  class Client extends EventEmitter {
    async connect() { throw Object.assign(new Error(`database "${MARKER}" does not exist`), { code: '3D000', severity: 'FATAL' }); }
    async end() {}
  }
  const p = await measureSettle(pgvectorAdapter({ uri: `postgresql://h:5432/${MARKER}`, dims: 4, schema: 'settle_meter_mk', loadDriver: async () => ({ Client }) }), { n: 1, dims: 4 });
  assert.match(p.error, /^pgvector setup failed \(3D000\)/);
  assert.ok(!(renderText(p) + JSON.stringify(p)).includes(MARKER));
});

// ---- 48 ----------------------------------------------------------------------------------------------------------
// GUARD on the previous head (it already ran exactly these); it fails for any added statement, such as a
// `SET lock_timeout TO 0` after the SHOW check.
test('48: the statements before CREATE SCHEMA are exactly the 3 SHOWs, the extension read and the membership guard', async () => {
  const queries = [];
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_exact', loadDriver: pgFake({ queries }) }), { n: 1, dims: 4 });
  assert.equal(r.verdict, 'OK', r.reason);
  const first = queries.findIndex((q) => q.startsWith('CREATE SCHEMA'));
  assert.ok(first > 0, 'no CREATE SCHEMA was issued');
  assert.deepEqual(queries.slice(0, first), ['SHOW lock_timeout', 'SHOW statement_timeout', 'SHOW search_path', EXTENSION_READ, VECTOR_TYPE_CHECK]);
});

// ---- new-1 -------------------------------------------------------------------------------------------------------
test('new-1: the live shadow case changes the role setting for this database only (ALTER ROLE ... IN DATABASE)', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'live-support.mjs'), 'utf8');
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const alters = [...code.matchAll(/ALTER ROLE CURRENT_USER[^`'"]*/g)].map((m) => m[0]);
  assert.ok(alters.length >= 2, 'expected a SET and a RESET');
  for (const a of alters) assert.match(a, /^ALTER ROLE CURRENT_USER IN DATABASE \$\{db\} (SET|RESET) search_path/, a);
  assert.match(code, /pg_catalog\.quote_ident\(pg_catalog\.current_database\(\)\)/);
});
