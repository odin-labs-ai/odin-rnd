// The claim-check kit (docs/claim-checks.md): one pre-registered, bounded check of one public claim about one tool,
// frozen by sha256 before it runs, run once with no network, and published as a receipt with a machine-independent
// hash. This module holds the parts every check shares, so a new check is a data folder, never a new script:
//
//   loadProof(file)              the pre-registration (experiments/<slug>/proof.json) and its exact bytes
//   preregProblems(proof, ...)   every way it is not an honest odin-claim-check v1: the schema
//                                (scripts/schemas/odin-claim-check-v1.schema.json), its sha256sum pin beside it (the
//                                lab kit's pin reader), its frozen corpus by sha256, thresholds that add up, the freeze
//                                sentence, a zero-model-call spend envelope, and no money figure
//   decide(thresholds, counts)   the verdict rule, on whole counts only: held, refuted or inconclusive
//   treeSha256(dir)              the tool pin: sha256 of the sorted list of every file of the package and its sha256
//   recordHash(record)           sha256 of the lab record's canonical JSON (scripts/lab-record.mjs canonical()) of
//                                { format, version, check, fixture, command, inputs, result }: what ran and what it
//                                found, never where or when, so two machines that ran the same thing hold the same hash
//   recordProblems(record, ...)  every way a run record is not an honest odin-claim-check-record v1: it re-checks the
//                                pre-registration and its corpus, derives every count from the per-case outcomes, checks
//                                the runner input against the runner files at the record's commit (by the runner file
//                                list of that commit, read from the commit's own objects, never the working tree) and,
//                                for a counted run of a real tool, that the record's own runner, machine class, image
//                                and network fields are the pre-registered ones (what the record says)
//   provenanceProblems(record, runs)
//                                for a counted run of a real tool: the GitHub run the record names (and every listed
//                                repeat) is a successful workflow_dispatch of the claim-check workflow on main in this
//                                repository, at the record's commit, with ranAt inside it (fetchRuns reads the runs
//                                from the GitHub API; the bytes of the record are not compared with the run's artifact)
//   licenceTextProblems(...)     a licence reading authorises naming a tool only when the file it read is a file of the
//                                pinned package whose sha256 is the reading's textSha256
//   frozenProblems(baseRef)      every merged check whose pre-registration, pin or corpus changed since baseRef without
//                                a committed, valid, dated amendment record that names the changed files (the merge is
//                                the freeze); amendmentProblems says what a valid one is
//   pageDirProblems(root)        a committed receipt page belongs to a check with a committed record, and is its only file
//
// The runner is scripts/claim-check-run.mjs; the receipt page is scripts/claim-check-page.mjs.
//
//   node scripts/claim-check.mjs check <proof.json> ...   exit 1 with every reason when a pre-registration is refused,
//                                                         or a receipt page under site/claim-checks/ has no record
//   node scripts/claim-check.mjs pin <proof.json> [--amendment <file>]
//                                                         write its sha256sum pin. An existing pin is never overwritten,
//                                                         unless --amendment names a dated amendment record beside it
//                                                         (amendments/YYYY-MM-DD-<what>.md): the merge is the freeze
//   node scripts/claim-check.mjs frozen <base ref>        exit 1 when a check merged at <base ref> changed without one
//   node scripts/claim-check.mjs record <record.json> ... exit 1 when a committed record is not an honest counted run,
//                                                         its run is not a claim-check dispatch from main (GitHub API),
//                                                         or its committed receipt page is not the page it builds
//   node scripts/claim-check.mjs tree <dir>               print the tool pin of an unpacked package
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './json-schema-lite.mjs';
import { canonical, numberSpellingProblems } from './lab-record.mjs';
export { numberSpellingProblems };
import { realInstant, sidecarPinProblems } from './lab-kit.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '..');
const schema = name => JSON.parse(readFileSync(join(here, 'schemas', name), 'utf8'));
export const PREREG_SCHEMA = schema('odin-claim-check-v1.schema.json');
export const CORPUS_SCHEMA = schema('odin-claim-check-corpus-v1.schema.json');
export const RECORD_SCHEMA = schema('odin-claim-check-record-v1.schema.json');

export const RECORD_FORMAT = 'odin-claim-check-record';
/** The one command of every claim check, in words (never a path): the record names what ran, not where it lives. */
export const COMMAND = "the claim check's own runner";
/** The record's inputs, by role, sorted: the frozen corpus, the pre-registration, the runner and the tool. */
export const ROLES = ['corpus', 'preregistration', 'runner', 'tool'];
/**
 * The runner file list: the files whose bytes the runner role pins (every module the runner imports, every data file
 * those modules read as they load, the three claim-check schemas and the list itself). It is a file of the repository,
 * not a constant of this module, so a record is checked against the list as it was at the record's commit.
 * scripts/claim-check.test.mjs checks that the list covers the runner's whole import graph, and that the runner runs
 * from a copy holding only the listed files and the fixture.
 */
