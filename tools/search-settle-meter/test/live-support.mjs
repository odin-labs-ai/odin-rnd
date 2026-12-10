import assert from 'node:assert/strict';
import { measureSettle } from '../src/meter.mjs';
import { pgvectorAdapter, statementTimeoutFor } from '../src/adapters/pgvector.mjs';

// Shared by the live tests (not itself a test file). A live run leaves its scratch in place, so the name of that
// scratch is emitted BEFORE any assertion: a run that fails its verdict still tells the operator what to remove.
// Scratch whose CREATE got no reply is NOT this run's for certain (the lost reply may have been the refusal of a
// name another run owns): it is named for inspection only, never under the routine-cleanup label.
export function scratchDiagnostic(r) {
  if (r?.scratch?.creation === 'not confirmed') {
    const { creation, ...name } = r.scratch;
    return `scratch NOT confirmed (inspect it, do not remove it on the strength of this report): ${JSON.stringify(name)}. That it exists does not prove this run created it; confirm ownership independently before removing anything.`;
  }
  return `scratch left in place by this run: ${r?.scratch ? JSON.stringify(r.scratch) : 'none'}`;
}

export function reportThenAssertOk(t, r) {
  t.diagnostic(scratchDiagnostic(r));
  t.diagnostic(`observed: ${r.visibleOnFirstProbe} of ${r.firstSearches ?? r.n} writes were returned by the first search after the write, within the give-up window; lag p50 ${r.summaryMs?.p50} ms, max ${r.summaryMs?.max} ms`);
  assert.equal(r.verdict, 'OK', r.reason);
  assert.equal(r.latenciesMs.length, r.n);
}

const SCHEMA_ROWS = 'SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1::pg_catalog.name';
const rand = () => `${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}`;
// A non-default give-up window (pos 48): the meter's session must carry THIS window's statement_timeout, which the
// adapter's own SHOW check reads back before any DDL.
const LIVE_GIVE_UP_MS = 10000;

// Shadowing as a class, on real PostgreSQL, the meter's equivalent of pgvector-filter-recall's live case. Another
// session plants, in a new, uniquely named shadow schema, a type named `vector` (a domain over int4), a
// `current_setting(text)`, `=` operators for (oid, oid), (name, name) and ("char", "char"), and a `<=>` for
// (public.vector, public.vector). Every planted function records its call in <shadow>.calls. That other session then
// puts the shadow first for every NEW session of this role in THIS database only (ALTER ROLE CURRENT_USER IN
// DATABASE <quote_ident(current_database())> SET search_path = <shadow>, pg_catalog, public; a plain ALTER ROLE
// would also reach the role's sessions in other databases and replace its own default there) and on its own
// session (SET).
// CONTROL: a plain new session of the role (no startup search_path) resolves the planted names: its unqualified
// current_setting is recorded and the unqualified membership guard returns true. Without that, nothing is proved.
// THE METER: its own connection (search_path = pg_catalog, public as a startup parameter) must show search_path
// pg_catalog, public despite the role default, run normally (verdict OK), and call no planted name (the count in
// <shadow>.calls does not move; the planted `<=>` would be recorded by every search). The shadow schema is left in
// place and named in a diagnostic; nothing is dropped. The per-database role setting is removed with ALTER ROLE
// CURRENT_USER IN DATABASE <db> RESET search_path in the cleanup block (on a throwaway database: a per-database
// search_path setting the role had there before is not restored). Needs a role that may CREATE SCHEMA / TABLE / DOMAIN / FUNCTION / OPERATOR and ALTER ROLE itself (the
// owner of a throwaway database), with the vector extension in schema public.
const UNQUALIFIED_GUARD = "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = pg_catalog.to_regtype('vector')::oid AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e' AND e.extname = 'vector') AS ok";

