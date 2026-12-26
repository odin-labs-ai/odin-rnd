import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants as fsConstants, cpSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  analyse, checkPins, compareRecipe, groupByArm, loadRuns, recipeFields, selfConsistency, sha256Hex, summaryTable,
  transcriptProblems, validityProblems,
} from './analyse.mjs';
// Namespace imports for the checks erratum-02 added: a missing export is then one failing test, not a link error
// that takes the whole file down with it.
import * as analyseModule from './analyse.mjs';
import * as runModule from './run.mjs';
import { parseDemo as vendoredParseDemo } from './vendor/parse-demo.mjs';
// Read-only import of the live, frozen scripts/transcript.mjs, to prove the vendored copy has not drifted from it.
// This never edits or re-exports from transcript.mjs; it only reads parseDemo's own exported behaviour.
import { parseDemo as liveParseDemo } from '../../scripts/transcript.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const sha256 = s => createHash('sha256').update(s).digest('hex');

const BASELINE_RECIPES = [
  { id: 'module-layering', passed: true, cleanScore: 100, driftScore: 60, violation: 'domain-cannot-import-app', processExitCode: 0 },
  { id: 'python-module-layering', passed: true, cleanScore: 100, driftScore: 60, violation: 'domain-cannot-import-api', processExitCode: 0 },
  { id: 'configuration-allowlist', passed: true, cleanScore: 100, driftScore: 60, violation: 'no-feature-beyond-the-day-one-trio', processExitCode: 0 },
];

const INTEGRITY = { '0.3.1': 'sha512-test-baseline-integrity', '0.6.4': 'sha512-test-candidate-integrity' };
const PREREG = {
  experiment: { id: 'EXP 030' },
  sha256: 'test-prereg-sha',
  baseline: { recipes: BASELINE_RECIPES },
  arms: [
    { label: 'baseline', engine: 'bce-engine', version: '0.3.1', integrity: INTEGRITY['0.3.1'] },
    { label: 'candidate', engine: 'bce-engine', version: '0.6.4', integrity: INTEGRITY['0.6.4'] },
  ],
  reps: { count: 3 },
};

/** A real bce-cli-shaped transcript that the vendored parseDemo re-derives into exactly `recipe`'s own fields:
 * the GREEN line present iff cleanScore isn't null, the RED line present iff driftScore isn't null (independently
 * -- a format break can lose either line on its own), and the "discriminates" line present iff passed is true.
 * This keeps every test fixture self-consistent under the new transcript-integrity control, including the
 * tampered ones: a fixture that overrides passed/cleanScore/driftScore/violation gets a transcript that actually
 * reads back as that override, not the untouched baseline's transcript with new numbers stapled onto old text. */
function transcriptFor(recipe) {
  const lines = [];
  if (recipe.cleanScore !== null) lines.push(`GREEN conformant: score ${recipe.cleanScore}, exit 0`);
  if (recipe.driftScore !== null) lines.push(`RED drift: score ${recipe.driftScore}, would exit 1, violation ${recipe.violation ?? 'x'}`);
  if (recipe.passed) lines.push(`bce demo: ${recipe.id} discriminates GREEN from RED`);
  return lines.length ? lines.join('\n') + '\n' : 'not a bce transcript at all\n';
}

/** One run.mjs-shaped job record. `overrides` maps recipe id -> partial field overrides applied on top of the
 * matching baseline row (or the literal string 'OMIT' to drop that recipe from this job entirely, simulating a
 * rep that is missing a recipe). Every recipe gets a transcript/transcriptSha256 built from its own final
 * fields, so the new transcript-integrity control never itself flags a fixture that is otherwise untouched. */
function recipeRecord(r) {
  const transcript = transcriptFor(r);
  return { ...r, durationMs: 1, transcript, transcriptSha256: sha256(transcript) };
}

function job(engine, rep, overrides = {}) {
  return {
    schemaVersion: 1, experiment: 'EXP 030', engine, rep, node: 'v22.23.5', platform: 'linux',
    package: { name: 'bce-engine', version: engine, registryIntegrity: INTEGRITY[engine], expectedIntegrity: INTEGRITY[engine] },
    recipes: BASELINE_RECIPES.filter(base => overrides[base.id] !== 'OMIT').map(base => recipeRecord({ ...base, ...(overrides[base.id] && overrides[base.id] !== 'OMIT' ? overrides[base.id] : {}) })),
  };
}

/** 3 reps for each of the two frozen arms, every rep identical to the published baseline (the fully untouched
 * fixture). `baselineOverrides`/`candidateOverrides` apply the same tamper to every rep of that arm, so the
 * tampered fixture stays self-consistent (3 agreeing reps) and only differs from baseline on the comparison. */
function sixJobs({ baselineOverrides = {}, candidateOverrides = {} } = {}) {
  return [
    job('0.3.1', 1, baselineOverrides), job('0.3.1', 2, baselineOverrides), job('0.3.1', 3, baselineOverrides),
    job('0.6.4', 1, candidateOverrides), job('0.6.4', 2, candidateOverrides), job('0.6.4', 3, candidateOverrides),
  ];
}

test('the untouched fixture: every field of every recipe, every rep, matches baseline -- SAME', () => {
  const result = analyse(sixJobs(), PREREG);
  assert.equal(result.verdict, 'SAME');
  for (const id of ['module-layering', 'python-module-layering', 'configuration-allowlist']) {
    assert.equal(result.perRecipe[id].comparison.primaryChanged, false);
    assert.equal(result.perRecipe[id].comparison.secondaryChanged, false);
  }
});

test('erratum-shape discriminating test: a one-field tamper flips the verdict, matched field by field -- drift 60 -> 59 is SCORE-CHANGED, passed true -> false is VERDICT-CHANGED', () => {
  const scoreChanged = analyse(sixJobs({ candidateOverrides: { 'module-layering': { driftScore: 59 } } }), PREREG);
  assert.equal(scoreChanged.verdict, 'SCORE-CHANGED');
  assert.equal(scoreChanged.perRecipe['module-layering'].comparison.secondaryChanged, true);
  assert.equal(scoreChanged.perRecipe['module-layering'].comparison.primaryChanged, false);
  // The other two recipes are untouched and must not be swept into the same verdict's reasoning.
  assert.equal(scoreChanged.perRecipe['python-module-layering'].comparison.secondaryChanged, false);

  const verdictChanged = analyse(sixJobs({ candidateOverrides: { 'python-module-layering': { passed: false } } }), PREREG);
  assert.equal(verdictChanged.verdict, 'VERDICT-CHANGED');
  assert.equal(verdictChanged.perRecipe['python-module-layering'].comparison.primaryChanged, true);
  assert.equal(verdictChanged.perRecipe['python-module-layering'].comparison.format, false);
});

test('mutant M1 (violation added to the decisive fields): a candidate differing only in its violation string is still SAME', () => {
  const result = analyse(sixJobs({ candidateOverrides: { 'module-layering': { violation: 'a-different-violation-id' } } }), PREREG);
  assert.equal(result.verdict, 'SAME');
  assert.equal(result.perRecipe['module-layering'].comparison.primaryChanged, false);
  assert.equal(result.perRecipe['module-layering'].comparison.secondaryChanged, false);
  assert.equal(result.perRecipe['module-layering'].candidate.violation, 'a-different-violation-id');
});

test('mutant M2 (format check must be OR, not AND): only driftScore unreadable, cleanScore still present, is still a FORMAT break', () => {
  const result = analyse(sixJobs({ candidateOverrides: { 'module-layering': { driftScore: null, violation: null, passed: false } } }), PREREG);
  assert.equal(result.verdict, 'VERDICT-CHANGED (FORMAT)');
  assert.equal(result.perRecipe['module-layering'].comparison.format, true);
  assert.equal(result.perRecipe['module-layering'].candidate.cleanScore, 100, 'cleanScore alone must still be readable in this fixture');
});

test('mutant M3 (secondaryChanged must be gated off once primaryChanged holds): a recipe that changes both passed and a secondary field is reported only under VERDICT-CHANGED', () => {
  const result = analyse(sixJobs({ candidateOverrides: { 'configuration-allowlist': { passed: false, driftScore: 59 } } }), PREREG);
  assert.equal(result.verdict, 'VERDICT-CHANGED');
  assert.equal(result.perRecipe['configuration-allowlist'].comparison.primaryChanged, true);
  assert.equal(result.perRecipe['configuration-allowlist'].comparison.secondaryChanged, false, 'secondaryChanged must stay false once primaryChanged is true, not double-report the same recipe');
});

test('mutants M4/M5 (a recipe missing from a rep must never be silently ignored): a baseline rep missing a recipe is INVALID-HARNESS, a candidate rep missing a recipe is UNSTABLE -- the frozen controls decide it, it is not refused as a malformed record (erratum-02 #5)', () => {
  const missingBaselineRecipe = [
    job('0.3.1', 1, { 'configuration-allowlist': 'OMIT' }), job('0.3.1', 2), job('0.3.1', 3),
    job('0.6.4', 1), job('0.6.4', 2), job('0.6.4', 3),
  ];
  const invalid = analyse(missingBaselineRecipe, PREREG);
  assert.equal(invalid.verdict, 'INVALID-HARNESS');
  assert.ok(invalid.reason.mismatches.some(m => m.rep === 1 && m.recipe === 'configuration-allowlist' && m.reason === 'missing from this rep'));

  const missingCandidateRecipe = [
    job('0.3.1', 1), job('0.3.1', 2), job('0.3.1', 3),
    job('0.6.4', 1), job('0.6.4', 2, { 'configuration-allowlist': 'OMIT' }), job('0.6.4', 3),
  ];
  const unstable = analyse(missingCandidateRecipe, PREREG);
  assert.equal(unstable.verdict, 'UNSTABLE');
  assert.ok(unstable.reason.disagreements.some(d => d.rep === 2 && d.recipe === 'configuration-allowlist'));

  // Missing from every candidate rep: no rep can supply it, so selfConsistency names it and the verdict is UNSTABLE.
  const missingEverywhere = [
    job('0.3.1', 1), job('0.3.1', 2), job('0.3.1', 3),
    ...[1, 2, 3].map(rep => job('0.6.4', rep, { 'configuration-allowlist': 'OMIT' })),
  ];
  assert.equal(analyse(missingEverywhere, PREREG).verdict, 'UNSTABLE');
});

test('INVALID-HARNESS: the baseline arm itself does not reproduce the published record, checked directly against it, not against its own other reps', () => {
  // Only rep 2 of the baseline arm is tampered; reps 1 and 3 agree with the baseline (and with each other). The
  // baseline arm is therefore "self-consistent" in a loose 2-of-3 sense, but validityProblems checks every single
  // rep against the published record directly, so the one bad rep is still caught.
  const jobs = [
    job('0.3.1', 1), job('0.3.1', 2, { 'module-layering': { driftScore: 61 } }), job('0.3.1', 3),
    job('0.6.4', 1), job('0.6.4', 2), job('0.6.4', 3),
  ];
  const result = analyse(jobs, PREREG);
  assert.equal(result.verdict, 'INVALID-HARNESS');
  assert.equal(result.reason.arm, '0.3.1');
  assert.equal(result.reason.mismatches.length, 1);
  assert.equal(result.reason.mismatches[0].rep, 2);
  assert.equal(result.reason.mismatches[0].recipe, 'module-layering');
});

test('UNSTABLE: the candidate arm disagrees with itself across reps, even though every rep happens to equal baseline on average', () => {
  const jobs = [
    job('0.3.1', 1), job('0.3.1', 2), job('0.3.1', 3),
    job('0.6.4', 1, { 'module-layering': { driftScore: 59 } }), job('0.6.4', 2, { 'module-layering': { driftScore: 61 } }), job('0.6.4', 3),
  ];
  const result = analyse(jobs, PREREG);
  assert.equal(result.verdict, 'UNSTABLE');
  assert.equal(result.reason.arm, '0.6.4');
  assert.ok(result.reason.disagreements.some(d => d.recipe === 'module-layering' && d.rep === 2));
});

test('precedence: INVALID-HARNESS outranks a candidate-arm change that would otherwise be VERDICT-CHANGED', () => {
  const jobs = [
    job('0.3.1', 1, { 'module-layering': { passed: false, driftScore: 10 } }), job('0.3.1', 2), job('0.3.1', 3),
    job('0.6.4', 1, { 'python-module-layering': { passed: false } }), job('0.6.4', 2, { 'python-module-layering': { passed: false } }), job('0.6.4', 3, { 'python-module-layering': { passed: false } }),
  ];
  const result = analyse(jobs, PREREG);
  assert.equal(result.verdict, 'INVALID-HARNESS', 'a broken baseline arm must win over a real-looking candidate delta');
});

test('precedence: UNSTABLE outranks VERDICT-CHANGED/SCORE-CHANGED/SAME when the baseline arm is valid', () => {
  const jobs = [
    job('0.3.1', 1), job('0.3.1', 2), job('0.3.1', 3),
    job('0.6.4', 1, { 'module-layering': { passed: false } }), job('0.6.4', 2), job('0.6.4', 3),
  ];
  const result = analyse(jobs, PREREG);
  assert.equal(result.verdict, 'UNSTABLE');
});

