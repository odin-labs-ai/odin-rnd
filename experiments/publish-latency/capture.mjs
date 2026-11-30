// EXP 025 capture — the one counted pull over the window in protocol.json, from the PUBLIC GitHub
// API only. Not pre-registered (see protocol.json's experiment.note): this script, its window and
// the results were written and committed together, after this ran once.
// Writes raw rows to capture/*.json. analyse.mjs reads only those committed files; this script makes
// no claim about reproducing identical numbers on a later re-run (GitHub's own data can be pruned or
// the window can simply be in the past), but it is the single real pass this record reports.
//
//   node experiments/publish-latency/capture.mjs            run the real pull, write capture/*.json
//
// Requires an authenticated `gh` CLI (no token is embedded here; this is public data).
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = 'odin-labs-ai/odin-rnd';
const prereg = JSON.parse(readFileSync(join(HERE, 'protocol.json'), 'utf8'));
const FROM = Date.parse(prereg.window.from);
const TO = Date.parse(prereg.window.to);

function gh(args) {
  return JSON.parse(execFileSync('gh', args, { maxBuffer: 1024 * 1024 * 128, encoding: 'utf8' }));
}
/** A paginated list endpoint, streamed as one JSON value per line via --jq, so multi-page output never
 *  has to be parsed as a single concatenated JSON document. */
function ghJsonl(endpoint, jqArrayExpr) {
  const out = execFileSync('gh', ['api', endpoint, '--paginate', '--jq', jqArrayExpr], { maxBuffer: 1024 * 1024 * 128, encoding: 'utf8' });
  return out.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
}

function inWindow(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= FROM && t < TO;
}

console.error('EXP 025 capture: fetching merged PRs…');
const mergedAll = gh(['pr', 'list', '-R', REPO, '--state', 'merged', '--json', 'number,mergedAt,mergeCommit,title', '--limit', '500']);
const merged = mergedAll.filter(p => p.mergedAt && inWindow(p.mergedAt));
console.error(`  ${merged.length} PRs merged in window (of ${mergedAll.length} fetched)`);

console.error('EXP 025 capture: fetching publish.yml runs (paginated, with run_attempt)…');
const allWorkflowRuns = ghJsonl(
  `repos/${REPO}/actions/workflows/publish.yml/runs?per_page=100`,
  '.workflow_runs[] | {id, head_sha, created_at, updated_at, status, conclusion, event, run_attempt}'
);
const runs = allWorkflowRuns
  .filter(r => inWindow(r.created_at))
  .map(r => ({ databaseId: r.id, headSha: r.head_sha, createdAt: r.created_at, updatedAt: r.updated_at, status: r.status, conclusion: r.conclusion, event: r.event, runAttempt: r.run_attempt }));
console.error(`  ${runs.length} publish.yml runs created in window (of ${allWorkflowRuns.length} fetched across all time)`);

const pushRuns = runs.filter(r => r.event === 'push');
console.error(`EXP 025 capture: ${pushRuns.length} are push-triggered (the real publish runs, not PR-check runs)`);

console.error('EXP 025 capture: classifying cancel candidates (direct + rerun-then-succeeded)…');
const shard1Cancels = [];
const cancelCandidates = runs.filter(r => r.conclusion === 'cancelled' || (r.runAttempt ?? 1) > 1);
for (const r of cancelCandidates) {
  // Check attempt 1 specifically — a later successful rerun hides an attempt-1 shard timeout from `conclusion`.
  try {
    const jobs = gh(['api', `repos/${REPO}/actions/runs/${r.databaseId}/attempts/1/jobs`]);
    const shardJob = (jobs.jobs || []).find(j => /shard 1/i.test(j.name));
    if (shardJob && (shardJob.conclusion === 'cancelled' || shardJob.conclusion === 'timed_out')) {
      shard1Cancels.push({
        runId: r.databaseId, headSha: r.headSha, event: r.event, attempts: r.runAttempt ?? 1,
        jobName: shardJob.name, jobStartedAt: shardJob.started_at, jobCompletedAt: shardJob.completed_at,
        runConclusionLatestAttempt: r.conclusion,
      });
    }
  } catch (e) {
    console.error(`  WARN: could not read jobs for run ${r.databaseId}: ${e.message}`);
  }
}
console.error(`  ${shard1Cancels.length} confirmed shard-1-cap cancels (attempt 1, job-level confirmed)`);
const otherCancelled = runs.filter(r => r.conclusion === 'cancelled' && !shard1Cancels.some(s => s.runId === r.databaseId));

console.error('EXP 025 capture: fetching GitHub Pages deployments…');
let deployments = [];
try {
  deployments = ghJsonl(`repos/${REPO}/deployments?environment=github-pages&per_page=100`, '.[] | {id, sha, created_at}');
} catch (e) {
  console.error(`  WARN: deployments list failed: ${e.message}`);
}
console.error(`  ${deployments.length} github-pages deployments on record`);
const deployLive = new Map(); // sha -> earliest success status createdAt
for (const d of deployments) {
  if (!d.sha) continue;
  try {
    const statuses = gh(['api', `repos/${REPO}/deployments/${d.id}/statuses?per_page=10`]);
    const success = (statuses || []).find(s => s.state === 'success');
    if (success) {
      const existing = deployLive.get(d.sha);
      if (!existing || Date.parse(success.created_at) < Date.parse(existing)) deployLive.set(d.sha, success.created_at);
    }
  } catch { /* some deployments may be unreadable; leave unmatched, reported below */ }
}
console.error(`  ${deployLive.size} distinct shas with a successful github-pages deployment status`);

function nearestRun(mergeSha, mergedAt) {
  const bySha = pushRuns.find(r => r.headSha === mergeSha);
  if (bySha) return bySha;
  const t = Date.parse(mergedAt);
  let best = null, bestDelta = Infinity;
  for (const r of pushRuns) {
    const d = Math.abs(Date.parse(r.createdAt) - t);
    if (d < bestDelta && d < 5 * 60_000) { best = r; bestDelta = d; }
  }
  return best;
}

const rows = merged.map(p => {
  const sha = p.mergeCommit?.oid ?? null;
  const run = sha ? nearestRun(sha, p.mergedAt) : null;
  const live = run ? deployLive.get(run.headSha) ?? null : null;
  return {
    prNumber: p.number,
    mergedAt: p.mergedAt,
    mergeSha: sha,
    matchedRunId: run?.databaseId ?? null,
    matchedBy: run ? (run.headSha === sha ? 'sha' : 'nearest-time') : null,
    runCreatedAt: run?.createdAt ?? null,
    runUpdatedAt: run?.updatedAt ?? null,
    runConclusion: run?.conclusion ?? null,
    pageLiveAt: live,
  };
});

mkdirSync(join(HERE, 'capture'), { recursive: true });
writeFileSync(join(HERE, 'capture', 'merge-publish-rows.json'), JSON.stringify(rows, null, 2) + '\n');
writeFileSync(join(HERE, 'capture', 'all-publish-runs.json'), JSON.stringify(runs, null, 2) + '\n');
writeFileSync(join(HERE, 'capture', 'shard1-cancels.json'), JSON.stringify(shard1Cancels, null, 2) + '\n');
writeFileSync(join(HERE, 'capture', 'other-cancelled-runs.json'), JSON.stringify(otherCancelled, null, 2) + '\n');
console.error(`EXP 025 capture: wrote ${rows.length} merge rows, ${runs.length} run rows, ${shard1Cancels.length} shard-1 cancels, ${otherCancelled.length} other-cancelled runs.`);
