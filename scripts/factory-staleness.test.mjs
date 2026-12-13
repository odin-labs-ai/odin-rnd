import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  buildReport, deployDriftSignal, labRunAgeSignal, main, normalizeRecordPRs, recordPrAgeSignal, renderMarkdown,
} from './factory-staleness.mjs';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

function withFetch(t, handler) {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return handler(String(url), calls.length); };
  return calls;
}

function withConsole(t) {
  const real = { log: console.log, error: console.error };
  t.after(() => { console.log = real.log; console.error = real.error; });
  const out = [], err = [];
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  return { out, err };
}

// ---- deployDriftSignal: boundary and the sha-matches / unreadable shapes ----

const driftRaw = (overrides = {}) => ({
  commit: { sha: 'headsha0000000000000000000000000000000', commit: { committer: { date: '2026-01-01T00:00:00Z' } } },
  deployments: [{ id: 1, sha: 'deployedsha000000000000000000000000000', created_at: '2026-01-01T00:01:00Z' }],
  statusesById: { 1: [{ state: 'success', created_at: '2026-01-01T00:01:30Z' }] },
  publishRuns: { workflow_runs: [{ id: 9, head_sha: 'headsha0000000000000000000000000000000', conclusion: 'success' }] },
  ...overrides,
});

test('deployDriftSignal: 29 minutes of drift with a mismatched sha is GREEN, 31 minutes is RED', () => {
  const raw = driftRaw();
  assert.equal(deployDriftSignal(raw, '2026-01-01T00:29:00Z').status, 'GREEN');
  assert.equal(deployDriftSignal(raw, '2026-01-01T00:31:00Z').status, 'RED');
});

test('deployDriftSignal: a matching sha is GREEN no matter how old HEAD is', () => {
  const raw = driftRaw({ deployments: [{ id: 1, sha: 'headsha0000000000000000000000000000000', created_at: '2026-01-01T00:01:00Z' }] });
  assert.equal(deployDriftSignal(raw, '2026-06-01T00:00:00Z').status, 'GREEN');
});

test('deployDriftSignal: reports the head/deployed shas, the gap and the publish run conclusion for HEAD', () => {
  const signal = deployDriftSignal(driftRaw(), '2026-01-01T01:00:00Z');
  assert.equal(signal.evidence.headSha, 'headsha0000000000000000000000000000000');
  assert.equal(signal.evidence.deployedSha, 'deployedsha000000000000000000000000000');
  assert.equal(signal.evidence.gapMinutes, 60);
  assert.deepEqual(signal.evidence.publishRunForHead, { id: 9, conclusion: 'success' });
});

test('deployDriftSignal: no deployment with a success status is RED/unreadable, fail closed', () => {
  const raw = driftRaw({ statusesById: { 1: [{ state: 'in_progress', created_at: '2026-01-01T00:01:30Z' }] } });
  const signal = deployDriftSignal(raw, '2026-01-01T00:02:00Z');
  assert.equal(signal.status, 'RED');
  assert.equal(signal.evidence.cause, 'unreadable');
});

test('deployDriftSignal: 30m20s of drift with a mismatched sha is RED (a mutant that rounds the gap before comparing reads this as 30m, GREEN)', () => {
  const signal = deployDriftSignal(driftRaw(), '2026-01-01T00:30:20Z');
  assert.equal(signal.status, 'RED');
});

test('deployDriftSignal: a non-finite gap (an unreadable head date) is RED/unreadable, never NaN-compared into GREEN', () => {
  const raw = driftRaw({ commit: { sha: 'headsha0000000000000000000000000000000', commit: { committer: { date: undefined } } } });
  const signal = deployDriftSignal(raw, '2026-01-01T01:00:00Z');
  assert.equal(signal.status, 'RED');
  assert.equal(signal.evidence.cause, 'unreadable');
});

