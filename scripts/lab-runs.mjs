// The runs of every lab, read from the records only (vision-plan vp-living-labs-off-the-laptop, bundle 2). A results
// lab's tile (scripts/lab-tiles.mjs) links its pinned record; when that record carries `runs`, each run is a record v1
// (scripts/lab-record.mjs, docs/lab-record.md), and this module turns them into what the Labs index shows on the
// lab's card: "runner · commit · record hash" for the latest run, and one badge; and the runs page, labs/runs/index.html
// (from site/labs/runs/index.html, <!--LAB_RUNS-->), every run of every lab, newest first, each row linking its record;
// and the Atom feeds (scripts/lab-feeds.mjs: feed.xml and labs/<lab>/feed.xml), linked from the Labs index, the runs
// page and the page of every lab with runs, which also gets its badge and links in an "Its runs" section.
//
//   reproduced  two or more org machine classes ran the latest commit and printed the same recordHash
//   single      one org machine class ran it
//   different   two runs of the latest commit hold different recordHashes, on any day: shown as such, with a link to
//               the newest run of each machine class for each hash, never folded into a match. It is sticky for the
//               commit (a later matching day does not clear it); a new commit starts fresh
//   laptop      only a laptop ran it: "single machine, a laptop re-run", never called an org machine
//   uncited     the latest run checked files its lab's record does not cite (boundToRecord: Lab 05 only today): a run
//               of another version of the demo. The badge says so plainly and then states the latest run of the
//               cited version, read from the runs that ARE bound to the record; an uncited run is never counted
//               as a reproduction, on the card, in the day series, on the runs page, in the feeds or in the
//               latest-runs window (scripts/lab-latest.mjs). While a record holds such runs, the lab's page carries
//               its dated correction just before the day series (Lab 05: ROGUE_CORRECTION, scripts/lab-rogue.mjs)
//
// The badge is derived from the runs present, never from a claim alone. The build fails, every reason listed, when:
//   - a run is not an honest record v1 (recordProblems, its ranAt checked against the build's clock), or names a lab
//     other than its tile's;
//   - a run's replicatedOn or differedOn names a machine class that has no run of the same commit with that hash
//     in the record (a replication is shown only with the run that replicated it);
//   - the rendered card text or the runs page fails the kit's leak screen (pageLeaks, with only the runs' own hashes
//     masked); the runs page's template is missing on the published site.
// scripts/labs.mjs (renderLabs) calls withLabRuns() on its pages; scripts/build.mjs writes them into dist/ only.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escape, pageLeaks, recordHashes } from './lab-kit.mjs';
import { recordProblems } from './lab-record.mjs';
import { readTiles } from './lab-tiles.mjs';
import { checkedFeeds, feedProblems, readUpdates, renderFeeds, SITE_FEED, SITE_URL, UPDATES_FILE } from './lab-feeds.mjs';
import { stepChart } from './lab-engine-history.mjs';
import { renderRogueCorrection } from './lab-rogue.mjs';

export const RUNS_PAGE = 'labs/runs/index.html';
const REPO_SITE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'site');

export const BADGES = {
  reproduced: 'Matching record hash on two org machine classes',
  single: 'Single machine',
  different: 'Different hash',
  laptop: 'Single machine, a laptop re-run',
  uncited: 'Another version of the demo',
};
const ORG = run => run.runner !== 'laptop';

// The words for a run whose inputs are not the files its lab's record cites, wherever such a run is listed.
export const UNCITED_RUN = 'a run of another version of the demo';
const NEWER = 'checked a newer version of the demo than this page cites';

/**
 * Whether a run is a run of what its lab's record cites. Lab 05 (rogue) only: the run's runner and run-record inputs
 * are, by sha256, the vendored files of those roles, AND the state hash the run compared against (result.committed)
 * is a prefix of the record's own stateHash. A record or run missing any of those fields is not bound. Every other lab
 * binds its runs to its page before they are appended (the recounts by their committed counts, checked by
 * scripts/append-rogue-runs.mjs; Lab 06 by its cited sources, checked by the lab runner's publication step), so this is
 * true for them. It classifies only: no reader or check refuses a run for it, so runs already published stay
 * valid; they are labelled, and never counted as reproductions.
 */
