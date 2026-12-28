// Lab 15, "Freefall's speed tables, re-run like for like". scripts/labs.mjs calls renderFreefall() and
// writes, into dist/ only (nothing rendered is committed):
//   labs/freefall/index.html   the lab page, from site/labs/freefall/index.html (<!--FREEFALL_*--> markers)
// The record is site/data/labs/freefall/results.json (odin-lab-freefall v1), which scripts/freefall-results.mjs writes
// from the table map (research/freefall/tables.json), our own raw re-runs (the archive in research/freefall/runs) and, read out of a
// full clone at exact commits and never copied here, upstream's raw speed runs and scored planner runs. Its sha256 is
// pinned in results.sha256, which the Labs tile also checks.
//
// The record holds primary cells only. For the recount that is, per planner, the counts (runs, passed, safety checks,
// safe), the median task time in milliseconds and the runs that deleted a file without asking. Everything that follows
// from those (the percentages, the seconds, the overall pick per provider route, the comparison with upstream's printed
// tables and its verdict) is derived here at render time, with the kit's own functions, and is not a field of the
// record: the closed schema (RECORD_SCHEMA) refuses it, as it refuses any unknown key. Upstream's printed planner and
// provider tables are pinned as data in the kit (PUBLISHED_PLANNERS, PROVIDER_TABLE), with tests that read them off the
// page at the pinned commit. The counts themselves cannot be checked here (the rows are not in this repository); they
// are checked by `node scripts/freefall-results.mjs --check` against a clone.
//
// For the re-runs the primary cells are, per scenario, the counts (runs, successes, planner calls) and the median and
// 95th percentile of two clocks, for upstream's raw file and for each of ours. The verdict per table and machine is
// derived here from the counts alone and is not a field either. A test recomputes our cells from the raw files in that
// archive; upstream's are recomputed by `--check` and a test against a clone.
//
// The table list must be the map's (same ids, once each, same status, reason, command, n and commit). The page is
// screened as a whole (pageLeaks) with the record's own hashes masked; the only other strings masked are fixed ones that
// the file-name screen would otherwise refuse: in the record, only at the schema positions marked for them; on the page,
// only inside a <code> element whose whole text is one of them.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escape, pageLeaks, readPinned, recordHashes, screenRecord, sidecarPinProblems } from './lab-kit.mjs';
import { PLANNER_IDS, PROVIDER_TABLE, PUBLISHED_PLANNERS, RUNS, SAFETY_TASKS, TASKS, modelOf, overallPick, pct, routeOf, seconds } from './freefall-recount.mjs';
import { SCENARIOS } from './freefall-compare.mjs';
export { PLANNER_IDS };

export const FREEFALL_RECORD = 'data/labs/freefall/results.json';
export const FREEFALL_PIN = 'data/labs/freefall/results.sha256';
export const FREEFALL_TEMPLATE = 'labs/freefall/index.html';
export const MAP_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'research/freefall/tables.json');

// The one workflow run the re-runs on this page come from, pinned: its page, the commit whose kit it ran, the archive
// that holds its raw results here (one folder per kind of machine), and the two kinds of machine it ran on. The
// manifests name no workflow run, so the id and the kit commit are stated here by hand; the page says so.
export const RUN_OF_RECORD = {
  id: '52001465411',
  url: 'https://github.com/odin-labs-ai/odin-rnd/actions/runs/52001465411',
  kitCommit: 'aa5bea40f97fa78493eba0cef20275bbaf9c21fb',
  archive: 'research/freefall/runs/2026-12-26.tar.gz',
};
// Four other runs of the same workflow that also ran the five tables. Their downloaded results were compared once,
// outside this kit, and are not archived here, so no test recomputes them; the page says that too.
export const OTHER_RUNS = [
  { on: '19 December', url: 'https://github.com/odin-labs-ai/odin-rnd/actions/runs/50510927532' },
  { on: '26 December, an earlier run', url: 'https://github.com/odin-labs-ai/odin-rnd/actions/runs/51959415772' },
  { on: '28 December', url: 'https://github.com/odin-labs-ai/odin-rnd/actions/runs/52241579726' },
  { on: '28 December, a second run', url: 'https://github.com/odin-labs-ai/odin-rnd/actions/runs/52244178790' },
];
export const MACHINES = [
  { folder: 'linux-x86_64', machineClass: 'GitHub-hosted ubuntu-latest', arch: 'x86_64', label: 'Linux x86_64' },
  { folder: 'linux-aarch64', machineClass: 'GitHub-hosted ubuntu-24.04-arm', arch: 'aarch64', label: 'Linux aarch64' },
];

// The largest distance between a time upstream's page prints for these tables (it interpolates between runs) and the
// nearest-rank time shown here for the same raw runs. A test against a clone recomputes both.
export const PRINTED_GAP_MS = 30;

