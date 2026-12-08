import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveUri } from '../src/connection.mjs';
import { measureSettle } from '../src/meter.mjs';
import { atlasVectorAdapter } from '../src/adapters/atlas-vector.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';

// Live tests: skipped unless SETTLE_LIVE=1 and a connection is configured (ATLAS_URI / ATLAS_CONNECTION_FILE,
// PG_URI / PG_CONNECTION_FILE). Each creates a new scratch database/schema and leaves it in place; point them at a throwaway store.
const live = process.env.SETTLE_LIVE === '1';
const has = (t) => { try { resolveUri(t); return true; } catch { return false; } };

test('live Atlas: every probe becomes searchable; KNOWN-RED: the search path lags the write', { skip: !(live && has('atlas')) }, async () => {
  const r = await measureSettle(atlasVectorAdapter({ uri: resolveUri('atlas').uri, dims: 64 }), { n: 10, pollMs: 25, giveUpMs: 60000 });
  assert.equal(r.verdict, 'OK', r.reason);
  // Atlas $vectorSearch reads mongot, which replicates asynchronously from the primary: at least one write
  // is NOT visible on the first search. If this ever reads 10/10, the store became synchronous (or the probe
  // stopped going through the search index), and the tool's premise needs re-checking.
  assert.ok(r.visibleOnFirstProbe < r.n, `visibleOnFirstProbe ${r.visibleOnFirstProbe} of ${r.n}`);
  assert.ok(r.summaryMs.max > 0);
});

test('live pgvector: the HNSW index is updated on commit, lag 0 on every probe', { skip: !(live && has('pgvector')) }, async () => {
  const r = await measureSettle(pgvectorAdapter({ uri: resolveUri('pgvector').uri, dims: 64 }), { n: 10, pollMs: 25, giveUpMs: 10000 });
  assert.equal(r.verdict, 'OK', r.reason);
  assert.equal(r.visibleOnFirstProbe, r.n);
});
