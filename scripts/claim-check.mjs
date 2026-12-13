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
//   recordProblems(record, ...)  every way a run record is not an honest odin-claim-check-record v1
//
// The runner is scripts/claim-check-run.mjs; the receipt page is scripts/claim-check-page.mjs.
//
//   node scripts/claim-check.mjs check <proof.json> ...   exit 1 with every reason when a pre-registration is refused
//   node scripts/claim-check.mjs pin <proof.json>         write its sha256sum pin (only before it is merged: the merge
//                                                         is the freeze, and a later change is a new amendment)
//   node scripts/claim-check.mjs tree <dir>               print the tool pin of an unpacked package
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
/** The files whose bytes the runner role pins: the runner and this module. */
export const RUNNER_FILES = ['scripts/claim-check-run.mjs', 'scripts/claim-check.mjs'];
/** The runner classes a record may name, and the one machine class of each (a class, never a host name). */
export const CLASS_OF = { 'github-hosted': 'ubuntu-latest', laptop: 'mac', elsewhere: 'other' };
/** The words every pre-registration's notBefore must hold. */
export const FREEZE = 'The merge is the freeze';
/** The fixture the kit's tests and the fixture receipt page run: an authored stub, never a real tool. */
export const FIXTURE_SLUG = 'fixture-stub';
export const FIXTURE_PROOF = 'scripts/fixtures/claim-check/proof.json';
export const proofPathOf = slug => (slug === FIXTURE_SLUG ? FIXTURE_PROOF : `experiments/${slug}/proof.json`);

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// The no-money rule is the lab bar's (docs/lab-bar.md): the pattern is read from the blueprint that CI grades, so the
// page builder, the pre-registration check and the blueprint can never hold two different rules.
const BAR = JSON.parse(readFileSync(join(REPO_ROOT, '.ai/blueprints/rnd-labs-bar.engineering-blueprint.json'), 'utf8'));
const barPattern = id => {
  const c = BAR.constraints.find(x => x.id === id);
  if (!c) throw new Error(`claim-check: the lab bar has no constraint ${id}`);
  return new RegExp(c.pattern);
};
export const MONEY_ON_A_PAGE = barPattern('no-money-figure-on-a-claim-check-page');
export const MONEY_IN_A_RECORD = barPattern('no-money-figure-in-a-claim-check-record');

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
    if (e.name === 'node_modules') return [];
    if (e.isSymbolicLink()) throw new Error(`claim-check: ${rel} is a symbolic link; a pinned tool is plain files`);
    if (e.isDirectory()) return filesUnder(dir, rel);
    if (e.isFile()) return [rel];
    throw new Error(`claim-check: ${rel} is not a plain file`);
  });
}

/**
 * The tool pin: sha256 of the canonical JSON of [{ path, sha256 }] for every file of the unpacked package, sorted by
 * path ("/" on every OS). node_modules, which a package manager adds for its own links, is not part of it.
 */
export function treeSha256(dir) {
  const files = filesUnder(dir).sort().map(path => ({ path, sha256: sha256(readFileSync(join(dir, ...path.split('/')))) }));
  if (!files.length) throw new Error('claim-check: the tool folder holds no file');
  return sha256(canonical(files));
}

/** The runner role: sha256 of the canonical JSON of the runner files and their sha256. */
export function runnerSha256(root = REPO_ROOT) {
  return sha256(canonical(RUNNER_FILES.map(path => ({ path, sha256: sha256(readFileSync(join(root, path))) }))));
}

/** The hash core: what ran and what it found. */
export const recordCore = ({ format, version, check, fixture, command, inputs, result }) => ({ format, version, check, fixture, command, inputs, result });
export const recordHash = record => sha256(canonical(recordCore(record)));

