// The measurement loop, independent of any store. An adapter is an object with:
//
//   name                       string, for the report
//   async setup()              create a scratch collection/table + its search index, wait until queryable;
//                              may return { indexReadyMs, details } (index build time is paid once per build
//                              and reported separately from the per-write lag)
//   async write(id, vector)    write ONE document carrying a unique `id` and `vector`; resolve once the store
//                              acknowledged the write
//   async probe(id, vector)    run the store's SEARCH path (not a primary-key read) restricted to `id`;
//                              resolve true when the written document is returned
//   async teardown()           release connections; adapters never remove data (cleanup belongs to the store's
//                              owner, README §Cleanup)
//   scratch                    optional { database | schema } name, copied into the report
//
// Lag for a probe = time from write acknowledged to the first search that returns it. A probe that is not
// returned within giveUpMs is a timeout, never a silently dropped sample.
import { summarize, suggestSettleMs, verdict } from './stats.mjs';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomVector(rng, dims) {
  return Array.from({ length: dims }, () => rng() * 2 - 1);
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const realNow = () => Number(process.hrtime.bigint() / 1000000n);

export async function measureSettle(adapter, {
  n = 50, pollMs = 25, giveUpMs = 120000, dims = 64, seed = 1, expectMaxMs = null,
  now = realNow, sleep = realSleep, onProbe = () => {},
} = {}) {
  const rng = mulberry32(seed);
  const report = { adapter: adapter.name, n, pollMs, giveUpMs, dims, seed };
  if (adapter.scratch) report.scratch = adapter.scratch;
  const latencies = [];
  const timeouts = [];
  let visibleOnFirstProbe = 0;
  let setupDone = false;
  try {
    const tSetup = now();
    const s = (await adapter.setup()) || {};
    setupDone = true;
    report.setupMs = now() - tSetup;
    if (s.indexReadyMs !== undefined) report.indexReadyMs = s.indexReadyMs;
    if (s.details) report.details = s.details;
    for (let i = 0; i < n; i++) {
      const v = randomVector(rng, dims);
      await adapter.write(i, v);
      const t0 = now();
      let first = true;
      for (;;) {
        const found = await adapter.probe(i, v);
        const dt = now() - t0;
        if (found) {
          latencies.push(dt);
          if (first) visibleOnFirstProbe++;
          onProbe({ i, lagMs: dt, first });
          break;
        }
        first = false;
        if (dt > giveUpMs) { timeouts.push(i); onProbe({ i, timeout: true }); break; }
        await sleep(pollMs);
      }
    }
  } catch (e) {
    report.error = e.message;
  } finally {
    if (setupDone || adapter.teardownAlways) {
      try { await adapter.teardown(); } catch (e) { report.teardownError = e.message; }
    }
  }
  report.latenciesMs = latencies;
  report.timeouts = timeouts;
  report.visibleOnFirstProbe = visibleOnFirstProbe;
  report.summaryMs = summarize(latencies);
  report.suggestedSettleMs = suggestSettleMs(latencies, pollMs);
  const v = report.error ? { status: 'ERROR', exitCode: 1, reason: report.error } : verdict({ latencies, timeouts, n, expectMaxMs });
  report.verdict = v.status;
  report.reason = v.reason;
  report.exitCode = v.exitCode;
  return report;
}

export function renderText(r) {
  const s = r.summaryMs;
  const lines = [
    `search-settle-meter: ${r.adapter} (${r.target?.kind || 'n/a'} ${r.target?.host || ''})`.trim(),
    `  probes ${r.n}, poll ${r.pollMs} ms, give-up ${r.giveUpMs} ms, dims ${r.dims}`,
  ];
  if (r.indexReadyMs !== undefined) lines.push(`  index create -> queryable: ${r.indexReadyMs} ms (paid once per index build)`);
  if (s) {
    lines.push(`  write -> searchable lag: p50 ${s.p50} ms, p95 ${s.p95} ms, p99 ${s.p99} ms, max ${s.max} ms (min ${s.min}; includes the round-trip of the search that found it)`);
    lines.push(`  visible on the first search after the write: ${r.visibleOnFirstProbe} of ${r.n}`);
    lines.push(`  suggested settle: ${r.suggestedSettleMs} ms (2 x p99, rounded up to the poll interval; one host, one load level)`);
  }
  if (r.scratch) lines.push(`  scratch left in place (remove it when done): ${Object.entries(r.scratch).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  if (r.timeouts.length) lines.push(`  timeouts: ${r.timeouts.length} (${r.timeouts.slice(0, 10).join(', ')}${r.timeouts.length > 10 ? ', ...' : ''})`);
  lines.push(`  verdict: ${r.verdict}: ${r.reason}`);
  return lines.join('\n');
}
