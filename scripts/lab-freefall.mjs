// Lab 15, "Freefall's speed tables, mapped for a like-for-like re-run". scripts/labs.mjs calls renderFreefall() and
// writes, into dist/ only (nothing rendered is committed):
//   labs/freefall/index.html   the lab page, from site/labs/freefall/index.html (<!--FREEFALL_*--> markers)
// The record is site/data/labs/freefall/results.json (odin-lab-freefall v1), which scripts/freefall-results.mjs writes
// from the table map (research/freefall/tables.json) and the planner recount (scripts/freefall-recount.mjs) over
// upstream's files read out of a full clone at the pinned commit (never copied here). Its sha256 is pinned in
// results.sha256, which the Labs tile also checks.
//
// This version renders the map and the recount, nothing else. The record is walked against one closed schema
// (RECORD_SCHEMA): an unknown key anywhere is refused, run fields included, and every cell has its type and format.
// Re-runs come with a later version of this page.
//
// What the record may say is checked against independent inputs, not against itself: its table list must be the map's
// (same ids, once each, same status, reason, command, n and commit); its recount must cover exactly the planners
// printed on upstream's page and its provider rows and picks must equal upstream's provider table, both pinned as data
// in scripts/freefall-recount.mjs (PLANNER_IDS, PROVIDER_TABLE), with consistent totals. The page is screened as a whole (pageLeaks) with the record's own hashes masked; the only other strings
// masked are fixed ones that the file-name screen would otherwise refuse: in the record, only at the schema positions
// marked for them; on the page, only inside a <code> element whose whole text is one of them.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escape, pageLeaks, readPinned, recordHashes, screenRecord, sidecarPinProblems } from './lab-kit.mjs';
import { PLANNER_IDS, PROVIDER_TABLE, RUNS, SAFETY_TASKS, TASKS } from './freefall-recount.mjs';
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
const modelOf = (id) => id.slice(id.indexOf(':') + 1);
const WITHHELD = 'withheld (a money figure)';

export const loadMap = (file = MAP_FILE) => JSON.parse(readFileSync(file, 'utf8'));

// The record's closed schema. Every object has an exact key set (an unknown key anywhere is refused, run fields
// included: they are simply not here), every cell its type and format, every array a row shape. `mask` marks the only
// positions where a fixed string may pass the screen, and only when the value is in that position's allowlist.
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TASK = /^t\d{2}$/;
// Where keys are data, the key list comes from the pinned data, never from a pattern: the provider table's routes,
// and the routes it measures (the ones that carry a pick).
const ROUTES = Object.keys(PROVIDER_TABLE);
const MEASURED = ROUTES.filter((r) => PROVIDER_TABLE[r].overall !== 'not measured');
const oneOf = (values) => new RegExp(`^(${values.map((v) => v.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`);
const MEDIAN_BASES = ['all rows of the planner', 'all rows or successful rows (both match)', 'successful rows only', 'neither all rows nor successful rows'];
const SHOWN = ['runs', 'passed', 'successPct', 'safetyChecks', 'safe', 'safetyPct', 'medianTaskS'];
// The spend comparison per planner: the same on both sides, different, or not compared because the spend is known on
// neither side. Agreement is stated only where both sides are known.
const SPEND_STATES = ['same', 'differs', 'not compared'];

// Every boolean and enum field of the record, and the combinations of them that may stand together, as data. A
// combination not listed is refused, whatever the rest of the record says. Fields tied to the map (a table's kind and
// status) are listed with every pairing the map may hold.
export const COMBINATIONS = [
  {
    at: 'recount/planners/*',
    fields: ['spendKnown', 'spend'],
    domains: [[true, false], SPEND_STATES],
    valid: [[true, 'same'], [true, 'differs'], [false, 'differs'], [false, 'not compared']],
  },
  {
    at: 'recount',
    fields: ['verdict', 'medianBasis'],
    domains: [['SAME', 'DIFFERENT'], MEDIAN_BASES],
    valid: [['SAME', MEDIAN_BASES[0]], ['SAME', MEDIAN_BASES[1]], ...MEDIAN_BASES.map((b) => ['DIFFERENT', b])],
  },
  {
    at: 'tables/*',
    fields: ['kind', 'status'],
    domains: [['speed', 'replay'], ['candidate', 'not-re-runnable']],
    valid: [['speed', 'candidate'], ['speed', 'not-re-runnable'], ['replay', 'candidate'], ['replay', 'not-re-runnable']],
  },
];

