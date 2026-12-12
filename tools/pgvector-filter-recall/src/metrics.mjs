// Pure scoring. Ground truth = the exact scan's top-k for the same query and the same filter.

export const TIE_EPS = 1e-6;

// Score one index-form answer against the exact answer. Rows are { id, d } with d = cosine distance.
// A hit = a returned row that is in the exact top set. Tie credit: when the exact answer is a full k rows, a
// returned row outside it at the k-th distance (within TIE_EPS) is an equal-distance swap and may stand in
// for a MISSING exact row that is itself at the k-th distance, one for one. It never stands in for a missing
// row that is strictly closer: that row was a real miss. missedRanks = 1-based exact ranks of the rows not
// returned and not covered by a swap: misses at rank k are boundary near-ties, misses over 1..k are graph misses.
export function scoreQuery(exact, got, k) {
  const exKeys = new Set(exact.map((x) => x.id));
  const gotKeys = new Set(got.map((x) => x.id));
  const full = exact.length === k && k > 0;
  const dK = full ? exact[exact.length - 1].d : null;
  const atBoundary = (d) => full && Math.abs(d - dK) <= TIE_EPS;
  const exactHits = exact.filter((x) => gotKeys.has(x.id)).length;
  // exact ranks not returned (ascending; exact is sorted by distance, so the boundary rows are the tail)
  const notReturned = exact.map((x, i) => (gotKeys.has(x.id) ? null : i + 1)).filter((r) => r !== null);
  const missingAtBoundary = exact.filter((x) => !gotKeys.has(x.id) && atBoundary(x.d)).length;
  const swapCandidates = new Set(got.filter((x) => !exKeys.has(x.id) && atBoundary(x.d)).map((x) => x.id)).size;
  const tieSwaps = Math.min(missingAtBoundary, swapCandidates);
  const hits = exactHits + tieSwaps;
  const missedRanks = notReturned.slice(0, notReturned.length - tieSwaps);
  const ordered = got.every((x, i) => i === 0 || got[i - 1].d <= x.d + 1e-9);
  return { returned: got.length, expected: exact.length, hits, underFill: got.length < exact.length, ordered, missedRanks };
}

// Wilson score interval for a proportion. Note: pooling the rows of 100 queries into one proportion assumes
// independent rows; they are not (rows of one query share a graph walk), and it says nothing about another
// index build. The report shows it next to the across-build spread so the reader can see the difference.
export function wilson(successes, n, z = 1.96) {
  if (!n) return [null, null];
  const p = successes / n;
  const den = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

export function pct(xs, p) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// One cell in one build: the per-query scores folded into totals.
export function aggregateCell(per, latenciesMs = [], k = 10) {
  const hits = per.reduce((a, p) => a + p.hits, 0);
  const expected = per.reduce((a, p) => a + p.expected, 0);
  const missed = per.flatMap((p) => p.missedRanks);
  return {
    queries: per.length,
    hits,
    expected,
    recall: expected ? hits / expected : 1,
    recallCI95: wilson(hits, expected),
    perfectQueries: per.filter((p) => p.hits === p.expected).length,
    underFill: per.filter((p) => p.underFill).length,
    emptyResults: per.filter((p) => p.returned === 0 && p.expected > 0).length,
    outOfOrder: per.filter((p) => !p.ordered).length,
    missedRankMedian: median(missed),
    missedAtRankK: missed.filter((r) => r === k).length,
    missedTotal: missed.length,
    p50Ms: pct(latenciesMs, 50),
    p95Ms: pct(latenciesMs, 95),
  };
}

// The same cell across index builds: min / median / max of recall and under-fill, and whether any build
// falls outside the FIRST build's Wilson interval (the "one build is not the answer" check).
export function spreadAcrossBuilds(cells) {
  const rec = cells.map((c) => c.recall);
  const uf = cells.map((c) => c.underFill);
  const [lo, hi] = cells[0].recallCI95;
  return {
    builds: cells.length,
    recall: { min: Math.min(...rec), median: median(rec), max: Math.max(...rec) },
    underFill: { min: Math.min(...uf), median: median(uf), max: Math.max(...uf) },
    outsideFirstBuildCI: lo === null ? 0 : cells.slice(1).filter((c) => c.recall < lo - 1e-12 || c.recall > hi + 1e-12).length,
    p50Ms: median(cells.map((c) => c.p50Ms).filter((x) => x !== null)),
  };
}

// Gate over the index-form cells. Returns the failing cells. When either gate is set, a FORCED cell whose
// plans did not all name the build's HNSW index fails as no-hnsw-plan: its recall came from another plan (an
// exact fallback can score 1.000), so it is not evidence about HNSW and must not pass.
export const forcedWithoutHnsw = (r) => r.arm === 'forced' && (!r.perBuild?.length || r.perBuild.some((b) => b.hnswPlans !== b.queries));
// One entry per failing cell: a cell that fails for several reasons carries them all in `why`, joined by '; ',
// so the count of failing cells and the listed lines count each cell once.
export function gate(rows, { failOnUnderfill = false, minRecall = null } = {}) {
  const fails = [];
  // a gate over nothing passes nothing: with either gate set, a run that measured no index-form cell fails
  if ((failOnUnderfill || minRecall !== null) && !rows.some((r) => r.arm !== 'exact')) {
    fails.push({ arm: 'all', iterative_scan: '-', ef_search: '-', shape: '-', why: 'no index-form cell was measured' });
  }
  for (const r of rows) {
    if (r.arm === 'exact') continue;
    const why = [];
    if ((failOnUnderfill || minRecall !== null) && forcedWithoutHnsw(r)) {
      why.push(`no-hnsw-plan: HNSW index in ${Math.min(...r.perBuild.map((b) => b.hnswPlans))}/${r.perBuild[0].queries} plans in the worst build`);
    }
    if (failOnUnderfill && r.spread.underFill.max > 0) why.push(`under-fill in up to ${r.spread.underFill.max} queries`);
    if (minRecall !== null && r.spread.recall.min < minRecall) why.push(`recall min ${r.spread.recall.min.toFixed(4)} < ${minRecall}`);
    if (why.length) fails.push({ ...key(r), why: why.join('; ') });
  }
  return fails;
}
const key = (r) => ({ arm: r.arm, iterative_scan: r.iterative_scan, ef_search: r.ef_search, shape: r.shape });