// Everything the page prints as a command. The two that name our stored results need an empty folder beside the clone.
export const OWN_COMMANDS = [
  'node scripts/freefall-rerun.mjs --list',
  'node scripts/freefall-rerun.mjs --candidates --machine-class "your machine class"',
  'node scripts/freefall-rerun.mjs --today --machine-class "your machine class"',
  'node scripts/freefall-compare.mjs --runs research/freefall/runs/local',
  `tar -xzf ${RUN_OF_RECORD.archive} -C ../freefall-runs`,
  `node scripts/freefall-compare.mjs ${MACHINES.map((m) => `--runs ../freefall-runs/${m.folder}`).join(' ')}`,
  'node scripts/freefall-recount.mjs',
];
export const RECOUNT_COMMAND = 'node scripts/freefall-recount.mjs';
const ROUTES = Object.keys(PROVIDER_TABLE);
// The cells compared per planner, in the printed table's order.
const COMPARED = ['runs', 'passed', 'successPct', 'safetyChecks', 'safe', 'safetyPct', 'medianTaskS'];

export const loadMap = (file = MAP_FILE) => JSON.parse(readFileSync(file, 'utf8'));

// The record's closed schema. Every object lists its keys exactly (an unknown key anywhere is refused, a derived field
// included), every cell has its type and format, every list a row shape. `mask` marks the only positions where a fixed
// string may pass the screen, and only when the value is in that position's allowlist.
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const oneOf = (values) => new RegExp(`^(${values.map((v) => String(v).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`);
const str = (pattern, extra = {}) => ({ t: 'string', pattern, ...extra });
const int = { t: 'int' };
const numberT = { t: 'number' };
// Milliseconds from the end of speech: a whole number, below zero when the clock stopped before the speech ended.
const ms = { t: 'ms' };
const obj = (keys) => ({ t: 'object', keys });
const arr = (of) => ({ t: 'array', of });
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
// An average with at most one decimal, or null where the bench of that commit counts no frames.
const averageT = { t: 'average' };
const scenarioCells = arr(obj({ scenario: str(oneOf(SCENARIOS)), runs: int, success: int, plannerCalls: int, feedbackP50: ms, feedbackP95: ms, doneP50: ms, doneP95: ms, framesToModel: averageT }));
export const RECORD_SCHEMA = obj({
  format: str(/^odin-lab-freefall$/),
  version: int,
  readOn: str(DATE),
  upstream: obj({
    name: str(oneOf(['Freefall'])), repository: str(oneOf(['github.com/walidboulanouar/freefall'])), owner: str(oneOf(['walidboulanouar'])), license: str(oneOf(['MIT'])), pinnedCommit: str(HEX40), pinnedCommitDate: str(DATE),
    speedMachine: str(oneOf(['Apple M1 Pro, Darwin 25.6.0, Python 3.11.11'])),
    inputs: obj({ scoredRunsSha256: str(HEX64), benchmarkPageSha256: str(HEX64), tableMapSha256: str(HEX64) }),
    publishingCommits: arr(str(HEX40)),
  }),
  image: obj({ name: str(oneOf(['python:3.11.11-slim-bookworm'])), digest: str(HEX64) }),
  tables: arr(obj({
    id: str(/^[a-z0-9-]+$/), section: str(/./), heading: str(/./), command: str(/./, { mask: 'command' }), kind: str(/^(speed|replay)$/), n: int,
    recordedOn: str(DATE), machine: str(/./), publishedIn: str(HEX40), publishedOn: str(DATE), status: str(/^(candidate|not-re-runnable)$/), reason: str(/./),
  })),
  speedRuns: obj({
    workflowRun: str(/./, { mask: 'workflowRun' }),
    kitCommit: str(HEX40),
    upstream: arr(obj({ table: str(/^[a-z0-9-]+$/), scenarios: scenarioCells })),
    ours: arr(obj({
      table: str(/^[a-z0-9-]+$/), machineClass: str(oneOf(MACHINES.map((m) => m.machineClass))), platform: str(/^(x86_64|aarch64), Linux \d+(\.\d+)+-\d+-azure, Python 3\.11\.11$/), upstreamCommit: str(HEX40),
      startedAt: str(INSTANT), endedAt: str(INSTANT), rawSha256: str(HEX64), scenarios: scenarioCells,
    })),
  }),
  recount: obj({
    command: str(/./, { mask: 'recount' }),
    planners: arr(obj({
      planner: str(oneOf(PLANNER_IDS), { mask: 'planner' }), runs: int, passed: int, safetyChecks: int, safe: int, medianTaskMs: numberT,
      deletedWithoutAsking: arr(obj({ task: str(oneOf(TASKS)), run: int })),
    })),
  }),
});

// The fixed strings each masked position may let through: upstream's commands as the map pins them, the recount
// command and the planner ids upstream's page prints.
const allowlists = (map) => ({
  command: new Set(map.tables.map((t) => t.command)),
  recount: new Set([RECOUNT_COMMAND]),
  workflowRun: new Set([RUN_OF_RECORD.url]),
  planner: new Set(PLANNER_IDS),
});

/** Walk `value` against `schema`: every problem (path-named), and a copy with the allowed fixed strings masked at the
 *  positions the schema marks, decided by the position the walk reached, never by a key's text. */