test('transcriptProblems: a hand-edited field that no longer matches its own committed transcript is refused, not silently trusted', () => {
  const good = job('0.6.4', 1);
  assert.deepEqual(transcriptProblems(good), []);
  const tamperedField = { ...good, recipes: good.recipes.map(r => r.id === 'module-layering' ? { ...r, driftScore: 59 } : r) };
  const problems = transcriptProblems(tamperedField);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /module-layering.*committed driftScore.*does not match what parseDemo derives/);
});

test('transcriptProblems: a transcript edited without updating its own transcriptSha256 is refused', () => {
  const good = job('0.6.4', 1);
  const tamperedTranscript = { ...good, recipes: good.recipes.map(r => r.id === 'module-layering' ? { ...r, transcript: r.transcript.replace('score 60', 'score 40') } : r) };
  const problems = transcriptProblems(tamperedTranscript);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /module-layering: transcript sha256 .* does not match committed transcriptSha256/);
});

test('analyse() refuses (throws) on any transcript tamper, rather than reaching a verdict from corrupted data', () => {
  const jobs = sixJobs();
  jobs[3] = { ...jobs[3], recipes: jobs[3].recipes.map(r => r.id === 'module-layering' ? { ...r, transcript: r.transcript.replace('score 100', 'score 40') } : r) };
  assert.throws(() => analyse(jobs, PREREG), /does not match its own transcripts/);
});

test('selfConsistency: 3 agreeing reps are consistent; a single differing rep is named by recipe and rep, never averaged away', () => {
  const agreeing = selfConsistency([job('0.6.4', 1), job('0.6.4', 2), job('0.6.4', 3)]);
  assert.equal(agreeing.consistent, true);
  assert.equal(agreeing.disagreements.length, 0);

  const disagreeing = selfConsistency([job('0.6.4', 1), job('0.6.4', 2, { 'configuration-allowlist': { driftScore: 59 } }), job('0.6.4', 3)]);
  assert.equal(disagreeing.consistent, false);
  assert.equal(disagreeing.disagreements.length, 1);
  assert.equal(disagreeing.disagreements[0].recipe, 'configuration-allowlist');
  assert.equal(disagreeing.disagreements[0].rep, 2);
});

test('groupByArm refuses an engine this record never froze as an arm', () => {
  assert.throws(() => groupByArm([job('0.9.9', 1)], PREREG), /not one of this record's frozen arms/);
});

test('groupByArm refuses a rep count other than the frozen reps.count, rather than silently analysing a partial run', () => {
  assert.throws(() => groupByArm([job('0.3.1', 1), job('0.3.1', 2), job('0.6.4', 1), job('0.6.4', 2), job('0.6.4', 3)], PREREG), /expected exactly 3/);
});

test('groupByArm refuses a duplicated rep number even when the job count is otherwise correct: 3 copies of rep 1 is not 3 independent reps', () => {
  const dup = [job('0.3.1', 1), job('0.3.1', 1), job('0.3.1', 1), job('0.6.4', 1), job('0.6.4', 2), job('0.6.4', 3)];
  assert.throws(() => groupByArm(dup, PREREG), /reps \[1,1,1\], expected exactly \{1,2,3\}/);
});

test('loadRuns finds every *.json file at any depth: a flat committed runs/ dir and a CI-style one-subfolder-per-job dir both work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'exp030-loadruns-'));
  try {
    writeFileSync(join(dir, 'flat.json'), JSON.stringify(job('0.3.1', 1)));
    mkdirSync(join(dir, 'engine-run-0.6.4-rep1'));
    writeFileSync(join(dir, 'engine-run-0.6.4-rep1', 'result.json'), JSON.stringify(job('0.6.4', 1)));
    const runs = loadRuns(dir);
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.map(r => r.engine).sort(), ['0.3.1', '0.6.4']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summaryTable names the overall verdict and every recipe row, with no exception swallowed for a missing candidate', () => {
  const result = analyse(sixJobs({ candidateOverrides: { 'module-layering': { passed: false } } }), PREREG);
  const table = summaryTable(result);
  assert.match(table, /VERDICT-CHANGED/);
  // Each recipe id must be the whole first cell of its own row: a substring match would let python-module-layering's
  // row satisfy module-layering's check, so deleting the module-layering row would go unnoticed.
  const ids = ['module-layering', 'python-module-layering', 'configuration-allowlist'];
  const hasRow = (text, id) => text.split('\n').some(line => line.split('|')[1]?.trim() === id && line.startsWith('| '));
  for (const id of ids) assert.ok(hasRow(table, id), `${id} has its own row`);
  // Mutation: delete each row on its own (by position, not by the id being checked); only that id's check fails.
  const lines = table.split('\n');
  const rowAt = lines.findIndex(line => line.startsWith('|---'));
  ids.forEach((id, i) => {
    const mutated = lines.filter((_, n) => n !== rowAt + 1 + i).join('\n');
    assert.equal(hasRow(mutated, id), false, `deleting ${id}'s row is caught`);
    for (const otherId of ids.filter(o => o !== id)) assert.ok(hasRow(mutated, otherId), `deleting ${id}'s row leaves ${otherId}'s`);
  });
});

test("checkPins: a preregistration or analyse.mjs edited without updating its own pin is caught, independently of the other", () => {
  const preregText = '{"a":1}';
  const pinnedPreregHash = sha256Hex(preregText);
  const analyseBytes = Buffer.from('export const x = 1;\n');
  const pinnedAnalyseHash = sha256Hex(analyseBytes);
  assert.deepEqual(checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash }), []);
  const editedPrereg = checkPins({ preregText: '{"a":2}', pinnedPreregHash, analyseBytes, pinnedAnalyseHash });
  assert.equal(editedPrereg.length, 1);
  assert.match(editedPrereg[0], /preregistration\.json .* no longer matches its own pin/);
  const editedAnalyse = checkPins({ preregText, pinnedPreregHash, analyseBytes: Buffer.from('export const x = 2;\n'), pinnedAnalyseHash });
  assert.equal(editedAnalyse.length, 1);
  assert.match(editedAnalyse[0], /analyse\.mjs .* no longer matches preregistration\.json#\/analysis\/sha256/);
  assert.equal(checkPins({ preregText: '{"a":2}', pinnedPreregHash, analyseBytes: Buffer.from('export const x = 2;\n'), pinnedAnalyseHash }).length, 2);
});

test('vendor/parse-demo.mjs has not drifted from the live scripts/transcript.mjs#parseDemo: identical output on every published baseline transcript', () => {
  const transcripts = {
    'module-layering': 'recipe module-layering [TypeScript/JavaScript · direct module graph] — Keep domain code below application code\nGREEN conformant: score 100, exit 0\nRED drift: score 60, would exit 1, violation domain-cannot-import-app\n  observed forbidden direct import module:packages/domain/order.ts -> module:packages/app/checkout.ts is present\n  evidence packages/domain/order.ts#L1\nbce demo: module-layering discriminates GREEN from RED\n',
    'python-module-layering': 'recipe python-module-layering [Python · structured direct graph] — Keep Python domain code below the API layer\nGREEN conformant: score 100, exit 0\nRED drift: score 60, would exit 1, violation domain-cannot-import-api\n  observed forbidden direct import module:src/service/domain/orders.py -> module:src/service/api.py is present\n  evidence src/service/domain/orders.py#L3\nbce demo: python-module-layering discriminates GREEN from RED\n',
    'configuration-allowlist': 'recipe configuration-allowlist [JSON/Markdown · real-source pattern pair] — Stop a governed manifest from silently widening\nGREEN conformant: score 100, exit 0\nRED drift: score 60, would exit 1, violation no-feature-beyond-the-day-one-trio\n  observed forbidden content pattern /^\\s*"(?!(?:core|reports|search)["/])[^"]+"\\s*,?\\s*$/ matched at config/feature-manifest.json#L10\n  evidence config/feature-manifest.json#L10\nbce demo: configuration-allowlist discriminates GREEN from RED\n',
  };
  for (const [id, transcript] of Object.entries(transcripts)) {
    assert.deepEqual(vendoredParseDemo(transcript, id, 0), liveParseDemo(transcript, id, 0), id);
  }
  // And on a transcript that matches nothing at all (the format-break case): both copies must agree it is a parse
  // failure, with the same null/false shape, not just agree on happy-path transcripts.
  const garbage = 'not a bce transcript at all\n';
  assert.deepEqual(vendoredParseDemo(garbage, 'module-layering', 1), liveParseDemo(garbage, 'module-layering', 1));
  // And on transcripts that each fail exactly one condition of `passed` (erratum-06 #1): a copy that lost that
  // condition would answer true where the live one answers false.
  const good = transcripts['module-layering'];
  const failing = [
    ['clean score below 100', good.replace('GREEN conformant: score 100', 'GREEN conformant: score 99'), 0],
    ['drift score 100', good.replace('RED drift: score 60', 'RED drift: score 100'), 0],
    ['non-zero exit status', good, 1],
    ['another recipe completed', good.replace('bce demo: module-layering', 'bce demo: python-module-layering'), 0],
    ['no completion line', good.replace(/^bce demo: .*\n/m, ''), 0],
    ['two clean lines', good.replace(/^GREEN .*\n/m, '$&$&'), 0],
    ['two drift lines', good.replace(/^RED .*\n/m, '$&$&'), 0],
    ['two completion lines', good.replace(/^bce demo: .*\n/m, '$&$&'), 0],
  ];
  assert.equal(vendoredParseDemo(good, 'module-layering', 0).passed, true);
  for (const [label, transcript, exitCode] of failing) {
    const live = liveParseDemo(transcript, 'module-layering', exitCode);
    assert.equal(live.passed, false, label);
    assert.deepEqual(vendoredParseDemo(transcript, 'module-layering', exitCode), live, label);
  }
});

test('the validity and self-consistency controls compare every field, violation included: one rep that differs only there is INVALID-HARNESS in the baseline arm and UNSTABLE in the candidate arm', () => {
  const other = { 'module-layering': { violation: 'a-different-violation-id' } };
  const baseline = sixJobs();
  baseline[1] = job('0.3.1', 2, other);
  assert.equal(analyse(baseline, PREREG).verdict, 'INVALID-HARNESS');
  const candidate = sixJobs();
  candidate[4] = job('0.6.4', 2, other);
  assert.equal(analyse(candidate, PREREG).verdict, 'UNSTABLE');
});

test('compareRecipe/validityProblems/selfConsistency are pure field comparisons: recipeFields ignores extra fields such as durationMs or transcript', () => {
  const withExtras = { id: 'module-layering', passed: true, cleanScore: 100, driftScore: 60, violation: 'domain-cannot-import-app', processExitCode: 0, durationMs: 303, transcript: 'whatever', transcriptSha256: 'whatever' };
  assert.deepEqual(recipeFields(withExtras), { passed: true, cleanScore: 100, driftScore: 60, violation: 'domain-cannot-import-app', processExitCode: 0 });
  assert.equal(validityProblems([{ rep: 1, recipes: [withExtras] }], [BASELINE_RECIPES[0]]).length, 0);
  assert.equal(compareRecipe(recipeFields(BASELINE_RECIPES[0]), recipeFields(withExtras)).primaryChanged, false);
});

// --- Subprocess-level coverage of main()'s own CLI wiring, not just the pure functions above. publish.yml's
// experiment-tests job runs this file but never execs analyse.mjs itself, so the pin check and --check path in
// main() had no test that could ever fail if they were wired wrong (removed, mis-ordered, or skipped). ---

test('CLI: --check on the real committed tree is green once a result has been committed (skipped before then, nothing to check yet)', { skip: !existsSync(join(HERE, 'results.json')) }, () => {
  const out = execFileSync(process.execPath, [join(HERE, 'analyse.mjs'), '--check'], { encoding: 'utf8' });
  assert.match(out, /recomputes exactly/);
});

