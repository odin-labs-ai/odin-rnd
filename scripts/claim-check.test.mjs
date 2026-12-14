// The claim-check kit (docs/claim-checks.md): the pre-registration, the runner's record and its hash, the verdict rule,
// the tool pin and the receipt page. Every test runs offline and calls no model; the fixture tool and corpus under
// scripts/fixtures/claim-check/ stand in for a real tool, so no test ever runs a checked tool on its frozen corpus.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonical } from './lab-record.mjs';
import * as kit from './claim-check.mjs';
import * as runner from './claim-check-run.mjs';
import * as page from './claim-check-page.mjs';

// Namespace imports, so a test of a part one revision lacks fails on its own instead of failing the whole file.
const { COMMAND, RECORD_FORMAT, ROLES, RUNNER_FILES, decide, loadCorpus, loadProof, preregProblems, recordHash, recordProblems, runnerSha256, treeSha256 } = kit;
const { runCheck, writeRecord } = runner;
const { buildPage, pageProblems, termsProblems } = page;

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const FIXTURE = 'scripts/fixtures/claim-check';
const FIXTURE_PROOF = `${FIXTURE}/proof.json`;
const FIXTURE_TOOL = `${FIXTURE}/tool`;
const REAL = 'experiments/jsonrepair-fixes/proof.json';
const TERMS = 'site/data/claim-checks/tool-terms.json';
const copy = value => JSON.parse(JSON.stringify(value));
// A record names the commit it ran at, and the runner input must be the runner files at that commit: this checkout.
const HEAD = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

async function fixtureRun(extra = {}) {
  const { proof } = loadProof(FIXTURE_PROOF);
  const run = await runCheck({ proofPath: FIXTURE_PROOF, toolDir: FIXTURE_TOOL });
  return writeRecord({ run, proof, runner: 'laptop', image: null, commit: HEAD, runId: '1001', ranAt: '2026-12-01T10:00:00Z', ...extra });
}

/**
 * A record with AUTHORED outcomes, for a proof whose tool no test may run on its corpus: nothing is run, `fixed(case)`
 * decides each outcome, and every count is derived from them the way the runner derives it. It says nothing about the
 * tool; it only lets the record and page checks be tested on a record that is otherwise honest.
 */
function authoredRecord(proofPath, { fixed = () => true, runner: where = 'github-hosted', runId = '2001' } = {}) {
  const { proof, bytes } = loadProof(proofPath);
  const { corpus } = loadCorpus(proof);
  const outcomes = corpus.cases.map(c => (fixed(c) ? { id: c.id, fixed: true, outputSha256: sha(`authored ${c.id}`) } : { id: c.id, fixed: false, outputSha256: null }));
  const classes = corpus.classes.map(k => {
    const mine = corpus.cases.filter(c => c.class === k.id);
    return { class: k.id, fixed: mine.filter(c => outcomes.find(o => o.id === c.id).fixed).length, cases: mine.length };
  });
  const counts = { fixed: outcomes.filter(o => o.fixed).length, cases: outcomes.length, classes };
  const result = { verdict: decide(proof.thresholds, counts), ...counts, outcomes, outcomesSha256: sha(canonical(outcomes)), modelCalls: 0 };
  const inputs = [
    { role: 'corpus', sha256: proof.corpus.sha256 }, { role: 'preregistration', sha256: sha(bytes) },
    { role: 'runner', sha256: runnerSha256() }, { role: 'tool', sha256: proof.tool.sha256 },
  ];
  const hosted = where === 'github-hosted';
  return writeRecord({ run: { inputs, result, wallSeconds: 1 }, proof, runner: where, image: hosted ? proof.runner.image : null, network: hosted ? 'none' : 'not-isolated', commit: HEAD, runId, ranAt: '2026-12-10T10:00:00Z' });
}
const rehash = record => { record.recordHash = recordHash(record); return record; };

