// pr-text-bind.mjs: a PR text screen run is bound to exactly one open pull request of this repository at the head it is
// named for, or it fails closed; and the event it writes is what pr-text-screen.mjs lays out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boundEvent, boundNumber } from './pr-text-bind.mjs';

const HEAD = 'a'.repeat(40), OTHER = 'b'.repeat(40), REPO = 'odin-labs-ai/odin-rnd';
const SECRET_TEXT = 'Zq-unique-body-marker-7781';
const runEvent = (over = {}) => ({ workflow_run: { event: 'pull_request', head_sha: HEAD, pull_requests: [{ number: 341, head: { sha: HEAD } }], ...over } });
const pull = (over = {}) => ({ number: 341, state: 'open', title: 'ci: a title', body: `body ${SECRET_TEXT}`, commits: 2, head: { sha: HEAD }, base: { repo: { full_name: REPO } }, ...over });
const commits = (last = HEAD) => [[{ sha: 'c'.repeat(40), commit: { message: 'one' } }, { sha: last, commit: { message: 'two' } }]];

test('a run bound to one open pull request of this repository at its head yields that pull request', () => {
  assert.equal(boundNumber(runEvent()), 341);
  assert.deepEqual(boundEvent(runEvent(), pull(), commits(), REPO), { pull_request: pull() });
  // The commits API's unslurped form (one page as a flat list) binds the same way.
  assert.deepEqual(boundEvent(runEvent(), pull(), commits()[0], REPO), { pull_request: pull() });
});

test('every way the run is not bound to that one pull request and head fails closed', () => {
  const refused = [
    ['a push run, not a pull_request run', () => boundNumber(runEvent({ event: 'push' })), /not a pull_request run/],
    ['no workflow_run at all', () => boundNumber({}), /not a pull_request run/],
    ['a head that is not a sha', () => boundNumber(runEvent({ head_sha: 'main' })), /no head sha/],
    ['no matched pull request (a fork)', () => boundNumber(runEvent({ pull_requests: [] })), /matches 0 pull requests/],
    ['two matched pull requests', () => boundNumber(runEvent({ pull_requests: [{ number: 1, head: { sha: HEAD } }, { number: 2, head: { sha: HEAD } }] })), /matches 2 pull requests/],
    ['a missing list', () => boundNumber(runEvent({ pull_requests: null })), /matches no pull requests/],
    ['a number that is a string', () => boundNumber(runEvent({ pull_requests: [{ number: '341', head: { sha: HEAD } }] })), /no number/],
    ['number 0', () => boundNumber(runEvent({ pull_requests: [{ number: 0, head: { sha: HEAD } }] })), /no number/],
    ['a negative number', () => boundNumber(runEvent({ pull_requests: [{ number: -1, head: { sha: HEAD } }] })), /no number/],
    ['a matched pull request at another head', () => boundNumber(runEvent({ pull_requests: [{ number: 341, head: { sha: OTHER } }] })), /not at the run's head/],
    ['the pulls API answering for another number', () => boundEvent(runEvent(), pull({ number: 340 }), commits(), REPO), /another pull request/],
    ['a closed pull request', () => boundEvent(runEvent(), pull({ state: 'closed' }), commits(), REPO), /not open/],
    ['a pull request against another repository', () => boundEvent(runEvent(), pull({ base: { repo: { full_name: 'someone/else' } } }), commits(), REPO), /not against this repository/],
    ['no repository given', () => boundEvent(runEvent(), pull(), commits(), undefined), /not against this repository/],
    ['a pull request that moved to a new head', () => boundEvent(runEvent(), pull({ head: { sha: OTHER } }), commits(), REPO), /moved to another head/],
    ['a commit list that ends elsewhere', () => boundEvent(runEvent(), pull(), commits(OTHER), REPO), /does not end at the head/],
    ['an empty commit list', () => boundEvent(runEvent(), pull(), [], REPO), /does not end at the head/],
  ];
  for (const [what, call, re] of refused) assert.throws(call, re, what);
});

test('the CLI binds, writes the event pr-text-screen.mjs lays out, and fails closed without printing the text', () => {
  const root = mkdtempSync(join(tmpdir(), 'pr-text-bind-'));
  try {
    const put = (f, v) => writeFileSync(join(root, f), typeof v === 'string' ? v : JSON.stringify(v));
    const bind = (...args) => spawnSync(process.execPath, [join(process.cwd(), 'scripts/pr-text-bind.mjs'), ...args], { cwd: root, encoding: 'utf8' });
    put('run.json', runEvent()); put('pull.json', pull()); put('commits.json', commits());
    const n = bind('number', 'run.json');
    assert.equal(n.status, 0, n.stderr); assert.equal(n.stdout, '341\n');
    const ev = bind('event', 'run.json', 'pull.json', 'commits.json', REPO);
    assert.equal(ev.status, 0, ev.stderr);
    put('event.json', ev.stdout);
    const lay = spawnSync(process.execPath, [join(process.cwd(), 'scripts/pr-text-screen.mjs'), '--event', 'event.json', '--commits', 'commits.json', '--out', 'pr-text'], { cwd: root, encoding: 'utf8' });
    assert.equal(lay.status, 0, lay.stderr);
    assert.equal(readFileSync(join(root, 'pr-text/title.txt'), 'utf8'), 'ci: a title');
    assert.equal(readFileSync(join(root, 'pr-text/body.md'), 'utf8'), `body ${SECRET_TEXT}`);
    assert.equal(readFileSync(join(root, `pr-text/commits/${HEAD}.txt`), 'utf8'), 'two');
    // Refusals: exit 1, nothing on stdout (the workflow writes stdout to event.json), and the text never in a message.
    put('moved.json', pull({ head: { sha: OTHER } }));
    // Unquoted at the start, so JSON.parse's own message quotes it ('Unexpected token ..., "Zq-unique-"... is not valid JSON').
    put('broken.json', SECRET_TEXT);
    put('fork.json', runEvent({ pull_requests: [] }));
    for (const args of [['event', 'run.json', 'moved.json', 'commits.json', REPO], ['event', 'run.json', 'broken.json', 'commits.json', REPO], ['number', 'fork.json'], ['number', 'missing.json'], ['event', 'run.json'], ['nonsense']]) {
      const r = bind(...args);
      assert.equal(r.status, 1, args.join(' '));
      assert.equal(r.stdout, '', args.join(' '));
      assert.doesNotMatch(r.stderr, /Zq-unique/, args.join(' '));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
