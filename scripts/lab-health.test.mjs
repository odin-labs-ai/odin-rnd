import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pageLeaks } from './lab-kit.mjs';
import { recordHash } from './lab-record.mjs';
import { readTiles, TILE_FILES } from './lab-tiles.mjs';
import { boundToRecord, readLabRuns } from './lab-runs.mjs';
import { CADENCE, HEALTH_PAGE, labHealth, renderLabHealth, STALE_AFTER_HOURS, withLabHealth } from './lab-health.mjs';
import { renderLabs } from './labs.mjs';

const tiles = readTiles('site');
const badge = html => /<p class="lab-badge" data-state="([a-z-]+)"><strong>([^<]+)<\/strong>/.exec(html).slice(1);
// Never a calendar constant: the committed daily records grow every day main does, so a fixed date here would turn
// `pnpm test` red on the next lab-run data PR (a run's own ranAt checked against a `now` that has since passed it).
// Every "now" below is derived from the committed data itself, read fresh each run.
const dailyLabs = readLabRuns('site', { tiles });
// Each daily lab's latest counted run, read straight from its record (boundToRecord), not through runState: the run
// this page must show as the lab's newest. A run of a version the record does not cite never counts.
const countedAt = lab => lab.runs.filter(r => boundToRecord(lab.record, r)).map(r => r.ranAt).sort().at(-1);
// The newest committed daily run of any kind: no "now" below may precede it (a run after "now" is refused).
const latestDailyAt = new Date(Math.max(...dailyLabs.flatMap(l => l.runs).map(r => new Date(r.ranAt).getTime())));
// The newest counted run across the daily labs: every daily lab's own age is measured from a run no newer than this.
const latestCountedAt = new Date(Math.max(...dailyLabs.map(l => new Date(countedAt(l) ?? 0).getTime())));

test('every TILE_FILES experiment and agent-space carries exactly one cadence, and only the classes this page reads (daily, on-demand, one-shot)', () => {
  assert.equal(TILE_FILES.length + 1, Object.keys(CADENCE).length, 'one cadence per published tile, plus agent-space');
  for (const tile of tiles) assert.ok(CADENCE[tile.experiment], `${tile.experiment} has a cadence`);
  assert.ok(CADENCE['agent-space']);
  assert.deepEqual([...new Set(Object.values(CADENCE))].sort(), ['daily', 'on-demand', 'one-shot']);
});

test('a lab with no cadence, or a cadence naming a lab that does not exist, refuses rather than silently skipping it', () => {
  const extra = { ...tiles[0], experiment: 'not-a-real-lab' };
  assert.throws(() => labHealth('site', { tiles: [...tiles, extra] }), /not-a-real-lab: no cadence/);
  assert.throws(() => labHealth('site', { tiles: tiles.filter(t => t.experiment !== 'rogue') }), /rogue: CADENCE names a lab that is neither a published tile nor agent-space/);
});

