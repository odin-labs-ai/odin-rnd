import test from 'node:test';
import assert from 'node:assert/strict';
import { clientConfig, CONNECT_TIMEOUT_MS } from '../bin/pgvector-filter-recall.mjs';
import { resolvePgUri } from '../src/connection.mjs';
import { scratchSchemaName, SHOWN_SEARCH_PATH, VECTOR_TYPE_CHECK } from '../src/sql.mjs';
import { runProbe } from '../src/run.mjs';
import { nameScratch, refuseExistingRolePath, resetFailedDiagnostic, ROLE_PATH } from './live-names.mjs';

// Live test: skipped unless PGFR_LIVE=1 and PG_URI / PG_CONNECTION_FILE point at a THROWAWAY PostgreSQL with
// pgvector >= 0.8 installed in schema public. It creates a new scratch schema, leaves it in place (README §Cleanup)
// and names it in a test diagnostic as soon as the probe returns with schemaCreated true.
// With PGFR_LIVE=1 a missing or ambiguous connection (PG_URI together with a connection file) FAILS the test
// with resolvePgUri's message instead of skipping it silently.
const live = process.env.PGFR_LIVE === '1';

test('live pgvector: iterative scan fills a 20-row scope; KNOWN-RED: iterative off and the post-filter form under-fill it', { skip: !live, timeout: 600000 }, async (t) => {
  const pg = (await import('pg')).default;
  // the CLI's own client configuration: a finite connect timeout, the session timeouts and the startup search_path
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
    // name the scratch schema before any assertion can fail: created (its owner can remove it), or unconfirmed
    // (inspection only)
    nameScratch(t, r, schema);
  } finally { await client.end().catch(() => {}); }
  assert.equal(r.error, undefined, r.error);
  const c = (arm, it, shape) => r.rows.find((x) => x.arm === arm && x.iterative_scan === it && x.shape === shape);
  assert.equal(c('forced', 'relaxed_order', 's0_20').spread.underFill.max, 0, 'iterative scan should fill the 20-row scope');
  assert.ok(c('forced', 'off', 's0_20').spread.underFill.max > 0, 'KNOWN-RED: iterative off should under-fill the 20-row scope');
  assert.ok(c('postfilter', 'off', 's0_20').spread.underFill.max > 0, 'KNOWN-RED: the post-filter form should come back short');
  assert.ok(c('forced', 'relaxed_order', 's0_20').perBuild.every((b) => b.hnswPlans === 20), 'the forced arm must use the HNSW index');
  assert.ok(r.rows.filter((x) => x.arm === 'forced').every((x) => x.hnswEveryPlan), 'every forced cell must show the HNSW index in every plan');
});

