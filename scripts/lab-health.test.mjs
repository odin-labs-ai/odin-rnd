import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pageLeaks } from './lab-kit.mjs';
import { recordHash } from './lab-record.mjs';
import { readTiles, TILE_FILES } from './lab-tiles.mjs';
import { readLabRuns } from './lab-runs.mjs';
import { CADENCE, HEALTH_PAGE, labHealth, renderLabHealth, STALE_AFTER_HOURS, withLabHealth } from './lab-health.mjs';
import { renderLabs } from './labs.mjs';

const tiles = readTiles('site');
const badge = html => /<p class="lab-badge" data-state="([a-z-]+)"><strong>([^<]+)<\/strong>/.exec(html).slice(1);
const rogueLatestAt = new Date(readLabRuns('site', { tiles }).find(l => l.tile.experiment === 'rogue').runs.map(r => r.ranAt).sort().at(-1));

test('every TILE_FILES experiment and agent-space carries exactly one cadence, with no weekly lab on main today', () => {
  assert.equal(TILE_FILES.length + 1, Object.keys(CADENCE).length, 'one cadence per published tile, plus agent-space');
  for (const tile of tiles) assert.ok(CADENCE[tile.experiment], `${tile.experiment} has a cadence`);
  assert.ok(CADENCE['agent-space']);
  assert.deepEqual([...new Set(Object.values(CADENCE))].sort(), ['daily', 'one-shot']);
});

test('a lab with no cadence, or a cadence naming a lab that does not exist, refuses rather than silently skipping it', () => {
  const extra = { ...tiles[0], experiment: 'not-a-real-lab' };
  assert.throws(() => labHealth('site', { tiles: [...tiles, extra] }), /not-a-real-lab: no cadence/);
  assert.throws(() => labHealth('site', { tiles: tiles.filter(t => t.experiment !== 'rogue') }), /rogue: CADENCE names a lab that is neither a published tile nor agent-space/);
});

test('today (now fixed at 2026-12-05T12:00:00Z, against the committed site/): every daily lab is stale, past 48h', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const entries = labHealth('site', { now, tiles });
  const daily = Object.fromEntries(entries.filter(e => e.cadence === 'daily').map(e => [e.experiment, e]));
  assert.deepEqual(Object.keys(daily).sort(), ['measured-blind', 'red-build', 'review', 'rogue']);
  const html = renderLabHealth(entries, { now });
  for (const slug of ['rogue', 'review', 'red-build', 'measured-blind']) {
    assert.ok(daily[slug].ageHours > STALE_AFTER_HOURS, `${slug} is past the ${STALE_AFTER_HOURS}h window`);
    const row = html.slice(html.indexOf(`labs/${slug}/index.html`));
    assert.deepEqual(badge(row.slice(0, row.indexOf('</tr>'))), ['stale', 'Stale'], slug);
  }
  assert.deepEqual(pageLeaks(html), []);
});

test('a daily lab 48h+1s past its last run renders stale; the same lab 47h59m past it renders current (discriminating boundary)', () => {
  const justOver = new Date(rogueLatestAt.getTime() + (48 * 3600 + 1) * 1000);
  const justUnder = new Date(rogueLatestAt.getTime() + (47 * 3600 + 59 * 60) * 1000);
  const stale = labHealth('site', { now: justOver, tiles }).find(e => e.experiment === 'rogue');
  const current = labHealth('site', { now: justUnder, tiles }).find(e => e.experiment === 'rogue');
  assert.equal(stale.latest, rogueLatestAt.toISOString().replace(/\.\d{3}Z$/, 'Z'), 'the committed run itself is unchanged, only the verdict moves with now');
  assert.equal(current.latest, stale.latest);
  assert.deepEqual(badge(renderLabHealth([stale], { now: justOver })), ['stale', 'Stale']);
  assert.deepEqual(badge(renderLabHealth([current], { now: justUnder })), ['current', 'Current']);
  // A renderer that ignored age (always "current") would fail the first assertion above: that is the discriminating case.
});

test('a different runState renders "different", never "current", whatever the age', () => {
  const golden = JSON.parse(readFileSync('site/data/labs/rogue/record.json', 'utf8')).runs[0];
  const rehash = r => ({ ...r, recordHash: recordHash(r) });
  const on = (runner, machineClass, ranAt, change = {}) => rehash({ ...structuredClone(golden), runner, machineClass, image: null, ranAt, replicatedOn: [], differedOn: [], ...change });
  const otherInputs = { inputs: [{ role: 'runner', sha256: 'c'.repeat(64) }, golden.inputs[1]] };
  const a = on('org-hosted', 'org-ci-heavy', '2026-12-05T00:00:00Z');
  const b = on('github-hosted', 'ubuntu-latest', '2026-12-05T00:05:00Z', otherInputs);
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
    const now = new Date('2026-12-05T12:00:00Z');
    const entry = labHealth(root, { now, tiles }).find(e => e.experiment === 'rogue');
    assert.equal(entry.different, true);
    assert.deepEqual(badge(renderLabHealth([entry], { now })), ['different', 'Different']);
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

test('every link on the health page resolves to a real file, the same way scripts/check.mjs resolves one (discriminating: catches the ../ vs ../../ depth bug check.mjs found on main)', () => {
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

test('every one-shot lab shows "one-shot" and its own recorded date, never current or stale', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const entries = labHealth('site', { now, tiles });
  const oneShot = entries.filter(e => e.cadence === 'one-shot');
  assert.ok(oneShot.length >= 8, 'agent-space plus the one-shot tiles');
  const html = renderLabHealth(entries, { now });
  for (const e of oneShot) {
    assert.ok(e.recorded, `${e.experiment} carries a recorded date`);
    const row = html.slice(html.indexOf(e.page === 'labs/agent-space/index.html' ? 'labs/agent-space/index.html' : `labs/${e.experiment}/index.html`));
    assert.deepEqual(badge(row.slice(0, row.indexOf('</tr>'))), ['one-shot', 'One-shot']);
  }
});
