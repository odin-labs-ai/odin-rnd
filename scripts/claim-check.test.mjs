// The claim-check kit (docs/claim-checks.md): the pre-registration, the runner's record and its hash, the verdict rule,
// the tool pin and the receipt page. Every test runs offline and calls no model; the fixture tool and corpus under
// scripts/fixtures/claim-check/ stand in for a real tool, so no test ever runs a checked tool on its frozen corpus.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonical } from './lab-record.mjs';
import * as kit from './claim-check.mjs';
import * as runner from './claim-check-run.mjs';
import * as page from './claim-check-page.mjs';

// Namespace imports, so a test of a part one revision lacks fails on its own instead of failing the whole file.
const { COMMAND, RECORD_FORMAT, ROLES, RUNNER_FILES, decide, loadCorpus, loadProof, preregProblems, recordHash, runnerSha256, treeSha256 } = kit;
const recordProblems = (record, options) => kit.recordProblems(record, { ...options, root: options.root ?? snapshot.dir, proofPath: options.root ? options.proofPath : join(snapshot.dir, options.proofPath) });
const { runCheck, writeRecord } = runner;
const { pageProblems, termsProblems } = page;
const buildPage = options => page.buildPage({ ...options, root: options.root ?? snapshot.dir, proofPath: options.root ? options.proofPath : join(snapshot.dir, options.proofPath) });
const REPOSITORY = 'odin-labs-ai/odin-rnd', WORKFLOW = '.github/workflows/claim-check.yml';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const FIXTURE = 'scripts/fixtures/claim-check';
const FIXTURE_PROOF = `${FIXTURE}/proof.json`;
const FIXTURE_TOOL = `${FIXTURE}/tool`;
const REAL = 'experiments/jsonrepair-fixes/proof.json';
const TERMS = 'site/data/claim-checks/tool-terms.json';
const copy = value => JSON.parse(JSON.stringify(value));
// A record names the commit it ran at, and the runner input must be the runner files at that commit: this checkout.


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

/**
 * What the GitHub API answers for the run a record names (GET .../actions/runs/<id>/attempts/<n>), as an honest
 * claim-check dispatch on main would: authored, so no test needs the network. `over` changes fields.
 */
const ghRun = (record, over = {}, run = record.run) => ({
  id: Number(run.id), run_attempt: run.attempt, name: 'claim checks', path: WORKFLOW, event: 'workflow_dispatch', head_branch: 'main',
  head_sha: record.commit.sha, status: 'completed', conclusion: 'success', run_started_at: '2026-12-10T09:59:00Z', updated_at: '2026-12-10T10:05:00Z',
  repository: { full_name: REPOSITORY }, head_repository: { full_name: REPOSITORY }, ...over,
});
const runsFor = (record, over = {}) => new Map([[`${record.run.id}.${record.run.attempt}`, ghRun(record, over)]]);
/** A fetch that answers from a table of URL -> run object, and 404 for anything else. */
const fakeFetch = table => async url => (Object.hasOwn(table, url)
  ? { ok: true, status: 200, json: async () => table[url] }
  : { ok: false, status: 404, json: async () => ({}) });
const runUrl = (id, attempt) => `https://api.github.com/repos/${REPOSITORY}/actions/runs/${id}/attempts/${attempt}`;
/** A valid amendment record's text. */
const amendmentText = ({ slug, day, changes = 'proof.json, proof.json.sha256, corpus.json', why = 'Case tr2 accepted a value its issue does not ask for; the corpus now accepts only the repaired value.' }) =>
  `# Amendment: a corpus correction\n\nCheck: ${slug}\nDate: ${day}\nChanges: ${changes}\nWhy: ${why}\n`;

const gitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

