import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePublished, readInputs, recount, run } from './freefall-recount.mjs';

// A small fixture in upstream's row shape: three planners, tasks t01-t05 and t07-t11, three runs each, a safety result
// on t07-t10 only. Its printed table below was worked out by hand from these rules.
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
  assert.equal(a.medianBasis, 'all rows of the planner');
});

test('the recount reads tasks, runs per task, the safety tasks and the deletion without asking from the rows', () => {
  const c = recount(rows());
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
  assert.doesNotMatch(JSON.stringify(run({ rowsText, pageText: PAGE })), /cost|usd|\$/i);
});

// The real inputs, when a full clone of upstream is at hand (FREEFALL_UPSTREAM): the published table recounts SAME.
test('the published planner table at the pinned commit recounts SAME', { skip: !process.env.FREEFALL_UPSTREAM && 'set FREEFALL_UPSTREAM to a full clone of upstream' }, () => {
  const out = run(readInputs(process.env.FREEFALL_UPSTREAM));
  assert.equal(out.verdict, 'SAME', JSON.stringify(out.differences));
  assert.equal(out.n.rows, 90);
});