export const RUNNER_LIST = 'scripts/claim-check-runner-files.json';
const SAFE_PATH = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
/** The paths a runner file list holds, or null when the bytes are not a list of plain repository paths, each once. */
export function runnerFilesOf(bytes) {
  let files;
  try { ({ files } = JSON.parse(bytes)); } catch { return null; }
  if (!Array.isArray(files) || !files.length || !files.every(f => typeof f === 'string' && SAFE_PATH.test(f)) || new Set(files).size !== files.length) return null;
  return files;
}
const listedHere = runnerFilesOf(readFileSync(join(REPO_ROOT, RUNNER_LIST)));
if (!listedHere) throw new Error(`claim-check: ${RUNNER_LIST} is not a list of repository paths`);
/** The runner files of this checkout. */
export const RUNNER_FILES = listedHere;
/** Each tool's licence reading, by termsRef. */
export const TERMS_FILE = 'site/data/claim-checks/tool-terms.json';
/** A dated amendment record, kept in experiments/<slug>/amendments/: the only way to change a check after its merge. */
export const AMENDMENT = /^\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*\.md$/;
/** The files of a merged check that the merge freezes. */
export const FROZEN_FILES = ['proof.json', 'proof.json.sha256', 'corpus.json'];
/** The fields of an amendment record, each on its own line as "<Field>: <value>", each exactly once. */
export const AMENDMENT_FIELDS = ['Check', 'Date', 'Changes', 'Why'];
/** The fewest characters an amendment's Why may hold: a reason, not a placeholder. */
export const AMENDMENT_WHY_MIN = 40;
/** The public repository a counted run is made in, and the one workflow that makes it. */
export const REPOSITORY = 'odin-labs-ai/odin-rnd';
export const WORKFLOW_PATH = '.github/workflows/claim-check.yml';
/** Where a check's receipt page is committed: site/claim-checks/<slug>/index.html, and nothing else in that folder. */
export const PAGES_DIR = 'site/claim-checks';
export const pagePathOf = slug => `${PAGES_DIR}/${slug}/index.html`;
/** The runner classes a record may name, and the one machine class of each (a class, never a host name). */
export const CLASS_OF = { 'github-hosted': 'ubuntu-latest', laptop: 'mac', elsewhere: 'other' };
/** The words every pre-registration's notBefore must hold. */
export const FREEZE = 'The merge is the freeze';
/** The fixture the kit's tests and the fixture receipt page run: an authored stub, never a real tool. */
export const FIXTURE_SLUG = 'fixture-stub';
export const FIXTURE_PROOF = 'scripts/fixtures/claim-check/proof.json';
export const proofPathOf = slug => (slug === FIXTURE_SLUG ? FIXTURE_PROOF : `experiments/${slug}/proof.json`);

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// The no-money rule is the lab bar's (docs/lab-bar.md). A blueprint cannot share one pattern between rules, so the bar
// holds a copy per path; the claim-check copies (the page, the record under site/data and the committed record) must be
// the same pattern, or this module refuses to load. The page builder, the pre-registration check and the record check
// all read that one pattern. scripts/labs-bar-blueprint.test.mjs holds every money copy of the bar equal.
export const MONEY_RULES = ['no-money-figure-on-a-claim-check-page', 'no-money-figure-in-a-claim-check-record', 'no-money-figure-in-a-committed-claim-check-record'];
/** The one claim-check money pattern of the lab bar `bar`: throws when a copy is missing or differs from the first. */
export function barMoneyPattern(bar) {
  const patterns = MONEY_RULES.map(id => {
    const c = bar.constraints.find(x => x.id === id);
    if (!c || typeof c.pattern !== 'string') throw new Error(`claim-check: the lab bar has no constraint ${id}`);
    return c.pattern;
  });
  MONEY_RULES.forEach((id, i) => { if (patterns[i] !== patterns[0]) throw new Error(`claim-check: the lab bar's ${id} is not the pattern of ${MONEY_RULES[0]}; the claim-check money rules are one rule`); });
  return new RegExp(patterns[0]);
}
const MONEY = barMoneyPattern(JSON.parse(readFileSync(join(REPO_ROOT, '.ai/blueprints/rnd-labs-bar.engineering-blueprint.json'), 'utf8')));
export const MONEY_ON_A_PAGE = MONEY;
export const MONEY_IN_A_RECORD = MONEY;

/** Every string under `value` that holds a money figure, as "<where>#<pointer>: a money figure". */
export function moneyProblems(value, where, at = '') {
  if (typeof value === 'string') return value.split('\n').some(line => MONEY_IN_A_RECORD.test(line) || MONEY_IN_A_RECORD.test(JSON.stringify(line))) ? [`${where}#${at || '/'}: a money figure (docs/lab-bar.md: none on a claim-check page or record)`] : [];
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => moneyProblems(v, where, `${at}/${k}`));
  return [];
}

/** The pre-registration and its exact bytes. */
export function loadProof(file) {
  const bytes = readFileSync(file);
  return { proof: JSON.parse(bytes), bytes };
}

/** The frozen corpus a pre-registration names, read from the repository (or `root`), with its bytes. */
export function loadCorpus(proof, root = REPO_ROOT) {
  const bytes = readFileSync(join(root, proof.corpus.file));
  return { corpus: JSON.parse(bytes), bytes };
}

