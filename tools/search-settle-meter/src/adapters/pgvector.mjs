// PostgreSQL + pgvector adapter: a NEW, uniquely named scratch schema, one table, one HNSW index. pgvector
// documents that its indexes are maintained inside the writing transaction; this adapter is the baseline to
// compare an asynchronous store against. Its first-search count is an observation, not proof of that property.
// probe() runs an id-filtered nearest-neighbour query with planner settings that favour the HNSW index
// (seqscan, bitmapscan and sort off inside a transaction; the table carries no other index) and iterative scan
// on (pgvector >= 0.8) so the id filter cannot under-fill. The plan is NOT checked: a hit shows the query
// returned the row, not which plan served it. This is a lag meter, not an index tester.
// Prerequisite: the `vector` extension must already be installed in the database. The meter does not install it
// (an extension is database-wide, outside the scratch schema); setup fails with a clear message when it is missing.
// The adapter never removes anything: the report names the scratch schema this run created, and cleanup belongs
// to whoever owns the database (stop a throwaway container, or remove the schema by hand; README §Cleanup).
// The driver is imported lazily (loadDriver; the unit tests inject a fake).
export const NO_VECTOR_EXTENSION = 'the pgvector extension is not installed in this database. The meter does not install it (an extension is database-wide, outside the scratch schema): have the database owner run CREATE EXTENSION vector, or run it yourself on a throwaway database';
export function pgvectorAdapter({ uri, dims, schema = `settle_meter_${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}`, loadDriver = async () => (await import('pg')).default }) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('scratch schema must be a lower-case SQL identifier');
  if (!Number.isInteger(dims) || dims < 1 || dims > 16000) throw new Error('dims must be an integer in [1, 16000]');
  let client;
  let iterative = false;
  let created = null; // set only once THIS run's CREATE SCHEMA succeeded (it fails on an existing schema)
  const T = `${schema}.probes`;
  const lit = (v) => `[${v.join(',')}]`;
  return {
    name: 'pgvector',
    teardownAlways: true, // close the client even when setup fails, so the process can exit 1
    get createdScratch() { return created; },
    async setup() {
      const pg = await loadDriver();
      client = new pg.Client({ connectionString: uri });
      await client.connect();
      const ext = (await client.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).rows[0];
      if (!ext) throw new Error(NO_VECTOR_EXTENSION);
      await client.query(`CREATE SCHEMA ${schema}`);
      created = { schema };
      await client.query(`CREATE TABLE ${T} (probe integer NOT NULL, embedding vector(${dims}) NOT NULL)`);
      const t0 = Date.now();
      await client.query(`CREATE INDEX ON ${T} USING hnsw (embedding vector_cosine_ops)`);
      const ver = (await client.query("SELECT current_setting('server_version') AS pg, (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS vector")).rows[0];
      const [maj, min] = String(ver.vector).split('.').map(Number);
      iterative = maj > 0 || min >= 8; // hnsw.iterative_scan exists from pgvector 0.8.0
      return { indexReadyMs: Date.now() - t0, details: { serverVersion: ver.pg, pgvector: ver.vector, scratchSchema: schema } };
    },
    async write(id, vector) {
      await client.query(`INSERT INTO ${T} (probe, embedding) VALUES ($1, $2::vector)`, [id, lit(vector)]);
    },
    async probe(id, vector) {
      await client.query('BEGIN');
      try {
        for (const g of ['enable_seqscan', 'enable_bitmapscan', 'enable_sort', 'enable_incremental_sort']) await client.query(`SET LOCAL ${g} = off`);
        if (iterative) await client.query('SET LOCAL hnsw.iterative_scan = relaxed_order');
        const r = await client.query(`SELECT probe FROM ${T} WHERE probe = $1 ORDER BY embedding <=> $2::vector LIMIT 1`, [id, lit(vector)]);
        return r.rows.length === 1 && r.rows[0].probe === id;
      } finally {
        await client.query('ROLLBACK').catch(() => {});
      }
    },
    async teardown() {
      if (client) await client.end().catch(() => {});
    },
  };
}
