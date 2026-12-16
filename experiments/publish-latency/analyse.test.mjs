import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { median, mean, percentile, firstSuccess, runIdFromLogUrl, liveFor, stagesFor, latencyVerdict, cancelEvidence, analyse, loadCapture, CAPTURE_FILES } from './analyse.mjs';
import { nextLink, within, requireApiUrl, apiGet } from './capture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const UNTIL = Date.parse('2026-11-02T00:00:00Z');
const rule = { capSec: 720 };

test('median/mean/percentile on small and empty inputs', () => {
  assert.equal(median([]), null);
  assert.equal(mean([]), null);
  assert.equal(percentile([], 90), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(mean([2, 4, 6]), 4);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
});

test('firstSuccess: the earliest success over every status, not the first one listed, and none at or after the cutoff', () => {
  const statuses = [
    { statusId: 3, state: 'success', createdAt: '2026-11-01T00:10:00Z' },
    { statusId: 1, state: 'in_progress', createdAt: '2026-11-01T00:00:00Z' },
    { statusId: 2, state: 'success', createdAt: '2026-11-01T00:05:00Z' },
  ];
  assert.equal(firstSuccess(statuses, UNTIL).statusId, 2);
  assert.equal(firstSuccess([{ statusId: 9, state: 'success', createdAt: '2026-11-02T00:00:00Z' }], UNTIL), null);
  assert.equal(firstSuccess([{ statusId: 9, state: 'failure', createdAt: '2026-11-01T00:00:00Z' }], UNTIL), null);
});

test('runIdFromLogUrl reads an Actions run id and nothing else', () => {
  assert.equal(runIdFromLogUrl('https://github.com/o/r/actions/runs/123/job/456'), 123);
  assert.equal(runIdFromLogUrl('https://github.com/o/r/actions/runs/123'), 123);
  assert.equal(runIdFromLogUrl(null), null);
  assert.equal(runIdFromLogUrl('https://example.com/123'), null);
});

const dep = (deploymentId, sha, createdAt, successAt, runId = null) => ({
  deploymentId, sha, createdAt,
  statuses: successAt ? [{ statusId: deploymentId * 10, state: 'success', createdAt: successAt, logUrl: runId ? `https://github.com/o/r/actions/runs/${runId}/job/1` : null }] : [{ statusId: deploymentId * 10, state: 'failure', createdAt: createdAt, logUrl: null }],
});

test('liveFor: a merge whose own deployment failed is live when a later deployment containing it succeeds', () => {
  const byId = new Map([dep(1, 'a'.repeat(40), '2026-11-01T00:10:00Z', null), dep(2, 'b'.repeat(40), '2026-11-01T00:20:00Z', '2026-11-01T00:30:00Z')].map(d => [d.deploymentId, d]));
  const row = { prNumber: 7, mergedAt: '2026-11-01T00:00:00Z', mergeSha: 'a'.repeat(40), containedBy: [1, 2] };
  const live = liveFor(row, byId, UNTIL);
  assert.equal(live.deploymentId, 2);
  assert.equal(live.exactSha, false);
});

test('liveFor: a deployment that does not contain the merge never counts, however close in time', () => {
  const byId = new Map([dep(1, 'c'.repeat(40), '2026-10-31T23:58:00Z', '2026-11-01T00:01:00Z')].map(d => [d.deploymentId, d]));
  const row = { prNumber: 7, mergedAt: '2026-11-01T00:00:00Z', mergeSha: 'a'.repeat(40), containedBy: [] };
  assert.equal(liveFor(row, byId, UNTIL), null);
});

test('liveFor: refuses a containing deployment that went live before the merge, and an unknown deployment id', () => {
  const byId = new Map([dep(1, 'a'.repeat(40), '2026-10-31T00:00:00Z', '2026-10-31T00:10:00Z')].map(d => [d.deploymentId, d]));
  assert.throws(() => liveFor({ prNumber: 7, mergedAt: '2026-11-01T00:00:00Z', mergeSha: 'a'.repeat(40), containedBy: [1] }, byId, UNTIL), /went live before it merged/);
  assert.throws(() => liveFor({ prNumber: 7, mergedAt: '2026-11-01T00:00:00Z', mergeSha: 'a'.repeat(40), containedBy: [99] }, byId, UNTIL), /not in deployments.json/);
});

test('liveFor: a success after observeUntil is not live', () => {
  const byId = new Map([dep(1, 'a'.repeat(40), '2026-11-01T23:59:00Z', '2026-11-02T00:00:01Z')].map(d => [d.deploymentId, d]));
  assert.equal(liveFor({ prNumber: 7, mergedAt: '2026-11-01T23:50:00Z', mergeSha: 'a'.repeat(40), containedBy: [1] }, byId, UNTIL), null);
});

test('stagesFor: stages only from the run that made the merge commit\'s own deployment, by the events recorded', () => {
  const sha = 'a'.repeat(40);
  const runsById = new Map([[50, { runId: 50, headSha: sha, createdAt: '2026-11-01T00:00:03Z' }]]);
  const live = { deploymentCreatedAt: '2026-11-01T00:14:00Z', successAt: '2026-11-01T00:14:30Z', runId: 50, exactSha: true };
  assert.deepEqual(stagesFor({ mergedAt: '2026-11-01T00:00:00Z', mergeSha: sha }, live, runsById), { mergeToRunCreated: 3, runCreatedToDeploymentCreated: 837, deploymentCreatedToSuccess: 30 });
  const none = { mergeToRunCreated: null, runCreatedToDeploymentCreated: null, deploymentCreatedToSuccess: null };
  assert.deepEqual(stagesFor({ mergedAt: '2026-11-01T00:00:00Z', mergeSha: sha }, { ...live, exactSha: false }, runsById), none);
  assert.deepEqual(stagesFor({ mergedAt: '2026-11-01T00:00:00Z', mergeSha: sha }, { ...live, runId: null }, runsById), none);
  assert.deepEqual(stagesFor({ mergedAt: '2026-11-01T00:00:00Z', mergeSha: 'b'.repeat(40) }, live, runsById), none);
});

test('latencyVerdict: the three fixed bands', () => {
  const band = { fasterBelowSec: 510, slowerAboveSec: 1530 };
  assert.equal(latencyVerdict(null, band), 'not measurable');
  assert.equal(latencyVerdict(300, band), 'faster than the stated ~17 minutes');
  assert.equal(latencyVerdict(884, band), 'matches the stated ~17 minutes');
  assert.equal(latencyVerdict(510, band), 'matches the stated ~17 minutes');
  assert.equal(latencyVerdict(1530, band), 'matches the stated ~17 minutes');
  assert.equal(latencyVerdict(1800, band), 'slower than the stated ~17 minutes');
});

const run = (runId, conclusion = 'success', runAttempt = 1) => ({ runId, event: 'push', headSha: String(runId).padStart(40, '0'), createdAt: '2026-11-01T00:00:00Z', conclusion, runAttempt });
const job = (jobId, runAttempt, shard, conclusion, elapsedSec) => ({
  jobId, runAttempt, name: `test (shard ${shard} of 3)`, conclusion,
  startedAt: '2026-11-01T00:00:00Z', completedAt: new Date(Date.parse('2026-11-01T00:00:00Z') + elapsedSec * 1000).toISOString(),
});

test('cancelEvidence: a shard-1 job stopped at the cap counts; one cancelled early is kept apart; any attempt is read', () => {
  const runs = [run(1, 'success', 2), run(2, 'cancelled'), run(3, 'failure'), run(4)];
  const runJobs = [
    { runId: 1, jobs: [job(11, 1, 1, 'cancelled', 721), job(12, 2, 1, 'success', 500)] },
    { runId: 2, jobs: [job(21, 1, 1, 'cancelled', 120)] },
    { runId: 3, jobs: [job(31, 1, 2, 'cancelled', 730), job(32, 1, 1, 'failure', 300)] },
  ];
  const c = cancelEvidence(runs, runJobs, rule);
  assert.deepEqual(c.shard1AtCap.map(r => r.runId), [1]);
  assert.equal(c.shard1AtCap[0].finalConclusion, 'success');
  assert.deepEqual(c.shard1AtCap[0].stoppedAttempts, [1]);
  assert.deepEqual(c.shard1BeforeCap.map(r => r.runId), [2]);
  assert.deepEqual(c.anyShardAtCap.map(r => r.runId), [1, 3]);
  assert.deepEqual(c.endedCancelledNotAtCap.map(r => r.runId), [2]);
});

test('cancelEvidence: refuses evidence outside the window, a repeated run, an unread candidate and an attempt the run never had', () => {
  const runs = [run(100), run(101, 'cancelled')];
  assert.throws(() => cancelEvidence(runs, [{ runId: 101, jobs: [] }, { runId: 1, jobs: [job(1, 1, 1, 'cancelled', 721)] }], rule), /not one of the window's runs/);
  assert.throws(() => cancelEvidence(runs, [{ runId: 101, jobs: [] }, { runId: 101, jobs: [] }], rule), /twice/);
  assert.throws(() => cancelEvidence(runs, [], rule), /jobs were not read/);
  assert.throws(() => cancelEvidence(runs, [{ runId: 101, jobs: [job(1, 2, 1, 'cancelled', 721)] }], rule), /names attempt 2/);
});

test('cancelEvidence: the limit is the full 12 minutes, or a timed_out conclusion at any length', () => {
  const runs = [run(1, 'cancelled'), run(2, 'cancelled'), run(3, 'failure')];
  const runJobs = [
    { runId: 1, jobs: [job(11, 1, 1, 'cancelled', 716)] },
    { runId: 2, jobs: [job(21, 1, 1, 'cancelled', 720)] },
    { runId: 3, jobs: [job(31, 1, 1, 'timed_out', 300)] },
  ];
  const c = cancelEvidence(runs, runJobs, rule);
  assert.deepEqual(c.shard1BeforeCap.map(r => r.runId), [1]);
  assert.deepEqual(c.shard1AtCap.map(r => r.runId), [2, 3]);
});

test('cancelEvidence: a stopped job with an unreadable or reversed start and end time stops the analysis', () => {
  const runs = [run(1, 'cancelled')];
  const garbage = { ...job(11, 1, 1, 'cancelled', 721), startedAt: 'garbage' };
  assert.throws(() => cancelEvidence(runs, [{ runId: 1, jobs: [garbage] }], rule), /no readable, ordered start and end time/);
  const reversed = job(12, 1, 1, 'cancelled', -30);
  assert.throws(() => cancelEvidence(runs, [{ runId: 1, jobs: [reversed] }], rule), /no readable, ordered start and end time/);
  const missing = { ...job(13, 1, 1, 'cancelled', 721), completedAt: null };
  assert.throws(() => cancelEvidence(runs, [{ runId: 1, jobs: [missing] }], rule), /no readable, ordered start and end time/);
});

test('cancelEvidence: every attempt of a read run has job evidence; only a single-attempt run cancelled before any job may have none', () => {
  // A run attempted twice whose first attempt's jobs are missing would silently drop a stop at the limit.
  const runs = [run(1, 'success', 2), run(2, 'cancelled'), run(3, 'failure')];
  assert.throws(() => cancelEvidence(runs, [{ runId: 1, jobs: [job(12, 2, 1, 'success', 500)] }, { runId: 2, jobs: [] }, { runId: 3, jobs: [job(31, 1, 1, 'failure', 300)] }], rule), /run 1: attempt 1 has no jobs/);
  // A failed run cannot have failed with no job at all.
  assert.throws(() => cancelEvidence(runs, [{ runId: 1, jobs: [job(11, 1, 1, 'success', 500), job(12, 2, 1, 'success', 500)] }, { runId: 2, jobs: [] }, { runId: 3, jobs: [] }], rule), /run 3: attempt 1 has no jobs/);
  // A single-attempt run cancelled before any job was created is allowed, and counted as ended cancelled.
  const c = cancelEvidence(runs, [{ runId: 1, jobs: [job(11, 1, 1, 'success', 500), job(12, 2, 1, 'success', 500)] }, { runId: 2, jobs: [] }, { runId: 3, jobs: [job(31, 1, 1, 'failure', 300)] }], rule);
  assert.deepEqual(c.endedCancelledNotAtCap.map(r => r.runId), [2]);
});

test('liveFor: a deployment without a status list stops the analysis instead of counting as not live', () => {
  const byId = new Map([[1, { deploymentId: 1, sha: 'a'.repeat(40), createdAt: '2026-11-01T00:10:00Z' }]]);
  assert.throws(() => liveFor({ prNumber: 7, mergedAt: '2026-11-01T00:00:00Z', mergeSha: 'a'.repeat(40), containedBy: [1] }, byId, UNTIL), /deployment 1 has no status list/);
});

const prereg = {
  experiment: { id: 'EXP 025 (test)' },
  window: { from: '2026-11-01T00:00:00Z', to: '2026-11-01T12:00:00Z', observeUntil: '2026-11-02T00:00:00Z' },
  metric: { cancelRate: rule },
  decision: { latencyBand: { fasterBelowSec: 510, slowerAboveSec: 1530 }, shard1Share: { belowShare: 0.05 } },
  sha256: 'test',
};

test('analyse(): end to end over a small synthetic capture', () => {
  const s = n => String(n).repeat(40).slice(0, 40);
  const merges = [
    { prNumber: 1, mergedAt: '2026-11-01T01:00:00Z', baseRef: 'main', mergeSha: s(1), onMain: true, containedBy: [1, 2] },
    { prNumber: 2, mergedAt: '2026-11-01T01:05:00Z', baseRef: 'main', mergeSha: s(2), onMain: true, containedBy: [2] },
    { prNumber: 3, mergedAt: '2026-11-01T02:00:00Z', baseRef: 'main', mergeSha: s(3), onMain: true, containedBy: [] },
    { prNumber: 4, mergedAt: '2026-11-01T03:00:00Z', baseRef: 'main', mergeSha: s(4), onMain: false, containedBy: [] },
  ];
  const runs = [
    { ...run(10), headSha: s(1), createdAt: '2026-11-01T01:00:03Z' },
    { ...run(11, 'cancelled'), headSha: s(2), createdAt: '2026-11-01T01:05:03Z' },
    ...Array.from({ length: 38 }, (_, i) => run(200 + i)),
  ];
  const runJobs = [{ runId: 11, jobs: [job(1, 1, 1, 'cancelled', 725)] }];
  const deployments = [dep(1, s(1), '2026-11-01T01:14:00Z', '2026-11-01T01:14:30Z', 10), dep(2, s(9), '2026-11-01T01:40:00Z', '2026-11-01T01:40:20Z')];
  const r = analyse({ merges, runs, runJobs, deployments }, prereg);
  assert.equal(r.merges.total, 4);
  assert.equal(r.merges.onMain, 3);
  assert.deepEqual(r.merges.notOnMainPrNumbers, [4]);
  assert.equal(r.merges.live, 2);
  assert.equal(r.merges.liveByOwnCommit, 1);
  assert.deepEqual(r.merges.liveByLaterCommitPrNumbers, [2]);
  assert.deepEqual(r.merges.notLiveByObserveUntilPrNumbers, [3]);
  assert.equal(r.mergeToLive.n, 2);
  assert.equal(r.mergeToLive.minSec, 870);
  assert.equal(r.mergeToLive.maxSec, 2120);
  assert.equal(r.stagesOwnCommit.n, 1);
  assert.equal(r.stagesOwnCommit.deploymentCreatedToSuccess.medianSec, 30);
  assert.deepEqual(r.slowest, { prNumber: 2, mergeToLiveSec: 2120, liveByOwnCommit: false });
  assert.equal(r.cancelRate.totalRuns, 40);
  assert.equal(r.cancelRate.shard1StoppedAtCap, 1);
  assert.equal(r.cancelRate.shard1Share, 0.025);
  assert.equal(r.cancelRate.verdict, 'a minor, recurring tail cost');
});

test('analyse(): a merge into another branch is left out even when its commit later reached main', () => {
  const s = n => String(n).repeat(40).slice(0, 40);
  const merges = [
    { prNumber: 1, mergedAt: '2026-11-01T01:00:00Z', baseRef: 'main', mergeSha: s(1), onMain: true, containedBy: [1] },
    { prNumber: 2, mergedAt: '2026-11-01T01:05:00Z', baseRef: 'feature', mergeSha: s(2), onMain: true, containedBy: [1] },
  ];
  const deployments = [dep(1, s(1), '2026-11-01T01:14:00Z', '2026-11-01T01:14:30Z')];
  const r = analyse({ merges, runs: [run(10)], runJobs: [], deployments }, prereg);
  assert.equal(r.merges.onMain, 1);
  assert.deepEqual(r.merges.notOnMainPrNumbers, [2]);
  assert.equal(r.mergeToLive.n, 1);
});

test('analyse(): every merge, run and deployment must fall in its window', () => {
  const s = n => String(n).repeat(40).slice(0, 40);
  const merge = { prNumber: 1, mergedAt: '2026-11-01T01:00:00Z', baseRef: 'main', mergeSha: s(1), onMain: true, containedBy: [1] };
  const deployment = dep(1, s(1), '2026-11-01T01:14:00Z', '2026-11-01T01:14:30Z');
  const ok = { merges: [merge], runs: [run(10)], runJobs: [], deployments: [deployment] };
  assert.equal(analyse(ok, prereg).merges.live, 1);
  assert.throws(() => analyse({ ...ok, merges: [{ ...merge, mergedAt: '2026-11-01T12:00:00Z' }] }, prereg), /PR 1 merged at 2026-11-01T12:00:00Z, outside the window/);
  assert.throws(() => analyse({ ...ok, runs: [{ ...run(10), createdAt: '2026-11-01T12:00:00Z' }] }, prereg), /run 10 was created at 2026-11-01T12:00:00Z, outside the window/);
  assert.throws(() => analyse({ ...ok, runs: [{ ...run(10), createdAt: 'garbage' }] }, prereg), /run 10 was created at garbage, outside the window/);
  assert.throws(() => analyse({ ...ok, deployments: [{ ...deployment, createdAt: '2026-11-02T00:00:00Z' }] }, prereg), /deployment 1 was created at 2026-11-02T00:00:00Z, outside the observation period/);
});

test('analyse(): the share rule is "5% or more is material"', () => {
  const runs = [run(1, 'cancelled'), run(2, 'cancelled'), ...Array.from({ length: 38 }, (_, i) => run(100 + i))];
  const runJobs = [{ runId: 1, jobs: [job(1, 1, 1, 'cancelled', 721)] }, { runId: 2, jobs: [job(2, 1, 1, 'cancelled', 721)] }];
  const r = analyse({ merges: [], runs, runJobs, deployments: [] }, prereg);
  assert.equal(r.cancelRate.shard1Share, 0.05);
  assert.equal(r.cancelRate.verdict, 'a material share of runs, worth fixing');
});

test('loadCapture: a missing capture file stops the analysis instead of scoring an empty list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'exp025-'));
  try {
    for (const name of CAPTURE_FILES.slice(1)) writeFileSync(join(dir, name), '[]');
    assert.throws(() => loadCapture(dir), /merges.json is missing/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('capture helpers: Link-header paging and the half-open window', () => {
  assert.equal(nextLink('<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"'), 'https://api.github.com/x?page=2');
  assert.equal(nextLink('<https://api.github.com/x?page=1>; rel="prev"'), null);
  assert.equal(nextLink(null), null);
  const from = Date.parse('2026-11-01T00:00:00Z'), to = Date.parse('2026-11-02T00:00:00Z');
  assert.equal(within('2026-11-01T00:00:00Z', from, to), true);
  assert.equal(within('2026-11-02T00:00:00Z', from, to), false);
  assert.equal(within(null, from, to), false);
});

test('capture helpers: only the GitHub API origin is ever read, whatever a next-page link says', () => {
  const ok = 'https://api.github.com/repositories/1/pulls?state=closed&page=2';
  assert.equal(requireApiUrl(ok), ok);
  assert.throws(() => requireApiUrl('http://127.0.0.1:8080/steal'), /only https:\/\/api.github.com is read/);
  assert.throws(() => requireApiUrl('https://api.github.com.evil.example/x'), /only/);
  assert.throws(() => requireApiUrl('http://api.github.com/x'), /only/);
  assert.throws(() => requireApiUrl('not a url'), /only/);
});

test('capture: a redirect is refused, never followed, so no request (and no token) reaches the origin it points to', async () => {
  const { createServer } = await import('node:http');
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
  const seen = [];
  const other = createServer((req, res) => { seen.push(req.headers.authorization ?? null); res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]'); });
  const otherOrigin = await listen(other);
  let status = 302;
  const first = createServer((req, res) => { res.writeHead(status, { location: `${otherOrigin}/elsewhere` }); res.end(); });
  const firstOrigin = await listen(first);
  try {
    for (status of [301, 302, 303, 307, 308]) {
      await assert.rejects(apiGet(`${firstOrigin}/repos/x/pulls`, { authorization: 'Bearer test-only' }), err => {
        assert.match(err.message, new RegExp(`refusing a redirect .*HTTP ${status}`));
        assert.ok(!err.retryable, 'a refused redirect is final, not retried');
        return true;
      });
    }
    assert.deepEqual(seen, [], 'the redirect target received no request');
  } finally {
    for (const s of [first, other]) { s.closeAllConnections(); s.close(); }
  }
});

test('capture: every network read in this experiment goes through apiGet, which never follows a redirect', () => {
  const sources = readdirSync(HERE).filter(f => f.endsWith('.mjs') && !f.endsWith('.test.mjs'));
  const calls = sources.flatMap(f => [...readFileSync(join(HERE, f), 'utf8').matchAll(/\bfetch\s*\(|node:https?\b|\bundici\b/g)].map(m => `${f}: ${m[0]}`));
  assert.deepEqual(calls, ['capture.mjs: fetch('], 'one fetch call, the one inside apiGet');
  assert.match(readFileSync(join(HERE, 'capture.mjs'), 'utf8'), /fetch\(url, \{ headers, redirect: 'manual' \}\)/);
});

test('the site copies are the experiment record and its results, byte for byte', () => {
  const read = p => readFileSync(join(HERE, p));
  assert.ok(read('protocol.json').equals(read('../../site/data/publish-latency/protocol.json')));
  assert.ok(read('results.json').equals(read('../../site/data/publish-latency/report.json')));
});

test('protocol.json pins the capture and analysis scripts by their current sha256', async () => {
  const { createHash } = await import('node:crypto');
  const protocol = JSON.parse(readFileSync(join(HERE, 'protocol.json'), 'utf8'));
  const sum = p => createHash('sha256').update(readFileSync(join(HERE, p))).digest('hex');
  assert.equal(protocol.dataSource.capture.sha256, sum('capture.mjs'));
  assert.equal(protocol.analysis.sha256, sum('analyse.mjs'));
});

test('analyse.mjs --check recomputes results.json from the committed capture files', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [join(HERE, 'analyse.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
});
