// pr-text-bind.mjs: a PR text screen run is bound to exactly one open pull request of this repository at the head it is
// named for, with its commits from one immutable base...head compare, or it fails closed; and the event and commits it
// writes are what pr-text-screen.mjs lays out. pr-text-bind.sh: a failed API call stops the binding with nothing written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { boundEvent, boundNumber, boundRange } from './pr-text-bind.mjs';

const HEAD = 'a'.repeat(40), OTHER = 'b'.repeat(40), BASE = 'e'.repeat(40), OLD = 'd'.repeat(40), REPO = 'odin-labs-ai/odin-rnd';
const SECRET_TEXT = 'Zq-unique-body-marker-7781';
const runEvent = (over = {}) => ({ workflow_run: { event: 'pull_request', head_sha: HEAD, pull_requests: [{ number: 341, head: { sha: HEAD } }], ...over } });
const pull = (over = {}) => ({ number: 341, state: 'open', title: 'ci: a title', body: `body ${SECRET_TEXT}`, commits: 2, head: { sha: HEAD, repo: { full_name: REPO } }, base: { sha: BASE, repo: { full_name: REPO } }, ...over });
const list = (last = HEAD) => [{ sha: 'c'.repeat(40), commit: { message: 'one' } }, { sha: last, commit: { message: 'two' } }];
const compare = (over = {}) => ({ status: 'ahead', total_commits: 2, base_commit: { sha: BASE }, commits: list(), ...over });

test('a run bound to one open pull request of this repository at its head yields that pull request and its compared commits', () => {
  assert.equal(boundNumber(runEvent()), 341);
  assert.deepEqual(boundRange(runEvent(), pull(), REPO), { base: BASE, head: HEAD });
  assert.deepEqual(boundEvent(runEvent(), pull(), compare(), REPO), { event: { pull_request: pull() }, commits: list() });
  // The base branch moved on since the pull request's base: still exactly the commits the head adds.
  assert.deepEqual(boundEvent(runEvent(), pull(), compare({ status: 'diverged' }), REPO).commits, list());
});

