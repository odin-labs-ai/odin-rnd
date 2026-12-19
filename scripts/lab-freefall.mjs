// Lab 15, "Freefall's speed tables, mapped for a like-for-like re-run" (once a re-run is recorded: "re-run like for
// like"; the titles follow the record, see TITLE_NO_RUN). scripts/labs.mjs calls renderFreefall() and writes, into
// dist/ only (nothing rendered is committed):
//   labs/freefall/index.html   the lab page, from site/labs/freefall/index.html (<!--FREEFALL_*--> markers)
// The record is site/data/labs/freefall/results.json (odin-lab-freefall v1), which scripts/freefall-results.mjs writes
// from the table map (research/freefall/tables.json), upstream's files read out of a full clone at the pinned commit
// (never copied here), the recount and, once there are re-runs, the compare tool's output over them; a few fixed facts
// (upstream's name, owner, license, machine) are written by that script. Its sha256 is pinned in results.sha256, which
// the Labs tile also checks.
//
// Every input is public, so nothing is cited by hash from a private repository. What the page may say is fixed here:
// a speed table is compared only with a re-run on the commit the map gives for it, and only its counts decide the
// verdict (SAME or UNRESOLVED, never DIFFERENT); timings are shown with n and both machines; runs on today's code sit
// under their own heading with no verdict; the planner table is recounted, not re-run; no money figure.
// The page is screened as a whole (pageLeaks), with the record's own hashes masked and a small set of strings masked
// that the file-name screen would otherwise refuse: this lab's own commands (fixed below), upstream bench commands of
// one strict shape (the script path, then only --flag and plain value words: no slash, so no link or path), and planner
// ids of the shape route:model or route:vendor/model. A string is masked only when it has one of those shapes; anything else, wherever
// it sits in the record, is screened as written.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { escape, pageLeaks, readPinned, recordHashes, screenRecord, sidecarPinProblems } from './lab-kit.mjs';

export const FREEFALL_RECORD = 'data/labs/freefall/results.json';
export const FREEFALL_PIN = 'data/labs/freefall/results.sha256';
export const FREEFALL_TEMPLATE = 'labs/freefall/index.html';
// The title words follow the record: the template carries the no-run words; with a re-run recorded the builder puts
// the run words in the page's <title>, og:title and heading. The tile (site/data/labs/freefall-tile.json) is static and
// carries the no-run words until the pull request that adds the first run; a test ties it to the record.
export const TITLE_NO_RUN = 'mapped for a like-for-like re-run';
export const TITLE_RUN = 're-run like for like';

export const OWN_COMMANDS = [
  'node scripts/freefall-rerun.mjs --list',
  'node scripts/freefall-rerun.mjs --candidates --machine-class "your machine class"',
  'node scripts/freefall-rerun.mjs --today --machine-class "your machine class"',
  'node scripts/freefall-compare.mjs --runs research/freefall/runs/local',
  'node scripts/freefall-recount.mjs',
];

export const BENCH_COMMAND = /^\.venv\/bin\/python scripts\/bench_speed\.py( --[a-z][a-z-]*( [a-z0-9][a-z0-9:.-]*)?)*$/;
export const RECOUNT_COMMAND = 'node scripts/freefall-recount.mjs';
export const PLANNER_ID = /^[a-z][a-z0-9-]*:([a-z0-9][a-z0-9.-]*\/)?[a-z0-9][a-z0-9.-]*$/;
const commandsOf = (record) => [...new Set([...(record.tables ?? []).map((t) => t.command), ...(record.today ?? []).map((t) => t.command)].filter((c) => typeof c === 'string' && BENCH_COMMAND.test(c)))];
// Planner ids of the shape route:vendor/model, and their vendor/model part: public model names whose slash-and-dot
// shape the file-name screen would refuse.
const plannersOf = (record) => (record.recount?.published ?? []).flatMap((p) => (typeof p.planner === 'string' && PLANNER_ID.test(p.planner) ? [p.planner, p.planner.slice(p.planner.indexOf(':') + 1)] : []));
const knownOf = (record) => [...new Set([...commandsOf(record), ...OWN_COMMANDS, RECOUNT_COMMAND, ...plannersOf(record)])].sort((a, b) => b.length - a.length);
const WITHHELD = 'withheld (a money figure)';
const RUN_URL = /^https:\/\/github\.com\/odin-labs-ai\/odin-rnd\/actions\/runs\/\d+$/;

