import assert from 'node:assert/strict';

// Shared by the live tests (not itself a test file). A live run leaves its scratch in place, so the name of that
// scratch is emitted BEFORE any assertion: a run that fails its verdict still tells the operator what to remove.
export function reportThenAssertOk(t, r) {
  t.diagnostic(`scratch left in place by this run: ${r.scratch ? JSON.stringify(r.scratch) : 'none'}`);
  t.diagnostic(`observed: ${r.visibleOnFirstProbe} of ${r.firstSearches ?? r.n} writes were returned by the first search after the write, within the give-up window; lag p50 ${r.summaryMs?.p50} ms, max ${r.summaryMs?.max} ms`);
  assert.equal(r.verdict, 'OK', r.reason);
  assert.equal(r.latenciesMs.length, r.n);
}
