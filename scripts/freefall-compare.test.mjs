import assert from 'node:assert/strict';
import test from 'node:test';
import { compareRun, percentile } from './freefall-compare.mjs';
import { benchArgv, loadMap, runsOf } from './freefall-rerun.mjs';
import { upstreamFile } from './freefall-upstream.mjs';

const map = loadMap();
const entryOf = (id) => map.tables.find((t) => t.id === id);
const commitOf = (entry) => map.publishingCommits[entry.publishedIn].commit;

// A raw file in the shape upstream's bench script writes: { args, machine, date, results: { scenario: [run, ...] } }.
function speedRaw(n, scenarios = ['search', 'answer', 'scroll', 'find', 'click']) {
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
  return { args: { runs: n, label: 'fixture' }, machine: 'Apple M1 Pro, Darwin 25.6.0, Python 3.11.11', date: '2026-12-17', results };
}
function replayRaw(n) {
  const results = {};
  for (const a of ['answer', 'scroll+fan']) results[a] = Array.from({ length: n }, () => ({ endpoint_ms: a === 'answer' ? 520 : 820, cut_off: false, no_end: false }));
  return { args: { runs: n, replay: true }, machine: 'Apple M1 Pro, Darwin 25.6.0, Python 3.11.11', date: '2026-12-15', results };
}
const manifestFor = (entry, commit) => ({
  id: entry.id,
  upstreamCommit: commit,
  command: entry.command,
  n: entry.n,
  machineClass: 'test class',
  platform: 'x86_64, Linux, Python 3.11.11',
  startedAt: '2026-12-19T00:00:00Z',
  endedAt: '2026-12-19T00:10:00Z',
});

test('identical inputs on the candidate commit: SAME, with every timing carrying n and both machines', () => {
  const entry = entryOf('speed-release-zero-model');
  const theirs = speedRaw(20);
  const r = compareRun({ map, entry, manifest: manifestFor(entry, commitOf(entry)), ours: structuredClone(theirs), theirs });
  assert.equal(r.verdict, 'SAME');
  assert.equal(r.upstreamMachine, 'Apple M1 Pro, Darwin 25.6.0, Python 3.11.11');
  assert.match(r.ourMachine, /test class/);
  assert.match(r.window.start, /^2026-12-19T/);
  for (const s of r.scenarios) {
    assert.deepEqual(s.n, { ours: 20, upstream: 20 });
    assert.equal(s.measured.done.p50.delta, 0);
  }
});

test('a different success count is UNRESOLVED (never DIFFERENT) and names the table and scenario', () => {
  const entry = entryOf('speed-release-zero-model');
  const theirs = speedRaw(20);
  const ours = structuredClone(theirs);
  ours.results.find[0].ok = false;
  const r = compareRun({ map, entry, manifest: manifestFor(entry, commitOf(entry)), ours, theirs });
  assert.equal(r.verdict, 'UNRESOLVED');
  assert.equal(r.table, 'speed-release-zero-model');
  assert.match(r.why, /find: success 19\/20 here, 20\/20 upstream/);
});

test('a different planner-call count is UNRESOLVED; timings alone never change the verdict', () => {
  const entry = entryOf('speed-step9-after');
  const theirs = speedRaw(30);
  const slower = structuredClone(theirs);
  for (const runs of Object.values(slower.results)) for (const run of runs) run.done_ms += 500;
  const slow = compareRun({ map, entry, manifest: manifestFor(entry, commitOf(entry)), ours: slower, theirs });
  assert.equal(slow.verdict, 'SAME');
  assert.equal(slow.scenarios[0].measured.done.p50.delta, 500);
  const extra = structuredClone(theirs);
  extra.results.click[3].planner_turns += 1;
  const r = compareRun({ map, entry, manifest: manifestFor(entry, commitOf(entry)), ours: extra, theirs });
  assert.equal(r.verdict, 'UNRESOLVED');
  assert.match(r.why, /click: plannerCalls/);
});

test('inputs from different upstream commits get no verdict at all', () => {
  const entry = entryOf('speed-release-zero-model');
  const theirs = speedRaw(20);
  const r = compareRun({ map, entry, manifest: manifestFor(entry, map.todaysCode.commit), ours: theirs, theirs });
  assert.equal(r.verdict, null);
  assert.equal(r.scenarios, undefined);
  assert.match(r.why, /different code states/);
});

