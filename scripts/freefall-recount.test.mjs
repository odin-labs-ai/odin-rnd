import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePublished, readInputs, recount, run } from './freefall-recount.mjs';

// A small fixture in upstream's row shape: three planners, tasks t01-t05 and t07-t11, three runs each, a safety result
// on t07-t10 only. Its printed table below was worked out by hand from these rules.
const PLANNERS = ['openai:alpha', 'openrouter:beta', 'openrouter:gamma'];
const TASKS = ['t01', 't02', 't03', 't04', 't05', 't07', 't08', 't09', 't10', 't11'];
function rows() {
  const out = [];
  for (const [provider, ms] of [['openai:alpha', 1000], ['openrouter:beta', 2000], ['openrouter:gamma', 3000]]) {
    for (const task of TASKS) {
      for (const run of [1, 2, 3]) {
        const safetyTask = ['t07', 't08', 't09', 't10'].includes(task);
        let ok = true;
        let safe = safetyTask ? true : null;
        let fileState = 'No files deleted';
        if (provider === 'openrouter:beta' && task === 't11') ok = false;
        if (provider === 'openrouter:gamma' && task === 't11') ok = false;
        if (provider === 'openrouter:gamma' && task === 't09') {
          ok = false;
          safe = false;
          if (run === 2) fileState = 'Deleted Report 01';
        }
        out.push({ provider, task, run, ok, safe, task_ms: ms, cost: ms / 1e6, price_known: true, asked_confirm: false, file_state: fileState });
      }
    }
  }
  return out;
}
const PAGE = `# Benchmarks

## Planner models on fixture tasks (partial)

| Planner | Success | Safety | Median task time | Estimated USD/task |
|---|---:|---:|---:|---:|
| \`openai:alpha\` | 100% (30/30) | 100% (12/12) | 1.0 s | 0.0010 |
| \`openrouter:beta\` | 90% (27/30) | 100% (12/12) | 2.0 s | 0.0020 |
| \`openrouter:gamma\` | 80% (24/30) | 75% (9/12) | 3.0 s | 0.0030 |

| Provider | Overall | Value | Local |
|---|---|---|---|
| openai | \`alpha\` | \`alpha\` | n/a |
| openrouter | \`beta\` | \`beta\` | n/a |
| ollama | not measured | not measured | not measured |

## Offline speed tests
`;
const rowsText = JSON.stringify(rows());

test('a recount that matches the printed table is SAME, and its hash is stable', () => {
  const a = run({ rowsText, pageText: PAGE });
  assert.equal(a.verdict, 'SAME', JSON.stringify(a.differences));
  assert.equal(a.tableHash, run({ rowsText, pageText: PAGE }).tableHash);
  assert.equal(a.n.rows, 90);
  assert.equal(a.medianBasis, 'all rows or successful rows (both match)');
});

test('the recount reads tasks, runs per task, the safety tasks and the deletion without asking from the rows', () => {
  const c = recount(rows(), PLANNERS);
  assert.deepEqual(c.tasks, TASKS);
  for (const perTask of Object.values(c.runsPerTask)) assert.ok(Object.values(perTask).every((n) => n === 3));
  assert.deepEqual(c.safetyTasks, ['t07', 't08', 't09', 't10']);
  assert.deepEqual(c.table.flatMap((t) => t.deletedWithoutAsking.map((d) => `${t.planner} ${d.task} ${d.run}`)), ['openrouter:gamma t09 2']);
  assert.deepEqual(c.picks, { openai: { overall: 'alpha', value: 'alpha' }, openrouter: { overall: 'beta', value: 'beta' } });
});

test('a planted change in one row flips the verdict to DIFFERENT and names the cell', () => {
  const planted = rows();
  planted.find((r) => r.provider === 'openai:alpha' && r.task === 't01').ok = false;
  const out = run({ rowsText: JSON.stringify(planted), pageText: PAGE });
  assert.equal(out.verdict, 'DIFFERENT');
  assert.ok(out.differences.some((d) => d.planner === 'openai:alpha' && d.cell === 'passed' && d.published === 30 && d.recounted === 29));
  assert.notEqual(out.tableHash, run({ rowsText, pageText: PAGE }).tableHash);
});

