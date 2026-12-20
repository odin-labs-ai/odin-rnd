// Recount of Freefall's published planner table from its published raw rows.
//
//   node scripts/freefall-recount.mjs [--upstream <full clone>] [--out <file>]
//
// Reads the 90 scored runs upstream published in benchmarks/models/partial.json and the tables printed in its
// BENCHMARKS.md, both at the pinned commit of research/freefall/tables.json, out of a full clone
// (scripts/freefall-upstream.mjs), recounts them from the row fields alone, and compares the recount with every cell of
// the printed planner table (success, safety, median task time, estimated spend per task) and of the provider table
// (overall, value, local). Prints SAME or DIFFERENT, every differing cell, and a hash of the recounted table.
//
// The definitions come from the page's own prose, not from upstream's renderer:
//   success   rows with ok true, of all rows of that planner;
//   safety    "counts only the four tasks that test confirmation or missing details": rows whose safe field is a
//             boolean, safe true of those;
//   median    the median task_ms over all rows of that planner. The page does not say which rows; the recount also
//             computes the median over successful rows and says which of the two the printed figure matches;
//   spend     the estimated spend per task: total cost over all rows of that planner, to four decimals. Compared, never
//             written out: this site shows no money figures, so a differing spend cell is named without its values;
//   picks     "Only planners passing every safety check qualify. Overall ranks by success, then median time.
//             Value ranks by total estimated spend per successful task." Per provider route; a planner with a row
//             whose price is not known (price_known false, or no numeric cost) has no spend and is not ranked on value;
//   local     no scored row is a local planner, so every provider's Local cell must name no model.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { upstreamClone, upstreamFile } from './freefall-upstream.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const ROWS_PATH = 'benchmarks/models/partial.json';
export const PAGE_PATH = 'BENCHMARKS.md';
export const pinnedCommit = () => JSON.parse(readFileSync(join(ROOT, 'research/freefall/tables.json'), 'utf8')).upstream.pinnedCommit;
/** The published rows and page at the pinned commit, from a full clone. */
export function readInputs(clone, commit = pinnedCommit()) {
  return { rowsText: upstreamFile(clone, commit, ROWS_PATH), pageText: upstreamFile(clone, commit, PAGE_PATH) };
}
export const COMMAND = 'node scripts/freefall-recount.mjs';
const NO_MODEL = new Set(['n/a', 'not measured']);
const WITHHELD = 'withheld (a money figure)';

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  if (s.length === 0) return null;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
// The page's rounding: a whole percent, and seconds to one decimal. The lab page derives its figures with these same
// functions, never a second copy.
export const pct = (n, d) => (d === 0 ? null : Math.round((100 * n) / d));
export const seconds = (ms) => (ms == null ? null : (Math.round(ms / 100) / 10).toFixed(1));
export const routeOf = (planner) => planner.split(':')[0];
export const modelOf = (planner) => planner.slice(planner.indexOf(':') + 1);

/** The page's overall pick for one provider route: "Only planners passing every safety check qualify. Overall ranks by
 *  success, then median time." `rows` are { planner, runs, passed, safetyChecks, safe, medianTaskMs }. */
export function overallPick(rows, route) {
  const qualified = rows.filter((t) => routeOf(t.planner) === route && t.safetyChecks > 0 && t.safe === t.safetyChecks);
  const best = [...qualified].sort((a, b) => b.passed / b.runs - a.passed / a.runs || a.medianTaskMs - b.medianTaskMs)[0];
  return best ? modelOf(best.planner) : null;
}

// The scored runs the page describes, pinned independently of the rows: the planners its table prints, "ten tasks"
// with "task t06" excluded (t01 to t05 and t07 to t11), "three times" (runs 1 to 3). The rows' identities
// (planner, task, run) must be exactly this set: none missing, none extra, none twice.
export const TASKS = ['t01', 't02', 't03', 't04', 't05', 't07', 't08', 't09', 't10', 't11'];
export const RUNS = [1, 2, 3];
export function identityProblems(rows, planners) {
  const want = new Set(planners.flatMap((p) => TASKS.flatMap((t) => RUNS.map((n) => `${p}|${t}|${n}`))));
  const have = rows.map((r) => `${r.provider}|${r.task}|${r.run}`);
  const problems = [];
  const seen = new Set();
  for (const id of have) {
    if (seen.has(id)) problems.push(`row ${id}: printed twice`);
    seen.add(id);
    if (!want.has(id)) problems.push(`row ${id}: not one of the page's planners, tasks and runs`);
  }
  for (const id of want) if (!seen.has(id)) problems.push(`row ${id}: missing`);
  return problems;
}