// Shadowing as a class, on real PostgreSQL. Another session plants, in a new, uniquely named shadow schema, a
// type named `vector` (a domain over int4), a `current_setting(text)`, `=` operators for (oid, oid), (name, name)
// and ("char", "char"), and a `<=>` for (public.vector, public.vector). Every planted function records its call in
// <shadow>.calls. That other session then puts the shadow first for every NEW session of this role in THIS
// database (ALTER ROLE CURRENT_USER IN DATABASE <current database> SET search_path = <shadow>, pg_catalog,
// public) and on its own session (SET), where the qualified guard VECTOR_TYPE_CHECK must return false.
// CONTROL: a plain new session of the role (no startup search_path) resolves the planted names: its unqualified
// current_setting is recorded and the unqualified membership guard returns true. Without that, nothing is proved.
// THE PROBE: its own connection (clientConfig: search_path = pg_catalog, public as a startup parameter) must show
// search_path exactly 'pg_catalog,public' despite the role default, run normally, and call no planted name (the count in
// <shadow>.calls does not move). The shadow schema is left in place and named in a diagnostic; nothing is
// dropped. The test never replays a prior setting: a role that already has a per-database search_path in this
// database is refused before any CREATE or ALTER (ROLE_PATH_REFUSED, live-names.mjs). The test's own setting never
// reaches another database; its cleanup is RESET only, the readback must be null, and a failed reset is reported at
// once (resetFailedDiagnostic) and fails the test. Needs a role that may CREATE
// SCHEMA / TABLE / DOMAIN / FUNCTION / OPERATOR and ALTER ROLE itself (the owner of a throwaway database).
const readRolePath = async (c) => (await c.query(ROLE_PATH)).rows[0]?.v ?? null;
const UNQUALIFIED_GUARD = "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = pg_catalog.to_regtype('vector')::oid AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e' AND e.extname = 'vector') AS ok";
test('live pgvector: names planted in a schema the role puts first on its search_path are never called by the probe', { skip: !live, timeout: 300000 }, async (t) => {
  const pg = (await import('pg')).default;
  const uri = resolvePgUri().uri;
  const plain = () => new pg.Client({ connectionString: uri, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  const other = plain();
  const shadow = `pgfrshadow_${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}`;
  const schema = scratchSchemaName();
  const calls = async (c) => Number((await c.query(`SELECT pg_catalog.count(*) AS n FROM ${shadow}.calls`)).rows[0].n);
  let roleAltered = false; let db = null; let restored; let restoreError = null;
  let controlCalls; let controlGuard; let otherGuard; let baseline; let after; let toolPath; let r;
  try {
    await other.connect();
    // before any CREATE or ALTER: a role that already has a per-database search_path here is refused
    refuseExistingRolePath(await readRolePath(other));
    await other.query(`CREATE SCHEMA ${shadow}`);
    t.diagnostic(`shadow schema left in place: ${shadow} (created by this test; nothing is dropped)`);
    await other.query(`CREATE TABLE ${shadow}.calls (what pg_catalog.text NOT NULL)`);
    await other.query(`CREATE DOMAIN ${shadow}.vector AS pg_catalog.int4`);
    await other.query(`CREATE FUNCTION ${shadow}.current_setting(pg_catalog.text) RETURNS pg_catalog.text LANGUAGE sql VOLATILE AS $$INSERT INTO ${shadow}.calls VALUES ('current_setting') RETURNING 'shadow'::pg_catalog.text$$`);
    for (const [fn, type] of [['eq_oid', 'pg_catalog.oid'], ['eq_name', 'pg_catalog.name'], ['eq_char', 'pg_catalog."char"']]) {
      await other.query(`CREATE FUNCTION ${shadow}.${fn}(${type}, ${type}) RETURNS pg_catalog.bool LANGUAGE sql VOLATILE AS $$INSERT INTO ${shadow}.calls VALUES ('${fn}') RETURNING true$$`);
      await other.query(`CREATE OPERATOR ${shadow}.= (LEFTARG = ${type}, RIGHTARG = ${type}, FUNCTION = ${shadow}.${fn})`);
    }
    await other.query(`CREATE FUNCTION ${shadow}.dist(public.vector, public.vector) RETURNS pg_catalog.float8 LANGUAGE sql VOLATILE AS $$INSERT INTO ${shadow}.calls VALUES ('<=>') RETURNING 0::pg_catalog.float8$$`);
    await other.query(`CREATE OPERATOR ${shadow}.<=> (LEFTARG = public.vector, RIGHTARG = public.vector, FUNCTION = ${shadow}.dist)`);
    // the role default is scoped to THIS database, so it never reaches another one
    db = (await other.query('SELECT pg_catalog.quote_ident(pg_catalog.current_database()) AS db')).rows[0].db;
    await other.query(`ALTER ROLE CURRENT_USER IN DATABASE ${db} SET search_path = ${shadow}, pg_catalog, public`);
    roleAltered = true;
    await other.query(`SET search_path = ${shadow}, pg_catalog, public`);
    // the qualified guard itself, on the shadow-first path: it must refuse the planted `vector`
    otherGuard = (await other.query(VECTOR_TYPE_CHECK)).rows[0].ok;

    // CONTROL: a plain new session of the role resolves the planted names
    const control = plain();
    try {
      await control.connect();
      await control.query("SELECT current_setting('server_version')");
      // the planted current_setting's own recorder row, read BEFORE the guard (whose planted = also records)
      controlCalls = Number((await control.query(`SELECT pg_catalog.count(*) AS n FROM ${shadow}.calls WHERE what OPERATOR(pg_catalog.=) 'current_setting'::pg_catalog.text`)).rows[0].n);
      controlGuard = (await control.query(UNQUALIFIED_GUARD)).rows[0].ok;
    } finally { await control.end().catch(() => {}); }
    baseline = await calls(other);

    // THE PROBE, on its own connection
    const tool = new pg.Client(clientConfig(uri));
    try {
      await tool.connect();
      toolPath = (await tool.query('SHOW search_path')).rows[0].search_path;
      r = await runProbe(tool, {
        schema, rows: 200, dims: 8, scopeSizes: [20], broad: true, nq: 2, k: 10, builds: 1,
        arms: ['forced'], iterative: ['relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
        seed: 1, topics: 5, noise: 0.35,
      });
      nameScratch(t, r, schema);
    } finally { await tool.end().catch(() => {}); }
    after = await calls(other);
  } finally {
    // RESET only (there was no prior value: refused above), never swallowed; a failure is reported at once
    if (roleAltered) {
      try {
        await other.query(`ALTER ROLE CURRENT_USER IN DATABASE ${db} RESET search_path`);
        restored = await readRolePath(other);
      } catch (e) {
        restoreError = e;
        t.diagnostic(resetFailedDiagnostic({ db, shadow }));
      }
    }
    await other.end().catch(() => {});
  }
  assert.equal(restoreError, null, `resetting the role's per-database search_path failed: ${restoreError?.code ?? ''}`);
  assert.equal(restored, null, 'the role has no per-database search_path after the test');
  assert.ok(controlCalls > 0, 'CONTROL: a plain session of the role must call the planted current_setting (its own recorder row, read before the guard), or the shadow did not take effect');
  assert.equal(controlGuard, true, 'CONTROL: the unqualified guard must be fooled by the planted =');
  assert.equal(otherGuard, false, 'the qualified guard (VECTOR_TYPE_CHECK) refuses the planted vector on the shadow-first path');
  assert.equal(toolPath, SHOWN_SEARCH_PATH, 'the probe\'s own session keeps its startup search_path, echoed exactly');
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.schemaCreated, true);
  assert.equal(after, baseline, 'the probe called no planted function or operator');
});

// The session check on real PostgreSQL: a SET on the probe's own connection after connect (someone or something
// changing it) makes the probe refuse before any DDL, with exit-1 text naming the setting.
test('live pgvector: a lock_timeout changed on the probe\'s connection after connect is refused before any DDL', { skip: !live, timeout: 120000 }, async () => {
  const pg = (await import('pg')).default;
  const client = new pg.Client(clientConfig(resolvePgUri().uri));
  const schema = scratchSchemaName();
  let r; let probeSchemaRows; let shown;
  try {
    await client.connect();
    shown = (await client.query('SHOW lock_timeout')).rows[0].lock_timeout;
    await client.query('SET lock_timeout = 0');
    r = await runProbe(client, {
      schema, rows: 200, dims: 8, scopeSizes: [20], broad: true, nq: 2, k: 10, builds: 1,
      arms: ['forced'], iterative: ['relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
      seed: 1, topics: 5, noise: 0.35,
    });
    probeSchemaRows = (await client.query('SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1::pg_catalog.name', [schema])).rows.length;
  } finally { await client.end().catch(() => {}); }
  assert.equal(shown, '30s', 'the startup lock_timeout was in effect before the SET');
  assert.equal(r.error, "the connection's session settings differ from what the tool set at connect (lock_timeout); refusing before any DDL. Nothing was created.");
  assert.equal(r.schemaCreated, false);
  assert.equal(probeSchemaRows, 0, `no scratch schema ${schema} exists`);
});

// Code round pos 10, same session: PostgreSQL searches the session's temporary schema first for an unqualified type
// name, whatever search_path says. A temporary type named text, planted on the probe's OWN connection before it
// runs, must not become the scratch table's scope column type: the probe writes pg_catalog.text (and
// pg_catalog.int4, public.vector). CONTROL: on that session an unqualified `text` does resolve to the temporary
// type, or the plant proved nothing. The temporary type ends with the session; the scratch schema is named.
test('live pgvector: a temporary type named text on the probe\'s own session does not reach its scratch table', { skip: !live, timeout: 120000 }, async (t) => {
  const pg = (await import('pg')).default;
  const client = new pg.Client(clientConfig(resolvePgUri().uri));
  const schema = scratchSchemaName();
  let r; let resolvedNs; let scopeType;
  try {
    await client.connect();
    await client.query("CREATE TYPE pg_temp.text AS ENUM ('shadow')");
    resolvedNs = (await client.query("SELECT n.nspname FROM pg_catalog.pg_type ty JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) ty.typnamespace WHERE ty.oid OPERATOR(pg_catalog.=) pg_catalog.to_regtype('text'::pg_catalog.text)::pg_catalog.oid")).rows[0]?.nspname;
    r = await runProbe(client, {
      schema, rows: 200, dims: 8, scopeSizes: [20], broad: true, nq: 2, k: 10, builds: 1,
      arms: ['forced'], iterative: ['relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
      seed: 1, topics: 5, noise: 0.35,
    });
    nameScratch(t, r, schema);
    if (r.schemaCreated) {
      scopeType = (await client.query("SELECT n.nspname OPERATOR(pg_catalog.||) '.'::pg_catalog.text OPERATOR(pg_catalog.||) ty.typname AS t FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type ty ON ty.oid OPERATOR(pg_catalog.=) a.atttypid JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) ty.typnamespace WHERE a.attrelid OPERATOR(pg_catalog.=) $1::pg_catalog.regclass AND a.attname OPERATOR(pg_catalog.=) 'scope'::pg_catalog.name", [`${schema}.items`])).rows[0]?.t;
    }
  } finally { await client.end().catch(() => {}); }
  assert.match(resolvedNs ?? '', /^pg_temp_\d+$/, 'CONTROL: an unqualified text resolves to the temporary type on this session');
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.schemaCreated, true);
  assert.equal(scopeType, 'pg_catalog.text', 'the scratch table\'s scope column is pg_catalog.text, not the temporary type');
});