test('deployDriftSignal: the newest deployment failed and an older one succeeded -- deployedSha is the older sha, not the newest', () => {
  const raw = driftRaw({
    deployments: [
      { id: 1, sha: 'headsha0000000000000000000000000000000', created_at: '2026-01-01T02:00:00Z' }, // newest, failed
      { id: 2, sha: 'oldersha0000000000000000000000000000000', created_at: '2026-01-01T00:00:00Z' }, // older, succeeded
    ],
    statusesById: {
      1: [{ state: 'failure', created_at: '2026-01-01T02:00:30Z' }],
      2: [{ state: 'success', created_at: '2026-01-01T00:00:30Z' }],
    },
  });
  // now = HEAD + 2h: a mutant that just takes deployments[0] whenever ANY deployment in the window
  // succeeded would read deployedSha as HEAD's own (failed) sha and report GREEN -- exactly the stale
  // case this probe exists to catch.
  const signal = deployDriftSignal(raw, '2026-01-01T04:00:00Z');
  assert.equal(signal.status, 'RED');
  assert.equal(signal.evidence.deployedSha, 'oldersha0000000000000000000000000000000');
});

// ---- normalizeRecordPRs: same-repo guard and prefix, never widened to any other prefix ----

const sameRepoHead = ref => ({ ref, repo: { full_name: 'odin-labs-ai/odin-rnd' } });

test('normalizeRecordPRs keeps only same-repo records/* heads', () => {
  const prs = normalizeRecordPRs([
    { number: 1, head: sameRepoHead('records/rogue-20261101-010000'), created_at: '2026-11-01T00:00:00Z' },
    { number: 2, head: sameRepoHead('feature/unrelated'), created_at: '2026-11-01T00:00:00Z' },
    { number: 3, head: { ref: 'records/x', repo: { full_name: 'someone-else/odin-rnd' } }, created_at: '2026-11-01T00:00:00Z' },
    { number: 4, head: { ref: 'records/y', repo: null }, created_at: '2026-11-01T00:00:00Z' },
  ]);
  assert.deepEqual(prs.map(p => p.number), [1]);
});

test('normalizeRecordPRs never matches any prefix other than records/ -- this probe tracks no other PR class', () => {
  const prs = normalizeRecordPRs([{ number: 1, head: sameRepoHead('data/some-other-automation-x'), created_at: '2026-11-01T00:00:00Z' }]);
  assert.deepEqual(prs, []);
});

// ---- recordPrAgeSignal: boundary and the empty-queue shape ----

test('recordPrAgeSignal: 2h59m is GREEN, 3h01m is RED', () => {
  const prs = [{ number: 1, ref: 'records/a', createdAt: '2026-01-01T00:00:00Z' }];
  assert.equal(recordPrAgeSignal(prs, '2026-01-01T02:59:00Z').status, 'GREEN');
  assert.equal(recordPrAgeSignal(prs, '2026-01-01T03:01:00Z').status, 'RED');
});

test('recordPrAgeSignal: RED if even one of several PRs is over the threshold, lists every PR oldest first', () => {
  const prs = [
    { number: 1, ref: 'records/old', createdAt: '2026-01-01T00:00:00Z' },
    { number: 2, ref: 'records/new', createdAt: '2026-01-01T02:00:00Z' },
  ];
  const signal = recordPrAgeSignal(prs, '2026-01-01T03:30:00Z');
  assert.equal(signal.status, 'RED');
  assert.deepEqual(signal.evidence.prs.map(p => p.number), [1, 2]);
  assert.equal(signal.evidence.prs[0].over, true);
  assert.equal(signal.evidence.prs[1].over, false);
});

test('recordPrAgeSignal: no open records/* PRs is GREEN', () => {
  assert.equal(recordPrAgeSignal([], '2026-01-01T00:00:00Z').status, 'GREEN');
});

test('recordPrAgeSignal: a PR with no createdAt (a non-finite age) is RED/unreadable, never NaN-compared into GREEN', () => {
  const signal = recordPrAgeSignal([{ number: 1, ref: 'records/x' }], '2026-01-01T00:00:00Z');
  assert.equal(signal.status, 'RED');
  assert.equal(signal.evidence.cause, 'unreadable');
  assert.equal(signal.evidence.prs[0].over, true);
});