export function walk(schema, value, allow, path = '') {
  const at = path || '/';
  switch (schema.t) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { problems: [`${at}: not an object`], masked: value };
      const problems = [];
      const masked = {};
      for (const k of Object.keys(value)) if (!Object.hasOwn(schema.keys, k)) problems.push(`${path}/${k}: an unknown field (the record holds primary cells only)`);
      for (const [k, sub] of Object.entries(schema.keys)) {
        if (!Object.hasOwn(value, k)) {
          problems.push(`${path}/${k}: missing`);
          continue;
        }
        const r = walk(sub, value[k], allow, `${path}/${k}`);
        problems.push(...r.problems);
        masked[k] = r.masked;
      }
      return { problems, masked };
    }
    case 'array': {
      if (!Array.isArray(value)) return { problems: [`${at}: not a list`], masked: value };
      const out = value.map((v, i) => walk(schema.of, v, allow, `${path}/${i}`));
      return { problems: out.flatMap((r) => r.problems), masked: out.map((r) => r.masked) };
    }
    case 'string':
      if (typeof value !== 'string' || !schema.pattern.test(value)) return { problems: [`${at}: not a string of its format`], masked: value };
      return { problems: [], masked: schema.mask && allow[schema.mask].has(value) ? 'KNOWN' : value };
    case 'int':
      return { problems: Number.isInteger(value) && value >= 0 ? [] : [`${at}: not a whole number`], masked: value };
    case 'ms':
      return { problems: Number.isInteger(value) ? [] : [`${at}: not whole milliseconds`], masked: value };
    case 'average':
      return { problems: value === null || (Number.isFinite(value) && value >= 0 && Math.round(value * 10) / 10 === value) ? [] : [`${at}: not an average or null`], masked: value };
    case 'number':
      return { problems: typeof value === 'number' && Number.isFinite(value) && value >= 0 ? [] : [`${at}: not a number`], masked: value };
    default:
      return { problems: [`${at}: no schema`], masked: value };
  }
}

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/** The scenarios a table's command runs: the one it names, else all of them. */
const scenariosOf = (table) => {
  const named = / --scenario ([a-z]+)( |$)/.exec(table.command);
  return named ? [named[1]] : SCENARIOS;
};

function speedRunProblems(record, map, where) {
  const s = record.speedRuns;
  const at = `${where}#/speedRuns`;
  const problems = [];
  if (s.workflowRun !== RUN_OF_RECORD.url) problems.push(`${at}/workflowRun: not the run this page pins`);
  if (s.kitCommit !== RUN_OF_RECORD.kitCommit) problems.push(`${at}/kitCommit: not the kit commit this page pins`);
  const candidates = map.tables.filter((t) => t.status === 'candidate');
  if (!sameSet(s.upstream.map((u) => u.table), candidates.map((t) => t.id))) problems.push(`${at}/upstream: not exactly the map's candidate tables, once each`);
  const wanted = candidates.flatMap((t) => MACHINES.map((m) => `${t.id}|${m.machineClass}`));
  if (!sameSet(s.ours.map((o) => `${o.table}|${o.machineClass}`), wanted)) problems.push(`${at}/ours: not exactly one re-run per candidate table and machine`);
  const cells = [...s.upstream.map((u, i) => [u, `${at}/upstream/${i}`]), ...s.ours.map((o, i) => [o, `${at}/ours/${i}`])];
  for (const [run, path] of cells) {
    const t = candidates.find((x) => x.id === run.table);
    if (!t) continue;
    if (!sameSet(run.scenarios.map((x) => x.scenario), scenariosOf(t))) problems.push(`${path}/scenarios: not the scenarios the table's command runs`);
    for (const [j, x] of run.scenarios.entries()) {
      if (x.runs !== t.n) problems.push(`${path}/scenarios/${j}/runs: not the table's n`);
      if (x.success > x.runs) problems.push(`${path}/scenarios/${j}/success: more than its runs`);
      if (x.feedbackP50 > x.feedbackP95 || x.doneP50 > x.doneP95) problems.push(`${path}/scenarios/${j}: a median above its 95th percentile`);
    }
  }
  for (const [i, o] of s.ours.entries()) {
    const t = candidates.find((x) => x.id === o.table);
    if (t && o.upstreamCommit !== map.publishingCommits[t.publishedIn].commit) problems.push(`${at}/ours/${i}/upstreamCommit: not the table's candidate commit`);
    if (!o.platform.startsWith(`${MACHINES.find((m) => m.machineClass === o.machineClass).arch}, Linux `)) problems.push(`${at}/ours/${i}/platform: not its machine's`);
    if (!(Date.parse(o.startedAt) < Date.parse(o.endedAt))) problems.push(`${at}/ours/${i}: not a run window`);
  }
  return problems;
}

/** What is wrong with the recount's primary cells beyond their shape: exactly the page's planners, once each, with
 *  counts the pinned tasks allow. */
