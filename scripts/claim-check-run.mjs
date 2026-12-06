// The claim-check runner (docs/claim-checks.md). One run of one pre-registered check: the pre-registration is checked
// and its pin verified, the tool folder must be exactly the pinned package and the quoted claim must be in its source
// file, then every corpus case runs once, in corpus order, and the result is counted against the pre-registered rule.
// No model is called and nothing is fetched while the cases run: in CI and in --reproduce the cases run inside the
// pinned image with `docker run --network none`.
//
//   node scripts/claim-check-run.mjs --proof <proof.json> --tool <dir> --out <record.json>
//        --runner github-hosted|laptop|elsewhere --commit <40 hex> [--image <pinned image>] [--network none]
//     run the cases here (the container's own command) and write the record
//   node scripts/claim-check-run.mjs --reproduce <slug> [--out <record.json>]
//     the whole check from a clone: fetch the pinned package (npm pack; the fixture needs no fetch), verify its
//     integrity and its pin, run the cases in the pinned image with no network, print the recordHash, and compare it
//     with the committed record when there is one
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonical } from './lab-record.mjs';
import {
  CLASS_OF, COMMAND, RECORD_FORMAT, REPO_ROOT, decide, loadCorpus, loadProof, preregProblems, proofPathOf, recordHash,
  recordPathOf, recordProblems, runnerSha256, sha256, treeSha256,
} from './claim-check.mjs';

/**
 * Run one check: returns { result, inputs, wallSeconds }. Throws, before any case runs, when the pre-registration is
 * refused, the tool is not the pinned one or the quoted claim is not in its source file.
 */
export async function runCheck({ proofPath, toolDir, root = REPO_ROOT }) {
  const { proof, bytes } = loadProof(proofPath);
  const refused = preregProblems(proof, { file: proofPath, root });
  if (refused.length) throw new Error(`claim-check: the pre-registration is refused:\n  ${refused.join('\n  ')}`);
  const tree = treeSha256(toolDir);
  if (tree !== proof.tool.sha256) throw new Error(`claim-check: ${toolDir} is not the pinned tool (sha256 ${tree}, pinned ${proof.tool.sha256})`);
  const pkg = JSON.parse(readFileSync(join(toolDir, 'package.json'), 'utf8'));
  if (pkg.name !== proof.tool.package || pkg.version !== proof.tool.version) throw new Error(`claim-check: the tool is ${pkg.name} ${pkg.version}, not ${proof.tool.package} ${proof.tool.version}`);
  const source = readFileSync(join(toolDir, proof.claim.source.file));
  if (sha256(source) !== proof.claim.source.sha256 || !source.toString('utf8').includes(proof.claim.source.quote)) throw new Error('claim-check: the quoted claim is not in the pinned source file');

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
  const result = { verdict: decide(proof.thresholds, counts), ...counts, outcomesSha256: sha256(canonical(outcomes)), modelCalls: 0 };
  const inputs = [
    { role: 'corpus', sha256: proof.corpus.sha256 },
    { role: 'preregistration', sha256: sha256(bytes) },
    { role: 'runner', sha256: runnerSha256(root) },
    { role: 'tool', sha256: tree },
  ];
  return { result, inputs, wallSeconds, outcomes };
}

/** The record of one run: the hash core, then where and when (left out of the hash). */
export function writeRecord({ run, proof, runner, image = null, network = 'not-isolated', commit, ranAt, replicatedOn = [], differedOn = [] }) {
  const record = {
    format: RECORD_FORMAT, version: 1, check: proof.slug, fixture: proof.fixture, command: COMMAND,
    inputs: run.inputs, result: run.result,
  };
  return {
    ...record, recordHash: recordHash(record), runner, machineClass: CLASS_OF[runner], image, network,
    commit: { sha: commit }, ranAt, wallSeconds: run.wallSeconds, replicatedOn, differedOn,
  };
}