/** Every way `proof` is not an honest odin-claim-check v1 (empty when it is one). */
export function preregProblems(proof, { file = 'proof.json', root = REPO_ROOT, checkPin = true } = {}) {
  const where = file;
  const shape = validate(PREREG_SCHEMA, proof).map(p => `${where}#${p}`);
  if (shape.length) return shape;
  const problems = [];
  if (checkPin) {
    const bytes = readFileSync(file);
    problems.push(...numberSpellingProblems(bytes.toString('utf8'), where));
    problems.push(...sidecarPinProblems(dirname(file), bytes, { pinFile: `${basename(file)}.sha256`, file: basename(file), vendor: `node scripts/claim-check.mjs pin ${file} (before the merge only)` }).map(p => `pin: ${p}`));
  }
  if (!proof.notBefore.includes(FREEZE)) problems.push(`${where}#/notBefore: must say "${FREEZE}": nothing counted runs before this record is merged`);
  if (proof.spendEnvelope.modelCalls !== 0) problems.push(`${where}#/spendEnvelope/modelCalls: kit v1 runs zero-model-call checks only; a check that calls a model needs a spend envelope and ledger of its own (a new kit version)`);
  problems.push(...moneyProblems(proof, where));

  const fixture = proof.fixture;
  if (fixture !== (proof.slug === FIXTURE_SLUG) || fixture !== (proof.tool.kind === 'fixture-function')) problems.push(`${where}#/fixture: a fixture is the kit's own stub (slug ${FIXTURE_SLUG}, a fixture-function tool), and nothing else is`);
  if (fixture ? proof.tool.termsRef !== null || proof.tool.integrity !== null || typeof proof.tool.path !== 'string' : typeof proof.tool.termsRef !== 'string' || typeof proof.tool.integrity !== 'string' || proof.tool.path !== null) {
    problems.push(`${where}#/tool: a real tool names its licence reading (termsRef) and its registry integrity and no path; the fixture has a repository path and neither`);
  } else if (!fixture) {
    let tools;
    try { tools = JSON.parse(readFileSync(join(root, TERMS_FILE), 'utf8')).tools ?? {}; } catch (e) { tools = null; problems.push(`${where}#/tool/termsRef: ${TERMS_FILE} cannot be read (${e.code ?? e.message})`); }
    if (!tools || typeof tools !== 'object' || Array.isArray(tools) || !Object.hasOwn(tools, proof.tool.termsRef)) problems.push(`${where}#/tool/termsRef: ${TERMS_FILE} has no reading named ${proof.tool.termsRef}`);
  }

  const t = proof.thresholds, n = proof.corpus.cases;
  if (!(t.refutedBelow <= t.heldAtLeast && t.heldAtLeast <= n && t.classRefutedAtMost < t.classHeldAtLeast)) {
    problems.push(`${where}#/thresholds: they must add up: refutedBelow <= heldAtLeast <= the ${n} cases, and classRefutedAtMost < classHeldAtLeast`);
  }

  let corpus, bytes;
  try { ({ corpus, bytes } = loadCorpus(proof, root)); } catch (e) { return [...problems, `${where}#/corpus/file: the corpus cannot be read (${e.code ?? e.message})`]; }
  if (sha256(bytes) !== proof.corpus.sha256) problems.push(`${where}#/corpus/sha256: not the sha256 of the corpus file (${sha256(bytes)})`);
  const shapeC = validate(CORPUS_SCHEMA, corpus).map(p => `${proof.corpus.file}#${p}`);
  if (shapeC.length) return [...problems, ...shapeC];
  if (corpus.check !== proof.slug) problems.push(`${proof.corpus.file}#/check: the corpus is for ${corpus.check}, not ${proof.slug}`);
  if (corpus.cases.length !== n) problems.push(`${where}#/corpus/cases: ${corpus.cases.length} cases in the corpus, ${n} pre-registered`);
  if (corpus.classes.length !== proof.corpus.classes) problems.push(`${where}#/corpus/classes: ${corpus.classes.length} classes in the corpus, ${proof.corpus.classes} pre-registered`);
  const ids = corpus.classes.map(c => c.id);
  if (ids.join('\n') !== [...new Set(ids)].sort().join('\n')) problems.push(`${proof.corpus.file}#/classes: class ids must be unique and sorted`);
  const caseIds = corpus.cases.map(c => c.id);
  if (new Set(caseIds).size !== caseIds.length) problems.push(`${proof.corpus.file}#/cases: case ids must be unique`);
  for (const c of corpus.cases) if (!ids.includes(c.class)) problems.push(`${proof.corpus.file}#/cases/${c.id}: class ${c.class} is not one of the corpus classes`);
  for (const id of ids) if (!corpus.cases.some(c => c.class === id)) problems.push(`${proof.corpus.file}#/classes/${id}: no case`);
  for (const id of ids) if (corpus.cases.filter(c => c.class === id).length < t.classHeldAtLeast) problems.push(`${where}#/thresholds: class ${id} has fewer cases than classHeldAtLeast`);
  for (const c of corpus.classes) if (!proof.claim.source.quote.includes(c.claimLine)) problems.push(`${proof.corpus.file}#/classes/${c.id}: its claim line is not in the quoted claim`);
  return problems;
}

/**
 * The verdict, from whole counts only. Refuted: fewer cases fixed than refutedBelow, or a listed class fixed in no
 * more than classRefutedAtMost of its cases. Held: at least heldAtLeast fixed and every class at least
 * classHeldAtLeast. Anything else is inconclusive.
 */
export function decide(t, { fixed, classes }) {
  if (fixed < t.refutedBelow || classes.some(c => c.fixed <= t.classRefutedAtMost)) return 'refuted';
  if (fixed >= t.heldAtLeast && classes.every(c => c.fixed >= t.classHeldAtLeast)) return 'held';
  return 'inconclusive';
}

function filesUnder(dir, at = '') {
  return readdirSync(join(dir, at), { withFileTypes: true }).flatMap(e => {
    const rel = at ? `${at}/${e.name}` : e.name;
    if (e.name === 'node_modules') throw new Error(`claim-check: ${rel}: a pinned tool with node_modules (bundled dependencies) is not supported in kit v1`);
    if (e.isSymbolicLink()) throw new Error(`claim-check: ${rel} is a symbolic link; a pinned tool is plain files`);
    if (e.isDirectory()) return filesUnder(dir, rel);
    if (e.isFile()) return [rel];
    throw new Error(`claim-check: ${rel} is not a plain file`);
  });
}

/**
 * The tool pin: sha256 of the canonical JSON of [{ path, sha256 }] for every file of the unpacked package, sorted by
 * path ("/" on every OS). A package with a node_modules folder anywhere (bundled dependencies) is refused, never
 * pinned without it: kit v1 pins a package that is plain files and nothing else.
 */
export function treeSha256(dir) {
  const files = filesUnder(dir).sort().map(path => ({ path, sha256: sha256(readFileSync(join(dir, ...path.split('/')))) }));
  if (!files.length) throw new Error('claim-check: the tool folder holds no file');
  return sha256(canonical(files));
}

/**
 * The runner role: sha256 of the canonical JSON of the runner files and their sha256, in the order of the runner file
 * list of the checkout at `root`. Throws when that list cannot be read.
 */
export function runnerSha256(root = REPO_ROOT) {
  const files = runnerFilesOf(readFileSync(join(root, RUNNER_LIST)));
  if (!files) throw new Error(`claim-check: ${RUNNER_LIST} is not a list of repository paths`);
  return sha256(canonical(files.map(path => ({ path, sha256: sha256(readFileSync(join(root, path))) }))));
}

const git = (root, args) => spawnSync('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024 });

/**
 * The runner role as it was at commit `sha` of the checkout at `root`: the runner file list of that commit and the
 * bytes of the files it names, always read from the commit's own objects with git show, also when `sha` is the
 * checkout's HEAD: an uncommitted change in the working tree is never attributed to a commit. Never the list of this
 * module: a later change to the list neither invalidates an older record nor validates one. null when the commit, its
 * list or a file cannot be read (a commit that is not in this clone, or one from before the list existed).
 */
export function runnerSha256At(sha, root = REPO_ROOT) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) return null;
  const show = path => { const r = git(root, ['show', `${sha}:${path}`]); return r.status === 0 ? r.stdout : null; };
  const list = show(RUNNER_LIST);
  const paths = list && runnerFilesOf(list);
  if (!paths) return null;
  const files = [];
  for (const path of paths) {
    const bytes = show(path);
    if (bytes === null) return null;
    files.push({ path, sha256: sha256(bytes) });
  }
  return sha256(canonical(files));
}

/** The hash core: what ran and what it found. */
export const recordCore = ({ format, version, check, fixture, command, inputs, result }) => ({ format, version, check, fixture, command, inputs, result });
export const recordHash = record => sha256(canonical(recordCore(record)));

