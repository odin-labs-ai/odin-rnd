// Lab health: this page shows, honestly, how fresh every lab's record is right now.
//
// Cadence is a fact about each lab's own schedule, checked against the scheduled job that re-runs each daily lab
// (crons 23/33/43/53 5 * * * for rogue/review/red-build/measured-blind), never guessed from a tile:
// scripts/lab-tiles.mjs refuses a digit anywhere in a tile's question, how or status, so cadence cannot live there.
// There is no weekly lab on main (rnd-weekly.yml is a factory report, not a lab; the only other weekly cron,
// broker-probe.yml, is the broker and stays out of this page); "weekly" is kept as a supported class below with zero
// members rather than invented.
//
// scripts/labs.mjs calls withLabHealth() on renderLabs()'s pages, after withLabRuns(); scripts/build.mjs writes the
// result into dist/ only (nothing this module renders is committed).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escape, pageLeaks, realInstant } from './lab-kit.mjs';
import { readTiles } from './lab-tiles.mjs';
import { readLabRuns, runState, RUNS_PAGE } from './lab-runs.mjs';

export const HEALTH_PAGE = 'labs/health/index.html';
export const HEALTH_TEMPLATE = 'labs/health/index.html';
export const STALE_AFTER_HOURS = 48;
// The site this repository publishes, where every lab is required. A fixture (a test's temp root) renders the
// health of whatever subset of labs it actually carries, the same leniency readTiles and renderLabPages give a
// fixture; only the published site demands every lab be present and dated (so a thin test fixture for an unrelated
// lab's own renderer, e.g. a Lab 01 dispatch test with no rogue/review/etc. data at all, never has to carry it too).
const REPO_SITE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'site');

/** Every lab's cadence: 'daily' (a cron re-runs its check), 'weekly' (none today) or 'one-shot' (a bounded study). */
export const CADENCE = {
  rogue: 'daily', review: 'daily', 'red-build': 'daily', 'measured-blind': 'daily',
  'brain-bench': 'one-shot', failover: 'one-shot', 'link-safety': 'one-shot', 'talk-leak': 'one-shot',
  'same-model-harness': 'one-shot', strangers: 'one-shot', 'ai-jury': 'one-shot', 'agent-space': 'one-shot',
};

// Where a one-shot lab's own recorded date lives in its published, pinned record (readTiles already checked the pin).
// Never typed on this page: a stale extractor (a renamed field) throws rather than showing a wrong or missing date.
const ONE_SHOT_DATE = {
  'brain-bench': record => [...(record.experiments ?? [])].map(e => e.date).filter(Boolean).sort().at(-1),
  failover: record => record.date,
  'link-safety': record => record.run?.at,
  'talk-leak': record => record.scan?.at,
  'same-model-harness': record => record.measured?.ended,
  strangers: record => record.measurement?.endedAt,
  'ai-jury': record => record.vendored?.mainCheck?.checked,
};

const AGENT_SPACE_DISPATCH_DIR = 'data/labs/agent-space/dispatches';

/** The newest dispatch date Lab 01 (agent-space) has published, read straight from its dispatch files; null when none. */
function agentSpaceLastRecorded(root) {
  const dir = join(root, AGENT_SPACE_DISPATCH_DIR);
  if (!existsSync(dir)) return null;
  const dates = readdirSync(dir).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')).date).filter(Boolean);
  return dates.length ? dates.sort().at(-1) : null;
}

