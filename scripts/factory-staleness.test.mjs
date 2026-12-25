import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  buildReport, deployDriftSignal, everyDailyLab, isUtcIsoTimestamp, labRecordAgeSignal, labRunAgeSignal, main, normalizeRecordPRs, recordPrAgeSignal, renderAlert, renderMarkdown,
} from './factory-staleness.mjs';
import { CADENCE, STALE_AFTER_HOURS } from './lab-health.mjs';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
// The fields a lab-kits.yml run shows to answer the live query (scheduled successes of that workflow);
// a run without any one of them is refused, so every run a test expects to compute states all three.
const LAB_RUN = { conclusion: 'success', event: 'schedule', path: '.github/workflows/lab-kits.yml' };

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
  commit: { sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', commit: { committer: { date: '2026-01-01T00:00:00Z' } } },
  deployments: [{ id: 1, sha: 'd2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2', environment: 'github-pages', created_at: '2026-01-01T00:01:00Z' }],
  statusesById: { 1: [{ state: 'success', created_at: '2026-01-01T00:01:30Z' }] },
  publishRuns: { workflow_runs: [{ id: 9, head_sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', conclusion: 'success' }] },
  ...overrides,
});

test('deployDriftSignal: 29 minutes of drift with a mismatched sha is GREEN, 31 minutes is RED', () => {
  const raw = driftRaw();
  assert.equal(deployDriftSignal(raw, '2026-01-01T00:29:00Z').status, 'GREEN');
  assert.equal(deployDriftSignal(raw, '2026-01-01T00:31:00Z').status, 'RED');
});

test('deployDriftSignal: a matching sha is GREEN no matter how old HEAD is', () => {
  const raw = driftRaw({ deployments: [{ id: 1, sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', environment: 'github-pages', created_at: '2026-01-01T00:01:00Z' }] });
  assert.equal(deployDriftSignal(raw, '2026-06-01T00:00:00Z').status, 'GREEN');
});

test('deployDriftSignal: reports the head/deployed shas, the gap and the publish run conclusion for HEAD', () => {
  const signal = deployDriftSignal(driftRaw(), '2026-01-01T01:00:00Z');
  assert.equal(signal.evidence.headSha, 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1');
  assert.equal(signal.evidence.deployedSha, 'd2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2');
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
  const raw = driftRaw({ commit: { sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', commit: { committer: { date: undefined } } } });
  const signal = deployDriftSignal(raw, '2026-01-01T01:00:00Z');
  assert.equal(signal.status, 'RED');
  assert.equal(signal.evidence.cause, 'unreadable');
});

test('deployDriftSignal: the newest deployment failed and an older one succeeded -- deployedSha is the older sha, not the newest', () => {
  const raw = driftRaw({
    deployments: [
      { id: 1, sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', environment: 'github-pages', created_at: '2026-01-01T02:00:00Z' }, // newest, failed
      { id: 2, sha: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3', environment: 'github-pages', created_at: '2026-01-01T00:00:00Z' }, // older, succeeded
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
  assert.equal(signal.evidence.deployedSha, 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3');
});

test('deployDriftSignal: a publish-runs answer with no workflow_runs array throws (RED/unreadable), never read as "no run for HEAD"', () => {
  // The deployment matches HEAD, so a mutant that defaults the missing list to [] reads this as GREEN.
  const raw = driftRaw({ deployments: [{ id: 1, sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', environment: 'github-pages', created_at: '2026-01-01T00:01:00Z' }], publishRuns: {} });
  assert.throws(() => deployDriftSignal(raw, '2026-01-01T01:00:00Z'), /workflow_runs/);
});

test('deployDriftSignal: a newest deployment whose status entry has no state throws, never skipped to an older success at HEAD', () => {
  // Newest deployment (an older sha, so possibly live and stale) has an unreadable status entry; the
  // next one is HEAD with a success. A mutant that treats [{}] as "not a success" moves on and reads GREEN.
  const raw = driftRaw({
    deployments: [
      { id: 2, sha: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3', environment: 'github-pages', created_at: '2026-01-01T02:00:00Z' },
      { id: 1, sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', environment: 'github-pages', created_at: '2026-01-01T00:01:00Z' },
    ],
    statusesById: { 2: [{}], 1: [{ state: 'success' }] },
  });
  assert.throws(() => deployDriftSignal(raw, '2026-01-01T04:00:00Z'), /deployments\/2\/statuses: an entry has no state/);
});

test('deployDriftSignal: a deployment scanned before the first success with no statuses read at all throws, never counted as "not a success"', () => {
  const raw = driftRaw({
    deployments: [
      { id: 2, sha: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3', environment: 'github-pages', created_at: '2026-01-01T02:00:00Z' },
      { id: 1, sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', environment: 'github-pages', created_at: '2026-01-01T00:01:00Z' },
    ],
    statusesById: { 1: [{ state: 'success' }] },
  });
  assert.throws(() => deployDriftSignal(raw, '2026-01-01T04:00:00Z'), /deployments\/2\/statuses: not read/);
});

test('buildReport: a 200 statuses answer of [{}] on the newest deployment is RED/unreadable, not GREEN off an older deployment at HEAD', async t => {
  const head = 'a'.repeat(40);
  withFetch(t, url => {
    if (url.includes('/deployments/2/statuses')) return new Response(JSON.stringify([{}]), { status: 200 });
    if (url.includes('/deployments/1/statuses')) return new Response(JSON.stringify([{ state: 'success' }]), { status: 200 });
    if (url.includes('/deployments?')) return new Response(JSON.stringify([{ id: 2, sha: 'b'.repeat(40), environment: 'github-pages', created_at: '2026-01-01T02:00:00Z' }, { id: 1, sha: head, environment: 'github-pages', created_at: '2026-01-01T00:01:00Z' }]), { status: 200 });
    if (url.includes('/pulls')) return new Response(JSON.stringify([]), { status: 200 });
    if (url.includes('/commits/main')) return new Response(JSON.stringify({ sha: head, commit: { committer: { date: '2026-01-01T00:00:00Z' } } }), { status: 200 });
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  });
  const drift = (await buildReport({ token: 'tok', now: '2026-01-01T04:00:00Z' })).signals.find(s => s.id === 'deploy-drift');
  assert.equal(drift.status, 'RED');
  assert.equal(drift.evidence.cause, 'unreadable');
});

test('deployDriftSignal: a `waiting` status is read, and is not a success', () => {
  const waiting = { state: 'waiting' }, now = '2026-01-01T04:00:00Z';
  const deployments = [{ id: 2, sha: 'a1'.repeat(20), environment: 'github-pages' }, { id: 1, sha: 'd2'.repeat(20), environment: 'github-pages' }];
  assert.equal(deployDriftSignal(driftRaw({ deployments, statusesById: { 2: [{ state: 'success' }, waiting] } }), now).status, 'GREEN');
  const stuck = deployDriftSignal(driftRaw({ deployments, statusesById: { 2: [waiting], 1: [{ state: 'success' }] } }), now);
  assert.equal(stuck.status, 'RED');
  assert.equal(stuck.evidence.deployedSha, 'd2'.repeat(20));
});

test('deployDriftSignal: an empty or unrecognized status state on the newest deployment throws, never skipped to an older success at HEAD', () => {
  // Same shape as the [{}] case above, with a state that is a string but not one GitHub documents.
  for (const state of ['', 'succes', 'SUCCESS', ' success']) {
    const raw = driftRaw({
      deployments: [
        { id: 2, sha: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3', environment: 'github-pages', created_at: '2026-01-01T02:00:00Z' },
        { id: 1, sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', environment: 'github-pages', created_at: '2026-01-01T00:01:00Z' },
      ],
      statusesById: { 2: [{ state }], 1: [{ state: 'success' }] },
    });
    assert.throws(() => deployDriftSignal(raw, '2026-01-01T04:00:00Z'), /deployments\/2\/statuses: an entry has an unrecognized state/, JSON.stringify(state));
  }
  // Every documented state is still read: a failed/inactive/pending newest deployment moves on to the older success.
  for (const state of ['error', 'failure', 'inactive', 'in_progress', 'queued', 'pending']) {
    const raw = driftRaw({
      deployments: [
        { id: 2, sha: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3', environment: 'github-pages', created_at: '2026-01-01T02:00:00Z' },
        { id: 1, sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', environment: 'github-pages', created_at: '2026-01-01T00:01:00Z' },
      ],
      statusesById: { 2: [{ state }], 1: [{ state: 'success' }] },
    });
    assert.equal(deployDriftSignal(raw, '2026-01-01T04:00:00Z').status, 'GREEN', state);
  }
});

test('deployDriftSignal: a blank head sha, deployment sha, deployment id or publish-run head_sha throws, never compared blank-to-blank', () => {
  const now = '2026-01-01T04:00:00Z';
  // A blank HEAD sha and a blank deployed sha compare equal: without the check this reads GREEN.
  for (const sha of ['', '   ']) {
    const raw = driftRaw({ commit: { sha, commit: { committer: { date: '2026-01-01T00:00:00Z' } } },
      deployments: [{ id: 1, sha, environment: 'github-pages', created_at: '2026-01-01T00:01:00Z' }] });
    assert.throws(() => deployDriftSignal(raw, now), /commits\/main: response has no sha/, JSON.stringify(sha));
    assert.throws(() => deployDriftSignal(driftRaw({ deployments: [{ id: 1, sha, environment: 'github-pages', created_at: '2026-01-01T00:01:00Z' }] }), now),
      /deployments: an entry has no id or sha/, JSON.stringify(sha));
    assert.throws(() => deployDriftSignal(driftRaw({ publishRuns: { workflow_runs: [{ id: 9, head_sha: sha, conclusion: 'success' }] } }), now),
      /publish runs: a run has no head_sha/, JSON.stringify(sha));
  }
  for (const id of ['', ' ', '1', 0, -1, 1.5]) {
    assert.throws(() => deployDriftSignal(driftRaw({ deployments: [{ id, sha: 'd2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2', environment: 'github-pages' }], statusesById: { [id]: [{ state: 'success' }] } }), now),
      /deployments: an entry has no id or sha/, JSON.stringify(id));
  }
});

test('buildReport: a deployment with a non-integer id is RED/unreadable before its id is put in a statuses URL', async t => {
  const head = 'a'.repeat(40);
  const calls = withFetch(t, url => {
    if (url.includes('/statuses')) return new Response(JSON.stringify([{ state: 'success' }]), { status: 200 });
    if (url.includes('/deployments?')) return new Response(JSON.stringify([{ id: '../../commits/main', sha: head, environment: 'github-pages' }]), { status: 200 });
    if (url.includes('/pulls')) return new Response(JSON.stringify([]), { status: 200 });
    if (url.includes('/commits/main')) return new Response(JSON.stringify({ sha: head, commit: { committer: { date: '2026-01-01T00:00:00Z' } } }), { status: 200 });
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  });
  const drift = (await buildReport({ token: 'tok', now: '2026-01-01T04:00:00Z' })).signals.find(s => s.id === 'deploy-drift');
  assert.equal(drift.status, 'RED');
  assert.equal(drift.evidence.cause, 'unreadable');
  assert.equal(calls.filter(c => c.url.includes('/statuses')).length, 0);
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

test('normalizeRecordPRs: an entry with no readable head ref/repo throws (RED/unreadable), never filtered into a GREEN empty queue', () => {
  for (const bad of [{}, { number: 5, head: null }, { number: 5, head: { repo: null } }, { number: 5, head: { ref: 'records/x' } },
    { number: 5, head: { ref: 'records/x', repo: {} } }, { number: 5, head: { ref: 7, repo: null } }]) {
    assert.throws(() => normalizeRecordPRs([bad]), /has no readable head ref\/repo/, JSON.stringify(bad));
  }
  // A deleted source repository (head.repo: null) is the API's real shape: a non-match, not an error.
  assert.deepEqual(normalizeRecordPRs([{ number: 4, head: { ref: 'records/y', repo: null }, created_at: '2026-11-01T00:00:00Z' }]), []);
});

test('normalizeRecordPRs: an empty or whitespace-only head ref or repo name throws, never filtered into a GREEN empty queue', () => {
  // Each is a stale records/x PR whose identifiers were read blank: without the check it fails the
  // same-repo/prefix filter and the queue reads "0 open", GREEN.
  for (const bad of [{ ref: '', repo: { full_name: 'odin-labs-ai/odin-rnd' } }, { ref: '  ', repo: { full_name: 'odin-labs-ai/odin-rnd' } },
    { ref: 'records/x', repo: { full_name: '' } }, { ref: 'records/x', repo: { full_name: ' \t' } }, { ref: '', repo: null }]) {
    assert.throws(() => normalizeRecordPRs([{ number: 5, head: bad, created_at: '2020-01-01T00:00:00Z' }]), /#5 has no readable head ref\/repo/, JSON.stringify(bad));
  }
});

test('buildReport: a 200 open-PR page of [{}] is RED/unreadable, not GREEN with 0 records/* PRs', async t => {
  withFetch(t, url => (url.includes('/pulls')
    ? new Response(JSON.stringify([{}]), { status: 200 })
    : new Response(JSON.stringify({ message: 'not under test' }), { status: 404 })));
  const prs = (await buildReport({ token: 'tok', now: '2026-01-01T00:00:00Z' })).signals.find(s => s.id === 'record-pr-age');
  assert.equal(prs.status, 'RED');
  assert.equal(prs.evidence.cause, 'unreadable');
  // The entry check's own refusal, not some incidental TypeError further down: without the check this
  // entry fails on pr.head.repo with a different message.
  assert.match(prs.evidence.error, /pulls: entry has no readable head ref\/repo/);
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

test('an impossible evidence date (2026-02-31) is RED/unreadable in every signal, never rolled over into 2026-03-03', () => {
  // now is 2026-03-03T01:00Z: Date.parse rolls each 2026-02-31 date over to 2026-03-03 (minutes or an
  // hour earlier), which reads as a fresh, GREEN age or gap.
  const now = '2026-03-03T01:00:00Z';
  const drift = deployDriftSignal(driftRaw({ commit: { sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', commit: { committer: { date: '2026-02-31T00:55:00Z' } } } }), now);
  assert.equal(drift.status, 'RED');
  assert.equal(drift.evidence.cause, 'unreadable');
  const prs = recordPrAgeSignal([{ number: 1, ref: 'records/x', createdAt: '2026-02-31T00:00:00Z' }], now);
  assert.equal(prs.status, 'RED');
  assert.equal(prs.evidence.cause, 'unreadable');
  const lab = labRunAgeSignal({ id: 1, created_at: '2026-02-31T00:00:00Z' }, now);
  assert.equal(lab.status, 'RED');
  assert.equal(lab.evidence.cause, 'unreadable');
  // The API's own spelling of a real instant still reads as before.
  assert.equal(labRunAgeSignal({ id: 1, created_at: '2026-03-03T00:00:00Z' }, now).status, 'GREEN');
});

test('a timestamp of the wrong JSON type (a one-element array) is RED/unreadable in every signal, never coerced to its element', () => {
  // String(["2026-01-01T00:00:00Z"]) and Date.parse of that array both yield the element, so a
  // coercing check reads each of these as a fresh, GREEN age or gap.
  const now = '2026-01-01T01:00:00Z';
  const wrap = text => [text];
  assert.equal(isUtcIsoTimestamp(wrap(now)), false);
  assert.equal(isUtcIsoTimestamp({ toString: () => now }), false);
  const drift = deployDriftSignal(driftRaw({ commit: { sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', commit: { committer: { date: wrap('2026-01-01T00:55:00Z') } } } }), now);
  assert.equal(drift.status, 'RED');
  assert.equal(drift.evidence.cause, 'unreadable');
  const prs = recordPrAgeSignal([{ number: 1, ref: 'records/x', createdAt: wrap('2026-01-01T00:30:00Z') }], now);
  assert.equal(prs.status, 'RED');
  assert.equal(prs.evidence.cause, 'unreadable');
  const lab = labRunAgeSignal({ id: 1, created_at: wrap('2026-01-01T00:30:00Z') }, now);
  assert.equal(lab.status, 'RED');
  assert.equal(lab.evidence.cause, 'unreadable');
  // The clock itself, if handed in as an array, is the same refusal.
  assert.equal(labRunAgeSignal({ id: 1, created_at: '2026-01-01T00:30:00Z' }, wrap(now)).evidence.cause, 'unreadable');
});

// ---- buildReport: one signal's read failure never drops the other two ----

test('buildReport: a 500 on the deployments call is this signal\'s own RED/unreadable row; the other two still compute', async t => {
  withFetch(t, url => (url.includes('/deployments')
    ? new Response(JSON.stringify({ message: 'boom' }), { status: 500 })
    : url.includes('/pulls')
      ? new Response(JSON.stringify([]), { status: 200 })
      : url.includes('/commits/main')
        ? new Response(JSON.stringify({ sha: 'e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4', commit: { committer: { date: '2026-01-01T00:00:00Z' } } }), { status: 200 })
        : new Response(JSON.stringify({ workflow_runs: [{ id: 1, created_at: '2026-01-01T00:00:00Z', ...LAB_RUN }] }), { status: 200 })));
  const report = await buildReport({ token: 'tok', now: '2026-01-01T01:00:00Z' });
  assert.equal(report.signals.length, 4);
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
      ? new Response(JSON.stringify([{ id: 1, sha: 'e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4', environment: 'github-pages', created_at: '2026-01-01T00:00:30Z' }, { id: 2, sha: 'f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5', environment: 'github-pages', created_at: '2026-01-01T00:00:00Z' }]), { status: 200 })
      : url.includes('/pulls')
        ? new Response(JSON.stringify([]), { status: 200 })
        : url.includes('/commits/main')
          ? new Response(JSON.stringify({ sha: 'e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4', commit: { committer: { date: '2026-01-01T00:00:00Z' } } }), { status: 200 })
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
      const all = [1, 2, 3, 4].map(id => ({ id, sha: head, environment: 'github-pages', created_at: '2026-01-01T00:00:00Z' }));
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
  const calls = withFetch(t, url => (url.includes('/pulls')
    ? new Response(JSON.stringify(full), { status: 200 })
    : new Response(JSON.stringify({ message: 'not under test' }), { status: 404 })));
  const report = await buildReport({ token: 'tok', now: '2026-01-01T00:00:00Z' });
  const prs = report.signals.find(s => s.id === 'record-pr-age');
  assert.equal(prs.status, 'RED');
  assert.equal(prs.evidence.cause, 'unreadable');
  assert.match(prs.evidence.error, /refusing a partial read/);
  assert.equal(calls.filter(c => c.url.includes('/pulls')).length, 11, 'ten full pages, then one more to see the list goes on');
});

test('buildReport: exactly ten full pages of open PRs (1,000) and an empty page 11 is a complete read, not a refusal', async t => {
  // Every PR is fresh (1h old), so the complete read is GREEN; a mutant that refuses right after page
  // ten without looking at page 11 reads this as RED/unreadable.
  const pageOf = n => Array.from({ length: 100 }, (_, i) => ({ number: n * 100 + i, created_at: '2026-01-01T00:00:00Z',
    head: { ref: i === 0 ? `records/p${n}` : `feature/${n}-${i}`, repo: { full_name: 'odin-labs-ai/odin-rnd' } } }));
  const calls = withFetch(t, url => {
    if (!url.includes('/pulls')) return new Response(JSON.stringify({ message: 'not under test' }), { status: 404 });
    const page = Number(new URL(url).searchParams.get('page'));
    return new Response(JSON.stringify(page <= 10 ? pageOf(page) : []), { status: 200 });
  });
  const prs = (await buildReport({ token: 'tok', now: '2026-01-01T01:00:00Z' })).signals.find(s => s.id === 'record-pr-age');
  assert.equal(prs.evidence.cause, undefined, prs.evidence.error);
  assert.equal(prs.status, 'GREEN');
  assert.equal(prs.evidence.prs.length, 10, 'one records/* PR from each of the ten pages');
  assert.equal(calls.filter(c => c.url.includes('/pulls')).length, 11);
});

test('buildReport: ten full pages and a PARTLY filled page 11 (1,001 open PRs) is still a refused read, never 1,000 reported as all', async t => {
  // Page 11 holds one stale records/* PR. A mutant that treats any short page 11 as "the list ended"
  // drops it and reads the 1,000 fresh PRs as GREEN.
  const full = Array.from({ length: 100 }, (_, i) => ({ number: i, created_at: '2026-01-01T00:00:00Z', head: { ref: `feature/${i}`, repo: { full_name: 'odin-labs-ai/odin-rnd' } } }));
  const tail = [{ number: 7, created_at: '2025-12-01T00:00:00Z', head: { ref: 'records/stale', repo: { full_name: 'odin-labs-ai/odin-rnd' } } }];
  withFetch(t, url => {
    if (!url.includes('/pulls')) return new Response(JSON.stringify({ message: 'not under test' }), { status: 404 });
    return new Response(JSON.stringify(Number(new URL(url).searchParams.get('page')) <= 10 ? full : tail), { status: 200 });
  });
  const prs = (await buildReport({ token: 'tok', now: '2026-01-01T01:00:00Z' })).signals.find(s => s.id === 'record-pr-age');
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
    return new Response(JSON.stringify({ workflow_runs: [{ id: 1, created_at: '2026-01-01T00:00:00Z', ...LAB_RUN }] }), { status: 200 });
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
  assert.equal(report.signals.length, 4);
  for (const s of report.signals.filter(s => s.id !== 'lab-record-age')) { // that one makes no call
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

// The replay must prove the captured drift itself, not just three statuses: an unreadable deployment or
// PR input is also RED, so every number below is worked out by hand from the fixture's timestamps, and
// no signal may carry an unreadable cause.
async function replayDrift(t, fixtureDir) {
  const { out } = withConsole(t);
  const dir = mkdtempSync(join(tmpdir(), 'factory-staleness-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const argv = ['--fixture', fixtureDir, '--now', '2026-12-05T02:28:08Z'];
  const code = await main([...argv, '--out', dir]);
  // The same replay without --out, as a person runs it: the markdown goes to stdout instead.
  const printedCode = await main(argv);
  return { code, printedCode, printed: out.join('\n'), report: JSON.parse(readFileSync(join(dir, 'staleness.json'), 'utf8')), md: readFileSync(join(dir, 'staleness.md'), 'utf8') };
}

function assertCapturedDrift({ code, printedCode, printed, report, md }) {
  assert.equal(code, 1);
  assert.equal(printedCode, 1);
  assert.equal(report.overall, 'RED');
  for (const s of report.signals) assert.equal(s.evidence.cause, undefined, `${s.id}: ${s.evidence.error ?? s.evidence.reason}`);
  const [drift, prs, lab, record] = ['deploy-drift', 'record-pr-age', 'lab-run-age', 'lab-record-age'].map(id => report.signals.find(s => s.id === id));
  // HEAD 0621d03 committed 2026-12-02T09:26:01Z; newest successful deployment 91d4c8a; gap to now = 3902.1m.
  assert.equal(drift.status, 'RED');
  assert.equal(drift.evidence.headSha, '0621d03ecc8c4d89ce7c499a572f08c1b13b2064');
  assert.equal(drift.evidence.deployedSha, '91d4c8a7c89ff1b4508fcf3753e234242870b07c');
  assert.equal(drift.evidence.gapMinutes, 3902);
  assert.deepEqual(drift.evidence.publishRunForHead, { id: 46850943668, conclusion: 'cancelled' });
  // #339 opened 2026-12-03T05:43:45Z (44.74h), #340 opened 05:54:47Z (44.56h): both over 3h, oldest first.
  assert.equal(prs.status, 'RED');
  assert.deepEqual(prs.evidence.prs.map(p => [p.number, p.ageHours, p.over]), [[339, 44.7, true], [340, 44.6, true]]);
  // lab-kits.yml's last scheduled success 2026-12-04T04:43:24Z: 21.75h, under 26h.
  assert.equal(lab.status, 'GREEN');
  assert.equal(lab.evidence.runId, 47268643749);
  assert.equal(lab.evidence.ageHours, 21.7);
  // Newest counted runs at that HEAD: red-build 2026-11-28T16:58:46Z ... review 2026-12-02T05:45:30Z, all over 24h.
  assert.equal(record.status, 'RED');
  assert.deepEqual(record.evidence.labs.map(l => [l.lab, l.ageHours, l.over]), [['red-build', 153.5, true], ['measured-blind', 135.1, true], ['rogue', 117, true], ['review', 68.7, true]]);
  assert.match(md, /^### Factory staleness: .*RED$/m);
  assert.match(md, /deploy-drift \| .*RED \| deployed 91d4c8a vs head 0621d03, gap 3902m/);
  assert.match(md, /record-pr-age \| .*RED \| 2 open records\/\* PR\(s\), oldest 44\.7h/);
  assert.match(md, /lab-run-age \| .*GREEN \| 21\.7h since lab-kits\.yml's last scheduled success/);
  // Without --out, stdout carries exactly the report --out writes (the file adds one trailing newline).
  assert.equal(printed, md.replace(/\n$/, ''));
}

test('main() --fixture 2026-12-05-drift --now 2026-12-05T02:28:08Z: the captured drift, number for number, no unreadable input', async t => {
  assertCapturedDrift(await replayDrift(t, join(FIXTURES, '2026-12-05-drift')));
});

test('main() fixture replay: the same assertions refuse a copy of the fixture with its deployment and PR inputs removed', async t => {
  // Without these inputs both signals are still RED (unreadable) and the lab row still GREEN, exit 1 --
  // the replay above must not be satisfiable that way.
  const copy = mkdtempSync(join(tmpdir(), 'factory-staleness-fixture-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  for (const f of ['commit-main.json', 'deployment-statuses.json', 'publish-runs.json', 'lab-kits-runs.json', 'lab-health.json']) {
    writeFileSync(join(copy, f), readFileSync(join(FIXTURES, '2026-12-05-drift', f)));
  }
  const replay = await replayDrift(t, copy);
  assert.equal(replay.code, 1);
  assert.equal(replay.report.signals.find(s => s.id === 'lab-run-age').status, 'GREEN');
  assert.throws(() => assertCapturedDrift(replay));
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

test('main() refuses a --now that Date.parse accepts but is not a UTC ISO 8601 timestamp, or names a rolled-over date', async t => {
  // One capture for the whole test: t.after hooks run first-registered-first, so a capture per loop
  // pass would restore the real console and then put a later pass's fake back over it.
  const { err } = withConsole(t);
  for (const now of ['January 1, 2026 00:00:00 GMT', '2026-01-02', '2026-01-02T00:00:00+01:00', '2026-02-31T00:00:00Z', '2026-01-02T24:00:00Z']) {
    err.length = 0;
    const code = await main(['--fixture', join(FIXTURES, 'synthetic-green'), '--now', now]);
    assert.equal(code, 2, now);
    assert.match(err.join('\n'), /--now is not a UTC ISO 8601 timestamp/, now);
  }
  // The spellings the workflow and the tests use are still taken.
  for (const now of ['2026-01-02T00:00:00Z', '2026-01-02T00:00:00.000Z']) {
    assert.equal(await main(['--fixture', join(FIXTURES, 'synthetic-green'), '--now', now]), 0, now);
  }
});

test('main() refuses a value flag with no value (exit 2) instead of falling back to the wall clock or the live network', async t => {
  const { err } = withConsole(t); // one capture each for the whole test (see the --now test above)
  const calls = withFetch(t, () => { throw new Error('no network call expected'); });
  for (const argv of [['--fixture', join(FIXTURES, 'synthetic-green'), '--now'], ['--now', '2026-01-02T00:00:00Z', '--fixture'],
    ['--fixture', '--now', '2026-01-02T00:00:00Z'], ['--fixture', join(FIXTURES, 'synthetic-green'), '--now', '2026-01-02T00:00:00Z', '--out']]) {
    err.length = 0;
    assert.equal(await main(argv), 2, argv.join(' '));
    assert.match(err.join('\n'), /needs a value/, argv.join(' '));
    assert.equal(calls.length, 0);
  }
});

test('main() refuses an EMPTY --fixture or --out value (exit 2) instead of reading the live network or printing to stdout', async t => {
  const { out, err } = withConsole(t);
  const calls = withFetch(t, () => { throw new Error('no network call expected'); });
  const saved = process.env.GH_TOKEN;
  t.after(() => { if (saved === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = saved; });
  process.env.GH_TOKEN = 'tok'; // with a token, an empty --fixture would otherwise fall through to live reads
  for (const argv of [['--fixture', '', '--now', '2026-01-02T00:00:00Z'], ['--fixture', join(FIXTURES, 'synthetic-green'), '--now', '2026-01-02T00:00:00Z', '--out', ''],
    ['--fixture', join(FIXTURES, 'synthetic-green'), '--now', '']]) {
    err.length = 0;
    assert.equal(await main(argv), 2, JSON.stringify(argv));
    assert.match(err.join('\n'), /needs a value/, JSON.stringify(argv));
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(out, [], 'nothing printed in place of a report file');
});

test('main() fixture replay: a lab-kits fixture whose workflow_runs is not an array is RED/unreadable, as the live read is', async t => {
  withConsole(t);
  const copy = mkdtempSync(join(tmpdir(), 'factory-staleness-fixture-'));
  const dir = mkdtempSync(join(tmpdir(), 'factory-staleness-out-'));
  t.after(() => { rmSync(copy, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); });
  for (const f of ['commit-main.json', 'deployments.json', 'deployment-statuses.json', 'publish-runs.json', 'pulls.json', 'lab-health.json']) {
    writeFileSync(join(copy, f), readFileSync(join(FIXTURES, 'synthetic-green', f)));
  }
  // An object with a "0" key: workflow_runs?.[0] still finds a fresh run here and would read GREEN.
  const run = JSON.parse(readFileSync(join(FIXTURES, 'synthetic-green', 'lab-kits-runs.json'), 'utf8')).workflow_runs[0];
  writeFileSync(join(copy, 'lab-kits-runs.json'), JSON.stringify({ workflow_runs: { 0: run } }));
  assert.equal(await main(['--fixture', copy, '--now', '2026-01-02T00:00:00Z', '--out', dir]), 1);
  const lab = JSON.parse(readFileSync(join(dir, 'staleness.json'), 'utf8')).signals.find(s => s.id === 'lab-run-age');
  assert.equal(lab.status, 'RED');
  assert.match(lab.evidence.error, /lab-kits runs: response has no workflow_runs array/);
});

test('identifiers carrying a control, format or line look-alike character (U+0085, which trim() keeps) are refused, never compared or filtered', () => {
  const now = '2026-01-01T04:00:00Z';
  // A U+0085 HEAD sha and the same deployed sha compare equal: without the check this reads GREEN.
  for (const sha of ['\u0085', '\u200b', 'a\u0085']) {
    assert.throws(() => deployDriftSignal(driftRaw({ commit: { sha, commit: { committer: { date: '2026-01-01T00:00:00Z' } } },
      deployments: [{ id: 1, sha, environment: 'github-pages' }] }), now), /commits\/main: response has no sha/, JSON.stringify(sha));
    assert.throws(() => deployDriftSignal(driftRaw({ publishRuns: { workflow_runs: [{ id: 9, head_sha: sha }] } }), now), /publish runs: a run has no head_sha/);
  }
  // A padded ref or repo name is not a value git or GitHub produces: refused, not filtered out of the queue.
  for (const head of [{ ref: ' records/x', repo: { full_name: 'odin-labs-ai/odin-rnd' } }, { ref: 'records/x', repo: { full_name: 'odin-labs-ai/odin-rnd ' } },
    { ref: 'records/x\t', repo: null }, { ref: 'records/x', repo: { full_name: '\u0085' } }]) {
    assert.throws(() => normalizeRecordPRs([{ number: 6, head, created_at: '2020-01-01T00:00:00Z' }]), /#6 has no readable head ref\/repo/, JSON.stringify(head));
  }
  // GitHub repository names are case-insensitive: a differently cased name of this repo is still this repo.
  assert.deepEqual(normalizeRecordPRs([{ number: 7, head: { ref: 'records/x', repo: { full_name: 'ODIN-LABS-AI/Odin-Rnd' } }, created_at: '2020-01-01T00:00:00Z' }]).map(p => p.number), [7]);
});

test('a deployment id listed twice is refused, in the pure signal and before a second statuses read overwrites the first', async t => {
  const head = 'a'.repeat(40);
  // Pure: the first listing of id 1 is a failure, so the scan reaches the repeat of the same id.
  assert.throws(() => deployDriftSignal(driftRaw({ deployments: [{ id: 1, sha: 'b'.repeat(40), environment: 'github-pages' }, { id: 1, sha: head, environment: 'github-pages' }], statusesById: { 1: [{ state: 'failure' }] } }), '2026-01-01T04:00:00Z'),
    /id 1 is listed twice/);
  // Live: the first read of id 1 is unreadable ("succes"), the second a success; without the refusal
  // the second overwrites the first and the signal reads GREEN.
  let n = 0;
  withFetch(t, url => {
    if (url.includes('/statuses')) return new Response(JSON.stringify([{ state: ++n === 1 ? 'succes' : 'success' }]), { status: 200 });
    if (url.includes('/deployments?')) return new Response(JSON.stringify([{ id: 1, sha: head, environment: 'github-pages' }, { id: 1, sha: head, environment: 'github-pages' }]), { status: 200 });
    if (url.includes('/pulls')) return new Response(JSON.stringify([]), { status: 200 });
    if (url.includes('/commits/main')) return new Response(JSON.stringify({ sha: head, commit: { committer: { date: '2026-01-01T00:00:00Z' } } }), { status: 200 });
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  });
  const drift = (await buildReport({ token: 'tok', now: '2026-01-01T04:00:00Z' })).signals.find(s => s.id === 'deploy-drift');
  assert.equal(drift.status, 'RED');
  assert.equal(drift.evidence.cause, 'unreadable');
});

test('a deployment id repeated PAST the first success, with a different sha, is refused -- in the pure signal and before any statuses read', async t => {
  const head = 'a'.repeat(40);
  const now = '2026-01-01T04:00:00Z';
  // The first listing of id 1 is a success at HEAD, so a scan that stops there never sees the second
  // listing of the same id at another sha: without a whole-list check this reads GREEN.
  const deployments = [{ id: 1, sha: head, environment: 'github-pages' }, { id: 1, sha: 'b'.repeat(40), environment: 'github-pages' }];
  const raw = driftRaw({ commit: { sha: head, commit: { committer: { date: '2026-01-01T00:00:00Z' } } }, deployments, statusesById: { 1: [{ state: 'success' }] } });
  assert.throws(() => deployDriftSignal(raw, now), /id 1 is listed twice/);
  // Same for an unreadable entry past the first success: every listed entry is checked, not only scanned ones.
  assert.throws(() => deployDriftSignal({ ...raw, deployments: [{ id: 1, sha: head, environment: 'github-pages' }, { id: 2, sha: '', environment: 'github-pages' }] }, now), /an entry has no id or sha/);
  // Live: refused before any statuses read, so the early stop never hides the repeat.
  const calls = withFetch(t, url => {
    if (url.includes('/statuses')) return new Response(JSON.stringify([{ state: 'success' }]), { status: 200 });
    if (url.includes('/deployments?')) return new Response(JSON.stringify(deployments), { status: 200 });
    if (url.includes('/pulls')) return new Response(JSON.stringify([]), { status: 200 });
    if (url.includes('/commits/main')) return new Response(JSON.stringify({ sha: head, commit: { committer: { date: '2026-01-01T00:00:00Z' } } }), { status: 200 });
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  });
  const drift = (await buildReport({ token: 'tok', now })).signals.find(s => s.id === 'deploy-drift');
  assert.equal(drift.status, 'RED');
  assert.equal(drift.evidence.cause, 'unreadable');
  assert.match(drift.evidence.error, /id 1 is listed twice/);
  assert.equal(calls.filter(c => c.url.includes('/statuses')).length, 0);
});

test('a same-repo head ref that is blank or padded only in non-ASCII whitespace or format characters (U+00A0 and siblings) is refused, never filtered into a GREEN empty queue', async t => {
  // Each is legal to git (only ASCII control, space and DEL are forbidden), so the ASCII check alone passes it.
  for (const ref of ['\u00a0', '\u3000', '\ufeff', '\u200b', '\u00a0\u200b\u3000', '\u00a0records/x', 'records/x\u00a0', 'records/x\u200b']) {
    assert.throws(() => normalizeRecordPRs([{ number: 8, head: sameRepoHead(ref), created_at: '2020-01-01T00:00:00Z' }]),
      /#8 has a blank or padded head ref/, JSON.stringify(ref));
  }
  // Through buildReport: a stale PR whose ref reads U+00A0 is RED/unreadable, not "0 open records/* PRs".
  withFetch(t, url => (url.includes('/pulls')
    ? new Response(JSON.stringify([{ number: 8, head: sameRepoHead('\u00a0'), created_at: '2020-01-01T00:00:00Z' }]), { status: 200 })
    : new Response(JSON.stringify({ message: 'not under test' }), { status: 404 })));
  const prs = (await buildReport({ token: 'tok', now: '2026-01-01T00:00:00Z' })).signals.find(s => s.id === 'record-pr-age');
  assert.equal(prs.status, 'RED');
  assert.equal(prs.evidence.cause, 'unreadable');
  // A non-ASCII letter is an ordinary ref, read as written and counted.
  assert.deepEqual(normalizeRecordPRs([
    { number: 9, head: sameRepoHead('records/caf\u00e9'), created_at: '2020-01-01T00:00:00Z' },
    { number: 10, head: sameRepoHead('records/\u65e5\u672c'), created_at: '2020-01-01T00:00:00Z' },
    { number: 11, head: sameRepoHead('records/a\u00a0b'), created_at: '2020-01-01T00:00:00Z' },
  ]).map(p => p.number), [9, 10, 11]);
  // A fork's or a deleted source's head never counts whatever its ref reads, so an odd ref there is not a refusal.
  assert.deepEqual(normalizeRecordPRs([
    { number: 12, head: { ref: '\u00a0', repo: { full_name: 'someone-else/odin-rnd' } }, created_at: '2020-01-01T00:00:00Z' },
    { number: 13, head: { ref: '\u00a0', repo: null }, created_at: '2020-01-01T00:00:00Z' },
  ]), []);
});

test('a visible symbol at the end of a same-repo ref (U+2424, which only the markdown renderer neutralizes) is an ordinary ref, not a refusal', () => {
  assert.deepEqual(normalizeRecordPRs([
    { number: 14, head: sameRepoHead('feature/show-\u2424'), created_at: '2020-01-01T00:00:00Z' },
    { number: 15, head: sameRepoHead('records/x-\u2424'), created_at: '2020-01-01T00:00:00Z' },
  ]).map(p => p.number), [15]);
});

test('an answer that contradicts its own query filter is refused: a non-github-pages deployment, a non-scheduled lab-kits run', async t => {
  const now = '2026-01-01T04:00:00Z';
  // A staging success at HEAD would otherwise stand in for a github-pages deployment and read GREEN.
  const raw = driftRaw({ deployments: [{ id: 1, sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', environment: 'staging' }] });
  assert.throws(() => deployDriftSignal(raw, now), /id 1 is not a github-pages deployment/);
  assert.equal(deployDriftSignal(driftRaw({ deployments: [{ id: 1, sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', environment: 'github-pages' }] }), now).status, 'GREEN');
  // A fresh manual run would otherwise be aged as the last scheduled success and read GREEN.
  const { out } = withConsole(t);
  const copy = mkdtempSync(join(tmpdir(), 'factory-staleness-fixture-'));
  const dir = mkdtempSync(join(tmpdir(), 'factory-staleness-out-'));
  t.after(() => { rmSync(copy, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); });
  for (const f of ['commit-main.json', 'deployments.json', 'deployment-statuses.json', 'publish-runs.json', 'pulls.json', 'lab-health.json']) {
    writeFileSync(join(copy, f), readFileSync(join(FIXTURES, 'synthetic-green', f)));
  }
  const run = JSON.parse(readFileSync(join(FIXTURES, 'synthetic-green', 'lab-kits-runs.json'), 'utf8')).workflow_runs[0];
  writeFileSync(join(copy, 'lab-kits-runs.json'), JSON.stringify({ workflow_runs: [{ ...run, event: 'workflow_dispatch' }] }));
  assert.equal(await main(['--fixture', copy, '--now', '2026-01-02T00:00:00Z', '--out', dir]), 1);
  const lab = JSON.parse(readFileSync(join(dir, 'staleness.json'), 'utf8')).signals.find(s => s.id === 'lab-run-age');
  assert.equal(lab.status, 'RED');
  assert.match(lab.evidence.error, /the newest run is not a scheduled run/);
  // The same run with event "schedule" still computes.
  writeFileSync(join(copy, 'lab-kits-runs.json'), JSON.stringify({ workflow_runs: [{ ...run, event: 'schedule' }] }));
  assert.equal(await main(['--fixture', copy, '--now', '2026-01-02T00:00:00Z', '--out', dir]), 0);
  assert.deepEqual(out, []);
});

// A live answer whose deployments and lab-kits run are otherwise current, with HEAD deployed: GREEN
// unless an override leaves out a field the query filters on. Called several times in one test, so it
// restores fetch itself after each report rather than stacking withFetch hooks.
async function liveAnswers({ deployments, labRun }) {
  const head = 'a'.repeat(40);
  const real = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = String(input);
    if (/\/deployments\/\d+\/statuses/.test(url)) return new Response(JSON.stringify([{ state: 'success' }]), { status: 200 });
    if (url.includes('/deployments?')) return new Response(JSON.stringify(deployments(head)), { status: 200 });
    if (url.includes('/pulls')) return new Response(JSON.stringify([]), { status: 200 });
    if (url.includes('/commits/main')) return new Response(JSON.stringify({ sha: head, commit: { committer: { date: '2026-01-01T00:00:00Z' } } }), { status: 200 });
    if (url.includes('/publish.yml/')) return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    if (url.includes('/lab-kits.yml/')) return new Response(JSON.stringify({ workflow_runs: [labRun] }), { status: 200 });
    return new Response(JSON.stringify({ message: `unexpected ${url}` }), { status: 404 });
  };
  try {
    return await buildReport({ token: 'tok', now: '2026-01-01T05:00:00Z' });
  } finally {
    globalThis.fetch = real;
  }
}
const pagesDeployments = head => [1, 2].map(id => ({ id, sha: head, environment: 'github-pages', created_at: '2026-01-01T00:00:00Z' }));
const freshLabRun = { id: 1, created_at: '2026-01-01T04:00:00Z', ...LAB_RUN };
const signal = (report, id) => report.signals.find(s => s.id === id);

test('live: deployments and a lab-kits run with every queried field are GREEN (the baseline the refusals below differ from)', async t => {
  const report = await liveAnswers({ deployments: pagesDeployments, labRun: freshLabRun });
  assert.equal(signal(report, 'deploy-drift').status, 'GREEN');
  assert.equal(signal(report, 'lab-run-age').status, 'GREEN');
});

test('live: a deployment with no environment field is RED/unreadable naming the field, never GREEN (the id+sha shape a lookback test once read as GREEN)', async t => {
  // Every deployment lacks it, as the three-failed-redeploys test's answer once did.
  let report = await liveAnswers({ deployments: head => pagesDeployments(head).map(({ environment, ...d }) => d), labRun: freshLabRun });
  assert.equal(signal(report, 'deploy-drift').status, 'RED');
  assert.equal(signal(report, 'deploy-drift').evidence.cause, 'unreadable');
  assert.match(signal(report, 'deploy-drift').evidence.error, /deployments: id 1 has no environment field/);
  // Only the one past the first success lacks it: the whole list is checked, not only what the scan reaches.
  report = await liveAnswers({ deployments: head => pagesDeployments(head).map((d, i) => (i === 1 ? { id: d.id, sha: d.sha } : d)), labRun: freshLabRun });
  assert.equal(signal(report, 'deploy-drift').status, 'RED');
  assert.match(signal(report, 'deploy-drift').evidence.error, /deployments: id 2 has no environment field/);
  // A null environment is not github-pages either.
  report = await liveAnswers({ deployments: head => pagesDeployments(head).map(d => ({ ...d, environment: null })), labRun: freshLabRun });
  assert.match(signal(report, 'deploy-drift').evidence.error, /deployments: id 1 is not a github-pages deployment/);
});

test('live: a lab-kits run missing any one queried field (conclusion, event, path) is RED/unreadable naming that field, never GREEN', async t => {
  for (const field of Object.keys(LAB_RUN)) {
    const { [field]: _, ...run } = freshLabRun;
    const lab = signal(await liveAnswers({ deployments: pagesDeployments, labRun: run }), 'lab-run-age');
    assert.equal(lab.status, 'RED', field);
    assert.equal(lab.evidence.cause, 'unreadable', field);
    assert.match(lab.evidence.error, new RegExp(`lab-kits runs: the newest run has no ${field} field`), field);
  }
  // The created_at-only shape the 500-on-deployments test once expected GREEN from.
  const bare = signal(await liveAnswers({ deployments: pagesDeployments, labRun: { id: 1, created_at: '2026-01-01T04:00:00Z' } }), 'lab-run-age');
  assert.equal(bare.status, 'RED');
  assert.match(bare.evidence.error, /has no conclusion field/);
  // A run of another workflow contradicts the per-workflow query.
  const other = signal(await liveAnswers({ deployments: pagesDeployments, labRun: { ...freshLabRun, path: '.github/workflows/publish.yml' } }), 'lab-run-age');
  assert.match(other.evidence.error, /the newest run is not a lab-kits\.yml run/);
});

test('fixture replay: a captured answer missing any one queried field is refused as the live read is, never filled in by default', async t => {
  withConsole(t);
  const copy = mkdtempSync(join(tmpdir(), 'factory-staleness-fixture-'));
  const dir = mkdtempSync(join(tmpdir(), 'factory-staleness-out-'));
  t.after(() => { rmSync(copy, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); });
  const green = name => readFileSync(join(FIXTURES, 'synthetic-green', name), 'utf8');
  const replay = async (deployments, labRuns) => {
    for (const f of ['commit-main.json', 'deployment-statuses.json', 'publish-runs.json', 'pulls.json', 'lab-health.json']) writeFileSync(join(copy, f), green(f));
    writeFileSync(join(copy, 'deployments.json'), deployments);
    writeFileSync(join(copy, 'lab-kits-runs.json'), labRuns);
    const code = await main(['--fixture', copy, '--now', '2026-01-02T00:00:00Z', '--out', dir]);
    return { code, report: JSON.parse(readFileSync(join(dir, 'staleness.json'), 'utf8')) };
  };
  // The unchanged fixture is GREEN, so each refusal below is the one removed field.
  assert.equal((await replay(green('deployments.json'), green('lab-kits-runs.json'))).code, 0);
  // One fixture per missing field: the deployment's environment, then each of the run's three.
  const deployments = JSON.parse(green('deployments.json'));
  let { code, report } = await replay(JSON.stringify(deployments.map(({ environment, ...d }) => d)), green('lab-kits-runs.json'));
  assert.equal(code, 1);
  assert.equal(signal(report, 'deploy-drift').status, 'RED');
  assert.match(signal(report, 'deploy-drift').evidence.error, /has no environment field/);
  assert.equal(signal(report, 'lab-run-age').status, 'GREEN', 'only the deployment field was removed');
  const run = JSON.parse(green('lab-kits-runs.json')).workflow_runs[0];
  for (const field of Object.keys(LAB_RUN)) {
    const { [field]: _, ...without } = run;
    ({ code, report } = await replay(green('deployments.json'), JSON.stringify({ workflow_runs: [without] })));
    assert.equal(code, 1, field);
    assert.equal(signal(report, 'lab-run-age').status, 'RED', field);
    assert.match(signal(report, 'lab-run-age').evidence.error, new RegExp(`has no ${field} field`), field);
    assert.equal(signal(report, 'deploy-drift').status, 'GREEN', `${field}: only the run field was removed`);
  }
});

test('a head ref git itself refuses, or a repo name that is not exactly owner/name, is refused, never filtered into a GREEN empty queue', () => {
  // Each is a stale records/x PR read malformed: without the check it fails the prefix or the repo
  // compare and the queue reads "0 open", GREEN. Every ref here is one git check-ref-format refuses.
  for (const ref of ['/records/x', 'records/x/', 'records//x', 'records/../x', 'records/.x', 'records/x.lock', 'records/x.', 'records/a@{b',
    'records/a~1', 'records/a^', 'records/a:b', 'records/a?', 'records/a*', 'records/a[b', 'records/a\\b']) {
    assert.throws(() => normalizeRecordPRs([{ number: 16, head: sameRepoHead(ref), created_at: '2020-01-01T00:00:00Z' }]), /#16 has no readable head ref\/repo/, JSON.stringify(ref));
  }
  for (const full_name of ['odin-labs-ai/odin-rnd/', '/odin-labs-ai/odin-rnd', 'odin-labs-ai//odin-rnd', 'odin-labs-ai', 'odin-labs-ai/odin-rnd/x', 'odin-labs-ai/odin rnd']) {
    assert.throws(() => normalizeRecordPRs([{ number: 17, head: { ref: 'records/x', repo: { full_name } }, created_at: '2020-01-01T00:00:00Z' }]),
      /#17 has no readable head ref\/repo/, full_name);
  }
  // Refs git takes stay ordinary: an "@" not followed by "{", ".lock" not at a component end, a dot inside a name.
  assert.deepEqual(normalizeRecordPRs(['records/a@b', 'records/x.lockx', 'records/a.b', 'records/-x'].map((ref, i) =>
    ({ number: 20 + i, head: sameRepoHead(ref), created_at: '2020-01-01T00:00:00Z' }))).map(p => p.number), [20, 21, 22, 23]);
  assert.deepEqual(normalizeRecordPRs([{ number: 30, head: { ref: 'records/x', repo: { full_name: 'some_one.else/odin-rnd.fork' } }, created_at: '2020-01-01T00:00:00Z' }]), []);
});

test('a sha that is not 40 or 64 lowercase hex characters is refused -- the same junk head and deployed sha never compare equal into GREEN', () => {
  const now = '2026-01-01T04:00:00Z';
  for (const sha of ['?', 'x', 'HEAD', 'A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), 'g'.repeat(40)]) {
    // Head and deployed sha are the same junk token: without the check this reads "deployed matches head", GREEN.
    assert.throws(() => deployDriftSignal(driftRaw({ commit: { sha, commit: { committer: { date: '2026-01-01T00:00:00Z' } } },
      deployments: [{ id: 1, sha, environment: 'github-pages' }] }), now), /commits\/main: response has no sha/, sha);
    assert.throws(() => deployDriftSignal(driftRaw({ deployments: [{ id: 1, sha, environment: 'github-pages' }] }), now), /an entry has no id or sha/, sha);
    assert.throws(() => deployDriftSignal(driftRaw({ publishRuns: { workflow_runs: [{ id: 9, head_sha: sha }] } }), now), /publish runs: a run has no head_sha/, sha);
  }
  // Past the first success too: the whole list is checked.
  assert.throws(() => deployDriftSignal(driftRaw({ deployments: [{ id: 1, sha: 'd2'.repeat(20), environment: 'github-pages' }, { id: 2, sha: '?', environment: 'github-pages' }] }), now), /an entry has no id or sha/);
  // A SHA-256 object name (64 hex) is a real sha.
  const sha = 'b'.repeat(64);
  assert.equal(deployDriftSignal(driftRaw({ commit: { sha, commit: { committer: { date: '2026-01-01T00:00:00Z' } } }, deployments: [{ id: 1, sha, environment: 'github-pages' }] }), now).status, 'GREEN');
});

test('evidence dated after the clock beyond the 5-minute skew allowance is RED/unreadable in every signal, never a negative GREEN age', async t => {
  const { out } = withConsole(t);
  const dir = mkdtempSync(join(tmpdir(), 'factory-staleness-out-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The captured drift replayed with a clock days BEFORE its own evidence.
  assert.equal(await main(['--fixture', join(FIXTURES, '2026-12-05-drift'), '--now', '2026-12-01T00:00:00Z', '--out', dir]), 1);
  const report = JSON.parse(readFileSync(join(dir, 'staleness.json'), 'utf8'));
  for (const s of report.signals) {
    assert.equal(s.status, 'RED', s.id);
    assert.equal(s.evidence.cause, 'unreadable', s.id);
  }
  assert.deepEqual(out, []);
  // Within the allowance (ordinary clock skew) the signals still compute: 4 minutes ahead is GREEN.
  const now = '2026-01-01T00:00:00Z';
  assert.equal(deployDriftSignal(driftRaw({ commit: { sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', commit: { committer: { date: '2026-01-01T00:04:00Z' } } } }), now).status, 'GREEN');
  assert.equal(recordPrAgeSignal([{ number: 1, ref: 'records/x', createdAt: '2026-01-01T00:04:00Z' }], now).status, 'GREEN');
  assert.equal(labRunAgeSignal({ id: 1, created_at: '2026-01-01T00:04:00Z' }, now).status, 'GREEN');
  assert.equal(labRunAgeSignal({ id: 1, created_at: '2026-01-01T00:06:00Z' }, now).evidence.cause, 'unreadable');
});

test('main() fixture replay: a lab-kits run whose conclusion is not a success is RED/unreadable, never aged as the last success', async t => {
  withConsole(t);
  const copy = mkdtempSync(join(tmpdir(), 'factory-staleness-fixture-'));
  const out = mkdtempSync(join(tmpdir(), 'factory-staleness-out-'));
  t.after(() => { rmSync(copy, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); });
  for (const name of ['commit-main.json', 'deployments.json', 'deployment-statuses.json', 'publish-runs.json', 'pulls.json', 'lab-health.json']) {
    writeFileSync(join(copy, name), readFileSync(join(FIXTURES, 'synthetic-green', name)));
  }
  writeFileSync(join(copy, 'lab-kits-runs.json'), JSON.stringify({ workflow_runs: [{ id: 2, created_at: '2026-01-01T22:00:00Z', ...LAB_RUN, conclusion: 'failure' }] }));
  assert.equal(await main(['--fixture', copy, '--now', '2026-01-02T00:00:00Z', '--out', out]), 1);
  const lab = JSON.parse(readFileSync(join(out, 'staleness.json'), 'utf8')).signals.find(s => s.id === 'lab-run-age');
  assert.equal(lab.status, 'RED');
  assert.match(lab.evidence.error, /not a success/);
});

test('main() refuses a value flag given twice (exit 2): a later value never replaces an earlier, refused one', async t => {
  const { err } = withConsole(t);
  for (const argv of [['--fixture', join(FIXTURES, 'synthetic-green'), '--now', 'invalid', '--now', '2026-01-02T00:00:00Z'],
    ['--fixture', '/nonexistent', '--fixture', join(FIXTURES, 'synthetic-green'), '--now', '2026-01-02T00:00:00Z']]) {
    err.length = 0;
    assert.equal(await main(argv), 2, argv.join(' '));
    assert.match(err.join('\n'), /is given more than once/, argv.join(' '));
  }
});

test('main() refuses an unknown argument with exit 2 rather than ignoring it', async t => {
  const { err } = withConsole(t);
  assert.equal(await main(['--fixture', join(FIXTURES, 'synthetic-green'), '--now', '2026-01-02T00:00:00Z', '--nwo', 'x']), 2);
  assert.match(err.join('\n'), /unknown argument: --nwo/);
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

// ---- lab-record-age, and the chat alert ----

const DAILY = Object.keys(CADENCE).filter(lab => CADENCE[lab] === 'daily').sort();
const dailyEntry = latest => ({ experiment: 'rogue', cadence: 'daily', latest });

test('everyDailyLab: a daily lab that is gone from the list, or no longer called daily, is refused by name', () => {
  const all = Object.keys(CADENCE).filter(lab => CADENCE[lab] === 'daily').map(experiment => ({ experiment, cadence: 'daily' }));
  assert.equal(everyDailyLab(all, CADENCE), all);
  assert.throws(() => everyDailyLab(all.slice(1), CADENCE), new RegExp(`no daily entry for ${all[0].experiment}$`));
  assert.throws(() => everyDailyLab([{ ...all[0], cadence: 'one-shot' }, ...all.slice(1)], CADENCE), /no daily entry/);
});

test('labRecordAgeSignal: 23h59m and exactly 24h are GREEN, 24h01m is RED', () => {
  assert.equal(labRecordAgeSignal([dailyEntry('2026-01-01T00:00:00Z')], '2026-01-02T00:00:00Z').status, 'GREEN');
  assert.equal(labRecordAgeSignal([dailyEntry('2026-01-01T00:00:00Z')], '2026-01-01T23:59:00Z').status, 'GREEN');
  assert.equal(labRecordAgeSignal([dailyEntry('2026-01-01T00:00:00Z')], '2026-01-02T00:01:00Z').status, 'RED');
});

test('labRecordAgeSignal: whatever hour a lab last ran, a 13:17 tick reads RED no later than 48h after it, the last moment before the page says Stale', () => {
  for (let minute = 0; minute < 24 * 60; minute++) {
    const ran = Date.UTC(2026, 0, 1, 0, minute);
    const first = [1, 2, 3, 4].map(day => Date.UTC(2026, 0, day, 13, 17)).find(tick => tick > ran
      && labRecordAgeSignal([dailyEntry(new Date(ran).toISOString())], new Date(tick).toISOString()).status === 'RED');
    assert.ok((first - ran) / 3600000 <= STALE_AFTER_HOURS, `last ran at minute ${minute}`);
    // A run at exactly 13:17 is 24h old at the next tick, which is not over: its first alert is at 48h.
    if (minute === 13 * 60 + 17) assert.equal((first - ran) / 3600000, 48);
  }
});

test('labRecordAgeSignal: one old daily lab among fresh ones is RED and named; a one-shot lab is never aged', () => {
  const signal = labRecordAgeSignal([{ ...dailyEntry('2026-01-02T05:00:00Z'), experiment: 'review' }, dailyEntry('2026-01-01T05:00:00Z'),
    { experiment: 'failover', cadence: 'one-shot', recorded: '2020-01-01' }], '2026-01-02T13:17:00Z');
  assert.equal(signal.status, 'RED');
  assert.match(signal.observed, /: rogue 32\.3h \(over\), review 8\.3h$/);
});

test('labRecordAgeSignal: a missing, malformed or future run time is RED/unreadable, and no daily lab at all throws', () => {
  for (const latest of [undefined, '2026-02-31T00:00:00Z', '2026-03-05T00:00:00Z']) {
    const signal = labRecordAgeSignal([dailyEntry(latest)], '2026-03-04T00:00:00Z');
    assert.equal(signal.status, 'RED', latest);
    assert.equal(signal.evidence.cause, 'unreadable', latest);
    assert.equal(signal.evidence.labs[0].over, false, 'no age was measured, so none is over');
    assert.match(signal.observed, /: rogue unreadable$/);
  }
  assert.throws(() => labRecordAgeSignal([], '2026-03-04T00:00:00Z'), /no daily lab/);
});

test('buildReport: the live read ages every CADENCE daily lab from the committed site; a site labHealth refuses is RED/unreadable', async t => {
  withFetch(t, () => new Response('{}', { status: 500 }));
  const live = (await buildReport({ token: 'tok', now: new Date().toISOString() })).signals.find(s => s.id === 'lab-record-age');
  assert.equal(live.evidence.cause, undefined, live.evidence.error);
  assert.deepEqual(live.evidence.labs.map(l => l.lab).sort(), DAILY);
  // A clock before the committed runs: labHealth throws, and the signal must not read as healthy.
  const refused = (await buildReport({ token: 'tok', now: '2020-01-01T00:00:00Z' })).signals.find(s => s.id === 'lab-record-age');
  assert.equal(refused.status, 'RED');
  assert.equal(refused.evidence.cause, 'unreadable');
  // labHealth lists every reason, which is far too long for a chat message; the alert repeats none of it.
  assert.ok(refused.evidence.error.length > 1000);
  assert.match(renderAlert({ signals: [refused] }), /\n- Daily labs: could not be read\n/);
});

test('labRecordAgeSignal: oldest first by the real age, also when both round to the same hour', () => {
  const signal = labRecordAgeSignal([{ ...dailyEntry('2026-01-01T00:02:00Z'), experiment: 'review' }, dailyEntry('2026-01-01T00:00:00Z')], '2026-01-02T00:01:00Z');
  assert.match(signal.observed, /: rogue 24h \(over\), review 24h$/);
});

test('buildReport: a replay whose lab list misses a daily lab is RED/unreadable, as the live read is', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-staleness-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(FIXTURES, 'synthetic-green'), dir, { recursive: true });
  const file = join(dir, 'lab-health.json');
  writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, 'utf8')).filter(e => e.experiment !== 'review')));
  const signal = (await buildReport({ fixtureDir: dir, now: '2026-01-02T00:00:00Z' })).signals.find(s => s.id === 'lab-record-age');
  assert.equal(signal.status, 'RED');
  assert.match(signal.evidence.error, /no daily entry for review$/);
});

test('renderAlert: nothing a branch name, an error, an observed text or a lab name says reaches the chat, and it stays short', () => {
  const nasty = 'records/@channel-<!channel>[x](https://e.example)|`www.e.example';
  const signals = [
    { id: 'deploy-drift', status: 'RED', observed: nasty, threshold: nasty, evidence: { reason: nasty } },
    { id: 'record-pr-age', status: 'RED', observed: nasty, evidence: { prs: Array.from({ length: 5000 }, (_, i) => ({ number: i, ref: nasty.repeat(50), ageHours: 9, over: i > 0 })) } },
    { id: 'lab-run-age', status: 'RED', observed: null, evidence: { cause: 'unreadable', error: nasty.repeat(5000) } },
    { id: 'lab-record-age', status: 'RED', observed: nasty, evidence: { labs: [{ lab: 'red-build', ageHours: 30.4, over: true }, { lab: 'rogue', ageHours: 2, over: false },
      ...Array.from({ length: 5000 }, () => ({ lab: nasty, ageHours: 48, over: true }))] } }];
  const text = renderAlert({ now: nasty, overall: 'RED', signals }, '123');
  assert.equal(text, ['\u{1F534} **R&D site: something is late or could not be read**', '',
    '- Publishing the site: over its limit',
    '- Record PRs: 4999 waiting longer than 3h',
    '- The lab kits run: could not be read',
    `- Daily labs: red-build 30.4h, ${Array(9).fill('a lab 48h').join(', ')} since the newest counted run`, '',
    'Details: https://github.com/odin-labs-ai/odin-rnd/actions/runs/123'].join('\n'));
  assert.ok(text.length < 1000);
});

test('renderAlert: a signal that is not late is left out, a run id that is not a number is not used, and an unknown signal is refused', () => {
  const late = { id: 'deploy-drift', status: 'RED', evidence: {} };
  for (const runId of [undefined, '', '1/../@all', '1\n@all']) {
    const text = renderAlert({ signals: [late, { id: 'lab-run-age', status: 'GREEN', evidence: {} }] }, runId);
    assert.ok(text.endsWith('/odin-rnd/actions/workflows/factory-staleness.yml'), text);
    assert.doesNotMatch(text, /lab kits|@/);
  }
  assert.throws(() => renderAlert({ signals: [{ ...late, id: 'constructor' }] }), /no alert text/);
  // One lab that cannot be read does not hide a late one.
  const labs = [{ lab: 'review', ageHours: null, over: false }, { lab: 'rogue', ageHours: 216, over: true }];
  assert.match(renderAlert({ signals: [{ id: 'lab-record-age', status: 'RED', evidence: { cause: 'unreadable', labs } }] }), /\n- Daily labs: rogue 216h since the newest counted run; another lab could not be read\n/);
  // Nor does one PR.
  const now = '2026-01-10T12:00:00Z', pr = (number, createdAt) => ({ number, ref: 'records/x', createdAt });
  assert.match(renderAlert({ signals: [recordPrAgeSignal([pr(1, '2026-01-08T12:00:00Z'), pr(2, 'soon')], now)] }), /\n- Record PRs: 1 waiting longer than 3h; another one could not be read\n/);
  assert.match(renderAlert({ signals: [recordPrAgeSignal([pr(2, 'soon')], now)] }), /\n- Record PRs: could not be read\n/);
});

test('renderAlert: a lab\'s age is the number the report shows, rounded once, on both sides of a half hour', () => {
  const now = '2026-01-10T12:00:00Z';
  for (const [latest, age] of [['2026-01-08T06:31:00Z', '53.5h'], ['2026-01-08T06:29:00Z', '53.5h'], ['2026-01-08T06:35:00Z', '53.4h'], ['2026-01-08T06:25:00Z', '53.6h']]) {
    const signal = labRecordAgeSignal([{ experiment: 'rogue', cadence: 'daily', latest }], now);
    assert.ok(signal.observed.includes(`rogue ${age} (over)`), signal.observed);
    assert.ok(renderAlert({ signals: [signal] }).includes(`\n- Daily labs: rogue ${age} since the newest counted run\n`), latest);
  }
});

for (const [name, reason] of [['no reason', ''], ['null', 'null'], ['a text', "'k3y'"], ['an object without a message', 'Object.create(null)'],
  ['an error whose message cannot become text', 'Object.assign(new Error(), { message: Object.create(null) })'],
  ['an error whose message throws when it is read', "Object.defineProperty(new Error(), 'message', { get() { throw 1; } })"],
  ['an error with an empty message', "new Error('')"], ['an object that inherits its message', "Object.create({ message: 'k3y' })"],
  ['an error whose message getter is async and rejects', "Object.defineProperty(new Error(), 'message', { get: async () => { throw 1; } })"],
  ['a value that throws at every look', 'new Proxy({}, { get() { throw 1; }, has() { throw 1; }, getPrototypeOf() { throw 1; } })']]) test(`buildReport: lab-health.mjs failing to load with ${name} is one unreadable signal; the other three and the alert are kept`, t => {
  const dir = mkdtempSync(join(tmpdir(), 'staleness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(FIXTURES, '..', 'factory-staleness.mjs'), join(dir, 'factory-staleness.mjs'));
  writeFileSync(join(dir, 'lab-health.mjs'), `await Promise.reject(${reason});\n`);
  writeFileSync(join(dir, 'run.mjs'), `import { buildReport, renderAlert } from './factory-staleness.mjs';
    const report = await buildReport({ fixtureDir: process.argv[2], now: '2026-12-05T02:28:08Z' });
    console.log(JSON.stringify({ report, alert: renderAlert(report, '1') }));`);
  const run = spawnSync(process.execPath, [join(dir, 'run.mjs'), join(FIXTURES, '2026-12-05-drift')], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const { report, alert } = JSON.parse(run.stdout);
  assert.deepEqual(report.signals.map(s => [s.id, s.evidence.cause === 'unreadable']), [['deploy-drift', false], ['record-pr-age', false], ['lab-run-age', false], ['lab-record-age', true]]);
  assert.equal(report.signals[3].evidence.error, 'lab-health.mjs failed to load');
  assert.match(alert, /\n- Publishing the site: over its limit\n- Record PRs: 2 waiting longer than 3h\n- Daily labs: could not be read\n/);
});

for (const status of [301, 302, 303, 307, 308, 404, 500]) test(`main() --post: a webhook that answers ${status} fails the run and names only the status`, async t => {
  withConsole(t);
  const calls = withFetch(t, () => new Response('k3y', { status, headers: { location: 'https://elsewhere.invalid/' } }));
  process.env.MM_WEBHOOK_URL = 'https://chat.invalid/hooks/k3y';
  t.after(() => { delete process.env.MM_WEBHOOK_URL; });
  await assert.rejects(main(['--post', '--fixture', join(FIXTURES, '2026-12-05-drift'), '--now', '2026-12-05T02:28:08Z']), { message: `factory-staleness: webhook answered ${status}` });
  assert.deepEqual(calls.map(c => c.url), ['https://chat.invalid/hooks/k3y'], 'one request, never a second one to another address');
});

test('main() --post: a RED report is announced once, in the alert\'s own words; a GREEN one is not', async t => {
  withConsole(t);
  const calls = withFetch(t, () => new Response('ok', { status: 200 }));
  const runId = process.env.GITHUB_RUN_ID;
  Object.assign(process.env, { MM_WEBHOOK_URL: 'https://chat.invalid/hooks/k3y', GITHUB_RUN_ID: '42' });
  t.after(() => { delete process.env.MM_WEBHOOK_URL; if (runId === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = runId; });
  assert.equal(await main(['--post', '--fixture', join(FIXTURES, 'synthetic-green'), '--now', '2026-01-02T00:00:00Z']), 0);
  assert.equal(calls.length, 0);
  assert.equal(await main(['--post', '--fixture', join(FIXTURES, '2026-12-05-drift'), '--now', '2026-12-05T02:28:08Z']), 1);
  assert.deepEqual(calls.map(c => c.url), ['https://chat.invalid/hooks/k3y']);
  assert.equal(calls[0].init.redirect, 'manual', 'a redirect is a failed post, never followed');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  const { text } = JSON.parse(calls[0].init.body);
  assert.equal(text, ['\u{1F534} **R&D site: something is late or could not be read**', '', '- Publishing the site: over its limit', '- Record PRs: 2 waiting longer than 3h',
    '- Daily labs: red-build 153.5h, measured-blind 135.1h, rogue 117h, review 68.7h since the newest counted run', '',
    'Details: https://github.com/odin-labs-ai/odin-rnd/actions/runs/42'].join('\n'));
});

test('--post: a webhook that cannot be reached fails the run without printing any part of its URL', () => {
  // fetch quotes a URL it cannot parse in its error, so this value would reach the log if the error did.
  const result = spawnSync(process.execPath, [join(FIXTURES, '..', 'factory-staleness.mjs'), '--post', '--fixture', join(FIXTURES, '2026-12-05-drift'), '--now', '2026-12-05T02:28:08Z'],
    { encoding: 'utf8', env: { ...process.env, MM_WEBHOOK_URL: 'chat.invalid/hooks/k3y' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not reach the webhook/);
  assert.doesNotMatch(result.stdout + result.stderr, /k3y|chat\.invalid/);
});

test('main() --post: the webhook host is withheld too, which only the cause of a failed fetch names', async t => {
  withConsole(t);
  withFetch(t, () => { throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND chat.invalid') }); });
  process.env.MM_WEBHOOK_URL = 'https://chat.invalid/hooks/k3y';
  t.after(() => { delete process.env.MM_WEBHOOK_URL; });
  await assert.rejects(main(['--post', '--fixture', join(FIXTURES, '2026-12-05-drift'), '--now', '2026-12-05T02:28:08Z']), { message: 'factory-staleness: could not reach the webhook (details withheld: they can contain its URL)' });
});

test('main() --post: a webhook that takes the request and never answers is given up at the 15 s limit', { timeout: 10000 }, async t => {
  withConsole(t);
  // A real fetch to a real server that never answers. Only the clock is faked: any limit passes once the request has
  // arrived, and the test then checks that 15 s was asked for. Without a limit this test's own timeout fails it.
  const limit = new AbortController();
  let requests = 0;
  const server = createServer(() => { requests += 1; limit.abort(new DOMException('timed out', 'TimeoutError')); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const asked = [];
  t.mock.method(AbortSignal, 'timeout', ms => { asked.push(ms); return limit.signal; });
  process.env.MM_WEBHOOK_URL = `http://127.0.0.1:${server.address().port}/hooks/k3y`;
  t.after(() => { delete process.env.MM_WEBHOOK_URL; server.close(); server.closeAllConnections(); });
  await assert.rejects(main(['--post', '--fixture', join(FIXTURES, '2026-12-05-drift'), '--now', '2026-12-05T02:28:08Z']), { message: 'factory-staleness: could not reach the webhook (details withheld: they can contain its URL)' });
  assert.equal(requests, 1, 'the request arrived, and is not sent again');
  assert.deepEqual(asked, [150000, 15000], 'every limit that was asked for: the budget of the whole run, then the one of this request');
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

test('workflow: only the one daily tick posts, the secret is in that step alone, and no half-hourly run or re-run cancels it', () => {
  const job = workflowJob('probe');
  const alert = jobStep(job, 'Daily probe with chat alert');
  const daily = alert.match(/\n        if: \$\{\{ !cancelled\(\) && steps\.setup\.outcome == 'success' && github\.event\.schedule == '([^']+)' && github\.run_attempt == 1 \}\}\n/)?.[1];
  assert.match(job, /\n      - uses: actions\/setup-node@\S+ # v4\n        id: setup\b/, 'the gate names the real setup step');
  assert.equal(daily, '17 13 * * *', 'the time the description promises');
  assert.ok(WORKFLOW.includes(`\n    - cron: '${daily}'`), 'the step names a cron this workflow has');
  assert.ok(jobStep(job, 'Live probe').includes(`\n        if: \${{ !cancelled() && steps.setup.outcome == 'success' && (github.event.schedule != '${daily}' || github.run_attempt != 1) }}\n`), 'the same tick never probes twice, a re-run probes without posting, and a failed test never skips the probe');
  assert.ok(WORKFLOW.includes('\n      - scripts/*.mjs '), 'a change to any module the probe can import runs these tests');
  assert.equal(runLine(alert), 'node scripts/factory-staleness.mjs --out staleness/ --post');
  assert.match(alert, /\n          MM_WEBHOOK_URL: \$\{\{ secrets\.ODIN_MM_RND_WEBHOOK_URL \}\}/);
  // Reading YAML as text cannot prove where a secret goes. This is the reviewed file, byte for byte: a change needs a new review and a new sum.
  assert.equal(createHash('sha256').update(WORKFLOW).digest('hex'), '91b579dc1e9da210806681436651f4b343b3c27609737a09d03731dcbaa9ec29');
  // Every checkout drops its token, and the workflow starts on these three events only.
  assert.equal(WORKFLOW.match(/uses: actions\/checkout@/g).length, WORKFLOW.match(/\n          persist-credentials: false\n/g).length);
  assert.deepEqual(WORKFLOW.match(/\non:\n([\s\S]*?)\n\S/)[1].match(/^  [a-z_]+(?=:)/gm).map(e => e.trim()), ['schedule', 'workflow_dispatch', 'pull_request']);
  assert.equal(WORKFLOW.match(/ --post$/gm).length, 1);
  const group = WORKFLOW.match(/\n  group: (.*)\n/)[1];
  assert.equal(group, "factory-staleness-${{ github.ref }}-${{ github.event.schedule }}-${{ github.run_attempt == 1 && 'first' || github.run_id }}");
  // GitHub's && and || give back a value, as here: the group two runs share is the only one in which one cancels the other.
  const groupOf = github => group.replace(/\$\{\{ (.*?) \}\}/g, (_, e) => new Function('github', `return ${e}`)(github));
  const run = (run_id, run_attempt, schedule = daily) => groupOf({ ref: 'refs/heads/main', event: { schedule }, run_attempt, run_id });
  assert.notEqual(run(1, 2), run(2, 1), "a re-run of an old daily run never cancels today's");
  assert.notEqual(run(1, 1, '*/30 * * * *'), run(2, 1), 'a half-hourly run never cancels the daily one');
  assert.equal(run(1, 1), run(2, 1));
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