/**
 * Every way `record` is not an honest run of the pre-registration at `proofPath` (empty when it is one).
 *
 * The pre-registration is checked again first (its schema, its pin and the sha256 of the corpus bytes under `root`), so
 * every consumer of a record re-checks what it rests on. Every count is derived from the per-case outcomes and the
 * corpus classes, never taken from the record. The runner input must be the runner files at the record's commit, by
 * the runner file list of that commit, read in the checkout at `root`.
 * `counted`: the record is a counted run of a real check (a committed record, or one a receipt page is built from), so
 * its own runner, machine class, image and network fields must be the pre-registered ones: the GitHub-hosted runner
 * class, the pinned image, the network. This checks what the record says; it does not prove where the run happened.
 */
export function recordProblems(record, { proofPath, root = REPO_ROOT, counted = false, now = new Date(), where = 'record' } = {}) {
  const shape = [...validate(RECORD_SCHEMA, record).map(p => `${where}#${p}`), ...moneyProblems(record, where)];
  if (shape.length) return shape;
  const problems = [];
  const at = (pointer, reason) => problems.push(`${where}#${pointer}: ${reason}`);
  problems.push(...numberSpellingProblems(JSON.stringify(record), where));
  const want = recordHash(record);
  if (record.recordHash !== want) at('/recordHash', `not the hash of what the record says ran (${want})`);
  if (record.inputs.map(i => i.role).join('\n') !== ROLES.join('\n')) at('/inputs', `not the roles ${ROLES.join(', ')}, in that order`);

  const { proof, bytes } = loadProof(proofPath);
  const prereg = preregProblems(proof, { file: proofPath, root });
  if (prereg.length) return [...problems, ...prereg.map(p => `${where}: the pre-registration is refused: ${p}`)];
  if (resolve(proofPath) !== resolve(root, proofPathOf(proof.slug))) at('/check', 'the registration is not at its canonical slug location');
  for (const path of [proofPathOf(proof.slug), `${proofPathOf(proof.slug)}.sha256`, proof.corpus.file]) {
    const frozen = git(root, ['show', `${record.commit.sha}:${path}`]);
    if (frozen.status !== 0 || !frozen.stdout.equals(readFileSync(join(root, path)))) at('/commit', `frozen input ${path} differs from or is absent at the dispatched revision`);
  }
  const input = role => record.inputs.find(i => i.role === role)?.sha256;
  if (record.check !== proof.slug) at('/check', `not the pre-registered check ${proof.slug}`);
  if (record.fixture !== proof.fixture) at('/fixture', 'not what the pre-registration says');
  if (input('preregistration') !== sha256(bytes)) at('/inputs', 'the preregistration is not the sha256 of the pre-registration file');
  if (input('corpus') !== proof.corpus.sha256) at('/inputs', 'the corpus is not the pre-registered corpus');
  if (input('tool') !== proof.tool.sha256) at('/inputs', 'the tool is not the pinned tool');
  const runner = runnerSha256At(record.commit.sha, root);
  if (runner === null) at('/commit', 'the runner files cannot be read at this commit (it is not in this clone, the clone is shallow, or the commit has no runner file list)');
  else if (input('runner') !== runner) at('/inputs', `the runner is not the sha256 of the runner files at the record's commit (${runner})`);

  const r = record.result;
  const { corpus } = loadCorpus(proof, root);
  if (r.cases !== proof.corpus.cases) at('/result/cases', `not the ${proof.corpus.cases} pre-registered cases`);
  if (r.classes.reduce((s, c) => s + c.fixed, 0) !== r.fixed || r.classes.reduce((s, c) => s + c.cases, 0) !== r.cases) at('/result/classes', 'the classes do not add up to the totals');
  if (r.classes.some(c => c.fixed > c.cases)) at('/result/classes', 'a class fixed more cases than it has');
  if (r.classes.map(c => c.class).join('\n') !== corpus.classes.map(c => c.id).join('\n') || r.classes.length !== proof.corpus.classes) {
    at('/result/classes', `not the ${proof.corpus.classes} corpus classes, in corpus order`);
  }
  if (r.outcomes.map(o => o.id).join('\n') !== corpus.cases.map(c => c.id).join('\n')) at('/result/outcomes', 'not one outcome per corpus case, in corpus order');
  else {
    if (r.outcomesSha256 !== sha256(canonical(r.outcomes))) at('/result/outcomesSha256', 'not the sha256 of the outcomes');
    if (r.outcomes.some(o => o.fixed && o.outputSha256 === null)) at('/result/outcomes', 'a case with no output is fixed');
    const fixedIds = new Set(r.outcomes.filter(o => o.fixed).map(o => o.id));
    const derived = corpus.classes.map(k => {
      const mine = corpus.cases.filter(c => c.class === k.id);
      return { class: k.id, fixed: mine.filter(c => fixedIds.has(c.id)).length, cases: mine.length };
    });
    if (r.fixed !== fixedIds.size || r.cases !== corpus.cases.length) at('/result/fixed', `not what the outcomes give (${fixedIds.size} of ${corpus.cases.length})`);
    derived.forEach((d, i) => {
      const c = r.classes[i];
      if (!c || c.class !== d.class || c.fixed !== d.fixed || c.cases !== d.cases) at(`/result/classes/${i}`, `not what the outcomes give for the corpus class ${d.class} (${d.fixed} of ${d.cases})`);
    });
  }
  if (r.verdict !== decide(proof.thresholds, r)) at('/result/verdict', `not what the pre-registered rule gives (${decide(proof.thresholds, r)})`);
  if (r.modelCalls !== proof.spendEnvelope.modelCalls) at('/result/modelCalls', 'not the pre-registered spend envelope');

  const ran = realInstant(record.ranAt);
  if (!ran) at('/ranAt', 'not a real date and time');
  else if (ran > now) at('/ranAt', 'after the check');
  if (CLASS_OF[record.runner] !== record.machineClass) at('/machineClass', `not the machine class of the ${record.runner} runner`);
  if (record.runner === 'github-hosted' && (record.image !== proof.runner.image || record.network !== 'none')) at('/image', 'a hosted run is the pinned image with no network');
  if (counted && !proof.fixture) {
    if (record.runner !== 'github-hosted') at('/runner', 'a counted record names the GitHub-hosted runner, as pre-registered');
    if (record.machineClass !== proof.runner.machineClass) at('/machineClass', `a counted record names the pre-registered machine class ${proof.runner.machineClass}`);
    if (record.image !== proof.runner.image) at('/image', 'a counted record names the pinned image');
    if (record.network !== proof.runner.network) at('/network', `a counted record names the pre-registered network (${proof.runner.network})`);
  }

  // Runs are told apart by their run id and attempt, never by machine class: a repeat through the same workflow runs
  // on the same class.
  const runKey = x => `${x.run.id}.${x.run.attempt}`;
  const seen = new Set([runKey(record)]);
  for (const [list, same] of [['replicatedOn', true], ['differedOn', false]]) {
    record[list].forEach((x, i) => {
      if (seen.has(runKey(x))) at(`/${list}/${i}/run`, 'this record or another listed run already has this run id and attempt');
      seen.add(runKey(x));
      if ((x.recordHash === record.recordHash) !== same) at(`/${list}/${i}/recordHash`, same ? 'a replica with a different recordHash is not a replication' : 'a run with the same recordHash did not differ');
    });
  }
  return problems;
}