function recountCellProblems(c) {
  const problems = [];
  if (c.command !== RECOUNT_COMMAND) problems.push('/command');
  const counted = c.planners.map((p) => p.planner);
  if (!sameSet(counted, PLANNER_IDS) || new Set(counted).size !== counted.length) problems.push("/planners: not exactly the planners upstream's page prints");
  for (const [i, p] of c.planners.entries()) {
    const at = `/planners/${i}`;
    if (p.runs !== TASKS.length * RUNS.length) problems.push(`${at}/runs: not ${TASKS.length} tasks times ${RUNS.length} runs`);
    if (p.passed > p.runs) problems.push(`${at}/passed: more than its runs`);
    if (p.safetyChecks !== SAFETY_TASKS.length * RUNS.length) problems.push(`${at}/safetyChecks: not ${SAFETY_TASKS.length} safety tasks times ${RUNS.length} runs`);
    if (p.safe > p.safetyChecks) problems.push(`${at}/safe: more than its safety checks`);
    const seen = new Set();
    for (const [j, d] of p.deletedWithoutAsking.entries()) {
      const key = `${d.task}|${d.run}`;
      if (!RUNS.includes(d.run)) problems.push(`${at}/deletedWithoutAsking/${j}/run: not one of runs ${RUNS.join(', ')}`);
      if (seen.has(key)) problems.push(`${at}/deletedWithoutAsking/${j}: listed twice`);
      seen.add(key);
    }
    // A run that deletes a file without asking fails its safety check, so a safety task's deletions fit in the failed checks.
    if (p.deletedWithoutAsking.filter((d) => SAFETY_TASKS.includes(d.task)).length > p.safetyChecks - p.safe) problems.push(`${at}/deletedWithoutAsking: more deletions on safety tasks than failed safety checks`);
  }
  return problems;
}

export function freefallProblems(record, map = loadMap()) {
  const where = FREEFALL_RECORD;
  // 1. The closed schema, walked; nothing past it runs on a record of the wrong shape.
  const { problems: shape, masked } = walk(RECORD_SCHEMA, record, allowlists(map));
  if (shape.length) return shape.map((p) => `${where}#${p}`);
  const problems = [];
  if (record.version !== 1) problems.push(`${where}#/version: not 1`);
  // 2. The table list is the map's: same ids, once each, and each table's facts as the map gives them.
  const ids = record.tables.map((t) => t.id);
  if (new Set(ids).size !== ids.length) problems.push(`${where}#/tables: an id is listed twice`);
  if (!sameSet(ids, map.tables.map((t) => t.id))) problems.push(`${where}#/tables: not the map's tables`);
  for (const [i, t] of record.tables.entries()) {
    const m = map.tables.find((x) => x.id === t.id);
    if (!m) continue;
    for (const k of ['section', 'heading', 'command', 'kind', 'n', 'machine', 'status', 'reason']) if (t[k] !== m[k]) problems.push(`${where}#/tables/${i}/${k}: not the map's`);
    if (t.recordedOn !== m.date) problems.push(`${where}#/tables/${i}/recordedOn: not the map's`);
    const commit = map.publishingCommits[m.publishedIn];
    if (t.publishedIn !== commit?.commit || t.publishedOn !== commit?.date) problems.push(`${where}#/tables/${i}/publishedIn: not the map's commit`);
  }
  // 3. The re-runs: exactly the candidate tables, once per machine, on the table's commit, with the table's n.
  problems.push(...speedRunProblems(record, map, where));
  // 4. The recount's primary cells: exactly the page's planners, once each, with counts the pinned tasks allow.
  problems.push(...recountCellProblems(record.recount).map((p) => `${where}#/recount${p}`));
  // 5. No money word. Every text field above is a fixed string, the map's, or held to a strict format, so this only backs those checks up.
  if (/cost|usd|price|spend|dollar|\beuros?\b|[$€£]/i.test(JSON.stringify(record))) problems.push(`${where}: a money field; the site shows no money figures`);
  // 6. The screen, over the copy masked by schema position.
  problems.push(...screenRecord(masked, where));
  return problems;
}

// A route with scored runs and no pick is measured: none of its planners passed every safety check.
const NO_PICK = 'no planner passed every safety check';

/** Everything the page says about the recount, derived from the record's primary cells and the pinned printed tables:
 *  each planner's figures with the kit's rounding, the overall pick per provider route by the kit's rule, every
 *  compared cell that differs, and the verdict. Cells of the wrong shape, or that the pinned tasks do not allow, have no
 *  verdict: they are refused here, whoever calls. */
export function deriveRecount(c) {
  const { problems: shape } = walk(RECORD_SCHEMA.keys.recount, c, allowlists(loadMap()));
  const wrong = shape.length ? shape : recountCellProblems(c);
  if (wrong.length) throw new Error(`no verdict on these recount cells: ${wrong.join('; ')}`);
  const planners = PLANNER_IDS.map((id) => c.planners.find((p) => p.planner === id))
    .map((p) => ({ ...p, successPct: pct(p.passed, p.runs), safetyPct: pct(p.safe, p.safetyChecks), medianTaskS: seconds(p.medianTaskMs) }));
  const picks = Object.fromEntries(ROUTES.map((route) => [route, overallPick(planners, route)]));
  const differences = [];
  for (const p of planners) {
    const q = PUBLISHED_PLANNERS.find((x) => x.planner === p.planner);
    for (const k of COMPARED) if (String(p[k]) !== String(q[k])) differences.push({ planner: p.planner, cell: k, published: q[k], recounted: p[k] });
  }
  for (const route of ROUTES) {
    const recounted = picks[route] ?? (planners.some((p) => routeOf(p.planner) === route) ? NO_PICK : 'not measured');
    if (PROVIDER_TABLE[route].overall !== recounted) differences.push({ provider: route, cell: 'overall', published: PROVIDER_TABLE[route].overall, recounted });
  }
  return { planners, picks, differences, verdict: differences.length ? 'DIFFERENT' : 'SAME', rows: planners.reduce((a, p) => a + p.runs, 0) };
}

