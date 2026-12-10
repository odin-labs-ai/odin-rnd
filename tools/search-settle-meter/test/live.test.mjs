import test from 'node:test';
import { isConfigured, resolveUri } from '../src/connection.mjs';
import { measureSettle } from '../src/meter.mjs';
import { atlasVectorAdapter } from '../src/adapters/atlas-vector.mjs';
import { pgvectorAdapter, statementTimeoutFor } from '../src/adapters/pgvector.mjs';
import { changedSessionThenAssertRefused, reportThenAssertOk, shadowCaseThenAssertNeverCalled } from './live-support.mjs';

// Live tests: skipped unless SETTLE_LIVE=1, and a target is skipped only when NOTHING is configured for it
// (none of ATLAS_URI / ATLAS_CONNECTION_FILE, PG_URI / PG_CONNECTION_FILE). A configured target whose connection
// does not resolve (missing file, no URI= line, two sources) FAILS its test: the connection is resolved inside
// the test body. Each creates new scratch (an Atlas collection, a pgvector schema), leaves it in place and names it in
// a diagnostic; point them at a throwaway store.
//
// What they assert: every probe is returned by the store's search path within the give-up window (verdict OK).
// How many writes the FIRST search found is recorded as a measurement, never asserted: an index that updates
// after the write can still catch up before the first search runs, so neither 0 of N nor N of N is a failure
// of a healthy store. The hard lag assertions live in the unit tests, on the deterministic simulated adapter.
const live = process.env.SETTLE_LIVE === '1';
// The scratch each run leaves is emitted before any assertion (test/live-support.mjs), pass or fail.
const skip = (t) => (!live ? 'set SETTLE_LIVE=1 to run' : isConfigured(t) ? false : `no ${t} connection configured`);

test('live Atlas: every probe is returned by $vectorSearch within the give-up window (first-search count recorded)', { skip: skip('atlas') }, async (t) => {
  const r = await measureSettle(atlasVectorAdapter({ uri: resolveUri('atlas').uri, dims: 64 }), { n: 10, pollMs: 25, giveUpMs: 60000 });
  reportThenAssertOk(t, r);
});

test('live pgvector: names planted in a schema the role puts first on its search_path are never called by the meter', { skip: skip('pgvector'), timeout: 300000 }, async (t) => {
  await shadowCaseThenAssertNeverCalled(t, resolveUri('pgvector').uri);
});

test('live pgvector: a lock_timeout changed on the meter\'s connection after connect is refused before any DDL', { skip: skip('pgvector'), timeout: 120000 }, async (t) => {
  await changedSessionThenAssertRefused(t, resolveUri('pgvector').uri);
});

// A non-default give-up window, and the statement_timeout the CLI sets for it: the adapter's SHOW check reads both
// timeouts and the search_path back on this connected session before any DDL, and the run fails if one differs.
test('live pgvector: every probe is returned by the nearest-neighbour query within the give-up window (first-search count recorded)', { skip: skip('pgvector') }, async (t) => {
  const r = await measureSettle(pgvectorAdapter({ uri: resolveUri('pgvector').uri, dims: 64, statementTimeoutMs: statementTimeoutFor(10000) }), { n: 10, pollMs: 25, giveUpMs: 10000 });
  reportThenAssertOk(t, r);
});
