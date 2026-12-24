// The claim-check runner (docs/claim-checks.md). One run of one pre-registered check: the pre-registration is checked
// and its pin verified, the tool folder must be exactly the pinned package and the quoted claim must be in its source
// file, then every corpus case runs once, in corpus order, and the result is counted against the pre-registered rule.
// Zero model calls are declared, not instrumented. Nothing is fetched while the cases run: in CI and in --reproduce the cases run inside the
// pinned image with `docker run --network none`.
//
//   node scripts/claim-check-run.mjs --proof <proof.json> --tool <dir> --out <record.json>
//        --runner github-hosted|laptop|elsewhere --commit <40 hex> --run-id <digits> [--run-attempt <n>]
//        [--image <pinned image>] [--network none]
//     run the cases here (the container's own command) and write the record
//   node scripts/claim-check-run.mjs --reproduce <slug> [--out <record.json>] [--run-id <digits> --run-attempt <n>]
//     the whole check from a clone: fetch the pinned package (npm pack; the fixture needs no fetch), verify its
//     integrity and its pin, run the cases in the pinned image with no network, print the recordHash, and compare it
//     with the committed record when there is one. In the workflow the run id and attempt are the workflow run's own
//     (GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT); a run elsewhere is identified by its start time in milliseconds
//   node scripts/claim-check-run.mjs --verify-tool <slug>
//     no counted run: fetch the pinned package and check its integrity, its file pin, its name and version and the
//     quoted claim in its source file; and, when the check's licence reading says it read a file of the package, that
//     the file's sha256 there is the reading's textSha256
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonical } from './lab-record.mjs';
import {
  CLASS_OF, COMMAND, RECORD_FORMAT, REPO_ROOT, TERMS_FILE, decide, fetchTool, licenceTextProblems, loadCorpus, loadProof,
  preregProblems, proofPathOf, recordHash, recordPathOf, recordProblems, runnerSha256, runnerSha256At, sha256, treeSha256,
} from './claim-check.mjs';

export { fetchTool };

/**
 * Every way the tool folder is not the pinned package (empty when it is): its file pin, the name and version in its
 * package.json, and the claim's source file by sha256 with the quoted claim in it. The runner and --verify-tool (the
 * pull request's own CI, before the merge) both apply it.
 */
export function toolProblems(proof, toolDir) {
  const problems = [];
  let tree = null;
  try { tree = treeSha256(toolDir); } catch (e) { problems.push(e.message); }
  if (tree !== null && tree !== proof.tool.sha256) problems.push(`${toolDir} is not the pinned tool (sha256 ${tree}, pinned ${proof.tool.sha256})`);
  try {
    const entry = join(toolDir, proof.tool.entry);
    const rel = relative(realpathSync(toolDir), realpathSync(entry));
    if (!lstatSync(entry).isFile() || lstatSync(entry).isSymbolicLink() || rel.startsWith('..')) problems.push('the entry must be a regular file inside the package');
  } catch { problems.push('the entry file is missing from the package'); }
  let pkg, read = false;
  try { pkg = JSON.parse(readFileSync(join(toolDir, 'package.json'), 'utf8')); read = true; } catch (e) { problems.push(`the tool's package.json cannot be read (${e.code ?? e.message})`); }
  // Whatever the file parsed to, the tool is accepted only as an object whose name and version are the pinned ones:
  // null, an array, a string or an object without them is refused, never skipped.
  if (read && (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg))) problems.push(`the tool's package.json is ${pkg === null ? 'null' : Array.isArray(pkg) ? 'an array' : `a ${typeof pkg}`}, not an object naming ${proof.tool.package} ${proof.tool.version}`);
  else if (read && (pkg.name !== proof.tool.package || pkg.version !== proof.tool.version)) problems.push(`the tool is ${pkg.name} ${pkg.version}, not ${proof.tool.package} ${proof.tool.version}`);
  let source = null;
  try { source = readFileSync(join(toolDir, proof.claim.source.file)); } catch (e) { problems.push(`the claim's source file cannot be read (${e.code ?? e.message})`); }
  if (source && sha256(source) !== proof.claim.source.sha256) problems.push(`the claim's source file is not the pinned one (sha256 ${sha256(source)})`);
  if (source && !source.toString('utf8').includes(proof.claim.source.quote)) problems.push('the quoted claim is not in the source file');
  return problems;
}

