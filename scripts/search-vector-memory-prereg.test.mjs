// The draft pre-registration for search and vector search on an agent-memory workload: the validator accepts the
// committed draft and refuses every change that would make the comparison unfair or the draft pass as frozen: an arm
// with its own vectors, a dropped arm, one review for two arms, a missing gate, an overall winner, fewer than three
// counted runs, numbers without a command and window, a machine name, and a draft that is pinned, numbered or listed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARMS, HOST, SCENARIOS, designPath, pinPath, recordPath, serialise, sha256, siteDir, validate } from './search-vector-memory-prereg.mjs';

const record = () => JSON.parse(readFileSync(recordPath, 'utf8'));

// A private copy of the files the validator reads; `edit` changes the copied record and re-serialises it, so the
// byte binding holds and only the field check under test can refuse it.
function sandbox(t, edit = r => r) {
  const root = mkdtempSync(join(tmpdir(), 'search-vector-memory-prereg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const p of [recordPath, designPath]) cpSync(p, join(root, p), { recursive: true });
  const r = edit(record());
  writeFileSync(join(root, recordPath), serialise(r));
  return { root, r };
}
const refuses = (t, edit, pattern) => { const { root, r } = sandbox(t, edit); assert.throws(() => validate(r, root), pattern); };

test('the committed draft validates', () => {
  assert.match(validate(record()), /^[a-f0-9]{64}$/);
});

test('the draft is a draft: no number, no pin, no site copy, open TO-FREEZE items', () => {
  const r = record();
  assert.equal(r.freeze.status, 'draft');
  assert.equal(r.experiment.id, null);
  assert.ok(r.freeze.toFreeze.length > 0);
  assert.deepEqual(r.arms.map(a => a.id), ARMS);
  assert.deepEqual(r.scenarios.map(s => s.id), SCENARIOS);
  assert.equal(r.host.statement, HOST);
  assert.equal(r.files[designPath], sha256(readFileSync(designPath)));
});

test('refuses an arm that brings its own vectors or dimension', t => {
  refuses(t, r => { r.arms[2].dimension = 1536; return r; }, /sets its own dimension/);
  refuses(t, r => { r.arms[0].model = 'another-embedder'; return r; }, /sets its own model/);
});

test('refuses a workload that does not hold one vector set for every arm', t => {
  refuses(t, r => { r.workload.vectors.sameForEveryArm = false; return r; }, /sameForEveryArm/);
  refuses(t, r => { r.workload.vectors.elementType = 'float16'; return r; }, /elementType/);
});

test('refuses a dropped arm, or one advocate review standing for two arms', t => {
  refuses(t, r => { r.arms = r.arms.filter(a => a.id !== 'pgvector-exact'); return r; }, /exactly the five arms/);
  refuses(t, r => { r.arms[4].advocate = r.arms[3].advocate; return r; }, /one advocate per arm/);
});

test('refuses a scenario without its gate, a missing scenario, and an unknown verdict', t => {
  refuses(t, r => { delete r.scenarios[3].gate; return r; }, /field scenarios/);
  refuses(t, r => { r.scenarios = r.scenarios.slice(0, 4); return r; }, /exactly S1\.\.S5/);
  refuses(t, r => { r.scenarios[0].verdicts.push('best-overall'); return r; }, /not in the vocabulary/);
  refuses(t, r => { r.scenarios[3].verdicts = ['leads:<arm>', 'no-leader', 'invalid']; return r; }, /S4: its verdicts/);
});

test('refuses an overall winner or a combined score anywhere in the record', t => {
  refuses(t, r => { r.verdicts.overallWinner = 'pgvector-exact'; return r; }, /no overall winner/);
  refuses(t, r => { r.results = { compositeScore: 1 }; return r; }, /no overall winner/);
  refuses(t, r => { r.verdicts.rule = 'Per scenario.'; return r; }, /verdicts\.rule/);
});

test('refuses fewer than three counted runs or a noise band from fewer', t => {
  refuses(t, r => { r.runs.countedRunsPerCell = 2; return r; }, /countedRunsPerCell/);
  refuses(t, r => { r.noiseBand.minRuns = 1; return r; }, /noiseBand\.minRuns/);
});

test('refuses numbers that would be published without their command and window', t => {
  refuses(t, r => { r.reporting.numberFields = ['n']; return r; }, /numberFields/);
});

test('refuses a host named other than generically, an address, or a host name outside a source URL', t => {
  refuses(t, r => { r.host.statement = 'the bench box'; return r; }, /host\.statement/);
  refuses(t, r => { r.host.checks += ' Reached at 192.0.2.10.'; return r; }, /IP address/);
  refuses(t, r => { r.limits.push('Runs on bench-1.example.internal.'); return r; }, /host name/);
});

test('refuses a draft that is numbered, calls itself pre-registered or has nothing left to freeze', t => {
  refuses(t, r => { r.experiment.id = 'EXP 099'; return r; }, /no experiment number/);
  refuses(t, r => { r.experiment.statusText = 'Pre-registered, not yet run'; return r; }, /pre-registered/);
  refuses(t, r => { r.freeze.toFreeze = []; return r; }, /still has to freeze/);
});

test('refuses a draft with a pin, a site copy or a ledger row', t => {
  const pinned = sandbox(t);
  writeFileSync(join(pinned.root, pinPath), `${'0'.repeat(64)}  ${recordPath}\n`);
  assert.throws(() => validate(pinned.r, pinned.root), /no preregistration\.sha256/);
  const copied = sandbox(t);
  mkdirSync(join(copied.root, siteDir), { recursive: true });
  assert.throws(() => validate(copied.r, copied.root), /no copy under site\/data/);
  const listed = sandbox(t);
  assert.throws(() => validate(listed.r, listed.root, { ledger: [{ id: 'EXP 099', record: recordPath, pin: pinPath, site: `${siteDir}/preregistration.json` }] }), /ledger-publish/);
});

test('refuses a record marked frozen while items remain, reviews are missing or no pin exists', t => {
  refuses(t, r => { r.freeze.status = 'frozen'; r.experiment.status = 'pre-registered'; r.experiment.id = 'EXP 099'; r.notBefore = 'after merge'; return r; }, /no TO-FREEZE item/);
  refuses(t, r => { r.freeze.status = 'frozen'; r.freeze.toFreeze = []; r.experiment.status = 'pre-registered'; r.experiment.statusText = 'Pre-registered, not yet run'; r.experiment.id = 'EXP 099'; r.notBefore = 'after merge'; return r; }, /pins experiments\/search-vector-memory\/FREEZE-NOTES\.md/);
});

test('refuses a changed design file and an in-memory change the field checks cannot see', t => {
  const { root, r } = sandbox(t);
  writeFileSync(join(root, designPath), readFileSync(designPath, 'utf8') + '\nchanged\n');
  assert.throws(() => validate(r, root), /files: pinned sha256/);
  const m = record(); m.workload.vectors.metric = 'dot product';
  assert.throws(() => validate(m), /committed preregistration/);
});
