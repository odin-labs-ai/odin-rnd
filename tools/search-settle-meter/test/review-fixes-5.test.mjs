// Rows for the recheck-2 round (row 8b7bec20). Each is red on the previous head (ec92b6a). No database and no
// network: the real pg driver only constructs a client (nothing connects), and the setup SQL runs against a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { measureSettle } from '../src/meter.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';

// The real node-postgres Client, captured when the adapter constructs it, so the test reads the startup settings
// the driver would actually send.
function capturingRealPg(box) {
  return async () => {
    const pg = (await import('pg')).default;
    return { Client: class extends pg.Client { constructor(c) { super(c); box.client = this; } } };
  };
}

test('recheck-2 server timeouts: the meter\'s PostgreSQL session starts with finite lock_timeout and statement_timeout', async () => {
  const box = {};
  const a = pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_t1', loadDriver: capturingRealPg(box) });
  await a.init();
  const startup = box.client.getStartupConf();
  assert.equal(startup.lock_timeout, '30000');
  const st = Number(startup.statement_timeout);
  assert.ok(Number.isFinite(st) && st > 0, `statement_timeout is ${startup.statement_timeout}`);
  // above the longest single statement the meter runs: a search bounded by --give-up-ms (default 120 s) + 10 s grace,
  // and 30 s client-side limits for setup statements and writes
  assert.ok(st > 130_000, `statement_timeout ${st} ms is not above the default give-up window plus grace`);
});

test('recheck-2 server timeouts: the CLI sizes statement_timeout from --give-up-ms', async () => {
  const { statementTimeoutFor } = await import('../src/adapters/pgvector.mjs');
  assert.equal(typeof statementTimeoutFor, 'function');
  assert.equal(statementTimeoutFor(120000), 190000);
  assert.equal(statementTimeoutFor(0), 90000); // never below the 30 s setup and write bound plus the margin
  assert.equal(statementTimeoutFor(2147483647), 2147483647); // PostgreSQL's maximum
  for (const g of [0, 1, 10, 5000, 120000, 3_600_000]) assert.ok(statementTimeoutFor(g) > g + 10_000);
});

// ---- #16 / NEW-P1 operator: the membership guard's SQL, as s3a defines it ----------------------------------------
// Copied from s3a's coordination block (lanes/fix-recut-s3a.md, recheck-2), word for word.
const GUARD_SQL = "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid OPERATOR(pg_catalog.=) d.refobjid WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_type'::pg_catalog.regclass::pg_catalog.oid AND d.objid OPERATOR(pg_catalog.=) pg_catalog.to_regtype('vector'::pg_catalog.text)::pg_catalog.oid AND d.refclassid OPERATOR(pg_catalog.=) 'pg_catalog.pg_extension'::pg_catalog.regclass::pg_catalog.oid AND d.deptype OPERATOR(pg_catalog.=) 'e'::pg_catalog.\"char\" AND e.extname OPERATOR(pg_catalog.=) 'vector'::pg_catalog.name) AS ok";

test('recheck-2 #16: the guard SQL is identical to pgvector-filter-recall\'s VECTOR_TYPE_CHECK', async () => {
  const { VECTOR_TYPE_CHECK } = await import('../../pgvector-filter-recall/src/sql.mjs');
  assert.equal(GUARD_SQL, VECTOR_TYPE_CHECK);
});
test('recheck-2 #16: the vector membership guard qualifies every catalog object with pg_catalog', async () => {
  const queries = [];
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.text;
      queries.push(sql);
      if (sql.startsWith('SELECT extversion')) return { rows: [{ extversion: '0.8.0' }] };
      if (/to_regtype/.test(sql)) return { rows: [{ ok: true, resolved: 16385, owned: true }] };
      if (sql.startsWith('SELECT current_setting')) return { rows: [{ pg: '17', vector: '0.8.0' }] };
      if (sql.startsWith('SELECT probe')) return { rows: [{ probe: params[0] }] };
      return { rows: [] };
    }
  }
  await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_g16', loadDriver: async () => ({ Client }) }), { n: 1 });
  const guard = queries.find((q) => /to_regtype/.test(q));
  assert.ok(guard, 'no membership guard ran');
  assert.equal(guard, GUARD_SQL);
  assert.ok(queries.indexOf(guard) < queries.findIndex((q) => q.startsWith('CREATE SCHEMA')), 'the guard did not run before CREATE SCHEMA');
});

test('mirror: every catalog read before the guard is pg_catalog-qualified too (relation, operator, cast)', async () => {
  const queries = [];
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.text;
      queries.push(sql);
      if (sql.startsWith('SELECT extversion')) return { rows: [{ extversion: '0.8.0' }] };
      if (/to_regtype/.test(sql)) return { rows: [{ ok: true }] };
      if (sql.startsWith('SELECT current_setting')) return { rows: [{ pg: '17', vector: '0.8.0' }] };
      if (sql.startsWith('SELECT probe')) return { rows: [{ probe: params[0] }] };
      return { rows: [] };
    }
  }
  await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_pre', loadDriver: async () => ({ Client }) }), { n: 1 });
  const before = queries.slice(0, queries.findIndex((q) => /to_regtype/.test(q)));
  const catalogReads = before.filter((q) => /pg_(extension|namespace|type|depend)\b|to_regtype/.test(q));
  assert.ok(catalogReads.length >= 1, 'no catalog read before the guard was seen');
  for (const q of catalogReads) {
    const bare = q.replace(/'[^']*'/g, "''").replace(/OPERATOR\(pg_catalog\.=\)/g, '');
    assert.doesNotMatch(bare, /(^|[^<>!])=([^>]|$)/, `bare = in: ${q}`);
    for (const rel of q.matchAll(/\bFROM\s+([A-Za-z_."]+)/g)) assert.match(rel[1], /^pg_catalog\./, `unqualified relation in: ${q}`);
    for (const cast of q.matchAll(/::\s*([A-Za-z_."]+)/g)) assert.match(cast[1], /^pg_catalog\./, `unqualified cast in: ${q}`);
  }
  assert.ok(catalogReads.some((q) => q === "SELECT extversion FROM pg_catalog.pg_extension WHERE extname OPERATOR(pg_catalog.=) 'vector'::pg_catalog.name"));
});
