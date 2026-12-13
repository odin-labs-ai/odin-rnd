import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyse, checkPins, compareRecipe, groupByArm, loadRuns, recipeFields, selfConsistency, sha256Hex, summaryTable,
  transcriptProblems, validityProblems,
} from './analyse.mjs';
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

const PREREG = {
  experiment: { id: 'EXP 030' },
  sha256: 'test-prereg-sha',
  baseline: { recipes: BASELINE_RECIPES },
  arms: [
    { label: 'baseline', version: '0.3.1' },
    { label: 'candidate', version: '0.6.4' },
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
function job(engine, rep, overrides = {}) {
  return {
    schemaVersion: 1, experiment: 'EXP 030', engine, rep,
    recipes: BASELINE_RECIPES.filter(base => overrides[base.id] !== 'OMIT').map(base => {
      const r = { ...base, ...(overrides[base.id] && overrides[base.id] !== 'OMIT' ? overrides[base.id] : {}) };
      const transcript = transcriptFor(r);
      return { ...r, durationMs: 1, transcript, transcriptSha256: sha256(transcript) };
    }),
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

test('mutants M4/M5 (a recipe missing from a rep must never be silently ignored): a baseline rep missing a recipe is INVALID-HARNESS, a candidate rep missing a recipe is UNSTABLE', () => {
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
  assert.match(table, /module-layering/);
  assert.match(table, /python-module-layering/);
  assert.match(table, /configuration-allowlist/);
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
  // realpathSync: the entry check in analyse.mjs compares its own real path with argv[1] as given, so a child
  // started through a symlinked temporary directory would never reach main() and this test would prove nothing.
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