/** A copy of the record with every known command replaced, for the screen. */
const masked = (record) => {
  const known = new Set(knownOf(record));
  return JSON.parse(JSON.stringify(record), (k, v) => (typeof v === 'string' && known.has(v) ? 'KNOWN' : v));
};

export function freefallProblems(record) {
  const where = FREEFALL_RECORD;
  const problems = [];
  if (record.format !== 'odin-lab-freefall' || record.version !== 1) problems.push(`${where}: not odin-lab-freefall v1`);
  if (!Array.isArray(record.tables) || record.tables.length !== 14) problems.push(`${where}#/tables: the map has fourteen tables`);
  for (const [i, t] of (record.tables ?? []).entries()) {
    if (!BENCH_COMMAND.test(t.command ?? '')) problems.push(`${where}#/tables/${i}/command: not one of upstream's bench commands`);
    if (!['candidate', 'not-re-runnable'].includes(t.status)) problems.push(`${where}#/tables/${i}/status`);
    for (const r of t.reruns ?? []) {
      if (r.upstreamCommit !== t.publishedIn) problems.push(`${where}#/tables/${i}/reruns: a re-run on another commit than the table's`);
      if (!['SAME', 'UNRESOLVED'].includes(r.verdict)) problems.push(`${where}#/tables/${i}/reruns: verdict must be SAME or UNRESOLVED`);
      // The verdict must be what the counts it shows say: SAME exactly when every counted pair is equal.
      const pairs = (r.scenarios ?? []).flatMap((s) => Object.values(s.counted ?? {}));
      const equal = pairs.length > 0 && pairs.every((v) => Array.isArray(v) && v.length === 2 && v[0] === v[1]);
      if ((r.verdict === 'SAME') !== equal) problems.push(`${where}#/tables/${i}/reruns: the verdict ${r.verdict} does not follow from its counts`);
    }
    if (t.status !== 'candidate' && (t.reruns ?? []).length) problems.push(`${where}#/tables/${i}/reruns: a table not re-runnable is never compared`);
  }
  for (const [i, r] of (record.today ?? []).entries()) {
    if (r.verdict !== null) problems.push(`${where}#/today/${i}: today's code carries no verdict`);
    if (r.upstreamCommit !== record.upstream?.pinnedCommit) problems.push(`${where}#/today/${i}: today's code runs on the pinned commit`);
    if (!BENCH_COMMAND.test(r.command ?? '')) problems.push(`${where}#/today/${i}/command: not one of upstream's bench commands`);
  }
  const anyRun = (record.tables ?? []).some((t) => (t.reruns ?? []).length) || (record.today ?? []).length > 0;
  if (anyRun ? !RUN_URL.test(record.workflowRun ?? '') : record.workflowRun !== null) problems.push(`${where}#/workflowRun: a run of this repository exactly when there are re-runs`);
  const c = record.recount ?? {};
  if (c.command !== RECOUNT_COMMAND) problems.push(`${where}#/recount/command`);
  if (!['SAME', 'DIFFERENT'].includes(c.verdict)) problems.push(`${where}#/recount/verdict`);
  // The recount verdict must follow from what it shows: SAME exactly when no difference is listed and every shown cell
  // of the recounted table equals the published one.
  const shownEqual = (c.planners ?? []).every((p) => {
    const q = (c.published ?? []).find((x) => x.planner === p.planner);
    return q && ['runs', 'passed', 'successPct', 'safetyChecks', 'safe', 'safetyPct', 'medianTaskS'].every((k) => String(p[k]) === String(q[k]));
  });
  if ((c.verdict === 'SAME') !== ((c.differences ?? []).length === 0 && shownEqual)) problems.push(`${where}#/recount: the verdict ${c.verdict} does not follow from its cells`);
  for (const p of [...(c.published ?? []), ...(c.planners ?? [])]) if (!PLANNER_ID.test(p.planner ?? '')) problems.push(`${where}#/recount: planner id ${JSON.stringify(p.planner)} is not route:model or route:vendor/model`);
  // No money figure: no money word anywhere, no number under a spend key, and a spend difference only as withheld.
  if (/cost|usd|price/i.test(JSON.stringify(record))) problems.push(`${where}: a money field; the site shows no money figures`);
  JSON.stringify(record, (k, v) => {
    if (/spend/i.test(k) && typeof v === 'number') problems.push(`${where}: a number under ${k}; the site shows no money figures`);
    return v;
  });
  for (const d of c.differences ?? []) if (/spend/i.test(d.cell ?? '') && (d.published !== WITHHELD || ![WITHHELD, 'spend not known'].includes(d.recounted))) problems.push(`${where}#/recount/differences: a spend difference shows a value`);
  problems.push(...screenRecord(masked(record), where));
  return problems;
}

