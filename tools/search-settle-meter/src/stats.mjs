// Pure statistics for the settle meter. No I/O, no drivers: the unit tests import this directly.

// Nearest-rank percentile (the same rule the source measurement used), on a copy.
export function pct(xs, p) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

// The suggested settle: twice the observed p99, rounded UP to a whole poll interval, never below one
// interval. Twice p99 is a rule of thumb, not a guarantee: it is only as good as the host and load the
// sample was taken on, and the report says so.
export function suggestSettleMs(latencies, pollMs) {
  if (!latencies.length) return null;
  const p99 = pct(latencies, 99);
  const raw = Math.max(2 * p99, pollMs);
  return Math.ceil(raw / pollMs) * pollMs;
}

export function summarize(latencies) {
  if (!latencies.length) return null;
  // A loop, not Math.min(...xs): spreading a large sample into one call exceeds the engine's argument limit.
  let min = latencies[0];
  let max = latencies[0];
  for (const x of latencies) {
    if (x < min) min = x;
    if (x > max) max = x;
  }
  return {
    n: latencies.length,
    min,
    p50: pct(latencies, 50),
    p95: pct(latencies, 95),
    p99: pct(latencies, 99),
    max,
  };
}

// Verdict for one run. `expectMaxMs` is the optional gate: p95 above it is a FAIL (exit 3), so a run can
// pin an expectation ("this index is searchable within 1 s") and go red when the store drifts.
export function verdict({ latencies, timeouts, n, expectMaxMs = null }) {
  const complete = latencies.length === n && timeouts.length === 0;
  if (!complete) return { status: 'INCOMPLETE', exitCode: 1, reason: `${timeouts.length} of ${n} probes never became searchable inside the give-up window` };
  if (expectMaxMs !== null) {
    const p95 = pct(latencies, 95);
    if (p95 > expectMaxMs) return { status: 'OVER-EXPECTATION', exitCode: 3, reason: `p95 ${Math.round(p95 * 10) / 10} ms > --expect-max-ms ${expectMaxMs}` }; // rounded for display only
  }
  return { status: 'OK', exitCode: 0, reason: expectMaxMs === null ? 'all probes searchable' : `p95 within --expect-max-ms ${expectMaxMs}` };
}