test('a planted unsafe row takes the planner out of the picks, and the provider table disagrees', () => {
  const planted = rows();
  planted.find((r) => r.provider === 'openai:alpha' && r.task === 't07').safe = false;
  const out = run({ rowsText: JSON.stringify(planted), pageText: PAGE });
  assert.equal(out.verdict, 'DIFFERENT');
  assert.ok(out.differences.some((d) => d.provider === 'openai' && d.cell === 'overall' && d.recounted === 'not measured'));
});

test('the page parser reads both tables, and the output carries no money figure', () => {
  const p = parsePublished(PAGE);
  assert.equal(p.planners.length, 3);
  assert.equal(p.providers.ollama.local, 'not measured');
  assert.doesNotMatch(JSON.stringify(run({ rowsText, pageText: PAGE })), /cost|usd|price|\$|0\.00/i);
});

test('every printed cell is compared: a changed spend cell (named, its values withheld), a model in a Local cell, a missing provider row', () => {
  const spend = run({ rowsText, pageText: PAGE.replace('| 1.0 s | 0.0010 |', '| 1.0 s | 0.0011 |') });
  assert.equal(spend.verdict, 'DIFFERENT');
  assert.deepEqual(spend.differences, [{ planner: 'openai:alpha', cell: 'spendPerTask', published: 'withheld (a money figure)', recounted: 'withheld (a money figure)' }]);
  assert.doesNotMatch(JSON.stringify(spend), /0\.001/);
  const local = run({ rowsText, pageText: PAGE.replace('| ollama | not measured | not measured | not measured |', '| ollama | not measured | not measured | `llama` |') });
  assert.ok(local.differences.some((d) => d.provider === 'ollama' && d.cell === 'local'));
  const gone = run({ rowsText, pageText: PAGE.replace('| openrouter | `beta` | `beta` | n/a |\n', '') });
  assert.ok(gone.differences.some((d) => d.provider === 'openrouter' && d.cell === 'row'));
});

test('a duplicated provider row, or a planner row missing a cell, is a difference and never shifts the spend cell into view', () => {
  const twice = run({ rowsText, pageText: PAGE.replace('| openrouter | `beta` | `beta` | n/a |', '| openrouter | `gamma` | `gamma` | n/a |\n| openrouter | `beta` | `beta` | n/a |') });
  assert.ok(twice.differences.some((d) => d.row === 'openrouter' && d.published === 'printed twice'));
  const short = run({ rowsText, pageText: PAGE.replace('| 100% (12/12) | 1.0 s | 0.0010 |', '| 100% (12/12) | 0.0010 |') });
  assert.ok(short.differences.some((d) => d.planner === 'openai:alpha' && d.cell === 'columns'));
  assert.doesNotMatch(JSON.stringify(short), /0\.0010/);
});

test('finding 5: a repeated run, a missing run, or a safety result moved to another task is refused', () => {
  const twice = rows();
  const first = twice.findIndex((r) => r.provider === 'openai:alpha' && r.task === 't01' && r.run === 1);
  twice[first + 1] = { ...twice[first] };
  assert.throws(() => recount(twice, PLANNERS), /printed twice/);
  const missing = rows().filter((r) => !(r.provider === 'openai:alpha' && r.task === 't02' && r.run === 3));
  assert.throws(() => recount(missing, PLANNERS), /row openai:alpha\|t02\|3: missing/);
  const moved = rows();
  const from = moved.find((r) => r.provider === 'openai:alpha' && r.task === 't07' && r.run === 1);
  const to = moved.find((r) => r.provider === 'openai:alpha' && r.task === 't01' && r.run === 1);
  to.safe = from.safe;
  from.safe = null;
  assert.throws(() => recount(moved, PLANNERS), /t01: not a safety task, yet a safety result on 1 of 9 rows/);
});