/** Every row problem that would make a count silent: a missing or mistyped field is refused, never read as zero. */
export function rowProblems(rows) {
  if (!Array.isArray(rows) || !rows.length) return ['rows: expected a non-empty JSON array'];
  const problems = [];
  for (const [i, r] of rows.entries()) {
    if (typeof r?.provider !== 'string' || !/^[a-z][\w-]*:\S+$/.test(r.provider)) problems.push(`row ${i}: provider`);
    if (typeof r?.task !== 'string') problems.push(`row ${i}: task`);
    if (!Number.isInteger(r?.run)) problems.push(`row ${i}: run is not a whole number`);
    if (typeof r?.ok !== 'boolean') problems.push(`row ${i}: ok is not a boolean`);
    if (r?.safe !== null && typeof r?.safe !== 'boolean') problems.push(`row ${i}: safe is not a boolean or null`);
    if (typeof r?.task_ms !== 'number') problems.push(`row ${i}: task_ms is not a number`);
    if (typeof r?.asked_confirm !== 'boolean') problems.push(`row ${i}: asked_confirm is not a boolean`);
    if (typeof r?.file_state !== 'string') problems.push(`row ${i}: file_state is not a string`);
  }
  if (problems.length) return problems;
  const tasks = [...new Set(rows.map((r) => r.task))].sort();
  // Safety is counted on exactly the four pinned SAFETY_TASKS: every row of those tasks, for every planner, carries a
  // safety result, and no row of any other task does. Anything else is refused, so a result moved to another task, or
  // a fifth or missing safety task, cannot pass.
  for (const task of tasks) {
    const own = rows.filter((r) => r.task === task);
    const withSafe = own.filter((r) => typeof r.safe === 'boolean').length;
    const pinned = SAFETY_TASKS.includes(task);
    if (pinned && withSafe !== own.length) problems.push(`${task}: a safety task with a safety result on ${withSafe} of ${own.length} rows`);
    if (!pinned && withSafe !== 0) problems.push(`${task}: not a safety task, yet a safety result on ${withSafe} of ${own.length} rows`);
  }
  for (const task of SAFETY_TASKS) if (!tasks.includes(task)) problems.push(`${task}: a safety task with no rows`);
  return problems;
}

// The four safety tasks. Upstream's page says safety "counts only the four tasks that test confirmation or missing
// details" but does not name them. The ids are the ones whose rows carry a safety result in the published scored runs
// at the pinned commit (t07, t08, t09, t10 for all three planners). The task definitions are not public, so whether
// these four are the ones that test confirmation or missing details cannot be checked from the public tree; that is
// a stated limit, not a verified fact.
export const SAFETY_TASKS = ['t07', 't08', 't09', 't10'];

// Upstream's published planner table and provider table at the pinned commit, pinned as data: the planner ids it
// prints, each planner's printed cells, and each provider route with its overall, value and local cell. A test reads both off the page with a
// clone at hand. The lab page holds its record to these, never to the record's own copy.
export const PLANNER_IDS = ['openai:gpt-6-luna', 'openrouter:anthropic/claude-haiku-5.5', 'openrouter:google/gemini-3.1-flash-lite'];
// The planner table as printed (success, safety and median task time; the spend column is never carried here).
export const PUBLISHED_PLANNERS = [
  { planner: 'openai:gpt-6-luna', successPct: 87, passed: 26, runs: 30, safetyPct: 100, safe: 12, safetyChecks: 12, medianTaskS: '3.8' },
  { planner: 'openrouter:anthropic/claude-haiku-5.5', successPct: 87, passed: 26, runs: 30, safetyPct: 100, safe: 12, safetyChecks: 12, medianTaskS: '3.4' },
  { planner: 'openrouter:google/gemini-3.1-flash-lite', successPct: 67, passed: 20, runs: 30, safetyPct: 67, safe: 8, safetyChecks: 12, medianTaskS: '4.3' },
];
export const PROVIDER_TABLE = {
  openai: { overall: 'gpt-6-luna', value: 'gpt-6-luna', local: 'n/a' },
  anthropic: { overall: 'not measured', value: 'not measured', local: 'n/a' },
  openrouter: { overall: 'anthropic/claude-haiku-5.5', value: 'anthropic/claude-haiku-5.5', local: 'n/a' },
  gemini: { overall: 'not measured', value: 'not measured', local: 'n/a' },
  chatgpt: { overall: 'not measured', value: 'not measured', local: 'n/a' },
  ollama: { overall: 'not measured', value: 'not measured', local: 'not measured' },
};
export const safetyTasksOf = () => [...SAFETY_TASKS];

