// The claim-check kit (docs/claim-checks.md): the pre-registration, the runner's record and its hash, the verdict rule,
// the tool pin and the receipt page. Every test runs offline and calls no model; the fixture tool and corpus under
// scripts/fixtures/claim-check/ stand in for a real tool, so no test ever runs a checked tool on its frozen corpus.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonical } from './lab-record.mjs';
import {
  COMMAND, RECORD_FORMAT, ROLES, decide, loadProof, preregProblems, recordHash, recordProblems, treeSha256,
} from './claim-check.mjs';
import { runCheck, writeRecord } from './claim-check-run.mjs';
import { buildPage, pageProblems, termsProblems } from './claim-check-page.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const FIXTURE = 'scripts/fixtures/claim-check';
const FIXTURE_PROOF = `${FIXTURE}/proof.json`;
const FIXTURE_TOOL = `${FIXTURE}/tool`;
const REAL = 'experiments/jsonrepair-fixes/proof.json';
const TERMS = 'site/data/claim-checks/tool-terms.json';
const copy = value => JSON.parse(JSON.stringify(value));

async function fixtureRun(extra = {}) {
  const { proof } = loadProof(FIXTURE_PROOF);
  const run = await runCheck({ proofPath: FIXTURE_PROOF, toolDir: FIXTURE_TOOL });
  return writeRecord({ run, proof, runner: 'laptop', image: null, commit: 'a'.repeat(40), ranAt: '2026-12-01T10:00:00Z', ...extra });
}

test('the fixture pre-registration and the first real one hold the schema, their pins and their corpora', () => {
  for (const file of [FIXTURE_PROOF, REAL]) {
    const { proof } = loadProof(file);
    assert.deepEqual(preregProblems(proof, { file }), [], file);
  }
  assert.equal(loadProof(FIXTURE_PROOF).proof.fixture, true, 'the fixture says it is one');
  const real = loadProof(REAL).proof;
  assert.equal(real.fixture, false);
  assert.equal(real.spendEnvelope.modelCalls, 0, 'claim check 1 makes no model call');
  assert.match(real.notBefore, /The merge is the freeze/);
  assert.match(real.runner.image, /^node:22-slim@sha256:[0-9a-f]{64}$/);
  assert.equal(real.runner.network, 'none');
  assert.equal(real.runner.machineClass, 'ubuntu-latest');
});

test('a pre-registration that drops a required part, or whose numbers do not add up, is refused', () => {
  const { proof } = loadProof(FIXTURE_PROOF);
  const cases = [
    [p => { delete p.doesNotEstablish; }, /doesNotEstablish/],
    [p => { delete p.claim.source.quote; }, /quote/],
    [p => { p.tool.sha256 = 'nope'; }, /sha256/],
    [p => { p.thresholds.heldAtLeast = p.thresholds.refutedBelow - 1; }, /thresholds/],
    [p => { p.thresholds.heldAtLeast = p.corpus.cases + 1; }, /thresholds/],
    [p => { p.corpus.sha256 = '0'.repeat(64); }, /corpus/],
    [p => { p.corpus.cases += 1; }, /cases/],
    [p => { p.notBefore = 'whenever it suits the run'; }, /merge is the freeze/],
    [p => { p.spendEnvelope.modelCalls = 3; }, /spend/],
    [p => { p.doesNotEstablish = 'It does not establish anything about speed, or a 5 USD saving per run.'; }, /money/],
    [p => { p.claim.text = 'It saves you about $12 a month on every run.'; }, /money/],
  ];
  for (const [change, reason] of cases) {
    const p = copy(proof);
    change(p);
    const problems = preregProblems(p, { file: FIXTURE_PROOF, checkPin: false });
    assert.ok(problems.some(x => reason.test(x)), `${reason} in ${JSON.stringify(problems)}`);
  }
});