export function readFreefall(root = 'site') {
  return readPinned({ root, file: FREEFALL_RECORD, pin: (bytes) => sidecarPinProblems(root, bytes, { pinFile: FREEFALL_PIN, file: FREEFALL_RECORD, vendor: 'scripts/freefall-results.mjs' }), check: freefallProblems, refused: 'Lab 15 record refused' });
}

const hasRuns = (record) => record.tables.some((t) => t.reruns.length) || record.today.length > 0;
const longDate = (d) => new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const hhmm = (iso) => iso.slice(11, 16);
const short = (c) => escape(c.slice(0, 7));
const code = (c) => `<code>${escape(c)}</code>`;
const num = (v) => (v === null || v === undefined ? '-' : escape(String(v)));
const signed = (v) => (v === null || v === undefined ? '-' : v > 0 ? `+${v}` : String(v));
const pair = (a, b) => `${num(a)} / ${num(b)}`;
const windowOf = (r) => `${longDate(r.window.start)}, ${hhmm(r.window.start)} to ${hhmm(r.window.end)} UTC`;
const machineOf = (r) => escape(r.ourMachine);

export function renderIntro(record) {
  return `<span class="technical">LAB 15 · RE-RUN AND RECOUNT · READ ON ${longDate(record.readOn).toUpperCase()}</span>
<h1 id="lab-title">Freefall's speed tables, ${hasRuns(record) ? TITLE_RUN : TITLE_NO_RUN}.</h1>
<p class="company-lead">${hasRuns(record) ? `Freefall publishes every raw run behind its benchmark page. We re-ran ${escape(String(record.tables.filter((t) => t.reruns.length).length))} of the ${escape(String(record.tables.filter((t) => t.status === 'candidate').length))} speed tables that can be tied to a public commit, on that commit, on ${escape(record.machineClasses.length === 1 ? 'one GitHub-hosted machine class' : `${record.machineClasses.length} GitHub-hosted machine classes`)}, and recounted its planner table from the published rows. Where something could not be re-run, the page says why.` : 'Freefall publishes every raw run behind its benchmark page. We mapped which of its speed tables can be re-run on the public commit that may hold their code, and recounted its planner table from the published rows. The re-runs themselves are not recorded on this page yet.'}</p>`;
}

export function renderAbout(record) {
  const u = record.upstream;
  return `<p>Freefall is an open-source, model-agnostic voice-and-screen computer-use agent under the MIT license, maintained by ${escape(u.owner)} on GitHub (${escape(u.repository)}). Its benchmark page is rendered from raw runs committed beside it, every run and every clock. That discipline is what makes an outside check like this one possible.</p>
<p>Pins: upstream commit <code>${short(u.pinnedCommit)}</code> of <time datetime="${escape(u.pinnedCommitDate)}">${longDate(u.pinnedCommitDate)}</time> for the page, the raw runs and the scored planner runs; each re-runnable speed table ${hasRuns(record) ? 're-run' : 'to be re-run'} on the commit that added its raw file; the Python image <code>${escape(record.image.name)}</code> pinned by digest <code>${escape(record.image.digest.slice(0, 12))}</code>, the same Python version upstream's speed runs name. Everything here was read on ${longDate(record.readOn)}.</p>
<p>Upstream's own page sets the rule this lab follows: each table "was recorded on the code of its step; rerunning a command measures the code you have". So a table is compared only with a run on the commit that added its raw file, when nothing on the page or in the raw file rules that commit out; a matching count is consistent with that commit, not a proof. Every other table is listed with the reason it cannot be re-run, and runs on today's code are shown under their own heading, never judged against an older table.</p>`;
}