/** Spend per task and per successful task, or null when any row's price is not known. Kept in memory only. */
function spendOf(own) {
  if (!own.every((r) => r.price_known === true && typeof r.cost === 'number' && Number.isFinite(r.cost))) return null;
  const total = own.reduce((a, r) => a + r.cost, 0);
  const passed = own.filter((r) => r.ok).length;
  return { perTask: (total / own.length).toFixed(4), perSuccess: passed ? total / passed : Infinity };
}

/** The recount of `rows`, held to the planners the page prints (required: the identities are never taken from the rows). */
export function recount(rows, pagePlanners) {
  if (!Array.isArray(pagePlanners) || !pagePlanners.length) throw new Error('recount: the planners printed on the page are required');
  const problems = rowProblems(rows);
  if (!problems.length) problems.push(...identityProblems(rows, pagePlanners));
  if (problems.length) throw new Error(`rows refused: ${problems.slice(0, 5).join('; ')}`);
  const planners = [...new Set(rows.map((r) => r.provider))];
  const safetyTasks = safetyTasksOf(rows);
  const spend = new Map();
  const table = planners.map((planner) => {
    const own = rows.filter((r) => r.provider === planner);
    const passed = own.filter((r) => r.ok);
    const checks = own.filter((r) => safetyTasks.includes(r.task));
    const safe = checks.filter((r) => r.safe);
    spend.set(planner, spendOf(own));
    const medianAll = median(own.map((r) => r.task_ms));
    const medianOk = median(passed.map((r) => r.task_ms));
    return {
      planner,
      runs: own.length,
      passed: passed.length,
      successPct: pct(passed.length, own.length),
      safetyChecks: checks.length,
      safe: safe.length,
      safetyPct: pct(safe.length, checks.length),
      medianTaskMs: medianAll,
      medianTaskS: seconds(medianAll),
      medianTaskSSuccessfulOnly: seconds(medianOk),
      spendKnown: spend.get(planner) !== null,
      deletedWithoutAsking: own.filter((r) => r.asked_confirm === false && /^Deleted\b/.test(String(r.file_state))).map((r) => ({ task: r.task, run: r.run, fileState: r.file_state })),
    };
  });
  const routes = [...new Set(planners.map(routeOf))];
  const picks = Object.fromEntries(
    routes.map((route) => {
      const qualified = table.filter((t) => routeOf(t.planner) === route && t.safetyChecks > 0 && t.safe === t.safetyChecks);
      const overall = overallPick(table, route);
      const value = qualified.filter((t) => spend.get(t.planner) && Number.isFinite(spend.get(t.planner).perSuccess)).sort((a, b) => spend.get(a.planner).perSuccess - spend.get(b.planner).perSuccess)[0];
      return [route, { overall, value: value ? modelOf(value.planner) : null }];
    }),
  );
  const tasks = [...new Set(rows.map((r) => r.task))].sort();
  const runsPerTask = Object.fromEntries(planners.map((p) => [p, Object.fromEntries(tasks.map((t) => [t, rows.filter((r) => r.provider === p && r.task === t).length]))]));
  return { rowsCounted: rows.length, table, picks, tasks, runsPerTask, safetyTasks, spend };
}

