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
//   async teardown()           release connections. The atlas and pgvector adapters never remove data (cleanup belongs
//                              to the store's owner, README §Cleanup); the elasticsearch and opensearch adapters remove
//                              the one scratch index whose create THIS run confirmed, by its exact name, and a removal
//                              that fails makes the teardown fail
//   createdScratch             optional { collection | schema | index }: set by the adapter only once THIS run acquired
//                              that object exclusively (a create or claim that fails when it already exists); read
//                              after setup and copied into the report. A proposed name that was never acquired (or
//                              belonged to someone else, or to a concurrent run) is never reported as scratch to remove.
//                              It carries `removed: true` once the adapter's own teardown removed the object, and
//                              `gone: true` when that removal found it already gone (removed by something else), and
//                              `deletion: 'not confirmed'` while a removal was sent but its result is unknown.
//
// Lag for a probe = time from write acknowledged to the first search that returns it. A probe whose search does
// not return it within giveUpMs is a timeout, never a silently dropped sample: each search and each poll sleep is
// bounded by the time left, and a hit that arrives after the deadline still counts as a timeout. A search that
// is still running at the deadline is a timeout too; the meter then waits up to stuckSearchMs for it to finish
// (so the next write does not queue behind it) and stops the run with exit 1 only if it is still running then.
// A write not acknowledged within writeTimeoutMs stops the run (ERROR, exit 1), and so does a teardown that fails
// or does not finish within teardownTimeoutMs: neither run is OK, and neither suggests a settle time. A setup that
// does not finish within setupTimeoutMs stops the run the same way; teardown then still runs for an adapter that
// sets teardownAlways (every live adapter), so the client is closed and the report is written.
import { summarize, suggestSettleMs, verdict } from './stats.mjs';
import { MeterError, errorText } from './errors.mjs';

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
// Fractional milliseconds: the CLI accepts a fractional --give-up-ms, so the deadline comparison keeps sub-millisecond
// precision; values are rounded only when the text report prints them.
const realNow = () => performance.now();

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
  writeTimeoutMs = 30000, setupTimeoutMs = 660000,
} = {}) {
  const rng = mulberry32(seed);
  const report = { adapter: adapter.name, n, pollMs, giveUpMs, dims, seed };
  const latencies = [];
  const timeouts = [];
  let visibleOnFirstProbe = 0;
  let firstSearches = 0; // first searches actually issued (fewer than n when the run stopped early)
  let setupDone = false;
  try {
    const tSetup = now();
    // Above the Atlas adapter's own 600 s index-ready wait, so a slow but healthy index build keeps its own message.
    // pollMs: the elasticsearch / opensearch adapters check it against the index's search.idle.after.
    const s = await within(adapter.setup({ pollMs }), setupTimeoutMs);
    if (s === LATE) throw new MeterError(`setup did not finish within ${setupTimeoutMs} ms, so the run stopped`);
    setupDone = true;
    report.setupMs = now() - tSetup;
    if (s?.indexReadyMs !== undefined) report.indexReadyMs = s.indexReadyMs;
    if (s?.details) report.details = s.details;
    for (let i = 0; i < n; i++) {
      const v = randomVector(rng, dims);
      // A write the store never acknowledges would otherwise hang the run (the drivers set no write timeout). It
      // stops the run instead: later writes would queue behind it on the same connection.
      if ((await within(adapter.write(i, v), writeTimeoutMs)) === LATE) {
        throw new MeterError(`write ${i} was not acknowledged within ${writeTimeoutMs} ms, so the run stopped`);
      }
      const t0 = now();
      // One absolute deadline, compared against the clock: a remaining time recomputed as giveUpMs - elapsed can
      // shrink below what the clock can still add (a fractional --give-up-ms on the fake clock), which never ends.
      const deadline = t0 + giveUpMs;
      let first = true;
      firstSearches++;
      for (;;) {
        const pending = adapter.probe(i, v);
        let found;
        try {
          found = await within(pending, deadline - now());
        } catch (e) {
          // A search that fails after its deadline (before the deadline timer fired) is a timeout sample too; the run
          // then stops with the search's error, as when the failure arrives during the grace period.
          if (now() > deadline) { timeouts.push(i); onProbe({ i, timeout: true }); }
          throw e;
        }
        const t = now();
        const dt = t - t0;
        if (found === LATE) {
          timeouts.push(i); onProbe({ i, timeout: true });
          // The timeout sample stays; a search that then FAILS (rather than answering late) stops the run with the
          // adapter's sanitized error, instead of being read as one more visibility timeout.
          const settled = Promise.resolve(pending).then(() => null, (e) => e ?? new MeterError(`probe ${i}: the search failed`));
          const late = await within(settled, stuckSearchMs);
          if (late === LATE) {
            throw new MeterError(`probe ${i}: the search was still running ${stuckSearchMs} ms after --give-up-ms ${giveUpMs} ran out, so the run stopped`);
          }
          if (late !== null) throw late;
          break;
        }
        if (found && t <= deadline) {
          latencies.push(dt);
          if (first) visibleOnFirstProbe++;
          onProbe({ i, lagMs: dt, first });
          break;
        }
        first = false;
        if (t >= deadline) { timeouts.push(i); onProbe({ i, timeout: true }); break; }
        await sleep(Math.min(pollMs, deadline - t));
        // A late wakeup must not start a search outside the window (one exactly at the deadline still runs).
        if (now() > deadline) { timeouts.push(i); onProbe({ i, timeout: true }); break; }
      }
    }
  } catch (e) {
    // Only the meter's own (MeterError) text is printed; anything else by class and code only, and never as an
    // empty reason (src/errors.mjs errorText).
    report.error = errorText(adapter.name, e);
  } finally {
    if (setupDone || adapter.teardownAlways) {
      try {
        if ((await within(adapter.teardown(), teardownTimeoutMs)) === LATE) report.teardownError = `teardown did not finish within ${teardownTimeoutMs} ms`;
      } catch (e) {
        // Constant text: a teardown error is a driver error that can quote the connection string.
        report.teardownError = e instanceof MeterError && e.message ? e.message : 'teardown failed';
      }
    }
    // Read after teardown: a setup step that was cut off by its deadline may still have created the scratch.
    if (adapter.createdScratch) report.scratch = adapter.createdScratch;
  }
  report.latenciesMs = latencies;
  report.timeouts = timeouts;
  report.visibleOnFirstProbe = visibleOnFirstProbe;
  report.firstSearches = firstSearches;
  report.summaryMs = summarize(latencies);
  // A teardown that failed or did not finish is an error too: the connection may still be open, so the run is not
  // reported OK and suggests no settle time, even when every sample is present.
  const failure = report.error ?? (report.teardownError ? `the run's teardown did not complete (${report.teardownError})` : null);
  const v = failure ? { status: 'ERROR', exitCode: 1, reason: failure } : verdict({ latencies, timeouts, n, expectMaxMs });
  // A settle time from the searches that succeeded says nothing about a write that never appeared: an incomplete
  // or errored run suggests none.
  report.suggestedSettleMs = v.status === 'INCOMPLETE' || v.status === 'ERROR' ? null : suggestSettleMs(latencies, pollMs);
  report.verdict = v.status;
  report.reason = v.reason;
  report.exitCode = v.exitCode;
  return report;
}