test('the pre-registration pin is a sha256sum line over the exact bytes: one changed byte is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-pin-'));
  try {
    cpSync(FIXTURE, dir, { recursive: true });
    const file = join(dir, 'proof.json');
    const { proof } = loadProof(file);
    assert.deepEqual(preregProblems(proof, { file, root: '.' }).filter(p => /pin/.test(p)), []);
    writeFileSync(file, `${readFileSync(file, 'utf8')} `);
    assert.ok(preregProblems(loadProof(file).proof, { file }).some(p => /pin/.test(p)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the verdict rule: held, refuted and inconclusive, decided by whole counts only', () => {
  const t = { heldAtLeast: 5, refutedBelow: 4, classHeldAtLeast: 2, classRefutedAtMost: 0 };
  const cls = (...fixed) => fixed.map((f, i) => ({ class: `c${i}`, fixed: f, cases: 3 }));
  assert.equal(decide(t, { fixed: 6, cases: 6, classes: cls(3, 3) }), 'held');
  assert.equal(decide(t, { fixed: 5, cases: 6, classes: cls(3, 2) }), 'held');
  assert.equal(decide(t, { fixed: 3, cases: 6, classes: cls(3, 0) }), 'refuted', 'below refutedBelow');
  assert.equal(decide(t, { fixed: 5, cases: 6, classes: cls(2, 3) }), 'held');
  assert.equal(decide({ ...t, refutedBelow: 2 }, { fixed: 3, cases: 6, classes: cls(3, 0) }), 'refuted', 'a listed class never fixed');
  assert.equal(decide(t, { fixed: 4, cases: 6, classes: cls(3, 1) }), 'inconclusive');
  assert.equal(decide(t, { fixed: 5, cases: 6, classes: cls(1, 3, 1).slice(0, 2) }), 'inconclusive', 'a class under classHeldAtLeast is not held');
});

test('the tool pin is a sha256 over every file of the package, sorted; node_modules is not part of it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-tree-'));
  try {
    cpSync(FIXTURE_TOOL, dir, { recursive: true });
    const before = treeSha256(dir);
    assert.equal(before, treeSha256(FIXTURE_TOOL));
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', '.bin', 'x'), 'link');
    assert.equal(treeSha256(dir), before, 'a package manager link folder does not move the pin');
    writeFileSync(join(dir, 'index.mjs'), `${readFileSync(join(dir, 'index.mjs'), 'utf8')}\n`);
    assert.notEqual(treeSha256(dir), before, 'one changed byte moves it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a run refuses a tool that is not the pinned one, and runs the fixture to its pre-registered verdict', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-tool-'));
  try {
    cpSync(FIXTURE_TOOL, dir, { recursive: true });
    writeFileSync(join(dir, 'index.mjs'), `${readFileSync(join(dir, 'index.mjs'), 'utf8')}\n// changed\n`);
    await assert.rejects(runCheck({ proofPath: FIXTURE_PROOF, toolDir: dir }), /not the pinned tool/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const run = await runCheck({ proofPath: FIXTURE_PROOF, toolDir: FIXTURE_TOOL });
  assert.equal(run.result.cases, 6);
  assert.equal(run.result.fixed, 3);
  assert.equal(run.result.verdict, 'refuted');
  assert.equal(run.result.modelCalls, 0);
  assert.deepEqual(run.result.classes.map(c => [c.class, c.fixed, c.cases]), [['single-quotes', 0, 3], ['trailing-commas', 3, 3]]);
});

test('the record hash is the lab-record canonical JSON of what ran and what it found, never where or when', async () => {
  const a = await fixtureRun();
  assert.equal(a.format, RECORD_FORMAT);
  assert.equal(a.command, COMMAND);
  assert.deepEqual(a.inputs.map(i => i.role), ROLES);
  const { format, version, check, fixture, command, inputs, result } = a;
  assert.equal(a.recordHash, sha(canonical({ format, version, check, fixture, command, inputs, result })), 'lab-record canonical() over the core');
  const b = await fixtureRun({ runner: 'github-hosted', image: loadProof(FIXTURE_PROOF).proof.runner.image, network: 'none', commit: 'b'.repeat(40), ranAt: '2026-12-01T11:00:00Z' });
  const wrongImage = { ...b, image: `node:22-slim@sha256:${'e'.repeat(64)}` };
  assert.ok(recordProblems(wrongImage, { proofPath: FIXTURE_PROOF }).some(p => /image/.test(p)), 'a hosted run in another image is refused');
  assert.equal(b.recordHash, a.recordHash, 'another machine, commit and time hold the same hash');
  assert.deepEqual(recordProblems(a, { proofPath: FIXTURE_PROOF }), []);
  assert.deepEqual(recordProblems(b, { proofPath: FIXTURE_PROOF }), []);
  const bad = copy(a); bad.result.fixed += 1;
  assert.ok(recordProblems(bad, { proofPath: FIXTURE_PROOF }).some(p => /recordHash/.test(p)));
  const late = copy(a); late.ranAt = '2999-01-01T00:00:00Z';
  assert.ok(recordProblems(late, { proofPath: FIXTURE_PROOF }).some(p => /ranAt/.test(p)));
  const wrongVerdict = copy(a); wrongVerdict.result.verdict = 'held'; wrongVerdict.recordHash = recordHash(wrongVerdict);
  assert.ok(recordProblems(wrongVerdict, { proofPath: FIXTURE_PROOF }).some(p => /verdict/.test(p)), 'a verdict the rule does not give is refused');
  const money = copy(a); money.result.note = 'cost $3';
  assert.ok(recordProblems(money, { proofPath: FIXTURE_PROOF }).length > 0);
  const replica = copy(a); replica.replicatedOn = [{ machineClass: 'ubuntu-latest', recordHash: a.recordHash }];
  assert.deepEqual(recordProblems(replica, { proofPath: FIXTURE_PROOF }), []);
  const fake = copy(a); fake.replicatedOn = [{ machineClass: 'ubuntu-latest', recordHash: 'f'.repeat(64) }];
  assert.ok(recordProblems(fake, { proofPath: FIXTURE_PROOF }).some(p => /replicatedOn/.test(p)));
});

test('the fixture receipt page says it is a fixture, shows the hashes and counts, and passes the kit screen and the leak gate patterns', async () => {
  const record = await fixtureRun();
  const html = buildPage({ proofPath: FIXTURE_PROOF, record, termsPath: TERMS });
  assert.match(html, /Fixture, not a result/);
  assert.match(html, /AN AUTHORED FIXTURE, WRITTEN BY US/, "the kit's fixture box");
  assert.match(html, /Check your tool&#39;s claim|Check your tool’s claim|Check your tool's claim/);
  assert.ok(html.includes(sha(readFileSync(FIXTURE_PROOF))), 'the pre-registration sha256');
  assert.ok(html.includes(record.recordHash), 'the recordHash');
  for (const shown of [/refuted/i, /3 of 6/, /model calls/i, /wall time/i, /runs?:? 1|1 run/i]) assert.match(html, shown);
  assert.deepEqual(pageProblems(html, { proofPath: FIXTURE_PROOF, record }), []);
});

test('the page builder refuses a money figure, a machine path and a real tool whose terms reading does not allow naming it', async () => {
  const record = await fixtureRun();
  const html = buildPage({ proofPath: FIXTURE_PROOF, record, termsPath: TERMS });
  for (const planted of ['<p>costs $12</p>', '<p>EUR 30 per check</p>', '<p>&#36;12</p>', '<p>15 euros</p>']) {
    assert.ok(pageProblems(html.replace('</main>', `${planted}</main>`), { proofPath: FIXTURE_PROOF, record }).some(p => /money/.test(p)), planted);
  }
  const home = ['', 'Users', 'someone', 'x'].join('/');
  assert.ok(pageProblems(html.replace('</main>', `<p>${home}</p></main>`), { proofPath: FIXTURE_PROOF, record }).length > 0, 'a home path');
  const realRecord = { ...record, check: 'jsonrepair-fixes', fixture: false };
  assert.throws(() => buildPage({ proofPath: REAL, record: realRecord, termsPath: TERMS }), /terms|record/);
});

test('the claim-check workflow runs on ubuntu-latest, in the pinned image, with no network for the run', () => {
  const wf = readFileSync('.github/workflows/claim-check.yml', 'utf8');
  const { proof } = loadProof(REAL);
  assert.ok(wf.split('\n').filter(l => /runs-on/.test(l) && !/^\s*#/.test(l)).every(l => /^\s*runs-on: ubuntu-latest$/.test(l)));
  assert.match(wf, /docker run --network none/);
  assert.match(readFileSync('scripts/claim-check-run.mjs', 'utf8'), /'docker', \['run', '--rm', '--network', 'none'/, 'the runner starts the container with no network');
  assert.ok(wf.includes(proof.runner.image), 'the workflow runs the image the pre-registration pins');
  assert.ok(!/\\[uUx/]/.test(wf), 'no YAML escape');
  assert.match(wf, /refs\/heads\/main/, 'a counted run only from main');
});

test('a real tool is not named next to its numbers on an agent read of its licence: claim check 001 is refused today', () => {
  const real = loadProof(REAL).proof;
  const problems = termsProblems(real, TERMS);
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.match(problems[0], /does not allow naming jsonrepair next to a number: the terms are waiting on the lab owner's review/);
  assert.deepEqual(termsProblems(loadProof(FIXTURE_PROOF).proof, TERMS), [], 'the fixture is ours and needs no reading');
  const terms = JSON.parse(readFileSync(TERMS, 'utf8'));
  const humanRead = { ...terms, tools: { ...terms.tools, jsonrepair: { ...terms.tools.jsonrepair, readBy: 'human', founderReview: { required: false } } } };
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-terms-'));
  try {
    writeFileSync(join(dir, 'terms.json'), JSON.stringify(humanRead));
    assert.deepEqual(termsProblems(real, join(dir, 'terms.json')), [], 'a human read with the review closed lets the page name it');
    const agentOnly = { ...humanRead, tools: { ...humanRead.tools, jsonrepair: { ...humanRead.tools.jsonrepair, readBy: 'agent-file-verbatim' } } };
    writeFileSync(join(dir, 'terms.json'), JSON.stringify(agentOnly));
    assert.match(termsProblems(real, join(dir, 'terms.json'))[0], /not an accepted read/, 'an agent read alone never does, even with the review closed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
