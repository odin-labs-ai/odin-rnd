// EXP 025 analysis: the scoring logic for experiments/publish-latency/protocol.json (not pre-registered; see
// protocol.json's experiment.note).
//
//   node experiments/publish-latency/analyse.mjs           read capture/*.json, write results.json
//   node experiments/publish-latency/analyse.mjs --check   recompute and exit 1 unless it equals results.json
//
// Inputs, all written once by capture.mjs and committed: capture/merges.json, capture/runs.json,
// capture/run-jobs.json, capture/deployments.json and capture/capture-meta.json. Besides protocol.json nothing else
// is read: no network, no clock. Every input must exist and parse, and the inputs must agree with each other; any
// gap stops the analysis instead of being scored as an empty or negative result.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const CAPTURE_FILES = ['merges.json', 'runs.json', 'run-jobs.json', 'deployments.json', 'capture-meta.json'];
const round = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const seconds = (later, earlier) => (Date.parse(later) - Date.parse(earlier)) / 1000;

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function mean(xs) { return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; }
/** Nearest-rank percentile. */
export function percentile(xs, p) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1);
  return s[Math.max(0, idx)];
}
export function stats(xs) {
  if (!xs.length) return { n: 0, medianSec: null, meanSec: null, minSec: null, maxSec: null, p90Sec: null };
  return { n: xs.length, medianSec: round(median(xs)), meanSec: round(mean(xs)), minSec: round(Math.min(...xs)), maxSec: round(Math.max(...xs)), p90Sec: round(percentile(xs, 90)) };
}

/** The earliest 'success' status before `untilMs`, over every status of one deployment; null when there is none. */
export function firstSuccess(statuses, untilMs) {
  let best = null;
  for (const s of statuses) {
    if (s.state !== 'success') continue;
    const t = Date.parse(s.createdAt);
    if (!Number.isFinite(t)) throw new Error(`deployment status ${s.statusId} has no readable time`);
    if (t >= untilMs) continue;
    if (!best || t < Date.parse(best.createdAt) || (t === Date.parse(best.createdAt) && s.statusId < best.statusId)) best = s;
  }
  return best;
}

/** The run id an Actions deployment status links to in its log URL, or null. */
export function runIdFromLogUrl(url) {
  const m = /\/actions\/runs\/(\d+)(?:\/|$)/.exec(url ?? '');
  return m ? Number(m[1]) : null;
}

/** When one merge first went live: the earliest first-success, before `untilMs`, over every github-pages deployment
 *  whose commit contains the merge commit. Null when none did. */
export function liveFor(row, deploymentsById, untilMs) {
  let best = null;
  for (const id of row.containedBy) {
    const d = deploymentsById.get(id);
    if (!d) throw new Error(`PR ${row.prNumber}: deployment ${id} is not in deployments.json`);
    if (!Array.isArray(d.statuses)) throw new Error(`deployment ${id} has no status list`);
    const ok = firstSuccess(d.statuses, untilMs);
    if (!ok) continue;
    if (Date.parse(ok.createdAt) < Date.parse(row.mergedAt)) throw new Error(`PR ${row.prNumber}: deployment ${id} contains the merge but went live before it merged`);
    if (!best || Date.parse(ok.createdAt) < Date.parse(best.successAt) || (ok.createdAt === best.successAt && d.deploymentId < best.deploymentId)) {
      best = { deploymentId: d.deploymentId, sha: d.sha, deploymentCreatedAt: d.createdAt, successAt: ok.createdAt, statusId: ok.statusId, runId: runIdFromLogUrl(ok.logUrl), exactSha: d.sha === row.mergeSha };
    }
  }
  return best;
}

/** The stages of one live merge, by the events actually recorded. Only for a merge first published by a deployment of
 *  its own merge commit whose run is in the window's run list; otherwise every stage is null. */
export function stagesFor(row, live, runsById) {
  const none = { mergeToRunCreated: null, runCreatedToDeploymentCreated: null, deploymentCreatedToSuccess: null };
  if (!live || !live.exactSha || live.runId === null) return none;
  const run = runsById.get(live.runId);
  if (!run || run.headSha !== row.mergeSha) return none;
  return {
    mergeToRunCreated: seconds(run.createdAt, row.mergedAt),
    runCreatedToDeploymentCreated: seconds(live.deploymentCreatedAt, run.createdAt),
    deploymentCreatedToSuccess: seconds(live.successAt, live.deploymentCreatedAt),
  };
}