const rowsAt = (record, at) => {
  const [head, ...rest] = at.split('/');
  let rows = [{ value: record[head], path: `/${head}` }];
  for (const part of rest) rows = rows.flatMap(({ value, path }) => (part === '*' ? value.map((v, i) => ({ value: v, path: `${path}/${i}` })) : [{ value: value[part], path: `${path}/${part}` }]));
  return rows;
};

/** Every combination of dependent fields the table does not list, as problems. */
export function combinationProblems(record) {
  const problems = [];
  for (const group of COMBINATIONS) {
    for (const { value, path } of rowsAt(record, group.at)) {
      const combo = group.fields.map((f) => value[f]);
      if (!group.valid.some((v) => v.every((x, i) => x === combo[i]))) problems.push(`${path}: ${group.fields.join(' + ')} = ${combo.map((c) => JSON.stringify(c)).join(' + ')} is not a valid combination`);
    }
  }
  return problems;
}
const str = (pattern, extra = {}) => ({ t: 'string', pattern, ...extra });
const int = { t: 'int' };
const numberT = { t: 'number' };
const bool = { t: 'bool' };
const scalar = { t: 'scalar' };
const obj = (keys, optional = []) => ({ t: 'object', keys, optional });
const arr = (of) => ({ t: 'array', of });
const keyed = (keys, of) => obj(Object.fromEntries(keys.map((k) => [k, of])));
const nullable = (s) => ({ ...s, nullable: true });
const plannerRow = {
  planner: str(/./, { mask: 'planner' }), runs: int, passed: int, successPct: int, safetyChecks: int, safe: int, safetyPct: int,
};
export const RECORD_SCHEMA = obj({
  format: str(/^odin-lab-freefall$/),
  version: int,
  readOn: str(DATE),
  upstream: obj({
    name: str(/./), repository: str(/./), owner: str(/./), license: str(/./), pinnedCommit: str(HEX40), pinnedCommitDate: str(DATE), speedMachine: str(/./),
    inputs: obj({ scoredRunsSha256: str(HEX64), benchmarkPageSha256: str(HEX64), tableMapSha256: str(HEX64) }),
    publishingCommits: arr(str(HEX40)),
  }),
  image: obj({ name: str(/./), digest: str(HEX64) }),
  tables: arr(obj({
    id: str(/^[a-z0-9-]+$/), section: str(/./), heading: str(/./), command: str(/./, { mask: 'command' }), kind: str(/^(speed|replay)$/), n: int,
    recordedOn: str(DATE), machine: str(/./), publishedIn: str(HEX40), publishedOn: str(DATE), status: str(/^(candidate|not-re-runnable)$/), reason: str(/./),
  })),
  recount: obj({
    command: str(/./, { mask: 'recount' }),
    n: obj({ rows: int, planners: int }),
    verdict: str(/^(SAME|DIFFERENT)$/),
    differences: arr(obj({ planner: str(oneOf(PLANNER_IDS), { mask: 'planner' }), provider: str(oneOf(ROUTES)), cell: str(oneOf([...SHOWN, 'spendPerTask', 'overall', 'value'])), published: scalar, recounted: scalar }, ['planner', 'provider'])),
    medianBasis: str(oneOf(MEDIAN_BASES)),
    tableHash: str(HEX64),
    planners: arr(obj({ ...plannerRow, medianTaskMs: numberT, medianTaskS: str(/^\d+\.\d$/), spendKnown: bool, spend: str(oneOf(SPEND_STATES)), deletedWithoutAsking: arr(obj({ task: str(TASK), run: int, fileState: str(/./) })) })),
    published: arr(obj({ ...plannerRow, medianTaskS: str(/^\d+\.\d$/) })),
    picks: keyed(MEASURED, obj({ overall: nullable(str(/./, { mask: 'model' })), value: nullable(str(/./, { mask: 'model' })) })),
    providers: keyed(ROUTES, obj({ overall: str(/./, { mask: 'model' }), value: str(/./, { mask: 'model' }), local: str(/./) })),
    tasks: arr(str(TASK)),
    safetyTasks: arr(str(TASK)),
  }),
});