/** git in a disposable repository, with no user or global configuration and no hooks. */
const gitIn = dir => (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
/** The runner file list, as a file of the repository: what the runner role pins at a commit is read from it. */
const RUNNER_LIST = 'scripts/claim-check-runner-files.json';
/** A disposable repository holding byte copies of the fixture check and every runner file, committed. */
function runnerRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const git = gitIn(dir);
  cpSync(FIXTURE, join(dir, FIXTURE), { recursive: true });
  for (const rel of new Set([...RUNNER_FILES, RUNNER_LIST])) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    if (existsSync(rel)) cpSync(rel, join(dir, rel));
  }
  git('init', '-q');
  git('add', '-A'); git('commit', '-q', '-m', 'the runner');
  return { dir, git, head: git('rev-parse', 'HEAD') };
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
  const unnamed = copy(real); unnamed.tool.termsRef = 'no-such-reading';
  assert.ok(preregProblems(unnamed, { file: REAL, checkPin: false }).some(p => /termsRef/.test(p)), 'a real tool names a licence reading that exists');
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

test('pin never overwrites an existing pin: before the merge it is deleted first, after it a dated amendment is named', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-repin-'));
  try {
    cpSync(FIXTURE, dir, { recursive: true });
    const file = join(dir, 'proof.json'), pin = `${file}.sha256`;
    const before = readFileSync(pin, 'utf8');
    writeFileSync(file, `${readFileSync(file, 'utf8')} `);
    const pinIt = (...extra) => spawnSync(process.execPath, ['scripts/claim-check.mjs', 'pin', file, ...extra], { encoding: 'utf8' });
    const refused = pinIt();
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /never overwritten/);
    assert.equal(readFileSync(pin, 'utf8'), before, 'the pin is left as it was');
    const amendment = join(dir, 'amendments', '2026-12-14-a-test-change.md');
    assert.equal(pinIt('--amendment', amendment).status, 1, 'the amendment record must exist');
    mkdirSync(dirname(amendment), { recursive: true });
    writeFileSync(join(dir, 'amendments', 'undated.md'), 'x\n');
    assert.equal(pinIt('--amendment', join(dir, 'amendments', 'undated.md')).status, 1, 'and be dated');
    writeFileSync(amendment, 'A dated amendment record.\n');
    assert.equal(pinIt('--amendment', amendment).status, 0);
    assert.notEqual(readFileSync(pin, 'utf8'), before);
    rmSync(pin);
    assert.equal(pinIt().status, 0, 'a check with no pin yet is pinned');
    assert.ok(existsSync(pin));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a merged check is frozen: a change to its pre-registration, pin or corpus needs a dated amendment record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-frozen-'));
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const put = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  try {
    git('init', '-q');
    for (const f of ['proof.json', 'proof.json.sha256', 'corpus.json']) put(`experiments/x/${f}`, `${f}\n`);
    put('experiments/x/README.md', 'readme\n');
    git('add', '-A'); git('commit', '-q', '-m', 'merge x');
    const base = git('rev-parse', 'HEAD');
    assert.deepEqual(kit.frozenProblems(base, { root: dir }), []);
    put('experiments/x/README.md', 'a readme is not frozen\n');
    put('experiments/y/proof.json', 'a new check is not merged yet\n');
    assert.deepEqual(kit.frozenProblems(base, { root: dir }), []);
    for (const f of ['proof.json', 'proof.json.sha256', 'corpus.json']) {
      put(`experiments/x/${f}`, `${f} changed\n`);
      git('add', '-A'); git('commit', '-q', '-m', `change ${f}`);
      assert.ok(kit.frozenProblems(base, { root: dir }).some(p => /^experiments\/x: .*dated amendment/.test(p)), f);
    }
    put('experiments/x/amendments/not-dated.md', 'x\n');
    git('add', '-A'); git('commit', '-q', '-m', 'an undated note');
    assert.equal(kit.frozenProblems(base, { root: dir }).length, 1, 'an undated file is not an amendment record');
    put('experiments/x/amendments/2026-12-14-corpus-fix.md', 'What changed and why.\n');
    git('add', '-A'); git('commit', '-q', '-m', 'amendment');
    assert.deepEqual(kit.frozenProblems(base, { root: dir }), []);
    assert.ok(kit.frozenProblems('no-such-ref', { root: dir }).some(p => /cannot be read/.test(p)), 'an unreadable base is refused, never a pass');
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
  assert.equal(decide(t, { fixed: 3, cases: 9, classes: cls(1, 1, 1) }), 'refuted', 'below refutedBelow with no class at classRefutedAtMost');
  assert.equal(decide(t, { fixed: 7, cases: 9, classes: cls(1, 3, 3) }), 'inconclusive', 'a class under classHeldAtLeast is not held');
});