// ---- labRunAgeSignal: boundary and the never-ran shape ----

test('labRunAgeSignal: 25h59m is GREEN, 26h01m is RED', () => {
  const run = { id: 1, created_at: '2026-01-01T00:00:00Z' };
  assert.equal(labRunAgeSignal(run, '2026-01-02T01:59:00Z').status, 'GREEN');
  assert.equal(labRunAgeSignal(run, '2026-01-02T02:01:00Z').status, 'RED');
});

test('labRunAgeSignal: no run found at all is RED/unreadable, never read as healthy', () => {
  const signal = labRunAgeSignal(null, '2026-01-01T00:00:00Z');
  assert.equal(signal.status, 'RED');
  assert.equal(signal.evidence.cause, 'unreadable');
});

test('labRunAgeSignal: a run with no created_at (a non-finite age) is RED/unreadable, never NaN-compared into GREEN', () => {
  const signal = labRunAgeSignal({ id: 1 }, '2026-01-01T00:00:00Z');
  assert.equal(signal.status, 'RED');
  assert.equal(signal.evidence.cause, 'unreadable');
});

// ---- buildReport: one signal's read failure never drops the other two ----

test('buildReport: a 500 on the deployments call is this signal\'s own RED/unreadable row; the other two still compute', async t => {
  withFetch(t, url => (url.includes('/deployments')
    ? new Response(JSON.stringify({ message: 'boom' }), { status: 500 })
    : url.includes('/pulls')
      ? new Response(JSON.stringify([]), { status: 200 })
      : url.includes('/commits/main')
        ? new Response(JSON.stringify({ sha: 'x', commit: { committer: { date: '2026-01-01T00:00:00Z' } } }), { status: 200 })
        : new Response(JSON.stringify({ workflow_runs: [{ id: 1, created_at: '2026-01-01T00:00:00Z' }] }), { status: 200 })));
  const report = await buildReport({ token: 'tok', now: '2026-01-01T01:00:00Z' });
  assert.equal(report.signals.length, 3);
  const drift = report.signals.find(s => s.id === 'deploy-drift');
  assert.equal(drift.status, 'RED');
  assert.equal(drift.evidence.cause, 'unreadable');
  assert.match(drift.evidence.error, /500/);
  assert.equal(report.signals.find(s => s.id === 'record-pr-age').status, 'GREEN');
  assert.equal(report.signals.find(s => s.id === 'lab-run-age').status, 'GREEN');
});

test('buildReport: stops at the first deployment with a success status, never checks the rest (one /statuses call, not three)', async t => {
  const calls = withFetch(t, url => (url.includes('/statuses')
    ? new Response(JSON.stringify([{ state: 'success' }]), { status: 200 })
    : url.includes('/deployments?')
      ? new Response(JSON.stringify([{ id: 1, sha: 'x', created_at: '2026-01-01T00:00:30Z' }, { id: 2, sha: 'y', created_at: '2026-01-01T00:00:00Z' }]), { status: 200 })
      : url.includes('/pulls')
        ? new Response(JSON.stringify([]), { status: 200 })
        : url.includes('/commits/main')
          ? new Response(JSON.stringify({ sha: 'x', commit: { committer: { date: '2026-01-01T00:00:00Z' } } }), { status: 200 })
          : new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 })));
  await buildReport({ token: 'tok', now: '2026-01-01T00:01:00Z' });
  assert.equal(calls.filter(c => c.url.includes('/statuses')).length, 1, 'a mutant that removes the early stop would make 2 calls here');
});