export function boundToRecord(record, run) {
  if (run?.lab !== 'rogue') return true;
  const files = record?.vendored?.files, state = record?.stateHash, committed = run?.result?.committed;
  if (!Array.isArray(files) || typeof state !== 'string' || !Array.isArray(run.inputs)) return false;
  if (typeof committed !== 'string' || !/^[0-9a-f]{16,64}$/.test(committed) || !state.startsWith(committed)) return false;
  return ['runner', 'runs'].every(role => {
    const cited = files.filter(f => f?.role === role), used = run.inputs.filter(i => i?.role === role);
    return cited.length === 1 && used.length === 1 && typeof cited[0].sha256 === 'string' && used[0].sha256 === cited[0].sha256;
  });
}

// A lab's binding: with its record (readLabRuns always reads it), boundToRecord; a caller that passes no record
// (a fixture of runs alone) is not bound to anything, so nothing is marked.
const citedBy = record => (record === undefined ? () => true : run => boundToRecord(record, run));
const byTime = (a, b) => a.ranAt.localeCompare(b.ranAt) || a.machineClass.localeCompare(b.machineClass) || a.recordHash.localeCompare(b.recordHash);

/** Every reason a lab's runs may not be shown (empty when they may). */
export function runsProblems(runs, { lab, where, now = new Date() }) {
  if (!Array.isArray(runs) || !runs.length) return [`${where}#/runs: a record that carries runs carries at least one`];
  const problems = runs.flatMap((run, i) => recordProblems(run, `${where} runs[${i}]`, now));
  // The lab and backing checks run on every run with the fields they read, so a refusal lists every reason at once.
  const readable = run => typeof run?.lab === 'string' && typeof run?.commit?.sha === 'string' && Array.isArray(run.replicatedOn) && Array.isArray(run.differedOn);
  runs.forEach((run, i) => {
    if (!readable(run)) return;
    if (run.lab !== lab) problems.push(`${where}#/runs/${i}/lab: "${run.lab}" is not this tile's lab (${lab})`);
    for (const list of ['replicatedOn', 'differedOn']) run[list].forEach((x, j) => {
      if (!runs.some(s => s !== run && readable(s) && s.commit.sha === run.commit.sha && s.machineClass === x.machineClass && s.recordHash === x.recordHash)) problems.push(`${where}#/runs/${i}/${list}/${j}: no run of commit ${run.commit.sha.slice(0, 8)} on ${x.machineClass} with that hash is in the record`);
    });
  });
  return problems;
}

/**
 * The badge state of a lab's runs: { state, latest, group } for the latest run's commit. With { record }, the badge is
 * built from the latest run bound to the record (boundToRecord): when the latest run is not bound and its commit's
 * runs agree, the state is 'uncited' and `cited` is the state at the latest bound run (null when there is none). A
 * disagreement is never hidden by the binding: any two runs of the latest commit with different hashes, bound or not,
 * make it 'different'; only bound org runs count towards 'reproduced' and 'single'.
 */
export function runState(runs, { record } = {}) {
  const cited = citedBy(record);
  const latest = [...runs].sort(byTime).at(-1);
  const group = runs.filter(r => r.commit.sha === latest.commit.sha);
  if (cited(latest) || new Set(group.map(r => r.recordHash)).size > 1) return stateAt(runs, latest, cited);
  const bound = runs.filter(cited).sort(byTime);
  return { state: 'uncited', latest, group, cited: bound.length ? stateAt(runs, bound.at(-1), cited) : null };
}

function stateAt(runs, latest, cited) {
  const group = runs.filter(r => r.commit.sha === latest.commit.sha);
  if (new Set(group.map(r => r.recordHash)).size > 1) return { state: 'different', latest, group };
  const org = new Set(group.filter(r => ORG(r) && cited(r)).map(r => r.machineClass));
  return { state: org.size >= 2 ? 'reproduced' : org.size === 1 ? 'single' : 'laptop', latest, group };
}

