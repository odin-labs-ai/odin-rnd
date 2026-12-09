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