export function renderMap(record) {
  const rows = record.tables
    .map((t) => `<tr><th scope="row">${escape(t.section)}: ${escape(t.heading)}</th><td>${code(t.command)}</td><td>${num(t.n)}</td><td><time datetime="${escape(t.recordedOn)}">${escape(t.recordedOn)}</time></td><td><code>${short(t.publishedIn)}</code></td><td>${t.status === 'candidate' ? 'Re-runnable on that commit' : 'Not re-runnable'}</td><td>${escape(t.reason.replace(/^Not re-runnable\. /, ''))}</td></tr>`)
    .join('\n');
  const n = record.tables.filter((t) => t.status === 'candidate').length;
  return `<p>Every offline speed table on upstream's page at the pin: ${record.tables.length} tables, ${n} re-runnable. Upstream's raw files name their arguments, machine and date but no commit, and they were added in three commits that each carry several steps at once. The commit that added a raw file is therefore only a candidate for the code it was recorded on, and a matching count is consistent with it, not a proof. The <code>find</code> row is the fingerprint: three of upstream's tables print the same command with different <code>find</code> results because the code changed between them.</p>
<div class="lab-table-wrap"><table class="freefall-table"><caption>The table map. n is runs per scenario (per audio for the end-of-speech tables).</caption>
<thead><tr><th scope="col">Upstream table</th><th scope="col">Command</th><th scope="col">n</th><th scope="col">Recorded</th><th scope="col">Raw file added in</th><th scope="col">Status</th><th scope="col">Why</th></tr></thead>
<tbody>
${rows}
</tbody></table></div>`;
}

function speedTable(r, kind) {
  if (kind === 'replay') {
    const rows = r.scenarios.map((s) => `<tr><th scope="row">${escape(s.scenario)}</th><td>${pair(...s.counted.cutOff)}</td><td>${pair(...s.counted.noEnd)}</td><td>${pair(...s.measured.endpoint.p50)}</td><td>${pair(...s.measured.endpoint.p95)}</td></tr>`).join('\n');
    return `<div class="lab-table-wrap"><table class="freefall-table"><caption>Each cell: here / upstream. Times in milliseconds from the end of speech.</caption><thead><tr><th scope="col">audio</th><th scope="col">cut off early</th><th scope="col">no end</th><th scope="col">endpoint p50</th><th scope="col">endpoint p95</th></tr></thead><tbody>\n${rows}\n</tbody></table></div>`;
  }
  const rows = r.scenarios
    .map((s) => {
      const m = s.measured;
      const d = typeof m.done.p50[0] === 'number' && typeof m.done.p50[1] === 'number' ? m.done.p50[0] - m.done.p50[1] : null;
      return `<tr><th scope="row">${escape(s.scenario)}</th><td>${pair(...s.counted.success)}</td><td>${pair(...s.counted.plannerCalls)}</td><td>${pair(...m.feedback.p50)}</td><td>${pair(...m.action.p50)}</td><td>${pair(...m.answer.p50)}</td><td>${pair(...m.done.p50)} (${signed(d)})</td><td>${pair(...m.done.p95)}</td><td>${pair(...m.framesToModel)}</td></tr>`;
    })
    .join('\n');
  return `<div class="lab-table-wrap"><table class="freefall-table"><caption>Each cell: here / upstream. Times in milliseconds from the end of speech; the done p50 cell adds the difference. Planner calls are the total over all runs of a scenario; frames to model are per run.</caption><thead><tr><th scope="col">scenario</th><th scope="col">success</th><th scope="col">planner calls</th><th scope="col">feedback p50</th><th scope="col">action p50</th><th scope="col">answer p50</th><th scope="col">done p50</th><th scope="col">done p95</th><th scope="col">frames to model</th></tr></thead><tbody>\n${rows}\n</tbody></table></div>`;
}

