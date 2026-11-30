// EXP 025 analysis — the scoring logic for experiments/publish-latency/protocol.json (not
// pre-registered; see protocol.json's experiment.note).
//
//   node experiments/publish-latency/analyse.mjs           read capture/*.json, write results.json
//   node experiments/publish-latency/analyse.mjs --check   recompute and exit 1 unless it equals results.json
//
// Inputs (committed alongside this record): capture/merge-publish-rows.json, capture/all-publish-runs.json,
// capture/shard1-cancels.json, capture/other-cancelled-runs.json, all written once by capture.mjs.
// Besides protocol.json, nothing else is read. No network, no clock.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const round = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function mean(xs) { return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; }
export function percentile(xs, p) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1);
  return s[Math.max(0, idx)];
}
function stats(xs) {
  return { n: xs.length, medianSec: round(median(xs)), meanSec: round(mean(xs)), minSec: round(Math.min(...xs)), maxSec: round(Math.max(...xs)), p90Sec: round(percentile(xs, 90)) };
}

export function stagesFor(row) {
  if (!row.matchedRunId || !row.runCreatedAt) return { mergeToRunStart: null, runDuration: null, runEndToLive: null, total: null };
  const merged = Date.parse(row.mergedAt), runStart = Date.parse(row.runCreatedAt), runEnd = Date.parse(row.runUpdatedAt);
  const mergeToRunStart = (runStart - merged) / 1000;
  const runDuration = (runEnd - runStart) / 1000;
  const runEndToLive = row.pageLiveAt ? (Date.parse(row.pageLiveAt) - runEnd) / 1000 : null;
  const total = row.pageLiveAt ? mergeToRunStart + runDuration + runEndToLive : null;
  return { mergeToRunStart, runDuration, runEndToLive, total };
}

export function latencyVerdict(medianTotalSec, band) {
  if (medianTotalSec === null) return 'not measurable';
  if (medianTotalSec < band.fasterBelowSec) return 'faster than the stated ~17 minutes';
  if (medianTotalSec > band.slowerAboveSec) return 'slower than the stated ~17 minutes';
  return 'matches the stated ~17 minutes';
}

export function analyse(rows, allRuns, shard1Cancels, otherCancelled, prereg) {
  const matched = rows.filter(r => r.matchedRunId);
  const unmatched = rows.filter(r => !r.matchedRunId);
  const withStages = matched.map(r => ({ prNumber: r.prNumber, matchedBy: r.matchedBy, ...stagesFor(r) }));

  const mergeToRunStart = withStages.map(s => s.mergeToRunStart).filter(Number.isFinite);
  const runDuration = withStages.map(s => s.runDuration).filter(Number.isFinite);
  const runEndToLiveVals = withStages.map(s => s.runEndToLive).filter(Number.isFinite);
  const totalVals = withStages.map(s => s.total).filter(Number.isFinite);
  const noLive = withStages.filter(s => s.total === null && Number.isFinite(s.runDuration));

  const band = prereg.decision.latencyBand;
  const bandSec = { fasterBelowSec: 510, slowerAboveSec: 1530 };
  const medianTotal = median(totalVals);
  const verdict = latencyVerdict(medianTotal, bandSec);

  // Largest outlier, named (never silently dropped), by runEndToLive magnitude.
  let outlier = null;
  for (const s of withStages) {
    if (Number.isFinite(s.runEndToLive) && (!outlier || s.runEndToLive > outlier.runEndToLiveSec)) {
      outlier = { prNumber: s.prNumber, runEndToLiveSec: round(s.runEndToLive) };
    }
  }

  const shard1Rule = prereg.decision.shard1Share;
  const totalRuns = allRuns.length;
  const shard1Share = totalRuns ? shard1Cancels.length / totalRuns : null;
  const shard1Verdict = shard1Share === null ? 'not measurable' : (shard1Share < 0.05 ? 'a minor, recurring tail cost' : 'a material share of runs, worth fixing');

  return {
    experiment: prereg.experiment.id,
    window: { from: prereg.window.from, to: prereg.window.to },
    protocolSha256: prereg.sha256 ?? null,
    merges: { total: rows.length, matched: matched.length, unmatched: unmatched.length, unmatchedPrNumbers: unmatched.map(r => r.prNumber) },
    stages: {
      mergeToRunStart: stats(mergeToRunStart),
      runDuration: stats(runDuration),
      runEndToLive: stats(runEndToLiveVals),
      total: stats(totalVals),
    },
    didNotGoLiveWithinWindow: { count: noLive.length, prNumbers: noLive.map(s => s.prNumber) },
    namedOutlier: outlier,
    latency: { medianTotalSec: round(medianTotal), band: { fasterBelowSec: bandSec.fasterBelowSec, slowerAboveSec: bandSec.slowerAboveSec }, verdict },
    cancelRate: {
      totalRuns,
      shard1Cancels: shard1Cancels.length,
      shard1CancelRows: shard1Cancels.map(c => ({ runId: c.runId, headSha: c.headSha?.slice(0, 12) ?? null, attempts: c.attempts })),
      otherCancelled: otherCancelled.length,
      shard1Share: round(shard1Share, 4),
      verdict: shard1Verdict,
    },
  };
}

function readJson(path) { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : []; }

function main() {
  const protocolBytes = readFileSync(join(HERE, 'protocol.json'));
  const prereg = JSON.parse(protocolBytes.toString('utf8'));
  // Not pre-registered, so there is no separate .sha256 pin file (nothing to prove was frozen
  // before the fact); this is just the committed record's own content hash, for provenance.
  prereg.sha256 = createHash('sha256').update(protocolBytes).digest('hex');
  const dir = join(HERE, 'capture');
  const rows = readJson(join(dir, 'merge-publish-rows.json'));
  const allRuns = readJson(join(dir, 'all-publish-runs.json'));
  const shard1Cancels = readJson(join(dir, 'shard1-cancels.json'));
  const otherCancelled = readJson(join(dir, 'other-cancelled-runs.json'));
  const text = JSON.stringify(analyse(rows, allRuns, shard1Cancels, otherCancelled, prereg), null, 2) + '\n';
  const out = join(HERE, 'results.json');
  if (process.argv.includes('--check')) {
    if (!existsSync(out) || readFileSync(out, 'utf8') !== text) { console.error('EXP 025: results.json is not what the frozen analysis computes from the committed inputs'); return 1; }
    console.log('EXP 025: results.json recomputes exactly'); return 0;
  }
  writeFileSync(out, text);
  console.log(`EXP 025: wrote ${out}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main());