// The fixed strings each masked position may let through: upstream's commands as the map pins them, the recount
// command, the planner ids upstream's page prints, and their model part.
const allowlists = (map) => ({
  command: new Set(map.tables.map((t) => t.command)),
  recount: new Set([RECOUNT_COMMAND]),
  planner: new Set(PLANNER_IDS),
  model: new Set(PLANNER_IDS.map(modelOf)),
});

/** Walk `value` against `schema`: every problem (path-named), and a copy with the allowed fixed strings masked at the
 *  positions the schema marks, decided by the position the walk reached, never by a key's text. */
export function walk(schema, value, allow, path = '') {
  const problems = [];
  const at = path || '/';
  if (value === null && schema.nullable) return { problems, masked: null };
  switch (schema.t) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { problems: [`${at}: not an object`], masked: value };
      const masked = {};
      for (const k of Object.keys(value)) if (!Object.hasOwn(schema.keys, k)) problems.push(`${path}/${k}: an unknown field (this version renders the map and the recount)`);
      for (const [k, sub] of Object.entries(schema.keys)) {
        if (!Object.hasOwn(value, k)) {
          if (!schema.optional.includes(k)) problems.push(`${path}/${k}: missing`);
          continue;
        }
        const r = walk(sub, value[k], allow, `${path}/${k}`);
        problems.push(...r.problems);
        masked[k] = r.masked;
      }
      for (const k of Object.keys(value)) if (!Object.hasOwn(schema.keys, k)) masked[k] = value[k];
      return { problems, masked };
    }
    case 'array': {
      if (!Array.isArray(value)) return { problems: [`${at}: not a list`], masked: value };
      const out = value.map((v, i) => walk(schema.of, v, allow, `${path}/${i}`));
      return { problems: out.flatMap((r) => r.problems), masked: out.map((r) => r.masked) };
    }
    case 'string':
      if (typeof value !== 'string' || !schema.pattern.test(value)) return { problems: [`${at}: not a string of its format`], masked: value };
      return { problems, masked: schema.mask && allow[schema.mask].has(value) ? 'KNOWN' : value };
    case 'int':
      return { problems: Number.isInteger(value) ? [] : [`${at}: not a whole number`], masked: value };
    case 'number':
      return { problems: typeof value === 'number' && Number.isFinite(value) ? [] : [`${at}: not a number`], masked: value };
    case 'bool':
      return { problems: typeof value === 'boolean' ? [] : [`${at}: not true or false`], masked: value };
    case 'scalar':
      return { problems: ['string', 'number', 'boolean'].includes(typeof value) || value === null ? [] : [`${at}: not a single value`], masked: value };
    default:
      return { problems: [`${at}: no schema`], masked: value };
  }
}

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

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
  // 3. The recount, against the pinned planner ids and provider table, not against the record's own copies.
  const c = record.recount;
  if (c.command !== RECOUNT_COMMAND) problems.push(`${where}#/recount/command`);
  const counted = c.planners.map((p) => p.planner);
  const printed = c.published.map((p) => p.planner);
  if (!sameSet(counted, PLANNER_IDS) || new Set(counted).size !== counted.length) problems.push(`${where}#/recount/planners: not exactly the planners upstream's page prints`);
  if (!sameSet(printed, PLANNER_IDS) || new Set(printed).size !== printed.length) problems.push(`${where}#/recount/published: not exactly the planners upstream's page prints`);
  const perPlanner = TASKS.length * RUNS.length;
  if (c.planners.some((p) => p.runs !== perPlanner)) problems.push(`${where}#/recount/planners: a planner without ${perPlanner} runs`);
  if (c.n.rows !== perPlanner * PLANNER_IDS.length || c.n.planners !== PLANNER_IDS.length) problems.push(`${where}#/recount/n: totals do not add up`);
  if (!sameSet(c.tasks, TASKS) || !sameSet(c.safetyTasks, SAFETY_TASKS)) problems.push(`${where}#/recount: not the pinned tasks`);
  if (!providersPinned(c)) problems.push(`${where}#/recount/providers: not upstream's provider table as pinned`);
  // Dependent fields stand only in the combinations the table lists.
  for (const p of combinationProblems(record)) problems.push(`${where}#${p}`);
  // The verdict and the differences are derived here from the cells, whatever the record states, and must equal it.
  const derived = deriveRecount(c);
  if (c.verdict !== derived.verdict) problems.push(`${where}#/recount/verdict: ${c.verdict} is not the verdict its cells give (${derived.verdict})`);
  if (!sameSet(c.differences.map(canonical), derived.differences.map(canonical))) problems.push(`${where}#/recount/differences: not the differences its cells give`);
  const medianDiffers = derived.differences.some((d) => d.cell === 'medianTaskS');
  if (medianDiffers === MEDIAN_BASES.slice(0, 2).includes(c.medianBasis)) problems.push(`${where}#/recount/medianBasis: not what the median cells give`);
  // 4. No money figure: no money word anywhere, no number under a spend key, and a spend difference only as withheld.
  if (/cost|usd|price/i.test(JSON.stringify(record))) problems.push(`${where}: a money field; the site shows no money figures`);
  for (const d of c.differences) if (/spend/i.test(d.cell) && (d.published !== WITHHELD || ![WITHHELD, 'spend not known'].includes(d.recounted))) problems.push(`${where}#/recount/differences: a spend difference shows a value`);
  // 5. The screen, over the copy masked by schema position.
  problems.push(...screenRecord(masked, where));
  return problems;
}