const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.status !== 0) throw new Error(`claim-check: ${cmd} ${args[0]} failed (${r.status}): ${(r.stderr || r.error?.message || '').trim().slice(0, 400)}`);
  return r.stdout;
};

/** The pinned package, fetched with npm pack, its registry integrity checked, unpacked into `dir`. */
export function fetchTool(proof, dir) {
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

/** The whole check from a clone, in the pinned image with no network. Returns the record. */
export function reproduce(slug, { out } = {}) {
  if (!/^[a-z0-9][a-z0-9-]{2,40}$/.test(slug)) throw new Error('claim-check: not a check slug');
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
    const commit = run('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD']).trim();
    const runner = process.env.GITHUB_ACTIONS === 'true' ? 'github-hosted' : process.platform === 'darwin' ? 'laptop' : 'elsewhere';
    const image = proof.runner.image;
    run('docker', ['run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp',
      '-v', `${REPO_ROOT}:/w:ro`, '-v', `${resolve(toolDir)}:/tool:ro`, '-v', `${join(work, 'out')}:/out`, '-w', '/w', image,
      'node', 'scripts/claim-check-run.mjs', '--proof', proofPath, '--tool', '/tool', '--out', '/out/record.json',
      '--runner', runner, '--commit', commit, '--image', image, '--network', 'none']);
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
      // No counted run: fetch the pinned package, check its registry integrity and its file pin, and stop.
      const slug = flag('verify-tool');
      if (!/^[a-z0-9][a-z0-9-]{2,40}$/.test(slug)) throw new Error('claim-check: not a check slug');
      const { proof } = loadProof(join(REPO_ROOT, proofPathOf(slug)));
      if (proof.fixture) throw new Error('claim-check: the fixture has no package to fetch');
      const dir = mkdtempSync(join(tmpdir(), 'claim-check-verify-'));
      try {
        const { tarballSha256 } = fetchTool(proof, join(dir, 'tool'));
        const tree = treeSha256(join(dir, 'tool'));
        if (tree !== proof.tool.sha256) throw new Error(`claim-check: the unpacked package is not the pinned tool (sha256 ${tree})`);
        console.log(`${slug}: ${proof.tool.package} ${proof.tool.version} matches its registry integrity and its file pin (tarball sha256 ${tarballSha256})`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } else if (flag('reproduce')) {
      const record = reproduce(flag('reproduce'), { out: flag('out') });
      console.log(`recordHash ${record.recordHash}`);
      const committed = recordPathOf(join(REPO_ROOT, proofPathOf(flag('reproduce'))));
      if (existsSync(committed)) {
        const want = JSON.parse(readFileSync(committed, 'utf8')).recordHash;
        console.log(want === record.recordHash ? 'SAME as the committed record' : `DIFFERENT from the committed record (${want})`);
        if (want !== record.recordHash) process.exitCode = 1;
      }
    } else {
      const proofPath = flag('proof'), toolDir = flag('tool'), out = flag('out');
      const runner = flag('runner'), commit = flag('commit');
      if (!proofPath || !toolDir || !out || !(runner in CLASS_OF) || !/^[0-9a-f]{40}$/.test(commit ?? '')) {
        console.error('usage: node scripts/claim-check-run.mjs --proof <proof.json> --tool <dir> --out <record.json> --runner github-hosted|laptop|elsewhere --commit <40 hex> [--image <image>] [--network none] | --reproduce <slug> [--out <record.json>]');
        process.exit(2);
      }
      const ranAt = now();
      const runResult = await runCheck({ proofPath, toolDir });
      const { proof } = loadProof(proofPath);
      const record = writeRecord({ run: runResult, proof, runner, image: flag('image') ?? null, network: flag('network') === 'none' ? 'none' : 'not-isolated', commit, ranAt });
      mkdirSync(dirname(resolve(out)), { recursive: true });
      writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
      console.log(`${relative(process.cwd(), resolve(out)) || out}: ${record.result.verdict}, ${record.result.fixed} of ${record.result.cases} fixed, recordHash ${record.recordHash}`);
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