export function latencyVerdict(medianTotalSec, band) {
  if (medianTotalSec === null) return 'not measurable';
  if (medianTotalSec < band.fasterBelowSec) return 'faster than the stated ~17 minutes';
  if (medianTotalSec > band.slowerAboveSec) return 'slower than the stated ~17 minutes';
  return 'matches the stated ~17 minutes';
}

const SHARD = /^test \(shard (\d+) of (\d+)\)$/;
const STOPPED = new Set(['cancelled', 'timed_out']);

/** Classifies every test-shard job of every run that was read. Refuses job evidence for a run that is not one of the
 *  window's runs, the same run twice, a run that should have been read and was not, an attempt the run never had, or
 *  an attempt with no job at all. The one run allowed no jobs is a single-attempt run that ended cancelled: it was
 *  cancelled before any job was created. */
export function cancelEvidence(runs, runJobs, rule) {
  const runsById = new Map(runs.map(r => [r.runId, r]));
  if (runsById.size !== runs.length) throw new Error('runs.json repeats a run id');
  const seen = new Set();
  for (const entry of runJobs) {
    if (!runsById.has(entry.runId)) throw new Error(`run-jobs.json has run ${entry.runId}, which is not one of the window's runs`);
    if (seen.has(entry.runId)) throw new Error(`run-jobs.json has run ${entry.runId} twice`);
    seen.add(entry.runId);
    if (!Array.isArray(entry.jobs)) throw new Error(`run-jobs.json run ${entry.runId} has no job list`);
    const run = runsById.get(entry.runId);
    for (const j of entry.jobs) if (!(j.runAttempt >= 1 && j.runAttempt <= run.runAttempt)) throw new Error(`run ${entry.runId}: job ${j.jobId} names attempt ${j.runAttempt}, but the run had ${run.runAttempt}`);
    const cancelledBeforeAnyJob = entry.jobs.length === 0 && run.runAttempt === 1 && run.conclusion === 'cancelled';
    if (!cancelledBeforeAnyJob) {
      const attempts = new Set(entry.jobs.map(j => j.runAttempt));
      for (let a = 1; a <= run.runAttempt; a++) if (!attempts.has(a)) throw new Error(`run ${entry.runId}: attempt ${a} has no jobs`);
    }
  }
  for (const r of runs) {
    if (!r.conclusion) throw new Error(`run ${r.runId} has no conclusion`);
    if ((r.conclusion !== 'success' || r.runAttempt > 1) && !seen.has(r.runId)) throw new Error(`run ${r.runId} did not succeed on its first attempt, but its jobs were not read`);
  }
  // A stop counts at the limit when the job ran for the whole limit or GitHub reports it timed out; any other stop is
  // counted apart, as before the limit.
  const limit = rule.capSec;
  const shardJobs = [];
  for (const entry of runJobs) {
    for (const j of entry.jobs) {
      const m = SHARD.exec(j.name ?? '');
      if (!m) continue;
      const stopped = STOPPED.has(j.conclusion);
      const elapsedSec = j.startedAt && j.completedAt ? seconds(j.completedAt, j.startedAt) : null;
      if (stopped && !(Number.isFinite(elapsedSec) && elapsedSec >= 0)) throw new Error(`run ${entry.runId}: stopped job ${j.jobId} has no readable, ordered start and end time`);
      const atCap = stopped && (j.conclusion === 'timed_out' || elapsedSec >= limit);
      shardJobs.push({ runId: entry.runId, runAttempt: j.runAttempt, jobId: j.jobId, shard: Number(m[1]), conclusion: j.conclusion, elapsedSec, atCap, beforeCap: stopped && !atCap });
    }
  }
  const byRun = pred => {
    const ids = [...new Set(shardJobs.filter(pred).map(j => j.runId))].sort((a, b) => a - b);
    return ids.map(runId => {
      const run = runsById.get(runId);
      const jobs = shardJobs.filter(j => j.runId === runId && pred(j));
      return { runId, event: run.event, headSha: run.headSha.slice(0, 12), attempts: run.runAttempt, finalConclusion: run.conclusion, stoppedAttempts: jobs.map(j => j.runAttempt), elapsedSec: jobs.map(j => j.elapsedSec) };
    });
  };
  const shard1AtCap = byRun(j => j.shard === 1 && j.atCap);
  const shard1BeforeCap = byRun(j => j.shard === 1 && j.beforeCap);
  const anyShardAtCap = byRun(j => j.atCap);
  const capRunIds = new Set(anyShardAtCap.map(r => r.runId));
  const endedCancelled = runs.filter(r => r.conclusion === 'cancelled');
  return {
    runsRead: runJobs.length,
    shard1AtCap,
    shard1BeforeCap,
    anyShardAtCap,
    endedCancelledNotAtCap: endedCancelled.filter(r => !capRunIds.has(r.runId)).map(r => ({ runId: r.runId, event: r.event, attempts: r.runAttempt })),
    endedCancelled: endedCancelled.length,
  };
}

