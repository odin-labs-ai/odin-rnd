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
//   createdScratch             optional { database | schema }: set by the adapter only once THIS run created
//                              that object; read after setup and copied into the report. A proposed name that was
//                              never created (or belonged to someone else) is never reported as scratch to remove.
//
// Lag for a probe = time from write acknowledged to the first search that returns it. A probe whose search does
// not return it within giveUpMs is a timeout, never a silently dropped sample: each search and each poll sleep is
// bounded by the time left, and a hit that arrives after the deadline still counts as a timeout. A search that
// is still running at the deadline is a timeout too; the meter then waits up to stuckSearchMs for it to finish
// (so the next write does not queue behind it) and stops the run with exit 1 only if it is still running then.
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

// Resolves to LATE when `promise` has not settled within `ms` real milliseconds. The timer is always cleared,
// so a fast promise never keeps the process alive. A late rejection of the abandoned promise is swallowed.
const LATE = Symbol('late');
function within(promise, ms) {
  let timer;
  const late = new Promise((r) => { timer = setTimeout(() => r(LATE), Math.max(0, ms)); });
  Promise.resolve(promise).catch(() => {});
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export async function measureSettle(adapter, {
  n = 50, pollMs = 25, giveUpMs = 120000, dims = 64, seed = 1, expectMaxMs = null,
  now = realNow, sleep = realSleep, onProbe = () => {}, teardownTimeoutMs = 10000, stuckSearchMs = 10000,
} = {}) {
  const rng = mulberry32(seed);
  const report = { adapter: adapter.name, n, pollMs, giveUpMs, dims, seed };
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
        const pending = adapter.probe(i, v);
        const found = await within(pending, giveUpMs - (now() - t0));
        const dt = now() - t0;
        if (found === LATE) {
          timeouts.push(i); onProbe({ i, timeout: true });
          const settled = Promise.resolve(pending).then(() => true, () => true);
          if ((await within(settled, stuckSearchMs)) === LATE) {
            throw new Error(`probe ${i}: the search was still running ${stuckSearchMs} ms after --give-up-ms ${giveUpMs} ran out, so the run stopped`);
          }
          break;
        }
        if (found && dt <= giveUpMs) {
          latencies.push(dt);
          if (first) visibleOnFirstProbe++;
          onProbe({ i, lagMs: dt, first });
          break;
        }
        first = false;
        if (dt >= giveUpMs) { timeouts.push(i); onProbe({ i, timeout: true }); break; }
        await sleep(Math.min(pollMs, giveUpMs - dt));
      }
    }
  } catch (e) {
    report.error = e.message;
  } finally {
    if (adapter.createdScratch) report.scratch = adapter.createdScratch;
    if (setupDone || adapter.teardownAlways) {
      try {
        if ((await within(adapter.teardown(), teardownTimeoutMs)) === LATE) report.teardownError = `teardown did not finish within ${teardownTimeoutMs} ms`;
      } catch (e) { report.teardownError = e.message; }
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
