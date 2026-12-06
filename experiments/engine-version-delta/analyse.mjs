// EXP 030 analysis. Reads the 6 committed per-job records under experiments/engine-version-delta/runs/ (2 arms x
// 3 reps, each written by run.mjs) plus this record's own frozen preregistration.json (baseline, arms, decision
// rule), and computes the precedence-ordered verdict: INVALID-HARNESS > UNSTABLE > VERDICT-CHANGED > SCORE-CHANGED
// > SAME. No network, no clock dependency: every input is already committed.
//
//   node experiments/engine-version-delta/analyse.mjs           read runs/*.json, write results.json
//   node experiments/engine-version-delta/analyse.mjs --check   recompute and exit 1 unless it equals results.json
//   node experiments/engine-version-delta/analyse.mjs --runs-dir <dir> --out <file>   used by the CI analyse job,
//     which downloads each matrix job's artifact into its own subdirectory under <dir> first.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDemo } from './vendor/parse-demo.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const RECIPES = ['module-layering', 'python-module-layering', 'configuration-allowlist'];
const SECONDARY_FIELDS = ['cleanScore', 'driftScore', 'processExitCode'];

export const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

/** Every *.json file under `dir`, any depth (the committed experiments/engine-version-delta/runs/ is flat; the CI
 * analyse job's downloaded-artifacts directory nests one subfolder per job) -- each parsed as one run.mjs record. */
export function loadRuns(dir) {
  const files = [];
  const walk = d => { for (const name of readdirSync(d).sort()) { const p = join(d, name); statSync(p).isDirectory() ? walk(p) : name.endsWith('.json') && files.push(p); } };
  walk(dir);
  return files.sort().map(f => JSON.parse(readFileSync(f, 'utf8')));
}

export const recipeFields = r => ({ passed: r.passed, cleanScore: r.cleanScore, driftScore: r.driftScore, violation: r.violation, processExitCode: r.processExitCode });
const sameRecipe = (a, b) => JSON.stringify(recipeFields(a)) === JSON.stringify(recipeFields(b));

/** The transcript-integrity control (preregistration.json#/controls/transcriptIntegrity): every recipe's
 * committed passed/cleanScore/driftScore/violation must equal what the vendored parseDemo itself derives from
 * the recipe's own committed transcript (using the recipe's own committed processExitCode, which is not derived
 * from the transcript text and so is trusted as a primary fact, not re-verified against it), and the transcript's
 * own sha256 must equal the committed transcriptSha256. Returns the (possibly empty) list of problems; a
 * hand-edited field or a transcript that no longer matches its own recorded hash is named, never silently
 * recomputed from whichever side looks more convenient. */
export function transcriptProblems(job) {
  const problems = [];
  for (const r of job.recipes) {
    const actualSha = sha256Hex(r.transcript);
    if (actualSha !== r.transcriptSha256) { problems.push(`${job.engine} rep ${job.rep} ${r.id}: transcript sha256 ${actualSha} does not match committed transcriptSha256 ${r.transcriptSha256}`); continue; }
    const reparsed = parseDemo(r.transcript, r.id, r.processExitCode);
    for (const field of ['passed', 'cleanScore', 'driftScore', 'violation']) {
      if (reparsed[field] !== r[field]) problems.push(`${job.engine} rep ${job.rep} ${r.id}: committed ${field} (${JSON.stringify(r[field])}) does not match what parseDemo derives from the committed transcript (${JSON.stringify(reparsed[field])})`);
    }
  }
  return problems;
}

/** Groups `runs` (flat array of run.mjs records) by their own `engine` field. Throws on an engine this record's
 * arms do not name, a rep count other than `expectedReps` for any named arm, or a rep-number set other than
 * exactly {1..expectedReps} once each (3 copies of rep 1 has the right count but is not 3 independent reps) -- a
 * silent partial or duplicated run must never be read as a smaller, or a repeated, still-valid experiment. */
export function groupByArm(runs, prereg, expectedReps = prereg.reps.count) {
  const armVersions = new Set(prereg.arms.map(a => a.version));
  const byVersion = new Map(prereg.arms.map(a => [a.version, []]));
  for (const run of runs) {
    if (!armVersions.has(run.engine)) throw new Error(`EXP 030: run names engine '${run.engine}', which is not one of this record's frozen arms (${[...armVersions].join(', ')})`);
    byVersion.get(run.engine).push(run);
  }
  const wantReps = new Set(Array.from({ length: expectedReps }, (_, i) => i + 1));
  for (const [version, jobs] of byVersion) {
    if (jobs.length !== expectedReps) throw new Error(`EXP 030: arm '${version}' has ${jobs.length} job(s), expected exactly ${expectedReps}`);
    const haveReps = new Set(jobs.map(j => j.rep));
    if (haveReps.size !== expectedReps || ![...wantReps].every(r => haveReps.has(r))) {
      throw new Error(`EXP 030: arm '${version}' has reps [${jobs.map(j => j.rep).sort().join(',')}], expected exactly {${[...wantReps].join(',')}} once each`);
    }
  }
  return byVersion;
}