/**
 * Run one check: returns { result, inputs, wallSeconds, outcomes }. Throws, before any case runs, when the
 * pre-registration is refused or the tool is refused (toolProblems).
 */
export async function runCheck({ proofPath, toolDir, root = REPO_ROOT }) {
  const { proof, bytes } = loadProof(proofPath);
  const refused = preregProblems(proof, { file: proofPath, root });
  if (refused.length) throw new Error(`claim-check: the pre-registration is refused:\n  ${refused.join('\n  ')}`);
  const toolRefused = toolProblems(proof, toolDir);
  if (toolRefused.length) throw new Error(`claim-check: the tool is refused:\n  ${toolRefused.join('\n  ')}`);
  const tree = treeSha256(toolDir);

  const { corpus } = loadCorpus(proof, root);
  const fn = (await import(pathToFileURL(join(resolve(toolDir), proof.tool.entry)).href))[proof.tool.export];
  if (typeof fn !== 'function') throw new Error(`claim-check: the tool has no function ${proof.tool.export}`);
  const started = process.hrtime.bigint();
  const outcomes = corpus.cases.map(c => {
    let output;
    try { output = fn(c.input); } catch { return { id: c.id, fixed: false, outputSha256: null }; }
    if (typeof output !== 'string') return { id: c.id, fixed: false, outputSha256: null };
    let value, parsed = false;
    try { value = JSON.parse(output); parsed = true; } catch { /* not JSON: not fixed */ }
    const fixed = parsed && c.accept.some(a => canonical(a) === canonical(value));
    return { id: c.id, fixed, outputSha256: sha256(output) };
  });
  const wallSeconds = Number((process.hrtime.bigint() - started) / 1000000000n);
  const classes = corpus.classes.map(k => {
    const mine = corpus.cases.filter(c => c.class === k.id);
    return { class: k.id, fixed: mine.filter(c => outcomes.find(o => o.id === c.id).fixed).length, cases: mine.length };
  });
  const counts = { fixed: outcomes.filter(o => o.fixed).length, cases: outcomes.length, classes };
  const result = { verdict: decide(proof.thresholds, counts), ...counts, outcomes, outcomesSha256: sha256(canonical(outcomes)), modelCalls: proof.spendEnvelope.modelCalls };
  const inputs = [
    { role: 'corpus', sha256: proof.corpus.sha256 },
    { role: 'preregistration', sha256: sha256(bytes) },
    { role: 'runner', sha256: runnerSha256(root) },
    { role: 'tool', sha256: tree },
  ];
  return { result, inputs, wallSeconds, outcomes };
}

/** The record of one run: the hash core, then where and when (left out of the hash). */
export function writeRecord({ run, proof, runner, image = null, network = 'not-isolated', commit, runId, runAttempt = 1, ranAt, replicatedOn = [], differedOn = [] }) {
  const record = {
    format: RECORD_FORMAT, version: 1, check: proof.slug, fixture: proof.fixture, command: COMMAND,
    inputs: run.inputs, result: run.result,
  };
  return {
    ...record, recordHash: recordHash(record), runner, machineClass: CLASS_OF[runner], image, network,
    commit: { sha: commit }, run: { id: String(runId), attempt: runAttempt }, ranAt, wallSeconds: run.wallSeconds, replicatedOn, differedOn,
  };
}

const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.status !== 0) throw new Error(`claim-check: ${cmd} ${args[0]} failed (${r.status}): ${(r.stderr || r.error?.message || '').trim().slice(0, 400)}`);
  return r.stdout;
};

