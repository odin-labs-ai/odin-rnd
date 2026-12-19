// EXP 030 analysis. Reads the 6 committed per-job records under experiments/engine-version-delta/runs/ (2 arms x
// 3 reps, each written by run.mjs) plus this record's own frozen preregistration.json (baseline, arms, decision
// rule), and computes the precedence-ordered verdict: INVALID-HARNESS > UNSTABLE > VERDICT-CHANGED > SCORE-CHANGED
// > SAME. No network, no clock dependency: every input is already committed.
//
//   node experiments/engine-version-delta/analyse.mjs           read runs/*.json, write results.json
//   node experiments/engine-version-delta/analyse.mjs --check   recompute and exit 1 unless it equals results.json
//   node experiments/engine-version-delta/analyse.mjs --runs-dir <dir> --out <file>   used by the CI analyse job,
//     which downloads each matrix job's artifact into its own subdirectory under <dir> first.
//   --check takes no other argument: it checks the committed runs/ against the committed results.json. --check, and
//   any mode whose --runs-dir resolves to the committed runs/ (or is absent), first requires the records to match
//   provenance.json (itself pinned by PROVENANCE_SHA256 below) byte for byte; any other --runs-dir must not write
//   the committed results.json (see main()). Any other argument is a usage error.
//
// erratum-02.json (14 Dec 2026) discloses the changes this file received after the counted run, each with its
// discriminating test in analyse.test.mjs and each verified to leave every counted field of results.json unchanged:
// the entry-point check compares real paths (a symlinked invocation used to exit 0 without running anything),
// recordProblems() refuses a record whose schema, experiment, runner or package identity contradicts the frozen
// record, which repeats a frozen recipe or carries any other recipe id, or whose processExitCode is not an exit
// status (0-255), and provenanceProblems()/verifiedRuns() bind the records --check reads to the counted run's own
// artifacts via provenance.json. A recipe missing from a job is left to controls.validity /
// controls.selfConsistency, exactly as frozen. analysis.sha256 in preregistration.json was re-pinned.
// erratum-03.json (17 Dec 2026) discloses one more: main() resolves --out and --runs-dir once, as the kernel opens
// them, uses only those resolved paths for its checks, reads and write (a '..' after a symlinked directory used
// to be checked lexically and opened through the link, so an unverified run could overwrite results.json), and
// decides which file or directory is the committed one by device and inode, not by path string; and (its #2) an
// identity that cannot be read is a refusal, never an answer: a stat failing for any reason other than "nothing is
// there" (an I/O error, a permission error, a symlink loop) refuses, a path that must exist is stat'd strictly (any
// failure, "not found" included, refuses), whether the committed results.json exists is read from its directory's
// listing, never from a failed stat, and the default runs/ needs provenance.json without any stat (an unreadable
// identity used to make the committed runs/ count as another directory, skipping provenance, and to skip the check
// made just before truncating --out). It re-pins analysis.sha256 again and changes no counted field of results.json.
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, ftruncateSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDemo } from './vendor/parse-demo.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const RECIPES = ['module-layering', 'python-module-layering', 'configuration-allowlist'];
const SECONDARY_FIELDS = ['cleanScore', 'driftScore', 'processExitCode'];

export const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');

/** True only when `moduleUrl` is the module Node started as its entry point. Node resolves the entry module's own
 * import.meta.url to its real path, while argv[1] keeps whatever path was typed, so comparing the two unresolved
 * (as this file and run.mjs did before erratum-02) made an invocation through a symlinked path skip main() and
 * exit 0 having checked nothing. Both sides are resolved to real paths here. A path that cannot be resolved is an
 * error, never a quiet "not the entry point": answering false there would skip main() and exit 0 the same way.
 * The one exception is argv[1] === '-', which is not a path: it is the marker Node leaves when the entry script is
 * read from stdin (`node --input-type=module -`), and a stdin script is never this module, which merely imports it.
 * argv[1] is resolved lexically here (path.resolve, then realpathSync) on purpose: Node itself resolves the entry
 * path that way before loading it, so this mirrors the module Node actually loaded. */
export function isEntryPoint(moduleUrl, argv1) {
  if (!argv1 || argv1 === '-') return false;
  const real = p => {
    try { return realpathSync(p); } catch (e) { throw new Error(`EXP 030: cannot resolve ${p} (${e.code ?? e.message}), so cannot tell whether this module is the entry point; refusing rather than skipping main()`); }
  };
  return real(fileURLToPath(moduleUrl)) === real(resolve(argv1));
}