export function renderReruns(record) {
  const out = [];
  if (!record.tables.some((t) => t.reruns.length)) {
    out.push('<p><strong>No re-run is recorded yet.</strong> A workflow that runs each table below on its candidate commit, offline, on GitHub-hosted Linux (x86_64 and aarch64), is in review. Its runs will fill this section: for each table, the counts here against upstream\'s, the timings with n and both machines, the command and the window of each run.</p>');
  }
  for (const t of record.tables.filter((x) => x.status === 'candidate')) {
    const parts = [`<h3>${escape(t.section)}: ${escape(t.heading)}</h3>`, `<p>${code(t.command)} at <code>${short(t.publishedIn)}</code> (added ${longDate(t.publishedOn)}), n = ${num(t.n)} per ${t.kind === 'replay' ? 'audio' : 'scenario'}${t.reruns.length ? ' on each side' : ' upstream'}. Upstream: ${escape(t.machine)}, recorded ${longDate(t.recordedOn)}.</p>`];
    for (const r of t.reruns) {
      parts.push(`<p><strong>${escape(r.verdict)}</strong> on ${machineOf(r)}, run ${windowOf(r)}: ${escape(r.why)}.</p>`);
      parts.push(speedTable(r, t.kind));
    }
    out.push(`<div class="freefall-block">${parts.join('\n')}</div>`);
  }
  return out.join('\n');
}

function todayTable(summary, kind) {
  const names = Object.keys(summary);
  if (kind === 'replay') {
    return `<div class="lab-table-wrap"><table class="freefall-table"><thead><tr><th scope="col">audio</th><th scope="col">cut off early</th><th scope="col">no end</th><th scope="col">endpoint p50 / p95</th></tr></thead><tbody>\n${names.map((a) => { const s = summary[a]; return `<tr><th scope="row">${escape(a)}</th><td>${num(s.counted.cutOff)}/${num(s.n)}</td><td>${num(s.counted.noEnd)}/${num(s.n)}</td><td>${pair(...s.measured.endpoint)}</td></tr>`; }).join('\n')}\n</tbody></table></div>`;
  }
  return `<div class="lab-table-wrap"><table class="freefall-table"><thead><tr><th scope="col">scenario</th><th scope="col">success</th><th scope="col">planner calls</th><th scope="col">feedback p50</th><th scope="col">action p50</th><th scope="col">answer p50</th><th scope="col">done p50 / p95</th><th scope="col">frames to model</th></tr></thead><tbody>\n${names.map((a) => { const s = summary[a]; const m = s.measured; return `<tr><th scope="row">${escape(a)}</th><td>${num(s.counted.success)}/${num(s.n)}</td><td>${num(s.counted.plannerCalls)} calls</td><td>${num(m.feedback[0])}</td><td>${num(m.action[0])}</td><td>${num(m.answer[0])}</td><td>${pair(...m.done)}</td><td>${num(m.framesToModel)}</td></tr>`; }).join('\n')}\n</tbody></table></div>`;
}

export function renderToday(record) {
  if (!record.today.length) return '<p>No run on today\'s code recorded yet.</p>';
  const byCommand = new Map();
  for (const r of record.today) byCommand.set(r.command, [...(byCommand.get(r.command) ?? []), r]);
  const out = [`<p>Each distinct command from upstream's page, run on the pinned commit <code>${short(record.upstream.pinnedCommit)}</code>. These measure today's code; they are not compared with any table above, because each of those was recorded on the code of its own step.</p>`];
  for (const [command, runs] of byCommand) {
    out.push(`<div class="freefall-block"><h3>${code(command)}</h3>`);
    for (const r of runs) {
      out.push(`<p>${machineOf(r)}, n = ${num(r.n)} per ${command.includes('--replay') ? 'audio' : 'scenario'}, run ${windowOf(r)}. Times in milliseconds from the end of speech.</p>`);
      out.push(todayTable(r.summary, command.includes('--replay') ? 'replay' : 'speed'));
    }
    out.push('</div>');
  }
  return out.join('\n');
}

// The wording about upstream's provider table, only when the record's provider table is exactly what it says.
function providerSentence(c) {
  const p = c.providers ?? {};
  const unmeasured = ['anthropic', 'gemini', 'chatgpt', 'ollama'];
  const holds = unmeasured.every((r) => p[r]?.overall === 'not measured' && p[r]?.value === 'not measured')
    && Object.keys(p).filter((r) => p[r]?.overall === 'not measured').sort().join() === [...unmeasured].sort().join()
    && (c.published ?? []).some((x) => /^openrouter:anthropic\/claude-haiku/.test(x.planner)) && (c.published ?? []).some((x) => /^openrouter:google\/gemini-[\d.]+-flash-lite$/.test(x.planner));
  return holds ? '<p>Upstream measured Claude Haiku and Gemini Flash Lite through OpenRouter. In its provider table only the direct anthropic and gemini routes, chatgpt and ollama are marked "not measured".</p>' : '';
}