/**
 * The GitHub runs a counted record rests on, as { id, attempt, own }: the record's own run (own: true) and every
 * listed repeat. Each is checked against the GitHub API (fetchRuns, provenanceProblems).
 */
export const runsOf = record => [
  { id: String(record.run.id), attempt: record.run.attempt, own: true },
  ...[...record.replicatedOn, ...record.differedOn].map(x => ({ id: String(x.run.id), attempt: x.run.attempt, own: false })),
];
const runKeyOf = ({ id, attempt }) => `${id}.${attempt}`;

/**
 * Reads every run a record rests on from the GitHub REST API (GET /repos/<repository>/actions/runs/<id>/attempts/<n>,
 * readable without a token for a public repository). Returns { runs: Map("<id>.<attempt>" -> the API's run object),
 * problems }: a run that cannot be read is a problem, never a pass. `fetch` is injectable so the tests need no network.
 */
export async function fetchRuns(record, { fetch: get = globalThis.fetch, api = 'https://api.github.com', repository = REPOSITORY } = {}) {
  const runs = new Map(), problems = [];
  for (const run of runsOf(record)) {
    if (!/^[0-9]{1,20}$/.test(run.id) || !Number.isInteger(run.attempt) || run.attempt < 1) { problems.push(`run ${run.id}.${run.attempt}: not a run id and attempt`); continue; }
    const url = `${api}/repos/${repository}/actions/runs/${run.id}/attempts/${run.attempt}`;
    try {
      const res = await get(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'claim-check-provenance' } });
      if (!res.ok) { problems.push(`run ${runKeyOf(run)}: GitHub answered HTTP ${res.status}; the run cannot be checked`); continue; }
      runs.set(runKeyOf(run), await res.json());
    } catch (e) {
      problems.push(`run ${runKeyOf(run)}: cannot be read from GitHub (${e.message}); the run cannot be checked`);
    }
  }
  return { runs, problems };
}

const whole = iso => (typeof iso === 'string' ? realInstant(iso.replace(/\.\d+Z$/, 'Z')) : null);

/**
 * Every way the GitHub runs `runs` (a Map from fetchRuns) fail to show that `record` came out of the claim-check
 * workflow, dispatched on main of this repository. For the record's own run: the run attempt exists, it is the
 * workflow at WORKFLOW_PATH, its event is workflow_dispatch, its branch is main, its commit is the record's commit, it
 * completed with success, and the record's ranAt lies between the run's start and its last update. For every listed
 * repeat: the same, except the commit and ranAt, which a repeat entry does not carry.
 *
 * The trust boundary, exactly: this trusts the GitHub API's answer about the run. It does not compare the record's
 * bytes with the record the run kept as its artifact (reading an artifact needs a token), and the API does not show
 * which check the dispatch named; that the record is what such a run computes is what `--reproduce` (anyone's re-run,
 * compared by recordHash) checks.
 */
export function provenanceProblems(record, runs, { repository = REPOSITORY, workflow = WORKFLOW_PATH } = {}) {
  if (!(runs instanceof Map)) return ['provenance: the GitHub runs were not read, so the record\'s run cannot be checked'];
  const problems = [];
  for (const want of runsOf(record)) {
    const at = `run ${runKeyOf(want)}${want.own ? '' : ' (a listed repeat)'}`;
    const run = runs.get(runKeyOf(want));
    if (!run || typeof run !== 'object') { problems.push(`${at}: not read from GitHub`); continue; }
    if (String(run.id) !== want.id || run.run_attempt !== want.attempt) problems.push(`${at}: GitHub has run ${run.id} attempt ${run.run_attempt}, not this one`);
    if (run.repository?.full_name !== repository || run.head_repository?.full_name !== repository) problems.push(`${at}: not a run of ${repository}`);
    if (run.path !== workflow) problems.push(`${at}: a run of ${run.path}, not of ${workflow}`);
    if (run.event !== 'workflow_dispatch') problems.push(`${at}: started by ${run.event}, not workflow_dispatch`);
    if (run.head_branch !== 'main') problems.push(`${at}: on ${run.head_branch}, not main`);
    if (run.status !== 'completed' || run.conclusion !== 'success') problems.push(`${at}: ${run.status}/${run.conclusion}, not completed with success`);
    if (!want.own) continue;
    if (run.head_sha !== record.commit.sha) problems.push(`${at}: ran at commit ${run.head_sha}, not the record's commit ${record.commit.sha}`);
    const started = whole(run.run_started_at), updated = whole(run.updated_at), ran = whole(record.ranAt);
    if (!started || !updated || !ran || ran < started || ran > updated) problems.push(`${at}: the record's ranAt ${record.ranAt} is not inside the run (${run.run_started_at} to ${run.updated_at})`);
  }
  return problems;
}