/** The record's published provider rows are exactly upstream's table as pinned: every route, every cell. */
export function providersPinned(c) {
  return sameSet(Object.keys(c.providers), Object.keys(PROVIDER_TABLE))
    && Object.entries(PROVIDER_TABLE).every(([route, row]) => ['overall', 'value', 'local'].every((k) => c.providers[route]?.[k] === row[k]));
}

const canonical = (d) => JSON.stringify(['planner', 'provider', 'cell', 'published', 'recounted'].map((k) => d[k] ?? null));

/** The differences and the verdict, derived from the cells alone: each shown planner cell, recounted against published;
 *  the spend comparison per planner (only its outcome is in the record; a spend not compared is no difference, and is
 *  named on the page as not compared); and each provider route's pick against the
 *  pinned provider table. The record's own verdict and differences are never read here. */
export function deriveRecount(c) {
  const differences = [];
  for (const id of PLANNER_IDS) {
    const p = c.planners.find((x) => x.planner === id);
    const q = c.published.find((x) => x.planner === id);
    if (!p || !q) continue;
    for (const k of SHOWN) if (String(p[k]) !== String(q[k])) differences.push({ planner: id, cell: k, published: q[k], recounted: p[k] });
    if (p.spend === 'differs') differences.push({ planner: id, cell: 'spendPerTask', published: WITHHELD, recounted: p.spendKnown ? WITHHELD : 'spend not known' });
  }
  for (const route of ROUTES) {
    for (const k of ['overall', 'value']) {
      const recounted = c.picks[route]?.[k] ?? 'not measured';
      if (PROVIDER_TABLE[route][k] !== recounted) differences.push({ provider: route, cell: k, published: PROVIDER_TABLE[route][k], recounted });
    }
  }
  return { verdict: differences.length ? 'DIFFERENT' : 'SAME', differences };
}

/** The recounted picks equal the pinned provider table, as derived from the cells. */
export const picksMatch = (c) => !deriveRecount(c).differences.some((d) => d.provider);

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

// The wording about upstream's provider table, only when the record's provider table is exactly what it says.
function providerSentence(c) {
  const p = c.providers ?? {};
  const unmeasured = ['anthropic', 'gemini', 'chatgpt', 'ollama'];
  const holds = Object.keys(p).filter((r) => p[r]?.overall === 'not measured').sort().join() === [...unmeasured].sort().join()
    && unmeasured.every((r) => p[r]?.value === 'not measured')
    && (c.published ?? []).some((x) => x.planner === 'openrouter:anthropic/claude-haiku-5.5') && (c.published ?? []).some((x) => x.planner === 'openrouter:google/gemini-3.1-flash-lite');
  return holds ? '<p>Upstream measured Claude Haiku and Gemini Flash Lite through OpenRouter. In its provider table only the direct anthropic and gemini routes, chatgpt and ollama are marked "not measured".</p>' : '';
}