/** What the badge's state means, in words that say only what the records hold. */
function badgeText({ state, group, cited, latest }, runsHref) {
  if (state === 'uncited') {
    // The badge is shown on the Labs index card as well as on the lab's page, so it names the record, not "this page".
    const lead = group.length === 1
      ? 'The latest run checked a newer version of the demo than the lab\'s record cites, so it is not counted as reproducing its state hash.'
      : 'The latest runs checked a newer version of the demo than the lab\'s record cites, so they are not counted as reproducing its state hash.';
    if (!cited) return `${lead} The record holds no run of the version it cites.`;
    const r = cited.latest;
    return `${lead} The latest run of the version the record cites was on ${Number(r.ranAt.slice(8, 10))} ${MONTHS[Number(r.ranAt.slice(5, 7)) - 1]} ${r.ranAt.slice(0, 4)}, commit <code>${escape(r.commit.sha.slice(0, 8))}</code>. ${badgeText(cited, runsHref)}`;
  }
  const classes = [...new Set(group.map(r => r.machineClass))];
  const list = items => items.map(c => `<code>${escape(c)}</code>`).join(', ');
  if (state === 'different') {
    // Each hash the commit's runs printed, newest first, with the newest run of each machine class that printed it.
    const newest = [...group].sort(byTime).reverse();
    const hashes = [...new Set(newest.map(r => r.recordHash))];
    const run = r => {
      const label = `<code>${escape(r.machineClass)}</code>, ${Number(r.ranAt.slice(8, 10))} ${MONTHS[Number(r.ranAt.slice(5, 7)) - 1]} ${r.ranAt.slice(0, 4)}`;
      return runsHref ? `<a href="${escape(runsHref)}#${escape(runAnchor(r))}">${label}</a>` : label;
    };
    const parts = hashes.map(h => `record <code>${escape(h.slice(0, 12))}</code> on ${newest.filter(r => r.recordHash === h).filter((r, i, all) => all.findIndex(x => x.machineClass === r.machineClass) === i).map(run).join(', ')}`);
    return `The runs of this commit do not agree: ${parts.join('; ')}. A later run with a matching hash does not clear this; a new commit starts fresh.`;
  }
  if (state === 'reproduced') return `The same record hash on ${list(classes.filter(c => group.some(r => ORG(r) && r.machineClass === c)))}${group.some(r => !ORG(r)) ? ', and on a laptop' : ''}.`;
  if (state === 'single') return `Run on one org machine class, ${list(classes.filter(c => group.some(r => ORG(r) && r.machineClass === c)))}${group.some(r => !ORG(r)) ? ', and re-run on a laptop with the same hash' : ''}. The record holds no run of this commit on a second org machine class.`;
  return 'Run on a laptop. The record holds no run of this commit on another machine.';
}

/** The card's provenance: "runner · commit · record hash" for the latest run, and the badge. */
export function renderProvenance(runs, { runsPage = false, runsHref = runsPage ? 'runs/' : null, record } = {}) {
  const s = runState(runs, { record }), r = s.latest;
  return `<div class="lab-provenance lab-provenance-${s.state}"><p class="lab-provenance-line technical">LATEST RUN · <span>${escape(r.runner)}</span> · <span>commit <code>${escape(r.commit.sha.slice(0, 8))}</code></span> · <span>record <code>${escape(r.recordHash.slice(0, 12))}</code></span></p><p class="lab-badge" data-state="${s.state}"><strong>${escape(BADGES[s.state])}.</strong> ${badgeText(s, runsHref)}</p><p class="lab-source">This checks a committed record. A matching hash does not establish a new experiment or independent validation.</p>${runsPage ? `<p class="lab-provenance-more"><a href="runs/#${escape(runAnchor(r))}">This run in the list of all runs</a></p>` : ''}</div>`;
}

/** Every results lab's runs, read from its pinned record (readTiles checks the pin): [{ tile, record, runs }]. */
export function readLabRuns(root = 'site', { now = new Date(), tiles = readTiles(root) } = {}) {
  const labs = [], problems = [];
  for (const tile of tiles) {
    if (tile.kind !== 'results' || !tile.record) continue;
    const record = JSON.parse(readFileSync(join(root, tile.record.href), 'utf8'));
    if (!('runs' in record)) continue;
    const found = runsProblems(record.runs, { lab: tile.experiment, where: tile.record.href, now });
    if (found.length) { problems.push(...found); continue; }
    labs.push({ tile, href: tile.record.href, runs: record.runs, page: labPage(tile), record });
  }
  if (problems.length) throw new Error(`Lab runs refused:\n  ${problems.join('\n  ')}`);
  return labs;
}

