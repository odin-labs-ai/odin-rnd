// PostgreSQL + pgvector adapter: a NEW, uniquely named scratch schema, one table, one HNSW index. pgvector
// documents that its indexes are maintained inside the writing transaction; this adapter is the baseline to
// compare an asynchronous store against. Its first-search count is an observation, not proof of that property.
// probe() runs an id-filtered nearest-neighbour query with planner settings that favour the HNSW index
// (seqscan, bitmapscan and sort off; the table carries no other index) and iterative scan on (pgvector >= 0.8),
// which lets the index scan go on past rows the id filter drops. That is no guarantee: HNSW is approximate and an
// iterative scan stops at its own limits, so on this target a missed id can also be a recall miss, not only lag.
// The settings are made once at the end of setup, for the session of the run's own connection, so a probe times its
// SELECT alone. The plan is NOT checked: a hit shows the query returned the row, not which plan served it. This is a
// lag meter, not an index tester.
// Prerequisite: the `vector` extension must already be installed in the database, and the `vector` type that
// resolves on the connection's search_path must be that extension's type (checked by OID). The meter does not install it (an extension is database-wide, outside the scratch
// schema); setup fails with a clear message, before any scratch is created, when either is not the case.
// The adapter never removes anything: the report names the scratch schema this run created, and cleanup belongs
// to whoever owns the database (stop a throwaway container, or remove the schema by hand; README §Cleanup).
// A driver error is reported by class and code only (src/errors.mjs): its message can quote the host or user. That
// includes an `error` event the client emits after it connected (a dropped connection): it is recorded, never left
// to end the process, and reported by the step that next uses the connection, or by teardown.
// Every setup statement carries a client-side query_timeout, and the connect a connectionTimeoutMillis, so a server
// that accepts the connection and then stalls fails setup instead of hanging it.
// The driver is imported lazily (loadDriver; the unit tests inject a fake).
import { MeterError, driverFailure } from '../errors.mjs';

