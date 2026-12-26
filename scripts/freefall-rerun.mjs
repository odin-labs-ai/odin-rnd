// Re-run Freefall's offline speed tables, each on its own upstream commit, in a container pinned by digest.
//
//   node scripts/freefall-rerun.mjs --list
//   node scripts/freefall-rerun.mjs --run <id> [--run <id> ...] --machine-class "<class>" [--out <dir>] [--upstream <full clone>]
//   node scripts/freefall-rerun.mjs --candidates --machine-class "<class>"     every table the map marks re-runnable
//   node scripts/freefall-rerun.mjs --today --machine-class "<class>"          each distinct command on the pinned commit
//
// The table map is research/freefall/tables.json. For each run the kit:
//   1. exports the run's upstream commit from a full clone (git archive; the commit id is checked) and proves the
//      exported files are that commit's tree, blob by blob, before anything runs (the manifest records the check),
//   2. installs it into a virtual environment inside the pinned image, with network: `pip install -e ".[dev]"` against
//      the commit's own pyproject (at these commits every listed dependency is pinned with ==, which a test reads;
//      nothing locks their hashes). The manifest records what `pip freeze --all` lists in that environment; the
//      build backend pip fetches for the editable install is pinned in the pyproject's build-system but not recorded,
//   3. starts a second container from the same image with networking disabled. In that one container it first checks
//      that loopback is the only interface and that a connection out fails with "network unreachable" (anything else
//      stops the run), then runs the table's published command with only two flags added: --label (the raw file's own
//      label) and --scratch (the output folder). In upstream's script every line that uses them builds an output or
//      working path or prints the summary line, and the raw file keeps every argument but --scratch (a test reads
//      those lines at each commit, with a clone at hand).
//   4. checks the raw result (every scenario holds n runs with the fields the compare tool counts) and only then writes
//      it, as upstream's script wrote it, with a manifest beside it: upstream commit, image digest, machine class,
//      command, n, start and end time, the offline check, the installed versions and the raw file's sha256.
// Needs git, docker and node. Nothing here reads a secret or calls a model.

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandProblems, effectiveArgs, offlineCheckPasses, rawProblems } from './freefall-compare.mjs';
import { IMAGE, UPSTREAM, archiveCommit, attributesFiles, upstreamClone, upstreamFile, verifyExport } from './freefall-upstream.mjs';
export { IMAGE };

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const MAP_FILE = join(ROOT, 'research/freefall/tables.json');
const PUBLISHED_PREFIX = '.venv/bin/python ';

export const loadMap = (file = MAP_FILE) => JSON.parse(readFileSync(file, 'utf8'));

/** Every run the kit knows: the map's tables at their publishing commit, and the today's-code runs at the pin. */
export function runsOf(map) {
  const tables = map.tables.map((t) => ({
    id: t.id,
    group: 'table',
    status: t.status,
    command: t.command,
    kind: t.kind,
    n: t.n,
    label: t.label,
    commit: map.publishingCommits[t.publishedIn].commit,
    // A table's run is held to upstream's own raw args at that commit (the kit's own fields aside).
    expectedArgs: (clone) => Object.fromEntries(Object.entries(JSON.parse(upstreamFile(clone, map.publishingCommits[t.publishedIn].commit, t.raw)).args).filter(([k]) => k !== 'label')),
  }));
  const today = map.todaysCode.runs.map((r) => ({
    id: r.id,
    group: 'today',
    status: 'today',
    command: r.command,
    kind: r.kind,
    n: r.n,
    label: r.id,
    commit: map.todaysCode.commit,
    // A today's-code run is held to the pinned default args plus its command's flags.
    expectedArgs: () => effectiveArgs(r.command, map.todaysCode.defaultArgs),
  }));
  return [...tables, ...today];
}