/** Every *.json file under `dir`, any depth (the committed experiments/engine-version-delta/runs/ is flat; the CI
 * analyse job's downloaded-artifacts directory nests one subfolder per job) -- each parsed as one run.mjs record. */
export function loadRuns(dir) {
  return readRunFiles(dir).map(e => JSON.parse(e.bytes.toString('utf8')));
}

export const recipeFields = r => ({ passed: r.passed, cleanScore: r.cleanScore, driftScore: r.driftScore, violation: r.violation, processExitCode: r.processExitCode });
const sameRecipe = (a, b) => JSON.stringify(recipeFields(a)) === JSON.stringify(recipeFields(b));

/** Structural and identity checks on one run.mjs record, before any field of it is trusted (erratum-02.json #4, #5
 * and #2): (a) the record must be the schema run.mjs writes (schemaVersion 1) from the frozen runner
 * (preregistration.json#/harness/runner: ubuntu-latest, Node 22, so platform linux and a v22 Node); (b) for a record
 * naming one of the frozen arms, its package block must name that arm's package, version and frozen integrity -- the
 * top-level engine label alone is not identity, so a baseline record relabelled as a candidate is refused; (c) no
 * frozen recipe id may appear more than once in a job, and no other id may appear -- a duplicate would let a
 * contradictory second measurement be silently discarded by a first-match lookup. A recipe MISSING from a job is not
 * refused here: preregistration.json#/controls already decides it (a baseline rep that does not reproduce every
 * recipe is INVALID-HARNESS, a candidate rep that disagrees with its sibling reps is UNSTABLE), and turning it into a
 * refusal after the counted run would redefine a frozen decision outcome, which only a dated amendment may do;
 * (d) every processExitCode must be an exit status a process can report, an integer from 0 to 255 -- null means the
 * recipe's process timed out, was killed by a signal or never launched, an infrastructure fault the stopping rule
 * re-runs, never an experimental finding such as VERDICT-CHANGED (FORMAT). An engine no arm names is left to
 * groupByArm, which refuses it by name. Returns the (possibly empty) list. */
export function recordProblems(run, prereg) {
  const problems = [];
  const at = `${run.engine} rep ${run.rep}`;
  if (run.schemaVersion !== 1) problems.push(`${at}: record schemaVersion ${JSON.stringify(run.schemaVersion)} is not the schema run.mjs writes (1)`);
  if (run.experiment !== prereg.experiment.id) problems.push(`${at}: record names experiment ${JSON.stringify(run.experiment)}, not ${JSON.stringify(prereg.experiment.id)}`);
  if (run.platform !== 'linux') problems.push(`${at}: record platform ${JSON.stringify(run.platform)} is not the frozen runner's (ubuntu-latest, linux)`);
  if (typeof run.node !== 'string' || !/^v22\.\d+\.\d+$/.test(run.node)) problems.push(`${at}: record node ${JSON.stringify(run.node)} is not the frozen runner's Node 22`);
  const arm = prereg.arms.find(a => a.version === run.engine);
  if (arm) {
    const pkg = run.package ?? {};
    if (pkg.name !== arm.engine) problems.push(`${at}: package.name ${JSON.stringify(pkg.name)} is not the arm's package ${JSON.stringify(arm.engine)}`);
    if (pkg.version !== arm.version) problems.push(`${at}: package.version ${JSON.stringify(pkg.version)} contradicts the arm's frozen version ${JSON.stringify(arm.version)}`);
    for (const field of ['registryIntegrity', 'expectedIntegrity']) {
      if (pkg[field] !== arm.integrity) problems.push(`${at}: package.${field} ${JSON.stringify(pkg[field])} is not the arm's frozen integrity ${arm.integrity}`);
    }
    // Written by run.mjs from erratum-02 on (a sha512 of the tarball bytes it actually installed); the counted
    // run predates it, so it is checked whenever present and never invented for a record that lacks it.
    if ('tarballIntegrity' in pkg && pkg.tarballIntegrity !== arm.integrity) problems.push(`${at}: package.tarballIntegrity ${JSON.stringify(pkg.tarballIntegrity)} is not the arm's frozen integrity ${arm.integrity}`);
  }
  const recipes = Array.isArray(run.recipes) ? run.recipes : [];
  if (!Array.isArray(run.recipes)) problems.push(`${at}: record has no recipes array`);
  const seen = new Map();
  for (const r of recipes) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
  for (const [id, count] of seen) {
    if (!RECIPES.includes(id)) problems.push(`${at}: unexpected recipe id ${JSON.stringify(id)}, not one of the frozen recipes (${RECIPES.join(', ')})`);
    if (count > 1) problems.push(`${at}: recipe ${JSON.stringify(id)} appears ${count} times; a frozen recipe may appear at most once per job`);
  }
  for (const r of recipes) {
    const code = r.processExitCode;
    if (!Number.isInteger(code) || code < 0 || code > 255) problems.push(`${at} ${r.id}: processExitCode ${JSON.stringify(code)} is not an exit status a process can report (an integer from 0 to 255; null means the recipe's process timed out, was killed by a signal or never launched): a harness fault, not a verdict`);
  }
  return problems;
}