test('buildReport: three failed/in-progress redeploys after a success at HEAD are GREEN, not "no success in the window"', async t => {
  const head = 'a'.repeat(40);
  const states = { 1: 'failure', 2: 'failure', 3: 'in_progress', 4: 'success' };
  const calls = withFetch(t, url => {
    const m = url.match(/\/deployments\/(\d+)\/statuses/);
    if (m) return new Response(JSON.stringify([{ state: states[m[1]] }]), { status: 200 });
    if (url.includes('/deployments?')) {
      // newest first, and honouring per_page as the real API does: a lookback of 3 never sees id 4
      const perPage = Number(new URL(url).searchParams.get('per_page') ?? '30');
      const all = [1, 2, 3, 4].map(id => ({ id, sha: head, created_at: '2026-01-01T00:00:00Z' }));
      return new Response(JSON.stringify(all.slice(0, perPage)), { status: 200 });
    }
    if (url.includes('/pulls')) return new Response(JSON.stringify([]), { status: 200 });
    if (url.includes('/commits/main')) return new Response(JSON.stringify({ sha: head, commit: { committer: { date: '2026-01-01T00:00:00Z' } } }), { status: 200 });
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  });
  const report = await buildReport({ token: 'tok', now: '2026-01-01T05:00:00Z' });
  const drift = report.signals.find(s => s.id === 'deploy-drift');
  assert.equal(drift.status, 'GREEN', 'a 3-deployment lookback reads this as RED/unreadable while the site is current');
  assert.equal(drift.evidence.deployedSha, head);
  assert.equal(calls.filter(c => c.url.includes('/statuses')).length, 4);
});

test('buildReport: a stale records/* PR on page 2 of the open-PR list is RED, never dropped by a one-page read', async t => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    number: 1000 - i, created_at: '2026-01-02T11:00:00Z', head: { ref: `feature/${i}`, repo: { full_name: 'odin-labs-ai/odin-rnd' } },
  }));
  const page2 = [{ number: 7, created_at: '2026-01-01T00:00:00Z', head: { ref: 'records/stale', repo: { full_name: 'odin-labs-ai/odin-rnd' } } }];
  const calls = withFetch(t, url => {
    if (url.includes('/pulls')) {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      return new Response(JSON.stringify(page === 1 ? page1 : page === 2 ? page2 : []), { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'not under test' }), { status: 404 });
  });
  const report = await buildReport({ token: 'tok', now: '2026-01-02T12:00:00Z' });
  const prs = report.signals.find(s => s.id === 'record-pr-age');
  assert.equal(prs.status, 'RED', 'a one-page read sees 0 records/* PRs here and reads GREEN');
  assert.deepEqual(prs.evidence.prs.map(p => p.ref), ['records/stale']);
  assert.ok(calls.some(c => c.url.includes('/pulls') && c.url.includes('page=2')));
});

test('buildReport: an open-PR list that never ends is a refused read (RED/unreadable), not a partial list', async t => {
  const full = Array.from({ length: 100 }, (_, i) => ({ number: i, created_at: '2026-01-01T00:00:00Z', head: { ref: `feature/${i}`, repo: { full_name: 'odin-labs-ai/odin-rnd' } } }));
  withFetch(t, url => (url.includes('/pulls')
    ? new Response(JSON.stringify(full), { status: 200 })
    : new Response(JSON.stringify({ message: 'not under test' }), { status: 404 })));
  const report = await buildReport({ token: 'tok', now: '2026-01-01T00:00:00Z' });
  const prs = report.signals.find(s => s.id === 'record-pr-age');
  assert.equal(prs.status, 'RED');
  assert.equal(prs.evidence.cause, 'unreadable');
  assert.match(prs.evidence.error, /refusing a partial read/);
});

// A fetch stub that never answers, but (like the real fetch) rejects when its abort signal fires. The
// interval stands in for the real fetch's open socket, which is what keeps the process alive while it
// waits (AbortSignal.timeout's own timer does not).
const hangingFetch = (url, init) => new Promise((_, reject) => {
  if (init?.signal?.aborted) return reject(init.signal.reason); // as the real fetch does for an already-aborted signal
  const socket = setInterval(() => {}, 1000);
  if (!init?.signal) return; // no signal: hang forever (the unfixed shape) -- the test's own timeout catches it
  init.signal.addEventListener('abort', () => { clearInterval(socket); reject(init.signal.reason); }, { once: true });
});