/** The published command as an argument list inside the container, with --label and --scratch added. */
export function benchArgv(run) {
  if (!run.command.startsWith(PUBLISHED_PREFIX)) throw new Error(`${run.id}: command does not start with "${PUBLISHED_PREFIX}"`);
  const args = run.command.slice(PUBLISHED_PREFIX.length).split(' ').filter(Boolean);
  if (args[0] !== 'scripts/bench_speed.py') throw new Error(`${run.id}: not a bench_speed command`);
  if (args.includes('--label') || args.includes('--scratch')) throw new Error(`${run.id}: the published command already sets an output flag`);
  return ['/src/.venv/bin/python', ...args, '--label', run.label, '--scratch', '/out'];
}

export const resultName = (run) => `${run.kind === 'replay' ? 'endpoint' : 'speed'}-result-${run.label}.json`;

// Runs first in the offline container. Exit 0 only when loopback is the sole interface and a connection out fails with
// ENETUNREACH; a timeout, a refusal or a success all stop the run. Its one output line goes into the manifest.
export const OFFLINE_CHECK = [
  'import errno, socket, sys',
  'names = sorted(n for _, n in socket.if_nameindex())',
  's = socket.socket()',
  's.settimeout(3)',
  'try:',
  '    s.connect(("1.1.1.1", 443))',
  '    code = "CONNECTED"',
  'except OSError as e:',
  '    code = errno.errorcode.get(e.errno, str(e.errno))',
  'print("offline-check: interfaces " + ",".join(names) + "; connect out " + code)',
  'sys.exit(0 if names == ["lo"] and code == "ENETUNREACH" else 3)',
].join('\n');

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} … exited ${r.status}\n${(r.stderr || '').slice(-2000)}`);
  return r.stdout;
}


function exportCommit(clone, commit, into) {
  // git archive honours export-ignore and export-subst from any .gitattributes in the tree and from the clone's
  // info/attributes; none of the pinned commits has one, and an export where one exists is refused.
  const attributes = attributesFiles(clone, commit);
  if (attributes.length) throw new Error(`${commit}: attributes that could change the export (${attributes.join(', ')}); refusing`);
  const tar = archiveCommit(clone, commit);
  sh('tar', ['-x', '-C', into], { input: tar, encoding: undefined });
  // The proof: the exported files are the commit's tree, blob by blob (throws on the first differing path).
  return verifyExport(clone, commit, into);
}

// Run as the calling user, so the files the containers write can be removed afterwards without root.
const asUser = () => (typeof process.getuid === 'function' ? ['--user', `${process.getuid()}:${process.getgid()}`, '-e', 'HOME=/tmp'] : []);

export function runOne(run, { clone, out, machineClass }) {
  const work = mkdtempSync(join(tmpdir(), `freefall-${run.id}-`));
  const src = join(work, 'src');
  const scratch = join(work, 'out');
  mkdirSync(src);
  mkdirSync(scratch);
  try {
    const exportVerified = exportCommit(clone, run.commit, src);
    sh('docker', ['pull', '--quiet', IMAGE]);
    const installed = sh('docker', [
      'run', '--rm', ...asUser(), '-v', `${src}:/src`, '-w', '/src', IMAGE,
      'sh', '-c', 'python -m venv /src/.venv && /src/.venv/bin/pip install --quiet --disable-pip-version-check -e ".[dev]" && /src/.venv/bin/pip freeze --all --disable-pip-version-check',
    ]).split('\n').map((l) => l.trim()).filter(Boolean).sort();
    // One offline container: the check runs first and the bench only if it passed ("$@" is the bench's argv).
    const startedAt = new Date().toISOString();
    const log = sh('docker', [
      'run', '--rm', ...asUser(), '--network', 'none', '-e', `FREEFALL_OFFLINE_CHECK=${OFFLINE_CHECK}`, '-v', `${src}:/src`, '-v', `${scratch}:/out`, '-w', '/src', IMAGE,
      'sh', '-c', 'python -c "$FREEFALL_OFFLINE_CHECK" && exec "$@"', 'sh', ...benchArgv(run),
    ]);
    const endedAt = new Date().toISOString();
    const offlineCheck = log.split('\n').find((l) => l.startsWith('offline-check: ')) ?? '';
    if (!offlineCheckPasses(offlineCheck)) throw new Error(`${run.id}: offline check did not pass (${offlineCheck || 'no output'})`);
    const produced = join(scratch, resultName(run));
    if (!existsSync(produced)) throw new Error(`${run.id}: no result file\n${log.slice(-2000)}`);
    const bytes = readFileSync(produced);
    const raw = JSON.parse(bytes);
    const problems = [...rawProblems(raw, run.kind, run.n), ...commandProblems(raw, run.expectedArgs(clone), run.n, run.kind)];
    if (raw.args?.label !== run.label) problems.push(`label ${raw.args?.label}, not ${run.label}`);
    if (problems.length) throw new Error(`${run.id}: the result is not a full run: ${problems.slice(0, 5).join('; ')}`);
    const manifest = {
      format: 'freefall-rerun-manifest',
      version: 1,
      id: run.id,
      group: run.group,
      upstreamRepository: UPSTREAM.replace(/\.git$/, ''),
      upstreamCommit: run.commit,
      image: IMAGE,
      machineClass,
      platform: raw.machine,
      command: run.command,
      addedFlags: ['--label', run.label, '--scratch', '/out'],
      n: run.n,
      startedAt,
      endedAt,
      network: { install: 'on', bench: 'none', offlineCheck },
      installed,
      rawSha256: createHash('sha256').update(bytes).digest('hex'),
      // The source the run used was verified equal to the pinned commit's tree before the install.
      exportVerified,
    };
    // Written beside the output under temporary names, then renamed over the old pair. A run that stops between the two
    // renames leaves a new raw file beside the old manifest, which the compare tool refuses by the manifest's sha256.
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, `.${run.id}.json.tmp`), bytes);
    writeFileSync(join(out, `.${run.id}.manifest.json.tmp`), `${JSON.stringify(manifest, null, 1)}\n`);
    renameSync(join(out, `.${run.id}.json.tmp`), join(out, `${run.id}.json`));
    renameSync(join(out, `.${run.id}.manifest.json.tmp`), join(out, `${run.id}.manifest.json`));
    return manifest;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function main(argv) {
  const map = loadMap();
  const runs = runsOf(map);
  if (argv.includes('--list')) {
    for (const r of runs) console.log(`${r.id.padEnd(34)} ${r.status.padEnd(16)} ${r.commit.slice(0, 7)}  n=${r.n}  ${r.command}`);
    return 0;
  }
  const value = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const machineClass = value('--machine-class');
  if (!machineClass) throw new Error('--machine-class is required (a class such as "GitHub-hosted ubuntu-latest", never a host name)');
  const ids = argv.flatMap((a, i) => (a === '--run' ? [argv[i + 1]] : []));
  let chosen = runs.filter((r) => ids.includes(r.id));
  if (argv.includes('--candidates')) chosen = chosen.concat(runs.filter((r) => r.status === 'candidate'));
  if (argv.includes('--today')) chosen = chosen.concat(runs.filter((r) => r.group === 'today'));
  const unknown = ids.filter((id) => !runs.some((r) => r.id === id));
  if (unknown.length) throw new Error(`unknown run id: ${unknown.join(', ')} (see --list)`);
  const refused = chosen.filter((r) => r.status === 'not-re-runnable');
  if (refused.length) throw new Error(`the map does not re-run these: ${refused.map((r) => r.id).join(', ')} (see the map's reason)`);
  if (!chosen.length) throw new Error('nothing to run: pass --run <id>, --candidates or --today');
  const given = value('--upstream') ?? process.env.FREEFALL_UPSTREAM;
  const clone = upstreamClone(given);
  const out = value('--out') ?? join(ROOT, 'research/freefall/runs/local');
  try {
    for (const run of chosen) {
      const m = runOne(run, { clone, out, machineClass });
      console.log(`${m.id}: ${m.upstreamCommit.slice(0, 7)} n=${m.n} ${m.startedAt} to ${m.endedAt}, ${m.network.offlineCheck}`);
    }
  } finally {
    if (!given) rmSync(clone, { recursive: true, force: true });
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
