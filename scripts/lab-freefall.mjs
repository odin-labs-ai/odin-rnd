// Lab 15, "Freefall's speed tables, mapped for a like-for-like re-run". scripts/labs.mjs calls renderFreefall() and
// writes, into dist/ only (nothing rendered is committed):
//   labs/freefall/index.html   the lab page, from site/labs/freefall/index.html (<!--FREEFALL_*--> markers)
// The record is site/data/labs/freefall/results.json (odin-lab-freefall v1), which scripts/freefall-results.mjs writes
// from the table map (research/freefall/tables.json) and the planner recount (scripts/freefall-recount.mjs) over
// upstream's files read out of a full clone at the pinned commit (never copied here). Its sha256 is pinned in
// results.sha256, which the Labs tile also checks.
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
// The table list must be the map's (same ids, once each, same status, reason, command, n and commit). The page is
// screened as a whole (pageLeaks) with the record's own hashes masked; the only other strings masked are fixed ones that
// the file-name screen would otherwise refuse: in the record, only at the schema positions marked for them; on the page,
// only inside a <code> element whose whole text is one of them.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escape, pageLeaks, readPinned, recordHashes, screenRecord, sidecarPinProblems } from './lab-kit.mjs';
import { PLANNER_IDS, PROVIDER_TABLE, PUBLISHED_PLANNERS, RUNS, SAFETY_TASKS, TASKS, modelOf, overallPick, pct, routeOf, seconds } from './freefall-recount.mjs';
export { PLANNER_IDS };

export const FREEFALL_RECORD = 'data/labs/freefall/results.json';
export const FREEFALL_PIN = 'data/labs/freefall/results.sha256';
export const FREEFALL_TEMPLATE = 'labs/freefall/index.html';
export const MAP_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'research/freefall/tables.json');

export const OWN_COMMANDS = [
  'node scripts/freefall-rerun.mjs --list',
  'node scripts/freefall-rerun.mjs --candidates --machine-class "your machine class"',
  'node scripts/freefall-rerun.mjs --today --machine-class "your machine class"',
  'node scripts/freefall-compare.mjs --runs research/freefall/runs/local',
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
const obj = (keys) => ({ t: 'object', keys });
const arr = (of) => ({ t: 'array', of });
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
    case 'number':
      return { problems: typeof value === 'number' && Number.isFinite(value) && value >= 0 ? [] : [`${at}: not a number`], masked: value };
    default:
      return { problems: [`${at}: no schema`], masked: value };
  }
}

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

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
  // 3. The recount's primary cells: exactly the page's planners, once each, with counts the pinned tasks allow.
  problems.push(...recountCellProblems(record.recount).map((p) => `${where}#/recount${p}`));
  // 4. No money word. Every text field above is a fixed string or the map's, so this only backs those checks up.
  if (/cost|usd|price|spend|dollar|\beuros?\b|[$€£]/i.test(JSON.stringify(record))) problems.push(`${where}: a money field; the site shows no money figures`);
  // 5. The screen, over the copy masked by schema position.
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

export function readFreefall(root = 'site') {
  return readPinned({ root, file: FREEFALL_RECORD, pin: (bytes) => sidecarPinProblems(root, bytes, { pinFile: FREEFALL_PIN, file: FREEFALL_RECORD, vendor: 'scripts/freefall-results.mjs' }), check: (r) => freefallProblems(r), refused: 'Lab 15 record refused' });
}

const longDate = (d) => new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const short = (c) => escape(c.slice(0, 7));
const code = (c) => `<code>${escape(c)}</code>`;
const num = (v) => (v === null || v === undefined ? '-' : escape(String(v)));
const counts = (record) => ({ all: record.tables.length, candidates: record.tables.filter((t) => t.status === 'candidate').length });

export function renderIntro(record) {
  return `<span class="technical">LAB 15 · MAP AND RECOUNT · READ ON ${longDate(record.readOn).toUpperCase()}</span>
<h1 id="lab-title">Freefall's speed tables, mapped for a like-for-like re-run.</h1>
<p class="company-lead">Freefall publishes every raw run behind its benchmark page. We mapped which of its speed tables have a candidate public commit for a re-run, and recounted its planner table from the published rows. The re-runs themselves are not on this page yet.</p>`;
}