test('buildReport: a call that never answers is its own RED/unreadable row, and the other two signals still run', { timeout: 10000 }, async t => {
  const calls = withFetch(t, (url, n) => {
    if (url.includes('/commits/main')) return hangingFetch(url, calls[n - 1].init);
    if (url.includes('/pulls')) return new Response(JSON.stringify([]), { status: 200 });
    return new Response(JSON.stringify({ workflow_runs: [{ id: 1, created_at: '2026-01-01T00:00:00Z' }] }), { status: 200 });
  });
  const report = await buildReport({ token: 'tok', now: '2026-01-01T01:00:00Z', requestTimeoutMs: 50 });
  const drift = report.signals.find(s => s.id === 'deploy-drift');
  assert.equal(drift.status, 'RED');
  assert.equal(drift.evidence.cause, 'unreadable');
  assert.match(drift.evidence.error, /\/commits\/main: no answer in time \(50ms request timeout\)/);
  assert.equal(report.signals.find(s => s.id === 'record-pr-age').status, 'GREEN');
  assert.equal(report.signals.find(s => s.id === 'lab-run-age').status, 'GREEN');
});

test('buildReport: once the run budget is spent, every remaining call is refused and each signal is RED/unreadable', { timeout: 10000 }, async t => {
  const calls = withFetch(t, (url, n) => hangingFetch(url, calls[n - 1].init));
  const report = await buildReport({ token: 'tok', now: '2026-01-01T01:00:00Z', requestTimeoutMs: 60000, runBudgetMs: 50 });
  assert.equal(report.signals.length, 3);
  for (const s of report.signals) {
    assert.equal(s.status, 'RED');
    assert.equal(s.evidence.cause, 'unreadable');
    assert.match(s.evidence.error, /no answer in time \(run budget spent\)/);
  }
});

test('buildReport: a 200 of valid JSON but the wrong shape is a real failure, not a silent empty read', async t => {
  withFetch(t, () => new Response(JSON.stringify({}), { status: 200 }));
  const report = await buildReport({ token: 'tok', now: '2026-01-01T00:00:00Z' });
  for (const s of report.signals) { assert.equal(s.status, 'RED'); assert.equal(s.evidence.cause, 'unreadable'); }
  assert.equal(report.overall, 'RED');
});

// ---- renderMarkdown: sanitizes attacker-controlled (fork-PR) text the same way rnd-factory-health.mjs does ----

const NEWLINE_LOOKALIKES = [0x2424, 0x2028, 0x2029, 0x0085].map(cp => String.fromCodePoint(cp));
const TRIPLE_BACKTICK = String.fromCharCode(96, 96, 96);

test('renderMarkdown neutralizes a Unicode newline look-alike and a backtick run in a PR ref', () => {
  for (const sep of NEWLINE_LOOKALIKES) {
    const ref = ['records/x', sep, TRIPLE_BACKTICK, sep, 'evil markdown', sep, TRIPLE_BACKTICK].join('');
    const report = { now: '2026-01-01T00:00:00Z', overall: 'RED',
      signals: [{ id: 'record-pr-age', status: 'RED', observed: '1 open records/* PR(s), oldest 4h', threshold: '3h', evidence: { prs: [{ number: 1, ref, ageHours: 4, over: true }] } }] };
    const md = renderMarkdown(report);
    for (const bad of NEWLINE_LOOKALIKES) assert.ok(!md.includes(bad), `separator U+${bad.codePointAt(0).toString(16)} must not survive`);
    assert.ok(!md.includes(String.fromCharCode(96)), 'a backtick must not survive (it could close a surrounding fence)');
  }
});

test('renderMarkdown draws GREEN/RED rows and the threshold column', () => {
  const report = { now: '2026-01-01T00:00:00Z', overall: 'GREEN',
    signals: [{ id: 'lab-run-age', status: 'GREEN', observed: '2h since last success', threshold: '26h', evidence: {} }] };
  const md = renderMarkdown(report);
  assert.match(md, /lab-run-age/);
  assert.match(md, /26h/);
  assert.match(md, /GREEN/);
});

