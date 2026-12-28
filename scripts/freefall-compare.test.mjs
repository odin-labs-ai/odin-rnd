import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPLAY_AUDIOS, compareRun, effectiveArgs, manifestProblems, offlineCheckPasses, percentile, rawProblems } from './freefall-compare.mjs';
import { OFFLINE_CHECK, benchArgv, loadMap, runsOf } from './freefall-rerun.mjs';
import { PROVIDER_TABLE, PUBLISHED_PLANNERS, parsePublished } from './freefall-recount.mjs';
import { RECORD, cellsOf, withRuns } from './freefall-results.mjs';
import { PLANNER_IDS, PRINTED_GAP_MS, deriveReruns } from './lab-freefall.mjs';
import { IMAGE, addedIn, archiveCommit, attributesFiles, configValue, gitEnv, upstreamFile, verifyExport } from './freefall-upstream.mjs';

const map = loadMap();
const entryOf = (id) => map.tables.find((t) => t.id === id);
const zero = entryOf('speed-release-zero-model');
const commitOf = (entry) => map.publishingCommits[entry.publishedIn].commit;

// The raw file's args for a command: the pinned defaults plus the command's flags, as upstream's script records them.
const argsFor = (command, n, label) => ({ ...effectiveArgs(command, map.todaysCode.defaultArgs), runs: n, label });

// A raw file in the shape of upstream's raw files: { args, machine, date, results: { scenario: [run, ...] } }.
function speedRaw(n, scenarios = ['search', 'answer', 'scroll', 'find', 'click'], command = zero.command) {
  const results = {};
  for (const s of scenarios) {
    results[s] = Array.from({ length: n }, (_, i) => ({
      ok: true,
      state: 'done',
      endpoint_ms: -39,
      feedback_ms: -30 + i,
      pointer_ms: s === 'answer' || s === 'find' ? null : 5 + i,
      action_ms: s === 'answer' ? null : 20 + i,
      answer_ms: s === 'answer' ? 40 + i : null,
      done_ms: 150 + i,
      model_frames: 3,
      planner_turns: s === 'scroll' ? 0 : 1,
      run: i + 1,
    }));
  }
  return { args: argsFor(command, n, 'theirs'), machine: 'Apple M1 Pro, Darwin 25.6.0, Python 3.11.11', date: '2026-12-17', results };
}
function replayRaw(n, audios = REPLAY_AUDIOS) {
  const results = {};
  for (const a of audios) results[a] = Array.from({ length: n }, () => ({ endpoint_ms: a === 'scroll+fan' ? 820 : 520, cut_off: false, no_end: false }));
  return { args: argsFor('.venv/bin/python scripts/bench_speed.py --replay', n, 'theirs'), machine: 'Apple M1 Pro, Darwin 25.6.0, Python 3.11.11', date: '2026-12-15', results };
}
const ours = (theirs) => ({ ...structuredClone(theirs), args: { ...theirs.args, label: 'ours' }, machine: 'x86_64, Linux, Python 3.11.11' });
const manifestFor = (entry, commit) => ({
  id: entry.id,
  upstreamCommit: commit,
  command: entry.command,
  n: entry.n,
  machineClass: 'test class',
  platform: 'x86_64, Linux, Python 3.11.11',
  image: IMAGE,
  startedAt: '2026-12-19T00:00:00Z',
  endedAt: '2026-12-19T00:10:00Z',
  network: { install: 'on', bench: 'none', offlineCheck: 'offline-check: interfaces lo; connect out ENETUNREACH' },
});

test('identical runs on the candidate commit: SAME, the output label aside, with n and both machines on every timing', () => {
  const theirs = speedRaw(20);
  const r = compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: ours(theirs), theirs });
  assert.equal(r.verdict, 'SAME');
  assert.equal(r.upstreamMachine, 'Apple M1 Pro, Darwin 25.6.0, Python 3.11.11');
  assert.match(r.ourMachine, /test class/);
  for (const s of r.scenarios) {
    assert.deepEqual(s.n, { ours: 20, upstream: 20 });
    assert.equal(s.measured.done.p50.delta, 0);
  }
});

test('a different success count is UNRESOLVED (never DIFFERENT) and names the table and scenario', () => {
  const theirs = speedRaw(20);
  const mine = ours(theirs);
  mine.results.find[0].ok = false;
  const r = compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: mine, theirs });
  assert.equal(r.verdict, 'UNRESOLVED');
  assert.equal(r.table, 'speed-release-zero-model');
  assert.match(r.why, /find: success 19\/20 here, 20\/20 upstream/);
});

test('a different planner-call count is UNRESOLVED; timings alone never change the verdict', () => {
  const entry = entryOf('speed-step9-after');
  const theirs = speedRaw(30, undefined, entry.command);
  const slower = ours(theirs);
  for (const runs of Object.values(slower.results)) for (const run of runs) run.done_ms += 500;
  const slow = compareRun({ map, entry, manifest: manifestFor(entry, commitOf(entry)), ours: slower, theirs });
  assert.equal(slow.verdict, 'SAME');
  assert.equal(slow.scenarios[0].measured.done.p50.delta, 500);
  const extra = ours(theirs);
  extra.results.click[3].planner_turns += 1;
  const r = compareRun({ map, entry, manifest: manifestFor(entry, commitOf(entry)), ours: extra, theirs });
  assert.equal(r.verdict, 'UNRESOLVED');
  assert.match(r.why, /click: plannerCalls/);
});