/**
 * The docker arguments of one run: the pinned image, no network, a read-only root with only /tmp and the output folder
 * writable, the repository and the tool mounted read-only, and this script as the container's own command. reproduce()
 * starts the container with exactly these.
 */
export function containerArgs({ image, repoRoot, toolDir, outDir, proofPath, runner, commit, runId, runAttempt }) {
  return ['run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp',
    '-v', `${repoRoot}:/w:ro`, '-v', `${toolDir}:/tool:ro`, '-v', `${outDir}:/out`, '-w', '/w', image,
    'node', 'scripts/claim-check-run.mjs', '--proof', proofPath, '--tool', '/tool', '--out', '/out/record.json',
    '--runner', runner, '--commit', commit, '--run-id', String(runId), '--run-attempt', String(runAttempt), '--image', image, '--network', 'none'];
}

/** The run id and attempt a run is told apart by: the workflow run's own, or, off GitHub, the start time in ms. */
export function runIdentity({ runId, runAttempt, env = process.env, nowMs = Date.now() } = {}) {
  const id = runId ?? (env.GITHUB_ACTIONS === 'true' ? env.GITHUB_RUN_ID : String(nowMs));
  const attempt = Number(runAttempt ?? (env.GITHUB_ACTIONS === 'true' ? env.GITHUB_RUN_ATTEMPT : 1));
  if (!/^[0-9]{1,20}$/.test(id ?? '') || !Number.isInteger(attempt) || attempt < 1) throw new Error('claim-check: a run needs a run id (digits) and an attempt (1 or more)');
  return { runId: id, runAttempt: attempt };
}

/**
 * The whole check from a clone, in the pinned image with no network. Returns the record. Refused before anything runs
 * when the runner files in the checkout are not the ones committed at HEAD (the record would name a commit whose runner
 * did not run). `exec` runs git and docker (injectable, so a test can see the exact docker arguments).
 */