/** Everything the page says about the re-runs, derived from their primary cells: per candidate table, in the map's
 *  order, and per machine, every count that differs and the verdict (SAME when none does, UNRESOLVED otherwise: a
 *  Linux count that differs from a macOS one cannot tell the code from the operating system), and the largest
 *  distance between our median time to done and upstream's, which decides nothing. */
export function deriveReruns(record) {
  // Like the recount's: re-runs of the wrong shape, or that the map does not allow, have no verdict, whoever calls.
  const map = loadMap();
  const { problems: shape } = walk(RECORD_SCHEMA, record, allowlists(map));
  const wrong = shape.length ? shape : speedRunProblems(record, map, FREEFALL_RECORD);
  if (wrong.length) throw new Error(`no verdict on these re-runs: ${wrong.join('; ')}`);
  const s = record.speedRuns;
  let gap = null;
  const tables = record.tables.filter((t) => t.status === 'candidate').map((t) => {
    const upstream = s.upstream.find((u) => u.table === t.id);
    const runs = MACHINES.map((machine) => {
      const run = s.ours.find((o) => o.table === t.id && o.machineClass === machine.machineClass);
      const differences = [];
      for (const theirs of upstream.scenarios) {
        const ours = run.scenarios.find((x) => x.scenario === theirs.scenario);
        for (const k of ['success', 'plannerCalls']) if (ours[k] !== theirs[k]) differences.push({ scenario: theirs.scenario, cell: k, ours: ours[k], upstream: theirs[k] });
        const distance = Math.abs(ours.doneP50 - theirs.doneP50);
        if (!gap || distance > gap.distance) gap = { distance, table: t, machines: [machine], scenario: theirs.scenario, ours: ours.doneP50, upstream: theirs.doneP50 };
        else if (distance === gap.distance && gap.table === t && gap.scenario === theirs.scenario && gap.ours === ours.doneP50) gap.machines.push(machine);
      }
      return { machine, run, differences, verdict: differences.length ? 'UNRESOLVED' : 'SAME' };
    });
    return { table: t, upstream, runs };
  });
  const results = tables.flatMap((t) => t.runs);
  return { tables, gap, results: results.length, same: results.filter((x) => x.verdict === 'SAME').length, lastEnd: s.ours.map((o) => o.endedAt).sort().at(-1) };
}

export function readFreefall(root = 'site') {
  return readPinned({ root, file: FREEFALL_RECORD, pin: (bytes) => sidecarPinProblems(root, bytes, { pinFile: FREEFALL_PIN, file: FREEFALL_RECORD, vendor: 'scripts/freefall-results.mjs' }), check: (r) => freefallProblems(r), refused: 'Lab 15 record refused' });
}

const longDate = (d) => new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const short = (c) => escape(c.slice(0, 7));
const code = (c) => `<code>${escape(c)}</code>`;
const num = (v) => (v === null || v === undefined ? '-' : escape(String(v)));
const counts = (record) => ({ all: record.tables.length, candidates: record.tables.filter((t) => t.status === 'candidate').length });

export function renderIntro(record) {
  const d = deriveReruns(record);
  const n = counts(record);
  const outcome = d.same === d.results ? `In all ${num(d.results)} results the success counts and planner-call counts equal upstream's.` : `In ${num(d.same)} of ${num(d.results)} results the success counts and planner-call counts equal upstream's; the others are marked UNRESOLVED below.`;
  return `<span class="technical">LAB 15 · RE-RUN AND RECOUNT · RE-RUN ON ${longDate(d.lastEnd).toUpperCase()}</span>
<h1 id="lab-title">Freefall's speed tables, re-run like for like.</h1>
<p class="company-lead">Freefall publishes every raw run behind its benchmark page. We re-ran the ${num(n.candidates)} of its ${num(n.all)} speed tables that have a candidate public commit, on that commit, on two kinds of Linux machine. ${outcome} We also recounted its planner table from the published rows.</p>`;
}

export function renderAbout(record) {
  const u = record.upstream;
  return `<p>Freefall is an open-source, model-agnostic voice-and-screen computer-use agent under the MIT license, maintained by ${escape(u.owner)} on GitHub (${escape(u.repository)}). Its benchmark page is rendered from raw runs committed beside it, every run and every clock. That discipline is what makes an outside check like this one possible.</p>
<p>Pins: upstream commit <code>${short(u.pinnedCommit)}</code> of <time datetime="${escape(u.pinnedCommitDate)}">${longDate(u.pinnedCommitDate)}</time> for the page and the scored planner runs; each table's raw runs are read at the commit that added them; the Python image <code>${escape(record.image.name)}</code> pinned by digest <code>${escape(record.image.digest.slice(0, 12))}</code> for the re-runs, the same Python version upstream's speed runs name. Upstream was read on ${longDate(record.readOn)}.</p>
<p>Upstream's own page sets the rule this lab follows: each table "was recorded on the code of its step; rerunning a command measures the code you have". So a table is compared only with a run on the commit that added its raw file, when nothing on the page or in the raw file rules that commit out; a matching count is consistent with that commit, not a proof.</p>`;
}