/** The set-level half of recordProblems (erratum-02.json #3/#4): package.tarballIntegrity is written by every
 * run.mjs from erratum-02 on and by none before it, so one set of records either all carry it (a later run) or none
 * do (the counted run). A mix means the records did not come from one run of one harness. */
export function recordSetProblems(runs) {
  const withTarball = runs.filter(run => run.package && 'tarballIntegrity' in run.package);
  if (withTarball.length === 0 || withTarball.length === runs.length) return [];
  return [`${withTarball.length} of ${runs.length} records carry package.tarballIntegrity and the rest do not: the records are not one run of one harness version`];
}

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
  const shapeProblems = [...runs.flatMap(run => recordProblems(run, prereg)), ...recordSetProblems(runs)];
  if (shapeProblems.length) throw new Error(`EXP 030: committed data is not a set of well-formed records for this record's frozen arms:\n${shapeProblems.join('\n')}`);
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

/** Every *.json file under `dir`, any depth, sorted, as a path relative to `dir` with '/' separators. */
export function listRunFiles(dir) {
  const files = [];
  const walk = d => { for (const name of readdirSync(d).sort()) { const p = join(d, name); statSync(p).isDirectory() ? walk(p) : name.endsWith('.json') && files.push(relative(dir, p).split(sep).join('/')); } };
  walk(dir);
  return files.sort();
}

/** sha256 of provenance.json as committed with erratum-02. Pinning it here puts provenance.json under the same
 * frozen chain as everything else (this file -> preregistration.json#/analysis/sha256 -> preregistration.sha256 ->
 * results.json): a record edited together with its listed hash, or a manifest stripped of its run, artifact or
 * results metadata, no longer passes on the strength of editing provenance.json alone. */
export const PROVENANCE_SHA256 = '64e046fea98999005bb3ab7784c62939aa31a8323e9ad077c55559efde8be062';

/** Every *.json file under `dir` (see listRunFiles) with its bytes, each file read exactly once. */
export function readRunFiles(dir, read = readFileSync) {
  return listRunFiles(dir).map(file => ({ file, bytes: read(join(dir, file)) }));
}

/** The counted-run binding (erratum-02.json #6): every record in `entries` ([{file, bytes}], from readRunFiles) must
 * be byte-for-byte one that provenance.json lists, by sha256, as the result.json of one of the counted run's own
 * uploaded artifacts -- no file missing, none extra, none altered, and no file listed twice. provenance.json itself
 * names the run id, attempt, head sha and each artifact's GitHub-reported digest, which a reader re-checks against
 * the GitHub API (results-note.md says how); this function checks the half that needs no network. Returns the
 * (possibly empty) list of problems. */
export function provenanceProblems(entries, provenance) {
  const problems = [];
  const records = Array.isArray(provenance.records) ? provenance.records : [];
  if (!Array.isArray(provenance.records) || records.length === 0) problems.push('provenance.json lists no records');
  const listed = new Map();
  for (const r of records) {
    if (listed.has(r.file)) problems.push(`provenance.json lists runs/${r.file} more than once`);
    else listed.set(r.file, r.sha256);
  }
  const present = entries.map(e => e.file);
  for (const { file, bytes } of entries) {
    if (!listed.has(file)) { problems.push(`runs/${file} is not one of the counted run's records listed in provenance.json`); continue; }
    const actual = sha256Hex(bytes);
    if (actual !== listed.get(file)) problems.push(`runs/${file} (sha256 ${actual}) is not the counted run's artifact bytes provenance.json lists (${listed.get(file)})`);
  }
  for (const file of listed.keys()) if (!present.includes(file)) problems.push(`provenance.json lists runs/${file}, which is missing`);
  return problems;
}