test('missing or mistyped fields, empty results and short runs are refused, never counted as zero', () => {
  const theirs = speedRaw(20);
  const lost = ours(theirs);
  delete lost.results.click;
  assert.match(compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: lost, theirs }).why, /malformed raw file: .*scenarios/);
  const noTurns = ours(theirs);
  for (const run of noTurns.results.scroll) delete run.planner_turns;
  assert.equal(compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: noTurns, theirs }).verdict, null);
  const empty = { ...ours(theirs), results: {} };
  assert.match(compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: empty, theirs: { ...theirs, results: {} } }).why, /malformed/);
  const short = ours(theirs);
  short.results.click.pop();
  assert.match(compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: short, theirs }).why, /click: 19 runs, not 20/);
  const entry = { ...entryOf('endpoint-step4-endpointing'), status: 'candidate' }; // the replay shape, as a candidate
  const blank = replayRaw(30);
  const rows = { ...blank, results: Object.fromEntries(Object.keys(blank.results).map((k) => [k, blank.results[k].map(() => ({}))])) };
  assert.equal(compareRun({ map, entry, manifest: manifestFor(entry, commitOf(entry)), ours: rows, theirs: blank }).verdict, null);
  assert.deepEqual(rawProblems(speedRaw(2), 'speed', 2), []);
});

test('runs with different arguments, or from different upstream commits, get no verdict at all', () => {
  const theirs = speedRaw(20);
  const other = ours(theirs);
  other.args.seed = 2;
  assert.match(compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: other, theirs }).why, /args\.seed is 2, expected 1|different arguments/);
  const r = compareRun({ map, entry: zero, manifest: manifestFor(zero, map.todaysCode.commit), ours: ours(theirs), theirs });
  assert.equal(r.verdict, null);
  assert.equal(r.scenarios, undefined);
  assert.match(r.why, /different code states/);
});

test("today's code gets no verdict, and only a run on the pinned commit with a listed id is labelled today's code", () => {
  const today = map.todaysCode.runs.find((r) => r.id === 'today-release-zero-model');
  const t = compareRun({ map, entry: null, manifest: manifestFor({ id: today.id, command: today.command, n: today.n }, map.todaysCode.commit), ours: ours(speedRaw(20)) });
  assert.equal(t.verdict, null);
  assert.equal(t.label, "today's code");
  const wrong = compareRun({ map, entry: null, manifest: manifestFor({ id: today.id, command: today.command, n: today.n }, commitOf(zero)), ours: speedRaw(20) });
  assert.equal(wrong.label, undefined);
  const typo = compareRun({ map, entry: null, manifest: manifestFor({ id: 'speed-release-zero-modle', command: zero.command, n: 20 }, commitOf(zero)), ours: speedRaw(20) });
  assert.equal(typo.label, undefined);
  const shut = entryOf('speed-baseline');
  const theirs = speedRaw(30, undefined, shut.command);
  assert.equal(compareRun({ map, entry: shut, manifest: manifestFor(shut, commitOf(shut)), ours: ours(theirs), theirs }).verdict, null);
});

test("a manifest without a passing offline check, or a raw file that is not the one it names, gets no verdict", () => {
  const theirs = speedRaw(20);
  const bytes = Buffer.from(JSON.stringify(ours(theirs)));
  const good = { ...manifestFor(zero, commitOf(zero)), network: { bench: 'none', offlineCheck: 'offline-check: interfaces lo; connect out ENETUNREACH' }, rawSha256: createHash('sha256').update(bytes).digest('hex') };
  assert.deepEqual(manifestProblems(good, bytes), []);
  assert.ok(manifestProblems({ ...good, network: { bench: 'on', offlineCheck: good.network.offlineCheck } }, bytes).length);
  assert.ok(manifestProblems({ ...good, network: undefined }, bytes).length);
  assert.ok(manifestProblems(good, Buffer.from(JSON.stringify(speedRaw(20)))).some((p) => /sha256/.test(p)));
  const r = compareRun({ map, entry: zero, manifest: good, ours: ours(theirs), theirs, evidence: manifestProblems({ ...good, network: undefined }, bytes) });
  assert.equal(r.verdict, null);
  assert.match(r.why, /offline check/);
});

test('a frames counter on one side only, or on some runs only, is refused', () => {
  const theirs = speedRaw(20);
  const noFrames = ours(theirs);
  for (const runs of Object.values(noFrames.results)) for (const run of runs) delete run.model_frames;
  assert.match(compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: noFrames, theirs }).why, /frames counter/);
  const some = ours(theirs);
  delete some.results.search[0].model_frames;
  assert.match(compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: some, theirs }).why, /model_frames on some runs only/);
});

test('end-of-speech tables compare cut-off and no-end counts', () => {
  const entry = { ...entryOf('endpoint-step4-endpointing'), status: 'candidate' }; // the replay shape, as a candidate
  const theirs = replayRaw(30);
  const mine = ours(theirs);
  mine.results['scroll+fan'][0].no_end = true;
  const r = compareRun({ map, entry, manifest: manifestFor(entry, commitOf(entry)), ours: mine, theirs });
  assert.equal(r.verdict, 'UNRESOLVED');
  assert.match(r.why, /scroll\+fan: noEnd 1\/30 here, 0\/30 upstream/);
});