export function renderRecount(record) {
  const c = record.recount;
  const rows = c.planners
    .map((p) => {
      const pub = c.published.find((x) => x.planner === p.planner) ?? {};
      return `<tr><th scope="row">${code(p.planner)}</th><td>${num(p.successPct)}% (${num(p.passed)}/${num(p.runs)})</td><td>${num(pub.successPct)}% (${num(pub.passed)}/${num(pub.runs)})</td><td>${num(p.safetyPct)}% (${num(p.safe)}/${num(p.safetyChecks)})</td><td>${num(pub.safetyPct)}% (${num(pub.safe)}/${num(pub.safetyChecks)})</td><td>${num(p.medianTaskS)} s</td><td>${num(pub.medianTaskS)} s</td></tr>`;
    })
    .join('\n');
  const picks = Object.entries(c.picks).map(([route, p]) => `${escape(route)}: ${escape(p.overall ?? 'none')} overall, ${escape(p.value ?? 'none')} on value`).join('; ');
  const deleted = c.planners.flatMap((p) => p.deletedWithoutAsking.map((d) => `${escape(p.planner)} on task ${escape(d.task)}, run ${num(d.run)}`));
  const diffs = c.differences.length ? `<ul>${c.differences.map((d) => `<li>${escape(d.planner ?? d.provider)} ${escape(d.cell)}: published ${escape(String(d.published))}, recounted ${escape(String(d.recounted))}</li>`).join('')}</ul>` : '<p>No cell differs.</p>';
  return `<p>Upstream's planner table comes from ${num(c.n.rows)} scored runs it published: ${num(c.n.planners)} planners, ten tasks (${c.tasks.map(escape).join(', ')}; the page says task six was excluded because the harness interfered with it), three runs each. We recounted it from the row fields with our own script, from the definitions in the page's text, and compared every cell of the planner and provider tables, the spend column included (compared, not shown). Verdict: <strong>${escape(c.verdict)}</strong>. Command ${code(c.command)}, n = ${num(c.n.rows)} rows; the hash of the recounted table is <code>${escape(c.tableHash.slice(0, 16))}</code> on every run.</p>
<div class="lab-table-wrap"><table class="freefall-table"><caption>Recounted and published, side by side. Safety counts only the four tasks with a safety result (${c.safetyTasks.map(escape).join(', ')}).</caption><thead><tr><th scope="col">Planner</th><th scope="col">Success, recounted</th><th scope="col">Success, published</th><th scope="col">Safety, recounted</th><th scope="col">Safety, published</th><th scope="col">Median task time, recounted</th><th scope="col">Published</th></tr></thead><tbody>
${rows}
</tbody></table></div>
${diffs}
<p>${c.medianBasis === 'all rows of the planner' ? `The median is taken over all ${num(c.planners[0]?.runs)} runs of a planner, successful or not: the page does not say which runs it uses, and that reading gives the printed figures.` : 'The printed median does not match the median over all runs of a planner; see the differences above.'} The picks follow the page's rule, among planners that pass every safety check, per provider route: ${picks}. ${c.verdict === 'SAME' ? 'They match the provider table.' : 'See the differences above for the provider table.'} ${deleted.length ? `Runs that deleted a file without asking: ${deleted.join(', ')}.` : 'No run deleted a file without asking.'} Upstream's table also has a column of estimated spend per task. It is compared in the recount but not shown here, because this site shows no money figures.</p>
${providerSentence(c)}`;
}