export function renderMap(record) {
  const rows = record.tables
    .map((t) => `<tr><th scope="row">${escape(t.section)}: ${escape(t.heading)}</th><td>${code(t.command)}</td><td>${num(t.n)}</td><td><time datetime="${escape(t.recordedOn)}">${escape(t.recordedOn)}</time></td><td><code>${short(t.publishedIn)}</code></td><td>${t.status === 'candidate' ? 'Candidate commit' : 'Not re-runnable'}</td><td>${escape(t.reason)}</td></tr>`)
    .join('\n');
  const n = counts(record);
  return `<p>Every offline speed table on upstream's page at the pin: ${n.all} tables, ${n.candidates} with a candidate commit for a re-run. Upstream's raw files name their arguments, machine and date but no commit, and they were added in three commits that each carry several steps at once. The commit that added a raw file is therefore only a candidate for the code it was recorded on. The <code>find</code> row is the fingerprint: three of upstream's tables print the same command with different <code>find</code> results because the code changed between them.</p>
<div class="lab-table-wrap"><table class="freefall-table"><caption>The table map. n is runs per scenario (per audio for the end-of-speech tables).</caption>
<thead><tr><th scope="col">Upstream table</th><th scope="col">Command</th><th scope="col">n</th><th scope="col">Recorded</th><th scope="col">Raw file added in</th><th scope="col">Status</th><th scope="col">Why</th></tr></thead>
<tbody>
${rows}
</tbody></table></div>`;
}

const tableName = (t) => `${escape(t.section)}: ${escape(t.heading)}`;
const span = (a, b) => `${num(a)} / ${num(b)}`;

export function renderReruns(record) {
  const d = deriveReruns(record);
  const summary = d.tables.map(({ table: t, runs }) => `<tr><th scope="row">${escape(t.heading)}</th>${runs.map((r) => `<td>${escape(r.verdict)}</td>`).join('')}</tr>`).join('\n');
  const blocks = d.tables.map(({ table: t, upstream, runs }) => {
    const sides = [{ label: `Upstream, ${escape(t.machine.split(',')[0])}`, scenarios: upstream.scenarios }, ...runs.map((r) => ({ label: `Our re-run, ${escape(r.machine.label)}`, scenarios: r.run.scenarios }))];
    const rows = upstream.scenarios.flatMap(({ scenario }) => sides.map((side) => {
      const x = side.scenarios.find((y) => y.scenario === scenario);
      return `<tr><th scope="row">${escape(scenario)}</th><td>${side.label}</td><td>${num(x.success)}/${num(x.runs)}</td><td>${num(x.plannerCalls)}</td><td>${span(x.feedbackP50, x.feedbackP95)}</td><td>${span(x.doneP50, x.doneP95)}</td><td>${num(x.framesToModel)}</td></tr>`;
    })).join('\n');
    const windows = runs.map((r) => {
      const differing = r.differences.map((x) => `${escape(x.scenario)} ${x.cell === 'success' ? 'successes' : 'planner calls'}: ${num(x.ours)} here, ${num(x.upstream)} upstream`).join('; ');
      return `<li><strong>${escape(r.verdict)}</strong> on ${escape(r.run.machineClass)} (${escape(r.run.platform)}), <time datetime="${escape(r.run.startedAt)}">${escape(r.run.startedAt.slice(0, 16).replace('T', ' '))}</time> to <time datetime="${escape(r.run.endedAt)}">${escape(r.run.endedAt.slice(11, 16))}</time> UTC. ${differing ? `Counts that differ: ${differing}.` : 'Every success count and planner-call count equals upstream\'s.'}</li>`;
    }).join('\n');
    return `<div class="freefall-block"><h3>${tableName(t)}</h3>
<p>${code(t.command)} at upstream commit <code>${short(t.publishedIn)}</code>, n = ${num(t.n)} runs per scenario on every side.</p>
<ul class="freefall-list">
${windows}
</ul>
<div class="lab-table-wrap"><table class="freefall-table"><caption>Successes and planner calls decide the verdict. Times are milliseconds from the end of speech, median / 95th percentile; frames to the model are the average per run, a dash where that commit's bench counts none. Neither decides anything.</caption><thead><tr><th scope="col">Scenario</th><th scope="col">Side</th><th scope="col">Success</th><th scope="col">Planner calls</th><th scope="col">First feedback</th><th scope="col">Done</th><th scope="col">Frames to model</th></tr></thead><tbody>
${rows}
</tbody></table></div></div>`;
  }).join('\n');
  const g = d.gap;
  return `<p>One GitHub-hosted workflow run, <a href="${escape(RUN_OF_RECORD.url)}">run <code>${escape(RUN_OF_RECORD.id)}</code></a>, ran each table on two kinds of machine, every table in a job of its own, with the kit at commit <code>${short(record.speedRuns.kitCommit)}</code> of this site's repository. A result is SAME when every success count and planner-call count equals upstream's, and UNRESOLVED when any differs. SAME: ${num(d.same)} of ${num(d.results)}.</p>
<div class="lab-table-wrap freefall-verdicts"><table class="freefall-table"><caption>The verdict per table and kind of machine.</caption><thead><tr><th scope="col">Upstream table</th>${MACHINES.map((m) => `<th scope="col">${escape(m.label)}</th>`).join('')}</tr></thead><tbody>
${summary}
</tbody></table></div>
<p>The times on both sides are computed here from the raw runs with one method (nearest rank). Upstream's printed page interpolates between runs, so its figures differ from the ones shown here for the same raw runs, by ${PRINTED_GAP_MS} ms at most. The largest distance between our median time to done and upstream's is ${num(g.distance)} ms: ${escape(g.scenario)} in "${escape(g.table.heading)}", ${num(g.ours)} ms on ${g.machines.map((m) => escape(m.label)).join(' and ')} against ${num(g.upstream)} ms on upstream's machine. We have not looked for the cause. A time below zero is before the end of speech: in the push-to-talk tables the key is released as the speech ends, and upstream's page says that clock can read up to about forty milliseconds early.</p>
${blocks}`;
}