test('nearest-rank percentiles skip missing clocks', () => {
  assert.equal(percentile([5, 1, null, 3, 2, 4], 50), 3);
  assert.equal(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 95), 19);
  assert.equal(percentile([null, null], 50), null);
});

test('only the exact offline line passes: loopback alone and a connection out unreachable', () => {
  assert.equal(offlineCheckPasses('offline-check: interfaces lo; connect out ENETUNREACH'), true);
  for (const line of ['offline-check: interfaces lo; connect out ETIMEDOUT', 'offline-check: interfaces eth0,lo; connect out ENETUNREACH', 'offline-check: interfaces lo; connect out CONNECTED', 'offline-check: interfaces lo; connect out ECONNREFUSED', '']) assert.equal(offlineCheckPasses(line), false, line);
  assert.match(OFFLINE_CHECK, /if_nameindex/);
});

test('the map: fourteen tables, full commit ids, a reason for every verdict, five re-runnable', () => {
  assert.equal(map.tables.length, 14);
  assert.match(map.upstream.pinnedCommit, /^[0-9a-f]{40}$/);
  for (const c of Object.values(map.publishingCommits)) assert.match(c.commit, /^[0-9a-f]{40}$/);
  for (const t of map.tables) {
    assert.ok(['candidate', 'not-re-runnable'].includes(t.status));
    assert.ok(t.reason.startsWith(t.status === 'candidate' ? 'Candidate: ' : 'Not re-runnable here: '), t.id);
    assert.ok(map.publishingCommits[t.publishedIn], `${t.id}: a known publishing commit`);
  }
  assert.deepEqual(map.tables.filter((t) => t.status === 'candidate').map((t) => t.id), ['speed-browser-only-shortcuts', 'speed-release-zero-model', 'speed-release-measured-model', 'speed-step9-after-busy', 'speed-step9-after']);
});

test('the kit adds only --label and --scratch to the published command', () => {
  const runs = runsOf(map);
  const z = runs.find((r) => r.id === 'speed-release-zero-model');
  assert.deepEqual(benchArgv(z), ['/src/.venv/bin/python', 'scripts/bench_speed.py', '--runs', '20', '--stt-ms', '0', '--ttft-ms', '0', '--decide-ms', '0', '--jitter', '0', '--endpoint', 'release:0', '--label', 'zero-model', '--scratch', '/out']);
  assert.equal(z.commit, '8fc22dd0255aebf05d1aa777dd2920ebdcdd472a');
  assert.ok(runs.filter((r) => r.group === 'today').every((r) => r.commit === map.upstream.pinnedCommit));
});

// Regression tests for the independent review of the kit (findings 1-6).
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
function tinyRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'freefall-git-'));
  git(dir, 'init', '-q');
  mkdirSync(join(dir, 'dir'));
  writeFileSync(join(dir, 'dir', 'a.txt'), 'a\nline two\n');
  writeFileSync(join(dir, 'fmt.txt'), 'commit $Format:%H$\n');
  writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho ok\n');
  chmodSync(join(dir, 'run.sh'), 0o755);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'one');
  writeFileSync(join(dir, 'dir', 'b.txt'), 'b\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'two');
  return dir;
}