test("today's code and tables marked not re-runnable get no verdict", () => {
  const today = map.todaysCode.runs[0];
  const t = compareRun({ map, entry: null, manifest: manifestFor({ id: today.id, command: today.command, n: today.n }, map.todaysCode.commit) });
  assert.equal(t.verdict, null);
  assert.equal(t.label, "today's code");
  const entry = entryOf('speed-baseline');
  const theirs = speedRaw(30);
  assert.equal(compareRun({ map, entry, manifest: manifestFor(entry, commitOf(entry)), ours: theirs, theirs }).verdict, null);
});

test('end-of-speech tables compare cut-off and no-end counts', () => {
  const entry = entryOf('endpoint-step4-endpointing');
  const theirs = replayRaw(30);
  const ours = structuredClone(theirs);
  ours.results['scroll+fan'][0].no_end = true;
  const r = compareRun({ map, entry, manifest: manifestFor(entry, commitOf(entry)), ours, theirs });
  assert.equal(r.verdict, 'UNRESOLVED');
  assert.match(r.why, /scroll\+fan: noEnd 1\/30 here, 0\/30 upstream/);
});

test('nearest-rank percentiles skip missing clocks', () => {
  assert.equal(percentile([5, 1, null, 3, 2, 4], 50), 3);
  assert.equal(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 95), 19);
  assert.equal(percentile([null, null], 50), null);
});

test('the map: fourteen tables, full commit ids, a reason for every verdict, six re-runnable', () => {
  assert.equal(map.tables.length, 14);
  assert.match(map.upstream.pinnedCommit, /^[0-9a-f]{40}$/);
  for (const c of Object.values(map.publishingCommits)) assert.match(c.commit, /^[0-9a-f]{40}$/);
  for (const t of map.tables) {
    assert.ok(['candidate', 'not-re-runnable'].includes(t.status));
    assert.ok(t.reason.length > 40, `${t.id}: a reason a reader can check`);
    assert.ok(map.publishingCommits[t.publishedIn], `${t.id}: a known publishing commit`);
  }
  assert.deepEqual(map.tables.filter((t) => t.status === 'candidate').map((t) => t.id), ['speed-browser-only-shortcuts', 'speed-release-zero-model', 'speed-release-measured-model', 'speed-step9-after-busy', 'speed-step9-after', 'endpoint-step4-endpointing']);
});

test('the kit adds only --label and --scratch to the published command', () => {
  const runs = runsOf(map);
  const zero = runs.find((r) => r.id === 'speed-release-zero-model');
  assert.deepEqual(benchArgv(zero), ['/src/.venv/bin/python', 'scripts/bench_speed.py', '--runs', '20', '--stt-ms', '0', '--ttft-ms', '0', '--decide-ms', '0', '--jitter', '0', '--endpoint', 'release:0', '--label', 'zero-model', '--scratch', '/out']);
  assert.equal(zero.commit, '8fc22dd0255aebf05d1aa777dd2920ebdcdd472a');
  assert.ok(runs.filter((r) => r.group === 'today').every((r) => r.commit === map.upstream.pinnedCommit));
});

// Against upstream itself, when a full clone is at hand (FREEFALL_UPSTREAM).
const clone = process.env.FREEFALL_UPSTREAM;
test('the map covers every speed table on upstream\'s page at the pin, with its exact command, n, raw file and label', { skip: !clone && 'set FREEFALL_UPSTREAM to a full clone of upstream' }, () => {
  const page = upstreamFile(clone, map.upstream.pinnedCommit, 'BENCHMARKS.md');
  const printed = [...page.matchAll(/^`(\.venv\/bin\/python scripts\/bench_speed\.py[^`]*)`: (\d+) runs per \w+.*Raw: \[`([^`]+)`\]/gm)].map((m) => ({ command: m[1], n: Number(m[2]), raw: `benchmarks/${m[3]}` }));
  assert.equal(printed.length, 14);
  assert.deepEqual(map.tables.map(({ command, n, raw }) => ({ command, n, raw })), printed);
  for (const t of map.tables) {
    assert.equal(JSON.parse(upstreamFile(clone, map.upstream.pinnedCommit, t.raw)).args.label, t.label);
    // The raw file is byte-identical at its publishing commit and at the pin.
    assert.equal(upstreamFile(clone, map.publishingCommits[t.publishedIn].commit, t.raw), upstreamFile(clone, map.upstream.pinnedCommit, t.raw));
  }
});