export function renderAbout(record) {
  const u = record.upstream;
  return `<p>Freefall is an open-source, model-agnostic voice-and-screen computer-use agent under the MIT license, maintained by ${escape(u.owner)} on GitHub (${escape(u.repository)}). Its benchmark page is rendered from raw runs committed beside it, every run and every clock. That discipline is what makes an outside check like this one possible.</p>
<p>Pins: upstream commit <code>${short(u.pinnedCommit)}</code> of <time datetime="${escape(u.pinnedCommitDate)}">${longDate(u.pinnedCommitDate)}</time> for the page, the raw runs and the scored planner runs; the Python image <code>${escape(record.image.name)}</code> pinned by digest <code>${escape(record.image.digest.slice(0, 12))}</code> for the re-runs, the same Python version upstream's speed runs name. Everything here was read on ${longDate(record.readOn)}.</p>
<p>Upstream's own page sets the rule this lab follows: each table "was recorded on the code of its step; rerunning a command measures the code you have". So a table is to be compared only with a run on the commit that added its raw file, when nothing on the page or in the raw file rules that commit out; a matching count would be consistent with that commit, not a proof.</p>`;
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

export function renderPending(record) {
  const n = counts(record);
  return `<p><strong>No re-run is on this page yet.</strong> ${n.candidates} of the ${n.all} tables have a candidate commit. A GitHub-hosted workflow is to re-run each of them there, offline, on Linux (x86_64 and aarch64), and a later version of this page will add the results: for each table the counts against upstream's, the timings with n and both machines, the command and the window of each run, and runs on today's code under their own heading, never judged against an older table.</p>`;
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
<li>No speed table is re-run on this page yet. Upstream's speed tables were recorded on an Apple M1 Pro; re-runs will name their own machine class, and timings that depend on the machine will be shown, never judged. Only counts will decide a verdict.</li>
<li>A count that differs between a Linux re-run and upstream's macOS run cannot tell a code difference from an operating-system difference. Such a table would be marked UNRESOLVED and the question put to the maintainer, never called different.</li>
<li>A candidate commit is where a table's raw file was added. A matching count there would be consistent with it, not a proof that the table was recorded on exactly that commit.</li>
<li>${num(n.all - n.candidates)} of the ${num(n.all)} speed tables cannot be tied to the commit that added their raw file, and the page names no other commit for them. They are listed in the map with the reason, and not re-run.</li>
<li>The speed bench is offline: stand-ins for speech to text, the model and the safety decider, and a simulated app. The kit runs it in a container whose only network interface is loopback, after a check inside that container that a connection out is unreachable. It measures Freefall's own pipeline under stated latencies, not any model.</li>
</ul>`;
}

export function renderCheck() {
  return `<p>The kit and the table map are in this site's repository, under research/freefall; upstream's files are read from a full clone at exact commits, never copied. Anyone with docker can run the re-runs and the recount with the commands below.</p>
<pre>${OWN_COMMANDS.map(code).join('\n')}</pre>
<p>Needs git, docker and Node. Each run exports its upstream commit from a full clone and checks that the exported files are that commit's tree, blob by blob; installs it in the pinned image with network (the installed versions are recorded); then, in one container with networking disabled, checks that it is offline and runs the published command, adding only an output label and an output folder.</p>
<p><a href="https://github.com/odin-labs-ai/odin-rnd/tree/main/research/freefall">The kit and the map</a> · <a href="../../data/labs/freefall/results.json">The full record</a>, with a published checksum.</p>`;
}

/** The page's text for the screen: a <code> element whose whole text is one of the fixed strings is masked; nothing
 *  else is. */
export function screenedHtml(html, map = loadMap()) {
  const a = allowlists(map);
  const known = new Set([...a.command, ...OWN_COMMANDS, ...a.planner, ...PLANNER_IDS.map(modelOf)]);
  return html.replace(/<code>([^<]*)<\/code>/g, (whole, inner) => ([...known].some((k) => escape(k) === inner) ? '<code>KNOWN</code>' : whole));
}

export function renderFreefall(root = 'site') {
  const record = readFreefall(root);
  if (!record) return { pages: {} };
  let html = readFileSync(join(root, FREEFALL_TEMPLATE), 'utf8');
  const parts = { '<!--FREEFALL_INTRO-->': renderIntro(record), '<!--FREEFALL_ABOUT-->': renderAbout(record), '<!--FREEFALL_MAP-->': renderMap(record), '<!--FREEFALL_PENDING-->': renderPending(record), '<!--FREEFALL_RECOUNT-->': renderRecount(record), '<!--FREEFALL_LIMITS-->': renderLimits(record), '<!--FREEFALL_CHECK-->': renderCheck(record) };
  for (const [marker, value] of Object.entries(parts)) {
    if (!html.includes(marker)) throw new Error(`${FREEFALL_TEMPLATE}: ${marker} is missing`);
    html = html.replace(marker, () => value);
  }
  if (/<!--[A-Z_]+-->/.test(html)) throw new Error(`${FREEFALL_TEMPLATE}: unresolved content marker`);
  const leaks = pageLeaks(screenedHtml(html), recordHashes(record));
  if (leaks.length) throw new Error(`${FREEFALL_TEMPLATE}: the rendered page fails the screen:\n  ${leaks.join('\n  ')}`);
  return { pages: { [FREEFALL_TEMPLATE]: html } };
}