test("a default user attributes file with export-ignore does not change the kit's export", () => {
  const repo = tinyRepo();
  const home = mkdtempSync(join(tmpdir(), 'freefall-home-'));
  mkdirSync(join(home, 'git'), { recursive: true });
  writeFileSync(join(home, 'git', 'attributes'), '*.txt export-ignore\n');
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME };
  process.env.XDG_CONFIG_HOME = home;
  process.env.HOME = home;
  try {
    const tar = archiveCommit(repo, git(repo, 'rev-parse', 'HEAD'));
    const listed = spawnSync('tar', ['-t'], { input: tar, encoding: 'utf8' }).stdout.split('\n');
    assert.ok(listed.includes('dir/a.txt') && listed.includes('dir/b.txt'), listed.join(' '));
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('a parent tree that cannot be read never proves that a commit added a file', () => {
  const repo = tinyRepo();
  const head = git(repo, 'rev-parse', 'HEAD');
  assert.equal(addedIn(repo, head, 'dir/b.txt'), true);
  assert.equal(addedIn(repo, head, 'dir/a.txt'), false);
  const tree = git(repo, 'rev-parse', `${head}^:dir`);
  unlinkSync(join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
  assert.throws(() => addedIn(repo, head, 'dir/b.txt'), /ls-tree/);
  rmSync(repo, { recursive: true, force: true });
});

test('an unrelated image, or a platform the raw file does not record, gets no verdict', () => {
  const theirs = speedRaw(20);
  const good = manifestFor(zero, commitOf(zero));
  assert.equal(compareRun({ map, entry: zero, manifest: good, ours: ours(theirs), theirs }).verdict, 'SAME');
  const otherImage = compareRun({ map, entry: zero, manifest: { ...good, image: 'python:3.12-slim@sha256:0000' }, ours: ours(theirs), theirs });
  assert.equal(otherImage.verdict, null);
  assert.match(otherImage.why, /pinned image/);
  const otherMachine = compareRun({ map, entry: zero, manifest: { ...good, platform: 'aarch64, Linux, Python 3.11.11' }, ours: ours(theirs), theirs });
  assert.equal(otherMachine.verdict, null);
  assert.match(otherMachine.why, /platform/);
});

test('a run without the scenarios its command selects is refused, a today\'s-code run included', () => {
  const today = map.todaysCode.runs.find((r) => r.id === 'today-find-only');
  const wrong = ours(speedRaw(30, ['click'], today.command));
  const r = compareRun({ map, entry: null, manifest: manifestFor({ id: today.id, command: today.command, n: today.n }, map.todaysCode.commit), ours: wrong });
  assert.equal(r.summary, undefined);
  assert.match(r.why, /not a usable run: .*scenarios \["click"\], the args select \["find"\]/);
  const right = compareRun({ map, entry: null, manifest: manifestFor({ id: today.id, command: today.command, n: today.n }, map.todaysCode.commit), ours: ours(speedRaw(30, ['find'], today.command)) });
  assert.doesNotMatch(right.why, /not a usable run/);
  const flags = ours(speedRaw(20));
  flags.args.stt_ms = 300;
  assert.match(compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: flags, theirs: speedRaw(20) }).why, /args\.stt_ms/);
});

// the export must equal the pinned tree whatever git environment the caller inherits.
function archiveEqualsTree(repo, commit) {
  const out = mkdtempSync(join(tmpdir(), 'freefall-tar-'));
  spawnSync('tar', ['-x', '-C', out], { input: archiveCommit(repo, commit) });
  const files = execFileSync('git', ['-C', repo, 'ls-tree', '-r', '-z', '--name-only', commit], { encoding: 'utf8', env: gitEnv() }).split('\0').filter(Boolean);
  const listed = (function walk(d, pre = '') { return readdirSync(join(out, pre), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(d, `${pre}${e.name}/`) : [`${pre}${e.name}`])); })(out).sort();
  const same = listed.join() === [...files].sort().join() && files.every((f) => readFileSync(join(out, f)).equals(execFileSync('git', ['-C', repo, 'cat-file', 'blob', `${commit}:${f}`], { env: gitEnv() })));
  rmSync(out, { recursive: true, force: true });
  return same;
}
function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
test('no inherited git variable changes the export: GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/KEY/VALUE, a user attributes file, GIT_DIR, autocrlf', () => {
  const repo = tinyRepo();
  const head = git(repo, 'rev-parse', 'HEAD');
  const attrs = join(repo, '..', `attrs-${process.pid}`);
  writeFileSync(attrs, '*.txt export-ignore\nfmt.txt export-subst\n');
  const home = mkdtempSync(join(tmpdir(), 'freefall-home-'));
  mkdirSync(join(home, 'git'), { recursive: true });
  writeFileSync(join(home, 'git', 'attributes'), '*.txt export-ignore\nfmt.txt export-subst\n');
  const other = tinyRepo();
  try {
    assert.ok(archiveEqualsTree(repo, head), 'baseline');
    // a counter-example
    assert.ok(withEnv({ GIT_CONFIG_PARAMETERS: `'core.attributesfile'='${attrs}'` }, () => archiveEqualsTree(repo, head)), 'GIT_CONFIG_PARAMETERS');
    assert.ok(withEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.attributesFile', GIT_CONFIG_VALUE_0: attrs }, () => archiveEqualsTree(repo, head)), 'GIT_CONFIG_COUNT/KEY/VALUE');
    assert.ok(withEnv({ XDG_CONFIG_HOME: home, HOME: home }, () => archiveEqualsTree(repo, head)), 'default user attributes file');
    // variations: another repository named by GIT_DIR, and an end-of-line conversion set by the environment
    assert.ok(withEnv({ GIT_DIR: join(other, '.git') }, () => archiveEqualsTree(repo, head)), 'GIT_DIR');
    assert.ok(withEnv({ GIT_CONFIG_PARAMETERS: "'core.autocrlf'='true' 'core.eol'='crlf'" }, () => archiveEqualsTree(repo, head)), 'autocrlf');
  } finally {
    for (const d of [repo, home, other]) rmSync(d, { recursive: true, force: true });
    rmSync(attrs, { force: true });
  }
});

// whatever can alter an export, the exported tree is verified blob by blob against the pinned commit.
function exportTo(repo, commit, tamper = () => {}) {
  const out = mkdtempSync(join(tmpdir(), 'freefall-export-'));
  try {
    spawnSync('tar', ['-x', '-C', out], { input: archiveCommit(repo, commit) });
    tamper(out);
    return verifyExport(repo, commit, out);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
function withTinyRepo(fn) {
  const repo = tinyRepo();
  try {
    return fn(repo, git(repo, 'rev-parse', 'HEAD'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
test('an untouched export verifies, with its entry count and tree id', () => withTinyRepo((repo, head) => {
  const ok = exportTo(repo, head);
  assert.equal(ok.entries, 4);
  assert.equal(ok.tree, git(repo, 'rev-parse', `${head}^{tree}`));
}));
test('worktree configuration naming an export-ignore attributes file leaves the export identical', () => withTinyRepo((repo, head) => {
  const attrs = join(repo, '.git', 'wt-attrs');
  writeFileSync(attrs, '*.txt export-ignore\n');
  git(repo, 'config', 'extensions.worktreeConfig', 'true');
  git(repo, 'config', '--worktree', 'core.attributesFile', attrs);
  assert.equal(exportTo(repo, head).entries, 4);
}));
test('$GIT_DIR/info/attributes with export-ignore is refused, naming the missing path', () => withTinyRepo((repo, head) => {
  mkdirSync(join(repo, '.git', 'info'), { recursive: true });
  writeFileSync(join(repo, '.git', 'info', 'attributes'), 'dir/a.txt export-ignore\n');
  assert.throws(() => exportTo(repo, head), /dir\/a\.txt is missing from the export/);
}));
test('$GIT_DIR/info/attributes with export-subst on a $Format$ file is refused, naming it', () => withTinyRepo((repo, head) => {
  mkdirSync(join(repo, '.git', 'info'), { recursive: true });
  writeFileSync(join(repo, '.git', 'info', 'attributes'), 'fmt.txt export-subst\n');
  assert.throws(() => exportTo(repo, head), /fmt\.txt differs from the commit's blob/);
}));
test('a file planted in the export directory is refused', () => withTinyRepo((repo, head) => {
  assert.throws(() => exportTo(repo, head, (d) => writeFileSync(join(d, 'planted.py'), 'x')), /planted\.py is not in the commit's tree/);
}));
test('a changed byte in an exported file is refused', () => withTinyRepo((repo, head) => {
  assert.throws(() => exportTo(repo, head, (d) => writeFileSync(join(d, 'dir', 'b.txt'), 'c\n')), /dir\/b\.txt differs from the commit's blob/);
}));
test('an empty directory planted in the export is refused', () => withTinyRepo((repo, head) => {
  assert.throws(() => exportTo(repo, head, (d) => mkdirSync(join(d, 'empty'))), /empty\/ is an empty directory/);
}));
test('attributesFiles reports a worktree-scoped core.attributesFile', () => withTinyRepo((repo, head) => {
  const attrs = join(repo, '.git', 'wt-attrs');
  writeFileSync(attrs, '*.txt export-ignore\n');
  git(repo, 'config', 'extensions.worktreeConfig', 'true');
  git(repo, 'config', '--worktree', 'core.attributesFile', attrs);
  assert.deepEqual(attributesFiles(repo, head), [`core.attributesFile=${attrs}`]);
}));
test('a failing lookup throws instead of reporting no attributes file', () => withTinyRepo((repo, head) => {
  const notRepo = mkdtempSync(join(tmpdir(), 'freefall-not-a-repo-'));
  try {
    assert.throws(() => attributesFiles(notRepo, head));
  } finally {
    rmSync(notRepo, { recursive: true, force: true });
  }
  git(repo, 'config', 'extensions.worktreeConfig', 'true');
  writeFileSync(join(repo, '.git', 'config.worktree'), '[[[ not a config\n');
  assert.throws(() => attributesFiles(repo, head));
}));
test('a config lookup that fails is never read as "not set"', () => {
  assert.equal(configValue({ status: 0, stdout: '/x/attrs\n' }, 'k'), '/x/attrs');
  assert.equal(configValue({ status: 1, stdout: '' }, 'k'), null);
  assert.throws(() => configValue({ status: 3, stdout: '', stderr: 'bad config line 1' }, 'k'), /exit 3\): bad config line 1/);
  assert.throws(() => configValue({ status: null, stdout: '', stderr: '' }, 'k'), /failed/);
});
test('a lost executable bit is refused', () => withTinyRepo((repo, head) => {
  assert.throws(() => exportTo(repo, head, (d) => chmodSync(join(d, 'run.sh'), 0o644)), /run\.sh has the wrong executable bit/);
}));

// scenario names are compared as arrays of known names; the full effective args are compared.
test('a joined scenario name, a scenario arg the command does not set, and a changed default are refused', () => {
  const today = (id) => map.todaysCode.runs.find((r) => r.id === id);
  const judge = (run, raw) => compareRun({ map, entry: null, manifest: manifestFor({ id: run.id, command: run.command, n: run.n }, map.todaysCode.commit), ours: raw });
  const def = today('today-default');
  assert.doesNotMatch(judge(def, ours(speedRaw(30, undefined, def.command))).why, /not a usable run/, 'a good run passes');
  // counter-examples
  const joined = ours(speedRaw(30, ['answer,click,find,scroll,search'], def.command));
  assert.match(judge(def, joined).why, /not a known name/);
  const scenarioArg = ours(speedRaw(30, undefined, def.command));
  scenarioArg.args.scenario = 'find';
  assert.match(judge(def, scenarioArg).why, /args\.scenario is "find", expected "all"/);
  // a default-valued argument changed with no flag on the command
  const seed = ours(speedRaw(30, undefined, def.command));
  seed.args.seed = 2;
  assert.match(judge(def, seed).why, /args\.seed is 2, expected 1/);
  // variations: an extra argument field, a dropped end-of-speech audio, and a table run whose port differs from upstream's
  const extra = ours(speedRaw(30, undefined, def.command));
  extra.args.surprise = true;
  assert.match(judge(def, extra).why, /args\.surprise/);
  const rep = today('today-replay');
  assert.match(judge(rep, ours(replayRaw(30, REPLAY_AUDIOS.filter((a) => a !== 'pause')))).why, /the args select/);
  const theirs = speedRaw(20);
  const port = ours(theirs);
  port.args.port = 9999;
  assert.match(compareRun({ map, entry: zero, manifest: manifestFor(zero, commitOf(zero)), ours: port, theirs }).why, /args\.port is 9999, expected 8793/);
});

// the exact-pin check, by a real TOML parser (python's tomllib, the pyproject read on stdin, never in code).
const PIN = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9._,-]+\])?==[0-9][A-Za-z0-9.+!-]*(\s*;\s*\S.*)?$/;
function pinProblems(pyproject) {
  const read = spawnSync('python3', ['-c', 'import json, sys, tomllib\nd = tomllib.loads(sys.stdin.read())\np = d.get("project", {})\nprint(json.dumps({"deps": p.get("dependencies"), "dev": p.get("optional-dependencies", {}).get("dev")}))'], { input: pyproject, encoding: 'utf8' });
  if (read.status !== 0) return [`pyproject: ${read.stderr.trim()}`];
  const { deps, dev } = JSON.parse(read.stdout);
  if (!Array.isArray(deps) || !Array.isArray(dev)) return ['pyproject: no dependencies or no dev extra'];
  return [...deps, ...dev].filter((d) => typeof d !== 'string' || !PIN.test(d) || d.includes('*')).map((d) => `not an exact pin: ${d}`);
}

test('the pin check reads the TOML itself: single quotes, extras with brackets and wildcards', () => {
  assert.deepEqual(pinProblems('[project]\ndependencies = ["a==1.0", \'b==2.0; sys_platform == "darwin"\', "c[x]==3.0"]\n[project.optional-dependencies]\ndev = ["d==4.0"]\n'), []);
  assert.deepEqual(pinProblems('[project]\ndependencies = [\'a>=1.0\']\n[project.optional-dependencies]\ndev = []\n'), ['not an exact pin: a>=1.0']);
  assert.deepEqual(pinProblems('[project]\ndependencies = ["websockets[asyncio]==15.0.1", "e==1.*"]\n[project.optional-dependencies]\ndev = ["f"]\n'), ['not an exact pin: e==1.*', 'not an exact pin: f']);
});

// Against upstream itself, when a full clone is at hand (FREEFALL_UPSTREAM): the map's commands, raw files, stated rows
// and arguments, and the facts the kit relies on. Sections, headings, dates and machines are not checked here.
const clone = process.env.FREEFALL_UPSTREAM;
const needClone = !clone && 'set FREEFALL_UPSTREAM to a full clone of upstream';
const at = (commit, path) => upstreamFile(clone, commit, path);
const commits = () => [...new Set([...Object.values(map.publishingCommits).map((c) => c.commit), map.upstream.pinnedCommit])];

test('the map covers every speed table on upstream\'s page at the pin, with its exact command, n, raw file and label', { skip: needClone }, () => {
  const printed = [...at(map.upstream.pinnedCommit, 'BENCHMARKS.md').matchAll(/^`(\.venv\/bin\/python scripts\/bench_speed\.py[^`]*)`: (\d+) runs per \w+.*Raw: \[`([^`]+)`\]/gm)].map((m) => ({ command: m[1], n: Number(m[2]), raw: `benchmarks/${m[3]}` }));
  assert.equal(printed.length, 14);
  assert.deepEqual(map.tables.map(({ command, n, raw }) => ({ command, n, raw })), printed);
});

test('each raw file was added by its publishing commit and is byte-identical at the pin', { skip: needClone }, () => {
  for (const t of map.tables) {
    const commit = commitOf(t);
    assert.ok(addedIn(clone, commit, t.raw), `${t.raw} added by ${commit.slice(0, 7)}`);
    assert.equal(at(commit, t.raw), at(map.upstream.pinnedCommit, t.raw), t.raw);
    assert.equal(JSON.parse(at(commit, t.raw)).args.label, t.label);
  }
});

test("each table's find row is the one its reason states", { skip: needClone }, () => {
  const stating = map.tables.filter((t) => /find row/.test(t.reason));
  assert.ok(stating.length >= 10);
  for (const t of stating) {
    const find = JSON.parse(at(commitOf(t), t.raw)).results.find;
    const stated = /find row \((\d+)\/(\d+), (no planner call|one planner call)\)/.exec(t.reason);
    assert.ok(find, `${t.id}: a find scenario`);
    assert.ok(stated, `${t.id}: the find row stated as "find row (a/n, no|one planner call)"`);
    const calls = find.reduce((a, r) => a + r.planner_turns, 0);
    assert.equal(`${find.filter((r) => r.ok).length}/${find.length}`, `${stated[1]}/${stated[2]}`, t.id);
    assert.equal(stated[3] === 'no planner call' ? 0 : find.length, calls, t.id);
  }
});

test("each end-of-speech table's scroll+fan row is the one its reason states", { skip: needClone }, () => {
  for (const t of map.tables.filter((x) => x.kind === 'replay')) {
    const fan = JSON.parse(at(commitOf(t), t.raw)).results['scroll+fan'];
    const stated = /scroll\+fan row \(no end (\d+)\/(\d+)\)/.exec(t.reason);
    assert.ok(stated, `${t.id}: the scroll+fan row stated`);
    assert.equal(`${fan.filter((r) => r.no_end).length}/${fan.length}`, `${stated[1]}/${stated[2]}`, t.id);
  }
});

test("the noise-escape raw file does not record exactly the arguments the bench script at its commit declares", { skip: needClone }, () => {
  const t = entryOf('endpoint-step4-endpointing');
  const script = at(commitOf(t), 'scripts/bench_speed.py');
  const declared = new Set([...script.matchAll(/add_argument\(\s*"--([\w-]+)"/g)].map((m) => m[1].replaceAll('-', '_')));
  declared.delete('scratch');
  const recorded = Object.keys(JSON.parse(at(commitOf(t), t.raw)).args);
  // Declared against recorded: two declared arguments absent from the raw file, nothing extra in it. That is the whole
  // of what this table's reason rests on.
  assert.deepEqual([...declared].filter((k) => !recorded.includes(k)).sort(), ['codex_start_ms', 'planner']);
  assert.deepEqual(recorded.filter((k) => !declared.has(k)), []);
  assert.equal(t.status, 'not-re-runnable');
  assert.match(t.reason, /records exactly the arguments the bench script at that commit declares, other than --scratch, a local output folder that none of the published raw files records\. This raw file records neither planner nor codex_start_ms, which that script declares/);
  assert.doesNotMatch(t.reason, /\b(writes|serializ\w*|earlier|older|before)\b/);
  // Supporting only, no public claim rests on it: the script saves its parsed namespace but --scratch under "args".
  assert.match(script, /saved = \{k: v for k, v in vars\(args\)\.items\(\) if k != "scratch"\}/);
});

test('the one exception the rule states holds: no raw file named in the map records a scratch argument', { skip: needClone }, () => {
  let files = 0;
  for (const t of map.tables) {
    if (!t.raw) continue;
    const raw = JSON.parse(at(commitOf(t), t.raw));
    assert.ok(raw.args && typeof raw.args === 'object', `${t.id}: args`);
    assert.equal(Object.hasOwn(raw.args, 'scratch'), false, `${t.id}: records scratch`);
    files++;
  }
  assert.equal(files, map.tables.filter((t) => t.raw).length);
  assert.ok(files >= 6, `${files} raw files`);
});

test('every candidate reason states the --scratch exception the comparison applies', () => {
  for (const t of map.tables.filter((x) => x.status === 'candidate')) assert.match(t.reason, /declares \(other than --scratch, a local output folder that none of the published raw files records\)/, t.id);
});

test('no table reason says what the bench script writes into a raw file or serializes', () => {
  for (const t of map.tables) assert.doesNotMatch(t.reason, /\b(writes|serializ\w*)\b/, t.id);
});

test("each candidate's raw file records exactly the arguments the bench script at its commit declares, and a frames counter only where that script has one", { skip: needClone }, () => {
  for (const t of map.tables.filter((x) => x.status === 'candidate')) {
    const script = at(commitOf(t), 'scripts/bench_speed.py');
    const takes = new Set([...script.matchAll(/add_argument\(\s*"--([\w-]+)"/g)].map((m) => m[1].replaceAll('-', '_')));
    const raw = JSON.parse(at(commitOf(t), t.raw));
    // The raw file records exactly the arguments that commit's bench script declares (all but --scratch).
    takes.delete('scratch');
    assert.deepEqual(Object.keys(raw.args).sort(), [...takes].sort(), `${t.id}: the arguments at ${t.publishedIn}`);
    if (t.kind === 'speed') {
      const hasFrames = Object.values(raw.results).flat().some((r) => 'model_frames' in r);
      assert.equal(hasFrames, script.includes('"model_frames"'), `${t.id}: frames counter`);
    }
  }
});

test('in upstream\'s script every line that uses --label or --scratch builds a path or the summary, and only --scratch is left out of the raw file', { skip: needClone }, () => {
  const allowed = [
    /^scratch = Path\(args\.scratch\)\.resolve\(\)/,
    /^runs_dir = scratch \/ f"speed-\{args\.label\}"$/,
    /^script = scratch \/ f"speed-script-\{args\.label\}-\{name\}\.txt"$/,
    /^Path\(args\.scratch\)\.mkdir\(parents=True, exist_ok=True\)$/,
    /^out = Path\(args\.scratch\) \/ f"(speed|endpoint)-result-\{args\.label\}\.json"$/,
    /^f"\\n\{args\.label\}: end-of-speech replay, /,
    /^f"\{args\.label\}: \{args\.runs\} runs per scenario, /,
  ];
  for (const commit of commits()) {
    const lines = at(commit, 'scripts/bench_speed.py').split('\n').map((l) => l.trim()).filter((l) => /args\.(label|scratch)/.test(l));
    assert.ok(lines.length >= 7, commit);
    for (const l of lines) assert.ok(allowed.some((re) => re.test(l)), `${commit.slice(0, 7)}: ${l}`);
    // The raw file keeps every argument but --scratch, so the label reaches its args and the output folder never does.
    assert.match(at(commit, 'scripts/bench_speed.py'), /saved = \{k: v for k, v in vars\(args\)\.items\(\) if k != "scratch"\}/, commit);
  }
});

test('at each exported commit every dependency the pyproject lists is pinned with ==', { skip: needClone }, () => {
  for (const commit of commits()) assert.deepEqual(pinProblems(at(commit, 'pyproject.toml')), [], commit);
});

test('each commit the kit exports from upstream verifies against its own tree', { skip: needClone }, () => {
  for (const commit of commits()) {
    const out = mkdtempSync(join(tmpdir(), 'freefall-export-'));
    try {
      spawnSync('tar', ['-x', '-C', out], { input: archiveCommit(clone, commit) });
      assert.ok(verifyExport(clone, commit, out).entries > 100, commit);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }
});

test('no attributes file the kit can see (tree, info/attributes, the clone\'s core.attributesFile) applies at any of its commits', { skip: needClone }, () => {
  for (const commit of commits()) assert.deepEqual(attributesFiles(clone, commit), [], commit);
});

// The lab page's own facts about upstream. They are here, not beside the page's other tests, because the workflow job
// that has a clone runs this file and the recount's, and starts only when a kit file or the map changes. So the record
// and the one fixed figure are pinned here as well: changing either needs a change to this file, and that starts the job.
const RECORD_SHA256 = 'a3b8fc28c824bdfa0e7ff966a5dffa5e195e11e0fdd4602d98c4266c522a0d21';
const record = () => JSON.parse(readFileSync(RECORD, 'utf8'));

test('the lab record and the printed-times figure are the ones pinned beside their check against upstream', () => {
  assert.equal(createHash('sha256').update(readFileSync(RECORD)).digest('hex'), RECORD_SHA256);
  assert.equal(PRINTED_GAP_MS, 30);
});

test('every test file that needs a clone of upstream is run by the workflow job that has one', () => {
  const workflow = readFileSync(new URL('../.github/workflows/freefall-reproduce.yml', import.meta.url), 'utf8');
  const [, files] = /^ +FREEFALL_UPSTREAM=\S+ node --test (.+)$/m.exec(workflow);
  const here = new URL('./', import.meta.url);
  const needing = readdirSync(here).filter((f) => f.endsWith('.test.mjs') && readFileSync(new URL(f, here), 'utf8').includes('FREEFALL_UPSTREAM')).map((f) => `scripts/${f}`);
  assert.deepEqual(needing.sort(), files.trim().split(/\s+/).sort());
});

test('the committed lab record and its pin are what upstream\'s files and the archived re-runs give', { skip: needClone }, () => {
  const out = spawnSync(process.execPath, [new URL('./freefall-results.mjs', import.meta.url).pathname, '--read-on', record().readOn, '--upstream', clone, '--check'], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stdout + out.stderr);
});

test('the pinned planner ids, printed planner table and provider table are the ones upstream\'s page prints at the pinned commit', { skip: needClone }, () => {
  const page = parsePublished(upstreamFile(clone, map.upstream.pinnedCommit, 'BENCHMARKS.md'));
  assert.deepEqual(page.planners.map((p) => p.planner).sort(), [...PLANNER_IDS].sort());
  assert.deepEqual(page.planners.map(({ spendCell, cells, unreadable, ...keep }) => keep), PUBLISHED_PLANNERS);
  assert.deepEqual(Object.fromEntries(Object.entries(page.providers).map(([route, { cells, ...row }]) => [route, row])), PROVIDER_TABLE);
});
test("upstream's recorded cells are the ones in its raw files at their commits, and the page derives the compare tool's verdicts", { skip: needClone }, () => withRuns((dir) => {
  const r = record();
  for (const { table, runs, upstream } of deriveReruns(r).tables) {
    const entry = map.tables.find((t) => t.id === table.id);
    const theirs = JSON.parse(upstreamFile(clone, table.publishedIn, entry.raw));
    assert.deepEqual(upstream.scenarios, cellsOf(theirs));
    for (const { machine, verdict } of runs) {
      const base = join(dir, machine.folder, table.id);
      const [manifest, ours] = ['.manifest.json', '.json'].map((x) => JSON.parse(readFileSync(`${base}${x}`, 'utf8')));
      assert.equal(verdict, compareRun({ map, entry, manifest, ours, theirs }).verdict);
    }
  }
}));
test("upstream's printed times are its raw runs interpolated, and the page states their largest distance from the times shown", { skip: needClone }, () => {
  const page = upstreamFile(clone, map.upstream.pinnedCommit, 'BENCHMARKS.md');
  const interpolated = (values, q) => {
    const xs = values.toSorted((a, b) => a - b);
    const at = (xs.length - 1) * q;
    return xs[Math.floor(at)] + (xs[Math.ceil(at)] - xs[Math.floor(at)]) * (at % 1);
  };
  let largest = 0;
  let cells = 0;
  for (const { table, upstream } of deriveReruns(record()).tables) {
    const entry = map.tables.find((t) => t.id === table.id);
    const raw = JSON.parse(upstreamFile(clone, table.publishedIn, entry.raw));
    const parts = page.split(/^#+ /m).filter((x) => x.includes(`](${entry.raw})`));
    assert.equal(parts.length, 1, `${table.id}: one section of upstream's page`);
    const cellsAt = (start) => {
      const found = parts[0].split('\n').filter((l) => l.startsWith(start));
      assert.equal(found.length, 1, `${table.id}: one line "${start}"`);
      return found[0].split('|').map((c) => c.trim());
    };
    const header = cellsAt('| scenario |');
    for (const x of upstream.scenarios) {
      const row = cellsAt(`| ${x.scenario} |`);
      for (const clock of ['feedback', 'done']) {
        const printed = row[header.indexOf(`${clock} p50 / p95`)].split(' / ').map(Number);
        for (const [i, q] of [0.5, 0.95].entries()) {
          assert.ok(Math.abs(printed[i] - interpolated(raw.results[x.scenario].map((r) => r[`${clock}_ms`]), q)) <= 0.5, `${table.id} ${x.scenario} ${clock}`);
          largest = Math.max(largest, Math.abs(printed[i] - x[`${clock}${['P50', 'P95'][i]}`]));
          cells++;
        }
      }
    }
  }
  assert.equal(cells, 84);
  assert.equal(PRINTED_GAP_MS, largest);
});