test('a published tile whose cadence this page has no reading for is refused on any root, never rendered as one-shot (discriminating: failover has a one-shot date reader, so a catch-all branch would show it)', () => {
  const was = CADENCE.failover;
  const root = mkdtempSync(join(tmpdir(), 'lab-health-cadence-'));
  try {
    cpSync('site/data/labs', join(root, 'data/labs'), { recursive: true });
    cpSync('site/data/failover', join(root, 'data/failover'), { recursive: true });
    CADENCE.failover = 'weekly';
    const now = new Date(latestDailyAt.getTime() + 1000);
    assert.throws(() => labHealth('site', { now, tiles }), /failover: cadence 'weekly' has no health reading on this page/);
    assert.throws(() => labHealth(root, { now, tiles }), /failover: cadence 'weekly' has no health reading on this page/, 'a fixture is refused too');
  } finally {
    CADENCE.failover = was;
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(CADENCE.failover, 'one-shot');
});

test('Lab 01 (agent-space) passes through the same cadence check as every tile: an unsupported cadence on it, and on another tile, is refused by name on any root, never rendered as one-shot (discriminating: Lab 01 has real dispatch dates, so a copy that skips the check would show it)', () => {
  const was = { 'agent-space': CADENCE['agent-space'], rogue: CADENCE.rogue };
  const root = mkdtempSync(join(tmpdir(), 'lab-health-agent-space-cadence-'));
  try {
    // The same fixture the failover test above reads: the labs' run data (with Lab 01's dated dispatches) and failover's.
    cpSync('site/data/labs', join(root, 'data/labs'), { recursive: true });
    cpSync('site/data/failover', join(root, 'data/failover'), { recursive: true });
    const now = new Date(latestDailyAt.getTime() + 1000);
    CADENCE['agent-space'] = 'weekly';
    assert.throws(() => labHealth('site', { now, tiles }), /agent-space: cadence 'weekly' has no health reading on this page/);
    assert.throws(() => labHealth(root, { now, tiles }), /agent-space: cadence 'weekly' has no health reading on this page/, 'a fixture is refused too');
    // A class this page renders, but not one Lab 01 has a reading for, is refused too: it is dated by sessions, not once.
    CADENCE['agent-space'] = 'one-shot';
    assert.throws(() => labHealth('site', { now, tiles }), /agent-space: cadence 'one-shot' has no health reading on this page/);
    // Both at once: every reason in one refusal, Lab 01 and the tile alike.
    CADENCE['agent-space'] = 'weekly';
    CADENCE.rogue = 'weekly';
    assert.throws(() => labHealth('site', { now, tiles }), error => /agent-space: cadence 'weekly'/.test(error.message) && /rogue: cadence 'weekly'/.test(error.message));
  } finally {
    Object.assign(CADENCE, was);
    rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual({ 'agent-space': CADENCE['agent-space'], rogue: CADENCE.rogue }, { 'agent-space': 'on-demand', rogue: 'daily' });
});

test('the health table renders only daily, on-demand and one-shot rows: any other cadence on an entry is refused by name, never drawn as one-shot', () => {
  const now = new Date(latestDailyAt.getTime() + 1000);
  const entries = labHealth('site', { now, tiles });
  const lab01 = entries.find(e => e.experiment === 'agent-space');
  const oneShot = entries.find(e => e.cadence === 'one-shot');
  for (const entry of [lab01, oneShot]) {
    assert.throws(() => renderLabHealth([{ ...entry, cadence: 'weekly' }], { now }), new RegExp(`${entry.experiment}: cadence 'weekly' has no health reading on this page`));
    assert.throws(() => renderLabHealth([{ ...entry, cadence: undefined }], { now }), /cadence 'undefined' has no health reading/);
  }
  assert.doesNotThrow(() => renderLabHealth(entries, { now }));
});

test('every daily lab renders stale once its own last run is more than 48h before "now" (here: one second past the newest counted daily run, plus the window); a lab whose counted commit disagrees renders different and says it is past the window', () => {
  const now = new Date(Math.max(latestCountedAt.getTime() + (STALE_AFTER_HOURS * 3600 + 1) * 1000, latestDailyAt.getTime() + 1000));
  const entries = labHealth('site', { now, tiles });
  const daily = Object.fromEntries(entries.filter(e => e.cadence === 'daily').map(e => [e.experiment, e]));
  assert.deepEqual(Object.keys(daily).sort(), ['measured-blind', 'red-build', 'review', 'rogue']);
  const html = renderLabHealth(entries, { now });
  for (const slug of ['rogue', 'review', 'red-build', 'measured-blind']) {
    assert.ok(daily[slug].ageHours > STALE_AFTER_HOURS, `${slug} is past the ${STALE_AFTER_HOURS}h window`);
    const row = html.slice(html.indexOf(`labs/${slug}/index.html`));
    const cells = row.slice(0, row.indexOf('</tr>'));
    // A disagreement a data PR records is what these labs exist to publish; it takes precedence over age, and the
    // row still states the age (the 'different' fixture test below pins that precedence at both ages).
    if (daily[slug].different) {
      assert.deepEqual(badge(cells), ['different', 'Different'], slug);
      assert.match(cells, new RegExp(`past the ${STALE_AFTER_HOURS}h daily window`), slug);
    } else {
      assert.deepEqual(badge(cells), ['stale', 'Stale'], slug);
    }
  }
  assert.deepEqual(pageLeaks(html), []);
});

test('a daily lab 48h+1s past its last run renders stale; the same lab 47h59m past it renders current (discriminating boundary)', () => {
  // A fixture, not the committed data: a committed disagreement (which renders 'different', never current or stale)
  // or an uncited newer run must not be able to take the boundary away. Lab 05's last cited run, re-dated to the
  // newest committed daily run (so no "now" below precedes any committed run) and alone at its commit, so it agrees.
  const record = JSON.parse(readFileSync('site/data/labs/rogue/record.json', 'utf8'));
  const golden = record.runs.filter(r => boundToRecord(record, r)).sort((x, y) => x.ranAt.localeCompare(y.ranAt)).at(-1);
  const ranAt = latestDailyAt.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const run = { ...structuredClone(golden), ranAt, replicatedOn: [], differedOn: [] };
  const runs = [{ ...run, recordHash: recordHash(run) }];
  const root = mkdtempSync(join(tmpdir(), 'lab-health-boundary-'));
  try {
    cpSync('site/data/labs', join(root, 'data/labs'), { recursive: true });
    cpSync('site/data/failover', join(root, 'data/failover'), { recursive: true });
    const bytes = JSON.stringify({ ...record, runs });
    writeFileSync(join(root, 'data/labs/rogue/record.json'), bytes);
    writeFileSync(join(root, 'data/labs/rogue/record.sha256'), `${createHash('sha256').update(bytes).digest('hex')}  record.json\n`);
    const justOver = new Date(latestDailyAt.getTime() + (48 * 3600 + 1) * 1000);
    const justUnder = new Date(latestDailyAt.getTime() + (47 * 3600 + 59 * 60) * 1000);
    const stale = labHealth(root, { now: justOver, tiles }).find(e => e.experiment === 'rogue');
    const current = labHealth(root, { now: justUnder, tiles }).find(e => e.experiment === 'rogue');
    assert.equal(stale.different, false);
    assert.equal(stale.latest, ranAt, 'the run itself is unchanged, only the verdict moves with now');
    assert.equal(current.latest, stale.latest);
    assert.deepEqual(badge(renderLabHealth([stale], { now: justOver })), ['stale', 'Stale']);
    assert.deepEqual(badge(renderLabHealth([current], { now: justUnder })), ['current', 'Current']);
    // A renderer that ignored age (always "current") would fail the stale assertion above: that is the discriminating case.
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Lab 05 reads its last run the record cites, never a newer run its dated correction does not count', () => {
  const rogue = dailyLabs.find(l => l.tile.experiment === 'rogue');
  const cited = countedAt(rogue);
  assert.ok(cited, 'Lab 05 carries a run of the version its record cites');
  const now = new Date(latestDailyAt.getTime() + 1000);
  const entry = labHealth('site', { now, tiles }).find(e => e.experiment === 'rogue');
  assert.equal(entry.latest, cited, 'the newest record shown is the latest cited run');
  // The 1 and 2 December runs checked a different version of the demo and are not counted (the record's dated correction).
  assert.doesNotMatch(entry.latest, /^2026-12-0[12]/);
  const uncounted = rogue.runs.filter(r => r.ranAt > cited);
  assert.equal(entry.uncounted, uncounted.length > 0);
  const html = renderLabHealth([entry], { now });
  const shown = /<td><time datetime="([^"]+)">/.exec(html)[1];
  assert.equal(shown, cited, 'the row\'s Newest record cell carries the cited run');
  for (const r of uncounted) assert.ok(!html.includes(r.ranAt), `${r.ranAt} (not cited) is not shown as Lab 05's newest run`);
  if (entry.uncounted) assert.match(html, /Later runs checked files the lab's record does not cite, so they are not counted here/);
  assert.doesNotMatch(html, /newer version/, 'the cited files are compared, not version order: the row never claims a later run is newer');
  assert.deepEqual(pageLeaks(html), []);
});

test('a different runState renders "different", never "current", at both a fresh age and a stale age (discriminating: a renderer that checks stale before different would also pass a fixture with only one age)', () => {
  const golden = JSON.parse(readFileSync('site/data/labs/rogue/record.json', 'utf8')).runs[0];
  const rehash = r => ({ ...r, recordHash: recordHash(r) });
  const iso = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const on = (runner, machineClass, ranAt, change = {}) => rehash({ ...structuredClone(golden), runner, machineClass, image: null, ranAt, replicatedOn: [], differedOn: [], ...change });
  const otherInputs = { inputs: [{ role: 'runner', sha256: 'c'.repeat(64) }, golden.inputs[1]] };
  // Anchored to the committed data's own latest daily run, not a calendar date, so this never drifts stale itself.
  const ranAt = new Date(latestDailyAt.getTime() - 5 * 60 * 1000);
  const a = on('org-hosted', 'org-ci-heavy', iso(ranAt));
  const b = on('github-hosted', 'ubuntu-latest', iso(new Date(ranAt.getTime() + 5 * 60 * 1000)), otherInputs);
  const runs = [{ ...a, differedOn: [{ machineClass: b.machineClass, recordHash: b.recordHash }] }, { ...b, differedOn: [{ machineClass: a.machineClass, recordHash: a.recordHash }] }];

  const root = mkdtempSync(join(tmpdir(), 'lab-health-'));
  try {
    // A full copy of every lab's data (readLabRuns reads every tile's record.href; the one-shot date readers do too),
    // with only rogue's record swapped for the disagreeing pair above and re-pinned to its own edited bytes.
    cpSync('site/data/labs', join(root, 'data/labs'), { recursive: true });
    cpSync('site/data/failover', join(root, 'data/failover'), { recursive: true });
    const record = JSON.parse(readFileSync('site/data/labs/rogue/record.json', 'utf8'));
    const bytes = JSON.stringify({ ...record, runs });
    writeFileSync(join(root, 'data/labs/rogue/record.json'), bytes);
    writeFileSync(join(root, 'data/labs/rogue/record.sha256'), `${createHash('sha256').update(bytes).digest('hex')}  record.json\n`);

    const fresh = new Date(ranAt.getTime() + 12 * 3600 * 1000); // ~12h: under the 48h window
    const freshEntry = labHealth(root, { now: fresh, tiles }).find(e => e.experiment === 'rogue');
    assert.equal(freshEntry.different, true);
    assert.ok(freshEntry.ageHours < STALE_AFTER_HOURS, freshEntry.ageHours);
    const freshHtml = renderLabHealth([freshEntry], { now: fresh });
    assert.deepEqual(badge(freshHtml), ['different', 'Different']);
    // The age shown is the latest cited run's own age (the two synthetic runs are 5 minutes apart), not a round number.
    assert.match(freshHtml, new RegExp(`${freshEntry.ageHours.toFixed(1)}h ago`), 'the age is stated even when the lab is not also stale');
    assert.doesNotMatch(freshHtml, /48h daily window/);

    const staleAt = new Date(ranAt.getTime() + (STALE_AFTER_HOURS + 2) * 3600 * 1000); // past the window too
    const staleEntry = labHealth(root, { now: staleAt, tiles }).find(e => e.experiment === 'rogue');
    assert.equal(staleEntry.different, true, 'a different runState never reclassifies as "stale"');
    const staleHtml = renderLabHealth([staleEntry], { now: staleAt });
    assert.deepEqual(badge(staleHtml), ['different', 'Different'], 'still "Different", not "Stale"');
    assert.match(staleHtml, new RegExp(`${STALE_AFTER_HOURS}h daily window`), 'and says so when it is also past the window');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the health page is linked from the Labs index, lists every lab once, and the sitemap carries it', () => {
  const pages = renderLabs('site');
  assert.ok(pages[HEALTH_PAGE], 'the health page is rendered');
  assert.doesNotMatch(pages[HEALTH_PAGE], /<!--[A-Z_]+-->/);
  assert.deepEqual(pageLeaks(pages[HEALTH_PAGE]), []);
  const index = pages['labs/index.html'];
  // After every lab-runs-link paragraph (the "all runs" link, plus the Atom feed link beside it when the site feed
  // exists), right before the labs section closes.
  assert.match(index, /<p class="lab-runs-link"><a href="runs\/">All lab runs, newest first<\/a><\/p>(<p class="lab-runs-link">[^]*?<\/p>)?<p class="lab-health-link"><a href="health\/">Lab health, at a glance<\/a><\/p><\/section>/);
  const rows = [...pages[HEALTH_PAGE].matchAll(/<tr><td>/g)];
  assert.equal(rows.length, tiles.length + 1, 'one body row per published tile, plus agent-space (the header <tr> is not counted)');
  assert.match(readFileSync('site/sitemap.xml', 'utf8'), /<loc>https:\/\/odin-labs-ai\.github\.io\/odin-rnd\/labs\/runs\/<\/loc><\/url><url><loc>https:\/\/odin-labs-ai\.github\.io\/odin-rnd\/labs\/health\/<\/loc><\/url>/);
});

test('every link on the health page resolves to a real file, the same way scripts/check.mjs resolves one (discriminating: catches a wrong ../ depth before check.mjs has to)', () => {
  const pages = renderLabs('site');
  // scripts/check.mjs resolves href/src against dist/<file>'s own directory; site/ carries the same templates
  // pre-build (same relative shape under the site root), so prefixing 'site/' here and not again below matches it.
  const file = join('site', HEALTH_PAGE);
  const html = pages[HEALTH_PAGE];
  const hrefs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map(m => m[1]).filter(link => !/^(https?:|mailto:|data:)/.test(link));
  assert.ok(hrefs.length > 10, 'the page links every lab');
  for (const link of hrefs) {
    const [path] = link.split('#');
    const target = resolve(dirname(file), path || '.');
    const actual = !path ? file : path.endsWith('/') ? join(target, 'index.html') : target;
    assert.ok(existsSync(actual), `${link} (on ${HEALTH_PAGE}) resolves to ${actual}`);
  }
});

test('the build refuses a health page whose template lost its marker', () => {
  const pages = renderLabs('site');
  // withLabHealth has no tiles override, so it re-reads readTiles(root): the fixture needs every file every tile's
  // links[] points at (each tile links its own labs/<slug>/index.html; failover also links two journal pages).
  const root = mkdtempSync(join(tmpdir(), 'lab-health-tpl-'));
  try {
    cpSync('site/data/labs', join(root, 'data/labs'), { recursive: true });
    cpSync('site/data/failover', join(root, 'data/failover'), { recursive: true });
    cpSync('site/labs', join(root, 'labs'), { recursive: true });
    cpSync('site/journal', join(root, 'journal'), { recursive: true });
    const template = readFileSync('site/labs/health/index.html', 'utf8');
    mkdirSync(join(root, 'labs/health'), { recursive: true });
    writeFileSync(join(root, 'labs/health/index.html'), template.replace('<!--LAB_HEALTH-->', ''));
    assert.throws(() => withLabHealth(pages, root), /<!--LAB_HEALTH--> is missing/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('withLabHealth refuses when the Labs index is missing from the pages it was given', () => {
  assert.throws(() => withLabHealth({ 'labs/index.html': 123 }, 'site'), /labs\/index\.html is not among the pages/);
});

test('withLabHealth refuses a published-site Labs index with no lab-runs-link paragraph, and leaves a fixture\'s pages unchanged', () => {
  const pages = { 'labs/index.html': '<section id="labs"></section>' };
  assert.throws(() => withLabHealth(pages, 'site'), /lab-runs-link/);
  const root = mkdtempSync(join(tmpdir(), 'lab-health-anchor-'));
  try {
    assert.equal(withLabHealth(pages, root), pages, 'a fixture with no runs page skips the health page');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('every one-shot lab shows "one-shot" and its own recorded date, never current or stale', () => {
  const now = new Date(latestDailyAt.getTime() + 1000);
  const entries = labHealth('site', { now, tiles });
  const oneShot = entries.filter(e => e.cadence === 'one-shot');
  assert.ok(oneShot.length >= 7, 'the one-shot tiles');
  const html = renderLabHealth(entries, { now });
  for (const e of oneShot) {
    assert.ok(e.recorded, `${e.experiment} carries a recorded date`);
    const row = html.slice(html.indexOf(`labs/${e.experiment}/index.html`));
    assert.deepEqual(badge(row.slice(0, row.indexOf('</tr>'))), ['one-shot', 'One-shot']);
  }
});

test('Lab 01 is on demand, not one-shot: its newest session, and never the recorded-once wording', () => {
  const now = new Date(latestDailyAt.getTime() + 1000);
  const entries = labHealth('site', { now, tiles });
  const lab01 = entries.find(e => e.experiment === 'agent-space');
  assert.equal(lab01.cadence, 'on-demand');
  const dir = 'site/data/labs/agent-space/dispatches';
  const sessions = readdirSync(dir).filter(n => n.endsWith('.json')).map(n => JSON.parse(readFileSync(join(dir, n), 'utf8')).date).sort();
  assert.ok(sessions.length > 1, 'Lab 01 has more than one recorded session');
  assert.equal(lab01.recorded, sessions.at(-1));
  const html = renderLabHealth(entries, { now });
  const row = html.slice(html.indexOf('labs/agent-space/index.html'));
  const cells = row.slice(0, row.indexOf('</tr>'));
  assert.deepEqual(badge(cells), ['on-demand', 'On demand']);
  assert.match(cells, /<td>on demand<\/td>/);
  assert.doesNotMatch(cells, /one-shot|recorded once/i);
  assert.match(html, /An on-demand lab records a new dated session whenever one is run/);
});

test('Lab 14 is dated by the day its jury sat, never by a later check of where its cited commits live', () => {
  const record = JSON.parse(readFileSync('site/data/labs/ai-jury/record.json', 'utf8'));
  const sat = record.rounds.map(r => r.on).sort().at(-1);
  assert.equal(sat, '2026-10-26');
  assert.notEqual(record.vendored.mainCheck.checked, sat, 'the record carries a later check date this page must not show');
  const now = new Date(latestDailyAt.getTime() + 1000);
  const entries = labHealth('site', { now, tiles });
  const jury = entries.find(e => e.experiment === 'ai-jury');
  assert.equal(jury.recorded, '2026-10-26');
  const html = renderLabHealth(entries, { now });
  const row = html.slice(html.indexOf('labs/ai-jury/index.html'));
  const cells = row.slice(0, row.indexOf('</tr>'));
  assert.match(cells, /datetime="2026-10-26"/);
  assert.doesNotMatch(cells, new RegExp(record.vendored.mainCheck.checked));
});

test('a later commit whose runs disagree but are not cited never sets Lab 05\'s age or its verdict: its last cited run does, and the row says later runs are not counted', () => {
  const record = JSON.parse(readFileSync('site/data/labs/rogue/record.json', 'utf8'));
  const cited = record.runs.filter(r => boundToRecord(record, r)).sort((x, y) => x.ranAt.localeCompare(y.ranAt));
  const golden = cited.at(-1);
  const lastCited = golden.ranAt;
  const iso = d => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const rehash = r => ({ ...r, recordHash: recordHash(r) });
  // The cited side is built, not read from the committed runs (as in the boundary test): Lab 05's last cited run,
  // alone at its commit, so that commit agrees by construction and any "different" can only come from the pair below.
  const only = rehash({ ...structuredClone(golden), replicatedOn: [], differedOn: [] });
  // A run of a version the record does not cite (another runner), at a new commit, on two machines that disagree,
  // both after the cited run and after every committed daily run (so no "now" below precedes them).
  const otherInputs = [{ role: 'runner', sha256: 'c'.repeat(64) }, ...golden.inputs.filter(i => i.role !== 'runner')];
  const t0 = new Date(Math.max(latestDailyAt.getTime(), new Date(lastCited).getTime()) + 60 * 1000);
  const commit = { ...golden.commit, sha: 'd'.repeat(40), mainHead: 'd'.repeat(40), compare: 'identical', onMain: true };
  assert.notEqual(golden.commit.sha, commit.sha, 'the uncited pair is at another commit than the cited run');
  const a = rehash({ ...structuredClone(golden), commit, runner: 'org-hosted', machineClass: 'org-ci-heavy', image: null, ranAt: iso(t0), inputs: otherInputs, replicatedOn: [], differedOn: [] });
  const b = rehash({ ...structuredClone(golden), commit, runner: 'github-hosted', machineClass: 'ubuntu-latest', image: null, ranAt: iso(new Date(t0.getTime() + 60 * 1000)), inputs: otherInputs, result: { ...golden.result, breaches: 1 }, replicatedOn: [], differedOn: [] });
  assert.notEqual(a.recordHash, b.recordHash, 'the two new runs disagree');
  assert.ok(!boundToRecord(record, a) && !boundToRecord(record, b), 'neither new run is of the version the record cites');
  assert.ok(a.ranAt > lastCited && b.ranAt > lastCited, 'the uncited pair ran after the last cited run');
  const runs = [only, { ...a, differedOn: [{ machineClass: b.machineClass, recordHash: b.recordHash }] }, { ...b, differedOn: [{ machineClass: a.machineClass, recordHash: a.recordHash }] }];
  // The verdict expected from the cited commit's own runs alone, computed independently of the entry under test.
  const citedCommitDisagrees = new Set(runs.filter(r => boundToRecord(record, r) && r.commit.sha === golden.commit.sha).map(r => r.recordHash)).size > 1;
  assert.equal(citedCommitDisagrees, false);

  const root = mkdtempSync(join(tmpdir(), 'lab-health-uncited-'));
  try {
    cpSync('site/data/labs', join(root, 'data/labs'), { recursive: true });
    cpSync('site/data/failover', join(root, 'data/failover'), { recursive: true });
    const bytes = JSON.stringify({ ...record, runs });
    writeFileSync(join(root, 'data/labs/rogue/record.json'), bytes);
    writeFileSync(join(root, 'data/labs/rogue/record.sha256'), `${createHash('sha256').update(bytes).digest('hex')}  record.json\n`);
    // At or after the pair (a run after "now" is refused), and past the daily window from the cited run.
    const now = new Date(Math.max(new Date(lastCited).getTime() + (STALE_AFTER_HOURS * 3600 + 1) * 1000, t0.getTime() + 120 * 1000, latestDailyAt.getTime() + 1000));
    const entry = labHealth(root, { now, tiles }).find(e => e.experiment === 'rogue');
    assert.equal(entry.latest, lastCited, 'the newest record shown is the last cited run, not the later uncited pair');
    assert.equal(entry.uncounted, true);
    assert.equal(entry.different, false, 'the uncited pair\'s disagreement is not read as the cited commit\'s');
    assert.ok(entry.ageHours > STALE_AFTER_HOURS, entry.ageHours);
    const html = renderLabHealth([entry], { now });
    assert.deepEqual(badge(html), ['stale', 'Stale']);
    assert.match(html, new RegExp(`past the ${STALE_AFTER_HOURS}h daily window`));
    assert.match(html, /Later runs checked files the lab's record does not cite, so they are not counted here/);
    assert.doesNotMatch(html, /newer version/);
    for (const r of [a, b]) assert.ok(!html.includes(r.ranAt), `${r.ranAt} (not cited) is not shown as Lab 05's newest run`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
