import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { agentGuide, recordedDemo, demoCommands } from './agent-guide.mjs';
import { projects } from './witness-records.mjs';

const experiments = {
  completedAt: '2026-01-01T00:00:00Z',
  runs: [{ id: 'module-layering', passed: true, cleanScore: 1, driftScore: 0 }],
};
const witnesses = () => projects.map(project => ({
  project,
  completedAt: '2026-01-01T00:00:00Z',
  metrics: ['defects-detected', 'declared-preservation', 'controlled-corrections']
    .map(id => ({ id, numerator: 1, denominator: 1 })),
}));

test('a missing record stops the agent guide with a named error, not a TypeError', () => {
  assert.doesNotThrow(() => agentGuide(experiments, witnesses(), '2026-01-01T00:00:00Z'));
  assert.throws(() => agentGuide({ ...experiments, runs: [] }, witnesses(), 'x'),
    { message: "agent guide: experiments run 'module-layering' is missing from the recorded data" });
  assert.throws(() => agentGuide(experiments, witnesses().slice(1), 'x'),
    { message: `agent guide: witness record '${projects[0]}' is missing from the recorded data` });
  const renamed = witnesses().map(record => ({ ...record, metrics: [] }));
  assert.throws(() => agentGuide(experiments, renamed, 'x'), /^Error: agent guide: metric '[a-z-]+' in witness record '[a-z-]+' is missing/);
});

test('a witness metric without its numerator or denominator stops the guide with a named error, never "undefined of undefined"', () => {
  for (const field of ['numerator', 'denominator']) {
    for (const gap of [undefined, null]) {
      const records = witnesses().map(record => ({ ...record, metrics: record.metrics.map(metric => ({ ...metric, [field]: gap })) }));
      assert.throws(() => agentGuide(experiments, records, 'x'),
        { message: new RegExp(`^agent guide: ${field} of metric '[a-z-]+' in witness record '[a-z-]+' is missing from the recorded data$`) }, `${field} = ${gap}`);
    }
  }
});

test('a witness metric whose numerator or denominator is not a finite number stops the guide with a named error', () => {
  const withField = (field, value) => witnesses().map(record => ({ ...record, metrics: record.metrics.map(metric => ({ ...metric, [field]: value })) }));
  for (const field of ['numerator', 'denominator']) {
    for (const bad of ['3', NaN, Infinity, true]) {
      assert.throws(() => agentGuide(experiments, withField(field, bad), 'x'),
        { message: new RegExp(`^agent guide: ${field} of metric '[a-z-]+' in witness record '${projects[0]}' is not a finite number in the recorded data$`) }, `${field} = ${String(bad)}`);
    }
  }
  const text = agentGuide(experiments, witnesses(), 'x').tools.map(tool => tool.latestResult.text).join('\n');
  assert.doesNotMatch(text, /undefined|null|NaN/);
});

test('every other value the guide prints is required too: scores, run list and recording times', () => {
  const run = experiments.runs[0];
  const cases = [
    [{ ...experiments, runs: [{ ...run, cleanScore: undefined }] }, witnesses(), "cleanScore of experiments run 'module-layering'"],
    [{ ...experiments, runs: [{ ...run, driftScore: null }] }, witnesses(), "driftScore of experiments run 'module-layering'"],
    [{ ...experiments, runs: undefined }, witnesses(), 'the experiments runs'],
    [{ ...experiments, completedAt: undefined }, witnesses(), 'completedAt of the experiments record'],
    [experiments, witnesses().map(record => ({ ...record, completedAt: undefined })), `completedAt of witness record '${projects[0]}'`],
    [experiments, witnesses().map(record => ({ ...record, metrics: undefined })), `metrics of witness record '${projects[0]}'`],
  ];
  for (const [exp, records, what] of cases) {
    assert.throws(() => agentGuide(exp, records, 'x'), { message: `agent guide: ${what} is missing from the recorded data` }, what);
  }
});

test('the recorded demo is read from its committed receipt, and a receipt that does not show green then red stops the guide', () => {
  const receipt = readFileSync('tools/agent-checks-mcp/receipts/2026-12-09/demo-t07-probe.txt', 'utf8');
  const demo = recordedDemo();
  assert.ok(receipt.startsWith(`$ ${demo.command} (in tools/agent-checks-mcp, node v${demo.node}, ${demo.recordedAt})\n`));
  // The checks of each app, in order, against that app's own part of the receipt.
  const parts = receipt.split('=== reference app ').slice(1);
  for (const [i, run] of [demo.correctApp, demo.plantedBug].entries()) {
    assert.deepEqual(run.checks.map(({ id, status }) => status.padEnd(8) + id), parts[i].split('\n').filter(line => /^(PASS|FAIL|NOT RUN)/.test(line)));
    assert.ok(parts[i].includes(`\nverdict: ${run.verdict}  (`));
  }
  assert.deepEqual([demo.correctApp, demo.plantedBug].map(run => run.checks.map(check => check.status).join(' ')), ['PASS PASS PASS', 'PASS PASS FAIL']);
  assert.equal(demo.exitCode, 0);
  assert.equal(demoCommands.at(-1), demo.command, 'the prompt runs the recorded command');
  const twice = receipt.lastIndexOf('running-sum');
  for (const bad of [
    receipt.replace('-> RED', '-> GREEN'), receipt.replace('-> GREEN', '-> NOT GREEN'), receipt.replace('-> RED', '-> NOT RED'), receipt.replace('-> RED', '-> ERRORED'),
    receipt.replace('3/3 checks', '0/3 checks'), receipt.replace('2/3 checks', '2/4 checks'),
    receipt.replace('(correct)', 'with defect "rownumber"'), receipt.replace('with defect "rownumber"', '(correct)'),
    receipt.replace('FAIL    top-groups', 'NOT RUN top-groups'), receipt.replace('PASS    top-groups', 'PASS    daily-counts'), receipt.slice(0, twice) + 'other-check' + receipt.slice(twice + 11),
    receipt.replace('PASS    top-groups', 'PASS    top-groups\nFAIL    extra_check'), receipt.replace(/^verdict: 3.*$/m, '$&\nverdict: 0/3 checks pass -> RED  (0 s)'),
  ]) {
    assert.notEqual(bad, receipt);
    assert.throws(() => recordedDemo(bad), { message: 'agent guide: the demo receipt does not show the same checks GREEN on the correct app, then RED with a planted bug' });
  }
  assert.throws(() => recordedDemo(receipt.replace(demo.recordedAt, '')), { message: 'agent guide: the header of the demo receipt is missing from the recorded data' });
  assert.throws(() => recordedDemo(receipt.replace(/^exit .*$/m, '')), { message: 'agent guide: the exit code of the demo receipt is missing from the recorded data' });
});