// ---- main(): fixture replay (deterministic, no network) and the CLI's own refusals ----

test('main() --fixture 2026-12-05-drift --now 2026-12-05T02:28:08Z: overall RED, signals 1 and 2 RED, signal 3 GREEN', async t => {
  const { out } = withConsole(t);
  const code = await main(['--fixture', join(FIXTURES, '2026-12-05-drift'), '--now', '2026-12-05T02:28:08Z']);
  assert.equal(code, 1);
  const printed = out.join('\n');
  assert.match(printed, /Factory staleness:.*RED/);
  assert.match(printed, /deploy-drift \| .*RED/);
  assert.match(printed, /record-pr-age \| .*RED/);
  assert.match(printed, /lab-run-age \| .*GREEN/);
});

test('main() --fixture synthetic-green: deploy == HEAD, no open records/* PRs, lab run 2h old -> overall GREEN', async t => {
  withConsole(t);
  const code = await main(['--fixture', join(FIXTURES, 'synthetic-green'), '--now', '2026-01-02T00:00:00Z']);
  assert.equal(code, 0);
});

test('main() refuses a non-ISO --now with exit 2, before reading the fixture or the network', async t => {
  const { err } = withConsole(t);
  const code = await main(['--fixture', join(FIXTURES, '2026-12-05-drift'), '--now', 'garbage']);
  assert.equal(code, 2);
  assert.match(err.join('\n'), /--now/);
});

test('main() refuses --post with no MM_WEBHOOK_URL, before any webhook call', async t => {
  const { err } = withConsole(t);
  delete process.env.MM_WEBHOOK_URL;
  const code = await main(['--post', '--fixture', join(FIXTURES, 'synthetic-green'), '--now', '2026-01-02T00:00:00Z']);
  assert.equal(code, 2);
  assert.match(err.join('\n'), /MM_WEBHOOK_URL/);
});

test('main() refuses cleanly with no token and no fixture, before any network call', async t => {
  const { err } = withConsole(t);
  delete process.env.GH_TOKEN; delete process.env.GITHUB_TOKEN;
  const code = await main([]);
  assert.equal(code, 1);
  assert.match(err.join('\n'), /GH_TOKEN/);
});

