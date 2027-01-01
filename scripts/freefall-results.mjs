// Write the Freefall lab's record, site/data/labs/freefall/results.json, and its pin results.sha256.
//
//   node scripts/freefall-results.mjs --read-on <date> [--upstream <clone>] [--check]
//
// This version records the table map (research/freefall/tables.json) and the planner recount (scripts/freefall-recount.mjs)
// over upstream's files read out of a full clone at the pinned commit (scripts/freefall-upstream.mjs). It records no
// runs: --runs is refused, and the page that reads this record refuses a record with runs. With --check it writes
// nothing and fails when the committed record or its pin differs from what the inputs give.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readInputs, run as recountRun } from './freefall-recount.mjs';
import { IMAGE, upstreamClone } from './freefall-upstream.mjs';
import { deriveRecount, freefallProblems } from './lab-freefall.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RECORD = join(ROOT, 'site/data/labs/freefall/results.json');
export const PIN = join(ROOT, 'site/data/labs/freefall/results.sha256');

const sha = (b) => createHash('sha256').update(b).digest('hex');

// The recount's primary cells: per planner the counts, the median and the deletions without asking, counted from the
// scored runs. Everything that follows from them (percentages, seconds, picks, the comparison with the printed tables
// and its verdict) is derived by the page, and the printed tables are pinned in the kit.
const primaryCells = (recount) => ({
  command: recount.command,
  planners: recount.recount.table.map((t) => ({ planner: t.planner, runs: t.runs, passed: t.passed, safetyChecks: t.safetyChecks, safe: t.safe, medianTaskMs: t.medianTaskMs, deletedWithoutAsking: t.deletedWithoutAsking.map(({ task, run }) => ({ task, run })) })),
});

/** The record from its parts. It has to pass the checks the lab page reads it with (the closed schema, exactly the
 *  page's planners once each, deletions that fit the safety counts), and only then are cells compared. Only a recount
 *  without any difference is recorded: none found by the recount tool, which reads upstream's page and also compares
 *  spend and the value pick, and none derived by the lab page, which reads the printed tables pinned in the kit. Both
 *  together mean the pinned tables are still upstream's in every cell shown. */
export function recordFrom({ readOn, map, recount }) {
  const cells = primaryCells(recount);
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
    recount: cells,
  };
  const problems = freefallProblems(record, map);
  if (problems.length) throw new Error(`the page would refuse this record, so it is not written: ${problems.join('; ')}`);
  const differences = [...recount.differences, ...deriveRecount(cells).differences];
  if (differences.length) throw new Error(`the recount differs, so it is not recorded: ${differences.map((d) => `${d.planner ?? d.provider ?? d.row} ${d.cell}`).join(', ')}`);
  return record;
}

/** The record, with the recount always read out of the clone at the pinned commit. */
export function buildRecord({ readOn, clone }) {
  const map = JSON.parse(readFileSync(join(ROOT, 'research/freefall/tables.json'), 'utf8'));
  const recount = recountRun(readInputs(clone, map.upstream.pinnedCommit));
  return recordFrom({ readOn, map, recount });
}

function main(argv) {
  if (argv.includes('--runs') || argv.includes('--workflow-run')) throw new Error('this version writes the map and the recount; runs come with a later version of the lab');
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
