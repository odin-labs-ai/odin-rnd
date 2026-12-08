// PostgreSQL + pgvector adapter: a NEW, uniquely named scratch schema, one table, one HNSW index. pgvector
// indexes are updated inside the writing transaction, so the expected lag is zero: this adapter is the
// baseline that shows what "searchable on commit" looks like, and a check that a store you assume is
// synchronous really is. probe() forces the HNSW path (seqscan, bitmapscan and sort off inside a transaction;
// the table carries no other index) so a hit went through HNSW, with iterative scan on (pgvector >= 0.8) so
// the id filter cannot under-fill.
// The adapter never removes anything: the report names the scratch schema, and cleanup belongs to whoever
// owns the database (stop a throwaway container, or remove the schema by hand; README §Cleanup).
export function pgvectorAdapter({ uri, dims, schema = `settle_meter_${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}` }) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('scratch schema must be a lower-case SQL identifier');
  if (!Number.isInteger(dims) || dims < 1 || dims > 16000) throw new Error('dims must be an integer in [1, 16000]');
  let client;
  let iterative = false;
  const T = `${schema}.probes`;
  const lit = (v) => `[${v.join(',')}]`;
  return {
    name: 'pgvector-hnsw',
    teardownAlways: true, // close the client even when setup fails, so the process can exit 1
    scratch: { schema },
    async setup() {
      const pg = (await import('pg')).default;
      client = new pg.Client({ connectionString: uri });
      await client.connect();
      await client.query('CREATE EXTENSION IF NOT EXISTS vector');
      await client.query(`CREATE SCHEMA ${schema}`);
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
