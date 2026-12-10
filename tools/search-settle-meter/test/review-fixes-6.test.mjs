// Rows for the fixer-task cycle (row ede3d220, #366 recheck 3). No database and no network: the pg driver is an
// in-process fake. Each row is red on the previous head (f55571c) unless its comment says it is a guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { measureSettle, renderText } from '../src/meter.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';
import { reportThenAssertOk } from './live-support.mjs';
import { sessionAnswer } from './pg-fake-session.mjs';

const SHOW_REFUSAL = (names) => `the connection's session settings differ from what the tool set at connect (${names}); refusing before any DDL. Nothing was created.`;
const NOT_IN_PUBLIC_TEXT = 'the vector extension is not installed in schema public; the tool connects with search_path pg_catalog, public and requires it there. Nothing was created.';

// A fake pg whose session answers can be overridden; it records every statement.
function sessionFake({ queries = [], show = {}, nspname = 'public' } = {}) {
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.text;
      queries.push(sql);
      const session = sessionAnswer(sql, { show, nspname });
      if (session) return session;
      if (/to_regtype/.test(sql)) return { rows: [{ ok: true }] };
      if (sql.startsWith('SELECT probe')) return { rows: [{ probe: params[0] }] };
      return { rows: [] };
    }
  }
  return async () => ({ Client });
}
const run = (opts, adapterExtra = {}) => measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_cyc', loadDriver: sessionFake(opts), ...adapterExtra }), { n: 1 });

// ---- (A) pos 51 + 53 ---------------------------------------------------------------------------------------------
test('cycle (A): the session starts with search_path pg_catalog, public as a startup parameter, next to the timeouts', async () => {
  const box = {};
  const loadDriver = async () => {
    const pg = (await import('pg')).default;
    return { Client: class extends pg.Client { constructor(c) { super(c); box.client = this; } } };
  };
  await pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_sp', loadDriver }).init();
  const startup = box.client.getStartupConf();
  assert.equal(startup.options, '-c search_path=pg_catalog,public');
  assert.equal(startup.lock_timeout, '30000');
});

test('cycle (A): a vector extension outside schema public is refused (exit 1) before any DDL', async () => {
  const queries = [];
  const r = await run({ queries, nspname: 'extensions' });
  assert.equal(r.error, NOT_IN_PUBLIC_TEXT);
  assert.equal(r.exitCode, 1);
  assert.equal(r.scratch, undefined);
  assert.ok(!queries.some((q) => /^CREATE/.test(q)), queries.join(' | '));
});

