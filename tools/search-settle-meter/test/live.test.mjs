import test from 'node:test';
import assert from 'node:assert/strict';
import { isConfigured, resolveUri } from '../src/connection.mjs';
import { measureSettle } from '../src/meter.mjs';
import { atlasVectorAdapter } from '../src/adapters/atlas-vector.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';

// Live tests: skipped unless SETTLE_LIVE=1, and a target is skipped only when NOTHING is configured for it
// (none of ATLAS_URI / ATLAS_CONNECTION_FILE, PG_URI / PG_CONNECTION_FILE). A configured target whose connection
// does not resolve (missing file, no URI= line, two sources) FAILS its test: the connection is resolved inside
// the test body. Each creates a new scratch database/schema and leaves it in place; point them at a throwaway store.
//
// What they assert: every probe is returned by the store's search path within the give-up window (verdict OK).
// How many writes the FIRST search found is recorded as a measurement, never asserted: an index that updates
// after the write can still catch up before the first search runs, so neither 0 of N nor N of N is a failure
// of a healthy store. The hard lag assertions live in the unit tests, on the deterministic simulated adapter.
const live = process.env.SETTLE_LIVE === '1';
const skip = (t) => (!live ? 'set SETTLE_LIVE=1 to run' : isConfigured(t) ? false : `no ${t} connection configured`);
const record = (t, r) => t.diagnostic(`observed: ${r.visibleOnFirstProbe} of ${r.n} writes were found by the first search; lag p50 ${r.summaryMs?.p50} ms, max ${r.summaryMs?.max} ms`);

test('live Atlas: every probe is returned by $vectorSearch within the give-up window (first-search count recorded)', { skip: skip('atlas') }, async (t) => {
  const r = await measureSettle(atlasVectorAdapter({ uri: resolveUri('atlas').uri, dims: 64 }), { n: 10, pollMs: 25, giveUpMs: 60000 });
  assert.equal(r.verdict, 'OK', r.reason);
  assert.equal(r.latenciesMs.length, r.n);
  record(t, r);
});

test('live pgvector: every probe is returned by the nearest-neighbour query within the give-up window (first-search count recorded)', { skip: skip('pgvector') }, async (t) => {
  const r = await measureSettle(pgvectorAdapter({ uri: resolveUri('pgvector').uri, dims: 64 }), { n: 10, pollMs: 25, giveUpMs: 10000 });
  assert.equal(r.verdict, 'OK', r.reason);
  assert.equal(r.latenciesMs.length, r.n);
  record(t, r);
});