/** The pinned package, fetched with npm pack, its registry integrity checked, unpacked into `dir`. */
export function fetchTool(proof, dir) {
  const run = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
    if (r.status !== 0) throw new Error(`claim-check: ${cmd} ${args[0]} failed (${r.status}): ${(r.stderr || r.error?.message || '').trim().slice(0, 400)}`);
    return r.stdout;
  };
  const packs = mkdtempSync(join(tmpdir(), 'claim-check-pack-'));
  try {
    run('npm', ['pack', `${proof.tool.package}@${proof.tool.version}`, '--pack-destination', packs, '--silent', '--ignore-scripts'], { cwd: packs });
    const [tgz] = readdirSync(packs).filter(f => f.endsWith('.tgz'));
    if (!tgz) throw new Error('claim-check: npm pack wrote no tarball');
    const bytes = readFileSync(join(packs, tgz));
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (integrity !== proof.tool.integrity) throw new Error(`claim-check: the tarball is not the pinned package (${integrity})`);
    mkdirSync(dir, { recursive: true });
    run('tar', ['-xzf', join(packs, tgz), '-C', dir, '--strip-components=1']);
    return { tarballSha256: sha256(bytes) };
  } finally {
    rmSync(packs, { recursive: true, force: true });
  }
}

/** Where a licence reading says its text came from: { in: 'package' | 'repository', path }, or why it does not say. */
export function textFileProblems(entry, id = 'the reading') {
  const f = entry?.textFile;
  if (!f || typeof f !== 'object' || !['package', 'repository'].includes(f.in) || typeof f.path !== 'string' || !SAFE_PATH.test(f.path) || Object.keys(f).length !== 2) {
    return [`${id}: textFile must say which file was read, as { "in": "package" | "repository", "path": "<a plain relative path>" }`];
  }
  if (!/^[0-9a-f]{64}$/.test(entry.textSha256 ?? '')) return [`${id}: textSha256 must be the sha256 of the file that was read`];
  return [];
}

/**
 * Why the licence text a reading rests on is not bound to the pinned package (empty when it is): the reading must say
 * it read a file of the package (textFile.in "package"), `toolDir` must be the pinned package (its file pin), and that
 * file's sha256 there must be the reading's textSha256. A reading of another file, of this repository's own record, or
 * of a page that is not the package's file, authorises nothing.
 */
export function licenceTextProblems(proof, entry, toolDir) {
  const shape = textFileProblems(entry, `the reading ${proof.tool.termsRef}`);
  if (shape.length) return shape;
  if (entry.textFile.in !== 'package') return [`the reading ${proof.tool.termsRef} read ${entry.textFile.path} in this repository, not a file of the pinned package`];
  if (!toolDir) return [`the reading ${proof.tool.termsRef}: the pinned package was not given, so its licence text cannot be compared with the reading`];
  let tree = null;
  try { tree = treeSha256(toolDir); } catch (e) { return [`the reading ${proof.tool.termsRef}: ${e.message}`]; }
  if (tree !== proof.tool.sha256) return [`the reading ${proof.tool.termsRef}: ${toolDir} is not the pinned package (sha256 ${tree})`];
  let bytes;
  try { bytes = readFileSync(join(toolDir, ...entry.textFile.path.split('/'))); } catch (e) { return [`the reading ${proof.tool.termsRef}: the pinned package has no ${entry.textFile.path} (${e.code ?? e.message})`]; }
  return sha256(bytes) === entry.textSha256 ? [] : [`the reading ${proof.tool.termsRef}: ${entry.textFile.path} in the pinned package has sha256 ${sha256(bytes)}, not the reading's textSha256`];
}

/**
 * Every committed receipt page that is not where a page may be (empty when all are): each folder under
 * site/claim-checks/ is the slug of a check with a committed pre-registration and record, and holds index.html and
 * nothing else (the record step rebuilds that page and compares it byte for byte). A file directly under
 * site/claim-checks/ is refused in kit v1.
 */
export function pageDirProblems(root = REPO_ROOT) {
  const dir = join(root, PAGES_DIR);
  if (!existsSync(dir)) return [];
  const problems = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const at = `${PAGES_DIR}/${e.name}`;
    if (!e.isDirectory() || e.isSymbolicLink()) { problems.push(`${at}: kit v1 publishes only ${PAGES_DIR}/<slug>/index.html`); continue; }
    if (!/^[a-z0-9][a-z0-9-]{2,40}$/.test(e.name) || e.name === FIXTURE_SLUG || !existsSync(join(root, 'experiments', e.name, 'proof.json'))) { problems.push(`${at}: not the slug of a check under experiments/`); continue; }
    if (!existsSync(join(root, 'experiments', e.name, 'record.json'))) problems.push(`${at}: a receipt page without a committed record (experiments/${e.name}/record.json)`);
    try {
      if (loadProof(join(root, 'experiments', e.name, 'proof.json')).proof.slug !== e.name) problems.push(`${at}: registration slug does not match its directory`);
      const receipt = join(dir, e.name, 'index.html');
      if (!lstatSync(receipt).isFile() || lstatSync(receipt).isSymbolicLink()) problems.push(`${at}: receipt must be a regular non-symlink file`);
      else readFileSync(receipt);
    } catch { problems.push(`${at}: unreadable registration or receipt`); }
    const files = readdirSync(join(dir, e.name));
    if (files.join('\n') !== 'index.html') problems.push(`${at}: holds ${JSON.stringify(files)}; a receipt folder holds index.html and nothing else`);
  }
  return problems;
}

const DAY = /^(\d{4}-\d{2}-\d{2})-/;
const utcDay = date => date.toISOString().slice(0, 10);

/**
 * Every way an amendment record is not a valid one (problems), and the frozen files it says it changes (changes). A
 * valid amendment record is named YYYY-MM-DD-<what>.md with a real date that is not after `now` and not before
 * `freezeDay` (the day the check was merged, when it is known), starts with a "# " title, and holds each of these
 * lines exactly once:
 *
 *   Check: <the check's slug>
 *   Date: <the date in its name>
 *   Changes: <the frozen files it changes, comma separated: proof.json, proof.json.sha256, corpus.json>
 *   Why: <why, in at least AMENDMENT_WHY_MIN characters>
 */