test('cycle (A): every statement before the first DDL is a SHOW or pg_catalog-qualified; the version read is qualified', async () => {
  const queries = [];
  const r = await run({ queries });
  assert.equal(r.verdict, 'OK', r.reason);
  const firstDdl = queries.findIndex((q) => /^CREATE/.test(q));
  for (const q of queries.slice(0, firstDdl)) {
    if (/^SHOW (lock_timeout|statement_timeout|search_path)$/.test(q)) continue;
    const bare = q.replace(/'[^']*'/g, "''").replace(/OPERATOR\(pg_catalog\.=\)/g, '');
    assert.doesNotMatch(bare, /(^|[^<>!])=([^>]|$)/, `bare = in: ${q}`);
    for (const rel of q.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_."]+)/g)) assert.match(rel[1], /^pg_catalog\./, `unqualified relation in: ${q}`);
    for (const fn of q.matchAll(/\b(current_setting|to_regtype)\s*\(/g)) assert.match(q.slice(Math.max(0, fn.index - 11), fn.index), /pg_catalog\.$/, `unqualified ${fn[1]} in: ${q}`);
  }
  assert.ok(queries.includes("SELECT pg_catalog.current_setting('server_version'::pg_catalog.text) AS v"), 'the server version is not read through pg_catalog.current_setting');
  assert.ok(!queries.some((q) => /(^|[^.])\bcurrent_setting\(/.test(q)), 'an unqualified current_setting is still called');
});

// ---- (B) pos 47 + 48 ---------------------------------------------------------------------------------------------
test('cycle (B): SHOW lock_timeout, statement_timeout and search_path are the first statements on the session', async () => {
  const queries = [];
  await run({ queries });
  assert.deepEqual(queries.slice(0, 3), ['SHOW lock_timeout', 'SHOW statement_timeout', 'SHOW search_path']);
});

for (const [label, show, names] of [
  ['lock_timeout 0', { lock_timeout: '0' }, 'lock_timeout'],
  ['statement_timeout 5min', { statement_timeout: '5min' }, 'statement_timeout'],
  ['a shadow schema first on search_path', { search_path: 'shadow, pg_catalog, public' }, 'search_path'],
  ['public before pg_catalog', { search_path: 'public, pg_catalog' }, 'search_path'],
  ['two settings changed', { lock_timeout: '0', search_path: '"$user", public' }, 'lock_timeout, search_path'],
]) {
  test(`cycle (B): ${label} on the meter's own session is refused before any DDL (exit 1)`, async () => {
    const queries = [];
    const r = await run({ queries, show });
    assert.equal(r.error, SHOW_REFUSAL(names));
    assert.equal(r.exitCode, 1);
    assert.equal(r.scratch, undefined);
    assert.ok(!queries.some((q) => /^CREATE/.test(q)), queries.join(' | '));
  });
}

// CONTROL: the same timeouts printed with other units pass (search_path is compared as the exact echoed string).
test('cycle (B): the same timeouts with other units pass (control)', async () => {
  const r = await run({ show: { lock_timeout: '30000ms', statement_timeout: '190000' } });
  assert.equal(r.verdict, 'OK', r.reason);
});

test('cycle (B, pos 48): with a non-default give-up window the session must show that window\'s statement_timeout', async () => {
  const { statementTimeoutFor } = await import('../src/adapters/pgvector.mjs');
  const statementTimeoutMs = statementTimeoutFor(45000); // 115 s, as the CLI sets for --give-up-ms 45000
  assert.equal(statementTimeoutMs, 115000);
  const ok = await run({ show: { statement_timeout: '115s' } }, { statementTimeoutMs });
  assert.equal(ok.verdict, 'OK', ok.reason);
  const stale = await run({ show: { statement_timeout: '190s' } }, { statementTimeoutMs }); // the default, not the one set
  assert.equal(stale.error, SHOW_REFUSAL('statement_timeout'));
});

// ---- (F) pos 54 --------------------------------------------------------------------------------------------------
test('cycle (F): the live diagnostic names unconfirmed scratch for inspection only, never as routine cleanup', () => {
  const diags = [];
  const t = { diagnostic: (s) => diags.push(s) };
  const r = { verdict: 'ERROR', reason: 'x', n: 1, latenciesMs: [], visibleOnFirstProbe: 0, summaryMs: null, scratch: { schema: 'settle_meter_lost', creation: 'not confirmed' } };
  assert.throws(() => reportThenAssertOk(t, r));
  const text = diags.join('\n');
  assert.match(text, /settle_meter_lost/);
  assert.doesNotMatch(text, /scratch left in place by this run/, 'unconfirmed scratch got the routine-cleanup label');
  assert.match(text, /do not remove it/);
  assert.match(text, /confirm ownership independently before removing anything/);
  // confirmed scratch keeps the routine label
  const d2 = [];
  assert.throws(() => reportThenAssertOk({ diagnostic: (s) => d2.push(s) }, { ...r, scratch: { schema: 'settle_meter_mine' } }));
  assert.match(d2.join('\n'), /scratch left in place by this run: \{"schema":"settle_meter_mine"\}/);
});

// ---- (C) pos 18, applied to the meter ----------------------------------------------------------------------------
// GUARD (green on the previous head too): the meter already treats every CREATE SCHEMA failure other than 42P06 as an
// unknown outcome; this pins it for a connection-ending FATAL, which carries a string severity like any server error.
test('cycle (C): a connection-ending FATAL during CREATE SCHEMA is an unknown outcome (inspect, do not remove)', async () => {
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q) {
      const sql = typeof q === 'string' ? q : q.text;
      const session = sessionAnswer(sql);
      if (session) return session;
      if (/to_regtype/.test(sql)) return { rows: [{ ok: true }] };
      if (sql.startsWith('CREATE SCHEMA')) throw Object.assign(new Error('terminating connection due to administrator command'), { severity: 'FATAL', code: '57P01' });
      return { rows: [] };
    }
  }
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_fatal', loadDriver: async () => ({ Client }) }), { n: 1 });
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.scratch, { schema: 'settle_meter_fatal', creation: 'not confirmed' });
  const text = renderText(r);
  assert.match(text, /scratch NOT confirmed \(inspect it, do not remove it/);
  assert.doesNotMatch(text, /remove it when done/);
});
