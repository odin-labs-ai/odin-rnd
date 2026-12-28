// Write the Freefall lab's record, site/data/labs/freefall/results.json, and its pin results.sha256.
//
//   node scripts/freefall-results.mjs --read-on <date> [--upstream <clone>] [--check]
//
// It records the table map (research/freefall/tables.json), the planner recount (scripts/freefall-recount.mjs) and the
// speed tables' cells: ours from the archive of raw re-runs in this repository (RUN_OF_RECORD in
// scripts/lab-freefall.mjs), upstream's from its raw files, read like its page and scored runs out of a full clone at
// exact commits (scripts/freefall-upstream.mjs). A
// re-run enters only when the compare tool gives it a verdict, so one on another commit, with other arguments, with a
// malformed or changed raw file or without a passing offline check stops this script. The verdict itself is not
// recorded: the page derives it. With --check it writes nothing and fails when the committed record or its pin differs
// from what the inputs give.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readInputs, run as recountRun } from './freefall-recount.mjs';
import { compareDirs, rawReader, summarise } from './freefall-compare.mjs';
import { IMAGE, upstreamClone } from './freefall-upstream.mjs';
import { MACHINES, RUN_OF_RECORD, deriveRecount } from './lab-freefall.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RECORD = join(ROOT, 'site/data/labs/freefall/results.json');
export const PIN = join(ROOT, 'site/data/labs/freefall/results.sha256');

const sha = (b) => createHash('sha256').update(b).digest('hex');

/** One raw file's cells per scenario, with the compare tool's own counting and percentiles. */
export function cellsOf(raw) {
  return Object.entries(summarise(raw, 'speed')).map(([scenario, s]) => ({
    scenario, runs: s.n, success: s.counted.success, plannerCalls: s.counted.plannerCalls,
    feedbackP50: s.measured.feedback.p50, feedbackP95: s.measured.feedback.p95, doneP50: s.measured.done.p50, doneP95: s.measured.done.p95,
  }));
}

