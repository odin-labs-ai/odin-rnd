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
// The session starts with search_path = pg_catalog, public (a startup parameter, like the timeouts), so the `<=>` and
// `=` that the search names unqualified resolve in pg_catalog or public only (functions and operators are never looked
// up in the temporary schema); every type and operator class is schema-qualified. The README's Limits line states the
// assumption that public is not writable by an untrusted user.
// Prerequisite: the `vector` extension must already be installed in the database, in schema public, and the `vector`
// type that resolves on the connection's search_path must be that extension's type (checked by OID). The meter does not install it (an extension is database-wide, outside the scratch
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
export const VECTOR_NOT_MEMBER = 'the type `vector` that resolves on this connection\'s search_path is not a member of the pgvector extension: either no type of that name resolves (the extension lives in a schema outside the path), or a same-named type in an earlier schema shadows it. The meter names the type unqualified: fix the search_path, or use a throwaway database where the extension is in public and no other type is named vector';
// The membership guard, word for word the same as tools/pgvector-filter-recall/src/sql.mjs VECTOR_TYPE_CHECK. The
// only name resolved through the connection's search_path is the candidate type: the literal 'vector' handed to
// pg_catalog.to_regtype. Everything else is pg_catalog-qualified (the two relations, the function, every `=` as
// OPERATOR(pg_catalog.=), every cast target), so no schema placed ahead of pg_catalog on the path can supply a
// same-named relation, function or operator that makes an unrelated type look like the extension's.
// The catalog reads, word for word those of tools/pgvector-filter-recall/src/sql.mjs (VECTOR_EXTENSION,
// SERVER_VERSION): the extension's version AND schema, and the server version, every name pg_catalog-qualified.
export const EXTENSION_READ = "SELECT e.extversion, n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) e.extnamespace WHERE e.extname OPERATOR(pg_catalog.=) 'vector'::pg_catalog.name";
export const SERVER_VERSION = "SELECT pg_catalog.current_setting('server_version'::pg_catalog.text) AS v";
export const NOT_IN_PUBLIC = 'the vector extension is not installed in schema public; the tool connects with search_path pg_catalog, public and requires it there. Nothing was created.';
// The session the meter asks for at connect, as startup parameters (source: client, so a role or database default
// cannot override them). search_path is pg_catalog first, then public, where the vector extension must live: every
// unqualified operator or function (`<=>`, `=` in the search) resolves in pg_catalog or public and nowhere else. The
// SHOW check reads all three back on the meter's own session before any DDL.
export const SESSION_OPTIONS = '-c search_path=pg_catalog,public';
// The one accepted `SHOW search_path` value: the exact string PostgreSQL echoes for the startup value above. No
// trim, no split, no quote stripping (a trim would also drop a non-ASCII space such as U+00A0, which PostgreSQL
// keeps as part of a schema name); anything else is refused.
export const SHOWN_SEARCH_PATH = 'pg_catalog,public';
const SHOW_SETTINGS = ['lock_timeout', 'statement_timeout', 'search_path'];
// SHOW prints a duration with the largest unit that divides it (30s, 1h); compared as milliseconds.
const UNIT_MS = { ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 };
function durationMs(text) {
  const m = /^(\d+)\s*(ms|s|min|h|d)?$/.exec(String(text).trim());
  return m ? Number(m[1]) * UNIT_MS[m[2] ?? 'ms'] : NaN;
}
export const VECTOR_TYPE_CHECK ="SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid OPERATOR(pg_catalog.=) d.refobjid WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_type'::pg_catalog.regclass::pg_catalog.oid AND d.objid OPERATOR(pg_catalog.=) pg_catalog.to_regtype('vector'::pg_catalog.text)::pg_catalog.oid AND d.refclassid OPERATOR(pg_catalog.=) 'pg_catalog.pg_extension'::pg_catalog.regclass::pg_catalog.oid AND d.deptype OPERATOR(pg_catalog.=) 'e'::pg_catalog.\"char\" AND e.extname OPERATOR(pg_catalog.=) 'vector'::pg_catalog.name) AS ok";
// pgvector's HNSW index on the `vector` type takes at most 2000 dimensions.
export const MAX_DIMS = 2000;
// null when `dims` is usable here, else the refusal; the constructor and the CLI's --help path both use it.
export const dimsProblem = (dims) => (Number.isInteger(dims) && dims >= 1 && dims <= MAX_DIMS ? null : `--dims for pgvector must be an integer from 1 to ${MAX_DIMS} (the most an HNSW index on the vector type takes)`);
// Server-side bounds for every statement of the session, sent as startup parameters (so they are the session's
// defaults; the meter's own SETs touch only planner settings). lock_timeout: a statement waiting on another session's
// lock (CREATE SCHEMA behind an open transaction) fails after 30 s. statement_timeout: above the longest single
// statement the meter runs. Setup statements and writes are given up client-side after 30 s, and a search after
// --give-up-ms plus the meter's 10 s grace; statementTimeoutFor() adds 60 s to that, so the server cancels a
// statement only after the meter has stopped waiting for it. PostgreSQL takes at most 2147483647 ms.
export const LOCK_TIMEOUT_MS = 30_000;
// Whole milliseconds (Math.ceil): the driver sends the startup value through parseInt, so a fractional
// --give-up-ms (20000.5) would otherwise make the session's statement_timeout differ from what the SHOW check expects.
export const statementTimeoutFor = (giveUpMs) => Math.min(2147483647, Math.max(30_000, Math.ceil(giveUpMs) + 10_000) + 60_000);
export function pgvectorAdapter({ uri, dims, schema = `settle_meter_${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}`, loadDriver = async () => (await import('pg')).default, connectTimeoutMs = 15000, setupStepTimeoutMs = 30000, statementTimeoutMs = statementTimeoutFor(120000) }) {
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
      client = new pg.Client({ connectionString: uri, connectionTimeoutMillis: connectTimeoutMs, lock_timeout: LOCK_TIMEOUT_MS, statement_timeout: statementTimeoutMs, options: SESSION_OPTIONS });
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
        // The session must be the one the meter asked for at connect, before any other statement runs: a pooler, an
        // init script or a SET by someone else on this connection could have changed it.
        const differ = [];
        for (const name of SHOW_SETTINGS) {
          const v = (await setupQuery(`SHOW ${name}`)).rows[0]?.[name];
          const ok = name === 'search_path'
            ? v === SHOWN_SEARCH_PATH
            : durationMs(v) === (name === 'lock_timeout' ? LOCK_TIMEOUT_MS : statementTimeoutMs);
          if (!ok) differ.push(name);
        }
        if (differ.length) throw new MeterError(`the connection's session settings differ from what the tool set at connect (${differ.join(', ')}); refusing before any DDL. Nothing was created.`);
        // The catalog reads before the guard, qualified like the guard (relation, operator, cast). (The scratch name
        // needs no existence read: CREATE SCHEMA itself refuses an existing name.)
        const ext = (await setupQuery(EXTENSION_READ)).rows[0];
        if (!ext) throw new MeterError(NO_VECTOR_EXTENSION);
        if (ext.nspname !== 'public') throw new MeterError(NOT_IN_PUBLIC);
        // The scratch table, the casts and the operator all name the type unqualified, so the `vector` that resolves on
        // this connection's search_path must be a member of the vector extension (VECTOR_TYPE_CHECK), before any DDL.
        if ((await setupQuery(VECTOR_TYPE_CHECK)).rows[0]?.ok !== true) throw new MeterError(VECTOR_NOT_MEMBER);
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
        // Every type and operator class is schema-qualified (pg_catalog.int4, public.vector), as in
        // tools/pgvector-filter-recall: a session's temporary schema is searched first for type names, so an
        // unqualified type could resolve there.
        await setupQuery(`CREATE TABLE ${T} (probe pg_catalog.int4 NOT NULL, embedding public.vector(${dims}) NOT NULL)`);
        const t0 = Date.now();
        await setupQuery(`CREATE INDEX ON ${T} USING hnsw (embedding public.vector_cosine_ops)`);
        const indexReadyMs = Date.now() - t0;
        // The server version through the qualified read; the extension version is the one already read above.
        const serverVersion = (await setupQuery(SERVER_VERSION)).rows[0]?.v;
        const [maj, min] = String(ext.extversion).split('.').map(Number);
        for (const g of ['enable_seqscan', 'enable_bitmapscan', 'enable_sort', 'enable_incremental_sort']) await setupQuery(`SET ${g} = off`);
        if (maj > 0 || min >= 8) await setupQuery('SET hnsw.iterative_scan = relaxed_order'); // exists from pgvector 0.8.0
        return { indexReadyMs, details: { serverVersion, pgvector: ext.extversion, scratchSchema: schema } };
      } catch (e) { throw fail('setup', e); }
    },
    async write(id, vector) {
      try {
        await client.query(`INSERT INTO ${T} (probe, embedding) VALUES ($1, $2::public.vector)`, [id, lit(vector)]);
      } catch (e) { throw fail('write', e); }
    },
    async probe(id, vector) {
      try {
        const r = await client.query(`SELECT probe FROM ${T} WHERE probe = $1 ORDER BY embedding <=> $2::public.vector LIMIT 1`, [id, lit(vector)]);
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