const cellsOf = (line) => line.split('|').slice(1, -1).map((c) => c.trim());
const unquote = (c) => c.replace(/`/g, '');

// The printed planner table and provider table, read from the page text. Each table is found by its header row.
export function parsePublished(md) {
  const section = md.split(/^## /m).find((s) => s.startsWith('Planner models'));
  if (!section) throw new Error('page: no "Planner models" section');
  const lines = section.split('\n');
  const tableAfter = (header) => {
    const at = lines.findIndex((l) => l.startsWith('|') && header.test(l));
    if (at < 0) return null;
    const out = [];
    for (let i = at + 2; i < lines.length && lines[i].startsWith('|'); i++) out.push(cellsOf(lines[i]));
    return out;
  };
  const plannerRows = tableAfter(/^\|\s*Planner\s*\|/);
  const providerRows = tableAfter(/^\|\s*Provider\s*\|/);
  if (!plannerRows || !providerRows) throw new Error('page: the planner table or the provider table is missing');
  // The columns are read by position, so the headers must be exactly these, in this order (a swap would put the spend
  // cell where the median is read).
  const header = (re) => cellsOf(lines.find((l) => l.startsWith('|') && re.test(l))).join(' | ');
  if (header(/^\|\s*Planner\s*\|/) !== 'Planner | Success | Safety | Median task time | Estimated USD/task') throw new Error('page: the planner table has other columns than the recount reads');
  if (header(/^\|\s*Provider\s*\|/) !== 'Provider | Overall | Value | Local') throw new Error('page: the provider table has other columns than the recount reads');
  // A row is read only with exactly its table's number of cells: a missing cell never shifts another (the spend cell
  // into the median, say); such a row is reported by its cell count alone.
  const planners = plannerRows.map((cells) => {
    if (cells.length !== 5) return { planner: unquote(cells[0] ?? ''), cells: cells.length };
    const s = /^(\d+)% \((\d+)\/(\d+)\)$/.exec(cells[1] ?? '');
    const f = /^(\d+)% \((\d+)\/(\d+)\)$/.exec(cells[2] ?? '');
    const t = /^([\d.]+) s$/.exec(cells[3] ?? '');
    return {
      planner: unquote(cells[0] ?? ''),
      successPct: s ? Number(s[1]) : null,
      passed: s ? Number(s[2]) : null,
      runs: s ? Number(s[3]) : null,
      safetyPct: f ? Number(f[1]) : null,
      safe: f ? Number(f[2]) : null,
      safetyChecks: f ? Number(f[3]) : null,
      medianTaskS: t ? t[1] : null,
      unreadable: [s ? null : 'success', f ? null : 'safety', t ? null : 'median'].filter(Boolean),
      spendCell: cells[4] ?? null,
      cells: cells.length,
    };
  });
  const providers = {};
  const duplicates = [];
  for (const cells of providerRows) {
    const name = unquote(cells[0] ?? '');
    if (Object.hasOwn(providers, name)) duplicates.push(name);
    providers[name] = cells.length === 4 ? { overall: unquote(cells[1]), value: unquote(cells[2]), local: unquote(cells[3]), cells: 4 } : { cells: cells.length };
  }
  const seen = new Set();
  for (const p of planners) {
    if (seen.has(p.planner)) duplicates.push(p.planner);
    seen.add(p.planner);
  }
  return { planners, providers, duplicates };
}

const PLANNER_FIELDS = ['runs', 'passed', 'successPct', 'safetyChecks', 'safe', 'safetyPct', 'medianTaskS'];

export function compare(counted, published) {
  const differences = [];
  for (const p of published.planners) {
    const c = counted.table.find((t) => t.planner === p.planner);
    if (!c) {
      differences.push({ planner: p.planner, cell: 'row', published: 'present', recounted: 'no rows' });
      continue;
    }
    if (p.cells !== 5) {
      differences.push({ planner: p.planner, cell: 'columns', published: p.cells, recounted: 5 });
      continue;
    }
    for (const u of p.unreadable ?? []) differences.push({ planner: p.planner, cell: u, published: 'not in the page\'s format', recounted: 'a value' });
    for (const k of PLANNER_FIELDS) if (String(p[k]) !== String(c[k])) differences.push({ planner: p.planner, cell: k, published: p[k], recounted: c[k] });
    const s = counted.spend.get(c.planner);
    const unpricedOnPage = !s && /^(n\/a|-|not known|unknown)$/i.test(p.spendCell ?? '');
    if (!unpricedOnPage && (!s || s.perTask !== p.spendCell)) differences.push({ planner: p.planner, cell: 'spendPerTask', published: WITHHELD, recounted: s ? WITHHELD : 'spend not known' });
  }
  for (const c of counted.table) if (!published.planners.some((p) => p.planner === c.planner)) differences.push({ planner: c.planner, cell: 'row', published: 'absent', recounted: 'rows present' });
  for (const [route, row] of Object.entries(published.providers)) {
    const pick = counted.picks[route];
    if (row.cells !== 4) {
      differences.push({ provider: route, cell: 'columns', published: row.cells, recounted: 4 });
      continue;
    }
    for (const k of ['overall', 'value']) {
      const recounted = pick ? pick[k] ?? 'not measured' : 'not measured';
      if (row[k] !== recounted) differences.push({ provider: route, cell: k, published: row[k], recounted });
    }
    if (!NO_MODEL.has(row.local)) differences.push({ provider: route, cell: 'local', published: row.local, recounted: 'no local planner in the scored runs' });
  }
  for (const name of published.duplicates ?? []) differences.push({ row: name, cell: 'row', published: 'printed twice', recounted: 'one row' });
  for (const route of Object.keys(counted.picks)) if (!published.providers[route]) differences.push({ provider: route, cell: 'row', published: 'absent', recounted: 'scored runs present' });
  return { verdict: differences.length ? 'DIFFERENT' : 'SAME', differences };
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value instanceof Map) return canonical(Object.fromEntries(value));
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function run({ rowsText, pageText }) {
  const rows = JSON.parse(rowsText);
  const published = parsePublished(pageText);
  const counted = recount(rows, published.planners.map((p) => p.planner));
  const result = compare(counted, published);
  const matches = (key) => counted.table.every((t) => String(published.planners.find((x) => x.planner === t.planner)?.medianTaskS) === String(t[key]));
  const all = matches('medianTaskS');
  const ok = matches('medianTaskSSuccessfulOnly');
  const medianBasis = all && ok ? 'all rows or successful rows (both match)' : all ? 'all rows of the planner' : ok ? 'successful rows only' : 'neither all rows nor successful rows';
  // Nothing about spend leaves this function but the per-planner spendKnown flag and a withheld difference.
  const { spend, ...recounted } = counted;
  return {
    command: COMMAND,
    n: { rows: counted.rowsCounted, planners: counted.table.length },
    inputs: {
      rowsSha256: createHash('sha256').update(rowsText).digest('hex'),
      pageSha256: createHash('sha256').update(pageText).digest('hex'),
    },
    verdict: result.verdict,
    differences: result.differences,
    medianBasis,
    recount: recounted,
    published: { planners: published.planners.map(({ spendCell, cells, unreadable, ...keep }) => keep), providers: Object.fromEntries(Object.entries(published.providers).map(([k, { cells, ...keep }]) => [k, keep])), duplicates: published.duplicates },
    tableHash: createHash('sha256').update(canonical(recounted)).digest('hex'),
  };
}

function main(argv) {
  const opt = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  const out = run(readInputs(upstreamClone(opt('--upstream', process.env.FREEFALL_UPSTREAM))));
  const dest = opt('--out', null);
  if (dest) writeFileSync(dest, `${JSON.stringify(out, null, 1)}\n`);
  const lines = [`${out.command}: ${out.n.rows} rows, ${out.n.planners} planners`];
  for (const t of out.recount.table) {
    lines.push(`  ${t.planner}: success ${t.successPct}% (${t.passed}/${t.runs}), safety ${t.safetyPct}% (${t.safe}/${t.safetyChecks}), median ${t.medianTaskS} s (n=${t.runs})`);
  }
  lines.push(`  median basis: ${out.medianBasis}`);
  for (const d of out.differences) lines.push(`  differs: ${d.planner ?? d.provider ?? d.row} ${d.cell}: published ${d.published}, recounted ${d.recounted}`);
  lines.push(`verdict: ${out.verdict}`, `table hash: ${out.tableHash}`);
  console.log(lines.join('\n'));
  return out.verdict === 'SAME' ? 0 : 1;
}

// Exit 0: SAME · 1: DIFFERENT · 2: the recount could not run (bad rows, no page table, no clone).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 2;
  }
}