/** A real date (YYYY-MM-DD) or instant, checked the way every other record date on this site is checked. */
function asInstant(value) {
  if (typeof value !== 'string') return null;
  return realInstant(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
}

const pageOf = tile => tile.links.find(l => /^labs\/[a-z0-9-]+\/index\.html$/.test(l.href))?.href;

/**
 * Every lab's health. On the published site (`required`, the default there): fail-closed on a lab with no cadence
 * here, a cadence naming no real lab, a daily lab whose record carries no runs, or a one-shot lab with no date
 * extractor or no recorded date, throwing with every reason at once. On a fixture (`required: false`, the default
 * for any other root): the same honest entries for whatever subset of labs it actually carries, skipping a lab this
 * page cannot yet date rather than refusing a test of something else entirely.
 */
export function labHealth(root = 'site', { now = new Date(), tiles = readTiles(root), required = resolve(root) === REPO_SITE } = {}) {
  const problems = [];
  const covered = new Set([...tiles.map(t => t.experiment), 'agent-space']);
  if (required) {
    for (const slug of covered) if (!CADENCE[slug]) problems.push(`${slug}: no cadence in scripts/lab-health.mjs CADENCE`);
    for (const slug of Object.keys(CADENCE)) if (!covered.has(slug)) problems.push(`${slug}: CADENCE names a lab that is neither a published tile nor agent-space`);
    if (problems.length) throw new Error(`Lab health refused:\n  ${problems.join('\n  ')}`);
  }

  const dailyLabs = new Map(readLabRuns(root, { now, tiles }).map(lab => [lab.tile.experiment, lab]));
  const entries = [];

  const agentSpaceRecorded = agentSpaceLastRecorded(root);
  if (agentSpaceRecorded && asInstant(agentSpaceRecorded)) {
    entries.push({ experiment: 'agent-space', label: 'Lab 01', title: 'Agent space: recorded sessions', cadence: 'one-shot', page: 'labs/agent-space/index.html', recorded: agentSpaceRecorded });
  } else if (required) {
    problems.push('agent-space: no dispatch carries a real date');
  }

  for (const tile of tiles) {
    const cadence = CADENCE[tile.experiment];
    const page = pageOf(tile) ?? `labs/${tile.experiment}/index.html`;
    if (!cadence) { if (required) problems.push(`${tile.experiment}: no cadence in scripts/lab-health.mjs CADENCE`); continue; }
    if (cadence === 'daily') {
      const lab = dailyLabs.get(tile.experiment);
      if (!lab) { if (required) problems.push(`${tile.experiment}: cadence is daily but its record carries no runs`); continue; }
      // With its record, the same way the lab's card and the runs page read it: runs of a version the record does not
      // cite (boundToRecord, e.g. Lab 05's runs its dated correction does not count) are never its newest real run.
      // Freshness is read from the latest run the record cites; the row says when newer runs are not counted.
      const state = runState(lab.runs, { record: lab.record });
      const counted = state.state === 'uncited' ? state.cited : state;
      if (!counted) { if (required) problems.push(`${tile.experiment}: its record carries runs, but none of the version it cites`); continue; }
      const ageHours = (now - new Date(counted.latest.ranAt)) / 3600000;
      entries.push({ experiment: tile.experiment, label: tile.label, title: tile.title, cadence, page, latest: counted.latest.ranAt, ageHours, different: counted.state === 'different', uncounted: state.state === 'uncited' });
    } else {
      const extract = ONE_SHOT_DATE[tile.experiment];
      if (!extract) { if (required) problems.push(`${tile.experiment}: one-shot cadence but no date extractor in ONE_SHOT_DATE`); continue; }
      let record;
      try { record = JSON.parse(readFileSync(join(root, tile.record.href), 'utf8')); } catch (error) { if (required) problems.push(`${tile.record.href}: ${error.message}`); continue; }
      const recorded = extract(record);
      if (!recorded || !asInstant(recorded)) { if (required) problems.push(`${tile.experiment}: ${tile.record.href} carries no real recorded date at the path this page reads`); continue; }
      entries.push({ experiment: tile.experiment, label: tile.label, title: tile.title, cadence, page, recorded });
    }
  }
  if (problems.length) throw new Error(`Lab health refused:\n  ${problems.join('\n  ')}`);
  return entries;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const when = iso => {
  const d = asInstant(iso);
  const full = /T/.test(iso);
  return `<time datetime="${escape(iso)}">${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}${full ? `, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC` : ''}</time>`;
};
const ageWords = hours => hours < 48 ? `${hours.toFixed(1)}h ago` : `${(hours / 24).toFixed(1)} days ago`;

/** One row of the health table, from one `labHealth` entry. */
function row(entry) {
  // labs/health/index.html is as deep as labs/runs/index.html (two segments below the site root), so a link to a
  // site-root-relative page (e.g. labs/rogue/index.html) needs the same ../../ renderRuns itself uses, not ../.
  const name = `<a href="../../${escape(entry.page)}">${escape(entry.label)}: ${escape(entry.title)}</a>`;
  if (entry.cadence !== 'daily') {
    return `<tr><td>${name}</td><td>${escape(entry.cadence)}</td><td>${when(entry.recorded)}</td><td><p class="lab-badge" data-state="one-shot"><strong>One-shot</strong> recorded ${when(entry.recorded)}.</p></td></tr>`;
  }
  const state = entry.different ? 'different' : entry.ageHours > STALE_AFTER_HOURS ? 'stale' : 'current';
  const label = state === 'different' ? 'Different' : state === 'current' ? 'Current' : 'Stale';
  // A "different" verdict still states its own age, and still says so when that age is also past the daily window:
  // the two facts are independent (a disagreement does not stop being stale, and staleness does not resolve it).
  const stale = entry.ageHours > STALE_AFTER_HOURS;
  const window = stale ? `, past the ${STALE_AFTER_HOURS}h daily window` : '';
  const base = state === 'different'
    ? `the latest commit's runs do not agree, last run ${ageWords(entry.ageHours)}${window}; see its record`
    : `last run ${ageWords(entry.ageHours)}${window}`;
  // The newest record shown is the latest run the lab's record cites; later runs checked a newer version of the demo.
  const text = entry.uncounted ? `${base}. Later runs checked a newer version of the demo than the lab's record cites, so they are not counted here` : base;
  return `<tr><td>${name}</td><td>${escape(entry.cadence)}</td><td>${when(entry.latest)}</td><td><p class="lab-badge" data-state="${state}"><strong>${label}</strong> ${escape(text)}.</p></td></tr>`;
}

/** The health page's table, or the empty state; `now` is stated in words, since the page ages with the deploy. */
export function renderLabHealth(entries, { now = new Date() } = {}) {
  if (!entries.length) return '<div class="lab-empty" id="no-health"><p class="technical">NO LAB YET</p></div>';
  const asOf = `<p class="lab-source" id="lab-health-as-of">Built ${when(now.toISOString().replace(/\.\d{3}Z$/, 'Z'))}. This page is static: it shows each lab's freshness as of that build, not the live instant you are reading it.</p>`;
  const body = entries.map(row).join('');
  const table = `<div class="lab-table-wrap"><table class="lab-runs-table"><caption>${entries.length} lab${entries.length === 1 ? '' : 's'}: its cadence, its newest record and an honest freshness pill.</caption><thead><tr><th scope="col">Lab</th><th scope="col">Cadence</th><th scope="col">Newest record</th><th scope="col">Status</th></tr></thead><tbody>${body}</tbody></table></div>`;
  return `${asOf}${table}<p class="lab-source">A daily lab is current within ${STALE_AFTER_HOURS}h of its last run, stale past it, or different when the latest commit's runs disagree. Its newest record is the latest run of the version its lab's record cites; a run of a newer version of the demo stays on the runs page, marked, and is not counted here. A one-shot lab is a bounded study, recorded once by design; a later date would be a new experiment, not a refresh.</p>`;
}

const ANCHOR = '<p class="lab-runs-link">';

/**
 * renderLabs()'s pages with the health page added and linked from the Labs index, right after withLabRuns() (which
 * writes the anchor paragraph this links from, and only when its own RUNS_PAGE, scripts/lab-runs.mjs, is present at
 * `root`). A fixture that skips the runs page the same way (no RUNS_PAGE, so no anchor) skips the health page too,
 * rather than throwing over a page it was never asked to carry. On the published site the anchor is always there.
 */
export function withLabHealth(pages, root = 'site', { now = new Date() } = {}) {
  let index = pages['labs/index.html'];
  if (typeof index !== 'string') throw new Error('withLabHealth: labs/index.html is not among the pages');
  if (!index.includes(ANCHOR)) return pages;
  const entries = labHealth(root, { now });
  // After every lab-runs-link paragraph withLabRuns wrote (the "all runs" link, and the Atom feed link beside it
  // when the site feed exists), not spliced between them: the same section-end insertion point withLabRuns itself
  // used, recomputed fresh so it sees wherever those paragraphs actually left </section>.
  const section = index.indexOf('id="labs"');
  const close = index.indexOf('</section>', section);
  if (section < 0 || close < 0) throw new Error('labs/index.html: no section id="labs" to link lab health from');
  const link = '<p class="lab-health-link"><a href="health/">Lab health, at a glance</a></p>';
  index = index.slice(0, close) + link + index.slice(close);

  const templatePath = join(root, HEALTH_TEMPLATE);
  if (!existsSync(templatePath)) throw new Error(`${HEALTH_TEMPLATE}: the lab health template is required on the published site`);
  let html = readFileSync(templatePath, 'utf8');
  if (!html.includes('<!--LAB_HEALTH-->')) throw new Error(`${HEALTH_TEMPLATE}: <!--LAB_HEALTH--> is missing`);
  html = html.replace('<!--LAB_HEALTH-->', () => renderLabHealth(entries, { now }));
  if (/<!--[A-Z_]+-->/.test(html)) throw new Error(`${HEALTH_TEMPLATE}: unresolved content marker`);
  const leaks = pageLeaks(html);
  if (leaks.length) throw new Error(`${HEALTH_PAGE}: the rendered page fails the screen:\n  ${leaks.join('\n  ')}`);
  return { ...pages, 'labs/index.html': index, [HEALTH_PAGE]: html };
}