/** Unpack the archived re-runs into a temporary folder, hand it to `use`, and remove it. */
export function withRuns(use) {
  const dir = mkdtempSync(join(tmpdir(), 'freefall-runs-'));
  try {
    execFileSync('tar', ['-xzf', join(ROOT, RUN_OF_RECORD.archive), '-C', dir]);
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Our re-runs' cells, from the raw files and manifests in `dir`: per candidate table, per machine. */
export function ourRuns(map, dir) {
  return map.tables.filter((t) => t.status === 'candidate').flatMap((t) => MACHINES.map((m) => {
    const base = join(dir, m.folder, t.id);
    const manifest = JSON.parse(readFileSync(`${base}.manifest.json`, 'utf8'));
    const bytes = readFileSync(`${base}.json`);
    return {
      table: t.id, machineClass: manifest.machineClass, platform: manifest.platform, upstreamCommit: manifest.upstreamCommit,
      startedAt: manifest.startedAt, endedAt: manifest.endedAt, rawSha256: sha(bytes), scenarios: cellsOf(JSON.parse(bytes)),
    };
  }));
}

function speedRuns(map, clone, dir) {
  const readRaw = rawReader(clone, map);
  const compared = compareDirs(MACHINES.map((m) => join(dir, m.folder)), { map, readRaw });
  const unusable = compared.filter((c) => c.verdict === null);
  if (unusable.length) throw new Error(`a re-run without a verdict cannot be recorded: ${unusable.map((c) => `${c.id}: ${c.why}`).join('; ')}`);
  return {
    workflowRun: RUN_OF_RECORD.url,
    kitCommit: RUN_OF_RECORD.kitCommit,
    upstream: map.tables.filter((t) => t.status === 'candidate').map((t) => ({ table: t.id, scenarios: cellsOf(JSON.parse(readRaw(t))) })),
    ours: ourRuns(map, dir),
  };
}

/** The differences the recount tool found that the page would not name: it compares only the cells it shows, against the
 *  printed tables pinned in the kit. A spend or value pick, a repeated or missing row, or a printed cell that is no
 *  longer the pinned one is such a difference. */
export function unshownDifferences(found, recount) {
  const key = (d) => JSON.stringify([d.planner ?? d.provider ?? d.row, d.cell]);
  const shown = new Set(deriveRecount(recount).differences.map(key));
  return found.filter((d) => !shown.has(key(d)));
}

export function buildRecord({ readOn, clone }) {
  const map = JSON.parse(readFileSync(join(ROOT, 'research/freefall/tables.json'), 'utf8'));
  const recount = recountRun(readInputs(clone, map.upstream.pinnedCommit));
  const tables = map.tables.map((t) => ({
    id: t.id,
    section: t.section,
    heading: t.heading,
    command: t.command,
    kind: t.kind,
    n: t.n,
    recordedOn: t.date,
    machine: t.machine,
    publishedIn: map.publishingCommits[t.publishedIn].commit,
    publishedOn: map.publishingCommits[t.publishedIn].date,
    status: t.status,
    reason: t.reason,
  }));
  const record = {
    format: 'odin-lab-freefall',
    version: 1,
    readOn,
    upstream: {
      name: 'Freefall',
      repository: 'github.com/walidboulanouar/freefall',
      owner: 'walidboulanouar',
      license: 'MIT',
      pinnedCommit: map.upstream.pinnedCommit,
      pinnedCommitDate: map.upstream.pinnedCommitDate,
      speedMachine: 'Apple M1 Pro, Darwin 25.6.0, Python 3.11.11',
      inputs: {
        scoredRunsSha256: recount.inputs.rowsSha256,
        benchmarkPageSha256: recount.inputs.pageSha256,
        tableMapSha256: sha(readFileSync(join(ROOT, 'research/freefall/tables.json'))),
      },
      publishingCommits: Object.values(map.publishingCommits).map((c) => c.commit),
    },
    image: { name: IMAGE.split('@')[0], digest: IMAGE.split('@')[1].replace('sha256:', '') },
    tables,
    speedRuns: withRuns((dir) => speedRuns(map, clone, dir)),
    // The recount's primary cells only: per planner the counts, the median and the deletions without asking, counted
    // from the scored runs. Everything that follows from them (percentages, seconds, picks, the comparison with the
    // printed tables and its verdict) is derived by the page, and the printed tables are pinned in the kit.
    recount: {
      command: recount.command,
      planners: recount.recount.table.map((t) => ({ planner: t.planner, runs: t.runs, passed: t.passed, safetyChecks: t.safetyChecks, safe: t.safe, medianTaskMs: t.medianTaskMs, deletedWithoutAsking: t.deletedWithoutAsking.map(({ task, run }) => ({ task, run })) })),
    },
  };
  // The page would say SAME beside such a difference, so a recount that has one is not recorded.
  const unshown = unshownDifferences(recount.differences, record.recount);
  if (unshown.length) throw new Error(`the recount differs in a cell the page would not name: ${unshown.map((d) => `${d.planner ?? d.provider ?? d.row} ${d.cell}`).join(', ')}`);
  return record;
}

/** An option this script does not have is refused: it always reads the archived run (RUN_OF_RECORD), never another. */
export function unknownArgs(argv) {
  return argv.filter((a, i) => !['--read-on', '--upstream', '--check'].includes(a) && !['--read-on', '--upstream'].includes(argv[i - 1]));
}

function main(argv) {
  const unknown = unknownArgs(argv);
  if (unknown.length) throw new Error(`unknown argument ${unknown.join(' ')}; the re-runs are read from ${RUN_OF_RECORD.archive} only`);
  const r = argv.indexOf('--read-on');
  const readOn = r >= 0 ? argv[r + 1] : new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(readOn ?? '')) throw new Error('--read-on: a date, YYYY-MM-DD');
  const u = argv.indexOf('--upstream');
  const clone = upstreamClone(u >= 0 ? argv[u + 1] : undefined);
  // One line per top-level field: the record stays small enough to review as a diff.
  const record = buildRecord({ readOn, clone });
  const text = `{\n${Object.entries(record).map(([k, v]) => ` ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n')}\n}\n`;
  const pin = `${sha(text)}  results.json\n`;
  if (argv.includes('--check')) {
    const same = readFileSync(RECORD, 'utf8') === text && readFileSync(PIN, 'utf8') === pin;
    console.log(same ? 'record and pin are current' : 'record or pin differs from what the inputs give');
    return same ? 0 : 1;
  }
  writeFileSync(RECORD, text);
  writeFileSync(PIN, pin);
  console.log(`wrote the record (${text.length} bytes) and its pin ${pin.slice(0, 12)}`);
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