/** A run's anchor on the runs page: lab, machine class, when and its hash, so it never changes once published. */
export const runAnchor = run => `run-${run.lab}-${run.machineClass}-${run.ranAt.replace(/[^0-9]/g, '')}-${run.recordHash.slice(0, 12)}`;

/** Every run of every lab, newest first (ties: lab, machine class, record hash), with its lab and record, and whether it
 * is a run of what that record cites (`cited`; boundToRecord). */
export function runRows(labs) {
  return labs.flatMap(({ tile, href, runs, record }) => { const cited = citedBy(record); return runs.map(run => ({ tile, href, run, cited: cited(run) })); })
    .sort((a, b) => b.run.ranAt.localeCompare(a.run.ranAt) || a.run.lab.localeCompare(b.run.lab) || byTime(a.run, b.run));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const when = iso => `<time datetime="${escape(iso)}">${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}, ${iso.slice(11, 16)} UTC</time>`;
const labPage = tile => tile.links.find(l => /^labs\/[a-z0-9-]+\/index\.html$/.test(l.href))?.href;

/** The runs page's table: one row per run, each linking its lab and its record; or the empty state. */
export function renderRuns(labs) {
  const rows = runRows(labs);
  if (!rows.length) return '<div class="lab-empty" id="no-runs"><p class="technical">NO RUN YET</p><p>No lab record holds a run yet. A run appears here when its record is published.</p></div>';
  const body = rows.map(({ tile, href, run, cited }) => {
    const page = labPage(tile);
    const lab = `${escape(tile.label)}: ${escape(tile.title)}`;
    return `<tr id="${escape(runAnchor(run))}"><td>${when(run.ranAt)}</td><td>${page ? `<a href="../../${escape(page)}">${lab}</a>` : lab}</td><td>${escape(run.runner)}</td><td><code>${escape(run.machineClass)}</code></td><td><code>${escape(run.commit.sha.slice(0, 8))}</code></td><td><code>${escape(run.recordHash.slice(0, 12))}</code></td><td>${escape(run.result.verdict)}, ${escape(String(run.result.breaches))} breaches${cited ? '' : `; ${UNCITED_RUN}`}</td><td><a href="../../${escape(href)}">The record</a></td></tr>`;
  }).join('');
  const uncited = rows.some(r => !r.cited) ? ` A row marked as ${UNCITED_RUN} checked files its lab's record does not cite: it is listed as it ran, and it is not counted as a reproduction of that lab's state.` : '';
  return `<div class="lab-table-wrap"><table class="lab-runs-table"><caption>${rows.length === 1 ? 'One run' : `${rows.length} runs`}, newest first. Hashes are shortened; each record holds them in full.</caption><thead><tr><th scope="col">Ran</th><th scope="col">Lab</th><th scope="col">Runner</th><th scope="col">Machine class</th><th scope="col">Commit</th><th scope="col">Record hash</th><th scope="col">The check printed</th><th scope="col">Record</th></tr></thead><tbody>${body}</tbody></table></div><p class="lab-source">A record names a runner and a machine class by a word from a closed list, never a runner or host name. The record hash covers what ran, on which commit, and what it printed, not where or when. These are record checks; a repeated hash is not independent validation of the research conclusion.${uncited}</p>`;
}

const ANCHOR = '<ul class="lab-tile-links">';
const STYLE = '<link rel="stylesheet" href="../assets/lab-runs.css">';

/** renderLabs()'s pages with each run-carrying lab's card given its provenance. Throws on any problem. */
export function withLabRuns(pages, root = 'site', { now = new Date() } = {}) {
  const labs = readLabRuns(root, { now });
  // The runs page: required on the published site; a fixture renders it only when it carries the template.
  if (resolve(root) === REPO_SITE && !existsSync(join(root, RUNS_PAGE))) throw new Error(`${RUNS_PAGE}: the runs page is required on the published site`);
  const runsPage = existsSync(join(root, RUNS_PAGE));
  let index = pages['labs/index.html'];
  if (typeof index !== 'string') throw new Error('withLabRuns: labs/index.html is not among the pages');
  for (const { tile, runs, record } of labs) {
    const start = index.indexOf(`aria-labelledby="lab-tile-${tile.experiment}">`);
    const end = index.indexOf('</article>', start);
    const at = start < 0 ? -1 : index.indexOf(ANCHOR, start);
    if (start < 0 || at < 0 || at > end || index.indexOf(`aria-labelledby="lab-tile-${tile.experiment}">`, start + 1) >= 0) throw new Error(`labs/index.html: the card of ${tile.experiment} is not there exactly once`);
    const html = renderProvenance(runs, { runsPage, record });
    const leaks = pageLeaks(`<div>${html}</div>`, runs.flatMap(recordHashes));
    if (leaks.length) throw new Error(`labs/index.html: the provenance of ${tile.experiment} fails the screen:\n  ${leaks.join('\n  ')}`);
    index = index.slice(0, at) + html + index.slice(at);
  }
  if (labs.length || runsPage) {
    if (!index.includes('</head>')) throw new Error('labs/index.html: no </head>');
    index = index.replace('</head>', `  ${STYLE}\n</head>`);
  }
  if (!runsPage) return { ...pages, 'labs/index.html': index };
  const section = index.indexOf('id="labs"'), close = index.indexOf('</section>', section);
  if (section < 0 || close < 0) throw new Error('labs/index.html: no section id="labs" to link the runs page from');
  index = `${index.slice(0, close)}<p class="lab-runs-link"><a href="runs/">All lab runs, newest first</a></p>${index.slice(close)}`;
  let runsHtml = readFileSync(join(root, RUNS_PAGE), 'utf8');
  if (!runsHtml.includes('<!--LAB_RUNS-->')) throw new Error(`${RUNS_PAGE}: <!--LAB_RUNS--> is missing`);
  runsHtml = runsHtml.replace('<!--LAB_RUNS-->', () => renderRuns(labs));
  if (/<!--[A-Z_]+-->/.test(runsHtml)) throw new Error(`${RUNS_PAGE}: unresolved content marker`);
  const known = labs.flatMap(l => l.runs.flatMap(recordHashes));
  const leaks = pageLeaks(runsHtml, known);
  if (leaks.length) throw new Error(`${RUNS_PAGE}: the rendered page fails the screen:\n  ${leaks.join('\n  ')}`);
  return withFeeds({ ...pages, 'labs/index.html': index, [RUNS_PAGE]: runsHtml }, labs, root, known);
}

const head = (html, path, links) => {
  if (!html.includes('</head>')) throw new Error(`${path}: no </head>`);
  return html.replace('</head>', `${links.map(l => `  ${l}\n`).join('')}</head>`);
};
const alternate = (title, href) => `<link rel="alternate" type="application/atom+xml" title="${escape(title)}" href="${escape(href)}">`;
const SITE_FEED_TITLE = 'Odin Labs R&D: every update and every lab run';

/**
 * The lab's org-machine days as a dated series (vision-plan bundle 3, WO-02): one point per UTC day the record holds
 * org runs for, oldest first. The value is how many org machine classes reproduced this page's state hash that day
 * (2: both legs reproduced it; 1: one leg did, or only one ran; 0: none did), and each point keeps its day's state
 * (same, single, different, or uncited when every run that day checked files the record does not cite), its record
 * hashes, its runs and how many of them are uncited. Only a run bound to the record ({ record } given; boundToRecord)
 * that printed SAME with no breach counts as reproduced. Taken from the runs alone; nothing is estimated between
 * days, and a day with no run is no point. ranAt is UTC by the record schema (scripts/schemas/odin-lab-record.schema.json:
 * `YYYY-MM-DDTHH:MM:SSZ` only, and readLabRuns refuses any run that misses it), so its first ten characters ARE the UTC day.
 */
export function daySeries(runs, { record } = {}) {
  const cited = citedBy(record);
  const days = new Map();
  for (const r of [...runs].filter(ORG).sort(byTime)) days.set(r.ranAt.slice(0, 10), [...(days.get(r.ranAt.slice(0, 10)) ?? []), r]);
  return [...days].map(([day, group]) => {
    const hashes = [...new Set(group.map(r => r.recordHash))];
    const uncited = group.filter(r => !cited(r)).length;
    const reproduced = group.filter(r => cited(r) && r.result.verdict === 'SAME' && r.result.breaches === 0).length;
    const state = uncited === group.length ? 'uncited' : hashes.length > 1 || group.some(r => r.result.verdict !== 'SAME') ? 'different' : group.length === 1 ? 'single' : 'same';
    return { day, at: group[0].ranAt, values: { reproduced }, state, hashes, runs: group, uncited };
  });
}

const DAY_WORDS = { same: 'same hash on both org machines', single: 'one org machine', different: 'a different hash' };
const machines = n => (n === 1 ? 'the one org machine' : n === 2 ? 'both org machines' : `all ${n} org machines`);
/** A day's words: what ran, and how many of its runs reproduced this page's state hash. */
function dayWords(p) {
  const of = `${p.values.reproduced} of ${p.runs.length} reproduced this page's state hash`;
  if (p.state === 'uncited') return `${machines(p.runs.length)} ${NEWER}; ${of}`;
  return `${DAY_WORDS[p.state]}, ${of}${p.uncited ? `; ${p.uncited} of ${p.runs.length} ${NEWER}` : ''}`;
}

/** The series beside the runs: stated for one day, a step chart and every day for two or more. Nothing for none. */
export function renderDaySeries(runs, { runsHref = '../runs/', record } = {}) {
  const points = daySeries(runs, { record });
  if (!points.length) return '';
  const list = `<ol class="lab-day-series">${points.map(p => `<li data-state="${p.state}"><time datetime="${p.day}">${escape(p.day)}</time>: ${escape(dayWords(p))}; record ${p.hashes.map(h => `<code>${escape(h.slice(0, 12))}</code>`).join(', ')}; ${p.runs.map(r => `<a href="${escape(runsHref)}#${escape(runAnchor(r))}">${escape(r.machineClass)}</a>`).join(', ')}</li>`).join('')}</ol>`;
  if (points.length === 1) return `<div class="lab-day-history"><p class="engine-once">Run on org machines on one day so far, ${escape(points[0].day)}.</p>${list}</div>`;
  const chart = stepChart({ id: 'org-days', points: points.map(p => ({ at: p.at, values: { org_machines_that_reproduced_the_hash: p.values.reproduced } })) });
  return `<figure class="lab-day-history" id="lab-day-series"><h3 id="engine-org-days-title">Each day on the org machines</h3><p>One point per day the record holds org runs for: how many org machines reproduced this page's state hash. A value holds until the next day's runs; a day with no run is no point.</p>${chart}${list}</figure>`;
}

// What a lab's org runs are runs of, when that is not its source at main (a laptop run says its own commit).
const ORG_RUN_NOTES = {
  'measured-blind': "The org machines' runs are a recount: each counts the committed verdict labels again, from the private repository's evidence at its main head, and compares them, set by set and with the live run, with the counts this page states. The evidence is frozen, so the recount is flat by construction: it gives the same result every day unless that evidence, or the counts this page states, change. It re-counts; it does not re-run the agents or re-judge their answers.",
  'red-build': "The org machines' runs are a recount: each counts the committed verdicts again, from the private repository's evidence at its main head, and compares them with the counts this page states. The evidence is frozen, so the recount is flat by construction: it gives the same result every day unless that evidence, or the counts this page states, change. It re-counts; it does not re-score or re-judge.",
  review: "The org machines' runs re-run this lab's kit at the pinned, reviewed commit of this repository, not at its moving main; moving them to a newer commit is a reviewed change to the lab runner. A day whose org run would check other results than this page cites is not published here: it is a red day, recorded in the runner's own run.",
};

// A dated correction a lab's page carries just before its day series, while its record holds runs that are not bound
// to it (the runs the correction is about). Lab 05 only (scripts/lab-rogue.mjs ROGUE_CORRECTION).
const DAY_SERIES_CORRECTIONS = { rogue: renderRogueCorrection };

/** A lab page's "Its runs" section: the badge, any dated correction, the day series, and links to its runs, its feed and the site feed. */
export function renderLabRunsSection(lab) {
  const latest = runState(lab.runs, { record: lab.record }).latest;
  const note = ORG_RUN_NOTES[latest.lab] && lab.runs.some(ORG) ? ` ${escape(ORG_RUN_NOTES[latest.lab])}` : '';
  const correct = DAY_SERIES_CORRECTIONS[latest.lab];
  const correction = correct && lab.record !== undefined && lab.runs.some(r => !boundToRecord(lab.record, r)) ? correct() : '';
  return `<section class="company-section company-width lab-runs-section" id="lab-runs" aria-labelledby="lab-runs-title"><div class="company-section-heading"><h2 id="lab-runs-title">Its runs.</h2><p>The runs of this lab's check that its record holds, each with its own record hash.${note}</p></div>${renderProvenance(lab.runs, { runsHref: '../runs/', record: lab.record })}${correction}${renderDaySeries(lab.runs, { record: lab.record })}<ul class="lab-follow"><li><a href="../runs/#${escape(runAnchor(latest))}">This run in the list of all runs</a></li><li><a href="feed.xml">This lab's feed (Atom)</a></li><li><a href="../../${SITE_FEED}">The site feed (Atom)</a></li></ul></section>`;
}

/** The feeds, written and checked, and linked from the Labs index, the runs page and every lab page. */
function withFeeds(pages, labs, root, known) {
  // The updates: required on the published site; a fixture without them feeds its runs only.
  const updates = resolve(root) === REPO_SITE || existsSync(join(root, UPDATES_FILE)) ? readUpdates(root) : [];
  const feeds = checkedFeeds(renderFeeds(labs, updates, { anchor: runAnchor, cited: (lab, run) => citedBy(lab.record)(run) }), known);
  // Lab 01's own feed of dispatches (scripts/labs.mjs) is checked by the same reader.
  const lab01 = pages['labs/agent-space/feed.xml'];
  if (lab01) {
    const problems = feedProblems(lab01, { self: `${SITE_URL}labs/agent-space/feed.xml`, where: 'labs/agent-space/feed.xml' });
    if (problems.length) throw new Error(`Atom feeds refused:\n  ${problems.join('\n  ')}`);
  }
  if (!feeds[SITE_FEED]) return pages;
  // A feed never replaces one already rendered (Lab 01's dispatch feed is its own): the build refuses instead.
  const taken = Object.keys(feeds).filter(path => path in pages);
  if (taken.length) throw new Error(`Atom feeds refused: ${taken.join(', ')} is already rendered; a lab's runs feed never replaces it`);
  const out = { ...pages, ...feeds };
  const site = up => alternate(SITE_FEED_TITLE, `${up}${SITE_FEED}`);
  let index = head(out['labs/index.html'], 'labs/index.html', [site('../')]);
  index = index.replace('<p class="lab-runs-link"><a href="runs/">All lab runs, newest first</a></p>', m => `${m}<p class="lab-runs-link"><a href="../${SITE_FEED}">Follow updates and runs (Atom feed)</a></p>`);
  out['labs/index.html'] = index;
  out[RUNS_PAGE] = head(out[RUNS_PAGE], RUNS_PAGE, [site('../../')]).replace('<p class="lab-source">A record names', m => `<p class="lab-runs-link"><a href="../../${SITE_FEED}">Follow updates and runs (Atom feed)</a></p>${m}`);
  // On the published site every lab with runs has its page; a fixture links the pages it renders.
  const linked = labs.filter(l => l.page && (resolve(root) === REPO_SITE || typeof out[l.page] === 'string'));
  for (const lab of linked) {
    const html = out[lab.page];
    if (typeof html !== 'string') throw new Error(`${lab.page}: the page of ${lab.tile.experiment} is not among the pages`);
    const section = renderLabRunsSection(lab);
    const leaks = pageLeaks(section, lab.runs.flatMap(recordHashes));
    if (leaks.length) throw new Error(`${lab.page}: its runs section fails the screen:\n  ${leaks.join('\n  ')}`);
    if (html.split('</main>').length !== 2) throw new Error(`${lab.page}: not exactly one </main>`);
    out[lab.page] = head(html, lab.page, [alternate(`${lab.tile.label}: ${lab.tile.title}`, 'feed.xml'), STYLE.replace('../', '../../')]).replace('</main>', () => `${section}</main>`);
  }
  // A lab page without runs is left exactly as its own renderer wrote it (each lab's tests compare the two).
  for (const lab of linked) out[lab.page] = head(out[lab.page], lab.page, [site('../../')]);
  return out;
}