export function renderText(r) {
  const s = r.summaryMs;
  const lines = [
    `search-settle-meter: ${r.adapter} (${r.target?.kind || 'n/a'})`,
    `  probes ${r.n}, poll ${r.pollMs} ms, give-up ${r.giveUpMs} ms, dims ${r.dims}`,
  ];
  if (r.indexReadyMs !== undefined) lines.push(`  index create -> queryable: ${r.indexReadyMs} ms (paid once per index build)`);
  // The refresh schedule the lag was measured under (elasticsearch / opensearch), so the receipt names it. The adapter
  // says what it read back (refreshReadBack), and calls the settings effective only when it read all that decide them.
  if (r.details?.refreshInterval !== undefined) lines.push(`  index refresh (${r.details.refreshReadBack}): refresh_interval ${r.details.refreshInterval}, search.idle.after ${r.details.searchIdleAfter}; writes carry no refresh parameter`);
  const ms = (x) => Math.round(x * 10) / 10; // display only: one decimal
  if (s) lines.push(`  write -> searchable lag: p50 ${ms(s.p50)} ms, p95 ${ms(s.p95)} ms, p99 ${ms(s.p99)} ms, max ${ms(s.max)} ms (min ${ms(s.min)}; includes the round-trip of the search that found it)`);
  // Printed whenever a probe was searched, also when every search timed out (no latency summary then). The count is
  // out of the first searches actually issued, which is fewer than --n when the run stopped early.
  const issued = r.firstSearches ?? (r.latenciesMs?.length ?? 0) + r.timeouts.length;
  if (issued) lines.push(`  returned by the first search after the write, within the give-up window: ${r.visibleOnFirstProbe ?? 0} of ${issued}`);
  lines.push(typeof r.suggestedSettleMs === 'number'
    ? `  suggested settle: ${r.suggestedSettleMs} ms (2 x p99, rounded up to the poll interval; one host, one load level)`
    : '  suggested settle: none (the run is incomplete or errored, so the lag of the missing writes is unknown)');
  if (r.scratch?.creation === 'not confirmed') {
    // The create was sent but its reply was lost: the name may belong to another run (if the schema already existed
    // and the lost reply was the refusal), so it is named for inspection only and no removal is recommended.
    const { creation, ...name } = r.scratch;
    lines.push(`  scratch NOT confirmed (inspect it, do not remove it on the strength of this report): ${Object.entries(name).map(([k, v]) => `${k} ${v}`).join(', ')}. The create ended without a confirmed result (a lost reply or a session-ending error). That it exists does not prove this run created it (another run may own the name); confirm ownership independently before removing anything.`);
  } else if (r.scratch?.gone) {
    // elasticsearch / opensearch: the delete was answered "index not found", so the index is not there to remove.
    const { gone, ...name } = r.scratch;
    lines.push(`  scratch already gone at teardown (removed by something other than this run; nothing to remove): ${Object.entries(name).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  } else if (r.scratch?.deletion === 'not confirmed') {
    // elasticsearch / opensearch: the delete was sent but its result is unknown (it may still be carried out).
    const { deletion, ...name } = r.scratch;
    lines.push(`  scratch delete outcome not confirmed: check whether ${Object.entries(name).map(([k, v]) => `${k} ${v}`).join(', ')} still exists (this run created it; the delete may still be carried out)`);
  } else if (r.scratch?.removed) {
    const { removed, ...name } = r.scratch;
    lines.push(`  scratch removed by this run's teardown: ${Object.entries(name).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  } else if (r.scratch) lines.push(`  scratch left in place (remove it when done): ${Object.entries(r.scratch).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  if (r.timeouts.length) lines.push(`  timeouts: ${r.timeouts.length} (${r.timeouts.slice(0, 10).join(', ')}${r.timeouts.length > 10 ? ', ...' : ''})`);
  // A failed scratch-index removal (elasticsearch / opensearch, over stateless HTTP) leaves no connection open.
  if (r.teardownError) lines.push(`  teardown: ${r.teardownError}${/^(could not remove the scratch index |delete outcome not confirmed: )/.test(r.teardownError) ? '' : ' (the connection may still be open)'}`);
  lines.push(`  verdict: ${r.verdict}: ${r.reason}`);
  return lines.join('\n');
}
