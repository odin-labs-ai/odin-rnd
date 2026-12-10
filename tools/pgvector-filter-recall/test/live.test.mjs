import test from 'node:test';
import assert from 'node:assert/strict';
import { clientConfig } from '../bin/pgvector-filter-recall.mjs';
import { resolvePgUri } from '../src/connection.mjs';
import { scratchSchemaName } from '../src/sql.mjs';
import { runProbe } from '../src/run.mjs';

// Live test: skipped unless PGFR_LIVE=1 and PG_URI / PG_CONNECTION_FILE point at a THROWAWAY PostgreSQL with
// pgvector >= 0.8. It creates a new scratch schema, leaves it in place (README §Cleanup) and names it in a test
// diagnostic as soon as the probe returns with schemaCreated true.
// With PGFR_LIVE=1 a missing or ambiguous connection (PG_URI together with a connection file) FAILS the test
// with resolvePgUri's message instead of skipping it silently.
const live = process.env.PGFR_LIVE === '1';

test('live pgvector: iterative scan fills a 20-row scope; KNOWN-RED: iterative off and the post-filter form under-fill it', { skip: !live, timeout: 600000 }, async (t) => {
  const pg = (await import('pg')).default;
  // the CLI's own client configuration: a finite connect timeout and the session timeouts
  const client = new pg.Client(clientConfig(resolvePgUri().uri));
  const schema = scratchSchemaName();
  let r;
  try {
    // connect inside the try, so a failed or timed-out connect still reaches client.end()
    await client.connect();
    r = await runProbe(client, {
      schema, rows: 20000, dims: 32, scopeSizes: [20, 2000], broad: true, nq: 20, k: 10, builds: 2,
      arms: ['forced'], iterative: ['off', 'relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
      seed: 1, topics: 50, noise: 0.35, includePostfilter: true,
    });
    // name the scratch schema this run created before any assertion can fail, so its owner can remove it
    if (r.schemaCreated) t.diagnostic(`scratch schema left in place: ${schema} (README section Cleanup)`);
  } finally { await client.end().catch(() => {}); }
  assert.equal(r.error, undefined, r.error);
  const c = (arm, it, shape) => r.rows.find((x) => x.arm === arm && x.iterative_scan === it && x.shape === shape);
  assert.equal(c('forced', 'relaxed_order', 's0_20').spread.underFill.max, 0, 'iterative scan should fill the 20-row scope');
  assert.ok(c('forced', 'off', 's0_20').spread.underFill.max > 0, 'KNOWN-RED: iterative off should under-fill the 20-row scope');
  assert.ok(c('postfilter', 'off', 's0_20').spread.underFill.max > 0, 'KNOWN-RED: the post-filter form should come back short');
  assert.ok(c('forced', 'relaxed_order', 's0_20').perBuild.every((b) => b.hnswPlans === 20), 'the forced arm must use the HNSW index');
  assert.ok(r.rows.filter((x) => x.arm === 'forced').every((x) => x.hnswEveryPlan), 'every forced cell must show the HNSW index in every plan');
});

// Operator shadowing on real PostgreSQL. A new, uniquely named shadow schema holds a type named `vector` (a
// domain over int4) and `=` operators that always return true for (oid, oid), (name, name) and ("char", "char").
// The probe's session then puts that schema ahead of pg_catalog: search_path = <shadow>, pg_catalog, public.
// The membership guard must refuse (the shadow `vector` is no extension member, and the shadow `=` must not decide
// any comparison) before any DDL: no scratch schema. The shadow schema is created here, left in place and named
// in a diagnostic; nothing is ever dropped. Needs a role that may CREATE SCHEMA / DOMAIN / FUNCTION / OPERATOR
// (the owner of a throwaway database), with the vector extension installed outside the shadow schema.
// CONTROL: the guard as it stood before the qualification (unqualified `=` and casts) must return true under the
// same shadow; if it does not, the shadow did not take effect and the refusal would prove nothing.
const UNQUALIFIED_GUARD = "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = pg_catalog.to_regtype('vector')::oid AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e' AND e.extname = 'vector') AS ok";
test('live pgvector: a shadow schema ahead of pg_catalog (a `vector` type and always-true `=`) is refused before any DDL', { skip: !live, timeout: 120000 }, async (t) => {
  const pg = (await import('pg')).default;
  const client = new pg.Client(clientConfig(resolvePgUri().uri));
  const shadow = `pgfrshadow_${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}`;
  const schema = scratchSchemaName();
  const countScratch = async () => Number((await client.query("SELECT pg_catalog.count(*) AS n FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.~~) 'pgfr\\_%'::pg_catalog.text")).rows[0].n);
  let r; let control; let before; let after; let probeSchemaRows;
  try {
    await client.connect();
    before = await countScratch();
    await client.query(`CREATE SCHEMA ${shadow}`);
    t.diagnostic(`shadow schema left in place: ${shadow} (created by this test; nothing is dropped)`);
    await client.query(`CREATE DOMAIN ${shadow}.vector AS pg_catalog.int4`);
    for (const [fn, type] of [['always_true_oid', 'pg_catalog.oid'], ['always_true_name', 'pg_catalog.name'], ['always_true_char', 'pg_catalog."char"']]) {
      await client.query(`CREATE FUNCTION ${shadow}.${fn}(${type}, ${type}) RETURNS pg_catalog.bool LANGUAGE sql IMMUTABLE AS 'SELECT true'`);
      await client.query(`CREATE OPERATOR ${shadow}.= (LEFTARG = ${type}, RIGHTARG = ${type}, FUNCTION = ${shadow}.${fn})`);
    }
    await client.query(`SET search_path = ${shadow}, pg_catalog, public`);
    control = (await client.query(UNQUALIFIED_GUARD)).rows[0].ok;
    r = await runProbe(client, {
      schema, rows: 200, dims: 8, scopeSizes: [20], broad: true, nq: 2, k: 10, builds: 1,
      arms: ['forced'], iterative: ['relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
      seed: 1, topics: 5, noise: 0.35,
    });
    // runProbe ends with RESET ALL, which restores the session's default search_path; the reads below are
    // qualified anyway
    probeSchemaRows = (await client.query('SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1::pg_catalog.name', [schema])).rows.length;
    after = await countScratch();
  } finally { await client.end().catch(() => {}); }
  assert.equal(control, true, 'CONTROL: the unqualified guard must be fooled by the shadow, or the shadow did not take effect');
  assert.match(r.error ?? '', /is not the vector extension's type/);
  assert.equal(r.schemaCreated, false);
  assert.equal(probeSchemaRows, 0, `no scratch schema ${schema} exists`);
  assert.equal(after, before, 'pg_namespace holds no new pgfr_ scratch schema');
});
