import test from 'node:test';
import assert from 'node:assert/strict';
import { agentGuide } from './agent-guide.mjs';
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
