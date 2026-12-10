import assert from 'node:assert/strict';
import { measureSettle } from '../src/meter.mjs';
import { pgvectorAdapter, VECTOR_NOT_MEMBER } from '../src/adapters/pgvector.mjs';

// Shared by the live tests (not itself a test file). A live run leaves its scratch in place, so the name of that
// scratch is emitted BEFORE any assertion: a run that fails its verdict still tells the operator what to remove.
export function reportThenAssertOk(t, r) {
  t.diagnostic(`scratch left in place by this run: ${r.scratch ? JSON.stringify(r.scratch) : 'none'}`);
  t.diagnostic(`observed: ${r.visibleOnFirstProbe} of ${r.firstSearches ?? r.n} writes were returned by the first search after the write, within the give-up window; lag p50 ${r.summaryMs?.p50} ms, max ${r.summaryMs?.max} ms`);
  assert.equal(r.verdict, 'OK', r.reason);
  assert.equal(r.latenciesMs.length, r.n);
}

// Operator shadowing on real PostgreSQL, the meter's equivalent of pgvector-filter-recall's live shadow case. A new,
// uniquely named shadow schema holds a type named `vector` (a domain over int4) and `=` operators that always return
// true for (oid, oid), (name, name) and ("char", "char"). The meter's own session then puts that schema ahead of
// pg_catalog (search_path = <shadow>, pg_catalog, public, set right after connect, since the connection string may
// carry no options=). The meter must end in ERROR with the membership refusal before any DDL: no scratch schema.
// The shadow schema is created here, left in place and named in a diagnostic at once; nothing is ever dropped.
// Needs a role that may CREATE SCHEMA / DOMAIN / FUNCTION / OPERATOR (the owner of a throwaway database), with the
// vector extension installed outside the shadow schema.
// CONTROL: the guard as it stood before qualification (unqualified `=` and casts) must return true under the same
// shadow; if it does not, the shadow did not take effect and the refusal would prove nothing.
const UNQUALIFIED_GUARD = "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = pg_catalog.to_regtype('vector')::oid AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e' AND e.extname = 'vector') AS ok";
const COUNT_SCRATCH = "SELECT pg_catalog.count(*) AS n FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.~~) 'settle\\_meter\\_%'::pg_catalog.text";
const SCHEMA_ROWS = 'SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1::pg_catalog.name';

export async function shadowCaseThenAssertRefused(t, uri) {
  const pg = (await import('pg')).default;
  const rand = () => `${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}`;
  const shadow = `settleshadow_${rand()}`; // outside the settle_meter_ pattern counted below
  const schema = `settle_meter_${rand()}`;
  const admin = new pg.Client({ connectionString: uri, connectionTimeoutMillis: 15000 });
  let control; let before; let after; let schemaRows; let r;
  try {
    await admin.connect();
    before = Number((await admin.query(COUNT_SCRATCH)).rows[0].n);
    await admin.query(`CREATE SCHEMA ${shadow}`);
    t.diagnostic(`shadow schema left in place: ${shadow} (created by this test; nothing is dropped)`);
    await admin.query(`CREATE DOMAIN ${shadow}.vector AS pg_catalog.int4`);
    for (const [fn, type] of [['always_true_oid', 'pg_catalog.oid'], ['always_true_name', 'pg_catalog.name'], ['always_true_char', 'pg_catalog."char"']]) {
      await admin.query(`CREATE FUNCTION ${shadow}.${fn}(${type}, ${type}) RETURNS pg_catalog.bool LANGUAGE sql IMMUTABLE AS 'SELECT true'`);
      await admin.query(`CREATE OPERATOR ${shadow}.= (LEFTARG = ${type}, RIGHTARG = ${type}, FUNCTION = ${shadow}.${fn})`);
    }
    await admin.query(`SET search_path = ${shadow}, pg_catalog, public`);
    control = (await admin.query(UNQUALIFIED_GUARD)).rows[0].ok;
    await admin.query('RESET search_path');
    // the meter's own client (its connect and session timeouts), with the shadow path set right after connect
    const loadDriver = async () => ({
      Client: class extends pg.Client {
        async connect() { await super.connect(); await this.query(`SET search_path = ${shadow}, pg_catalog, public`); }
      },
    });
    r = await measureSettle(pgvectorAdapter({ uri, dims: 8, schema, loadDriver }), { n: 1, pollMs: 25, giveUpMs: 10000 });
    schemaRows = (await admin.query(SCHEMA_ROWS, [schema])).rows.length;
    after = Number((await admin.query(COUNT_SCRATCH)).rows[0].n);
  } finally { await admin.end().catch(() => {}); }
  t.diagnostic(`scratch left in place by this run: ${r?.scratch ? JSON.stringify(r.scratch) : 'none'}`);
  assert.equal(control, true, 'CONTROL: the unqualified guard must be fooled by the shadow, or the shadow did not take effect');
  assert.equal(r.verdict, 'ERROR', r.reason);
  assert.equal(r.error, VECTOR_NOT_MEMBER, 'the run did not end in the membership refusal');
  assert.equal(r.scratch, undefined);
  assert.equal(schemaRows, 0, `no scratch schema ${schema} exists`);
  assert.equal(after, before, 'pg_namespace holds no new settle_meter_ scratch schema');
}