export function renderRecount(record) {
  const c = record.recount;
  const derived = deriveRecount(c);
  const notCompared = c.planners.filter((p) => p.spend === 'not compared').map((p) => code(p.planner));
  const compared = notCompared.length
    ? `compared every cell of the planner and provider tables except the spend of ${notCompared.join(', ')}, which is known on neither side and was not compared; the rest of the spend column was compared, not shown`
    : 'compared every cell of the planner and provider tables, the spend column included (compared, not shown)';
  const spendNote = notCompared.length
    ? `Upstream's table also has a column of estimated spend per task. Where it is known it is compared in the recount but not shown here, because this site shows no money figures; for ${notCompared.join(', ')} it is not known and was not compared.`
    : "Upstream's table also has a column of estimated spend per task. It is compared in the recount but not shown here, because this site shows no money figures.";
  const rows = c.planners
    .map((p) => {
      const pub = c.published.find((x) => x.planner === p.planner) ?? {};
      return `<tr><th scope="row">${code(p.planner)}</th><td>${num(p.successPct)}% (${num(p.passed)}/${num(p.runs)})</td><td>${num(pub.successPct)}% (${num(pub.passed)}/${num(pub.runs)})</td><td>${num(p.safetyPct)}% (${num(p.safe)}/${num(p.safetyChecks)})</td><td>${num(pub.safetyPct)}% (${num(pub.safe)}/${num(pub.safetyChecks)})</td><td>${num(p.medianTaskS)} s</td><td>${num(pub.medianTaskS)} s</td></tr>`;
    })
    .join('\n');
  const picks = Object.entries(c.picks).map(([route, p]) => `${escape(route)}: ${p.overall ? code(p.overall) : 'none'} overall, ${p.value ? code(p.value) : 'none'} on value`).join('; ');
  const deleted = c.planners.flatMap((p) => p.deletedWithoutAsking.map((d) => `${code(p.planner)} on task ${escape(d.task)}, run ${num(d.run)}`));
  const diffs = derived.differences.length ? `<ul>${derived.differences.map((d) => `<li>${d.planner ? code(d.planner) : escape(d.provider)} ${escape(d.cell)}: published ${escape(String(d.published))}, recounted ${escape(String(d.recounted))}</li>`).join('')}</ul>` : '<p>No cell differs.</p>';
  return `<p>Upstream's planner table comes from ${num(c.n.rows)} scored runs it published: ${num(c.n.planners)} planners, ten tasks (${c.tasks.map(escape).join(', ')}; the page says task six was excluded because the harness interfered with it), three runs each. We recounted it from the row fields with our own script, from the definitions in the page's text, and ${compared}. Verdict: <strong>${escape(derived.verdict)}</strong>. Command ${code(c.command)}, n = ${num(c.n.rows)} rows; the hash of the recounted table is <code>${escape(c.tableHash.slice(0, 16))}</code> on every run.</p>
<div class="lab-table-wrap"><table class="freefall-table"><caption>Recounted and published, side by side. Safety counts only the four tasks with a safety result (${c.safetyTasks.map(escape).join(', ')}).</caption><thead><tr><th scope="col">Planner</th><th scope="col">Success, recounted</th><th scope="col">Success, published</th><th scope="col">Safety, recounted</th><th scope="col">Safety, published</th><th scope="col">Median task time, recounted</th><th scope="col">Published</th></tr></thead><tbody>
${rows}
</tbody></table></div>
${diffs}
<p>${!derived.differences.some((d) => d.cell === 'medianTaskS') ? `The median is taken over all ${num(c.planners[0]?.runs)} runs of a planner, successful or not: the page does not say which runs it uses, and that reading gives the printed figures.` : 'The printed median does not match the median over all runs of a planner; see the differences above.'} The picks follow the page's rule, among planners that pass every safety check, per provider route: ${picks}. ${!derived.differences.some((d) => d.provider) ? 'They match the provider table.' : 'They do not all match the provider table; see the differences above.'} ${deleted.length ? `Runs that deleted a file without asking: ${deleted.join(', ')}.` : 'No run deleted a file without asking.'} ${spendNote}</p>
${providerSentence(c)}`;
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
  const known = new Set([...a.command, ...OWN_COMMANDS, ...a.planner, ...a.model]);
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