export function reproduce(slug, { out, runId, runAttempt, exec = run } = {}) {
  if (!/^[a-z0-9][a-z0-9-]{2,40}$/.test(slug)) throw new Error('claim-check: not a check slug');
  const id = runIdentity({ runId, runAttempt });
  const proofPath = proofPathOf(slug);
  const { proof } = loadProof(join(REPO_ROOT, proofPath));
  const refused = preregProblems(proof, { file: join(REPO_ROOT, proofPath) });
  if (refused.length) throw new Error(`claim-check: the pre-registration is refused:\n  ${refused.join('\n  ')}`);
  const work = mkdtempSync(join(tmpdir(), 'claim-check-'));
  try {
    const toolDir = proof.fixture ? join(REPO_ROOT, proof.tool.path) : join(work, 'tool');
    if (!proof.fixture) fetchTool(proof, toolDir);
    if (treeSha256(toolDir) !== proof.tool.sha256) throw new Error('claim-check: the unpacked package is not the pinned tool');
    mkdirSync(join(work, 'out'));
    const commit = exec('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD']).trim();
    if (runnerSha256(REPO_ROOT) !== runnerSha256At(commit, REPO_ROOT)) throw new Error(`claim-check: the runner files in this checkout are not the ones committed at ${commit}; commit them (or check them out) before a run`);
    const runner = process.env.GITHUB_ACTIONS === 'true' ? 'github-hosted' : process.platform === 'darwin' ? 'laptop' : 'elsewhere';
    exec('docker', containerArgs({
      image: proof.runner.image, repoRoot: REPO_ROOT, toolDir: resolve(toolDir), outDir: join(work, 'out'), proofPath,
      runner, commit, runId: id.runId, runAttempt: id.runAttempt,
    }));
    const record = JSON.parse(readFileSync(join(work, 'out', 'record.json'), 'utf8'));
    const problems = recordProblems(record, { proofPath: join(REPO_ROOT, proofPath) });
    if (problems.length) throw new Error(`claim-check: the run's record is refused:\n  ${problems.join('\n  ')}`);
    if (out) writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
    return record;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = name => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
  try {
    if (flag('verify-tool')) {
      // No counted run: fetch the pinned package, check its registry integrity and toolProblems, and stop.
      const slug = flag('verify-tool');
      if (!/^[a-z0-9][a-z0-9-]{2,40}$/.test(slug)) throw new Error('claim-check: not a check slug');
      const { proof } = loadProof(join(REPO_ROOT, proofPathOf(slug)));
      const pre = preregProblems(proof, { file: join(REPO_ROOT, proofPathOf(slug)) });
      if (pre.length) throw new Error(`claim-check: the pre-registration is refused: ${pre.join('; ')}`);
      if (proof.fixture) throw new Error('claim-check: the fixture has no package to fetch');
      const dir = mkdtempSync(join(tmpdir(), 'claim-check-verify-'));
      try {
        const { tarballSha256 } = fetchTool(proof, join(dir, 'tool'));
        const refused = toolProblems(proof, join(dir, 'tool'));
        // The licence reading's own evidence: when it says it read a file of the package, that file must be the bytes
        // it hashed. A reading of this repository's record is not compared here (it authorises no naming anyway).
        const entry = JSON.parse(readFileSync(join(REPO_ROOT, TERMS_FILE), 'utf8')).tools?.[proof.tool.termsRef];
        if (entry?.textFile?.in === 'package') refused.push(...licenceTextProblems(proof, entry, join(dir, 'tool')));
        if (refused.length) throw new Error(`claim-check: the fetched package is refused:\n  ${refused.join('\n  ')}`);
        console.log(`${slug}: ${proof.tool.package} ${proof.tool.version} matches its registry integrity, its file pin, its name and version, and its source file holds the quoted claim${entry?.textFile?.in === 'package' ? `; its ${entry.textFile.path} is the licence text the reading hashed` : ''} (tarball sha256 ${tarballSha256})`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } else if (flag('reproduce')) {
      const record = reproduce(flag('reproduce'), { out: flag('out'), runId: flag('run-id'), runAttempt: flag('run-attempt') });
      console.log(`recordHash ${record.recordHash}`);
      const committed = recordPathOf(join(REPO_ROOT, proofPathOf(flag('reproduce'))));
      if (existsSync(committed)) {
        const want = JSON.parse(readFileSync(committed, 'utf8')).recordHash;
        console.log(want === record.recordHash ? 'SAME as the committed record' : `DIFFERENT from the committed record (${want})`);
        // A differing repeat is still a completed measurement (exit 0): it is disclosed in differedOn, not refused here.
      }
    } else {
      const proofPath = flag('proof'), toolDir = flag('tool'), out = flag('out');
      const runner = flag('runner'), commit = flag('commit'), runId = flag('run-id'), runAttempt = Number(flag('run-attempt') ?? 1);
      if (!proofPath || !toolDir || !out || !(runner in CLASS_OF) || !/^[0-9a-f]{40}$/.test(commit ?? '') || !/^[0-9]{1,20}$/.test(runId ?? '') || !Number.isInteger(runAttempt) || runAttempt < 1) {
        console.error('usage: node scripts/claim-check-run.mjs --proof <proof.json> --tool <dir> --out <record.json> --runner github-hosted|laptop|elsewhere --commit <40 hex> --run-id <digits> [--run-attempt <n>] [--image <image>] [--network none] | --reproduce <slug> [--out <record.json>] [--run-id <digits> --run-attempt <n>] | --verify-tool <slug>');
        process.exit(2);
      }
      const ranAt = now();
      const runResult = await runCheck({ proofPath, toolDir });
      const { proof } = loadProof(proofPath);
      const record = writeRecord({ run: runResult, proof, runner, image: flag('image') ?? null, network: flag('network') === 'none' ? 'none' : 'not-isolated', commit, runId, runAttempt, ranAt });
      mkdirSync(dirname(resolve(out)), { recursive: true });
      writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
      console.log(`${relative(process.cwd(), resolve(out)) || out}: ${record.result.verdict}, ${record.result.fixed} of ${record.result.cases} fixed, recordHash ${record.recordHash}`);
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