test('CLI: a one-byte edit to analyse.mjs itself makes --check (and every other mode) refuse, via the real subprocess, not just the pure checkPins() function', () => {
  // A real (non-symlinked) directory; the symlinked invocation is its own test below (erratum-02.json #1).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'exp030-pin-cli-')));
  try {
    copyFileSync(join(HERE, 'preregistration.json'), join(dir, 'preregistration.json'));
    copyFileSync(join(HERE, 'preregistration.sha256'), join(dir, 'preregistration.sha256'));
    copyFileSync(join(HERE, 'analyse.mjs'), join(dir, 'analyse.mjs'));
    mkdirSync(join(dir, 'vendor'));
    copyFileSync(join(HERE, 'vendor', 'parse-demo.mjs'), join(dir, 'vendor', 'parse-demo.mjs'));
    // One byte changed, pin left alone: this is exactly the scenario checkPins() exists to catch, run here as a
    // real child process through main()'s own wiring.
    const original = readFileSync(join(dir, 'analyse.mjs'), 'utf8');
    writeFileSync(join(dir, 'analyse.mjs'), original + '\n// x\n');
    assert.throws(
      () => execFileSync(process.execPath, [join(dir, 'analyse.mjs'), '--check'], { encoding: 'utf8', stdio: 'pipe' }),
      e => e.status === 1 && /no longer matches preregistration\.json#\/analysis\/sha256/.test(e.stderr.toString()),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: a preregistration.json that no longer matches preregistration.sha256 makes --check and the default mode refuse, with nothing written', () => {
  const dir = experimentCopy('exp030-prereg-pin-', COMMITTED_COPY);
  try {
    // One newline: the parsed preregistration and the pin of analyse.mjs inside it are unchanged.
    writeFileSync(join(dir, 'preregistration.json'), readFileSync(join(dir, 'preregistration.json'), 'utf8') + '\n');
    writeFileSync(join(dir, 'results.json'), 'keep-me\n');
    for (const args of [['--check'], []]) {
      const res = spawnSync(process.execPath, [join(dir, 'analyse.mjs'), ...args], { encoding: 'utf8' });
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, /preregistration\.json \(sha256 [0-9a-f]{64}\) no longer matches its own pin/);
      assert.equal(readFileSync(join(dir, 'results.json'), 'utf8'), 'keep-me\n');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- erratum-02.json: tests for findings 1 to 6 of the review that prompted it. Each fails against the analyse.mjs
// / run.mjs committed before erratum-02 and passes after it, with these exceptions, each a guard rather than a
// discriminating test: the stdin-import test (it guards a regression the erratum's own first fix introduced; only
// its isEntryPoint() assertion fails before the erratum, because the function did not exist), the '#6 (CLI
// wiring)' test (the pre-erratum main() also read each record once; the test catches a main() that re-reads after
// verifying, which the erratum's provenance check would otherwise make possible), and the tests that check the
// erratum's own pins and the recoverability of the original preregistration bytes. Finding 7 corrects prose only
// (results-note.md, and how to read preregistration.json#/analysis/check), so no test asserts it. The
// 'mutants M4/M5' test above keeps the frozen expectations for a missing recipe: it guards that erratum-02 #5 left
// them unchanged and passes on both scripts.
// erratum-03.json's tests are the cases added to the two 'erratum-02 #6' --runs-dir/--out tests below and the
// 'erratum-03' test; each fails against the analyse.mjs committed with erratum-02 and passes after it. Its correction
// 2's tests were two 'erratum-03 #2' tests, of which the one about runs/ remains (erratum-05 replaced the one about
// the committed results.json); each failed against the analyse.mjs of correction 1 alone (head
// 9711a4f) and passes after it. The two erratum-03 pin tests (the erratum-02 -> erratum-03 chain, and recovering
// the preregistration erratum-02 pinned) are guards of the erratum's own pins, not discriminating tests.
// erratum-05.json removed the comparison of --out with the committed results.json, and with it the tests that only
// made a stat of that file fail (in erratum-03 #2); the cases whose outcome still matters (a hard link, another case of
// the name, the committed file moved onto --out) are kept under the new refusals. Its own tests are the 'erratum-05'
// ones; its evidence says which cases fail against the analyse.mjs before it and which are guards. ---

/** A real temporary directory holding a copy of this experiment (no symlink anywhere in its own path). */
function experimentCopy(prefix, files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  for (const rel of files) cpSync(join(HERE, rel), join(dir, rel), { recursive: true });
  return dir;
}

test('erratum-02 #1: analyse.mjs started through a symlinked path still runs main() -- a corrupted pin is refused (exit 1), never a silent exit 0', () => {
  const real = experimentCopy('exp030-symlink-analyse-', ['preregistration.json', 'preregistration.sha256', 'analyse.mjs', 'vendor']);
  const link = join(realpathSync(tmpdir()), `exp030-symlink-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(join(real, 'analyse.mjs'), readFileSync(join(real, 'analyse.mjs'), 'utf8') + '\n// x\n');
    symlinkSync(real, link, 'dir');
    assert.throws(
      () => execFileSync(process.execPath, [join(link, 'analyse.mjs'), '--check'], { encoding: 'utf8', stdio: 'pipe' }),
      e => e.status === 1 && /no longer matches preregistration\.json#\/analysis\/sha256/.test(e.stderr.toString()),
    );
  } finally {
    rmSync(link, { force: true });
    rmSync(real, { recursive: true, force: true });
  }
});

test('erratum-02 #1: run.mjs started through a symlinked path still runs main() -- missing arguments are refused, never a silent exit 0', () => {
  const real = experimentCopy('exp030-symlink-run-', ['preregistration.json', 'run.mjs', 'analyse.mjs', 'vendor']);
  const link = join(realpathSync(tmpdir()), `exp030-symlink-run-${process.pid}-${Date.now()}`);
  try {
    symlinkSync(real, link, 'dir');
    assert.throws(
      () => execFileSync(process.execPath, [join(link, 'run.mjs')], { encoding: 'utf8', stdio: 'pipe' }),
      e => e.status !== 0 && /Usage: run\.mjs --engine <version> --rep <n> --out <path>/.test(e.stderr.toString()),
    );
  } finally {
    rmSync(link, { force: true });
    rmSync(real, { recursive: true, force: true });
  }
});

/** A stand-in for dist/cli.js: `body` is the module's source; it receives `demo --recipe <id>` like the real one. */
function fakeCli(body) {
  const dir = mkdtempSync(join(tmpdir(), 'exp030-fakecli-'));
  writeFileSync(join(dir, 'cli.mjs'), body);
  return { cli: join(dir, 'cli.mjs'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('erratum-02 #2: run.mjs\'s runRecipe() records a normally exiting recipe, and throws when the recipe process is killed by a signal or times out', () => {
  const good = fakeCli("const id = process.argv[4]; console.log('GREEN conformant: score 100, exit 0'); console.log('RED drift: score 60, would exit 1, violation v'); console.log(`bce demo: ${id} discriminates GREEN from RED`);\n");
  const killed = fakeCli("process.kill(process.pid, 'SIGKILL');\n");
  const hangs = fakeCli('setTimeout(() => {}, 30_000);\n');
  try {
    assert.equal(typeof runModule.runRecipe, 'function', 'run.mjs must export runRecipe');
    const ok = runModule.runRecipe(good.cli, 'module-layering');
    assert.deepEqual(recipeFields(ok), { passed: true, cleanScore: 100, driftScore: 60, violation: 'v', processExitCode: 0 });
    assert.throws(() => runModule.runRecipe(killed.cli, 'module-layering'), /terminated by signal SIGKILL.*harness fault/);
    assert.throws(() => runModule.runRecipe(hangs.cli, 'module-layering', { timeoutMs: 300 }), /did not run to completion: ETIMEDOUT.*harness fault/);
  } finally {
    good.done(); killed.done(); hangs.done();
  }
});

test('runRecipe() records the exit status the process gave, and a conformant transcript with a failing exit does not pass', () => {
  const failsAfterwards = fakeCli("const id = process.argv[4]; console.log('GREEN conformant: score 100, exit 0'); console.log('RED drift: score 60, would exit 1, violation v'); console.log(`bce demo: ${id} discriminates GREEN from RED`); process.exitCode = 3;\n");
  try {
    assert.deepEqual(recipeFields(runModule.runRecipe(failsAfterwards.cli, 'module-layering')), { passed: false, cleanScore: 100, driftScore: 60, violation: 'v', processExitCode: 3 });
  } finally {
    failsAfterwards.done();
  }
});

test('amendment-01 (a stated limit, not a guard): an engine process that crashes with an ordinary failing exit gives the same recorded fields as an engine that no longer knows the recipe, so it is recorded and reaches the decision rule', () => {
  const clis = [
    fakeCli("import './no-such-module.mjs';\n"),
    fakeCli("throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });\n"),
    // What both pinned engines print, with exit 1, for a recipe they do not have.
    fakeCli("console.error(`::error::unknown demo recipe '${process.argv[4]}' (use 'bce demo --list')`); process.exitCode = 1;\n"),
  ];
  try {
    for (const { cli } of clis) {
      const record = runModule.runRecipe(cli, 'module-layering');
      assert.deepEqual(recipeFields(record), { passed: false, cleanScore: null, driftScore: null, violation: null, processExitCode: 1 });
      const replaced = (...indexes) => {
        const jobs = sixJobs();
        for (const i of indexes) jobs[i].recipes[0] = record;
        return analyse(jobs, PREREG).verdict;
      };
      assert.deepEqual([replaced(3, 4, 5), replaced(4), replaced(1)], ['VERDICT-CHANGED (FORMAT)', 'UNSTABLE', 'INVALID-HARNESS']);
    }
  } finally {
    for (const c of clis) c.done();
  }
});

test('erratum-02 #2: a record whose recipe has no integer exit status (a timeout or signal) is refused by analyse(), never read as VERDICT-CHANGED (FORMAT)', () => {
  const timedOut = { passed: false, cleanScore: null, driftScore: null, violation: null, processExitCode: null };
  const jobs = sixJobs({ candidateOverrides: { 'module-layering': timedOut, 'python-module-layering': timedOut, 'configuration-allowlist': timedOut } });
  assert.throws(() => analyse(jobs, PREREG), /processExitCode null is not an exit status a process can report/);
});

test('erratum-02 #2: a processExitCode no process can report (-1, 256), with passed edited to agree and transcripts untouched, is refused, never VERDICT-CHANGED', () => {
  for (const code of [-1, 256, 1.5]) {
    const jobs = sixJobs();
    for (const j of jobs.slice(3)) j.recipes[0] = { ...j.recipes[0], processExitCode: code, passed: false };
    assert.deepEqual(jobs.slice(3).flatMap(transcriptProblems), [], `the edit passes transcript integrity on its own (code ${code})`);
    assert.throws(() => analyse(jobs, PREREG), new RegExp(`module-layering: processExitCode ${code} is not an exit status a process can report`));
  }
  // 0..255 are real exit statuses: an edit to 1 still reaches the decision rule. Its binding to the counted run is
  // provenance.json's job (erratum-02 #6, #7), not this range check's.
  const one = sixJobs();
  for (const j of one.slice(3)) j.recipes[0] = { ...j.recipes[0], processExitCode: 1, passed: false };
  assert.equal(analyse(one, PREREG).verdict, 'VERDICT-CHANGED');
});

test('erratum-02 #3: the tarball check hashes the actual bytes (a fixed sha512 vector) and refuses bytes that do not match the pin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'exp030-tarball-'));
  try {
    const empty = join(dir, 'empty.tgz');
    writeFileSync(empty, '');
    // sha512 of zero bytes, base64 -- a published constant, not recomputed with the code under test.
    const emptySri = 'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==';
    assert.equal(typeof runModule.verifyTarball, 'function', 'run.mjs must export verifyTarball');
    assert.equal(runModule.verifyTarball(empty, emptySri), emptySri);
    assert.throws(() => runModule.verifyTarball(empty, INTEGRITY['0.6.4']), /not the frozen pin .* refusing to install or run it/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A stand-in `npm` for run.mjs's own main(): `view` reports STUB_INTEGRITY, `pack` writes STUB_TARBALL's bytes as
 * the tarball, `install` logs what it was asked to install and lays down a package whose dist/cli.js prints a
 * well-formed transcript. Every call is appended to STUB_LOG, so a test sees exactly what run.mjs installed. */
const STUB_NPM = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const [cmd, ...rest] = process.argv.slice(2);
const log = line => fs.appendFileSync(process.env.STUB_LOG, line + '\\n');
const valueFlags = new Set(['--prefix', '--registry', '--pack-destination']);
const positional = [], flags = {};
for (let i = 0; i < rest.length; i++) {
  if (valueFlags.has(rest[i])) flags[rest[i]] = rest[++i];
  else if (!rest[i].startsWith('--')) positional.push(rest[i]);
}
if (cmd === 'view') { log('view ' + positional[0]); process.stdout.write(process.env.STUB_INTEGRITY + '\\n'); }
else if (cmd === 'pack') {
  const filename = positional[0].replace('@', '-') + '.tgz';
  fs.copyFileSync(process.env.STUB_TARBALL, path.join(flags['--pack-destination'], filename));
  log('pack ' + positional[0]);
  process.stdout.write(JSON.stringify([{ filename }]));
} else if (cmd === 'install') {
  log('install ' + positional.join(' '));
  const pkg = path.join(flags['--prefix'], 'node_modules', 'bce-engine');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'bce-engine', version: process.env.STUB_VERSION }));
  fs.writeFileSync(path.join(pkg, 'dist', 'cli.js'), "const id = process.argv[4]; console.log('GREEN conformant: score 100, exit 0'); console.log('RED drift: score 60, would exit 1, violation v'); console.log('bce demo: ' + id + ' discriminates GREEN from RED');\\n");
} else { log('unexpected ' + process.argv.slice(2).join(' ')); process.exit(9); }
`;

test('erratum-02 #3: run.mjs installs the very tarball whose bytes it checked against the pin -- different bytes are refused before any install, and the record it writes passes analyse.mjs\'s own record checks', { skip: process.platform === 'win32' && 'POSIX stand-in npm' }, () => {
  const dir = experimentCopy('exp030-tarball-wiring-', ['preregistration.json', 'run.mjs', 'analyse.mjs', 'vendor']);
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'exp030-tarball-work-')));
  try {
    const pinnedBytes = 'stand-in tarball: the bytes the pin names\n';
    const pin = `sha512-${createHash('sha512').update(pinnedBytes).digest('base64')}`;
    const prereg = JSON.parse(readFileSync(join(dir, 'preregistration.json'), 'utf8'));
    prereg.arms.find(a => a.version === '0.6.4').integrity = pin;
    writeFileSync(join(dir, 'preregistration.json'), JSON.stringify(prereg, null, 2) + '\n');
    mkdirSync(join(work, 'bin'));
    writeFileSync(join(work, 'bin', 'npm'), STUB_NPM, { mode: 0o755 });
    writeFileSync(join(work, 'pinned.tgz'), pinnedBytes);
    writeFileSync(join(work, 'other.tgz'), 'stand-in tarball: any other bytes\n');
    const run = (tarball, tag) => {
      const out = join(work, `${tag}.json`), log = join(work, `${tag}.log`);
      writeFileSync(log, '');
      const env = { ...process.env, PATH: `${join(work, 'bin')}${delimiter}${process.env.PATH}`, RUNNER_TEMP: join(work, `tmp-${tag}`), STUB_LOG: log, STUB_TARBALL: join(work, tarball), STUB_INTEGRITY: pin, STUB_VERSION: '0.6.4' };
      let status = 0, stderr = '';
      try { execFileSync(process.execPath, [join(dir, 'run.mjs'), '--engine', '0.6.4', '--rep', '1', '--out', out], { encoding: 'utf8', stdio: 'pipe', env }); } catch (e) { status = e.status; stderr = e.stderr.toString(); }
      return { status, stderr, out, calls: readFileSync(log, 'utf8').trim().split('\n') };
    };

    // The registry reports the pin, but the tarball fetched holds other bytes: refused, nothing installed or written.
    const bad = run('other.tgz', 'bad');
    assert.notEqual(bad.status, 0, 'run.mjs must fail');
    assert.match(bad.stderr, /hashes to sha512-.*, not the frozen pin .* refusing to install or run it/);
    assert.equal(bad.calls.filter(c => c.startsWith('install')).length, 0, `nothing may be installed: ${bad.calls.join(' | ')}`);
    assert.equal(existsSync(bad.out), false, 'no record may be written');

    // The pinned bytes: installed as that tarball file, never re-resolved from the version spec.
    const good = run('pinned.tgz', 'good');
    assert.equal(good.status, 0, good.stderr);
    const installs = good.calls.filter(c => c.startsWith('install '));
    assert.equal(installs.length, 1, good.calls.join(' | '));
    const installed = installs[0].slice('install '.length);
    assert.notEqual(installed, 'bce-engine@0.6.4', 'the version spec would let npm fetch bytes nobody checked');
    assert.match(installed, /\.tgz$/);
    assert.equal(readFileSync(installed, 'utf8'), pinnedBytes, 'the file installed is the file whose bytes match the pin');
    const record = JSON.parse(readFileSync(good.out, 'utf8'));
    assert.deepEqual(record.package, { name: 'bce-engine', version: '0.6.4', registryIntegrity: pin, expectedIntegrity: pin, tarballIntegrity: pin });
    assert.equal(record.platform, process.platform);
    assert.equal(record.node, process.version);
    assert.deepEqual(record.recipes.map(r => r.id), ['module-layering', 'python-module-layering', 'configuration-allowlist']);
    // The written record is what analyse.mjs accepts (runner fields set to the frozen runner's, since this test
    // may run on another machine; the writer's own runner fields are checked just above).
    assert.deepEqual(analyseModule.recordProblems({ ...record, platform: 'linux', node: 'v22.23.5' }, prereg), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test('erratum-02 #4: baseline records relabelled as the candidate arm are refused -- the engine label alone is not arm identity', () => {
  const relabelled = [1, 2, 3].map(rep => ({ ...job('0.3.1', rep), engine: '0.6.4' }));
  const jobs = [job('0.3.1', 1), job('0.3.1', 2), job('0.3.1', 3), ...relabelled];
  assert.throws(() => analyse(jobs, PREREG), /0\.6\.4 rep 1: package\.version "0\.3\.1" contradicts the arm's frozen version "0\.6\.4"/);
  // Version relabelled too, but the integrity still names the other arm's bytes: still refused.
  const integrityOnly = sixJobs();
  integrityOnly[3] = { ...integrityOnly[3], package: { ...integrityOnly[3].package, registryIntegrity: INTEGRITY['0.3.1'] } };
  assert.throws(() => analyse(integrityOnly, PREREG), /package\.registryIntegrity .* is not the arm's frozen integrity/);
  // Each package field on its own: a different package name, or an expectedIntegrity naming the other arm.
  const name = sixJobs();
  name[3] = { ...name[3], package: { ...name[3].package, name: 'not-bce-engine' } };
  assert.throws(() => analyse(name, PREREG), /0\.6\.4 rep 1: package\.name "not-bce-engine" is not the arm's package "bce-engine"/);
  const expected = sixJobs();
  expected[3] = { ...expected[3], package: { ...expected[3].package, expectedIntegrity: INTEGRITY['0.3.1'] } };
  assert.throws(() => analyse(expected, PREREG), /0\.6\.4 rep 1: package\.expectedIntegrity .* is not the arm's frozen integrity/);
  // A tarballIntegrity (written by every run.mjs from erratum-02 on) is checked when present.
  const withTarball = () => sixJobs().map(j => ({ ...j, package: { ...j.package, tarballIntegrity: INTEGRITY[j.engine] } }));
  assert.equal(analyse(withTarball(), PREREG).verdict, 'SAME');
  const tarball = withTarball();
  tarball[0].package.tarballIntegrity = INTEGRITY['0.6.4'];
  assert.throws(() => analyse(tarball, PREREG), /package\.tarballIntegrity .* is not the arm's frozen integrity/);
});

test('erratum-02 #4: a record set where only some records carry tarballIntegrity is refused -- the counted run carries none, every later run.mjs writes it on all six', () => {
  const mixed = sixJobs().map(j => ({ ...j, package: { ...j.package, tarballIntegrity: INTEGRITY[j.engine] } }));
  delete mixed[5].package.tarballIntegrity;
  assert.throws(() => analyse(mixed, PREREG), /5 of 6 records carry package\.tarballIntegrity and the rest do not/);
});

test('erratum-02 #4: a record whose schemaVersion, platform or Node version contradicts the frozen runner (ubuntu-latest, Node 22) is refused', () => {
  for (const [field, value, message] of [
    ['schemaVersion', 2, /0\.6\.4 rep 1: record schemaVersion 2 is not the schema run\.mjs writes/],
    ['platform', 'darwin', /0\.6\.4 rep 1: record platform "darwin" is not the frozen runner's/],
    ['node', 'v20.11.0', /0\.6\.4 rep 1: record node "v20\.11\.0" is not the frozen runner's Node 22/],
    ['node', undefined, /0\.6\.4 rep 1: record node undefined is not the frozen runner's Node 22/],
  ]) {
    const jobs = sixJobs();
    jobs[3] = { ...jobs[3], [field]: value };
    assert.throws(() => analyse(jobs, PREREG), message, `${field}=${value}`);
  }
});

test('erratum-02 #5: a job repeating a frozen recipe (a contradictory, internally consistent second copy) or carrying an unexpected recipe id is refused, not resolved by first match', () => {
  const dup = sixJobs();
  dup[4] = { ...dup[4], recipes: [...dup[4].recipes, recipeRecord({ ...BASELINE_RECIPES[0], passed: false, driftScore: 100 })] };
  assert.deepEqual(transcriptProblems(dup[4]), [], 'the duplicate is internally consistent, so only the duplicate check can catch it');
  assert.throws(() => analyse(dup, PREREG), /0\.6\.4 rep 2: recipe "module-layering" appears 2 times/);

  const extra = sixJobs();
  extra[1] = { ...extra[1], recipes: [...extra[1].recipes, recipeRecord({ ...BASELINE_RECIPES[0], id: 'not-a-frozen-recipe' })] };
  assert.throws(() => analyse(extra, PREREG), /0\.3\.1 rep 2: unexpected recipe id "not-a-frozen-recipe"/);

  // No recipes array at all: refused by name (the pre-erratum analyse() refused it only by crashing on it).
  const none = sixJobs();
  delete none[3].recipes;
  assert.throws(() => analyse(none, PREREG), /0\.6\.4 rep 1: record has no recipes array/);
});

const COMMITTED_COPY = ['preregistration.json', 'preregistration.sha256', 'analyse.mjs', 'vendor', 'runs', 'results.json', 'provenance.json'];

test('erratum-02 #6: --check refuses a committed runs/ that is not byte-for-byte the counted run\'s artifacts (a later replication\'s equivalent record, or an extra file), and passes on the untouched copy', () => {
  const dir = experimentCopy('exp030-provenance-', COMMITTED_COPY);
  try {
    const check = () => execFileSync(process.execPath, [join(dir, 'analyse.mjs'), '--check'], { encoding: 'utf8', stdio: 'pipe' });
    assert.match(check(), /recomputes exactly/, 'the untouched copy is green, so a refusal below is the edit, not the copy');
    // An equivalent record from a later replication: every analysed field identical, only its timing differs.
    const file = join(dir, 'runs', '0.6.4-rep1.json');
    const original = readFileSync(file, 'utf8');
    const replication = JSON.parse(original);
    replication.startedAt = '2026-12-13T00:00:00.000Z';
    writeFileSync(file, JSON.stringify(replication, null, 2) + '\n');
    assert.throws(check, e => e.status === 1 && /runs\/0\.6\.4-rep1\.json .* is not the counted run's artifact bytes/.test(e.stderr.toString()));
    writeFileSync(file, original);
    writeFileSync(join(dir, 'runs', 'extra.json'), original);
    assert.throws(check, e => e.status === 1 && /runs\/extra\.json is not one of the counted run's records/.test(e.stderr.toString()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('erratum-02 #6: no argument spelling skips provenance on the committed runs/ -- a flag missing its value, an unknown flag, or --runs-dir naming the committed runs/ (directly, through "..", or through a symlinked alias) is refused; only another directory without --check (the CI job) is read without it', () => {
  const dir = experimentCopy('exp030-provenance-args-', COMMITTED_COPY);
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'exp030-ci-runs-')));
  try {
    const cli = (...args) => execFileSync(process.execPath, [join(dir, 'analyse.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' });
    const file = join(dir, 'runs', '0.6.4-rep1.json');
    const replication = JSON.parse(readFileSync(file, 'utf8'));
    replication.startedAt = '2026-12-13T00:00:00.000Z';
    writeFileSync(file, JSON.stringify(replication, null, 2) + '\n');
    const refusedBy = re => e => e.status === 1 && re.test(e.stderr.toString());
    const notCounted = /runs\/0\.6\.4-rep1\.json .* is not the counted run's artifact bytes/;
    const out = join(other, 'out.json');
    assert.throws(() => cli('--check', '--provenance'), refusedBy(/unexpected or repeated argument "--provenance"/));
    assert.throws(() => cli('--check', '--runs-dir'), refusedBy(/--runs-dir needs a value/));
    assert.throws(() => cli('--check', '--runs-dir', '--out', 'x'), refusedBy(/--runs-dir needs a value/));
    // The default mode reading the committed runs/, however the path is spelled. The '..' spelling is passed as a
    // literal string (path.join would normalise it away before the script ever saw it), and the symlinked alias is
    // a different path string that only a real-path comparison recognises as the committed runs/.
    assert.throws(() => cli('--runs-dir', join(dir, 'runs'), '--out', out), refusedBy(notCounted));
    assert.throws(() => cli('--runs-dir', `${dir}/runs/../runs`, '--out', out), refusedBy(notCounted));
    symlinkSync(join(dir, 'runs'), join(other, 'alias'), 'dir');
    assert.throws(() => cli('--runs-dir', join(other, 'alias'), '--out', out), refusedBy(notCounted));
    assert.equal(existsSync(out), false, 'nothing is written from unverified committed records');
    // A symlinked alias followed by '..': the kernel follows alias to the committed runs/ before applying '..', so
    // this reads the committed runs/, while a lexical normalisation of the same string names <other>/runs. That
    // lexical directory holds the pristine counted records, so a run that classified one directory and read the
    // other would pass provenance and write: the directory that is classified must be the directory that is read.
    cpSync(join(HERE, 'runs'), join(other, 'runs'), { recursive: true });
    assert.throws(() => cli('--runs-dir', `${other}/alias/../runs`, '--out', out), refusedBy(notCounted));
    assert.equal(existsSync(out), false, 'nothing is written from unverified committed records');
    // The committed runs/ under another case, on a case-insensitive volume (the macOS default): the same directory,
    // a different real-path string. Identity, not spelling, decides that it is the committed runs/.
    if (existsSync(join(dir, 'RUNS'))) {
      assert.throws(() => cli('--runs-dir', join(dir, 'RUNS'), '--out', out), refusedBy(notCounted));
      assert.equal(existsSync(out), false, 'nothing is written from unverified committed records');
    }
    // The committed runs/ through a firmlinked path (macOS: /System/Volumes/Data/<path> is the same directory as
    // <path>, under a different real-path string). Checked wherever that alias exists.
    const firm = `/System/Volumes/Data${join(dir, 'runs')}`;
    if (existsSync(firm) && realpathSync.native(firm) !== realpathSync.native(join(dir, 'runs'))) {
      assert.throws(() => cli('--runs-dir', firm, '--out', out), refusedBy(notCounted));
      assert.equal(existsSync(out), false, 'nothing is written from unverified committed records');
    }
    // The CI analyse job's shape: its own run's records in another directory, no --check, written elsewhere.
    rmSync(join(other, 'runs'), { recursive: true, force: true });
    cpSync(join(dir, 'runs'), join(other, 'runs'), { recursive: true });
    assert.match(cli('--runs-dir', join(other, 'runs'), '--out', out), /wrote/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test('erratum-02 #6: --check checks the committed results.json from the committed runs/ only -- with --out or --runs-dir naming a clean copy it is a usage error, never "results.json recomputes exactly" while the committed file is corrupt', () => {
  const dir = experimentCopy('exp030-check-args-', COMMITTED_COPY);
  const clean = realpathSync(mkdtempSync(join(tmpdir(), 'exp030-clean-copy-')));
  try {
    const cli = (...args) => execFileSync(process.execPath, [join(dir, 'analyse.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' });
    cpSync(join(dir, 'results.json'), join(clean, 'results.json'));
    cpSync(join(dir, 'runs'), join(clean, 'runs'), { recursive: true });
    const results = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8'));
    results.verdict = 'VERDICT-CHANGED';
    writeFileSync(join(dir, 'results.json'), JSON.stringify(results, null, 2) + '\n');
    const usage = e => e.status === 1 && /--check takes no other argument/.test(e.stderr.toString()) && !/recomputes exactly/.test(e.stdout.toString());
    assert.throws(() => cli('--check', '--out', join(clean, 'results.json')), usage);
    assert.throws(() => cli('--check', '--runs-dir', join(clean, 'runs')), usage);
    assert.throws(() => cli('--check', '--runs-dir', join(dir, 'runs')), usage);
    assert.throws(() => cli('--check'), e => e.status === 1 && /results\.json is not what the frozen analysis computes/.test(e.stderr.toString()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(clean, { recursive: true, force: true });
  }
});

test('erratum-02 #6: records read without provenance (another --runs-dir, no --check) may not be written over the committed results.json -- with --out absent, naming it, or reaching it through ".." or a symlink', () => {
  const dir = experimentCopy('exp030-no-overwrite-', COMMITTED_COPY);
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'exp030-replication-')));
  try {
    const cli = (...args) => execFileSync(process.execPath, [join(dir, 'analyse.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' });
    const committed = readFileSync(join(dir, 'results.json'), 'utf8');
    // A replication's records whose analysis differs from the counted result (a candidate recipe that now fails).
    cpSync(join(dir, 'runs'), join(other, 'runs'), { recursive: true });
    for (const rep of [1, 2, 3]) {
      const path = join(other, 'runs', `0.6.4-rep${rep}.json`);
      const record = JSON.parse(readFileSync(path, 'utf8'));
      const r = record.recipes[0];
      r.processExitCode = 1;
      Object.assign(r, vendoredParseDemo(r.transcript, r.id, 1));
      writeFileSync(path, JSON.stringify(record, null, 2) + '\n');
    }
    // Decided by the directory (this record's own), or by the file being there already: neither needs to recognise it.
    const refused = e => e.status === 1 && /refusing to write in this record's own directory/.test(e.stderr.toString());
    const exists = e => e.status === 1 && /cannot write .*\(EEXIST/.test(e.stderr.toString());
    assert.throws(() => cli('--runs-dir', join(other, 'runs')), refused);
    assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', join(dir, 'results.json')), refused);
    assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', `${dir}/runs/../results.json`), refused);
    symlinkSync(join(dir, 'results.json'), join(other, 'link.json'));
    assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', join(other, 'link.json')), exists);
    // A symlinked directory alias followed by '..': the kernel follows alias to the committed runs/ before applying
    // '..' and so reaches the committed results.json, while a lexical normalisation of the same string names
    // <other>/results.json. The path that is checked must be the path that is written.
    symlinkSync(join(dir, 'runs'), join(other, 'alias'), 'dir');
    assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', `${other}/alias/../results.json`), refused);
    // A hard link, and (on a case-insensitive volume) another case of the name: the same file under another path.
    linkSync(join(dir, 'results.json'), join(other, 'hard.json'));
    assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', join(other, 'hard.json')), exists);
    if (existsSync(join(dir, 'RESULTS.JSON'))) assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', join(dir, 'RESULTS.JSON')), refused);
    const firm = `/System/Volumes/Data${join(dir, 'results.json')}`;
    if (existsSync(firm) && realpathSync.native(firm) !== realpathSync.native(join(dir, 'results.json'))) assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', firm), refused);
    assert.equal(readFileSync(join(dir, 'results.json'), 'utf8'), committed, 'the committed results.json is untouched');
    // The same records written elsewhere: the CI shape, which computes their own verdict.
    assert.match(cli('--runs-dir', join(other, 'runs'), '--out', join(other, 'results.json')), /wrote/);
    assert.equal(JSON.parse(readFileSync(join(other, 'results.json'), 'utf8')).verdict, 'VERDICT-CHANGED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test('erratum-03: an --out with no existing directory, naming no file (".."), ending in a separator or naming a directory is refused and nothing is written', () => {
  const dir = experimentCopy('exp030-out-dir-', COMMITTED_COPY);
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'exp030-out-dir-other-')));
  try {
    const cli = (...args) => execFileSync(process.execPath, [join(dir, 'analyse.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' });
    cpSync(join(dir, 'runs'), join(other, 'runs'), { recursive: true });
    const noDir = e => e.status === 1 && /--out .* has no existing directory/.test(e.stderr.toString());
    assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', join(other, 'no-such-dir', 'results.json')), noDir);
    const noFile = e => e.status === 1 && /--out .* names no file/.test(e.stderr.toString());
    assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', `${other}/no-such-dir/..`), noFile);
    assert.equal(existsSync(join(other, 'no-such-dir')), false);
    // A trailing separator: basename() would drop it and name <other>/scratch.json, which the kernel would refuse
    // to open as 'scratch.json/'. It is refused, and the existing file is left untouched.
    writeFileSync(join(other, 'scratch.json'), 'keep\n');
    assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', `${other}/scratch.json/`), e => e.status === 1 && /ends in a path separator/.test(e.stderr.toString()));
    assert.equal(readFileSync(join(other, 'scratch.json'), 'utf8'), 'keep\n');
    // An existing directory: refused by name when the spelling names no file, else by the open.
    assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', `${other}/runs/..`), noFile);
    assert.throws(() => cli('--runs-dir', join(other, 'runs'), '--out', other), e => e.status === 1 && /cannot write .*\(EEXIST/.test(e.stderr.toString()));
    assert.throws(() => cli('--out', other), e => e.status === 1 && /cannot write .*\(EISDIR/.test(e.stderr.toString()));
    assert.deepEqual(readdirSync(other).sort(), ['runs', 'scratch.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test('erratum-02 #6: provenance.json is pinned by analyse.mjs -- a record edited together with its listed hash, or a manifest stripped of its run, artifact or results metadata, is refused', () => {
  assert.equal(analyseModule.PROVENANCE_SHA256, sha256Hex(readFileSync(join(HERE, 'provenance.json'))), 'the pin is the committed provenance.json');
  const dir = experimentCopy('exp030-provenance-pin-', COMMITTED_COPY);
  try {
    const check = () => execFileSync(process.execPath, [join(dir, 'analyse.mjs'), '--check'], { encoding: 'utf8', stdio: 'pipe' });
    const provPath = join(dir, 'provenance.json');
    const provOriginal = readFileSync(provPath, 'utf8');
    const refusedByPin = e => e.status === 1 && /provenance\.json \(sha256 [0-9a-f]{64}\) no longer matches its pin in analyse\.mjs/.test(e.stderr.toString());
    // Co-edit: the record and its listed hash move together, so the per-file comparison alone would pass.
    const file = join(dir, 'runs', '0.6.4-rep1.json');
    const replication = JSON.parse(readFileSync(file, 'utf8'));
    replication.startedAt = '2026-12-13T00:00:00.000Z';
    const replicationText = JSON.stringify(replication, null, 2) + '\n';
    writeFileSync(file, replicationText);
    const coEdited = JSON.parse(provOriginal);
    coEdited.records.find(r => r.file === '0.6.4-rep1.json').sha256 = sha256Hex(replicationText);
    writeFileSync(provPath, JSON.stringify(coEdited, null, 2) + '\n');
    assert.throws(check, refusedByPin);
    writeFileSync(file, readFileSync(join(HERE, 'runs', '0.6.4-rep1.json')));
    // Stripped of everything a reader re-checks against GitHub, record hashes kept.
    const stripped = JSON.parse(provOriginal);
    delete stripped.countedRun; delete stripped.results;
    for (const r of stripped.records) delete r.artifact;
    writeFileSync(provPath, JSON.stringify(stripped, null, 2) + '\n');
    assert.throws(check, refusedByPin);
    // The historical results hash is bound too.
    const results = JSON.parse(provOriginal);
    results.results.sha256 = '0'.repeat(64);
    writeFileSync(provPath, JSON.stringify(results, null, 2) + '\n');
    assert.throws(check, refusedByPin);
    writeFileSync(provPath, provOriginal);
    assert.match(check(), /recomputes exactly/, 'restored, the copy is green again');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('erratum-02 #6: the records analysed are the bytes provenance verified -- each file is read once, so a file replaced on disk after the check cannot be what is analysed, however it would be re-read', () => {
  assert.equal(typeof analyseModule.verifiedRuns, 'function', 'analyse.mjs must export verifiedRuns');
  const prov = JSON.parse(readFileSync(join(HERE, 'provenance.json'), 'utf8'));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'exp030-toctou-')));
  try {
    cpSync(join(HERE, 'runs'), join(dir, 'runs'), { recursive: true });
    const runsDir = join(dir, 'runs');
    const reads = new Map();
    // Each file's first read returns its committed bytes and then REPLACES the file on disk with an equivalent
    // record, so any second read -- through this reader or any other path to the file -- sees different bytes.
    const read = path => {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      const bytes = readFileSync(path);
      const swapped = JSON.parse(bytes.toString('utf8'));
      swapped.startedAt = '2026-12-13T00:00:00.000Z';
      writeFileSync(path, JSON.stringify(swapped, null, 2) + '\n');
      return bytes;
    };
    const { problems, runs } = analyseModule.verifiedRuns(runsDir, prov, read);
    assert.deepEqual(problems, []);
    assert.deepEqual([...reads.values()], [1, 1, 1, 1, 1, 1], 'each record is read exactly once');
    assert.deepEqual(runs, loadRuns(join(HERE, 'runs')), 'the analysed records are the verified bytes');
    assert.ok(loadRuns(runsDir).every(r => r.startedAt === '2026-12-13T00:00:00.000Z'), 'the files on disk did change after the check');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // And a tampered first read is refused with no runs returned.
  const tampered = path => { const r = JSON.parse(readFileSync(path, 'utf8')); r.startedAt = 'x'; return Buffer.from(JSON.stringify(r)); };
  const refused = analyseModule.verifiedRuns(join(HERE, 'runs'), prov, tampered);
  assert.equal(refused.runs.length, 0);
  assert.match(refused.problems.join('\n'), /is not the counted run's artifact bytes/);
});

test('erratum-02 #1: isEntryPoint refuses a path it cannot resolve instead of answering "not the entry point" (which would skip main() and exit 0)', () => {
  assert.equal(typeof analyseModule.isEntryPoint, 'function', 'analyse.mjs must export isEntryPoint');
  const missing = join(realpathSync(tmpdir()), `exp030-no-such-entry-${process.pid}-${Date.now()}.mjs`);
  assert.throws(() => analyseModule.isEntryPoint(new URL('./analyse.mjs', import.meta.url).href, missing), /cannot resolve .*refusing rather than skipping main\(\)/);
  assert.equal(analyseModule.isEntryPoint(new URL('./analyse.mjs', import.meta.url).href, fileURLToPath(import.meta.url)), false);
  assert.equal(analyseModule.isEntryPoint(new URL('./analyse.mjs', import.meta.url).href, join(HERE, 'analyse.mjs')), true);
  assert.equal(analyseModule.isEntryPoint(new URL('./analyse.mjs', import.meta.url).href, undefined), false);
});

test('erratum-02 #1 (regression guard for the fix itself): a script read from stdin can still import analyse.mjs and run.mjs -- argv[1] is then the stdin marker "-", not a path, and never this module', () => {
  // Not a finding of the review: the pre-erratum entry check never resolved argv[1], so the stdin import below works
  // with the pre-erratum scripts too (only the isEntryPoint() assertion fails there, because the function did not
  // exist). It guards the throw added for an unresolvable path from catching Node's stdin marker as well.
  assert.equal(analyseModule.isEntryPoint(new URL('./analyse.mjs', import.meta.url).href, '-'), false);
  const script = `const a = await import(${JSON.stringify(new URL('./analyse.mjs', import.meta.url).href)});\n`
    + `const r = await import(${JSON.stringify(new URL('./run.mjs', import.meta.url).href)});\n`
    + `console.log(process.argv[1], typeof a.analyse, typeof r.runRecipe);\n`;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-'], { input: script, encoding: 'utf8', stdio: 'pipe' });
  assert.equal(stdout.trim(), '- function function');
});

/** An --import preload for analyse.mjs's own main(): the first read of each record under STUB_RUNS returns its
 * committed bytes and then REPLACES the file on disk with a malformed record (schemaVersion 2), so main() succeeds
 * only if it analyses the bytes it verified and never reads a record a second time, by any path. */
const SWAP_AFTER_READ = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.readFileSync;
const runsDir = process.env.STUB_RUNS;
const reads = new Map();
fs.readFileSync = function (path, ...rest) {
  const bytes = original.call(this, path, ...rest);
  if (typeof path === 'string' && path.startsWith(runsDir) && path.endsWith('.json')) {
    reads.set(path, (reads.get(path) ?? 0) + 1);
    const swapped = JSON.parse(bytes.toString('utf8'));
    swapped.schemaVersion = 2;
    fs.writeFileSync(path, JSON.stringify(swapped, null, 2) + '\\n');
  }
  return bytes;
};
syncBuiltinESMExports();
process.on('exit', () => process.stderr.write('READS ' + JSON.stringify([...reads.values()]) + '\\n'));
`;

test('erratum-02 #6 (CLI wiring): analyse.mjs --check analyses the very bytes provenance verified -- a record replaced on disk right after its one read is never what main() analyses', () => {
  // The verifiedRuns() test above covers the function; this one covers main()'s use of it, so a main() that
  // re-read the records after verifying them (through loadRuns() or any other path) fails here.
  const dir = experimentCopy('exp030-toctou-cli-', COMMITTED_COPY);
  try {
    writeFileSync(join(dir, 'swap-after-read.mjs'), SWAP_AFTER_READ);
    const env = { ...process.env, STUB_RUNS: join(dir, 'runs') };
    const res = spawnSync(process.execPath, ['--import', pathToFileURL(join(dir, 'swap-after-read.mjs')).href, join(dir, 'analyse.mjs'), '--check'], { encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /recomputes exactly/);
    assert.match(res.stderr, /READS \[1,1,1,1,1,1\]/, 'each record is read exactly once');
    assert.ok(loadRuns(join(dir, 'runs')).every(r => r.schemaVersion === 2), 'the files on disk did change after their one read');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** An --import preload for analyse.mjs's own main(), in the shape of SWAP_AFTER_READ above: every statSync of a path
 * in FAULT_PATHS (newline-separated) after the first FAULT_SKIP of them throws FAULT_CODE, as a failing disk, a
 * permission change, a symlink loop or a race would. With FAULT_ONCE=1 only the one stat at index FAULT_SKIP throws
 * and every later one succeeds, as a transient fault would, so a guard that retried or swallowed the first failure
 * would see a good answer next. It reports how many it threw, so a test can tell that the fault reached the module. */
const STAT_FAULT = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.statSync;
const targets = (process.env.FAULT_PATHS ?? '').split('\\n').filter(Boolean);
const skip = Number(process.env.FAULT_SKIP ?? 0);
const once = process.env.FAULT_ONCE === '1';
let seen = 0, fired = 0;
fs.statSync = function (path, ...rest) {
  const index = targets.includes(String(path)) ? seen++ : -1;
  if (index >= 0 && (once ? index === skip : index >= skip)) {
    fired++;
    const e = new Error(process.env.FAULT_CODE + ': injected, stat ' + path);
    e.code = process.env.FAULT_CODE;
    throw e;
  }
  return original.call(this, path, ...rest);
};
syncBuiltinESMExports();
process.on('exit', () => process.stderr.write('FAULT fired ' + fired + '\\n'));
`;

/** An --import preload that moves the committed results.json (MOVE_FROM) to the --out path (MOVE_TO) just before
 * main() opens --out: the race a check made before the open cannot see. The committed file is then at --out, and its
 * own path is genuinely absent. */
const MOVE_COMMITTED_AT_OPEN = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.openSync;
fs.openSync = function (path, ...rest) {
  if (path === process.env.MOVE_TO) fs.renameSync(process.env.MOVE_FROM, path);
  return original.call(this, path, ...rest);
};
syncBuiltinESMExports();
`;

test('erratum-03 #2: an identity of runs/ that cannot be read is a refusal -- an I/O error, a permission error, a symlink loop or "not found" at any stat of it never lets altered committed records be read without provenance.json', () => {
  const dir = experimentCopy('exp030-stat-fault-runs-', COMMITTED_COPY);
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'exp030-stat-fault-runs-other-')));
  try {
    // One committed record altered, so a run that skipped provenance.json would analyse it and write.
    const file = join(dir, 'runs', '0.6.4-rep1.json');
    const replication = JSON.parse(readFileSync(file, 'utf8'));
    replication.startedAt = '2026-12-13T00:00:00.000Z';
    writeFileSync(file, JSON.stringify(replication, null, 2) + '\n');
    writeFileSync(join(other, 'stat-fault.mjs'), STAT_FAULT);
    symlinkSync(join(dir, 'runs'), join(other, 'alias'), 'dir');
    const run = (spelling, code, skip, out, once = false) => spawnSync(process.execPath, [
      '--import', pathToFileURL(join(other, 'stat-fault.mjs')).href, join(dir, 'analyse.mjs'), ...spelling, '--out', out,
    ], { encoding: 'utf8', env: { ...process.env, FAULT_PATHS: join(dir, 'runs'), FAULT_CODE: code, FAULT_SKIP: String(skip), FAULT_ONCE: once ? '1' : '0' } });
    const fired = res => Number(/FAULT fired (\d+)/.exec(res.stderr)?.[1]);
    // The default runs/ and a symlinked alias of it: each is the committed runs/, which needs provenance.json.
    // How many times main() looks runs/ up, per spelling: a named --runs-dir is stat'd once as resolved and the
    // committed runs/ once to compare with it (two lookups); with --runs-dir omitted the directory is the committed
    // runs/ by construction, so it is stat'd once and the comparison lookup does not happen. A fault at a lookup that
    // happens must fire and be the refusal; a fault placed at one that does not happen must fire zero times, and the
    // refusal is then provenance's own, never a pass by default.
    const spellings = [{ args: [], label: '(default runs/)', lookups: 1 }, { args: ['--runs-dir', join(other, 'alias')], label: '--runs-dir <alias>', lookups: 2 }];
    for (const { args, label, lookups } of spellings) {
      for (const code of ['EIO', 'EACCES', 'ELOOP', 'ENOENT']) {
        for (const skip of [0, 1]) {
          const out = join(other, `out-${args.length}-${code}-${skip}.json`);
          const res = run(args, code, skip, out);
          const at = `${label} ${code} after ${skip} stat(s)`;
          assert.equal(res.status, 1, `${at}: refused\n${res.stderr}`);
          assert.doesNotMatch(res.stdout, /wrote/, at);
          assert.equal(existsSync(out), false, `${at}: nothing is written`);
          if (skip < lookups) {
            assert.ok(fired(res) >= 1, `${at}: the fault reached analyse.mjs (FAULT fired ${fired(res)})\n${res.stderr}`);
            assert.match(res.stderr, new RegExp(`cannot identify .*\\(${code}\\)`), `${at}: refused at the lookup that failed`);
          } else {
            assert.equal(fired(res), 0, `${at}: there is no lookup ${skip + 1} of runs/ on this path, so nothing fires`);
            assert.doesNotMatch(res.stderr, /cannot identify/, at);
            assert.match(res.stderr, /is not the counted run's artifact bytes/, `${at}: refused by provenance.json, which this path always requires`);
          }
        }
      }
    }
    // One-shot: the fault fires at exactly one lookup and every later lookup succeeds, as a transient fault would. The
    // run is still refused and --out (an existing file) keeps its bytes, at every lookup each spelling makes.
    for (const { args, label, lookups } of spellings) {
      for (const code of ['EIO', 'EACCES', 'ELOOP', 'ENOENT']) {
        for (let skip = 0; skip < lookups; skip++) {
          const out = join(other, `once-${args.length}-${code}-${skip}.json`);
          writeFileSync(out, 'keep-me\n');
          const res = run(args, code, skip, out, true);
          const at = `${label} one-shot ${code} at lookup ${skip + 1}`;
          assert.equal(res.status, 1, `${at}: refused\n${res.stderr}`);
          assert.equal(fired(res), 1, `${at}: the fault fired exactly once\n${res.stderr}`);
          assert.match(res.stderr, new RegExp(`cannot identify .*\\(${code}\\)`), at);
          assert.equal(readFileSync(out, 'utf8'), 'keep-me\n', `${at}: --out is byte-unchanged`);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

/** An --import preload that, just before main() opens SWAP_OUT, moves its directory away and puts a symlink to
 * SWAP_TO in its place: a directory replaced after main() identified it. */
const SWAP_DIR_AT_OPEN = `import fs from 'node:fs';
import { dirname } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.openSync;
fs.openSync = function (path, ...rest) {
  if (path === process.env.SWAP_OUT) {
    const dir = dirname(path);
    fs.renameSync(dir, dir + '.away');
    fs.symlinkSync(process.env.SWAP_TO, dir, 'dir');
  }
  return original.call(this, path, ...rest);
};
syncBuiltinESMExports();
`;

/** Every entry of `dir` itself, by name, with its type and, for a regular file, its bytes' hash. */
const snapshot = dir => Object.fromEntries(readdirSync(dir, { withFileTypes: true }).map(e => [e.name, e.isFile() ? sha256Hex(readFileSync(join(dir, e.name))) : e.isDirectory() ? 'directory' : 'other']));

/** A copy of this experiment (`dir`) and a second directory (`other`) holding a replication's records in runs/ whose
 * analysis differs from the counted result (a candidate recipe that now fails), so a write from them shows. */
function withReplication(prefix, body) {
  const dir = experimentCopy(prefix, COMMITTED_COPY);
  const other = realpathSync(mkdtempSync(join(tmpdir(), `${prefix}other-`)));
  try {
    cpSync(join(dir, 'runs'), join(other, 'runs'), { recursive: true });
    for (const rep of [1, 2, 3]) {
      const path = join(other, 'runs', `0.6.4-rep${rep}.json`);
      const record = JSON.parse(readFileSync(path, 'utf8'));
      const r = record.recipes[0];
      r.processExitCode = 1;
      Object.assign(r, vendoredParseDemo(r.transcript, r.id, 1));
      writeFileSync(path, JSON.stringify(record, null, 2) + '\n');
    }
    writeFileSync(join(other, 'stat-fault.mjs'), STAT_FAULT);
    writeFileSync(join(other, 'move-at-open.mjs'), MOVE_COMMITTED_AT_OPEN);
    writeFileSync(join(other, 'swap-dir-at-open.mjs'), SWAP_DIR_AT_OPEN);
    // The timeout ends an open that waits for the other end of a FIFO; res.signal then says so.
    const run = (args, { preload, env = {}, cwd } = {}) => spawnSync(process.execPath, [
      ...(preload ? ['--import', pathToFileURL(join(other, preload)).href] : []), join(dir, 'analyse.mjs'), ...args,
    ], { encoding: 'utf8', timeout: 10_000, cwd, env: { ...process.env, ...env } });
    body({ dir, other, run, unverified: ['--runs-dir', join(other, 'runs')] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
}

const OWN_DIRECTORY = /refusing to write in this record's own directory/;

test('erratum-05 #1: records read without provenance.json leave this record\'s directory as it was -- with --out absent, naming results.json in any case, or a new name, and with the committed file stored as Results.json, as results.json or absent', () => {
  withReplication('exp030-own-dir-', ({ dir, other, run, unverified }) => {
    symlinkSync(dir, join(other, 'dir-alias'), 'dir');
    const outs = [null, join(dir, 'results.json'), join(dir, 'Results.json'), join(dir, 'RESULTS.JSON'), join(other, 'dir-alias', 'results.json'), join(dir, 'new-name.json'), join(other, 'dir-alias', 'new-name.json')];
    const committed = readFileSync(join(dir, 'results.json'));
    // The committed file's name in each state, set up afresh for each --out so no case sees what another one wrote.
    // On a case-sensitive volume results.json is absent beside Results.json, the case the finding describes.
    const states = [['stored as Results.json', 'Results.json'], ['stored as results.json', 'results.json'], ['absent', null]];
    const changed = [], results = [];
    for (const [state, name] of states) {
      for (const out of outs) {
        for (const n of readdirSync(dir)) if (/^(results|new-name)\.json$/i.test(n)) rmSync(join(dir, n));
        if (name) writeFileSync(join(dir, name), committed);
        const before = snapshot(dir);
        const res = run(out === null ? unverified : [...unverified, '--out', out]);
        const at = `${state}, --out ${out ?? '(absent)'}`;
        const after = snapshot(dir);
        for (const n of new Set([...Object.keys(before), ...Object.keys(after)])) if (before[n] !== after[n]) changed.push(`${at}: ${n} ${n in before ? 'changed' : 'created'}, exit ${res.status}`);
        results.push([at, res]);
      }
    }
    assert.deepEqual(changed, [], 'no file is created or changed');
    for (const [at, res] of results) {
      assert.equal(res.status, 1, `${at}: refused\n${res.stderr}`);
      assert.match(res.stderr, OWN_DIRECTORY, at);
    }
    // Refused before any record is read: a record that is not JSON does not change the refusal.
    writeFileSync(join(other, 'runs', '0.3.1-rep1.json'), 'not JSON');
    assert.match(run(unverified).stderr, OWN_DIRECTORY);
    assert.doesNotMatch(run([...unverified, '--out', join(other, 'new.json')]).stderr, OWN_DIRECTORY, 'elsewhere, that record is what fails');
  });
});

test('erratum-05 #1: records read without provenance.json are written only to a new file -- an existing file, a link to one, a dangling link and the committed file moved onto --out before the open are all refused and keep their bytes', () => {
  withReplication('exp030-only-new-', ({ dir, other, run, unverified }) => {
    const committedPath = join(dir, 'results.json');
    const committed = readFileSync(committedPath, 'utf8');
    const refusedExisting = (res, at) => {
      assert.equal(res.status, 1, `${at}: refused\n${res.stderr}`);
      assert.match(res.stderr, /cannot write .*\(EEXIST/, at);
      assert.doesNotMatch(res.stdout, /wrote/, at);
    };
    writeFileSync(join(other, 'keep.json'), 'keep-me\n');
    symlinkSync(join(other, 'keep.json'), join(other, 'link.json'));
    symlinkSync(join(other, 'nowhere.json'), join(other, 'dangling.json'));
    for (const name of ['keep.json', 'link.json', 'dangling.json']) {
      const res = run([...unverified, '--out', join(other, name)]);
      assert.equal(readFileSync(join(other, 'keep.json'), 'utf8'), 'keep-me\n', `${name}: the existing file keeps its bytes`);
      refusedExisting(res, name);
    }
    assert.equal(existsSync(join(other, 'nowhere.json')), false, 'the dangling link was not written through');
    // A hard link to the committed results.json. Its identity is not looked up, so a failing stat of it changes
    // nothing: the fault does not fire.
    linkSync(committedPath, join(other, 'hard.json'));
    for (const code of ['EIO', 'ENOENT']) {
      const res = run([...unverified, '--out', join(other, 'hard.json')], { preload: 'stat-fault.mjs', env: { FAULT_PATHS: `${committedPath}\n${join(other, 'hard.json')}`, FAULT_CODE: code } });
      assert.equal(readFileSync(committedPath, 'utf8'), committed, code);
      refusedExisting(res, `hard link, ${code}`);
      assert.match(res.stderr, /FAULT fired 0\n/, `${code}: neither file is stat'd`);
    }
    // --out's directory replaced by a link to this record's directory between main()'s check and the open.
    mkdirSync(join(other, 'sub'));
    const swapped = join(other, 'sub', 'results.json');
    refusedExisting(run([...unverified, '--out', swapped], { preload: 'swap-dir-at-open.mjs', env: { SWAP_OUT: swapped, SWAP_TO: dir } }), 'directory swapped at open');
    assert.equal(realpathSync(join(other, 'sub')), dir, 'the directory was swapped, as staged');
    assert.equal(readFileSync(committedPath, 'utf8'), committed, 'the committed bytes are untouched');
    // The committed results.json moved onto --out between main()'s check and the open.
    const moved = join(other, 'moved.json');
    refusedExisting(run([...unverified, '--out', moved], { preload: 'move-at-open.mjs', env: { MOVE_FROM: committedPath, MOVE_TO: moved } }), 'moved at open');
    assert.equal(existsSync(committedPath), false, 'the committed file was moved, as staged');
    assert.equal(readFileSync(moved, 'utf8'), committed, 'the committed bytes are untouched at --out');
    // A name where nothing is: written.
    const res = run([...unverified, '--out', join(other, 'new.json')]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(readFileSync(join(other, 'new.json'), 'utf8')).verdict, 'VERDICT-CHANGED');
  });
});

test('erratum-05 #1: an identity of this record\'s directory or of --out\'s that cannot be read is a refusal -- failing once or from then on, at each lookup made, with nothing written', () => {
  withReplication('exp030-dir-fault-', ({ dir, other, run, unverified }) => {
    symlinkSync(dir, join(other, 'dir-alias'), 'dir');
    mkdirSync(join(other, 'out'));
    // [--out, the path whose stat fails, how many times main() looks that path up]
    const cases = [
      [join(other, 'out', 'new.json'), join(other, 'out'), 1],
      [join(other, 'out', 'new.json'), dir, 1],
      [join(other, 'dir-alias', 'new.json'), dir, 2],
    ];
    for (const [out, failing, lookups] of cases) {
      for (const code of ['EIO', 'EACCES', 'ELOOP', 'ENOENT']) {
        for (let skip = 0; skip < lookups; skip++) {
          for (const once of ['0', '1']) {
            const res = run([...unverified, '--out', out], { preload: 'stat-fault.mjs', env: { FAULT_PATHS: failing, FAULT_CODE: code, FAULT_SKIP: String(skip), FAULT_ONCE: once } });
            const at = `--out ${out}, ${code} at lookup ${skip + 1} of ${failing}${once === '1' ? ', once' : ''}`;
            assert.equal(existsSync(out), false, `${at}: nothing is written`);
            assert.equal(res.status, 1, `${at}: refused\n${res.stderr}`);
            assert.match(res.stderr, /FAULT fired 1\n/, `${at}: the first failure is the refusal`);
            assert.match(res.stderr, new RegExp(`cannot identify .*\\(${code}\\)`), at);
          }
        }
      }
    }
  });
});

test('erratum-05 #1: the analyse job\'s own command, read from the workflow file and run from a checkout-shaped directory with one subdirectory per artifact, writes results.json at the root of that directory', () => {
  const command = /run: node (experiments\/engine-version-delta\/analyse\.mjs .*?) >> "\$GITHUB_STEP_SUMMARY"/.exec(readFileSync(join(HERE, '../../.github/workflows/bench-version-delta.yml'), 'utf8'))?.[1];
  assert.ok(command, 'the workflow runs analyse.mjs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'exp030-ci-shape-')));
  try {
    const experiment = join(root, 'experiments', 'engine-version-delta');
    for (const rel of COMMITTED_COPY) cpSync(join(HERE, rel), join(experiment, rel), { recursive: true });
    const [script, ...args] = command.split(' ').map(a => a.replaceAll('"', '').replace('$RUNNER_TEMP', join(root, 'temp')));
    const download = join(root, args[args.indexOf('--runs-dir') + 1].replace(root, ''));
    for (const file of readdirSync(join(HERE, 'runs'))) {
      const artifact = join(download, `engine-run-${file.replace(/\.json$/, '')}`);
      mkdirSync(artifact, { recursive: true });
      cpSync(join(HERE, 'runs', file), join(artifact, 'result.json'));
    }
    writeFileSync(join(download, 'README.md'), 'a file that is no record is ignored here, as in the repository\'s own runs/\n');
    const before = snapshot(experiment);
    const res = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: root });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(join(root, 'results.json'), 'utf8'), readFileSync(join(HERE, 'results.json'), 'utf8'), 'the counted records, read in this shape, give the committed result');
    assert.deepEqual(snapshot(experiment), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('erratum-05 #2: a FIFO at --out, or in place of the committed results.json, ends the run with a refusal instead of blocking it -- also under a fault that would fail the first stat of it, which is never made', { skip: process.platform === 'win32' && 'no mkfifo' }, () => {
  withReplication('exp030-fifo-', ({ dir, other, run, unverified }) => {
    const fifo = join(other, 'pipe.json');
    execFileSync('mkfifo', [fifo]);
    const transient = { preload: 'stat-fault.mjs', env: { FAULT_PATHS: fifo, FAULT_CODE: 'ENOENT', FAULT_ONCE: '1' } };
    const refused = (res, re, at) => {
      assert.equal(res.signal, null, `${at}: it ended by itself, it was not stopped by the timeout`);
      assert.equal(res.status, 1, `${at}: refused\n${res.stderr}`);
      assert.match(res.stderr, re, at);
      assert.ok(lstatSync(fifo).isFIFO(), `${at}: the FIFO is still there`);
    };
    // The analyse.mjs before erratum-05 stat'd --out and blocked when that stat failed once with "not found". There is
    // no such stat now, so the fault must fire zero times; what decides is the open.
    const notStatted = /FAULT fired 0\n/;
    for (const [label, options] of [['the fault armed', transient], ['no fault', {}]]) {
      const results = [run([...unverified, '--out', fifo], options), run(['--out', fifo], options)];
      refused(results[0], /cannot write .*\(EEXIST/, `records not verified, ${label}`);
      refused(results[1], /cannot write .*\(ENXIO\)/, `records verified, no reader, ${label}`);
      if (options.preload) for (const res of results) assert.match(res.stderr, notStatted, 'no stat of --out is made');
    }
    // With a reader attached the open succeeds, so the type of what was opened decides.
    const reader = openSync(fifo, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try { refused(run(['--out', fifo]), /cannot write .*\(it is not a regular file\)/, 'records verified, reader attached'); } finally { closeSync(reader); }
    rmSync(join(dir, 'results.json'));
    execFileSync('mkfifo', [join(dir, 'results.json')]);
    refused(run([]), /cannot write .*\(ENXIO\)/, 'the default output is a FIFO');
    refused(run(['--check']), /cannot read results\.json \(it is not a regular file\)/, '--check, results.json is a FIFO');
  });
});

test('erratum-05: records verified against provenance.json still write the committed results.json, in place of what was there or where nothing was, and do not write through a symlink', () => {
  withReplication('exp030-verified-write-', ({ dir, other, run }) => {
    const path = join(dir, 'results.json');
    const committed = readFileSync(path, 'utf8');
    for (const args of [[], ['--out', path], ['--runs-dir', join(dir, 'runs')]]) {
      writeFileSync(path, committed + 'a longer file, so a write that did not truncate shows\n');
      assert.equal(run(args).status, 0);
      assert.equal(readFileSync(path, 'utf8'), committed, `${args.join(' ')}: rewritten in full`);
    }
    // A symlink as --out's final name is not written through, in this mode either.
    writeFileSync(join(other, 'keep.json'), 'keep-me\n');
    symlinkSync(join(other, 'keep.json'), join(other, 'link.json'));
    const linked = run(['--out', join(other, 'link.json')]);
    assert.equal(readFileSync(join(other, 'keep.json'), 'utf8'), 'keep-me\n');
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /cannot write .*link\.json \(ELOOP\)/);
    rmSync(path);
    assert.match(run(['--check']).stderr, /cannot read results\.json \(ENOENT\)/);
    assert.equal(run([]).status, 0);
    assert.equal(readFileSync(path, 'utf8'), committed);
  });
});

test('erratum-05 #3: the committed runs/ may hold nothing but the six listed files -- another file of any name, a directory (empty or not), a link, a FIFO, or a listed name that is not a regular file is refused by --check, by the default mode and through an alias', () => {
  withReplication('exp030-inventory-', ({ dir, other, run }) => {
    const runs = join(dir, 'runs');
    const listed = join(runs, '0.6.4-rep1.json');
    const bytes = readFileSync(listed);
    symlinkSync(runs, join(other, 'alias'), 'dir');
    writeFileSync(join(other, 'same-bytes.json'), bytes);
    const extra = name => [name, new RegExp(`runs/${name.replaceAll('.', '\\.')} is not one of the counted run's records`), () => rmSync(join(runs, name), { recursive: true })];
    const notRegular = /runs\/0\.6\.4-rep1\.json is listed in provenance\.json but is not a regular file/;
    const restore = () => { rmSync(listed, { recursive: true }); writeFileSync(listed, bytes); };
    const cases = [
      [...extra('unexpected.txt'), () => writeFileSync(join(runs, 'unexpected.txt'), 'x')],
      [...extra('.hidden'), () => writeFileSync(join(runs, '.hidden'), '')],
      [...extra('record.JSON'), () => writeFileSync(join(runs, 'record.JSON'), bytes)],
      [...extra('empty'), () => mkdirSync(join(runs, 'empty'))],
      [...extra('nested'), () => { mkdirSync(join(runs, 'nested')); writeFileSync(join(runs, 'nested', 'notes.txt'), 'x'); }],
      [...extra('link'), () => symlinkSync(join(other, 'same-bytes.json'), join(runs, 'link'))],
      [...extra('dangling'), () => symlinkSync(join(other, 'nowhere'), join(runs, 'dangling'))],
      ...(process.platform === 'win32' ? [] : [[...extra('pipe'), () => execFileSync('mkfifo', [join(runs, 'pipe')])]]),
      ['a listed name that is a link to the same bytes', notRegular, restore, () => { rmSync(listed); symlinkSync(join(other, 'same-bytes.json'), listed); }],
      ['a listed name that is a directory', notRegular, restore, () => { rmSync(listed); mkdirSync(listed); }],
    ];
    const accepted = [];
    for (const [label, re, undo, arrange] of cases) {
      arrange();
      for (const args of [['--check'], ['--out', join(other, 'out.json')], ['--runs-dir', join(other, 'alias'), '--out', join(other, 'out.json')]]) {
        const res = run(args);
        if (res.status !== 1 || !re.test(res.stderr) || existsSync(join(other, 'out.json'))) accepted.push(`${label}: ${args[0]}: exit ${res.status} ${res.stderr}`);
        rmSync(join(other, 'out.json'), { force: true });
      }
      undo();
    }
    assert.deepEqual(accepted, [], 'every case is refused, by its own name, in every mode');
    // An extra entry is refused before any record is read.
    writeFileSync(join(runs, 'unexpected.txt'), 'x');
    let reads = 0;
    const { problems } = analyseModule.verifiedRuns(runs, JSON.parse(readFileSync(join(dir, 'provenance.json'), 'utf8')), path => { reads++; return readFileSync(path); });
    assert.deepEqual(problems, ["runs/unexpected.txt is not one of the counted run's records listed in provenance.json"]);
    assert.equal(reads, 0, 'no record is read');
    rmSync(join(runs, 'unexpected.txt'));
    // Missing is still refused, and the restored directory passes.
    rmSync(listed);
    assert.match(run(['--check']).stderr, /provenance\.json lists runs\/0\.6\.4-rep1\.json, which is missing/);
    writeFileSync(listed, bytes);
    assert.equal(run(['--check']).status, 0);
  });
});

test('erratum-02 #4: a record naming another experiment is refused, never analysed as one of this record\'s arms', () => {
  const jobs = sixJobs();
  jobs[3] = { ...jobs[3], experiment: 'EXP 023' };
  assert.throws(() => analyse(jobs, PREREG), /0\.6\.4 rep 1: record names experiment "EXP 023", not "EXP 030"/);
  const missing = sixJobs();
  delete missing[0].experiment;
  assert.throws(() => analyse(missing, PREREG), /0\.3\.1 rep 1: record names experiment undefined, not "EXP 030"/);
});

test('erratum-02 #6: provenance.json names the counted run and lists exactly the six committed records, one per arm x rep', () => {
  const prov = JSON.parse(readFileSync(join(HERE, 'provenance.json'), 'utf8'));
  assert.equal(prov.countedRun.runId, 47597099313);
  assert.equal(prov.countedRun.runAttempt, 1);
  assert.deepEqual(prov.records.map(r => r.file).sort(), ['0.3.1-rep1.json', '0.3.1-rep2.json', '0.3.1-rep3.json', '0.6.4-rep1.json', '0.6.4-rep2.json', '0.6.4-rep3.json']);
  for (const r of prov.records) {
    assert.equal(r.artifact.name, `engine-run-${r.file.replace(/-rep(\d)\.json$/, '-rep$1')}`);
    assert.match(r.artifact.digest, /^sha256:[0-9a-f]{64}$/);
  }
  assert.equal(typeof analyseModule.provenanceProblems, 'function', 'analyse.mjs must export provenanceProblems');
  const entries = analyseModule.readRunFiles(join(HERE, 'runs'));
  assert.deepEqual(analyseModule.provenanceProblems(entries, prov), []);
  assert.match(analyseModule.provenanceProblems(entries, { records: [...prov.records, { file: 'gone.json', sha256: '0' }] }).join('\n'), /lists runs\/gone\.json, which is missing/);
  // A contradictory duplicate entry is refused, not resolved by whichever entry comes last.
  const dup = { records: [{ ...prov.records[0], sha256: '0'.repeat(64) }, ...prov.records] };
  assert.match(analyseModule.provenanceProblems(entries, dup).join('\n'), /lists runs\/0\.3\.1-rep1\.json more than once/);
  assert.match(analyseModule.provenanceProblems(entries, {}).join('\n'), /provenance\.json lists no records/);
});

test('erratum-02, erratum-03 and erratum-05: each pinned by its own .sha256; each one\'s new pins are the next one\'s old ones, and erratum-05\'s new pins are the pins actually committed beside it', () => {
  const pinned = name => {
    const bytes = readFileSync(join(HERE, `${name}.json`));
    assert.equal(readFileSync(join(HERE, `${name}.sha256`), 'utf8').trim().split(/\s+/)[0], sha256Hex(bytes), `${name}.json matches ${name}.sha256`);
    return JSON.parse(bytes);
  };
  const e2 = pinned('erratum-02');
  const e3 = pinned('erratum-03');
  const e5 = pinned('erratum-05');
  const toOf = (e, what) => new RegExp(`${what} \\(?([0-9a-f]{64})[^]*? to ([0-9a-f]{64})`).exec(e.parent.published);
  const [, , e2Analysis] = toOf(e2, 'analysis\\.sha256');
  const [, e3AnalysisFrom, e3Analysis] = toOf(e3, 'analysis\\.sha256');
  const [, e5AnalysisFrom, e5Analysis] = toOf(e5, 'analysis\\.sha256');
  assert.equal(e3AnalysisFrom, e2Analysis, 'erratum-03 re-pins from the analyse.mjs erratum-02 committed');
  assert.equal(e3.parent.sha256, toOf(e2, 'preregistration\\.sha256 moves from')[2], 'erratum-03\'s parent is the preregistration erratum-02 pinned');
  assert.equal(e5AnalysisFrom, e3Analysis, 'erratum-05 re-pins from the analyse.mjs erratum-03 committed');
  assert.equal(e5.parent.sha256, toOf(e3, 'preregistration\\.sha256 moves from')[2], 'erratum-05\'s parent is the preregistration erratum-03 pinned');
  const prereg = JSON.parse(readFileSync(join(HERE, 'preregistration.json'), 'utf8'));
  const preregPin = readFileSync(join(HERE, 'preregistration.sha256'), 'utf8').trim().split(/\s+/)[0];
  assert.equal(e5Analysis, prereg.analysis.sha256, 'erratum-05 names the committed analysis.sha256');
  assert.equal(prereg.analysis.sha256, sha256Hex(readFileSync(join(HERE, 'analyse.mjs'))));
  assert.equal(toOf(e5, 'preregistration\\.sha256 moves from')[2], preregPin, 'erratum-05 names the committed preregistration.sha256');
  assert.ok(e5.effectOnPublishedResults.statement.includes(JSON.parse(readFileSync(join(HERE, 'results.json'), 'utf8')).preregistrationSha256));
  assert.deepEqual(e2.corrections.map(c => c.finding), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(e3.corrections.map(c => c.finding), [1, 2]);
  assert.deepEqual(e5.corrections.map(c => c.finding), [1, 2, 3]);
  assert.ok(e2.corrections.find(c => c.finding === 6).evidence.includes(sha256Hex(readFileSync(join(HERE, 'provenance.json')))), 'erratum-02 names the committed provenance.json');
});

test('erratum-05 (counted data): writing back the preregistrationSha256 it replaced reproduces the results.json before it, byte for byte, so no counted field moved with the pin', () => {
  const erratum = JSON.parse(readFileSync(join(HERE, 'erratum-05.json'), 'utf8'));
  const results = readFileSync(join(HERE, 'results.json'), 'utf8');
  const current = JSON.parse(results).preregistrationSha256;
  assert.equal(results.split(current).length, 2);
  assert.equal(sha256Hex(results.replace(current, erratum.parent.sha256)), erratum.effectOnPublishedResults.previousResultsSha256);
});

test('erratum-03 and erratum-05 (frozen material): writing back the analysis.sha256 each replaced reproduces the preregistration it names as its parent, byte for byte', () => {
  const preregText = readFileSync(join(HERE, 'preregistration.json'), 'utf8');
  const current = JSON.parse(preregText).analysis.sha256;
  assert.equal(preregText.split(current).length, 2, 'the new pin occurs exactly once in preregistration.json');
  for (const name of ['erratum-03', 'erratum-05']) {
    const erratum = JSON.parse(readFileSync(join(HERE, `${name}.json`), 'utf8'));
    const old = /analysis\.sha256 \(([0-9a-f]{64}),/.exec(erratum.parent.published)?.[1];
    assert.ok(old && old !== current, `${name} names the analysis.sha256 it replaced`);
    assert.equal(sha256Hex(preregText.replace(current, old)), erratum.parent.sha256, name);
    assert.ok(erratum.parent.published.includes(`reproduces preregistration.json byte for byte, sha256 ${erratum.parent.sha256}`), name);
  }
});

test('erratum-04: pinned by its own .sha256, its parent is the preregistration erratum-03 pinned and erratum-05 later re-pinned (it changed no byte of it), and it names the published baseline file and the transcript hashes that file and every counted record carry', () => {
  const bytes = readFileSync(join(HERE, 'erratum-04.json'));
  assert.equal(readFileSync(join(HERE, 'erratum-04.sha256'), 'utf8').trim().split(/\s+/)[0], sha256Hex(bytes), 'erratum-04.json matches erratum-04.sha256');
  const erratum = JSON.parse(bytes);
  assert.equal(erratum.id, 'erratum-04');
  assert.deepEqual(erratum.corrections.map(c => c.finding), [1]);
  const preregText = readFileSync(join(HERE, 'preregistration.json'), 'utf8');
  const preregPin = readFileSync(join(HERE, 'preregistration.sha256'), 'utf8').trim().split(/\s+/)[0];
  assert.equal(sha256Hex(preregText), preregPin);
  const e3 = JSON.parse(readFileSync(join(HERE, 'erratum-03.json'), 'utf8'));
  assert.ok(e3.parent.published.includes(`preregistration.sha256 moves from ${e3.parent.sha256} to ${erratum.parent.sha256}`), 'erratum-04\'s parent is the preregistration erratum-03 pinned');
  const e5 = JSON.parse(readFileSync(join(HERE, 'erratum-05.json'), 'utf8'));
  assert.ok(e5.parent.published.includes(`preregistration.sha256 moves from ${erratum.parent.sha256} to ${preregPin}`), 'erratum-04 changed no byte of it: erratum-05 re-pins from the same preregistration');
  const { baseline } = JSON.parse(preregText);
  const text = erratum.corrections[0].now;
  assert.ok(text.includes(baseline.atRevision) && text.includes(baseline.sha256) && text.includes(baseline.source), 'names the published file, its revision and its sha256');
  // Every committed record's transcript hash for a recipe is one the erratum names for that recipe, so the published
  // transcripts it points to are the ones the counted run reproduced.
  for (const { recipes } of loadRuns(join(HERE, 'runs'))) {
    for (const r of recipes) assert.match(text, new RegExp(`${r.id} ${r.transcriptSha256}`), `${r.id}: the erratum names the transcript hash the counted record carries`);
  }
});

test('erratum-06 and amendment-01: each pinned by its own .sha256, and each names the committed preregistration, which it leaves unchanged', () => {
  const preregPin = readFileSync(join(HERE, 'preregistration.sha256'), 'utf8').trim().split(/\s+/)[0];
  for (const name of ['erratum-06', 'amendment-01']) {
    const bytes = readFileSync(join(HERE, `${name}.json`));
    assert.equal(readFileSync(join(HERE, `${name}.sha256`), 'utf8').trim().split(/\s+/)[0], sha256Hex(bytes), name);
    assert.equal(JSON.parse(bytes).id, name);
    assert.equal(JSON.parse(bytes).parent.sha256, preregPin, name);
  }
});

test('erratum-02 (frozen material): the original preregistration bytes are recoverable from the committed file -- writing back the old analysis.sha256 the erratum names reproduces the parent sha256 it names, and the erratum says so', () => {
  const erratum = JSON.parse(readFileSync(join(HERE, 'erratum-02.json'), 'utf8'));
  const preregText = readFileSync(join(HERE, 'preregistration.json'), 'utf8');
  const current = JSON.parse(preregText).analysis.sha256;
  const old = /analysis\.sha256 \(([0-9a-f]{64}),/.exec(erratum.parent.published)?.[1];
  assert.ok(old && old !== current, 'the erratum names the analysis.sha256 it replaced');
  assert.equal(preregText.split(current).length, 2, 'the new pin occurs exactly once in preregistration.json');
  const original = preregText.replace(current, old);
  assert.equal(sha256Hex(original), erratum.parent.sha256, 'one field written back gives the parent preregistration byte for byte');
  assert.ok(erratum.parent.published.includes(`reproduces preregistration.json byte for byte, sha256 ${erratum.parent.sha256}`), 'the erratum states how to recover the original bytes');
  // The parent is the preregistration erratum-01 pinned, so the chain of pins is unbroken.
  assert.ok(JSON.parse(readFileSync(join(HERE, 'erratum-01.json'), 'utf8')).corrections[0].now.includes(`preregistration.sha256: ${erratum.parent.sha256}`));
});
