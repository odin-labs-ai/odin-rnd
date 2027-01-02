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

test('the blueprint tool links to its exercise and keeps the packaged fixture as its evidence', () => {
  const guide = agentGuide(experiments, witnesses(), '2026-01-01T00:00:00Z');
  const blueprint = guide.tools.find(tool => tool.name === 'Blueprint Conformance Engine');
  assert.equal(blueprint.url, guide.site + 'experiments/#blueprint-first-check');
  assert.equal(blueprint.latestResult.dataUrl, guide.site + 'data/experiments.json');
});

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

test('the recorded demo is what its committed receipt says, and a changed receipt stops the guide', () => {
  const path = 'tools/agent-checks-mcp/receipts/2026-12-09/demo-t07-probe.txt', receipt = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  const checks = last => [{ id: 'daily-counts', status: 'PASS' }, { id: 'running-sum', status: 'PASS' }, { id: 'top-groups', status: last }];
  assert.deepEqual(recordedDemo(), {
    command: 'node demo.mjs --task t07', node: '22.22.2', recordedAt: '2026-12-10T23:08:56Z',
    correctApp: { checks: checks('PASS'), verdict: '3/3 checks pass -> GREEN' },
    plantedBug: { checks: checks('FAIL'), verdict: '2/3 checks pass -> RED' },
    exitCode: 0, receiptUrl: 'https://github.com/odin-labs-ai/odin-rnd/blob/main/' + path,
  });
  assert.equal(demoCommands.at(-1), recordedDemo().command, 'the prompt runs the recorded command');
  for (const bad of ['', receipt + ' ', receipt.replace('-> RED', '-> GREEN')]) assert.throws(() => recordedDemo(bad), /the demo receipt changed/);
});