export function analyse(capture, prereg) {
  const { merges, runs, runJobs, deployments } = capture;
  for (const [name, value] of Object.entries({ merges, runs, runJobs, deployments })) if (!Array.isArray(value)) throw new Error(`capture ${name} is not a list`);
  const untilMs = Date.parse(prereg.window.observeUntil);
  if (!Number.isFinite(untilMs)) throw new Error('protocol.json window.observeUntil is missing');
  const fromMs = Date.parse(prereg.window.from), toMs = Date.parse(prereg.window.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) throw new Error('protocol.json window.from or window.to is missing');
  const inRange = (iso, lo, hi) => { const t = Date.parse(iso); return Number.isFinite(t) && t >= lo && t < hi; };
  for (const r of merges) if (!inRange(r.mergedAt, fromMs, toMs)) throw new Error(`PR ${r.prNumber} merged at ${r.mergedAt}, outside the window`);
  for (const r of runs) if (!inRange(r.createdAt, fromMs, toMs)) throw new Error(`run ${r.runId} was created at ${r.createdAt}, outside the window`);
  for (const d of deployments) if (!inRange(d.createdAt, fromMs, untilMs)) throw new Error(`deployment ${d.deploymentId} was created at ${d.createdAt}, outside the observation period`);
  const deploymentsById = new Map(deployments.map(d => [d.deploymentId, d]));
  if (deploymentsById.size !== deployments.length) throw new Error('deployments.json repeats a deployment id');
  const runsById = new Map(runs.map(r => [r.runId, r]));
  const prs = merges.map(r => r.prNumber);
  if (new Set(prs).size !== prs.length) throw new Error('merges.json repeats a PR');

  // The population: merged into main (baseRef) and on main. A merge into another branch is left out even when its
  // commit later reached main, since its merged_at is not when it reached main.
  const inPopulation = r => r.onMain && r.baseRef === 'main';
  const onMain = merges.filter(inPopulation);
  const rows = onMain.map(r => {
    const live = liveFor(r, deploymentsById, untilMs);
    return { prNumber: r.prNumber, live, total: live ? seconds(live.successAt, r.mergedAt) : null, ...stagesFor(r, live, runsById) };
  });
  const live = rows.filter(r => r.live);
  const totals = live.map(r => r.total);
  const stageRows = rows.filter(r => r.mergeToRunCreated !== null);
  const band = prereg.decision.latencyBand;
  const medianTotal = median(totals);
  const slowest = live.reduce((a, r) => (!a || r.total > a.total ? r : a), null);
  const slowestDeploy = stageRows.reduce((a, r) => (!a || r.deploymentCreatedToSuccess > a.deploymentCreatedToSuccess ? r : a), null);

  const cancels = cancelEvidence(runs, runJobs, prereg.metric.cancelRate);
  const totalRuns = runs.length;
  const share = totalRuns ? cancels.shard1AtCap.length / totalRuns : null;
  const shareRule = prereg.decision.shard1Share;

  return {
    experiment: prereg.experiment.id,
    window: { from: prereg.window.from, to: prereg.window.to, observeUntil: prereg.window.observeUntil },
    protocolSha256: prereg.sha256 ?? null,
    merges: {
      total: merges.length,
      onMain: onMain.length,
      notOnMainPrNumbers: merges.filter(r => !inPopulation(r)).map(r => r.prNumber),
      live: live.length,
      liveByOwnCommit: live.filter(r => r.live.exactSha).length,
      liveByLaterCommit: live.filter(r => !r.live.exactSha).length,
      liveByLaterCommitPrNumbers: live.filter(r => !r.live.exactSha).map(r => r.prNumber),
      notLiveByObserveUntilPrNumbers: rows.filter(r => !r.live).map(r => r.prNumber),
    },
    mergeToLive: stats(totals),
    stagesOwnCommit: {
      n: stageRows.length,
      mergeToRunCreated: stats(stageRows.map(r => r.mergeToRunCreated)),
      runCreatedToDeploymentCreated: stats(stageRows.map(r => r.runCreatedToDeploymentCreated)),
      deploymentCreatedToSuccess: stats(stageRows.map(r => r.deploymentCreatedToSuccess)),
    },
    slowest: slowest ? { prNumber: slowest.prNumber, mergeToLiveSec: round(slowest.total), liveByOwnCommit: slowest.live.exactSha } : null,
    slowestDeploymentStep: slowestDeploy ? { prNumber: slowestDeploy.prNumber, deploymentCreatedToSuccessSec: round(slowestDeploy.deploymentCreatedToSuccess) } : null,
    latency: { medianMergeToLiveSec: round(medianTotal), band: { fasterBelowSec: band.fasterBelowSec, slowerAboveSec: band.slowerAboveSec }, verdict: latencyVerdict(medianTotal, band) },
    cancelRate: {
      totalRuns,
      runsRead: cancels.runsRead,
      capSec: prereg.metric.cancelRate.capSec,
      shard1StoppedAtCap: cancels.shard1AtCap.length,
      shard1StoppedAtCapRuns: cancels.shard1AtCap,
      shard1StoppedAtCapThenSucceeded: cancels.shard1AtCap.filter(r => r.finalConclusion === 'success').length,
      shard1StoppedBeforeCap: cancels.shard1BeforeCap.length,
      shard1StoppedBeforeCapRuns: cancels.shard1BeforeCap,
      anyShardStoppedAtCap: cancels.anyShardAtCap.length,
      endedCancelled: cancels.endedCancelled,
      endedCancelledNotAtCap: cancels.endedCancelledNotAtCap,
      shard1Share: round(share, 4),
      verdict: share === null ? 'not measurable' : (share < shareRule.belowShare ? 'a minor, recurring tail cost' : 'a material share of runs, worth fixing'),
    },
  };
}

