import test from 'node:test';
import assert from 'node:assert/strict';
import { median, mean, percentile, stagesFor, latencyVerdict, analyse } from './analyse.mjs';

test('median/mean/percentile on small and empty inputs', () => {
  assert.equal(median([]), null);
  assert.equal(mean([]), null);
  assert.equal(percentile([], 90), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(mean([2, 4, 6]), 4);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
});

test('stagesFor: a row with no matched run reports all stages null', () => {
  const row = { matchedRunId: null, mergedAt: '2026-11-01T00:00:00Z', runCreatedAt: null, runUpdatedAt: null, pageLiveAt: null };
  assert.deepEqual(stagesFor(row), { mergeToRunStart: null, runDuration: null, runEndToLive: null, total: null });
});

test('stagesFor: a matched run with no live deployment reports total null but runDuration present', () => {
  const row = {
    matchedRunId: 1, mergedAt: '2026-11-01T00:00:00Z',
    runCreatedAt: '2026-11-01T00:00:03Z', runUpdatedAt: '2026-11-01T00:15:03Z', pageLiveAt: null,
  };
  const s = stagesFor(row);
  assert.equal(s.mergeToRunStart, 3);
  assert.equal(s.runDuration, 900);
  assert.equal(s.runEndToLive, null);
  assert.equal(s.total, null); // never imputed from a partial stage
});

test('stagesFor: a fully matched row with a live deployment sums all three stages', () => {
  const row = {
    matchedRunId: 1, mergedAt: '2026-11-01T00:00:00Z',
    runCreatedAt: '2026-11-01T00:00:03Z', runUpdatedAt: '2026-11-01T00:15:03Z', pageLiveAt: '2026-11-01T00:15:04Z',
  };
  const s = stagesFor(row);
  assert.equal(s.mergeToRunStart, 3);
  assert.equal(s.runDuration, 900);
  assert.equal(s.runEndToLive, 1);
  assert.equal(s.total, 904);
});

test('latencyVerdict: the three fixed bands, not reverse-fitted to any one dataset', () => {
  const band = { fasterBelowSec: 510, slowerAboveSec: 1530 };
  assert.equal(latencyVerdict(null, band), 'not measurable');
  assert.equal(latencyVerdict(300, band), 'faster than the stated ~17 minutes');
  assert.equal(latencyVerdict(884, band), 'matches the stated ~17 minutes');
  assert.equal(latencyVerdict(510, band), 'matches the stated ~17 minutes'); // boundary is inclusive of the band
  assert.equal(latencyVerdict(1530, band), 'matches the stated ~17 minutes');
  assert.equal(latencyVerdict(1800, band), 'slower than the stated ~17 minutes');
});

test('analyse(): end-to-end over a small synthetic set — exercises unmatched merges, no-live rows, the named outlier and the shard-1 share', () => {
  const prereg = {
    experiment: { id: 'EXP 025 (test)' },
    window: { from: '2026-11-01T00:00:00Z', to: '2026-11-02T00:00:00Z' },
    decision: {
      latencyBand: {},
      shard1Share: {},
    },
    sha256: 'test',
  };
  const rows = [
    // normal: fully matched, goes live
    { prNumber: 1, mergedAt: '2026-11-01T01:00:00Z', matchedRunId: 10, matchedBy: 'sha', runCreatedAt: '2026-11-01T01:00:03Z', runUpdatedAt: '2026-11-01T01:15:03Z', pageLiveAt: '2026-11-01T01:15:04Z' },
    // the named outlier: a large but real runEndToLive
    { prNumber: 2, mergedAt: '2026-11-01T02:00:00Z', matchedRunId: 11, matchedBy: 'sha', runCreatedAt: '2026-11-01T02:00:02Z', runUpdatedAt: '2026-11-01T02:15:00Z', pageLiveAt: '2026-11-01T06:00:00Z' },
    // no run matched at all — excluded from stage stats, counted in merges.unmatched
    { prNumber: 3, mergedAt: '2026-11-01T03:00:00Z', matchedRunId: null, matchedBy: null, runCreatedAt: null, runUpdatedAt: null, pageLiveAt: null },
    // matched a run that never went live (e.g. the run failed) — excluded from total/runEndToLive stats, named
    { prNumber: 4, mergedAt: '2026-11-01T04:00:00Z', matchedRunId: 12, matchedBy: 'sha', runCreatedAt: '2026-11-01T04:00:03Z', runUpdatedAt: '2026-11-01T04:05:00Z', pageLiveAt: null },
  ];
  const allRuns = new Array(40).fill(0).map((_, i) => ({ databaseId: 100 + i }));
  const shard1Cancels = [{ runId: 1, headSha: 'abc' }, { runId: 2, headSha: 'def' }];
  const otherCancelled = [{ runId: 3 }];

  const r = analyse(rows, allRuns, shard1Cancels, otherCancelled, prereg);

  assert.equal(r.merges.total, 4);
  assert.equal(r.merges.matched, 3);
  assert.deepEqual(r.merges.unmatchedPrNumbers, [3]);
  assert.equal(r.stages.total.n, 2); // only PR 1 and PR 2 have a full total
  assert.deepEqual(r.didNotGoLiveWithinWindow.prNumbers, [4]);
  assert.equal(r.namedOutlier.prNumber, 2); // the 3h45m runEndToLive, not silently averaged away
  assert.equal(r.namedOutlier.runEndToLiveSec, 13500);
  assert.equal(r.cancelRate.totalRuns, 40);
  assert.equal(r.cancelRate.shard1Cancels, 2);
  assert.equal(r.cancelRate.otherCancelled, 1);
  assert.equal(r.cancelRate.shard1Share, 0.05); // 2 / 40, right at the pre-fixed 5% line
  assert.equal(r.cancelRate.verdict, 'a material share of runs, worth fixing'); // >= 5% per the rule, not < 5%
});
