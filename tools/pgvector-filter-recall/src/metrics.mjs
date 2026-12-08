// Pure scoring. Ground truth = the exact scan's top-k for the same query and the same filter.

export const TIE_EPS = 1e-6;

// Score one index-form answer against the exact answer. Rows are { id, d } with d = cosine distance.
// A hit = a returned row that is in the exact top set, or ties the exact k-th distance (within TIE_EPS), so
// equal-distance swaps are not counted as misses. missedRanks = 1-based exact ranks of the rows not returned:
// misses at rank k are boundary near-ties, misses spread over 1..k are graph misses.
export function scoreQuery(exact, got, k) {
  const exKeys = new Set(exact.map((x) => x.id));
  const dK = exact.length === k ? exact[exact.length - 1].d : -Infinity;
  const hitRows = got.filter((x) => exKeys.has(x.id) || (exact.length === k && x.d <= dK + TIE_EPS));
  const hits = Math.min(exact.length, hitRows.length);
  const gotKeys = new Set(got.map((x) => x.id));
  // exact ranks not returned; each tie-swap hit (a non-exact row at the k-th distance) covers one boundary rank
  const tieSwaps = hitRows.filter((x) => !exKeys.has(x.id)).length;
  const notReturned = exact.map((x, i) => (gotKeys.has(x.id) ? null : i + 1)).filter((r) => r !== null);
  const missedRanks = notReturned.slice(0, Math.max(0, notReturned.length - tieSwaps));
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

// Gate over the index-form cells. Returns the failing cells, worst first.
export function gate(rows, { failOnUnderfill = false, minRecall = null } = {}) {
  const fails = [];
  for (const r of rows) {
    if (r.arm === 'exact') continue;
    if (failOnUnderfill && r.spread.underFill.max > 0) fails.push({ ...key(r), why: `under-fill in up to ${r.spread.underFill.max} queries` });
    if (minRecall !== null && r.spread.recall.min < minRecall) fails.push({ ...key(r), why: `recall min ${r.spread.recall.min.toFixed(4)} < ${minRecall}` });
  }
  return fails;
}
const key = (r) => ({ arm: r.arm, iterative_scan: r.iterative_scan, ef_search: r.ef_search, shape: r.shape });