export async function shadowCaseThenAssertNeverCalled(t, uri) {
  const pg = (await import('pg')).default;
  const plain = () => new pg.Client({ connectionString: uri, connectionTimeoutMillis: 15000 });
  const other = plain();
  const shadow = `settleshadow_${rand()}`;
  const schema = `settle_meter_${rand()}`;
  const calls = async (c) => Number((await c.query(`SELECT pg_catalog.count(*) AS n FROM ${shadow}.calls`)).rows[0].n);
  let roleAltered = false;
  let db;
  let controlCalls; let controlGuard; let baseline; let after; let toolPath; let r; let beforeDdl; let leftover;
  try {
    await other.connect();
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
    db = (await other.query('SELECT pg_catalog.quote_ident(pg_catalog.current_database()) AS db')).rows[0].db;
    await other.query(`ALTER ROLE CURRENT_USER IN DATABASE ${db} SET search_path = ${shadow}, pg_catalog, public`);
    roleAltered = true;
    await other.query(`SET search_path = ${shadow}, pg_catalog, public`);

    // CONTROL: a plain new session of the role resolves the planted names
    const control = plain();
    try {
      await control.connect();
      await control.query("SELECT current_setting('server_version')");
      // the planted current_setting's own recorder row, counted BEFORE the guard (whose planted `=` also records)
      controlCalls = Number((await control.query(`SELECT pg_catalog.count(*) AS n FROM ${shadow}.calls WHERE what OPERATOR(pg_catalog.=) 'current_setting'::pg_catalog.text`)).rows[0].n);
      controlGuard = (await control.query(UNQUALIFIED_GUARD)).rows[0].ok;
    } finally { await control.end().catch(() => {}); }
    baseline = await calls(other);

    // THE METER, on its own connection (the adapter's client, recording what its session shows for search_path, and
    // reading both timeouts on that same client immediately before it forwards CREATE SCHEMA)
    const loadDriver = async () => ({
      Client: class extends pg.Client {
        async query(q, params) {
          const text = typeof q === 'string' ? q : q?.text;
          if (String(text).startsWith('CREATE SCHEMA')) {
            beforeDdl = {
              lock_timeout: (await super.query('SHOW lock_timeout')).rows[0].lock_timeout,
              statement_timeout: (await super.query('SHOW statement_timeout')).rows[0].statement_timeout,
            };
          }
          const res = await super.query(q, params);
          if (text === 'SHOW search_path') toolPath = res.rows[0]?.search_path;
          return res;
        }
      },
    });
    r = await measureSettle(pgvectorAdapter({ uri, dims: 8, schema, loadDriver, statementTimeoutMs: statementTimeoutFor(LIVE_GIVE_UP_MS) }), { n: 3, dims: 8, pollMs: 25, giveUpMs: LIVE_GIVE_UP_MS });
    t.diagnostic(scratchDiagnostic(r));
    after = await calls(other);
  } finally {
    if (roleAltered) {
      await other.query(`ALTER ROLE CURRENT_USER IN DATABASE ${db} RESET search_path`).catch(() => {});
      // verify the cleanup instead of trusting it: no search_path setting is left for this role in this database
      // (every name qualified: this session still has the shadow first on its own search_path)
      leftover = await other.query(ROLE_DB_SEARCH_PATH).then((res) => Number(res.rows[0].n), () => 'the cleanup check failed');
    }
    await other.end().catch(() => {});
  }
  assert.equal(leftover, 0, 'the role\'s per-database search_path is still set after cleanup: reset it by hand');
  assert.ok(controlCalls > 0, 'CONTROL: a plain session of the role must call the planted current_setting, or the shadow did not take effect');
  assert.equal(controlGuard, true, 'CONTROL: the unqualified guard must be fooled by the planted =');
  assert.deepEqual(String(toolPath).split(',').map((x) => x.trim()), ['pg_catalog', 'public'], 'the meter\'s own session keeps its startup search_path');
  assert.equal(r.verdict, 'OK', r.reason);
  assert.deepEqual(r.scratch, { schema });
  assert.equal(after, baseline, 'the meter called no planted function or operator');
  // both effective timeouts on the meter's own session right before its CREATE SCHEMA, for the non-default window
  assert.deepEqual(beforeDdl, { lock_timeout: '30s', statement_timeout: `${statementTimeoutFor(LIVE_GIVE_UP_MS) / 1000}s` });
}

const ROLE_DB_SEARCH_PATH = "SELECT pg_catalog.count(*) AS n FROM pg_catalog.pg_db_role_setting s CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) AS c(v) WHERE s.setrole OPERATOR(pg_catalog.=) (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) CURRENT_USER) AND s.setdatabase OPERATOR(pg_catalog.=) (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname OPERATOR(pg_catalog.=) pg_catalog.current_database()) AND pg_catalog.starts_with(c.v, 'search_path='::pg_catalog.text)";

// The session check on real PostgreSQL: a SET on the meter's own connection after connect (someone or something
// changing it) makes the meter refuse before any DDL, with exit-1 text naming the setting.
export async function changedSessionThenAssertRefused(t, uri) {
  const pg = (await import('pg')).default;
  const schema = `settle_meter_${rand()}`;
  let shown;
  const loadDriver = async () => ({
    Client: class extends pg.Client {
      async connect() {
        await super.connect();
        shown = (await super.query('SHOW lock_timeout')).rows[0].lock_timeout;
        await super.query('SET lock_timeout = 0');
      }
    },
  });
  const r = await measureSettle(pgvectorAdapter({ uri, dims: 8, schema, loadDriver, statementTimeoutMs: statementTimeoutFor(LIVE_GIVE_UP_MS) }), { n: 1, dims: 8, pollMs: 25, giveUpMs: LIVE_GIVE_UP_MS });
  t.diagnostic(scratchDiagnostic(r));
  const check = new pg.Client({ connectionString: uri, connectionTimeoutMillis: 15000 });
  let schemaRows;
  try {
    await check.connect();
    schemaRows = (await check.query(SCHEMA_ROWS, [schema])).rows.length;
  } finally { await check.end().catch(() => {}); }
  assert.equal(shown, '30s', 'the startup lock_timeout was in effect before the SET');
  assert.equal(r.error, "the connection's session settings differ from what the tool set at connect (lock_timeout); refusing before any DDL. Nothing was created.");
  assert.equal(r.exitCode, 1);
  assert.equal(r.scratch, undefined);
  assert.equal(schemaRows, 0, `no scratch schema ${schema} exists`);
}