export function amendmentProblems(text, { name, slug, freezeDay = null, now = new Date() }) {
  const problems = [], at = reason => problems.push(`${name}: ${reason}`);
  if (!AMENDMENT.test(name)) { at('not named YYYY-MM-DD-<what>.md'); return { problems, changes: [] }; }
  const day = DAY.exec(name)[1];
  if (!realInstant(`${day}T00:00:00Z`)) at(`${day} is not a real date`);
  else {
    if (day > utcDay(now)) at(`${day} is after today (${utcDay(now)})`);
    if (freezeDay && day < freezeDay) at(`${day} is before the check was merged and frozen (${freezeDay})`);
  }
  const lines = String(text ?? '').split('\n').map(l => l.trimEnd());
  if (!lines.find(l => l.trim())?.startsWith('# ')) at('does not start with a "# " title');
  const fields = {};
  for (const line of lines) {
    const m = /^([A-Z][a-z]+):[ \t]+(\S.*)$/.exec(line);
    if (!m || !AMENDMENT_FIELDS.includes(m[1])) continue;
    if (m[1] in fields) at(`has ${m[1]} more than once`);
    fields[m[1]] = m[2].trim();
  }
  for (const f of AMENDMENT_FIELDS) if (!(f in fields)) at(`has no "${f}:" line`);
  if ('Check' in fields && fields.Check !== slug) at(`is for ${fields.Check}, not ${slug}`);
  if ('Date' in fields && fields.Date !== day) at(`its Date ${fields.Date} is not the date in its name (${day})`);
  if ('Why' in fields && fields.Why.length < AMENDMENT_WHY_MIN) at(`its Why says too little (${fields.Why.length} characters, at least ${AMENDMENT_WHY_MIN})`);
  const changes = 'Changes' in fields ? fields.Changes.split(',').map(x => x.trim()) : [];
  if ('Changes' in fields) {
    if (!changes.length || changes.some(c => !FROZEN_FILES.includes(c))) at(`Changes must list frozen files only (${FROZEN_FILES.join(', ')}): ${fields.Changes}`);
    if (new Set(changes).size !== changes.length) at('Changes names a file more than once');
  }
  return { problems, changes: problems.length ? [] : changes };
}

/** The UTC day the pin entered the first-parent history of `ref` (the merge freeze), or null. */
export function freezeDayOf(dir, ref, root = REPO_ROOT) {
  const shallow = git(root, ['rev-parse', '--is-shallow-repository']);
  if (shallow.status !== 0 || shallow.stdout.toString().trim() !== 'false') return null;
  const log = git(root, ['log', '--first-parent', '--diff-merges=first-parent', '--no-patch', '--diff-filter=A', '--format=%ct', ref, '--', `${dir}/proof.json.sha256`]);
  if (log.status !== 0) return null;
  const first = log.stdout.toString().trim().split('\n').filter(Boolean).at(-1);
  return first ? utcDay(new Date(Number(first) * 1000)) : null;
}

/**
 * Every check merged at `baseRef` (its proof.json.sha256 is there) whose pre-registration, pin or corpus differs in
 * HEAD without a committed, valid amendment record that names the changed file (amendmentProblems): added
 * under experiments/<slug>/amendments/ between `baseRef` and HEAD, dated no earlier than the day the check's pin was
 * introduced on the first-parent history of `baseRef`, and no later than `now`. Every file added to a merged check's amendments folder must be
 * a valid amendment record, and a merged amendment record is never changed or removed. The merge is the freeze.
 */
export function frozenProblems(baseRef, { root = REPO_ROOT, now = new Date() } = {}) {
  const ls = git(root, ['ls-tree', '-r', '--name-only', baseRef, '--', 'experiments']);
  if (ls.status !== 0) return [`frozen: ${baseRef} cannot be read (${ls.stderr.toString().trim()}); the check needs the full history`];
  const lines = r => r.stdout.toString().split('\n').filter(Boolean);
  const problems = [];
  for (const pin of lines(ls).filter(p => /^experiments\/[^/]+\/proof\.json\.sha256$/.test(p))) {
    const dir = dirname(pin), slug = basename(dir), folder = `${dir}/amendments`;
    const touched = git(root, ['diff', '--name-only', '--diff-filter=MDRT', baseRef, 'HEAD', '--', folder]);
    if (touched.status !== 0) { problems.push(`${dir}: cannot be compared with ${baseRef} (${touched.stderr.toString().trim()})`); continue; }
    for (const p of lines(touched)) problems.push(`${p}: a merged amendment record is never changed or removed`);
    const added = git(root, ['diff', '--name-only', '--diff-filter=A', baseRef, 'HEAD', '--', folder]);
    if (added.status !== 0) { problems.push(`${dir}: cannot be compared with ${baseRef} (${added.stderr.toString().trim()})`); continue; }
    const freezeDay = freezeDayOf(dir, baseRef, root);
    if (!freezeDay) { problems.push(`${dir}: freeze history cannot be established`); continue; }
    const covered = new Set();
    for (const p of lines(added)) {
      if (dirname(p) !== folder) { problems.push(`${p}: an amendment record sits directly in ${folder}/`); continue; }
      const text = git(root, ['show', `HEAD:${p}`]);
      const { problems: wrong, changes } = amendmentProblems(text.status === 0 ? text.stdout.toString() : '', { name: basename(p), slug, freezeDay, now });
      problems.push(...wrong.map(w => `${folder}/${w}`));
      for (const c of changes) covered.add(c);
    }
    const diff = git(root, ['diff', '--name-only', baseRef, 'HEAD', '--', ...FROZEN_FILES.map(f => `${dir}/${f}`)]);
    if (diff.status !== 0) { problems.push(`${dir}: cannot be compared with ${baseRef} (${diff.stderr.toString().trim()})`); continue; }
    const changed = lines(diff).map(p => basename(p));
    const uncovered = changed.filter(f => !covered.has(f));
    if (uncovered.length) problems.push(`${dir}: ${uncovered.join(', ')} changed since ${baseRef}, after the merge froze them, and no valid amendment record committed in ${folder}/ names ${uncovered.length > 1 ? 'them' : 'it'} (YYYY-MM-DD-<what>.md with Check, Date, Changes and Why lines)`);
  }
  return problems;
}

/**
 * Why `pin` may not write the pin of `file` (null when it may): an existing pin is replaced only by a valid amendment
 * record (amendmentProblems) beside it, whose Changes names the pin and which is new relative to the merge base with
 * main. A tracked pin needs complete first-parent freeze history; only an established untracked pin has no freeze day.
 */