/** The validity control: every rep of the baseline arm's jobs must exactly match `baselineRecipes`, field by
 * field, for every recipe -- checked directly against the published record, not against each other. Returns the
 * (possibly empty) list of mismatches; empty means valid. A rep missing a recipe entirely is a mismatch too. */
export function validityProblems(baselineJobs, baselineRecipes) {
  const problems = [];
  for (const job of [...baselineJobs].sort((a, b) => a.rep - b.rep)) {
    for (const base of baselineRecipes) {
      const measured = job.recipes.find(r => r.id === base.id);
      if (!measured) { problems.push({ rep: job.rep, recipe: base.id, reason: 'missing from this rep' }); continue; }
      if (!sameRecipe(measured, base)) problems.push({ rep: job.rep, recipe: base.id, reason: 'differs from the published baseline', baseline: recipeFields(base), measured: recipeFields(measured) });
    }
  }
  return problems;
}

/** The self-consistency control: whether every rep of one arm's jobs agrees with every other, recipe by recipe,
 * field by field. Returns {consistent, canonical, disagreements}: canonical is the lowest-numbered rep's
 * per-recipe map (meaningful only when consistent is true); disagreements lists every (recipe, rep) that differs
 * from it, never silently averaged or dropped. */
export function selfConsistency(jobs) {
  const sorted = [...jobs].sort((a, b) => a.rep - b.rep);
  const canonical = Object.fromEntries(RECIPES.map(id => [id, sorted[0].recipes.find(r => r.id === id)]));
  const disagreements = [];
  for (const job of sorted.slice(1)) {
    for (const id of RECIPES) {
      const a = canonical[id], b = job.recipes.find(r => r.id === id);
      if (!a || !b) { disagreements.push({ recipe: id, rep: job.rep, reason: 'missing from this rep or from rep ' + sorted[0].rep }); continue; }
      if (!sameRecipe(a, b)) disagreements.push({ recipe: id, rep: job.rep, reason: 'differs from rep ' + sorted[0].rep, rep1: recipeFields(a), thisRep: recipeFields(b) });
    }
  }
  return { consistent: disagreements.length === 0, canonical, disagreements };
}

/** Compares one recipe's candidate-arm canonical result against its published baseline. Returns
 * {primaryChanged, secondaryChanged, format}: format is true when the candidate's parseDemo could not read a
 * clean or drift score from the transcript at all (a transcript-shape change, not a scoring change).
 * secondaryChanged is gated off once primaryChanged already holds: a recipe whose discrimination result changed
 * is reported once, under VERDICT-CHANGED, never double-counted into SCORE-CHANGED too. */
export function compareRecipe(baseline, measured) {
  const format = measured.cleanScore === null || measured.driftScore === null;
  const primaryChanged = measured.passed !== baseline.passed;
  const secondaryChanged = !primaryChanged && SECONDARY_FIELDS.some(f => measured[f] !== baseline[f]);
  return { primaryChanged, secondaryChanged, format };
}

/** The full EXP 030 decision, precedence INVALID-HARNESS > UNSTABLE > VERDICT-CHANGED > SCORE-CHANGED > SAME.
 * INVALID-HARNESS is checked first and directly against the published baseline (not derived from the candidate
 * arm's own self-consistency, and not masked by it): a baseline arm that cannot reproduce the record it is
 * supposed to calibrate against is reported as such regardless of what the candidate arm shows. Transcript
 * tampering (transcriptProblems) is checked before any of that and throws rather than returning a verdict: it
 * means the committed data is not what it claims to be, not that the experiment produced an interesting result. */
