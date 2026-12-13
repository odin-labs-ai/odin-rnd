// The gate job's ceiling against its measured wall time. A gate cancelled at its ceiling skips publish, so the live
// site stays on the last deployed commit while main moves on; the ceiling must be at least twice the measured p95.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Gate job wall time (started_at to completed_at, from the jobs API of each attempt): every attempt of every
// publish.yml run on main created 2026-11-29 to 2026-12-02 UTC that reached gate, 17 jobs (15 pushes, 1 scheduled run,
// and attempt 2 of 46514321221). A cancelled row is a lower bound: the job was stopped at the ceiling, not finished.
const MEASURED = [
  { run: 46208575986, attempt: 1, event: 'push', seconds: 411, cancelled: false },
  { run: 46231696064, attempt: 1, event: 'push', seconds: 336, cancelled: false },
  { run: 46234137878, attempt: 1, event: 'push', seconds: 295, cancelled: false },
  { run: 46259133894, attempt: 1, event: 'push', seconds: 373, cancelled: false },
  { run: 46264492931, attempt: 1, event: 'push', seconds: 417, cancelled: false },
  { run: 46271776787, attempt: 1, event: 'push', seconds: 332, cancelled: false },
  { run: 46363543077, attempt: 1, event: 'push', seconds: 369, cancelled: false },
  { run: 46367898303, attempt: 1, event: 'schedule', seconds: 424, cancelled: true },
  { run: 46369131091, attempt: 1, event: 'push', seconds: 342, cancelled: false },
  { run: 46514321221, attempt: 2, event: 'push', seconds: 434, cancelled: true },
  { run: 46514321221, attempt: 3, event: 'push', seconds: 353, cancelled: false },
  { run: 46522942891, attempt: 1, event: 'push', seconds: 343, cancelled: false },
  { run: 46587600740, attempt: 1, event: 'push', seconds: 295, cancelled: false },
  { run: 46593555872, attempt: 1, event: 'push', seconds: 433, cancelled: true },
  { run: 46821643252, attempt: 1, event: 'push', seconds: 421, cancelled: true },
  { run: 46827547155, attempt: 1, event: 'push', seconds: 361, cancelled: false },
  { run: 46850943668, attempt: 1, event: 'push', seconds: 424, cancelled: true },
];

/** Nearest-rank percentile. */
const percentile = (values, p) => { const s = [...values].sort((a, b) => a - b); return s[Math.ceil((p / 100) * s.length) - 1]; };

/** One job's timeout-minutes in a workflow's text; throws when the job or its ceiling is missing. */
function ceilingOf(wf, job) {
  const at = wf.indexOf(`\n  ${job}:\n`);
  if (at === -1) throw new Error(`no ${job} job`);
  const next = wf.slice(at + 1).search(/\n  [a-z][\w-]*:\n/);
  const m = wf.slice(at, next < 0 ? undefined : at + 1 + next).match(/\n    timeout-minutes: (\d+)(?:\n|$)/);
  if (!m) throw new Error(`the ${job} job has no timeout-minutes`);
  return Number(m[1]);
}

test('the gate ceiling is at least twice the p95 of its measured wall time', () => {
  const p95 = percentile(MEASURED.map(r => r.seconds), 95);
  assert.equal(MEASURED.length, 17);
  assert.equal(p95, 434);
  const minutes = ceilingOf(readFileSync('.github/workflows/publish.yml', 'utf8'), 'gate');
  assert.ok(minutes * 60 >= 2 * p95, `gate timeout-minutes ${minutes} (${minutes * 60} s) is under 2 x p95 ${p95} s`);
});

test('the rule refuses the 7-minute ceiling that cancelled 5 of the 17 measured gate jobs', () => {
  const p95 = percentile(MEASURED.map(r => r.seconds), 95);
  assert.ok(7 * 60 < 2 * p95);
  assert.equal(MEASURED.filter(r => r.cancelled).length, 5);
  assert.ok(MEASURED.filter(r => r.cancelled).every(r => r.seconds >= 7 * 60), 'each cancelled row stopped at the 7-minute ceiling');
});

test('ceilingOf reads the named job only and refuses a job without a ceiling', () => {
  const wf = 'jobs:\n  verify:\n    timeout-minutes: 7\n  gate:\n    needs: verify\n    timeout-minutes: 15\n  publish:\n    runs-on: ubuntu-latest\n';
  assert.equal(ceilingOf(wf, 'gate'), 15);
  assert.equal(ceilingOf(wf, 'verify'), 7);
  assert.throws(() => ceilingOf(wf, 'publish'), /no timeout-minutes/);
  assert.throws(() => ceilingOf(wf, 'deploy'), /no deploy job/);
});