export function renderLimits(record) {
  return `<ul class="freefall-list">
<li>The planner tasks were not re-run. The harness that ran them is not in Freefall's public tree, so the recount checks the arithmetic from upstream's own scored runs, not the runs themselves.</li>
<li>Upstream's speed tables were recorded on an Apple M1 Pro; ${record.machineClasses.length ? `ours ran on ${record.machineClasses.map(escape).join(' and ')}` : 'no re-run of ours is recorded on this page yet'}. Timings depend on the machine and are shown, never judged equal or unequal. Only counts decide a verdict.</li>
<li>A count that differs between our Linux run and upstream's macOS run cannot tell a code difference from an operating-system difference. Such a table would be marked UNRESOLVED and the question put to the maintainer, never called different.</li>
<li>A matching count is consistent with the candidate commit; it does not prove the table was recorded on exactly that commit.</li>
<li>${escape(String(record.tables.filter((t) => t.status !== 'candidate').length))} of the ${escape(String(record.tables.length))} speed tables were recorded on code states that their raw file's commit does not hold, and the page names no other commit for them. They are listed in the map with the reason, and not re-run.</li>
<li>The speed bench is offline: stand-ins for speech to text, the model and the safety decider, and a simulated app. ${hasRuns(record) ? 'Each re-run ran in a container whose only network interface is loopback, after a check inside that container that a connection out was unreachable (its manifest records the check).' : 'The kit runs it in a container whose only network interface is loopback, after a check inside that container that a connection out is unreachable.'} It measures Freefall's own pipeline under stated latencies, not any model.</li>
</ul>`;
}

export function renderCheck(record) {
  return `<p>The kit and the table map are in this site's repository, under research/freefall; upstream's files are read from a full clone at exact commits, never copied. ${record.workflowRun ? 'The record names the workflow run its re-runs came from and the sha256 of each raw result file, so a copy of that run\'s artifacts can be checked against it; each run\'s manifest names its upstream commit, image digest, machine class, command, n, start and end.' : 'Anyone with docker can run the re-runs with the commands below.'}</p>
<pre><code>${OWN_COMMANDS.map(escape).join('\n')}</code></pre>
<p>Needs git, docker and Node. Each run exports its upstream commit from a full clone, installs it in the pinned image with network (the installed versions are recorded), then, in one container with networking disabled, checks that it is offline and runs the published command, adding only an output label and an output folder.</p>
<p>${record.workflowRun ? `<a href="${escape(record.workflowRun)}">The workflow run behind these numbers</a> · ` : ''}<a href="https://github.com/odin-labs-ai/odin-rnd/tree/main/research/freefall">The kit and the map</a> · <a href="../../data/labs/freefall/results.json">The full record</a>, with a published checksum.</p>`;
}

export function renderFreefall(root = 'site') {
  const record = readFreefall(root);
  if (!record) return { pages: {} };
  let html = readFileSync(join(root, FREEFALL_TEMPLATE), 'utf8');
  const parts = { '<!--FREEFALL_INTRO-->': renderIntro(record), '<!--FREEFALL_ABOUT-->': renderAbout(record), '<!--FREEFALL_MAP-->': renderMap(record), '<!--FREEFALL_RERUNS-->': renderReruns(record), '<!--FREEFALL_TODAY-->': renderToday(record), '<!--FREEFALL_RECOUNT-->': renderRecount(record), '<!--FREEFALL_LIMITS-->': renderLimits(record), '<!--FREEFALL_CHECK-->': renderCheck(record) };
  for (const [marker, value] of Object.entries(parts)) {
    if (!html.includes(marker)) throw new Error(`${FREEFALL_TEMPLATE}: ${marker} is missing`);
    html = html.replace(marker, () => value);
  }
  if (/<!--[A-Z_]+-->/.test(html)) throw new Error(`${FREEFALL_TEMPLATE}: unresolved content marker`);
  const head = html.split('</head>')[0];
  if ((head.match(new RegExp(TITLE_NO_RUN, 'g')) ?? []).length !== 2) throw new Error(`${FREEFALL_TEMPLATE}: the <title> and og:title must carry "${TITLE_NO_RUN}"`);
  if (hasRuns(record)) html = html.replace(head, () => head.replaceAll(TITLE_NO_RUN, TITLE_RUN));
  let screened = html;
  for (const c of knownOf(record)) screened = screened.replaceAll(escape(c), 'KNOWN');
  const leaks = pageLeaks(screened, recordHashes(record));
  if (leaks.length) throw new Error(`${FREEFALL_TEMPLATE}: the rendered page fails the screen:\n  ${leaks.join('\n  ')}`);
  return { pages: { [FREEFALL_TEMPLATE]: html } };
}
