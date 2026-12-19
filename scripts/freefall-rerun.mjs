// Re-run Freefall's offline speed tables, each on its own upstream commit, in a container pinned by digest.
//
//   node scripts/freefall-rerun.mjs --list
//   node scripts/freefall-rerun.mjs --run <id> [--run <id> ...] --machine-class "<class>" [--out <dir>] [--upstream <full clone>]
//   node scripts/freefall-rerun.mjs --candidates --machine-class "<class>"     every table the map marks re-runnable
//   node scripts/freefall-rerun.mjs --today --machine-class "<class>"          each distinct command on the pinned commit
//
// The table map is research/freefall/tables.json. For each run the kit:
//   1. exports the run's upstream commit from a full clone (git archive; the commit id is checked, so the code is exactly
//      that commit),
//   2. installs it into a virtual environment inside the pinned image, with network (pip, from the commit's exact pins),
//   3. starts a second container from the same image with networking disabled, checks that an outside connection is
//      refused, and runs the table's published command with only two flags added: --label (the raw file's own label)
//      and --scratch (where the result is written). Neither flag changes what is measured.
//   4. writes the raw result as upstream's script wrote it, and a manifest beside it: upstream commit, image digest,
//      machine class, command, n, start and end time, and the egress check.
// Needs git, docker and node. Nothing here reads a secret or calls a model.

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UPSTREAM, checkCommit, upstreamClone } from './freefall-upstream.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const MAP_FILE = join(ROOT, 'research/freefall/tables.json');
export const IMAGE = 'python:3.11.11-slim-bookworm@sha256:081075da77b2b55c23c088251026fb69a7b2bf92471e491ff5fd75c192fd38e5';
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

const EGRESS_PROBE = [
  '/usr/local/bin/python',
  '-c',
  'import socket\ns = socket.socket()\ns.settimeout(3)\ntry:\n    s.connect(("1.1.1.1", 443))\n    print("connected")\nexcept OSError as e:\n    print("refused:", type(e).__name__)',
];

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} … exited ${r.status}\n${(r.stderr || '').slice(-2000)}`);
  return r.stdout;
}


function exportCommit(clone, commit, into) {
  checkCommit(clone, commit);
  const tar = execFileSync('git', ['-C', clone, 'archive', '--format=tar', commit], { maxBuffer: 1 << 30 });
  sh('tar', ['-x', '-C', into], { input: tar, encoding: undefined });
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
    exportCommit(clone, run.commit, src);
    sh('docker', ['pull', '--quiet', IMAGE]);
    sh('docker', [
      'run', '--rm', ...asUser(), '-v', `${src}:/src`, '-w', '/src', IMAGE,
      'sh', '-c', 'python -m venv /src/.venv && /src/.venv/bin/pip install --quiet --disable-pip-version-check -e ".[dev]"',
    ]);
    const offline = ['run', '--rm', ...asUser(), '--network', 'none', '-v', `${src}:/src`, '-v', `${scratch}:/out`, '-w', '/src', IMAGE];
    const egress = sh('docker', [...offline, ...EGRESS_PROBE]).trim();
    if (!egress.startsWith('refused')) throw new Error(`${run.id}: the offline container reached the network (${egress})`);
    const startedAt = new Date().toISOString();
    const log = sh('docker', [...offline, ...benchArgv(run)]);
    const endedAt = new Date().toISOString();
    const produced = join(scratch, resultName(run));
    if (!existsSync(produced)) throw new Error(`${run.id}: no result file\n${log.slice(-2000)}`);
    mkdirSync(out, { recursive: true });
    copyFileSync(produced, join(out, `${run.id}.json`));
    const raw = JSON.parse(readFileSync(produced, 'utf8'));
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
      network: { install: 'on', bench: 'none', egressCheck: egress },
    };
    writeFileSync(join(out, `${run.id}.manifest.json`), `${JSON.stringify(manifest, null, 1)}\n`);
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
  if (refused.length) throw new Error(`not re-runnable on a public commit: ${refused.map((r) => r.id).join(', ')} (see the map's reason)`);
  if (!chosen.length) throw new Error('nothing to run: pass --run <id>, --candidates or --today');
  const clone = upstreamClone(value('--upstream'));
  const out = value('--out') ?? join(ROOT, 'research/freefall/runs/local');
  for (const run of chosen) {
    const m = runOne(run, { clone, out, machineClass });
    console.log(`${m.id}: ${m.upstreamCommit.slice(0, 7)} n=${m.n} ${m.startedAt} to ${m.endedAt} egress ${m.network.egressCheck}`);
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