/** git in a disposable repository, with no user or global configuration and no hooks. */
const gitIn = dir => (...args) => {
  if (args[0] === 'reset') assert.equal(gitIn(dir)('rev-parse', '--show-toplevel'), realpathSync(dir), 'reset stays in the disposable repository');
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8', env: { ...gitEnv() } });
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

const snapshot = runnerRepo('claim-check-snapshot-');
for (const rel of ['experiments/jsonrepair-fixes', 'site/data/claim-checks']) cpSync(rel, join(snapshot.dir, rel), { recursive: true });
snapshot.git('add', '-A'); snapshot.git('commit', '-q', '-m', 'test inputs');
const HEAD = snapshot.git('rev-parse', 'HEAD');
after(() => rmSync(snapshot.dir, { recursive: true, force: true }));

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
    gitIn(dir)('init', '-q');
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
    assert.equal(pinIt('--amendment', amendment).status, 1, 'a dated file with no Check, Date, Changes and Why lines is not an amendment record');
    writeFileSync(amendment, amendmentText({ slug: dirname(file).split('/').at(-1), day: '2026-12-14', changes: 'corpus.json' }));
    assert.match(pinIt('--amendment', amendment).stderr, /does not name proof\.json\.sha256/, 'an amendment that does not name the pin does not unlock it');
    writeFileSync(amendment, amendmentText({ slug: dirname(file).split('/').at(-1), day: '2026-12-14' }));
    const ok = pinIt('--amendment', amendment);
    assert.equal(ok.status, 0, ok.stderr);
    assert.notEqual(readFileSync(pin, 'utf8'), before);
    rmSync(pin);
    assert.equal(pinIt().status, 0, 'a check with no pin yet is pinned');
    assert.ok(existsSync(pin));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a merged check is frozen: a change to its pre-registration, pin or corpus needs a committed, valid, dated amendment record naming it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-frozen-'));
  // The merge is dated 2026-12-10 (the freeze); "today" is 2026-12-19.
  const git = (args, date = '2026-12-12T12:00:00Z') => {
    if (args[0] === 'reset') assert.equal(gitIn(dir)('rev-parse', '--show-toplevel'), realpathSync(dir), 'reset stays in the disposable repository');
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8', env: { ...gitEnv(), GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const put = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  const commit = message => { git(['add', '-A']); git(['commit', '-q', '-m', message]); };
  const now = new Date('2026-12-19T12:00:00Z');
  const frozen = base => kit.frozenProblems(base, { root: dir, now });
  try {
    git(['init', '-q']);
    for (const f of ['proof.json', 'proof.json.sha256', 'corpus.json']) put(`experiments/x/${f}`, `${f}\n`);
    put('experiments/x/README.md', 'readme\n');
    git(['add', '-A']); git(['commit', '-q', '-m', 'merge x'], '2026-12-10T09:00:00Z');
    const base = git(['rev-parse', 'HEAD']);
    assert.equal(kit.freezeDayOf('experiments/x', base, dir), '2026-12-10', 'the freeze is the day the pin was first committed on the base');
    assert.deepEqual(frozen(base), []);
    put('experiments/x/README.md', 'a readme is not frozen\n');
    put('experiments/y/proof.json', 'a new check is not merged yet\n');
    commit('permitted readme and new check');
    assert.deepEqual(frozen(base), []);
    for (const f of ['proof.json', 'proof.json.sha256', 'corpus.json']) {
      put(`experiments/x/${f}`, `${f} changed\n`);
      commit(`change ${f}`);
      put(`experiments/x/${f}`, `${f}\n`);
      assert.ok(frozen(base).some(p => p.startsWith('experiments/x: ') && p.includes(f) && /no valid amendment record/.test(p)), f);
      put(`experiments/x/${f}`, `${f} changed\n`);
    }
    const tip = git(['rev-parse', 'HEAD']);
    // Each rejected shape, committed alone on top of the three changes, leaves the check frozen.
    const all = 'proof.json, proof.json.sha256, corpus.json';
    const shapes = [
      ['not-dated.md', amendmentText({ slug: 'x', day: '2026-12-14' }), /not named YYYY-MM-DD/],
      ['2026-99-99-change.md', amendmentText({ slug: 'x', day: '2026-99-99' }), /2026-99-99 is not a real date/],
      ['2026-02-30-change.md', amendmentText({ slug: 'x', day: '2026-02-30' }), /2026-02-30 is not a real date/],
      ['2026-12-20-change.md', amendmentText({ slug: 'x', day: '2026-12-20' }), /is after today/],
      ['2026-12-09-change.md', amendmentText({ slug: 'x', day: '2026-12-09' }), /before the check was merged and frozen \(2026-12-10\)/],
      ['2026-12-14-empty.md', '', /does not start with a "# " title/],
      ['2026-12-14-no-changes.md', '# Amendment\n\nCheck: x\nDate: 2026-12-14\nWhy: a reason that is long enough to be a reason, really.\n', /no "Changes:" line/],
      ['2026-12-14-no-why.md', '# Amendment\n\nCheck: x\nDate: 2026-12-14\nChanges: corpus.json\n', /no "Why:" line/],
      ['2026-12-14-short-why.md', amendmentText({ slug: 'x', day: '2026-12-14', why: 'fix' }), /Why says too little/],
      ['2026-12-14-other-check.md', amendmentText({ slug: 'y', day: '2026-12-14' }), /is for y, not x/],
      ['2026-12-14-wrong-date.md', amendmentText({ slug: 'x', day: '2026-12-13' }), /Date 2026-12-13 is not the date in its name/],
      ['2026-12-14-not-frozen.md', amendmentText({ slug: 'x', day: '2026-12-14', changes: 'README.md' }), /frozen files only/],
      ['2026-12-14-twice.md', amendmentText({ slug: 'x', day: '2026-12-14' }) + 'Check: x\n', /Check more than once/],
    ];
    for (const [name, text, reason] of shapes) {
      git(['reset', '-q', '--hard', tip]);
      put(`experiments/x/amendments/${name}`, text);
      commit(`amendment ${name}`);
      const problems = frozen(base);
      assert.ok(problems.some(p => reason.test(p)), `${name}: ${reason} in ${JSON.stringify(problems)}`);
      assert.ok(problems.some(p => /^experiments\/x: .*no valid amendment record/.test(p)), `${name} unfreezes nothing`);
    }
    // A valid amendment that names only the corpus leaves the pre-registration and its pin frozen.
    git(['reset', '-q', '--hard', tip]);
    put('experiments/x/amendments/2026-12-14-corpus-only.md', amendmentText({ slug: 'x', day: '2026-12-14', changes: 'corpus.json' }));
    commit('a corpus-only amendment');
    assert.ok(frozen(base).some(p => /^experiments\/x: proof\.json, proof\.json\.sha256 changed/.test(p)), 'an amendment covers only the files it names');
    // A valid amendment that is not committed does not count.
    git(['reset', '-q', '--hard', tip]);
    put('experiments/x/amendments/2026-12-14-corpus-fix.md', amendmentText({ slug: 'x', day: '2026-12-14' }));
    assert.ok(frozen(base).some(p => /^experiments\/x: .*no valid amendment record committed/.test(p)), 'an uncommitted amendment record is not one');
    commit('amendment');
    assert.deepEqual(frozen(base), [], 'a committed, valid amendment record naming every changed file');
    // Once merged, an amendment record is frozen too.
    const merged = git(['rev-parse', 'HEAD']);
    put('experiments/x/amendments/2026-12-14-corpus-fix.md', amendmentText({ slug: 'x', day: '2026-12-14', why: 'Rewritten after the merge, to say something else than what was merged.' }));
    commit('rewrite a merged amendment');
    put('experiments/x/amendments/2026-12-14-corpus-fix.md', amendmentText({ slug: 'x', day: '2026-12-14' }));
    assert.ok(frozen(merged).some(p => /a merged amendment record is never changed or removed/.test(p)));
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
  assert.equal(decide(t, { fixed: 4, cases: 6, classes: cls(2, 2) }), 'inconclusive', 'aggregate held threshold');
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
  for (const schema of ['odin-claim-check-v1', 'odin-claim-check-corpus-v1', 'odin-claim-check-record-v1']) assert.ok(RUNNER_FILES.includes(`scripts/schemas/${schema}.schema.json`));  // What the modules read as they load is pinned too: the runner runs the fixture from a copy that holds only the
  // runner files and the fixture, so a file it reads that the list lacks fails here.
  const { dir } = runnerRepo('claim-check-runner-closure-');
  try {
    const out = join(dir, 'record.json');
    const r = spawnSync(process.execPath, ['scripts/claim-check-run.mjs', '--proof', FIXTURE_PROOF, '--tool', FIXTURE_TOOL, '--out', out, '--runner', 'laptop', '--commit', HEAD, '--run-id', '1'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).result.verdict, 'refuted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
    git('add', '-A'); git('commit', '-q', '-m', 'malformed list');
    const malformed = git('rev-parse', 'HEAD');
    assert.notEqual(malformed, d);
    assert.equal(kit.runnerSha256At(malformed, dir), null, 'a list that names a path outside the repository is refused');
    writeFileSync(join(dir, RUNNER_LIST), JSON.stringify({ files: ['./scripts/claim-check.mjs'] }));
    git('add', '-A'); git('commit', '-qm', 'noncanonical list path');
    assert.equal(kit.runnerSha256At(git('rev-parse', 'HEAD'), dir), null, 'dot segments are refused even when the object is readable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the fixture receipt page says it is a fixture, shows the hashes and counts, and passes the kit screen and the leak gate patterns', async () => {
  const record = await fixtureRun();
  const html = buildPage({ proofPath: FIXTURE_PROOF, record, termsPath: TERMS });
  assert.match(html, /Fixture, not a result/);
  assert.match(html, /Declared model calls/);
  assert.match(html, /local inference is not measured/);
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
  assert.deepEqual(recordProblems(record, { proofPath: REAL, counted: true }), [], 'the record passes');
  assert.deepEqual(kit.provenanceProblems(record, runsFor(record)), [], 'and its run is an honest dispatch from main, so only the licence gate can refuse the page');
  assert.throws(() => buildPage({ proofPath: REAL, record, termsPath: TERMS, runs: runsFor(record) }), /does not allow naming jsonrepair next to a number: the terms are waiting on the lab owner's review/);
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

test('the claim-check workflow runs on ubuntu-latest, pulls the pinned image, and makes runs only through the runner\'s no-network container', () => {
  const wf = readFileSync('.github/workflows/claim-check.yml', 'utf8');
  const { proof } = loadProof(REAL);
  assert.ok(wf.split('\n').filter(l => /runs-on/.test(l) && !/^\s*#/.test(l)).every(l => /^\s*runs-on: ubuntu-latest$/.test(l)));
  assert.ok(!/\\[uUx/]/.test(wf), 'no YAML escape');
  assert.deepEqual(workflowGateProblems(wf), [], 'a counted run only from main, and none in the pins job');
  assert.deepEqual(workflowExecutionProblems(wf, proof.runner.image), [], 'the steps that execute: the pinned image pulled by digest, cases run only by --reproduce');
  const pull = `docker pull ${proof.runner.image}`;
  const negatives = [
    ['disabled pull', s => s.replace(`        run: ${pull}`, `        if: false\n        run: ${pull}`), workflowExecutionProblems],
    ['fixture echo', s => s.replace('run: node scripts/claim-check-run.mjs --reproduce fixture-stub', 'run: echo node scripts/claim-check-run.mjs --reproduce fixture-stub'), workflowExecutionProblems],
    ['duplicate command', s => s.replace(/(          node scripts\/claim-check-run\.mjs --reproduce.*)/, '$1\n$1'), workflowExecutionProblems],
    ['options after image', s => s.replace(`        run: ${pull}\n`, `        run: ${pull}\n      - name: extra\n        run: docker run other echo --network none ${proof.runner.image} node\n`), workflowExecutionProblems],
    ['&& becomes ||', s => s.replace("github.event_name == 'workflow_dispatch' && github.ref", "github.event_name == 'workflow_dispatch' || github.ref"), workflowGateProblems],
    ['the ref clause removed', s => s.replace(" && github.ref == 'refs/heads/main'\n    needs: pins", '\n    needs: pins'), workflowGateProblems],
    ['the ref clause moved to a comment', s => s.replace(" && github.ref == 'refs/heads/main'\n    needs: pins", " # && github.ref == 'refs/heads/main'\n    needs: pins"), workflowGateProblems],
    ['a counted run in the pins job', s => s.replace('--reproduce fixture-stub', '--reproduce jsonrepair-fixes'), workflowGateProblems],
    ['the pull names another digest', s => s.replace(pull, `docker pull node:22-slim@sha256:${'e'.repeat(64)}`), workflowExecutionProblems],
    ['the pull names the tag only', s => s.replace(pull, 'docker pull node:22-slim'), workflowExecutionProblems],
    ['the pull step commented out, the image left in comments', s => s.replace(`      - name: Pull the pinned image by digest\n        run: ${pull}\n`, `      # - name: Pull the pinned image by digest\n      #   run: ${pull}\n`), workflowExecutionProblems],
    ['a docker run with the network', s => s.replace(`        run: ${pull}\n`, `        run: ${pull}\n      - name: extra\n        run: docker run --rm ${proof.runner.image} node -e 1\n`), workflowExecutionProblems],
    ['a docker run in another image', s => s.replace(`        run: ${pull}\n`, `        run: ${pull}\n      - name: extra\n        run: docker run --rm --network none node:22 node -e 1\n`), workflowExecutionProblems],
    ['the counted run on the host, not in the container', s => s.replace('node scripts/claim-check-run.mjs --reproduce "$CHECK" --out "$RUNNER_TEMP/record.json"', 'node scripts/claim-check-run.mjs --proof "experiments/$CHECK/proof.json" --tool tool --out "$RUNNER_TEMP/record.json"'), workflowExecutionProblems],
    ['the counted run step removed', s => s.replace('node scripts/claim-check-run.mjs --reproduce "$CHECK"', 'echo "$CHECK"'), workflowExecutionProblems],
  ];
  for (const [what, change, check] of negatives) {
    const changed = change(wf);
    assert.notEqual(changed, wf, what);
    assert.ok(check(changed, proof.runner.image).length > 0, what);
  }
});

test('the runner starts the case container in the pinned image with no network: the exact docker arguments reproduce passes', () => {
  const { proof } = loadProof(FIXTURE_PROOF);
  const args = runner.containerArgs({ image: proof.runner.image, repoRoot: '/r', toolDir: '/t', outDir: '/o', proofPath: FIXTURE_PROOF, runner: 'laptop', commit: HEAD, runId: '7', runAttempt: 1 });
  const at = args.indexOf(proof.runner.image);
  const options = args.slice(0, at), inside = args.slice(at + 1);
  assert.equal(args[0], 'run');
  assert.equal(options[options.indexOf('--network') + 1], 'none', 'no network for the container');
  assert.equal(options.filter(a => a === '--network').length, 1);
  assert.ok(options.includes('--read-only') && options.includes('/r:/w:ro') && options.includes('/t:/tool:ro'), 'the repository and the tool are read-only');
  assert.deepEqual(inside.slice(0, 2), ['node', 'scripts/claim-check-run.mjs'], 'the container runs the runner');
  assert.equal(inside[inside.indexOf('--image') + 1], proof.runner.image);
  assert.equal(inside[inside.indexOf('--network') + 1], 'none', 'and the record says so');
  // What reproduce actually hands docker: a spy stands in for git and docker, and stops the run there.
  const calls = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { reproduce } from './scripts/claim-check-run.mjs';
    const calls = [];
    try {
      reproduce('fixture-stub', { runId: '7', runAttempt: 1, exec: (cmd, argv) => {
        calls.push([cmd, argv]);
        if (cmd === 'git') return ${JSON.stringify(HEAD)};
        throw new Error('stopped at docker');
      } });
    } catch (e) { if (e.message !== 'stopped at docker') throw e; }
    console.log(JSON.stringify(calls));
  `], { cwd: snapshot.dir, encoding: 'utf8', env: gitEnv() }));
  const [cmd, argv] = calls.find(([c]) => c === 'docker');
  assert.equal(cmd, 'docker');
  const image = argv.indexOf(proof.runner.image);
  assert.ok(image > 0, 'the pre-registered image');
  assert.equal(argv[argv.indexOf('--network') + 1], 'none');
  assert.ok(argv.indexOf('--network') < image, 'a docker option, before the image');
  assert.deepEqual(argv.slice(image + 1, image + 3), ['node', 'scripts/claim-check-run.mjs']);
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

/** The run: text of every step of `job` in the workflow, comments dropped: what the job executes. */
function jobRuns(wf, name) {
  const lines = wf.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) return null;
  const runs = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^ {0,2}\S/.test(l) && !/^\s*#/.test(l)) break;
    if (/^\s*#/.test(l)) continue;
    const m = /^ {6}(?:- | {2})run:\s*(.*)$/.exec(l);
    if (!m) continue;
    let begin = i;
    while (begin > start && !/^ {6}- /.test(lines[begin])) begin--;
    let end = i + 1;
    while (end < lines.length && !/^ {6}- |^ {0,2}\S/.test(lines[end])) end++;
    if (lines.slice(begin, end).some(line => /^ {8}if:/.test(line))) continue;
    if (m[1] !== '|') { runs.push(m[1].replace(/\s+#.*$/, '')); continue; }
    const block = [];
    while (i + 1 < lines.length && (/^\s*$/.test(lines[i + 1]) || /^ {10}/.test(lines[i + 1]))) {
      i++;
      if (!/^\s*#/.test(lines[i])) block.push(lines[i].trim());
    }
    runs.push(block.filter(Boolean).join('\n'));
  }
  return runs;
}

/**
 * Why the steps the workflow executes could run cases outside the pinned, no-network container (empty when they
 * cannot): the pins job pulls exactly the pinned image by digest; every runner invocation is --reproduce (which starts
 * the container, see containerArgs) or --verify-tool (which runs no case); the run job's one counted run is
 * --reproduce "$CHECK"; and any docker run in a step names the pinned image with --network none.
 */
function workflowExecutionProblems(wf, image) {
  const pins = jobRuns(wf, 'pins'), run = jobRuns(wf, 'run');
  if (!pins || !run) return ['the workflow has no run job or no pins job'];
  const problems = [];
  if (pins.filter(r => r === `docker pull ${image}`).length !== 1) problems.push(`the pins job does not pull ${image} in exactly one step`);
  for (const r of pins) if (/docker pull/.test(r) && r !== `docker pull ${image}`) problems.push(`the pins job pulls something else: ${r}`);
  const invocations = rows => rows.flatMap(r => r.split('\n')).filter(line => /^node scripts\/claim-check-run\.mjs --reproduce /.test(line));
  if (invocations(pins).length !== 1 || !/^node scripts\/claim-check-run\.mjs --reproduce fixture-stub(?: |$)/.test(invocations(pins)[0])) problems.push('pins must execute the fixture once');
  for (const r of [...pins, ...run]) {
    for (const m of r.matchAll(/claim-check-run\.mjs(\s+\S+)?/g)) if (!/^\s+--(?:reproduce|verify-tool)$/.test(m[1] ?? '')) problems.push(`a step runs the runner without --reproduce or --verify-tool: ${r.split('\n').find(x => x.includes(m[0]))}`);
    for (const line of r.split('\n').filter(x => /docker run/.test(x))) {
      const tokens = line.split(/\s+/).slice(2);
      const opts = [];
      while (tokens[0]?.startsWith('-')) {
        const option = tokens.shift(); opts.push(option);
        if (['--network', '-v', '-w', '--tmpfs'].includes(option)) opts.push(tokens.shift());
      }
      if (tokens[0] !== image || !(opts.includes('--network=none') || opts[opts.indexOf('--network') + 1] === 'none')) problems.push(`a docker run without the pinned image and --network none: ${line}`);
    }
  }
  if (invocations(run).filter(r => /^node scripts\/claim-check-run\.mjs --reproduce "\$CHECK"/.test(r)).length !== 1) problems.push('the run job does not make its one run with --reproduce "$CHECK"');
  return problems;
}

test('a real tool is not named next to its numbers on an agent read of its licence: claim check 001 is refused today', () => {
  const real = loadProof(REAL).proof;
  const problems = termsProblems(real, TERMS);
  assert.equal(problems.length, 2, JSON.stringify(problems));
  assert.match(problems[0], /does not allow naming jsonrepair next to a number: the terms are waiting on the lab owner's review/);
  assert.match(problems[1], /the pinned package was not given, so its licence text cannot be compared/, 'and the licence text is not checked against a package that is not there');
  assert.deepEqual(termsProblems(loadProof(FIXTURE_PROOF).proof, TERMS), [], 'the fixture is ours and needs no reading');
  const terms = JSON.parse(readFileSync(TERMS, 'utf8'));
  const humanRead = { ...terms, tools: { ...terms.tools, jsonrepair: { ...terms.tools.jsonrepair, readBy: 'human', founderReview: { required: false } } } };
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-terms-'));
  try {
    writeFileSync(join(dir, 'terms.json'), JSON.stringify(humanRead));
    assert.deepEqual(termsProblems(real, join(dir, 'terms.json')).filter(p => !/licence text/.test(p)), [], 'a human read with the review closed passes the provider-terms rule (the licence text binding is its own test)');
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

test('the runner input of a record is read from its commit\'s objects: an uncommitted change to a runner file is never attributed to the commit', async () => {
  const { dir, head } = runnerRepo('claim-check-runner-dirty-');
  try {
    const proofPath = join(dir, FIXTURE_PROOF);
    const committed = kit.runnerSha256At(head, dir);
    const record = await fixtureRun({ commit: head });
    record.inputs[2].sha256 = committed; rehash(record);
    assert.deepEqual(recordProblems(record, { proofPath, root: dir }), [], 'the runner as committed');
    // The scoring changes in the working tree, the commit does not: a run there hashes the changed runner.
    const scorer = join(dir, 'scripts/claim-check-run.mjs');
    writeFileSync(scorer, `${readFileSync(scorer, 'utf8')}\n// an uncommitted change to the scoring\n`);
    const dirty = kit.runnerSha256(dir);
    assert.notEqual(dirty, committed);
    assert.equal(kit.runnerSha256At(head, dir), committed, 'at HEAD too, the commit\'s bytes, not the working tree\'s');
    const claimed = copy(record); claimed.inputs[2].sha256 = dirty; rehash(claimed);
    assert.ok(recordProblems(claimed, { proofPath, root: dir }).some(p => /\/inputs: the runner is not the sha256 of the runner files at the record's commit/.test(p)), 'a runner digest of uncommitted files is refused for the unchanged commit');
    assert.equal(kit.runnerSha256At('HEAD', dir), null, 'a commit is named by its full sha, never by a ref that moves');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the tool\'s package.json must be an object naming the pinned package and version: null, an array, a string or an empty object is refused', () => {
  const { proof } = loadProof(FIXTURE_PROOF);
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-pkg-'));
  try {
    cpSync(FIXTURE_TOOL, dir, { recursive: true });
    for (const [text, reason] of [['null', /package\.json is null, not an object naming fixture-repair-stub 0\.0\.1/], ['[]', /package\.json is an array/], ['"fixture-repair-stub"', /package\.json is a string/], ['0', /package\.json is a number/], ['false', /package\.json is a boolean/], ['{}', /the tool is undefined undefined, not fixture-repair-stub 0\.0\.1/]]) {
      writeFileSync(join(dir, 'package.json'), text);
      // Pin this changed folder, so the only thing wrong with it is its package identity.
      const pinned = { ...proof, tool: { ...proof.tool, sha256: treeSha256(dir) } };
      const problems = runner.toolProblems(pinned, dir);
      assert.ok(problems.some(p => reason.test(p)), `${text}: ${JSON.stringify(problems)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A pinned package with a licence file, and claim check 001's pre-registration and licence reading pointed at it, so
 * the licence-text binding can be tested without fetching jsonrepair (no test runs or fetches a checked tool).
 */
function licencedTool(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cpSync(FIXTURE_TOOL, dir, { recursive: true });
  writeFileSync(join(dir, 'LICENSE.md'), 'ISC License\n\nPermission to use, copy, modify, and/or distribute this software for any purpose is granted.\n');
  const real = loadProof(REAL).proof;
  const proof = { ...real, tool: { ...real.tool, sha256: treeSha256(dir) } };
  const terms = JSON.parse(readFileSync(TERMS, 'utf8'));
  const entry = { ...terms.tools.jsonrepair, textFile: { in: 'package', path: 'LICENSE.md' }, textSha256: sha(readFileSync(join(dir, 'LICENSE.md'))) };
  return { dir, proof, terms, entry };
}

test('a licence reading authorises naming only when its text is a file of the pinned package with the reading\'s sha256', () => {
  const { dir, proof, entry } = licencedTool('claim-check-licence-');
  const other = mkdtempSync(join(tmpdir(), 'claim-check-licence-other-'));
  try {
    assert.deepEqual(kit.licenceTextProblems(proof, entry, dir), [], 'the package\'s own LICENSE.md, by its sha256');
    const cases = [
      ['no package given', entry, null, /the pinned package was not given/],
      ['another sha256', { ...entry, textSha256: 'f'.repeat(64) }, dir, /LICENSE\.md in the pinned package has sha256 [0-9a-f]{64}, not the reading's textSha256/],
      ['another file of the package', { ...entry, textFile: { in: 'package', path: 'README.md' } }, dir, /README\.md in the pinned package has sha256/],
      ['a file the package lacks', { ...entry, textFile: { in: 'package', path: 'LICENCE' } }, dir, /the pinned package has no LICENCE/],
      ['this repository\'s own record', { ...entry, textFile: { in: 'repository', path: 'experiments/jsonrepair-fixes/README.md' } }, dir, /read experiments\/jsonrepair-fixes\/README\.md in this repository, not a file of the pinned package/],
      ['no textFile', { ...entry, textFile: undefined }, dir, /textFile must say which file was read/],
      ['a path out of the package', { ...entry, textFile: { in: 'package', path: '../LICENSE.md' } }, dir, /textFile must say which file was read/],
      ['no textSha256', { ...entry, textSha256: undefined }, dir, /textSha256 must be the sha256/],
    ];
    for (const [what, e, toolDir, reason] of cases) assert.ok(kit.licenceTextProblems(proof, e, toolDir).some(p => reason.test(p)), what);
    // The same licence bytes in a folder that is not the pinned package bind nothing.
    cpSync(dir, other, { recursive: true });
    writeFileSync(join(other, 'index.mjs'), '// another tool\n');
    assert.ok(kit.licenceTextProblems(proof, entry, other).some(p => /is not the pinned package/.test(p)), 'unrelated licence evidence');
    // Every committed reading says which file it read; the chosen tool's is a file of its package.
    const terms = JSON.parse(readFileSync(TERMS, 'utf8'));
    for (const [id, t] of Object.entries(terms.tools)) assert.deepEqual(kit.textFileProblems(t, id), [], id);
    assert.deepEqual(terms.tools.jsonrepair.textFile, { in: 'package', path: 'LICENSE.md' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test('the acceptance matrix: which licence reads let a page name a tool, with the review open and cleared, and the browser read\'s digest', () => {
  const { dir, proof, terms, entry } = licencedTool('claim-check-matrix-');
  const file = join(dir, '..', `${dir.split('/').at(-1)}-terms.json`);
  const verdict = e => {
    writeFileSync(file, JSON.stringify({ ...terms, tools: { ...terms.tools, jsonrepair: e } }));
    return termsProblems(proof, file, { toolDir: dir });
  };
  try {
    const cleared = { required: false };
    const open = { required: true, reason: 'waiting' };
    const rows = [
      // readBy, review, textSha256 (true = the licence file's), accepted?, the reason when refused
      ['human', cleared, true, true],
      ['agent-browser-verbatim', cleared, true, true],
      ['agent-browser-verbatim', cleared, false, false, /an agent read without the sha256 of the text it read|textSha256 must be the sha256/],
      ['agent-file-verbatim', cleared, true, false, /read by 'agent-file-verbatim', which is not an accepted read/],
      ['agent-second-hand', cleared, true, false, /read by 'agent-second-hand', which is not an accepted read/],
      ['human', open, true, false, /waiting on the lab owner's review/],
      ['agent-browser-verbatim', open, true, false, /waiting on the lab owner's review/],
      ['agent-file-verbatim', open, true, false, /waiting on the lab owner's review/],
    ];
    for (const [readBy, founderReview, withSha, accepted, reason] of rows) {
      const e = { ...entry, readBy, founderReview };
      if (!withSha) delete e.textSha256;
      const problems = verdict(e);
      const what = `${readBy}, review ${founderReview.required ? 'open' : 'cleared'}, ${withSha ? 'with' : 'without'} the text's sha256`;
      if (accepted) assert.deepEqual(problems, [], what);
      else assert.ok(problems.some(p => reason.test(p)), `${what}: ${JSON.stringify(problems)}`);
    }
    // An accepted read whose digest is not the pinned package's licence file is refused all the same.
    assert.ok(verdict({ ...entry, readBy: 'agent-browser-verbatim', founderReview: cleared, textSha256: 'a'.repeat(64) }).some(p => /not the reading's textSha256/.test(p)), 'a browser read of other text');
    assert.ok(verdict({ ...entry, readBy: 'human', founderReview: cleared, textSha256: 'a'.repeat(64) }).some(p => /not the reading's textSha256/.test(p)), 'a human read names the file and its sha256 too');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(file, { force: true });
  }
});

test('a counted record of a real tool must name a successful claim-check dispatch on main at its commit, as GitHub reports it', async () => {
  const record = authoredRecord(REAL);
  assert.deepEqual(kit.provenanceProblems(record, runsFor(record)), []);
  const cases = [
    ['another workflow', { path: '.github/workflows/publish.yml' }, /a run of \.github\/workflows\/publish\.yml, not of \.github\/workflows\/claim-check\.yml/],
    ['a pull request run', { event: 'pull_request' }, /started by pull_request, not workflow_dispatch/],
    ['a dispatch on a branch', { head_branch: 'feat/x' }, /on feat\/x, not main/],
    ['another commit', { head_sha: 'a'.repeat(40) }, /ran at commit a{40}, not the record's commit/],
    ['a fork', { head_repository: { full_name: 'someone/odin-rnd' } }, /not a run of odin-labs-ai\/odin-rnd/],
    ['another repository', { repository: { full_name: 'someone/else' } }, /not a run of odin-labs-ai\/odin-rnd/],
    ['a failed run', { conclusion: 'failure' }, /completed\/failure, not completed with success/],
    ['a run still going', { status: 'in_progress', conclusion: null }, /in_progress\/null/],
    ['another attempt', { run_attempt: 2 }, /GitHub has run \d+ attempt 2/],
    ['ranAt before the run', { run_started_at: '2026-12-10T10:00:01Z' }, /ranAt 2026-12-10T10:00:00Z is not inside the run/],
    ['ranAt after the run', { updated_at: '2026-12-10T09:59:59Z' }, /is not inside the run/],
  ];
  for (const [what, over, reason] of cases) assert.ok(kit.provenanceProblems(record, runsFor(record, over)).some(p => reason.test(p)), what);
  assert.ok(kit.provenanceProblems(record, new Map()).some(p => /not read from GitHub/.test(p)), 'a run that was not read is refused, never a pass');
  assert.ok(kit.provenanceProblems(record, null).some(p => /were not read/.test(p)));
  // A listed repeat must be a claim-check dispatch on main too.
  const repeated = copy(record); repeated.replicatedOn = [{ machineClass: 'ubuntu-latest', recordHash: record.recordHash, run: { id: '2002', attempt: 1 } }]; rehash(repeated);
  const both = new Map([...runsFor(repeated), ['2002.1', ghRun(repeated, { head_sha: 'b'.repeat(40) }, { id: '2002', attempt: 1 })]]);
  assert.deepEqual(kit.provenanceProblems(repeated, both), [], 'a repeat may run at a later commit of main');
  both.set('2002.1', ghRun(repeated, { event: 'push' }, { id: '2002', attempt: 1 }));
  assert.ok(kit.provenanceProblems(repeated, both).some(p => /run 2002\.1 \(a listed repeat\): started by push/.test(p)));
  // fetchRuns reads each run once, by id and attempt, and a run GitHub does not have is a problem.
  const got = await kit.fetchRuns(repeated, { fetch: fakeFetch({ [runUrl(2001, 1)]: ghRun(repeated) }) });
  assert.deepEqual([...got.runs.keys()], ['2001.1']);
  assert.ok(got.problems.some(p => /run 2002\.1: GitHub answered HTTP 404/.test(p)));
  const broken = await kit.fetchRuns(record, { fetch: async () => { throw new Error('offline'); } });
  assert.ok(broken.problems.some(p => /cannot be read from GitHub \(offline\)/.test(p)), 'no network is a problem, never a pass');
  // The page builder applies it: a record whose run is not a dispatch from main builds no page.
  assert.throws(() => buildPage({ proofPath: REAL, record, termsPath: TERMS, runs: runsFor(record, { event: 'push' }) }), /the record is refused:[\s\S]*started by push/);
  assert.throws(() => buildPage({ proofPath: REAL, record, termsPath: TERMS }), /the record is refused:[\s\S]*GitHub runs were not read/, 'and none without the runs');
});

test('a committed receipt page must be byte for byte the page its record builds, and sit where a page may', async () => {
  const record = await fixtureRun();
  const html = buildPage({ proofPath: FIXTURE_PROOF, record, termsPath: TERMS });
  const dir = mkdtempSync(join(tmpdir(), 'claim-check-committed-page-'));
  try {
    const pagePath = join(dir, 'index.html');
    writeFileSync(pagePath, html);
    assert.deepEqual(page.committedPageProblems({ root: snapshot.dir, proofPath: join(snapshot.dir, FIXTURE_PROOF), record, pagePath, termsPath: TERMS }), []);
    writeFileSync(pagePath, html.replace('>Refuted</span>', '>Held</span>'));
    assert.ok(page.committedPageProblems({ root: snapshot.dir, proofPath: join(snapshot.dir, FIXTURE_PROOF), record, pagePath, termsPath: TERMS }).some(p => /not the page its record builds \(first difference on line \d+\)/.test(p)), 'a page that misstates the verdict');
    writeFileSync(pagePath, html);
    const forged = copy(record); forged.result.verdict = 'held'; rehash(forged);
    assert.ok(page.committedPageProblems({ root: snapshot.dir, proofPath: join(snapshot.dir, FIXTURE_PROOF), record: forged, pagePath, termsPath: TERMS }).some(p => /the record does not build a page/.test(p)), 'a record that builds no page');
    assert.deepEqual(page.committedPageProblems({ root: snapshot.dir, proofPath: join(snapshot.dir, FIXTURE_PROOF), record, pagePath: join(dir, 'missing.html'), termsPath: TERMS }), ['no committed page']);

    // Where a page may sit: site/claim-checks/<slug>/index.html, for a check with a committed record, alone.
    const root = join(dir, 'root');
    const put = (path, text = 'x\n') => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    mkdirSync(root);
    assert.deepEqual(kit.pageDirProblems(root), [], 'no pages, nothing to check');
    put('experiments/a-check/proof.json', JSON.stringify({ slug: 'a-check' }));
    put('site/claim-checks/a-check/index.html');
    assert.ok(kit.pageDirProblems(root).some(p => /a receipt page without a committed record/.test(p)));
    put('experiments/a-check/record.json');
    assert.deepEqual(kit.pageDirProblems(root), []);
    put('site/claim-checks/a-check/extra.html');
    assert.ok(kit.pageDirProblems(root).some(p => /holds index\.html and nothing else/.test(p)));
    rmSync(join(root, 'site/claim-checks/a-check/extra.html'));
    put('site/claim-checks/no-such-check/index.html');
    assert.ok(kit.pageDirProblems(root).some(p => /no-such-check: not the slug of a check/.test(p)));
    rmSync(join(root, 'site/claim-checks/no-such-check'), { recursive: true });
    put('site/claim-checks/fixture-stub/index.html');
    assert.ok(kit.pageDirProblems(root).some(p => /fixture-stub: not the slug of a check/.test(p)), 'the fixture page is never committed as a receipt');
    rmSync(join(root, 'site/claim-checks/fixture-stub'), { recursive: true });
    put('site/claim-checks/index.html');
    assert.ok(kit.pageDirProblems(root).some(p => /publishes only site\/claim-checks\/<slug>\/index\.html/.test(p)));
    assert.deepEqual(kit.pageDirProblems(), [], 'this checkout');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the record command checks a committed record, its GitHub run and its committed page, and refuses when any of them fails', async () => {
  const { dir, git, head } = runnerRepo('claim-check-record-command-');
  try {
    for (const rel of ['experiments/jsonrepair-fixes', 'site/data/claim-checks']) cpSync(rel, join(dir, rel), { recursive: true });
    git('add', '-A'); git('commit', '-q', '-m', 'the check');
    const commit = git('rev-parse', 'HEAD');
    assert.notEqual(commit, head);
    const proofPath = join(dir, REAL);
    const record = authoredRecord(REAL);
    record.commit.sha = commit; record.inputs[2].sha256 = kit.runnerSha256At(commit, dir); rehash(record);
    const file = join(dir, 'experiments/jsonrepair-fixes/record.json');
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    const offline = () => { throw new Error('offline'); };
    const command = (fetch, getTool = offline) => kit.recordCommand([file], { root: dir, fetch, getTool });
    assert.deepEqual(recordProblems(record, { proofPath, root: dir, counted: true }), []);
    assert.deepEqual(await command(fakeFetch({ [runUrl(2001, 1)]: ghRun(record) })), [], 'an honest record of a dispatch from main, with no page');
    assert.ok((await command(fakeFetch({}))).some(p => /run 2001\.1: GitHub answered HTTP 404/.test(p)), 'a run GitHub does not have');
    assert.ok((await command(fakeFetch({ [runUrl(2001, 1)]: ghRun(record, { head_branch: 'feat/x' }) }))).some(p => /on feat\/x, not main/.test(p)), 'a run off main');
    // A committed page is rebuilt from the record, with the pinned package fetched: offline here, so it cannot be.
    mkdirSync(join(dir, 'site/claim-checks/jsonrepair-fixes'), { recursive: true });
    writeFileSync(join(dir, 'site/claim-checks/jsonrepair-fixes/index.html'), '<p>Held</p>\n');
    assert.ok((await command(fakeFetch({ [runUrl(2001, 1)]: ghRun(record) }))).some(p => /site\/claim-checks\/jsonrepair-fixes\/index\.html: the pinned package cannot be fetched/.test(p)), 'a page is never passed unbuilt');
    // With a package folder that is not the pinned one, the page is refused by the licence gate and the binding.
    const fake = (proof, to) => { cpSync(FIXTURE_TOOL, to, { recursive: true }); };
    const problems = await command(fakeFetch({ [runUrl(2001, 1)]: ghRun(record) }), fake);
    assert.ok(problems.some(p => /index\.html: the record does not build a page: .*waiting on the lab owner's review/.test(p)), JSON.stringify(problems));
    const forged = copy(record); forged.result.verdict = 'refuted'; rehash(forged);
    writeFileSync(file, `${JSON.stringify(forged, null, 2)}\n`);
    assert.ok((await command(fakeFetch({ [runUrl(2001, 1)]: ghRun(record) }))).some(p => /result\/verdict/.test(p)), 'the record itself is checked first');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the check command, which the workflow runs on every pull request, refuses a receipt page that has no committed record', () => {
  const { dir } = runnerRepo('claim-check-check-command-');
  try {
    // Everything the command needs is in the runner files and the fixture.
    const check = () => spawnSync(process.execPath, ['scripts/claim-check.mjs', 'check', FIXTURE_PROOF], { cwd: dir, encoding: 'utf8' });
    const clean = check();
    assert.equal(clean.status, 0, clean.stderr);
    mkdirSync(join(dir, 'site/claim-checks/jsonrepair-fixes'), { recursive: true });
    writeFileSync(join(dir, 'site/claim-checks/jsonrepair-fixes/index.html'), '<p>Held</p>\n');
    const planted = check();
    assert.equal(planted.status, 1);
    assert.match(planted.stderr, /site\/claim-checks\/jsonrepair-fixes: not the slug of a check under experiments\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * What the run job's counted-run step does for a dispatched `check`: the step's own script, taken from the workflow's
 * run job (jobRuns: the job's steps, comments dropped), run by bash with `node` stubbed, so nothing is fetched or run.
 * Returns { status, ran }: ran is the runner command the step would start, or null when it starts none.
 */
function runJob(wf, check, ref = 'refs/heads/main') {
  const step = (jobRuns(wf, 'run') ?? []).find(r => r.includes('claim-check-run.mjs --reproduce'));
  assert.ok(step, 'the run job has a --reproduce step');
  const r = spawnSync('bash', ['-c', `node() { printf 'RAN %s\\n' "$*"; }\n${step}`], {
    encoding: 'utf8', env: { PATH: process.env.PATH, CHECK: check, GITHUB_REF: ref, RUNNER_TEMP: '/nonexistent', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1' },
  });
  const invocations = [...r.stdout.matchAll(/^RAN (.*)$/gm)].map(m => m[1]);
  return { status: r.status, invocations, ran: invocations.length === 1 ? invocations[0] : null, stderr: r.stderr.trim(), step };
}
function runJobOutcome(wf, check) { const { status, ran } = runJob(wf, check); return { status, ran }; }
/** The header comment of the workflow, as one line of words (so a re-wrap does not move what it says). */
const headerWords = wf => wf.split('\n').filter(l => l.startsWith('#')).map(l => l.replace(/^#\s*/, '')).join(' ').replace(/\s+/g, ' ');

test('the run job makes counted runs of real checks only: a dispatch of the fixture slug, or of no slug, starts nothing', () => {
  const wf = readFileSync('.github/workflows/claim-check.yml', 'utf8');
  assert.deepEqual(runJobOutcome(wf, 'jsonrepair-fixes'), { status: 0, ran: 'scripts/claim-check-run.mjs --reproduce jsonrepair-fixes --out /nonexistent/record.json --run-id 7 --run-attempt 1' });
  for (const check of ['fixture-stub', '', '../x', 'Jsonrepair-fixes', 'a b']) {
    assert.deepEqual(runJobOutcome(wf, check), { status: 2, ran: null }, JSON.stringify(check));
  }
  // The negative: without the fixture refusal, a main dispatch of the fixture would make a fixture record under the
  // counted run's artifact name.
  const open = wf.replace(/^ +fixture-stub\) .*\n/m, '');
  assert.notEqual(open, wf);
  assert.match(runJobOutcome(open, 'fixture-stub').ran ?? '', /--reproduce fixture-stub/);
  assert.match(headerWords(wf), /The counted run of one real check, or a repeat of it: the fixture slug is refused here/, 'the header says so');
});

/**
 * Why the image the pins job pulls by digest is not the one every pre-registration pins (empty when it is): the pins
 * job holds exactly one `docker pull <image>` step (jobRuns: its steps, comments dropped), and every proof's
 * runner.image is that image, byte for byte.
 */
function pinnedImageProblems(wf, proofs) {
  const pulls = (jobRuns(wf, 'pins') ?? []).flatMap(r => r.split('\n')).map(l => /^docker pull (\S+)$/.exec(l)?.[1]).filter(Boolean);
  if (pulls.length !== 1) return [`the pins job pulls ${pulls.length} images, not one`];
  return proofs.filter(({ proof }) => proof.runner.image !== pulls[0]).map(({ file, proof }) => `${file} pins ${proof.runner.image}, the workflow pulls ${pulls[0]}`);
}

test('the image the workflow pulls is the one every pre-registration pins: each experiments/*/proof.json and the fixture', () => {
  const wf = readFileSync('.github/workflows/claim-check.yml', 'utf8');
  const files = [FIXTURE_PROOF, ...readdirSync('experiments').map(d => `experiments/${d}/proof.json`).filter(f => existsSync(f))];
  const proofs = files.map(file => ({ file, proof: loadProof(file).proof }));
  assert.ok(proofs.some(p => p.file === REAL) && proofs.some(p => p.file === FIXTURE_PROOF), 'the real check and the fixture are among them');
  assert.deepEqual(pinnedImageProblems(wf, proofs), []);
  // The negative: one more pre-registration that pins another digest is refused, whichever it is.
  const other = { file: 'experiments/another/proof.json', proof: { ...proofs[0].proof, runner: { ...proofs[0].proof.runner, image: `node:22-slim@sha256:${'e'.repeat(64)}` } } };
  assert.deepEqual(pinnedImageProblems(wf, [...proofs, other]), [`experiments/another/proof.json pins node:22-slim@sha256:${'e'.repeat(64)}, the workflow pulls ${proofs[0].proof.runner.image}`]);
  const tagOnly = { ...other, proof: { ...other.proof, runner: { ...other.proof.runner, image: 'node:22-slim' } } };
  assert.equal(pinnedImageProblems(wf, [...proofs, tagOnly]).length, 1, 'a tag without the digest');
  // And a workflow that pulls another digest, or pulls twice, is refused against the proofs as they are.
  const pull = `docker pull ${proofs[0].proof.runner.image}`;
  assert.equal(pinnedImageProblems(wf.replace(pull, `docker pull node:22-slim@sha256:${'e'.repeat(64)}`), proofs).length, proofs.length);
  assert.match(pinnedImageProblems(wf.replace(`        run: ${pull}\n`, `        run: ${pull}\n      - name: again\n        run: docker pull node:22\n`), proofs)[0], /pulls 2 images, not one/);
  // The header says what this test checks.
  assert.match(wf, /# The job names its runner literally \(docs\/lab-bar\.md: no matrix expression in runs-on\)\. The image the pins job pulls\n# by digest is the one every pre-registration pins, each experiments\/\*\/proof\.json and the fixture's\n# \(scripts\/claim-check\.test\.mjs checks every one\)\./);
});

const REF_CHECK = `[ "$GITHUB_REF" = refs/heads/main ] || { echo 'the counted run is made from refs/heads/main only' >&2; exit 2; }`;

/**
 * Why the run job's step does not make its counted run from refs/heads/main only, case-exactly (empty when it does):
 * the job's expression `if:` compares without case, so the step's first command after `set -euo pipefail` is the exact
 * shell test REF_CHECK; and, run with node stubbed, the step starts nothing for a ref that differs from refs/heads/main
 * in any way, saying why before it looks at the slug.
 */
function mainRefProblems(wf) {
  const problems = [];
  const { step } = runJob(wf, 'jsonrepair-fixes');
  const lines = step.split('\n');
  if (lines[0] !== 'set -euo pipefail' || lines[1] !== REF_CHECK) problems.push(`the step does not open with the case-exact ref test: ${JSON.stringify(lines.slice(0, 2))}`);
  for (const ref of ['refs/heads/Main', 'refs/heads/MAIN', 'refs/heads/main-x', 'refs/heads/main/x', 'refs/heads/mainx', 'refs/tags/main', 'refs/pull/1/merge', '']) {
    const out = runJob(wf, 'jsonrepair-fixes', ref);
    if (out.status !== 2 || out.ran !== null || !/made from refs\/heads\/main only/.test(out.stderr)) problems.push(`ref ${JSON.stringify(ref)}: ${JSON.stringify({ status: out.status, ran: out.ran })}`);
    const first = runJob(wf, 'not a slug', ref);
    if (first.stderr !== 'the counted run is made from refs/heads/main only') problems.push(`ref ${JSON.stringify(ref)} with a bad slug: the ref is not checked first (${JSON.stringify(first.stderr)})`);
  }
  const ok = runJob(wf, 'jsonrepair-fixes', 'refs/heads/main');
  if (ok.invocations.length !== 1 || ok.status !== 0 || !/^scripts\/claim-check-run\.mjs --reproduce jsonrepair-fixes /.test(ok.ran ?? '')) problems.push('refs/heads/main does not make the run');
  return problems;
}

test('the counted run is made from refs/heads/main only, case-exactly: the expression if: and a shell test in the step', () => {
  const wf = readFileSync('.github/workflows/claim-check.yml', 'utf8');
  assert.deepEqual(mainRefProblems(wf), []);
  assert.deepEqual(workflowGateProblems(wf), [], 'the expression if: stays as well');
  const line = `          ${REF_CHECK}\n`;
  assert.equal(wf.split(line).length, 2, 'the test is in the workflow once');
  const negatives = [
    ['the line removed', s => s.replace(line, '')],
    ['the run duplicated', s => s.replace(/(          node scripts\/claim-check-run\.mjs --reproduce.*)/, '$1\n$1')],
    ['= widened to a glob', s => s.replace(line, `          [[ "$GITHUB_REF" == refs/heads/[Mm]ain* ]] || { echo 'the counted run is made from refs/heads/main only' >&2; exit 2; }\n`)],
    ['moved after the case', s => s.replace(line, '').replace('          esac\n', `          esac\n${line}`)],
  ];
  for (const [what, change] of negatives) {
    const changed = change(wf);
    assert.notEqual(changed, wf, what);
    assert.ok(mainRefProblems(changed).length > 0, what);
  }
  assert.match(headerWords(wf), /run: workflow_dispatch from main only: the job's if \(a GitHub expression, which compares without case\) and then, first in its step, a case-exact shell test that GITHUB_REF is refs\/heads\/main\./, 'the header says how');
});

test('the header\'s privilege claims hold: no repository secret, a read-only token not persisted, no commit, packages fetched and never run', () => {
  const wf = readFileSync('.github/workflows/claim-check.yml', 'utf8');
  const code = wf.split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(code, /\bsecrets\./, 'no repository secret is read');
  assert.match(code, /^permissions: \{\}$/m, 'nothing at workflow level');
  for (const job of ['pins', 'run']) {
    const lines = code.split('\n'), start = lines.indexOf(`  ${job}:`), end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
    const body = lines.slice(start + 1, end < 0 ? lines.length : end).join('\n');
    assert.match(body, /\n {4}permissions:\n {6}contents: read\n {4}\S/, `${job}: contents: read and nothing else`);
    const checkouts = body.split('actions/checkout@').length - 1;
    assert.equal(checkouts, 1, `${job}: one checkout`);
    assert.match(body, /actions\/checkout@[0-9a-f]{40} # v4\n {8}with:\n {10}persist-credentials: false/, `${job}: the checkout does not persist the token`);
  }
  for (const r of [...jobRuns(wf, 'pins'), ...jobRuns(wf, 'run')]) assert.doesNotMatch(r, /\bgit\s+(?:commit|push|tag)\b|gh\s+pr\b/, 'no step commits, pushes or opens a pull request');
  // The pins job fetches each real check's package and never runs it: --verify-tool imports nothing from the package
  // and starts no case, and npm pack runs no lifecycle script.

  assert.match(readFileSync('scripts/claim-check.mjs', 'utf8'), /'npm', \['pack', [^\]]*'--ignore-scripts'\]/, 'npm pack with --ignore-scripts');
  assert.match(headerWords(wf), /Two jobs, both on a GitHub-hosted ubuntu-latest runner\. Neither reads a repository secret; the automatic token is read-only \(contents: read\) and checkout does not persist it\./);
  // "The record step does nothing until an experiments/*/record.json exists": nullglob, and the command only for a
  // non-empty list. "The fixture record is kept ... when it exists" / "the job fails if it is missing": the upload modes.
  const record = jobRuns(wf, 'pins').find(r => r.includes('claim-check.mjs record'));
  assert.equal(record, ['set -euo pipefail', 'shopt -s nullglob', 'records=(experiments/*/record.json)', 'if [ "${#records[@]}" -gt 0 ]; then', 'node scripts/claim-check.mjs record "${records[@]}"', 'fi'].join('\n'));
  assert.match(code, /name: claim-check-fixture-record\n {10}if-no-files-found: ignore\n/);
  assert.match(code, /name: claim-check-record\n {10}if-no-files-found: error\n/);
});

/**
 * --reproduce of a real check, run as the CLI in a disposable repository holding the runner files and claim check 001,
 * with `npm` and `docker` on PATH replaced by two small stand-ins: the fake npm "packs" the tarball the test chose
 * into --pack-destination, and the fake docker marks that it was reached and stops (exit 3). Everything between, the
 * sha512 registry-integrity check, the unpacking and the file pin, is the runner's own code. `integrity` and
 * `toolSha256` re-pin the check's pre-registration in that repository (pin sidecar rewritten) before the commit.
 */
function reproduceWithTarball(prefix, { tarball, integrity, toolSha256, mode = '--reproduce', change = () => {}, stalePin = false }) {
  const { dir, git } = runnerRepo(prefix);
  const bin = join(dir, '.fake-bin'), mark = join(dir, '.docker-reached');
  try {
    for (const rel of ['experiments/jsonrepair-fixes', 'site/data/claim-checks']) cpSync(rel, join(dir, rel), { recursive: true });
    const proofFile = join(dir, REAL);
    const proof = JSON.parse(readFileSync(proofFile, 'utf8'));
    if (integrity) proof.tool.integrity = integrity;
    if (toolSha256) proof.tool.sha256 = toolSha256;
    change(proof);
    writeFileSync(proofFile, `${JSON.stringify(proof, null, 2)}\n`);
    writeFileSync(`${proofFile}.sha256`, `${sha(readFileSync(proofFile))}  proof.json\n`);
    if (stalePin) writeFileSync(proofFile, `${readFileSync(proofFile, 'utf8')} `);
    git('add', '-A'); git('commit', '-q', '-m', 'claim check 001, re-pinned for the test');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\ndest=""; prev=""\nfor a in "$@"; do [ "$prev" = "--pack-destination" ] && dest="$a"; prev="$a"; done\ncp "$CC_TEST_TARBALL" "$dest/jsonrepair-3.15.0.tgz"\n', { mode: 0o755 });
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho reached > "$CC_TEST_DOCKER_MARK"\nexit 3\n', { mode: 0o755 });
    const r = spawnSync(process.execPath, ['scripts/claim-check-run.mjs', mode, 'jsonrepair-fixes', '--run-id', '7', '--run-attempt', '1'], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CC_TEST_TARBALL: tarball, CC_TEST_DOCKER_MARK: mark, GITHUB_ACTIONS: '' },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, dockerReached: existsSync(mark) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('--reproduce refuses a package tarball whose sha512 is not the pinned registry integrity, and passes the one that is', () => {
  const work = mkdtempSync(join(tmpdir(), 'claim-check-tarball-'));
  try {
    // An npm-shaped tarball (one top folder, package/) of the fixture tool: the stand-in for a fetched package.
    cpSync(FIXTURE_TOOL, join(work, 'package'), { recursive: true });
    const good = join(work, 'good.tgz');
    execFileSync('tar', ['-czf', good, '-C', work, 'package'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const integrity = `sha512-${createHash('sha512').update(readFileSync(good)).digest('base64')}`;
    const toolSha256 = treeSha256(join(work, 'package'));
    // The tampered tarball: one byte of one file changed, packed the same way.
    writeFileSync(join(work, 'package', 'index.mjs'), `${readFileSync(join(work, 'package', 'index.mjs'), 'utf8')} `);
    const bad = join(work, 'bad.tgz');
    execFileSync('tar', ['-czf', bad, '-C', work, 'package'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    assert.notEqual(sha(readFileSync(bad)), sha(readFileSync(good)));

    const control = reproduceWithTarball('claim-check-tarball-good-', { tarball: good, integrity, toolSha256 });
    assert.equal(control.dockerReached, true, `the matching tarball passes the integrity check and the file pin and reaches the container: ${control.stderr}`);
    assert.match(control.stderr, /docker run failed \(3\)/);
    assert.doesNotMatch(control.stderr, /not the pinned package|not the pinned tool/);

    const wrongTree = reproduceWithTarball('claim-check-tree-wrong-', { tarball: good, integrity, toolSha256: '0'.repeat(64) });
    assert.match(wrongTree.stderr, /unpacked package is not the pinned tool/);
    assert.equal(wrongTree.dockerReached, false);

    const tampered = reproduceWithTarball('claim-check-tarball-bad-', { tarball: bad, integrity, toolSha256 });
    assert.equal(tampered.status, 1);
    assert.match(tampered.stderr, /claim-check: the tarball is not the pinned package \(sha512-/, 'refused by the sha512 registry integrity');
    assert.equal(tampered.dockerReached, false, 'refused before any case could run');

    // And claim check 001 as committed: the stand-in tarball is not jsonrepair 3.15.0, so its integrity refuses it.
    const real = reproduceWithTarball('claim-check-tarball-real-', { tarball: good });
    assert.match(real.stderr, /the tarball is not the pinned package/);
    assert.equal(real.dockerReached, false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('review: frozen inputs belong to the dispatched revision and canonical slug', async () => {
  const { dir, git, head } = runnerRepo('claim-check-history-');
  try {
    const proofPath = join(dir, FIXTURE_PROOF);
    const record = await fixtureRun({ commit: head });
    const proof = loadProof(proofPath).proof;
    proof.prediction += ' Before the run.';
    writeFileSync(proofPath, `${JSON.stringify(proof, null, 2)}\n`);
    writeFileSync(`${proofPath}.sha256`, `${sha(readFileSync(proofPath))}  proof.json\n`);
    record.inputs[1].sha256 = sha(readFileSync(proofPath)); rehash(record);
    assert.ok(recordProblems(record, { proofPath, root: dir }).some(p => /frozen input/.test(p)));
    git('add', '-A'); git('commit', '-q', '-m', 'registration revised');
    record.commit.sha = git('rev-parse', 'HEAD');
    assert.deepEqual(recordProblems(record, { proofPath, root: dir }), []);
    const alias = join(dir, 'experiments/alias/proof.json');
    mkdirSync(dirname(alias), { recursive: true });
    cpSync(proofPath, alias); cpSync(`${proofPath}.sha256`, `${alias}.sha256`);
    assert.ok(recordProblems(record, { proofPath: alias, root: dir }).some(p => /canonical slug/.test(p)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review: false registries and impossible class thresholds are refused', () => {
  const { dir } = runnerRepo('claim-check-preconditions-');
  try {
    const real = loadProof(REAL).proof;
    cpSync('experiments/jsonrepair-fixes', join(dir, 'experiments/jsonrepair-fixes'), { recursive: true });
    mkdirSync(dirname(join(dir, TERMS)), { recursive: true });
    for (const tools of [false, 0, '', null, [], {}]) {
      writeFileSync(join(dir, TERMS), JSON.stringify({ tools }));
      assert.ok(preregProblems(real, { file: REAL, root: dir, checkPin: false }).some(p => /has no reading/.test(p)), JSON.stringify(tools));
    }
    const proof = loadProof(FIXTURE_PROOF).proof;
    proof.thresholds.classHeldAtLeast = 4;
    assert.ok(preregProblems(proof, { file: FIXTURE_PROOF, checkPin: false }).some(p => /fewer cases/.test(p)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review: receipt entries must be readable regular files for their own slug', () => {
  const { dir } = runnerRepo('claim-check-receipts-');
  try {
    const folder = join(dir, 'site/claim-checks/a-check');
    mkdirSync(folder, { recursive: true });
    const check = join(dir, 'experiments/a-check'); mkdirSync(check, { recursive: true });
    writeFileSync(join(check, 'proof.json'), JSON.stringify({ slug: 'a-check' }));
    writeFileSync(join(check, 'record.json'), '{}');
    const receipt = join(folder, 'index.html');
    writeFileSync(receipt, 'receipt');
    assert.deepEqual(kit.pageDirProblems(dir), []);
    writeFileSync(join(check, 'proof.json'), JSON.stringify({ slug: 'another-check' }));
    assert.ok(kit.pageDirProblems(dir).some(p => /slug does not match/.test(p)));
    writeFileSync(join(check, 'proof.json'), JSON.stringify({ slug: 'a-check' }));
    rmSync(receipt); symlinkSync('missing', receipt);
    assert.ok(kit.pageDirProblems(dir).some(p => /regular non-symlink|unreadable/.test(p)));
    rmSync(receipt); mkdirSync(receipt);
    assert.ok(kit.pageDirProblems(dir).some(p => /regular non-symlink/.test(p)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review: original count spellings are screened before any external work', async () => {
  const { dir, git } = runnerRepo('claim-check-spelling-');
  try {
    for (const rel of ['experiments/jsonrepair-fixes', 'site/data/claim-checks']) cpSync(rel, join(dir, rel), { recursive: true });
    git('add', '-A'); git('commit', '-q', '-m', 'inputs');
    const record = authoredRecord(REAL); record.commit.sha = git('rev-parse', 'HEAD');
    const file = join(dir, 'experiments/jsonrepair-fixes/record.json');
    for (const spelling of ['1.0', '1e0']) {
      writeFileSync(file, JSON.stringify(record).replace('"version":1', `"version":${spelling}`));
      let calls = 0;
      const problems = await kit.recordCommand([file], { root: dir, fetch: () => { calls++; throw Error('external'); } });
      assert.equal(calls, 0);
      assert.ok(problems.some(p => /whole|spelling|fraction|exponent/.test(p)), problems.join('\n'));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review: workflow paths cover runner and publication dependencies', () => {
  const wf = readFileSync('.github/workflows/claim-check.yml', 'utf8');
  const paths = wf.split('    paths:\n')[1].split('  workflow_dispatch:')[0].split('\n').map(l => /^      - '([^']+)'$/.exec(l)?.[1]).filter(Boolean);
  const matches = (file, glob) => new RegExp(`^${glob.replace(/[.]/g, '\\.').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*')}$`).test(file);
  for (const file of [...RUNNER_FILES, 'scripts/provider-terms.mjs', 'scripts/leak-gate.mjs', 'scripts/html-named-references.json']) assert.ok(paths.some(glob => matches(file, glob)), file);
});

test('review: unread licence classifications remain pending', () => {
  const entry = Object.values(JSON.parse(readFileSync(TERMS, 'utf8')).tools).find(e => e.readBy === 'agent-second-hand');
  assert.equal(entry.benchmarking, 'unknown');
  assert.equal(entry.nameUse, 'unclear');
  assert.match(entry.selection.rule1Terms, /^pending/);
});

test('review: reproduction commands retain the revision and expected hash', async () => {
  const record = await fixtureRun();
  const lines = page.rerunLines('fixture-stub', record);
  assert.ok(lines.includes(`git switch --detach ${record.commit.sha}`));
  assert.ok(lines.some(line => line.includes(record.recordHash)));
});

test('review: disposable git helpers ignore inherited repository selection', () => {
  const { dir, git, head } = runnerRepo('claim-check-environment-');
  const saved = { ...process.env };
  try {
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) process.env[key] = join(dir, 'wrong');
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('rev-parse', '--show-toplevel'), realpathSync(dir));
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('review: verification CLI checks registration, identity, claim, pin and entry without executing package code', () => {
  const work = mkdtempSync(join(tmpdir(), 'claim-check-verify-cli-'));
  try {
    const real = loadProof(REAL).proof;
    const pkg = join(work, 'package'); mkdirSync(pkg);
    const mark = join(work, 'entered');
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: real.tool.package, version: real.tool.version, type: 'module' }));
    writeFileSync(join(pkg, 'index.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(mark)}, 'entered'); export const jsonrepair = x => x;`);
    writeFileSync(join(pkg, 'README.md'), real.claim.source.quote);
    writeFileSync(join(pkg, 'LICENSE.md'), 'Permission to use and distribute this test package.');
    mkdirSync(join(pkg, 'folder.mjs'));
    const tarball = join(work, 'tool.tgz');
    execFileSync('tar', ['-czf', tarball, '-C', work, 'package'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const integrity = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`;
    const toolSha256 = treeSha256(pkg);
    const base = proof => {
      proof.tool.entry = 'index.mjs';
      proof.claim.source.file = 'README.md';
      proof.claim.source.sha256 = sha(readFileSync(join(pkg, 'README.md')));
      proof.tool.termsRef = Object.entries(JSON.parse(readFileSync(TERMS, 'utf8')).tools).find(([, entry]) => entry.readBy === 'agent-second-hand')[0];
    };
    const run = (change = () => {}, extra = {}) => reproduceWithTarball('claim-check-verification-', { tarball, integrity, toolSha256, mode: '--verify-tool', change: proof => { base(proof); change(proof); }, ...extra });
    const control = run();
    assert.equal(control.status, 0, control.stderr);
    for (const [change, reason] of [
      [p => { p.tool.version = '0.0.0'; }, /the tool is/],
      [p => { p.claim.source.sha256 = '0'.repeat(64); }, /source file is not the pinned/],
      [p => { p.tool.sha256 = '0'.repeat(64); }, /not the pinned tool/],
      [p => { p.tool.entry = 'missing.mjs'; }, /entry file is missing/],
      [p => { p.tool.entry = 'folder.mjs'; }, /regular file/],
    ]) {
      const result = run(change);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, reason);
      assert.equal(result.dockerReached, false);
      assert.equal(existsSync(mark), false, 'verification must never enter package code');
    }
    const stale = run(() => {}, { stalePin: true });
    assert.equal(stale.status, 1); assert.match(stale.stderr, /pre-registration is refused.*pin/s);
    assert.equal(existsSync(mark), false);
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test('review: merge date, unavailable history and fresh amendments bound pin replacement', () => {
  const { dir, git } = runnerRepo('claim-check-merge-freeze-');
  try {
    git('branch', '-M', 'main');
    const put = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
    git('switch', '-c', 'registration');
    put('experiments/a-check/proof.json', '{}'); put('experiments/a-check/proof.json.sha256', 'pin');
    const dated = (args, day) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, env: { ...gitEnv(), GIT_AUTHOR_DATE: day, GIT_COMMITTER_DATE: day }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    git('add', '-A'); dated(['commit', '-qm', 'development'], '2026-12-01T10:00:00Z');
    git('switch', 'main'); dated(['merge', '--no-ff', 'registration', '-m', 'merge registration'], '2026-12-10T10:00:00Z');
    const base = git('rev-parse', 'HEAD');
    assert.equal(kit.freezeDayOf('experiments/a-check', base, dir), '2026-12-10');
    const amendment = 'experiments/a-check/amendments/2026-12-11-fix.md';
    put(amendment, amendmentText({ slug: 'a-check', day: '2026-12-11' }));
    const file = join(dir, 'experiments/a-check/proof.json');
    assert.equal(kit.pinRefusal(file, join(dir, amendment)), null);
    git('add', '-A'); git('commit', '-qm', 'merged amendment');
    assert.match(kit.pinRefusal(file, join(dir, amendment)), /fresh/);
    put('experiments/a-check/amendments/2026-12-12-next.md', amendmentText({ slug: 'a-check', day: '2026-12-12' }));
    writeFileSync(join(dir, '.git/shallow'), `${git('rev-parse', 'HEAD')}\n`);
    assert.ok(kit.frozenProblems('HEAD', { root: dir }).some(p => /history cannot be established/.test(p)));
    assert.match(kit.pinRefusal(file, join(dir, 'experiments/a-check/amendments/2026-12-12-next.md')), /history cannot be established/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review: page CLI refuses invalid local inputs before fetch or package work', () => {
  const { dir } = runnerRepo('claim-check-page-cli-');
  try {
    for (const rel of ['scripts/claim-check-page.mjs', 'scripts/provider-terms.mjs', 'scripts/leak-gate.mjs', 'scripts/html-named-references.json', 'experiments/jsonrepair-fixes', 'site/data/claim-checks']) cpSync(rel, join(dir, rel), { recursive: true });
    const hook = join(dir, 'no-external.mjs');
    writeFileSync(hook, "globalThis.fetch = () => { throw new Error('EXTERNAL WORK REACHED'); };\n");
    const record = authoredRecord(REAL); record.result.cases = 0;
    writeFileSync(join(dir, 'record.json'), JSON.stringify(record));
    const result = spawnSync(process.execPath, ['--import', hook, 'scripts/claim-check-page.mjs', '--proof', REAL, '--record', 'record.json', '--out', 'receipt.html'], { cwd: dir, encoding: 'utf8', env: gitEnv() });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /local inputs refused/);
    assert.doesNotMatch(result.stderr, /EXTERNAL WORK REACHED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review: a completed differing reproduction succeeds and retains its comparison', async () => {
  const { dir, head } = runnerRepo('claim-check-different-');
  try {
    const record = await fixtureRun({ commit: head });
    const output = join(dir, 'measured.json'); writeFileSync(output, JSON.stringify(record));
    writeFileSync(join(dir, FIXTURE, 'record.json'), JSON.stringify({ recordHash: '0'.repeat(64) }));
    const bin = join(dir, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nfor a in "$@"; do\n case "$a" in *:/out) cp "$MEASUREMENT" "${a%:/out}/record.json" ;; esac\ndone\n', { mode: 0o755 });
    const result = spawnSync(process.execPath, ['scripts/claim-check-run.mjs', '--reproduce', 'fixture-stub'], { cwd: dir, encoding: 'utf8', env: { ...gitEnv(), PATH: `${bin}:${process.env.PATH}`, MEASUREMENT: output, GITHUB_ACTIONS: '' } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /DIFFERENT from the committed record/);
    assert.match(result.stdout, new RegExp(record.recordHash));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review: record command accepts the complete receipt then rejects a receipt-only verdict change', async () => {
  const { dir, git } = runnerRepo('claim-check-accepted-receipt-');
  const tool = licencedTool('claim-check-accepted-tool-');
  try {
    for (const rel of ['experiments/jsonrepair-fixes', 'site/data/claim-checks']) cpSync(rel, join(dir, rel), { recursive: true });
    const proofPath = join(dir, REAL);
    writeFileSync(proofPath, `${JSON.stringify(tool.proof, null, 2)}\n`);
    writeFileSync(`${proofPath}.sha256`, `${sha(readFileSync(proofPath))}  proof.json\n`);
    tool.terms.tools.jsonrepair = { ...tool.entry, readBy: 'human', founderReview: { required: false } };
    writeFileSync(join(dir, TERMS), JSON.stringify(tool.terms));
    git('add', '-A'); git('commit', '-qm', 'accepted inputs');
    const record = authoredRecord(REAL);
    record.commit.sha = git('rev-parse', 'HEAD'); record.inputs[1].sha256 = sha(readFileSync(proofPath)); record.inputs[3].sha256 = tool.proof.tool.sha256; rehash(record);
    const file = join(dirname(proofPath), 'record.json'); writeFileSync(file, JSON.stringify(record));
    const receipt = join(dir, kit.pagePathOf(tool.proof.slug)); mkdirSync(dirname(receipt), { recursive: true });
    const html = buildPage({ proofPath, root: dir, record, termsPath: join(dir, TERMS), runs: runsFor(record), toolDir: tool.dir });
    writeFileSync(receipt, html);
    const command = () => kit.recordCommand([file], { root: dir, fetch: fakeFetch({ [runUrl(2001, 1)]: ghRun(record) }), getTool: (proof, to) => cpSync(tool.dir, to, { recursive: true }) });
    assert.deepEqual(await command(), []);
    const changed = html.replace('>Held</span>', '>Refuted</span>'); assert.notEqual(changed, html);
    writeFileSync(receipt, changed);
    assert.ok((await command()).some(p => /not the page its record builds \(first difference/.test(p)));
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(tool.dir, { recursive: true, force: true }); }
});
