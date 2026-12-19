// Write the Freefall lab's record, site/data/labs/freefall/results.json, and its pin results.sha256.
//
//   node scripts/freefall-results.mjs [--runs <dir> [--runs …] --workflow-run <url>] --read-on <date> [--upstream <clone>] [--check]
//
// Without --runs the record holds the map and the recount only, and the page says no re-run is recorded yet.
//
// Everything in the record comes from the table map (research/freefall/tables.json), upstream's published files read
// out of a full clone at the pinned commit (scripts/freefall-upstream.mjs), the recount (scripts/freefall-recount.mjs)
// and the comparison (scripts/freefall-compare.mjs) over the re-runs the kit wrote, one folder per machine class. The
// sha256 of every raw result file is kept in the record, so a copy of the workflow's artifacts can be checked against it. With --check it writes nothing and fails when the
// committed record or its pin differs from what it would write.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareDirs, rawReader } from './freefall-compare.mjs';
import { readInputs, run as recountRun } from './freefall-recount.mjs';
import { IMAGE } from './freefall-rerun.mjs';
import { upstreamClone } from './freefall-upstream.mjs';
import { readdirSync } from 'node:fs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RECORD = join(ROOT, 'site/data/labs/freefall/results.json');
export const PIN = join(ROOT, 'site/data/labs/freefall/results.sha256');

const sha = (b) => createHash('sha256').update(b).digest('hex');

// The record keeps what the page shows: the counts, p50 of the feedback, action and answer clocks, p50 and p95 of done
// (end-of-speech tables: of the endpoint), and frames to model; in a comparison each value is [here, upstream]. The
// compare tool's full output, every clock and delta, is rebuilt from the raw files at any time.
const P50_ONLY = ['feedback', 'action', 'answer'];
const BOTH = ['done', 'endpoint'];
const keepClock = (k) => P50_ONLY.includes(k) || BOTH.includes(k) || k === 'framesToModel';
function slimRerun(r) {
  const { scenarios, ...rest } = r;
  return {
    ...rest,
    scenarios: scenarios.map((s) => ({
      scenario: s.scenario,
      n: [s.n.ours, s.n.upstream],
      counted: Object.fromEntries(Object.entries(s.counted).map(([k, v]) => [k, [v.ours, v.upstream]])),
      measured: Object.fromEntries(
        Object.entries(s.measured).filter(([k]) => keepClock(k)).map(([k, v]) => [k, v.p50 ? (BOTH.includes(k) ? { p50: [v.p50.ours, v.p50.upstream], p95: [v.p95.ours, v.p95.upstream] } : { p50: [v.p50.ours, v.p50.upstream] }) : [v.ours, v.upstream]]),
      ),
    })),
  };
}
function slimSummary(summary) {
  return Object.fromEntries(Object.entries(summary).map(([name, s]) => [name, { n: s.n, counted: s.counted, measured: Object.fromEntries(Object.entries(s.measured).filter(([k]) => keepClock(k)).map(([k, v]) => [k, v && typeof v === 'object' ? (BOTH.includes(k) ? [v.p50, v.p95] : [v.p50]) : v])) }]));
}

export function buildRecord({ runDirs, workflowRun, readOn, clone }) {
  const map = JSON.parse(readFileSync(join(ROOT, 'research/freefall/tables.json'), 'utf8'));
  const recount = recountRun(readInputs(clone, map.upstream.pinnedCommit));
  const compared = compareDirs(runDirs, { map, readRaw: rawReader(clone, map) });
  // The sha256 of each raw result as the kit wrote it (the manifest's facts are in the record itself).
  const rawFiles = runDirs.flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.manifest.json')).sort().map((f) => ({ run: f.replace(/\.json$/, ''), machineClass: JSON.parse(readFileSync(join(dir, f.replace(/\.json$/, '.manifest.json')), 'utf8')).machineClass, sha256: sha(readFileSync(join(dir, f))) })));
  const classes = [...new Set(compared.map((c) => c.ourMachine))];
  const tables = map.tables.map((t) => {
    return {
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
      reruns: compared.filter((c) => c.table === t.id && c.verdict !== null).map(slimRerun),
    };
  });
  const today = compared.filter((c) => c.label === "today's code").map(({ summary, ...rest }) => ({ ...rest, summary: slimSummary(summary) }));
  return {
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
    workflowRun,
    machineClasses: classes,
    rawFiles,
    tables,
    today,
    recount: {
      command: recount.command,
      n: recount.n,
      verdict: recount.verdict,
      differences: recount.differences,
      medianBasis: recount.medianBasis,
      tableHash: recount.tableHash,
      planners: recount.recount.table.map(({ medianTaskMsSuccessfulOnly, ...keep }) => keep),
      published: recount.published.planners,
      picks: recount.recount.picks,
      providers: recount.published.providers,
      tasks: recount.recount.tasks,
      safetyTasks: recount.recount.safetyTasks,
    },
  };
}

function main(argv) {
  const dirs = argv.flatMap((a, i) => (a === '--runs' ? [argv[i + 1]] : []));
  const at = argv.indexOf('--workflow-run');
  const workflowRun = at >= 0 ? argv[at + 1] : null;
  if (Boolean(dirs.length) !== Boolean(workflowRun)) throw new Error('pass --runs <dir> (one per machine class) together with --workflow-run <url>, or neither');
  if (workflowRun && !/^https:\/\/github\.com\/odin-labs-ai\/odin-rnd\/actions\/runs\/\d+$/.test(workflowRun)) throw new Error('--workflow-run: a run of this repository');
  const r = argv.indexOf('--read-on');
  const readOn = r >= 0 ? argv[r + 1] : new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(readOn ?? '')) throw new Error('--read-on: a date, YYYY-MM-DD');
  const u = argv.indexOf('--upstream');
  const clone = upstreamClone(u >= 0 ? argv[u + 1] : undefined);
  // One line per top-level field: the record stays small enough to review as a diff.
  const record = buildRecord({ runDirs: dirs, workflowRun, readOn, clone });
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