export function analyse(runs, prereg) {
  const tamperProblems = runs.flatMap(transcriptProblems);
  if (tamperProblems.length) throw new Error(`EXP 030: committed data does not match its own transcripts:\n${tamperProblems.join('\n')}`);

  const byVersion = groupByArm(runs, prereg);
  const baselineArm = prereg.arms.find(a => a.label === 'baseline');
  const candidateArm = prereg.arms.find(a => a.label === 'candidate');

  const header = { schemaVersion: 1, experiment: prereg.experiment.id, preregistrationSha256: prereg.sha256 ?? null, arms: prereg.arms.map(a => a.version), reps: prereg.reps.count };
  const perRecipe = Object.fromEntries(RECIPES.map(id => [id, { baseline: recipeFields(prereg.baseline.recipes.find(r => r.id === id)) }]));

  const mismatches = validityProblems(byVersion.get(baselineArm.version), prereg.baseline.recipes);
  if (mismatches.length > 0) return { ...header, verdict: 'INVALID-HARNESS', reason: { arm: baselineArm.version, mismatches }, perRecipe };

  const consistency = selfConsistency(byVersion.get(candidateArm.version));
  if (!consistency.consistent) return { ...header, verdict: 'UNSTABLE', reason: { arm: candidateArm.version, disagreements: consistency.disagreements }, perRecipe };

  let anyPrimaryChanged = false, anyFormat = false, anySecondaryChanged = false;
  for (const id of RECIPES) {
    const measured = consistency.canonical[id];
    const cmp = compareRecipe(perRecipe[id].baseline, measured);
    perRecipe[id].candidate = recipeFields(measured);
    perRecipe[id].comparison = cmp;
    if (cmp.primaryChanged) { anyPrimaryChanged = true; if (cmp.format) anyFormat = true; }
    if (cmp.secondaryChanged) anySecondaryChanged = true;
  }
  const verdict = anyPrimaryChanged ? (anyFormat ? 'VERDICT-CHANGED (FORMAT)' : 'VERDICT-CHANGED') : anySecondaryChanged ? 'SCORE-CHANGED' : 'SAME';
  return { ...header, verdict, perRecipe };
}

/** Every way the committed pins no longer match what is actually on disk (empty when both hold), same discipline
 * as EXP 023's checkPins: real verification of live bytes, never a pass-through of whatever a file claims. */
export function checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash }) {
  const problems = [];
  const actualPrereg = sha256Hex(preregText);
  if (actualPrereg !== pinnedPreregHash) problems.push(`preregistration.json (sha256 ${actualPrereg}) no longer matches its own pin, preregistration.sha256 (${pinnedPreregHash})`);
  const actualAnalyse = sha256Hex(analyseBytes);
  if (actualAnalyse !== pinnedAnalyseHash) problems.push(`analyse.mjs (sha256 ${actualAnalyse}) no longer matches preregistration.json#/analysis/sha256 (${pinnedAnalyseHash})`);
  return problems;
}

/** A Markdown decision table for $GITHUB_STEP_SUMMARY and the results note: one row per recipe plus the overall
 * verdict, so a reader never has to parse results.json by hand to see what changed. */
export function summaryTable(result) {
  const rows = RECIPES.map(id => {
    const r = result.perRecipe[id];
    const b = r.baseline, c = r.candidate;
    const verdictCell = !c ? '(not reached)' : r.comparison.primaryChanged ? (r.comparison.format ? 'VERDICT-CHANGED (FORMAT)' : 'VERDICT-CHANGED') : r.comparison.secondaryChanged ? 'SCORE-CHANGED' : 'SAME';
    return `| ${id} | ${b.passed} / ${b.cleanScore} / ${b.driftScore} / ${b.violation} / ${b.processExitCode} | ${c ? `${c.passed} / ${c.cleanScore} / ${c.driftScore} / ${c.violation} / ${c.processExitCode}` : '—'} | ${verdictCell} |`;
  });
  return [
    `### EXP 030: engine version delta -- ${result.verdict}`,
    '',
    '| recipe | baseline (passed/clean/drift/violation/exit) | candidate | per-recipe verdict |',
    '|---|---|---|---|',
    ...rows,
    '',
    result.reason ? `Reason: \`${JSON.stringify(result.reason)}\`` : '',
  ].join('\n');
}

function main(argv) {
  const runsDirArg = argv.includes('--runs-dir') ? argv[argv.indexOf('--runs-dir') + 1] : join(HERE, 'runs');
  const outArg = argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : join(HERE, 'results.json');

  const preregText = readFileSync(join(HERE, 'preregistration.json'), 'utf8');
  const prereg = JSON.parse(preregText);
  const pinnedPreregHash = readFileSync(join(HERE, 'preregistration.sha256'), 'utf8').trim().split(/\s+/)[0];
  const analyseBytes = readFileSync(fileURLToPath(import.meta.url));
  const pinProblems = checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash: prereg.analysis.sha256 });
  if (pinProblems.length) { console.error(`EXP 030: ${pinProblems.join('; ')}`); return 1; }
  prereg.sha256 = pinnedPreregHash;

  const runs = loadRuns(runsDirArg);
  const result = analyse(runs, prereg);
  const text = JSON.stringify(result, null, 2) + '\n';

  if (argv.includes('--check')) {
    if (!existsSync(outArg) || readFileSync(outArg, 'utf8') !== text) { console.error('EXP 030: results.json is not what the frozen analysis computes from the committed runs/'); return 1; }
    console.log('EXP 030: results.json recomputes exactly');
    console.log(summaryTable(result));
    return 0;
  }
  writeFileSync(outArg, text);
  console.log(`EXP 030: wrote ${outArg}`);
  console.log(summaryTable(result));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) process.exit(main(process.argv.slice(2)));