test('main() --out writes staleness.json and staleness.md', async t => {
  withConsole(t);
  const { mkdtempSync, readFileSync: read, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'factory-staleness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const code = await main(['--fixture', join(FIXTURES, 'synthetic-green'), '--now', '2026-01-02T00:00:00Z', '--out', dir]);
  assert.equal(code, 0);
  const report = JSON.parse(read(join(dir, 'staleness.json'), 'utf8'));
  assert.equal(report.overall, 'GREEN');
  assert.match(read(join(dir, 'staleness.md'), 'utf8'), /Factory staleness/);
});

// ---- the workflow: each job holds only the token scopes it needs, and a replay that wrote no report
// never fails the pull request's check ----

const WORKFLOW = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows', 'factory-staleness.yml'), 'utf8');
const JOBS = WORKFLOW.slice(WORKFLOW.indexOf('\njobs:\n'));
const workflowJob = name => {
  const at = JOBS.indexOf(`\n  ${name}:\n`);
  assert.notEqual(at, -1, `job ${name}`);
  const next = JOBS.slice(at + 1).search(/\n  [a-z][\w-]*:\n/);
  return JOBS.slice(at, next < 0 ? undefined : at + 1 + next);
};
const jobStep = (job, name) => {
  const step = job.split(/\n(?=      - )/).find(s => s.includes(`\n        name: ${name}`) || s.startsWith(`      - name: ${name}`));
  assert.ok(step, `step ${name}`);
  return step;
};
const permissionsOf = job => {
  const m = job.match(/\n    permissions:\n((?:      [a-z-]+: \w+.*\n)+)/);
  assert.ok(m, 'job-level permissions block');
  return m[1].split('\n').filter(Boolean).map(l => l.replace(/#.*/, '').trim()).sort();
};
const runLine = step => {
  const m = step.match(/\n        run: (.+)/);
  assert.ok(m, 'a one-line run:');
  return m[1];
};
// Run a step's command the way the runner's bash does (-e, plus pipefail to be stricter), in a scratch
// working directory, with GITHUB_STEP_SUMMARY pointing at a scratch file.
function runStep(t, command, { report } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-staleness-step-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (report !== undefined) { mkdirSync(join(dir, 'staleness')); writeFileSync(join(dir, 'staleness', 'staleness.md'), report); }
  const summary = join(dir, 'summary.md');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', command], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
  let written = '';
  try { written = readFileSync(summary, 'utf8'); } catch { /* nothing appended */ }
  return { status: result.status, summary: written };
}

test('workflow: no scope by default; the pull-request job gets contents: read only, never a token or a secret', () => {
  assert.match(WORKFLOW, /\npermissions: \{\}\n/);
  const job = workflowJob('tests');
  assert.match(job, /\n    if: github\.event_name == 'pull_request'\n/);
  assert.deepEqual(permissionsOf(job), ['contents: read']);
  assert.doesNotMatch(job, /github\.token|GH_TOKEN|GITHUB_TOKEN|secrets\./);
});

test('workflow: the live probe runs only off a pull request AND on refs/heads/main, with exactly the four read scopes its calls use', () => {
  const job = workflowJob('probe');
  assert.match(job, /\n    if: github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main'\n/);
  assert.deepEqual(permissionsOf(job), ['actions: read', 'contents: read', 'deployments: read', 'pull-requests: read']);
  assert.match(runLine(jobStep(job, 'Live probe')), /^node scripts\/factory-staleness\.mjs --out staleness\/$/);
  assert.doesNotMatch(workflowJob('tests'), /Live probe/);
  assert.doesNotMatch(job, /Fixture replay/);
});

test('workflow: every action is pinned by full commit SHA, and no run: line interpolates an expression', () => {
  const uses = [...WORKFLOW.matchAll(/\n\s+(?:- )?uses: (\S+)/g)].map(m => m[1]);
  assert.ok(uses.length >= 6);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
  // One-line run: only, so the line check below (and the summary-step runs) see the whole command.
  assert.doesNotMatch(WORKFLOW, /\n\s+run: *[|>]/, 'a block-scalar run: would hide its body from these checks');
  for (const line of WORKFLOW.split('\n').filter(l => /^\s+run:/.test(l))) assert.doesNotMatch(line, /\$\{\{/, line);
});

test('workflow: the fixture replay is non-blocking, and a replay that wrote no report leaves a summary line, not a failed check', t => {
  const job = workflowJob('tests');
  assert.match(jobStep(job, 'Fixture replay'), /\n        continue-on-error: true\n/);
  const summary = jobStep(job, 'Step summary');
  assert.match(summary, /\n        if: always\(\)\n/);
  assert.doesNotMatch(summary, /continue-on-error/, 'the summary step itself must not fail, not merely be excused');
  // No report at all (the replay stopped before --out was written): exit 0, and the summary says so.
  const missing = runStep(t, runLine(summary));
  assert.equal(missing.status, 0, 'a missing report must not fail the step');
  assert.match(missing.summary, /fixture replay produced no report/);
  // A report: appended verbatim.
  const present = runStep(t, runLine(summary), { report: '### Factory staleness: RED\n| deploy-drift | RED |\n' });
  assert.equal(present.status, 0);
  assert.equal(present.summary, '### Factory staleness: RED\n| deploy-drift | RED |\n');
});

test('workflow: the live probe\'s summary also names a missing report instead of erroring (the probe step has already failed the job)', t => {
  const summary = jobStep(workflowJob('probe'), 'Step summary');
  assert.match(summary, /\n        if: always\(\)\n/);
  const missing = runStep(t, runLine(summary));
  assert.equal(missing.status, 0);
  assert.match(missing.summary, /live probe produced no report/);
  const present = runStep(t, runLine(summary), { report: 'report body\n' });
  assert.equal(present.summary, 'report body\n');
});