/** Every way `record` is not an honest run of the pre-registration at `proofPath` (empty when it is one). */
export function recordProblems(record, { proofPath, now = new Date(), where = 'record' } = {}) {
  const shape = validate(RECORD_SCHEMA, record).map(p => `${where}#${p}`);
  if (shape.length) return shape;
  const problems = [];
  const at = (pointer, reason) => problems.push(`${where}#${pointer}: ${reason}`);
  problems.push(...numberSpellingProblems(JSON.stringify(record), where));
  problems.push(...moneyProblems(record, where));
  const want = recordHash(record);
  if (record.recordHash !== want) at('/recordHash', `not the hash of what the record says ran (${want})`);
  if (record.inputs.map(i => i.role).join('\n') !== ROLES.join('\n')) at('/inputs', `not the roles ${ROLES.join(', ')}, in that order`);

  const { proof, bytes } = loadProof(proofPath);
  const input = role => record.inputs.find(i => i.role === role)?.sha256;
  if (record.check !== proof.slug) at('/check', `not the pre-registered check ${proof.slug}`);
  if (record.fixture !== proof.fixture) at('/fixture', 'not what the pre-registration says');
  if (input('preregistration') !== sha256(bytes)) at('/inputs', 'the preregistration is not the sha256 of the pre-registration file');
  if (input('corpus') !== proof.corpus.sha256) at('/inputs', 'the corpus is not the pre-registered corpus');
  if (input('tool') !== proof.tool.sha256) at('/inputs', 'the tool is not the pinned tool');

  const r = record.result;
  if (r.cases !== proof.corpus.cases) at('/result/cases', `not the ${proof.corpus.cases} pre-registered cases`);
  if (r.classes.reduce((s, c) => s + c.fixed, 0) !== r.fixed || r.classes.reduce((s, c) => s + c.cases, 0) !== r.cases) at('/result/classes', 'the classes do not add up to the totals');
  if (r.classes.some(c => c.fixed > c.cases)) at('/result/classes', 'a class fixed more cases than it has');
  if (r.verdict !== decide(proof.thresholds, r)) at('/result/verdict', `not what the pre-registered rule gives (${decide(proof.thresholds, r)})`);
  if (r.modelCalls !== proof.spendEnvelope.modelCalls) at('/result/modelCalls', 'not the pre-registered spend envelope');

  const ran = realInstant(record.ranAt);
  if (!ran) at('/ranAt', 'not a real date and time');
  else if (ran > now) at('/ranAt', 'after the check');
  if (CLASS_OF[record.runner] !== record.machineClass) at('/machineClass', `not the machine class of the ${record.runner} runner`);
  if (record.runner === 'github-hosted' && (record.image !== proof.runner.image || record.network !== 'none')) at('/image', 'a hosted run is the pinned image with no network');

  const seen = new Set([record.machineClass]);
  for (const [list, same] of [['replicatedOn', true], ['differedOn', false]]) {
    record[list].forEach((x, i) => {
      if (seen.has(x.machineClass)) at(`/${list}/${i}/machineClass`, 'this record or another replica already names this machine class');
      seen.add(x.machineClass);
      if ((x.recordHash === record.recordHash) !== same) at(`/${list}/${i}/recordHash`, same ? 'a replica with a different recordHash is not a replication' : 'a run with the same recordHash did not differ');
    });
  }
  return problems;
}

/** The record file a check's counted run is committed as, beside its pre-registration. */
export const recordPathOf = proofPath => join(dirname(proofPath), 'record.json');

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'check' && args.length) {
    const problems = args.flatMap(file => { try { return preregProblems(loadProof(file).proof, { file }); } catch (e) { return [`${file}: ${e.message}`]; } });
    if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
    console.log(`${args.length} pre-registration(s): odin-claim-check v1, pinned and valid`);
  } else if (mode === 'pin' && args.length === 1) {
    const file = args[0];
    writeFileSync(`${file}.sha256`, `${sha256(readFileSync(file))}  ${basename(file)}\n`);
    console.log(`pinned ${relative(process.cwd(), file).split(sep).join('/')}`);
  } else if (mode === 'tree' && args.length === 1 && existsSync(args[0]) && lstatSync(args[0]).isDirectory()) {
    console.log(treeSha256(args[0]));
  } else {
    console.error('usage: node scripts/claim-check.mjs check <proof.json> ... | pin <proof.json> | tree <dir>');
    process.exit(2);
  }
}