/** Reads the records under `runsDir` once, checks those bytes against `provenance` when one is given, and parses
 * the same bytes: what is analysed is exactly what was verified, never a second read of a file that may have
 * changed in between. Returns {problems, runs}; runs is empty whenever problems is not. */
export function verifiedRuns(runsDir, provenance, read = readFileSync) {
  const entries = readRunFiles(runsDir, read);
  const problems = provenance ? provenanceProblems(entries, provenance) : [];
  return { problems, runs: problems.length ? [] : entries.map(e => JSON.parse(e.bytes.toString('utf8'))) };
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

const USAGE = 'usage: analyse.mjs [--check] [--runs-dir <dir>] [--out <file>]';

/** Parses argv strictly: an unknown flag, a repeated flag or a flag missing its value is a usage error, never a
 * flag silently read as absent (which is how `--check --provenance`, value missing, used to skip provenance).
 * --check takes no other argument: preregistration.json#/analysis/check defines it on the committed runs/ and the
 * committed results.json, so `--check --out <a clean copy>` or `--check --runs-dir <a clean copy>` would report
 * "results.json recomputes exactly" without ever reading the committed file it names. */
export function parseArgs(argv) {
  const opts = { check: false, runsDir: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check' && !opts.check) { opts.check = true; continue; }
    const key = arg === '--runs-dir' ? 'runsDir' : arg === '--out' ? 'out' : null;
    if (!key || opts[key] !== null) throw new Error(`EXP 030: unexpected or repeated argument ${JSON.stringify(arg)}; ${USAGE}`);
    const value = argv[++i];
    if (typeof value !== 'string' || value === '' || value.startsWith('--')) throw new Error(`EXP 030: ${arg} needs a value; ${USAGE}`);
    opts[key] = value;
  }
  if (opts.check && (opts.runsDir !== null || opts.out !== null)) throw new Error(`EXP 030: --check takes no other argument: it checks the committed runs/ against the committed results.json; ${USAGE}`);
  return opts;
}

/** The real path of an existing `p`, resolved the way the kernel opens it: realpathSync.native, never
 * realpathSync or path.resolve(), which normalise '..' lexically first. For `<a symlinked dir>/../x` the kernel
 * follows the link before applying '..', so a lexical spelling can name a different file than the one opened. */
const kernelRealPath = p => realpathSync.native(p);

/** The stat of `p` (following links), or null when nothing is there: ENOENT, or ENOTDIR (a component of the path is
 * not a directory, so no file can be at it). Any other failure (EIO, EACCES, ELOOP, ...) is not evidence that
 * nothing is there, and every caller decides a guard from this answer, so it throws instead: a null there would make
 * the committed runs/ count as another directory (read without provenance.json) or let the pre-truncation check
 * pass, which is failing open (erratum-03 #2). Only for --out, which may legitimately not exist yet; a path that must
 * exist is read with statOf, and the committed results.json with committedResultsStat. */
const statOrNull = p => {
  try { return statSync(p); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw new Error(`EXP 030: cannot identify ${p} (${e.code ?? e.message}); refusing rather than treating it as absent`);
  }
};

/** The stat of `p` (following links), for a path that must exist: the resolved --runs-dir and --out's resolved
 * directory (both just resolved), this record's directory and its committed runs/ (part of this record, so always
 * present). Every failure throws, "not found" included: for such a path a failed stat is a fault or a race, never
 * evidence that it is some other directory, and a null here would make sameNode() answer "not the committed one"
 * (erratum-03 #2). */
const statOf = p => {
  try { return statSync(p); } catch (e) { throw new Error(`EXP 030: cannot identify ${p} (${e.code ?? e.message}); refusing rather than guessing whether it is the committed one`); }
};

/** The stat of the committed results.json, or null when it is absent (before a first result is committed). Whether
 * it exists is read from this directory's listing, never from a failed stat: a 'not found' from a stat can be a fault
 * or a race on a file that is there, and reading it as absent would let a hard link to the committed file pass as
 * another file and be rewritten (erratum-03 #2). The name is matched in any case, as isCommittedResults() matches a
 * new one (a case-insensitive volume keeps whatever case the file was stored under, and its stat is the same file),
 * preferring the exact name; the listed file is stat'd strictly. */
function committedResultsStat() {
  const names = readdirSync(HERE).filter(n => n.toLowerCase() === 'results.json');
  if (names.length === 0) return null;
  return statOf(join(HERE, names.includes('results.json') ? 'results.json' : names[0]));
}

/** True when two stats are the same file or directory: same device and inode. Path strings cannot decide this: a
 * case-insensitive volume, a firmlink (macOS /System/Volumes/Data/...) or a hard link gives one file several real
 * paths, so a guard comparing strings is bypassed by any of them. */
const sameNode = (a, b) => a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;

/** The real path `p` would be written at, resolved as the kernel resolves it: the file's own real path when it
 * exists, else the real path of its existing directory plus its final name. Throws, before anything is analysed,
 * when `p` ends in a path separator (basename() would drop it and name a different file than the kernel opens),
 * names an existing non-regular file such as a directory, names no file ('', '.', '..'), or has no existing
 * directory: a destination is never checked under one spelling and written under another, and main() writes
 * exactly the path this returns. */
export function realTarget(p) {
  const refuse = why => { throw new Error(`EXP 030: --out ${JSON.stringify(p)} ${why}; name a regular file in an existing directory`); };
  if (p.endsWith('/') || p.endsWith(sep)) refuse('ends in a path separator');
  const st = statOrNull(p);
  if (st) { if (!st.isFile()) refuse('is not a regular file'); return kernelRealPath(p); }
  const name = basename(p);
  if (name === '' || name === '.' || name === '..' || !existsSync(dirname(p))) refuse('has no existing directory to write it in');
  return join(kernelRealPath(dirname(p)), name);
}

/** Whether `target` (from realTarget) is, or would become, this record's committed results.json (`committed`: its
 * stat, or null when it is absent), decided by file identity (sameNode), never by comparing path strings. When the
 * committed file is absent, a new file named results.json in any case in this directory would become it; both
 * directories exist, so they are stat'd strictly. */
function isCommittedResults(target, committed) {
  const st = statOrNull(target);
  if (committed) return sameNode(st, committed);
  return st === null && sameNode(statOf(dirname(target)), statOf(HERE)) && basename(target).toLowerCase() === 'results.json';
}

/** Writes `text` to the already-resolved `target`: opened without following a symlink at its final component, then,
 * when `guardCommitted` is set, refused if the opened file is the committed results.json, as it is now or as main()
 * identified it (`committedAtCheck`), so a link or rename made after main()'s check cannot redirect the write and a
 * committed file moved away in between is still recognised; truncated only after that check, and written in full --
 * a short write is looped, never reported as success. */
function writeResolved(target, text, guardCommitted, committedAtCheck) {
  const fd = openSync(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o666);
  try {
    if (guardCommitted) {
      const opened = fstatSync(fd);
      if (sameNode(opened, committedAtCheck) || sameNode(opened, committedResultsStat())) throw new Error('the opened file is the committed results.json');
    }
    ftruncateSync(fd, 0);
    const bytes = Buffer.from(text, 'utf8');
    for (let off = 0; off < bytes.length;) {
      const n = writeSync(fd, bytes, off, bytes.length - off);
      if (n <= 0) throw new Error(`short write at byte ${off} of ${bytes.length}`);
      off += n;
    }
  } finally { closeSync(fd); }
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { console.error(e.message); return 1; }
  const committedRuns = join(HERE, 'runs');
  const runsDirArg = opts.runsDir ?? committedRuns;
  const outArg = opts.out ?? join(HERE, 'results.json');

  const preregText = readFileSync(join(HERE, 'preregistration.json'), 'utf8');
  const prereg = JSON.parse(preregText);
  const pinnedPreregHash = readFileSync(join(HERE, 'preregistration.sha256'), 'utf8').trim().split(/\s+/)[0];
  const analyseBytes = readFileSync(fileURLToPath(import.meta.url));
  const pinProblems = checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash: prereg.analysis.sha256 });
  if (pinProblems.length) { console.error(`EXP 030: ${pinProblems.join('; ')}`); return 1; }
  prereg.sha256 = pinnedPreregHash;

  if (!existsSync(runsDirArg)) { console.error(`EXP 030: runs directory ${runsDirArg} does not exist`); return 1; }
  // provenance.json binds the counted run's records. It is checked by --check (which reads only the committed runs/)
  // and in any mode whose --runs-dir resolves to the committed runs/ (a symlinked alias or '..' spelling included).
  // Any other --runs-dir is the CI analyse job's shape, read without it: a new run's records, which no provenance
  // file could list in advance (a directory that merely nests a link to runs/ among its own files is such a
  // directory too). That mode refuses to write the committed results.json when --out is absent or is that file by
  // any spelling: directly, through '..', a symlink, '..' after a symlinked directory, a hard link, another case on
  // a case-insensitive volume or a firmlinked path. --check, which recomputes the committed results.json from the
  // counted records, stays the backstop.
  // Both the classification and every later read and write use the kernel-resolved paths computed here, never the
  // argument strings again (a '..' after a symlinked directory resolves differently lexically than on disk), and
  // "is it the committed runs/ / results.json" is decided by device and inode, never by comparing path strings.
  // Every identity is read successfully or the run is refused (erratum-03 #2). With --runs-dir omitted the directory
  // is the committed runs/ by construction, so it needs provenance.json whatever a stat says; a named --runs-dir and
  // the committed runs/ must both exist, so each is stat'd strictly; the committed results.json's existence comes
  // from its directory's listing; and statOrNull answers "absent" only for an --out where nothing is.
  let runsDir, readsCommittedRuns, outPath, committedResults, writesCommittedResults;
  try {
    runsDir = kernelRealPath(runsDirArg);
    const runsStat = statOf(runsDir);
    readsCommittedRuns = opts.runsDir === null || sameNode(runsStat, statOf(committedRuns));
    outPath = realTarget(outArg);
    committedResults = committedResultsStat();
    writesCommittedResults = !opts.check && !readsCommittedRuns && isCommittedResults(outPath, committedResults);
  } catch (e) { console.error(e.message.startsWith('EXP 030:') ? e.message : `EXP 030: ${e.message}`); return 1; }
  const needsProvenance = opts.check || readsCommittedRuns;
  const guardCommitted = !opts.check && !readsCommittedRuns;
  if (writesCommittedResults) {
    console.error(`EXP 030: refusing to write the committed results.json from ${runsDirArg}, which is not the committed runs/ (its records are not bound to the counted run); name another file with --out`);
    return 1;
  }

  let provenance = null;
  if (needsProvenance) {
    const provenancePath = join(HERE, 'provenance.json');
    if (!existsSync(provenancePath)) { console.error(`EXP 030: ${provenancePath} is missing; the records cannot be bound to the counted run`); return 1; }
    const provenanceBytes = readFileSync(provenancePath);
    const actual = sha256Hex(provenanceBytes);
    if (actual !== PROVENANCE_SHA256) { console.error(`EXP 030: provenance.json (sha256 ${actual}) no longer matches its pin in analyse.mjs (${PROVENANCE_SHA256})`); return 1; }
    provenance = JSON.parse(provenanceBytes.toString('utf8'));
  }
  const { problems: provProblems, runs } = verifiedRuns(runsDir, provenance);
  if (provProblems.length) { console.error(`EXP 030: ${provProblems.join('; ')}`); return 1; }

  const result = analyse(runs, prereg);
  const text = JSON.stringify(result, null, 2) + '\n';

  if (opts.check) {
    if (!existsSync(outPath) || readFileSync(outPath, 'utf8') !== text) { console.error('EXP 030: results.json is not what the frozen analysis computes from the committed runs/'); return 1; }
    console.log('EXP 030: results.json recomputes exactly');
    console.log(summaryTable(result));
    return 0;
  }
  try { writeResolved(outPath, text, guardCommitted, committedResults); } catch (e) { console.error(`EXP 030: cannot write ${outPath} (${e.code ?? e.message})`); return 1; }
  console.log(`EXP 030: wrote ${outArg}`);
  console.log(summaryTable(result));
  return 0;
}

if (isEntryPoint(import.meta.url, process.argv[1])) process.exit(main(process.argv.slice(2)));
