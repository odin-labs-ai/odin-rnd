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
//                                list of that commit) and, for a counted run of a real tool, that the record's own
//                                runner, machine class, image and network fields are the pre-registered ones (what the
//                                record says, not proof of where it ran)
//   frozenProblems(baseRef)      every merged check whose pre-registration, pin or corpus changed since baseRef without
//                                a dated amendment (the merge is the freeze)
//
// The runner is scripts/claim-check-run.mjs; the receipt page is scripts/claim-check-page.mjs.
//
//   node scripts/claim-check.mjs check <proof.json> ...   exit 1 with every reason when a pre-registration is refused
//   node scripts/claim-check.mjs pin <proof.json> [--amendment <file>]
//                                                         write its sha256sum pin. An existing pin is never overwritten,
//                                                         unless --amendment names a dated amendment record beside it
//                                                         (amendments/YYYY-MM-DD-<what>.md): the merge is the freeze
//   node scripts/claim-check.mjs frozen <base ref>        exit 1 when a check merged at <base ref> changed without one
//   node scripts/claim-check.mjs record <record.json> ... exit 1 when a committed record is not an honest counted run
//   node scripts/claim-check.mjs tree <dir>               print the tool pin of an unpacked package
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './json-schema-lite.mjs';
import { canonical, numberSpellingProblems } from './lab-record.mjs';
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
 * The runner file list: the files whose bytes the runner role pins (every module the runner imports, the three
 * claim-check schemas and the list itself). It is a file of the repository, not a constant of this module, so a record
 * is checked against the list as it was at the record's commit. scripts/claim-check.test.mjs checks that the list
 * covers the runner's whole import graph.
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
    if (tools && !Object.hasOwn(tools, proof.tool.termsRef)) problems.push(`${where}#/tool/termsRef: ${TERMS_FILE} has no reading named ${proof.tool.termsRef}`);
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
 * bytes of the files it names. When `sha` is the checkout's HEAD, both are read from the checkout under `root`; else
 * from that commit, with git show. Never the list of this module: a later change to the list neither invalidates an
 * older record nor validates one. null when the commit, its list or a file cannot be read (a shallow clone, a commit
 * that is not in this repository, or one from before the list existed).
 */
export function runnerSha256At(sha, root = REPO_ROOT) {
  const head = git(root, ['rev-parse', 'HEAD']);
  if (head.status === 0 && head.stdout.toString().trim() === sha) {
    try { return runnerSha256(root); } catch { return null; }
  }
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
 * Every check merged at `baseRef` (its proof.json.sha256 is there) whose pre-registration, pin or corpus differs in
 * this checkout without a dated amendment record added under experiments/<slug>/amendments/. The merge is the freeze.
 */
export function frozenProblems(baseRef, { root = REPO_ROOT } = {}) {
  const ls = git(root, ['ls-tree', '-r', '--name-only', baseRef, '--', 'experiments']);
  if (ls.status !== 0) return [`frozen: ${baseRef} cannot be read (${ls.stderr.toString().trim()}); the check needs the full history`];
  const problems = [];
  for (const pin of ls.stdout.toString().split('\n').filter(p => /^experiments\/[^/]+\/proof\.json\.sha256$/.test(p))) {
    const dir = dirname(pin);
    const diff = git(root, ['diff', '--quiet', baseRef, '--', ...FROZEN_FILES.map(f => `${dir}/${f}`)]);
    if (diff.status === 0) continue;
    if (diff.status !== 1) { problems.push(`${dir}: cannot be compared with ${baseRef} (${diff.stderr.toString().trim()})`); continue; }
    const added = git(root, ['diff', '--name-only', '--diff-filter=A', baseRef, '--', `${dir}/amendments`]);
    const amendments = added.status === 0 ? added.stdout.toString().split('\n').filter(p => dirname(p) === `${dir}/amendments` && AMENDMENT.test(basename(p))) : [];
    if (!amendments.length) problems.push(`${dir}: ${FROZEN_FILES.join(', ')} changed since ${baseRef}, after the merge froze them; a change after the freeze is a dated amendment record in ${dir}/amendments/ (YYYY-MM-DD-<what>.md), added in the same pull request`);
  }
  return problems;
}

/** Why `pin` may not write the pin of `file` (null when it may): an existing pin is replaced only by a dated amendment. */
export function pinRefusal(file, amendment) {
  if (!existsSync(`${file}.sha256`)) return null;
  if (!amendment) return `${basename(file)}.sha256 exists, and a pin is never overwritten. Before the merge, delete it and pin again; after the merge, a change is a dated amendment: pin ${file} --amendment ${join(dirname(file), 'amendments', 'YYYY-MM-DD-<what>.md')}`;
  if (resolve(dirname(amendment)) !== resolve(dirname(file), 'amendments') || !AMENDMENT.test(basename(amendment)) || !existsSync(amendment)) {
    return `--amendment must name an existing dated amendment record in ${join(dirname(file), 'amendments')}/ (YYYY-MM-DD-<what>.md)`;
  }
  return null;
}

/** The record file a check's counted run is committed as, beside its pre-registration. */
export const recordPathOf = proofPath => join(dirname(proofPath), 'record.json');

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'check' && args.length) {
    const problems = args.flatMap(file => { try { return preregProblems(loadProof(file).proof, { file }); } catch (e) { return [`${file}: ${e.message}`]; } });
    if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
    console.log(`${args.length} pre-registration(s): odin-claim-check v1, pinned and valid`);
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
    const problems = args.flatMap(file => {
      try { return recordProblems(JSON.parse(readFileSync(file, 'utf8')), { proofPath: join(dirname(file), 'proof.json'), counted: true, where: file }); } catch (e) { return [`${file}: ${e.message}`]; }
    });
    if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
    console.log(`${args.length} record(s): honest counted runs of their pre-registrations`);
  } else if (mode === 'tree' && args.length === 1 && existsSync(args[0]) && lstatSync(args[0]).isDirectory()) {
    console.log(treeSha256(args[0]));
  } else {
    console.error('usage: node scripts/claim-check.mjs check <proof.json> ... | pin <proof.json> [--amendment <file>] | frozen <base ref> | record <record.json> ... | tree <dir>');
    process.exit(2);
  }
}