/** Reads one required capture file; a missing or unreadable file stops the analysis. */
export function readRequired(path) {
  if (!existsSync(path)) throw new Error(`required capture file ${path} is missing`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function loadCapture(dir) {
  const [merges, runs, runJobs, deployments, meta] = CAPTURE_FILES.map(name => readRequired(join(dir, name)));
  return { merges, runs, runJobs, deployments, meta };
}

function main() {
  const protocolBytes = readFileSync(join(HERE, 'protocol.json'));
  const prereg = JSON.parse(protocolBytes.toString('utf8'));
  // Not pre-registered, so there is no separate .sha256 pin file; this is the record's own content hash, for provenance.
  prereg.sha256 = createHash('sha256').update(protocolBytes).digest('hex');
  let text;
  try {
    const capture = loadCapture(join(HERE, 'capture'));
    if (capture.meta.window?.from !== prereg.window.from || capture.meta.window?.to !== prereg.window.to || capture.meta.window?.observeUntil !== prereg.window.observeUntil) {
      throw new Error('capture-meta.json was captured for a different window than protocol.json states');
    }
    text = JSON.stringify(analyse(capture, prereg), null, 2) + '\n';
  } catch (e) {
    console.error(`EXP 025: ${e.message}`);
    return 1;
  }
  const out = join(HERE, 'results.json');
  if (process.argv.includes('--check')) {
    if (!existsSync(out) || readFileSync(out, 'utf8') !== text) { console.error('EXP 025: results.json is not what the analysis computes from the committed inputs'); return 1; }
    console.log('EXP 025: results.json recomputes exactly'); return 0;
  }
  writeFileSync(out, text);
  console.log(`EXP 025: wrote ${out}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main());