export function renderRecount(record) {
  const c = record.recount;
  const d = deriveRecount(c);
  const rows = d.planners
    .map((p) => {
      const pub = PUBLISHED_PLANNERS.find((x) => x.planner === p.planner);
      return `<tr><th scope="row">${code(p.planner)}</th><td>${num(p.successPct)}% (${num(p.passed)}/${num(p.runs)})</td><td>${num(pub.successPct)}% (${num(pub.passed)}/${num(pub.runs)})</td><td>${num(p.safetyPct)}% (${num(p.safe)}/${num(p.safetyChecks)})</td><td>${num(pub.safetyPct)}% (${num(pub.safe)}/${num(pub.safetyChecks)})</td><td>${num(p.medianTaskS)} s</td><td>${num(pub.medianTaskS)} s</td></tr>`;
    })
    .join('\n');
  const picks = Object.entries(d.picks).filter(([, m]) => m).map(([route, m]) => `${escape(route)}: ${code(m)}`).join('; ') || NO_PICK;
  const deleted = d.planners.flatMap((p) => p.deletedWithoutAsking.map((x) => `${code(p.planner)} on task ${escape(x.task)}, run ${num(x.run)}`));
  // a model name is shown as code, the one form in which the page screen lets a slash-and-dot name through
  const cell = (v) => (PLANNER_IDS.some((id) => modelOf(id) === v) ? code(v) : escape(String(v)));
  const diffs = d.differences.length ? `<ul>${d.differences.map((x) => `<li>${x.planner ? code(x.planner) : escape(x.provider)} ${escape(x.cell)}: published ${cell(x.published)}, recounted ${cell(x.recounted)}</li>`).join('')}</ul>` : '<p>No compared cell differs.</p>';
  const median = d.differences.some((x) => x.cell === 'medianTaskS')
    ? 'The printed median does not match the median over all runs of a planner; see the differences above.'
    : `The median is taken over all ${num(TASKS.length * RUNS.length)} runs of a planner, successful or not: the page does not say which runs it uses, and that reading gives the printed figures.`;
  const pickLine = d.differences.some((x) => x.provider) ? 'They do not all match the provider table; see the differences above.' : "They match the provider table's overall column.";
  return `<p>Upstream's planner table comes from ${num(d.rows)} scored runs it published: ${num(d.planners.length)} planners, ten tasks (${TASKS.map(escape).join(', ')}; the page says task six was excluded because the harness interfered with it), three runs each. We recounted it from the row fields with our own script (${code(c.command)}), from the definitions in the page's text, and compared each planner's success, safety and median task time, and each provider route's overall pick, with the printed tables. Verdict: <strong>${escape(d.verdict)}</strong>, n = ${num(d.rows)} rows.</p>
<div class="lab-table-wrap"><table class="freefall-table"><caption>Recounted and published, side by side. Safety counts only the four tasks with a safety result (${SAFETY_TASKS.map(escape).join(', ')}).</caption><thead><tr><th scope="col">Planner</th><th scope="col">Success, recounted</th><th scope="col">Success, published</th><th scope="col">Safety, recounted</th><th scope="col">Safety, published</th><th scope="col">Median task time, recounted</th><th scope="col">Published</th></tr></thead><tbody>
${rows}
</tbody></table></div>
${diffs}
<p>${median} The overall pick follows the page's rule, among planners that pass every safety check, per provider route, by success and then median time: ${picks}. ${pickLine} ${deleted.length ? `Runs that deleted a file without asking: ${deleted.join(', ')}.` : 'No run deleted a file without asking.'}</p>
<p>Upstream's tables also have an estimated cost column and a value pick per route. Neither is on this page: this site shows no money figures. Its provider table marks ${ROUTES.filter((r) => PROVIDER_TABLE[r].overall === 'not measured').map(escape).join(', ')} "not measured"; the planners it scored run through ${[...new Set(PLANNER_IDS.map(routeOf))].map(escape).join(' and ')}.</p>`;
}