test('every way the run is not bound to that one pull request and head fails closed', () => {
  const refused = [
    ['a push run, not a pull_request run', () => boundNumber(runEvent({ event: 'push' })), /not a pull_request run/],
    ['no workflow_run at all', () => boundNumber({}), /not a pull_request run/],
    ['a head that is not a sha', () => boundNumber(runEvent({ head_sha: 'main' })), /no head sha/],
    ['no matched pull request', () => boundNumber(runEvent({ pull_requests: [] })), /matches 0 pull requests/],
    ['two matched pull requests', () => boundNumber(runEvent({ pull_requests: [{ number: 1, head: { sha: HEAD } }, { number: 2, head: { sha: HEAD } }] })), /matches 2 pull requests/],
    ['a missing list', () => boundNumber(runEvent({ pull_requests: null })), /matches no pull requests/],
    ['a number that is a string', () => boundNumber(runEvent({ pull_requests: [{ number: '341', head: { sha: HEAD } }] })), /no number/],
    ['number 0', () => boundNumber(runEvent({ pull_requests: [{ number: 0, head: { sha: HEAD } }] })), /no number/],
    ['a negative number', () => boundNumber(runEvent({ pull_requests: [{ number: -1, head: { sha: HEAD } }] })), /no number/],
    ['a matched pull request at another head', () => boundNumber(runEvent({ pull_requests: [{ number: 341, head: { sha: OTHER } }] })), /not at the run's head/],
    ['the pulls API answering for another number', () => boundRange(runEvent(), pull({ number: 340 }), REPO), /another pull request/],
    ['a closed pull request', () => boundRange(runEvent(), pull({ state: 'closed' }), REPO), /not open/],
    ['a pull request against another repository', () => boundRange(runEvent(), pull({ base: { sha: BASE, repo: { full_name: 'someone/else' } } }), REPO), /not against this repository/],
    ['no repository given', () => boundRange(runEvent(), pull(), undefined), /not against this repository/],
    // Finding 2: a fork's pull request matched by GitHub, with the right number and the right head sha.
    ['a matched fork pull request at the right number and sha', () => boundRange(runEvent(), pull({ head: { sha: HEAD, repo: { full_name: 'attacker/odin-rnd' } } }), REPO), /comes from another repository/],
    ['a pull request whose head repository was deleted', () => boundRange(runEvent(), pull({ head: { sha: HEAD, repo: null } }), REPO), /comes from another repository/],
    ['a pull request with no head repository', () => boundRange(runEvent(), pull({ head: { sha: HEAD } }), REPO), /comes from another repository/],
    ['a pull request that moved to a new head', () => boundRange(runEvent(), pull({ head: { sha: OTHER, repo: { full_name: REPO } } }), REPO), /moved to another head/],
    ['a base that is not a sha', () => boundRange(runEvent(), pull({ base: { sha: 'main', repo: { full_name: REPO } } }), REPO), /no base sha/],
    // Finding 1: the commit list comes from one compare of two immutable shas, or not at all.
    ['a commit list read by number over pages, mixed but the right length and ending at the head', () => boundEvent(runEvent(), pull(), [[{ sha: OLD, commit: { message: 'older revision' } }], [{ sha: HEAD, commit: { message: 'two' } }]], REPO), /not a compare/],
    ['a flat commit list instead of a compare', () => boundEvent(runEvent(), pull(), list(), REPO), /not a compare/],
    ['a compare with no commit list', () => boundEvent(runEvent(), pull(), compare({ commits: undefined }), REPO), /not a compare/],
    ['a compare from another base', () => boundEvent(runEvent(), pull(), compare({ base_commit: { sha: OLD } }), REPO), /not from the pull request's base/],
    ['a head behind its base', () => boundEvent(runEvent(), pull(), compare({ status: 'behind' }), REPO), /not ahead of the base/],
    ['a head identical to its base', () => boundEvent(runEvent(), pull(), compare({ status: 'identical', total_commits: 0, commits: [] }), REPO), /not ahead of the base/],
    ['a truncated compare (2 counted, 1 listed, ending at the head)', () => boundEvent(runEvent(), pull(), compare({ commits: list().slice(1) }), REPO), /cut short/],
    // Every other check holds (250 listed, 250 counted, ending at the head): only the cap refuses it.
    ['a compare at the 250-commit cap', () => boundEvent(runEvent(), pull({ commits: 250 }), compare({ total_commits: 250, commits: [...Array.from({ length: 249 }, (_, i) => ({ sha: i.toString(16).padStart(40, '0'), commit: { message: 'm' } })), { sha: HEAD, commit: { message: 'two' } }] }), REPO), /cut short/],
    ['a compare counting no commits', () => boundEvent(runEvent(), pull(), compare({ total_commits: 0, commits: [] }), REPO), /cut short/],
    ['a compare whose list ends elsewhere', () => boundEvent(runEvent(), pull(), compare({ commits: list(OTHER) }), REPO), /does not end at the head/],
    ['a compare counting other than the pull request', () => boundEvent(runEvent(), pull({ commits: 3 }), compare(), REPO), /does not count the pull request's commits/],
  ];
  for (const [what, call, re] of refused) assert.throws(call, re, what);
});

test('the CLI binds, writes the event and commits pr-text-screen.mjs lays out, and fails closed without printing the text', () => {
  const root = mkdtempSync(join(tmpdir(), 'pr-text-bind-'));
  try {
    const put = (f, v) => writeFileSync(join(root, f), typeof v === 'string' ? v : JSON.stringify(v));
    const bind = (...args) => spawnSync(process.execPath, [join(process.cwd(), 'scripts/pr-text-bind.mjs'), ...args], { cwd: root, encoding: 'utf8' });
    put('run.json', runEvent()); put('pull.json', pull()); put('compare.json', compare());
    const n = bind('number', 'run.json');
    assert.equal(n.status, 0, n.stderr); assert.equal(n.stdout, '341\n');
    const range = bind('range', 'run.json', 'pull.json', REPO);
    assert.equal(range.status, 0, range.stderr); assert.equal(range.stdout, `${BASE}...${HEAD}\n`);
    const ev = bind('event', 'run.json', 'pull.json', 'compare.json', REPO);
    assert.equal(ev.status, 0, ev.stderr);
    put('event.json', ev.stdout);
    const cm = bind('commits', 'run.json', 'pull.json', 'compare.json', REPO);
    assert.equal(cm.status, 0, cm.stderr);
    put('commits.json', cm.stdout);
    // The files the binder wrote, not the fixtures, go to the unchanged screen.
    const lay = spawnSync(process.execPath, [join(process.cwd(), 'scripts/pr-text-screen.mjs'), '--event', 'event.json', '--commits', 'commits.json', '--out', 'pr-text'], { cwd: root, encoding: 'utf8' });
    assert.equal(lay.status, 0, lay.stderr);
    assert.equal(readFileSync(join(root, 'pr-text/title.txt'), 'utf8'), 'ci: a title');
    assert.equal(readFileSync(join(root, 'pr-text/body.md'), 'utf8'), `body ${SECRET_TEXT}`);
    assert.equal(readFileSync(join(root, `pr-text/commits/${HEAD}.txt`), 'utf8'), 'two');
    // Refusals: exit 1, nothing on stdout (the binding script writes stdout to its outputs), and the text never in a message.
    put('moved.json', pull({ head: { sha: OTHER, repo: { full_name: REPO } } }));
    put('fork.json', pull({ head: { sha: HEAD, repo: { full_name: 'attacker/odin-rnd' } } }));
    put('short.json', compare({ commits: list().slice(1) }));
    // Unquoted at the start, so JSON.parse's own message quotes it ('Unexpected token ..., "Zq-unique-"... is not valid JSON').
    put('broken.json', SECRET_TEXT);
    put('nomatch.json', runEvent({ pull_requests: [] }));
    for (const args of [
      ['event', 'run.json', 'moved.json', 'compare.json', REPO], ['commits', 'run.json', 'fork.json', 'compare.json', REPO],
      ['commits', 'run.json', 'pull.json', 'short.json', REPO], ['range', 'run.json', 'fork.json', REPO],
      ['event', 'run.json', 'broken.json', 'compare.json', REPO], ['commits', 'run.json', 'pull.json', 'broken.json', REPO],
      ['number', 'nomatch.json'], ['number', 'missing.json'], ['event', 'run.json'], ['range', 'run.json', 'pull.json'], ['nonsense'],
    ]) {
      const r = bind(...args);
      assert.equal(r.status, 1, args.join(' '));
      assert.equal(r.stdout, '', args.join(' '));
      assert.doesNotMatch(r.stderr, /Zq-unique/, args.join(' '));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Finding 5: the workflow's binding step is scripts/pr-text-bind.sh. A gh stub on PATH answers each API call with valid
// JSON, or prints valid JSON and then exits nonzero, so only the exit status (set -e), never a parse error, can stop it.
test('the binding script reads the pull request and one compare, and any failed API call stops it with nothing written', { skip: process.platform === 'win32' && 'bash and a PATH stub of gh are POSIX; CI (ubuntu) runs this' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'pr-text-bind-sh-'));
  try {
    const bin = join(root, 'bin'), out = join(root, 'out'), fx = join(root, 'fx');
    for (const d of [bin, out, fx]) mkdirSync(d);
    writeFileSync(join(fx, 'run.json'), JSON.stringify(runEvent()));
    writeFileSync(join(fx, 'pull.json'), JSON.stringify(pull()));
    writeFileSync(join(fx, 'compare.json'), JSON.stringify(compare()));
    writeFileSync(join(bin, 'gh'), [
      '#!/bin/sh',
      'printf "%s\\n" "$*" >> "$FX/calls.log"',
      'case "$2" in',
      '  */pulls/*) cat "$FX/pull.json"; [ "$FAIL" = pull ] && exit 1; exit 0 ;;',
      '  */compare/*) cat "$FX/compare.json"; [ "$FAIL" = compare ] && exit 1; exit 0 ;;',
      'esac',
      'exit 9',
      '',
    ].join('\n'));
    chmodSync(join(bin, 'gh'), 0o755);
    // The stub first; then node's own directory and the system's, so the real gh is never reached ahead of the stub.
    const PATH = [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':');
    const script = join(process.cwd(), 'scripts/pr-text-bind.sh');
    const run = fail => {
      rmSync(join(fx, 'calls.log'), { force: true });
      for (const f of ['event.json', 'commits.json']) rmSync(join(out, f), { force: true });
      const r = spawnSync('bash', [script, join(fx, 'run.json'), REPO, out], { env: { PATH, FX: fx, FAIL: fail }, encoding: 'utf8' });
      const calls = existsSync(join(fx, 'calls.log')) ? readFileSync(join(fx, 'calls.log'), 'utf8').trim().split('\n') : [];
      return { ...r, calls };
    };
    const ok = run('');
    assert.equal(ok.status, 0, ok.stderr);
    // One read of the pull request by number, one compare of its base sha and the run's head sha; never paginated.
    assert.deepEqual(ok.calls, [`api repos/${REPO}/pulls/341`, `api repos/${REPO}/compare/${BASE}...${HEAD}`]);
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'event.json'), 'utf8')), { pull_request: pull() });
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'commits.json'), 'utf8')), list());
    for (const [fail, calls] of [['pull', 1], ['compare', 2]]) {
      const r = run(fail);
      assert.notEqual(r.status, 0, `a failed ${fail} call stops the binding`);
      assert.equal(r.calls.length, calls, `nothing is read after the failed ${fail} call`);
      for (const f of ['event.json', 'commits.json']) assert.equal(existsSync(join(out, f)), false, `no ${f} after a failed ${fail} call, so the screen has nothing to lay out`);
      assert.doesNotMatch(r.stdout + r.stderr, /Zq-unique/, fail);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('without the binder\'s outputs the screen cannot run: pr-text-screen.mjs fails on a missing event.json or commits.json', () => {
  // With no `if:` in the workflow (pinned in leak-gate.test.mjs) a failed bind already skips the screen steps; this is the
  // second wall: even if the screen ran after a failed bind, the files the binder writes last are absent and it exits red.
  const dir = mkdtempSync(join(tmpdir(), 'pr-text-noout-'));
  try {
    for (const [event, commits] of [[join(dir, 'event.json'), join(dir, 'commits.json')], [join(dir, 'event.json'), null], [null, join(dir, 'commits.json')]]) {
      if (event === null) writeFileSync(join(dir, 'event.json'), JSON.stringify({ pull_request: { number: 1, title: 'ok', body: '', commits: 1 } }));
      if (commits === null) writeFileSync(join(dir, 'commits.json'), '[]');
      const r = spawnSync(process.execPath, ['scripts/pr-text-screen.mjs', '--event', join(dir, 'event.json'), '--commits', join(dir, 'commits.json'), '--out', join(dir, 'out')], { encoding: 'utf8' });
      assert.notEqual(r.status, 0, `screen exits red without ${event ? 'event.json' : ''} ${commits ? 'commits.json' : ''}`);
      rmSync(join(dir, 'event.json'), { force: true }); rmSync(join(dir, 'commits.json'), { force: true });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