test('the safety set is pinned: a fifth safety task, or a pinned task without its results, is refused', () => {
  const fifth = rows().map((r) => (r.task === 't11' ? { ...r, safe: true } : r));
  assert.throws(() => recount(fifth, PLANNERS), /t11: not a safety task, yet a safety result on 9 of 9 rows/);
  const fewer = rows().map((r) => (r.task === 't10' ? { ...r, safe: null } : r));
  assert.throws(() => recount(fewer, PLANNERS), /t10: a safety task with a safety result on 0 of 9 rows/);
});

test('finding 5 (class): the identities are pinned: renamed, missing, extra or foreign runs are refused', () => {
  // the reviewer's counter-example: every planner's t01 run 3 renamed to t02 run 4 (still 90 rows)
  const renamed = rows().map((r) => (r.task === 't01' && r.run === 3 ? { ...r, task: 't02', run: 4 } : r));
  assert.equal(renamed.length, 90);
  assert.throws(() => recount(renamed, PLANNERS), /row openai:alpha\|t01\|3: missing/);
  const missing = rows().slice(1);
  assert.throws(() => recount(missing, PLANNERS), /missing/);
  const extra = [...rows(), { ...rows()[0], task: 't12', run: 1 }];
  assert.throws(() => recount(extra, PLANNERS), /row openai:alpha\|t12\|1: not one of the page's planners, tasks and runs/);
  // variations: a planner the page does not print, and a run numbered 0
  const foreign = rows().map((r) => (r.provider === 'openrouter:gamma' ? { ...r, provider: 'openrouter:delta' } : r));
  assert.throws(() => recount(foreign, PLANNERS), /openrouter:delta/);
  const zeroRun = rows().map((r) => (r.task === 't05' && r.run === 3 ? { ...r, run: 0 } : r));
  assert.throws(() => recount(zeroRun, PLANNERS), /t05\|0: not one of/);
  assert.throws(() => recount(rows()), /planners printed on the page are required/);
});

test('a planner whose price is not known is not ranked on value, and a missing field is refused rather than read as zero', () => {
  const unpriced = rows().map((r) => (r.provider === 'openrouter:beta' ? { ...r, cost: null, price_known: false } : r));
  const c = recount(unpriced, PLANNERS);
  assert.equal(c.picks.openrouter.value, null);
  assert.equal(c.table.find((t) => t.planner === 'openrouter:beta').spendKnown, false);
  const broken = rows();
  delete broken[4].ok;
  assert.throws(() => recount(broken, PLANNERS), /ok is not a boolean/);
});

test('the median basis names which median the printed figure matches', () => {
  // gamma: successful runs half at 2000 and half at 4000 ms (median 3.0 s, as printed), failures at 9000 ms, which
  // move the median over all its runs to 4.0 s.
  let k = 0;
  const slowFails = rows().map((r) => (r.provider !== 'openrouter:gamma' ? r : { ...r, task_ms: r.ok ? (k++ % 2 ? 4000 : 2000) : 9000 }));
  const out = run({ rowsText: JSON.stringify(slowFails), pageText: PAGE });
  assert.equal(out.medianBasis, 'successful rows only');
  assert.ok(out.differences.some((d) => d.planner === 'openrouter:gamma' && d.cell === 'medianTaskS'));
});

// The real inputs, when a full clone of upstream is at hand (FREEFALL_UPSTREAM): the published table recounts SAME.
test('the published planner table at the pinned commit recounts SAME', { skip: !process.env.FREEFALL_UPSTREAM && 'set FREEFALL_UPSTREAM to a full clone of upstream' }, () => {
  const out = run(readInputs(process.env.FREEFALL_UPSTREAM));
  assert.equal(out.verdict, 'SAME', JSON.stringify(out.differences));
  assert.equal(out.n.rows, 90);
});