export const NO_VECTOR_EXTENSION = 'the pgvector extension is not installed in this database. The meter does not install it (an extension is database-wide, outside the scratch schema): have the database owner run CREATE EXTENSION vector, or run it yourself on a throwaway database';
export const VECTOR_NOT_ON_PATH = 'the pgvector extension is installed, but the type `vector` does not resolve on this connection\'s search_path (the extension lives in a schema outside it). The meter names the type unqualified: put that schema on the role\'s search_path, or use a throwaway database where the extension is in public';
export const VECTOR_SHADOWED = 'the type `vector` that resolves on this connection\'s search_path is not the pgvector extension\'s type (a same-named type in an earlier schema shadows it). The meter names the type unqualified: fix the search_path, or use a throwaway database without the other type';
// pgvector's HNSW index on the `vector` type takes at most 2000 dimensions.
export const MAX_DIMS = 2000;
// null when `dims` is usable here, else the refusal; the constructor and the CLI's --help path both use it.
export const dimsProblem = (dims) => (Number.isInteger(dims) && dims >= 1 && dims <= MAX_DIMS ? null : `--dims for pgvector must be an integer from 1 to ${MAX_DIMS} (the most an HNSW index on the vector type takes)`);
export function pgvectorAdapter({ uri, dims, schema = `settle_meter_${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}`, loadDriver = async () => (await import('pg')).default, connectTimeoutMs = 15000, setupStepTimeoutMs = 30000 }) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('scratch schema must be a lower-case SQL identifier');
  if (dimsProblem(dims)) throw new Error(dimsProblem(dims));
  let client;
  let created = null; // the scratch schema: unconfirmed once CREATE SCHEMA was sent, confirmed once it succeeded
  let lost = null; // the sanitized failure from the client's `error` event, once it fired
  let lostReported = false;
  const T = `${schema}.probes`;
  const lit = (v) => `[${v.join(',')}]`;
  const fail = (step, e) => {
    if (lost) { lostReported = true; return lost; }
    return driverFailure('pgvector', step, e);
  };
  const setupQuery = (text) => client.query({ text, query_timeout: setupStepTimeoutMs });
  // Loads the driver and constructs the client, which parses the connection string; opens no connection. The CLI
  // calls it before claiming the report file, so a string the driver rejects never costs an existing report.
  async function init() {
    if (client) return;
    let pg;
    try { pg = await loadDriver(); } catch (e) { throw driverFailure('pgvector', 'driver load', e); }
    try {
      client = new pg.Client({ connectionString: uri, connectionTimeoutMillis: connectTimeoutMs });
    } catch (e) { throw driverFailure('pgvector', 'connection-string parse', e); }
    client.on('error', (e) => { if (!lost) lost = driverFailure('pgvector', 'connection', e); });
  }
  return {
    name: 'pgvector',
    teardownAlways: true, // close the client even when setup fails, so the process can exit 1
    get createdScratch() { return created; },
    init,
    async setup() {
      try {
        await init();
        await client.connect();
        const ext = (await setupQuery("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).rows[0];
        if (!ext) throw new MeterError(NO_VECTOR_EXTENSION);
        // The scratch table, the casts and the operator all name the type unqualified, so the `vector` that resolves on
        // this connection's search_path must exist (an extension installed into a schema outside it does not) and
        // must be the extension's own type, compared by OID: a same-named type in an earlier schema would shadow it.
        const type = (await setupQuery(`SELECT to_regtype('vector')::oid AS resolved, EXISTS (SELECT 1 FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid WHERE e.extname = 'vector' AND d.refclassid = 'pg_extension'::regclass AND d.classid = 'pg_type'::regclass AND d.deptype = 'e' AND d.objid = to_regtype('vector')::oid) AS owned`)).rows[0];
        if (!type?.resolved) throw new MeterError(VECTOR_NOT_ON_PATH);
        if (type.owned !== true) throw new MeterError(VECTOR_SHADOWED);
        // Named before the statement is sent: a CREATE SCHEMA the server committed but whose reply was lost (a
        // query_timeout, a dropped connection, the meter's setup deadline) still leaves the name in the report,
        // marked unconfirmed. Only the server's "already exists" (not this run's) clears it.
        // Unconfirmed is a name for INSPECTION, never for removal: if the schema already existed and the server's
        // "already exists" reply was the one lost, the name belongs to someone else (src/meter.mjs renderText).
        created = { schema, creation: 'not confirmed' };
        try {
          await setupQuery(`CREATE SCHEMA ${schema}`);
        } catch (e) {
          if (e?.code === '42P06') { created = null; throw new MeterError(`schema ${schema} already exists; the meter only writes into a new scratch schema`); }
          throw e;
        }
        created = { schema };
        await setupQuery(`CREATE TABLE ${T} (probe integer NOT NULL, embedding vector(${dims}) NOT NULL)`);
        const t0 = Date.now();
        await setupQuery(`CREATE INDEX ON ${T} USING hnsw (embedding vector_cosine_ops)`);
        const indexReadyMs = Date.now() - t0;
        const ver = (await setupQuery("SELECT current_setting('server_version') AS pg, (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS vector")).rows[0];
        const [maj, min] = String(ver.vector).split('.').map(Number);
        for (const g of ['enable_seqscan', 'enable_bitmapscan', 'enable_sort', 'enable_incremental_sort']) await setupQuery(`SET ${g} = off`);
        if (maj > 0 || min >= 8) await setupQuery('SET hnsw.iterative_scan = relaxed_order'); // exists from pgvector 0.8.0
        return { indexReadyMs, details: { serverVersion: ver.pg, pgvector: ver.vector, scratchSchema: schema } };
      } catch (e) { throw fail('setup', e); }
    },
    async write(id, vector) {
      try {
        await client.query(`INSERT INTO ${T} (probe, embedding) VALUES ($1, $2::vector)`, [id, lit(vector)]);
      } catch (e) { throw fail('write', e); }
    },
    async probe(id, vector) {
      try {
        const r = await client.query(`SELECT probe FROM ${T} WHERE probe = $1 ORDER BY embedding <=> $2::vector LIMIT 1`, [id, lit(vector)]);
        return r.rows.length === 1 && r.rows[0].probe === id;
      } catch (e) { throw fail('search', e); }
    },
    async teardown() {
      if (client) {
        try { await client.end(); } catch (e) { throw driverFailure('pgvector', 'teardown', e); }
      }
      if (lost && !lostReported) throw lost;
    },
  };
}