test('the tool pin is a sha256 over every file of the package, sorted; a package with node_modules is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-tree-'));
  try {
    cpSync(FIXTURE_TOOL, dir, { recursive: true });
    const before = treeSha256(dir);
    assert.equal(before, treeSha256(FIXTURE_TOOL));
    writeFileSync(join(dir, 'index.mjs'), `${readFileSync(join(dir, 'index.mjs'), 'utf8')}\n`);
    assert.notEqual(treeSha256(dir), before, 'one changed byte moves it');
    for (const at of ['node_modules', join('lib', 'node_modules')]) {
      mkdirSync(join(dir, at, 'dep'), { recursive: true });
      writeFileSync(join(dir, at, 'dep', 'index.js'), 'bundled');
      assert.throws(() => treeSha256(dir), /node_modules \(bundled dependencies\) is not supported in kit v1/, `${at} is never left out of the pin silently`);
      rmSync(join(dir, at), { recursive: true, force: true });
    }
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

test('the tool checks (file pin, package name and version, the quoted claim) are one function the runner and the pre-merge CI share', async () => {
  const { proof } = loadProof(FIXTURE_PROOF);
  assert.deepEqual(runner.toolProblems(proof, FIXTURE_TOOL), []);
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-quote-'));
  try {
    cpSync(FIXTURE_TOOL, dir, { recursive: true });
    const readme = join(dir, proof.claim.source.file);
    writeFileSync(readme, readFileSync(readme, 'utf8').replace('Replace single quotes', 'Replace some single quotes'));
    assert.ok(runner.toolProblems(proof, dir).some(p => /quoted claim/.test(p)), JSON.stringify(runner.toolProblems(proof, dir)));
    await assert.rejects(runCheck({ proofPath: FIXTURE_PROOF, toolDir: dir }), /quoted claim/);
    const other = { ...proof, tool: { ...proof.tool, version: '0.0.2' } };
    assert.ok(runner.toolProblems(other, FIXTURE_TOOL).some(p => /not fixture-repair-stub 0\.0\.2/.test(p)), 'another version is refused');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const verify = readFileSync('scripts/claim-check-run.mjs', 'utf8').split("if (flag('verify-tool'))")[1].split("} else if (flag('reproduce'))")[0];
  assert.match(verify, /toolProblems\(proof, /, '--verify-tool applies the same checks before the merge');
});

test('the record hash is the lab-record canonical JSON of what ran and what it found, never where or when', async () => {
  const a = await fixtureRun();
  assert.equal(a.format, RECORD_FORMAT);
  assert.equal(a.command, COMMAND);
  assert.deepEqual(a.inputs.map(i => i.role), ROLES);
  const { format, version, check, fixture, command, inputs, result } = a;
  assert.equal(a.recordHash, sha(canonical({ format, version, check, fixture, command, inputs, result })), 'lab-record canonical() over the core');
  const b = await fixtureRun({ runner: 'github-hosted', image: loadProof(FIXTURE_PROOF).proof.runner.image, network: 'none', runId: '1002', ranAt: '2026-12-01T11:00:00Z' });
  const wrongImage = { ...b, image: `node:22-slim@sha256:${'e'.repeat(64)}` };
  assert.ok(recordProblems(wrongImage, { proofPath: FIXTURE_PROOF }).some(p => /image/.test(p)), 'a hosted run in another image is refused');
  assert.equal(b.recordHash, a.recordHash, 'another machine, run and time hold the same hash');
  assert.deepEqual(recordProblems(a, { proofPath: FIXTURE_PROOF }), []);
  assert.deepEqual(recordProblems(b, { proofPath: FIXTURE_PROOF }), []);
  const bad = copy(a); bad.result.fixed += 1;
  assert.ok(recordProblems(bad, { proofPath: FIXTURE_PROOF }).some(p => /recordHash/.test(p)));
  const late = copy(a); late.ranAt = '2999-01-01T00:00:00Z';
  assert.ok(recordProblems(late, { proofPath: FIXTURE_PROOF }).some(p => /ranAt/.test(p)));
  const wrongVerdict = copy(a); wrongVerdict.result.verdict = 'held'; wrongVerdict.recordHash = recordHash(wrongVerdict);
  assert.ok(recordProblems(wrongVerdict, { proofPath: FIXTURE_PROOF }).some(p => /verdict/.test(p)), 'a verdict the rule does not give is refused');
  const money = copy(a); money.result.note = 'cost $3';
  assert.ok(recordProblems(money, { proofPath: FIXTURE_PROOF }).some(p => /a money figure/.test(p)), 'the money screen runs even when the schema refuses');
  const fake = copy(a); fake.replicatedOn = [{ machineClass: 'ubuntu-latest', recordHash: 'f'.repeat(64), run: { id: '1003', attempt: 1 } }];
  assert.ok(recordProblems(fake, { proofPath: FIXTURE_PROOF }).some(p => /replicatedOn/.test(p)));
});

test('a repeat through the same hosted workflow is a replication: runs are told apart by run id and attempt, not machine class', async () => {
  const hosted = await fixtureRun({ runner: 'github-hosted', image: loadProof(FIXTURE_PROOF).proof.runner.image, network: 'none', runId: '1002' });
  const repeat = { machineClass: 'ubuntu-latest', recordHash: hosted.recordHash, run: { id: '1003', attempt: 1 } };
  assert.deepEqual(recordProblems({ ...hosted, replicatedOn: [repeat] }, { proofPath: FIXTURE_PROOF }), [], 'a hosted repeat on a different run');
  assert.deepEqual(recordProblems({ ...hosted, replicatedOn: [{ ...repeat, run: { id: '1002', attempt: 2 } }] }, { proofPath: FIXTURE_PROOF }), [], 'a re-run attempt is another run');
  assert.ok(recordProblems({ ...hosted, replicatedOn: [{ ...repeat, run: { id: '1002', attempt: 1 } }] }, { proofPath: FIXTURE_PROOF }).some(p => /replicatedOn\/0\/run/.test(p)), 'the counted run is not its own replica');
  assert.ok(recordProblems({ ...hosted, replicatedOn: [repeat, repeat] }, { proofPath: FIXTURE_PROOF }).some(p => /replicatedOn\/1\/run/.test(p)), 'one repeat is listed once');
  const { run, ...noRun } = hosted;
  assert.ok(recordProblems(noRun, { proofPath: FIXTURE_PROOF }).some(p => /missing run/.test(p)), 'a record names its run');
});

test('every count is derived from the per-case outcomes and the corpus classes, never taken from the record', async () => {
  const a = await fixtureRun();
  assert.equal(a.result.outcomes.length, 6);
  const restated = copy(a);
  restated.result.fixed = 6;
  restated.result.classes = [{ class: 'single-quotes', fixed: 3, cases: 3 }, { class: 'trailing-commas', fixed: 3, cases: 3 }];
  restated.result.verdict = 'held';
  rehash(restated);
  assert.ok(recordProblems(restated, { proofPath: FIXTURE_PROOF }).some(p => /result\/fixed|result\/classes/.test(p)), 'counts restated over the same outcomes');
  const flipped = copy(a);
  flipped.result.outcomes[3].fixed = true; flipped.result.outcomes[3].outputSha256 = flipped.result.outcomes[3].outputSha256 ?? 'f'.repeat(64);
  rehash(flipped);
  assert.ok(recordProblems(flipped, { proofPath: FIXTURE_PROOF }).some(p => /outcomesSha256/.test(p)), 'an outcome changed under its sha256');
  const dropped = copy(a); dropped.result.outcomes.pop(); rehash(dropped);
  assert.ok(recordProblems(dropped, { proofPath: FIXTURE_PROOF }).some(p => /one outcome per corpus case/.test(p)));

  // The real check's corpus: an honest record of 17 classes at 3 of 3 and one at 0 of 3 is refuted. Dropping the failed
  // class and reporting another as 3 of 6 adds up to 51 of 54 over 17 classes, which the rule would call held.
  const { corpus } = loadCorpus(loadProof(REAL).proof);
  const honest = authoredRecord(REAL, { fixed: c => c.class !== corpus.classes[0].id });
  assert.equal(honest.result.verdict, 'refuted');
  assert.deepEqual(recordProblems(honest, { proofPath: REAL, counted: true }), []);
  const forged = copy(honest);
  forged.result.classes = forged.result.classes.slice(1).map((c, i) => (i === 0 ? { ...c, cases: 6 } : c));
  forged.result.verdict = decide(loadProof(REAL).proof.thresholds, forged.result);
  assert.equal(forged.result.verdict, 'held', 'the forgery would flip the verdict');
  rehash(forged);
  assert.ok(recordProblems(forged, { proofPath: REAL, counted: true }).some(p => /classes/.test(p)), 'a class breakdown that is not the corpus classes is refused');
});

test('the runner input is the runner files at the record\'s commit, and the runner files cover everything the runner loads', async () => {
  const a = await fixtureRun();
  const zeroed = copy(a); zeroed.inputs[2].sha256 = '0'.repeat(64); rehash(zeroed);
  assert.ok(recordProblems(zeroed, { proofPath: FIXTURE_PROOF }).some(p => /runner/.test(p)), 'an invented runner digest is refused');
  const unknown = copy(a); unknown.commit.sha = '0'.repeat(40);
  assert.ok(recordProblems(unknown, { proofPath: FIXTURE_PROOF }).some(p => /commit/.test(p)), 'a commit this clone cannot read is refused, never a pass');
  const loaded = new Set();
  (function walk(file) {
    if (loaded.has(file)) return;
    loaded.add(file);
    for (const m of readFileSync(file, 'utf8').matchAll(/^import [^;]*? from '\.\/([^']+)';/gm)) walk(`scripts/${m[1]}`);
  })('scripts/claim-check-run.mjs');
  for (const file of loaded) assert.ok(RUNNER_FILES.includes(file), `${file} is loaded by the runner and pinned by the runner role`);
  for (const schema of ['odin-claim-check-v1', 'odin-claim-check-corpus-v1', 'odin-claim-check-record-v1']) assert.ok(RUNNER_FILES.includes(`scripts/schemas/${schema}.schema.json`));
});

test('the runner input is hashed over the runner file list as it was at the record\'s commit, read under root', async () => {
  const { dir, git } = runnerRepo('claim-check-runner-at-');
  const putList = files => writeFileSync(join(dir, RUNNER_LIST), `${JSON.stringify({ files }, null, 1)}\n`);
  const hashAt = files => sha(canonical(files.map(path => ({ path, sha256: sha(readFileSync(join(dir, path))) }))));
  try {
    assert.ok(RUNNER_FILES.includes(RUNNER_LIST), 'the list pins itself: the import walk cannot see a JSON read');
    const full = [...new Set([...RUNNER_FILES, RUNNER_LIST])];
    putList(full);
    git('add', '-A'); git('commit', '-q', '-m', 'A: the runner as it is');
    const a = git('rev-parse', 'HEAD');
    const atA = hashAt(full);
    // B: an older-looking runner that pinned one file fewer.
    const fewer = full.filter(f => f !== 'scripts/lab-dispatch-publish.mjs');
    putList(fewer);
    git('add', '-A'); git('commit', '-q', '-m', 'B: one file fewer');
    const b = git('rev-parse', 'HEAD');
    const atB = hashAt(fewer);
    assert.notEqual(atA, atB);
    assert.equal(kit.runnerSha256At(b, dir), atB, "at the checkout's HEAD: the list in the checkout under root, not the module's own list");
    assert.equal(kit.runnerSha256At(a, dir), atA, 'at an older commit: the list of that commit');

    // A record made at A, checked from a checkout of this repository whose HEAD has moved on (root is passed through).
    const record = await fixtureRun({ commit: a });
    record.inputs[2].sha256 = atA; rehash(record);
    assert.deepEqual(recordProblems(record, { proofPath: join(dir, FIXTURE_PROOF), root: dir }), [], 'root reaches the runner check');
    const later = copy(record); later.inputs[2].sha256 = atB; rehash(later);
    assert.ok(recordProblems(later, { proofPath: join(dir, FIXTURE_PROOF), root: dir }).some(p => /\/inputs: the runner/.test(p)), "a later runner's list never validates an older record");

    // C: the list changes again. Neither older commit's hash moves.
    putList(full);
    writeFileSync(join(dir, 'scripts/lab-dispatch-publish.mjs'), '// changed after B\n');
    git('add', '-A'); git('commit', '-q', '-m', 'C: a later change to the list and a runner file');
    assert.equal(kit.runnerSha256At(b, dir), atB, 'a later change to the list does not change what B pinned');
    assert.equal(kit.runnerSha256At(a, dir), atA);
    assert.deepEqual(recordProblems(record, { proofPath: join(dir, FIXTURE_PROOF), root: dir }), []);

    // D: no list at the commit: refused, never a pass.
    git('rm', '-q', RUNNER_LIST); git('commit', '-q', '-m', 'D: no list');
    const d = git('rev-parse', 'HEAD');
    assert.equal(kit.runnerSha256At(d, dir), null);
    writeFileSync(join(dir, RUNNER_LIST), '{"files": ["../outside"]}\n');
    assert.equal(kit.runnerSha256At(d, dir), null, 'a list that names a path outside the repository is refused');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  assert.doesNotMatch(html, /so the same run on another machine gives the same hash/, 'the same hash on another machine is a prediction, not a fact');
  assert.match(html, /should give the same hash[^<]*a prediction[^<]*the repeat run checks/);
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
});

test('a valid counted record of claim check 001 reaches the licence gate, and the gate refuses it today', () => {
  // Authored outcomes: no tool runs on the frozen corpus in any test.
  const record = authoredRecord(REAL);
  assert.deepEqual(recordProblems(record, { proofPath: REAL, counted: true }), [], 'the record passes, so only the licence gate can refuse the page');
  assert.throws(() => buildPage({ proofPath: REAL, record, termsPath: TERMS }), /does not allow naming jsonrepair next to a number: the terms are waiting on the lab owner's review/);
});

test('a counted record of a real tool must name the pre-registered runner, image and network (what the record says, not where it ran)', () => {
  const laptop = authoredRecord(REAL, { runner: 'laptop' });
  assert.deepEqual(recordProblems(laptop, { proofPath: REAL }), [], 'a run elsewhere is still an honest record of that run');
  assert.ok(recordProblems(laptop, { proofPath: REAL, counted: true }).some(p => /machineClass/.test(p)));
  assert.throws(() => buildPage({ proofPath: REAL, record: laptop, termsPath: TERMS }), /machineClass|image/);
});

test('the page re-checks the pre-registration and the corpus bytes before it renders anything', async () => {
  // root is a checkout of this repository: the corpus, and the runner files at the record's commit, are read there.
  const { dir, head } = runnerRepo('claim-check-page-root-');
  try {
    const proofPath = join(dir, FIXTURE_PROOF);
    const record = await fixtureRun({ commit: head });
    assert.match(buildPage({ proofPath, record, termsPath: TERMS, root: dir }), /Fixture, not a result/);
    const corpus = join(dir, loadProof(proofPath).proof.corpus.file);
    writeFileSync(corpus, `${readFileSync(corpus, 'utf8')} `);
    assert.throws(() => buildPage({ proofPath, record, termsPath: TERMS, root: dir }), /corpus\/sha256/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the claim-check workflow runs on ubuntu-latest, in the pinned image, with no network for the run', () => {
  const wf = readFileSync('.github/workflows/claim-check.yml', 'utf8');
  const { proof } = loadProof(REAL);
  assert.ok(wf.split('\n').filter(l => /runs-on/.test(l) && !/^\s*#/.test(l)).every(l => /^\s*runs-on: ubuntu-latest$/.test(l)));
  assert.match(wf, /docker run --network none/);
  assert.match(readFileSync('scripts/claim-check-run.mjs', 'utf8'), /'docker', \['run', '--rm', '--network', 'none'/, 'the runner starts the container with no network');
  assert.ok(wf.includes(proof.runner.image), 'the workflow runs the image the pre-registration pins');
  assert.ok(!/\\[uUx/]/.test(wf), 'no YAML escape');
  assert.deepEqual(workflowGateProblems(wf), [], 'a counted run only from main, and none in the pins job');
  const negatives = [
    ['&& becomes ||', s => s.replace("github.event_name == 'workflow_dispatch' && github.ref", "github.event_name == 'workflow_dispatch' || github.ref")],
    ['the ref clause removed', s => s.replace(" && github.ref == 'refs/heads/main'\n    needs: pins", '\n    needs: pins')],
    ['the ref clause moved to a comment', s => s.replace(" && github.ref == 'refs/heads/main'\n    needs: pins", " # && github.ref == 'refs/heads/main'\n    needs: pins")],
    ['a counted run in the pins job', s => s.replace('--reproduce fixture-stub', '--reproduce jsonrepair-fixes')],
  ];
  for (const [what, change] of negatives) {
    const changed = change(wf);
    assert.notEqual(changed, wf, what);
    assert.ok(workflowGateProblems(changed).length > 0, what);
  }
});

/** Why the workflow could make a counted run off main, or in the pins job (empty when it cannot). */
function workflowGateProblems(wf) {
  const lines = wf.split('\n');
  const job = name => {
    const start = lines.indexOf(`  ${name}:`);
    if (start < 0) return null;
    const end = lines.findIndex((l, i) => i > start && /^ {0,2}\S/.test(l) && !/^\s*#/.test(l));
    return lines.slice(start + 1, end < 0 ? lines.length : end);
  };
  const problems = [];
  const run = job('run'), pins = job('pins');
  if (!run || !pins) return ['the workflow has no run job or no pins job'];
  const ifs = run.filter(l => /^ {4}if:/.test(l));
  if (ifs.length !== 1 || ifs[0] !== "    if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'") problems.push(`the run job's condition is not exactly a dispatch from main: ${JSON.stringify(ifs)}`);
  for (const m of pins.join('\n').matchAll(/--reproduce\s+(\S+)/g)) if (m[1] !== 'fixture-stub') problems.push(`the pins job runs --reproduce ${m[1]}`);
  return problems;
}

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
    const otherVersion = { ...humanRead, tools: { ...humanRead.tools, jsonrepair: { ...humanRead.tools.jsonrepair, version: '3.14.0' } } };
    writeFileSync(join(dir, 'terms.json'), JSON.stringify(otherVersion));
    assert.match(termsProblems(real, join(dir, 'terms.json'))[0] ?? '', /is about jsonrepair \(jsonrepair 3\.14\.0\), not jsonrepair \(jsonrepair 3\.15\.0\)/, 'a reading of another version authorises nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a licence-reading quote that is not the whole text says so: the excerpt label, then the words in double quotes', () => {
  const terms = JSON.parse(readFileSync(TERMS, 'utf8'));
  assert.match(terms.readMethod, /starts with "Excerpt \(not the full text\):"/, 'the method names the label');
  for (const [id, t] of Object.entries(terms.tools)) {
    assert.match(t.quote, /^Excerpts? \(not the full text\): "/, `${id}: an excerpt is labelled`);
    assert.ok(t.quote.endsWith('"'), `${id}: the last excerpt is in double quotes`);
  }
});

test('the no-money rule is one pattern: the lab bar\'s claim-check rules must agree, or the kit refuses to load', () => {
  const bar = JSON.parse(readFileSync('.ai/blueprints/rnd-labs-bar.engineering-blueprint.json', 'utf8'));
  const pattern = id => bar.constraints.find(c => c.id === id).pattern;
  const re = kit.barMoneyPattern(bar);
  assert.equal(re.source, new RegExp(pattern('no-money-figure-on-a-claim-check-page')).source);
  assert.equal(kit.MONEY_ON_A_PAGE.source, re.source, 'the page builder reads the one pattern');
  assert.equal(kit.MONEY_IN_A_RECORD.source, re.source, 'the pre-registration and record checks read the one pattern');
  for (const id of ['no-money-figure-on-a-claim-check-page', 'no-money-figure-in-a-claim-check-record', 'no-money-figure-in-a-committed-claim-check-record']) {
    const drift = copy(bar); drift.constraints.find(c => c.id === id).pattern = '\\$[0-9]';
    assert.throws(() => kit.barMoneyPattern(drift), new RegExp(id), `${id} drifting from the others is refused`);
    const gone = copy(bar); gone.constraints = gone.constraints.filter(c => c.id !== id);
    assert.throws(() => kit.barMoneyPattern(gone), new RegExp(id), `${id} missing is refused`);
  }
});