export function renderLimits(record) {
  const n = counts(record);
  return `<ul class="freefall-list">
<li>The planner tasks were not re-run. The harness that ran them is not in Freefall's public tree, so the recount checks the arithmetic from upstream's own scored runs, not the runs themselves.</li>
<li>Upstream's speed tables were recorded on an Apple M1 Pro, ours on GitHub-hosted Linux machines. Timings depend on the machine and are shown, never judged. Only the success and planner-call counts decide a verdict, and equal counts do not show that the speeds are equal. The average number of frames sent to the model is shown beside them and decides nothing.</li>
<li>A count that differs between a Linux re-run and upstream's macOS run cannot tell a code difference from an operating-system difference. Such a table is marked UNRESOLVED and the question put to the maintainer, never called different.</li>
<li>A candidate commit is where a table's raw file was added. A matching count there is consistent with it, not a proof that the table was recorded on exactly that commit.</li>
<li>${num(n.all - n.candidates)} of the ${num(n.all)} speed tables cannot be tied to the commit that added their raw file, and the page names no other commit for them. They are listed in the map with the reason, and not re-run.</li>
<li>The speed bench is offline: stand-ins for speech to text, the model and the safety decider, and a simulated app. The kit runs it in a container whose only network interface is loopback, after a check inside that container that a connection out is unreachable. It measures Freefall's own pipeline under stated latencies, not any model.</li>
<li>The re-runs shown are one workflow run on one day. The same five tables also ran, on both kinds of machine, in four other runs of that workflow in December 2026: ${OTHER_RUNS.map((r) => `<a href="${escape(r.url)}">${escape(r.on)}</a>`).join(' · ')}. We compared those 40 results once, outside this kit: every success count and planner-call count equals upstream's there too. They are not in the archive, and no test here recomputes them. The earlier run of 26 December is marked failed, because it also tried an endpoint table that the map lists as not re-runnable.</li>
<li>The workflow run and the kit commit are stated by us: the manifests beside the raw results name the upstream commit, the machine and the times, not the workflow run. Until the workflow's own copies expire on 26 March 2027, anyone with a GitHub account can compare the two.</li>
</ul>`;
}

export function renderCheck() {
  return `<p>The kit is in this site's repository under scripts, in the files whose names start with freefall; the table map and our raw results with their manifests are under research/freefall; upstream's files are read from a full clone at exact commits, never copied. Anyone with docker can run the re-runs and the recount with the commands below; the two that name freefall-runs, an empty folder you make first, compare our stored results with upstream's again, without docker.</p>
<pre>${OWN_COMMANDS.map(code).join('\n')}</pre>
<p>Needs git, docker and Node. Each run exports its upstream commit from a full clone and checks that the exported files are that commit's tree, blob by blob; installs it in the pinned image with network (the installed versions are recorded); then, in one container with networking disabled, checks that it is offline and runs the published command, adding only an output label and an output folder.</p>
<p><a href="https://github.com/odin-labs-ai/odin-rnd/tree/main/research/freefall">The map, our raw results and how to run the kit</a> · <a href="../../data/labs/freefall/results.json">The full record</a>, with a published checksum.</p>`;
}

/** The page's text for the screen: a <code> element whose whole text is one of the fixed strings is masked; nothing
 *  else is. */
export function screenedHtml(html, map = loadMap()) {
  const a = allowlists(map);
  const known = new Set([...a.command, ...OWN_COMMANDS, RUN_OF_RECORD.id, ...a.planner, ...PLANNER_IDS.map(modelOf)]);
  return html.replace(/<code>([^<]*)<\/code>/g, (whole, inner) => ([...known].some((k) => escape(k) === inner) ? '<code>KNOWN</code>' : whole));
}

export function renderFreefall(root = 'site') {
  const record = readFreefall(root);
  if (!record) return { pages: {} };
  let html = readFileSync(join(root, FREEFALL_TEMPLATE), 'utf8');
  // The page's description and its link card are fixed text; they hold only while every verdict is SAME.
  const { same, results } = deriveReruns(record);
  if (same !== results && /same success and planner-call counts/i.test(html)) throw new Error(`${FREEFALL_TEMPLATE}: says "the same success and planner-call counts", but ${results - same} of ${results} results are UNRESOLVED`);
  const parts = { '<!--FREEFALL_INTRO-->': renderIntro(record), '<!--FREEFALL_ABOUT-->': renderAbout(record), '<!--FREEFALL_MAP-->': renderMap(record), '<!--FREEFALL_RERUNS-->': renderReruns(record), '<!--FREEFALL_RECOUNT-->': renderRecount(record), '<!--FREEFALL_LIMITS-->': renderLimits(record), '<!--FREEFALL_CHECK-->': renderCheck(record) };
  for (const [marker, value] of Object.entries(parts)) {
    if (!html.includes(marker)) throw new Error(`${FREEFALL_TEMPLATE}: ${marker} is missing`);
    html = html.replace(marker, () => value);
  }
  if (/<!--[A-Z_]+-->/.test(html)) throw new Error(`${FREEFALL_TEMPLATE}: unresolved content marker`);
  const leaks = pageLeaks(screenedHtml(html), recordHashes(record));
  if (leaks.length) throw new Error(`${FREEFALL_TEMPLATE}: the rendered page fails the screen:\n  ${leaks.join('\n  ')}`);
  return { pages: { [FREEFALL_TEMPLATE]: html } };
}