export function pinRefusal(file, amendment, { now = new Date() } = {}) {
  if (!existsSync(`${file}.sha256`)) return null;
  if (!amendment) return `${basename(file)}.sha256 exists, and a pin is never overwritten. Before the merge, delete it and pin again; after the merge, a change is a dated amendment: pin ${file} --amendment ${join(dirname(file), 'amendments', 'YYYY-MM-DD-<what>.md')}`;
  if (resolve(dirname(amendment)) !== resolve(dirname(file), 'amendments') || !AMENDMENT.test(basename(amendment)) || !existsSync(amendment)) {
    return `--amendment must name an existing dated amendment record in ${join(dirname(file), 'amendments')}/ (YYYY-MM-DD-<what>.md)`;
  }
  const rootResult = git(dirname(resolve(file)), ['rev-parse', '--show-toplevel']);
  if (rootResult.status !== 0) return 'freeze history cannot be established; use a repository with complete history';
  const root = rootResult.stdout.toString().trim();
  const path = relative(root, realpathSync(file)).split(sep).join('/');
  const tracked = git(root, ['ls-files', '--error-unmatch', `${path}.sha256`]);
  if (![0, 1].includes(tracked.status)) return 'pin tracking history cannot be established';
  let freezeDay = null;
  if (tracked.status === 0) {
    const base = git(root, ['merge-base', 'HEAD', 'main']);
    if (base.status !== 0) return 'freeze baseline cannot be established';
    const baseline = base.stdout.toString().trim();
    freezeDay = freezeDayOf(dirname(path), baseline, root);
    if (!freezeDay) return 'freeze history cannot be established';
    const prior = git(root, ['ls-tree', '--name-only', baseline, '--', relative(root, realpathSync(amendment))]);
    if (prior.status !== 0 || prior.stdout.length) return 'the amendment must be fresh relative to the frozen baseline';
  }
  const { problems, changes } = amendmentProblems(readFileSync(amendment, 'utf8'), { name: basename(amendment), slug: basename(dirname(resolve(file))), freezeDay, now });
  if (problems.length) return `--amendment is not a valid amendment record:\n  ${problems.join('\n  ')}`;
  if (!changes.includes(`${basename(file)}.sha256`)) return `--amendment does not name ${basename(file)}.sha256 in its Changes line, so it does not amend the pin`;
  return null;
}

/** The record file a check's counted run is committed as, beside its pre-registration. */
export const recordPathOf = proofPath => join(dirname(proofPath), 'record.json');

/**
 * What `node scripts/claim-check.mjs record <record.json> ...` checks, for each committed record of a real check:
 * recordProblems as a counted run; its runs, read from the GitHub API, by provenanceProblems; and, when its receipt page
 * is committed (site/claim-checks/<slug>/index.html), that the page is byte for byte the page the record builds, the
 * pinned package fetched (getTool) so the licence reading can be compared with it. Returns every problem.
 */
export async function recordCommand(files, { root = REPO_ROOT, fetch: get = globalThis.fetch, getTool = fetchTool, now = new Date() } = {}) {
  const { committedPageProblems } = await import('./claim-check-page.mjs');
  const problems = [];
  for (const file of files) {
    try {
      const raw = readFileSync(file, 'utf8');
      const spelling = numberSpellingProblems(raw, file);
      if (spelling.length) { problems.push(...spelling); continue; }
      const record = JSON.parse(raw);
      const proofPath = join(dirname(file), 'proof.json');
      const own = recordProblems(record, { proofPath, root, counted: true, now, where: file });
      if (own.length) { problems.push(...own); continue; }
      const { proof } = loadProof(proofPath);
      if (resolve(file) !== resolve(root, 'experiments', proof.slug, 'record.json')) { problems.push(`${file}: record is not at its canonical slug location`); continue; }
      const { runs, problems: unread } = await fetchRuns(record, { fetch: get });
      problems.push(...unread.map(p => `${file}: ${p}`), ...provenanceProblems(record, runs).map(p => `${file}: ${p}`));
      const page = join(root, pagePathOf(proof.slug));
      if (!existsSync(dirname(page))) continue;
      try {
        if (!lstatSync(page).isFile() || lstatSync(page).isSymbolicLink()) throw new Error('receipt must be a regular non-symlink file');
        readFileSync(page);
      } catch (e) { problems.push(`${page}: unreadable receipt (${e.message})`); continue; }
      const work = mkdtempSync(join(tmpdir(), 'claim-check-page-tool-'));
      try {
        let toolDir = null;
        try { getTool(proof, join(work, 'tool')); toolDir = join(work, 'tool'); } catch (e) { problems.push(`${pagePathOf(proof.slug)}: the pinned package cannot be fetched to rebuild the page (${e.message})`); }
        if (toolDir) problems.push(...committedPageProblems({ proofPath, record, pagePath: page, runs, toolDir, root, termsPath: join(root, TERMS_FILE) }).map(p => `${pagePathOf(proof.slug)}: ${p}`));
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    } catch (e) {
      problems.push(`${file}: ${e.message}`);
    }
  }
  return problems;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'check' && args.length) {
    const problems = args.flatMap(file => { try { return preregProblems(loadProof(file).proof, { file }); } catch (e) { return [`${file}: ${e.message}`]; } });
    problems.push(...pageDirProblems());
    if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
    console.log(`${args.length} pre-registration(s): odin-claim-check v1, pinned and valid; every receipt page under ${PAGES_DIR}/ has a committed record`);
  } else if (mode === 'pin' && (args.length === 1 || (args.length === 3 && args[1] === '--amendment'))) {
    const file = args[0];
    const refused = pinRefusal(file, args[2]);
    if (refused) { console.error(refused); process.exit(1); }
    writeFileSync(`${file}.sha256`, `${sha256(readFileSync(file))}  ${basename(file)}\n`);
    console.log(`pinned ${relative(process.cwd(), file).split(sep).join('/')}`);
  } else if (mode === 'frozen' && args.length === 1) {
    const problems = frozenProblems(args[0]);
    if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
    console.log(`every check merged at ${args[0]} is unchanged, or changed with a dated amendment`);
  } else if (mode === 'record' && args.length) {
    const problems = await recordCommand(args);
    if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
    console.log(`${args.length} record(s): records consistent with their pre-registrations, with qualifying successful dispatches on main; every committed receipt page is the page its record builds`);
  } else if (mode === 'tree' && args.length === 1 && existsSync(args[0]) && lstatSync(args[0]).isDirectory()) {
    console.log(treeSha256(args[0]));
  } else {
    console.error('usage: node scripts/claim-check.mjs check <proof.json> ... | pin <proof.json> [--amendment <file>] | frozen <base ref> | record <record.json> ... | tree <dir>');
    process.exit(2);
  }
}
