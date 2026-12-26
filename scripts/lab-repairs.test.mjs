import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pageLeaks } from './lab-kit.mjs';
import { readTiles } from './lab-tiles.mjs';
import { HEALTH_PAGE, labHealth, STALE_AFTER_HOURS, withLabHealth } from './lab-health.mjs';
import { readRepairs, REPAIR, repairProblems, REPAIRS_FILE, renderRepair, renderRepairSteps, renderStaleNow } from './lab-repairs.mjs';
import { boundToRecord } from './lab-runs.mjs';
import { recordHash } from './lab-record.mjs';
import { LAB_RECORD_AGE_HOURS } from './factory-staleness.mjs';
import { renderLabs } from './labs.mjs';

const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/ ([,.])/g, '$1');
const HOUR = 3600000;
const now = new Date('2026-12-25T23:00:00Z');
const limit = { now, staleAfterHours: STALE_AFTER_HOURS };
const daily = (experiment, label, latest) => ({ experiment, label, title: 'A question?', cadence: 'daily', page: `labs/${experiment}/index.html`, latest, ranAt: ['2026-12-22T06:00:22Z', '2026-12-23T06:16:48Z', latest], ageHours: (now - new Date(latest)) / 3600000 });
const review = daily('review', 'Lab 06', '2026-12-24T07:01:54Z'), blind = daily('measured-blind', 'Lab 13', '2026-12-20T06:00:45Z');

test('the repair is told with its real times, in order, with who did it and what is not fixed', () => {
  const html = renderRepair([review, blind], limit), said = text(html);
  assert.deepEqual([...html.matchAll(/<h3>([^<]+)</g)].map(m => m[1]), ['Found', 'The cause', 'The repair', 'The proof']);
  assert.match(said, /Found 24 Dec, 10:09 UTC/);
  assert.match(said, /The repair came 28 hours after the first report/);
  assert.match(said, /passed the 48-hour limit on 24 Dec, 06:00 UTC/);
  assert.match(said, /waiting for 3 hours/);
  assert.match(said, /24 Dec to 25 Dec 2026\. Past the limit for 32 hours\. From the first alarm to the repaired site: 28 hours/);
  assert.match(said, /31\.1 hours old at that moment/);
  assert.match(said, /did run on 23 Dec, 06:16 UTC/);
  assert.match(said, /with the runs of 23 Dec and 24 Dec\./);
  assert.match(said, /did not start it/);
  assert.match(said, /This was not automatic/);
  assert.match(said, /This repair did not change the merge check\. It only got the waiting update merged/);
  assert.doesNotMatch(said, /fix(es)? (itself|themselves)|repairs? itself/i);
  assert.doesNotMatch(said, /is stale again/);
  assert.deepEqual(pageLeaks(html), []);
});

test('the limits the page names are the ones this site and the alarm use', () => {
  assert.equal(REPAIR.staleFrom - REPAIR.lastRunBefore, STALE_AFTER_HOURS * HOUR);
  const said = text(renderRepair([review, blind], limit));
  assert.equal(Number(/It reports a daily lab after (\d+) hours/.exec(said)[1]), LAB_RECORD_AGE_HOURS);
});

test('stale now is read from the entries: named when stale, said plainly when none is', () => {
  const html = renderStaleNow([review, blind], limit);
  assert.match(text(html), /1 of 2 daily labs is stale .*Lab 13: A question\? Newest counted run: 20 Dec, 06:00 UTC, 5\.7 days/);
  assert.doesNotMatch(html, /Lab 06/);
  assert.doesNotMatch(text(html), /Later runs/);
  assert.match(text(renderStaleNow([{ ...blind, uncounted: true }], limit)), /Later runs checked files its record does not cite, so they do not count/);
  assert.match(text(renderStaleNow([review], limit)), /No daily lab is stale/);
});

test('when Lab 06 goes stale again the page says so, and a build from before the repaired site does not tell it', () => {
  assert.match(text(renderRepair([{ ...review, ageHours: 48.1 }], limit)), /Lab 06 is stale again/);
  assert.equal(renderRepair([review], { ...limit, now: new Date(REPAIR.publishedAt - 1000) }), '');
  assert.notEqual(renderRepair([review], { ...limit, now: REPAIR.publishedAt }), '');
  assert.equal(renderRepair([blind], limit), '', 'a root without the lab');
  assert.throws(() => labHealth('site', { tiles: readTiles('site').filter(t => t.experiment !== REPAIR.lab) }), /review: CADENCE names a lab/, 'the published site cannot be without it');
});

test('the build stops when a run the page names is not, as exact text, among the published runs of the lab', () => {
  for (const gone of review.ranAt) {
    const others = review.ranAt.filter(r => r !== gone);
    for (const instead of [[], [[gone]], [gone.replace('Z', '')]]) assert.throws(() => renderRepair([{ ...review, ranAt: [...others, ...instead] }], limit), /is not among its published runs/);
  }
});

test('the page build itself stops on a record without a run the page names, with a malformed newest run, or that cannot be read', () => {
  const root = mkdtempSync(join(tmpdir(), 'lab-repairs-site-'));
  try {
    for (const dir of ['data/labs', 'data/failover', 'labs', 'journal']) cpSync(join('site', dir), join(root, dir), { recursive: true });
    const pages = renderLabs('site'), at = { now: new Date(Math.max(Date.now(), REPAIR.publishedAt)) };
    assert.match(withLabHealth(pages, root, at)[HEALTH_PAGE], /id="repair"/);
    const file = join(root, 'data/labs/review/record.json'), record = JSON.parse(readFileSync(file, 'utf8'));
    const less = JSON.stringify({ ...record, runs: record.runs.filter(r => r.ranAt !== '2026-12-22T06:00:22Z') });
    writeFileSync(file, less);
    // The record's own pin must hold, or an earlier check stops the build and this one is never reached.
    const pin = join(root, 'data/labs/review/record.sha256');
    writeFileSync(pin, readFileSync(pin, 'utf8').replace(/[0-9a-f]{64}/, createHash('sha256').update(less).digest('hex')));
    assert.throws(() => withLabHealth(pages, root, at), /which the health page names, is not among its published runs/);
    // A newest run that is not an exact UTC text, beside all three named runs: refused where the entries are read.
    const newest = record.runs.find(r => r.ranAt === record.runs.map(x => x.ranAt).sort().at(-1));
    for (const ranAt of ['2026-12-25T07:00:00', ['2026-12-25T07:00:00Z']]) {
      const text = JSON.stringify({ ...record, runs: [...record.runs, { ...newest, ranAt }] });
      writeFileSync(file, text);
      writeFileSync(pin, readFileSync(pin, 'utf8').replace(/[0-9a-f]{64}/, createHash('sha256').update(text).digest('hex')));
      assert.throws(() => withLabHealth(pages, root, at), /record\.json runs\[\d+\][^\n]*ranAt/);
    }
    // A record that is there by name and cannot be read: refused by name, never left out.
    const refused = () => assert.throws(() => withLabHealth(pages, root, at), /data\/labs\/review/);
    rmSync(file);
    symlinkSync(join(root, 'nowhere.json'), file);
    refused();
    const dir = join(root, 'data/labs/review');
    chmodSync(dir, 0);
    try { if (process.getuid?.() !== 0) refused(); } finally { chmodSync(dir, 0o755); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a daily lab without a readable age stops the build, and stale now is about this delay only', () => {
  assert.throws(() => renderStaleNow([{ ...review, ageHours: null }], limit), /without a readable age/);
  assert.match(text(renderStaleNow([{ ...review, ageHours: 48.1 }], limit)), /This page does not tell the cause or a repair of this delay/);
});

test('on the real site, both sections stand above the table and stale now names exactly the labs the table calls past the window', () => {
  // Today, whatever is stale; and a far moment, at which every daily lab is.
  const told = Math.max(...readRepairs('site', { required: true }).flatMap(r => r.steps.map(s => Date.parse(s.at))));
  for (const [now, some] of [[new Date(Math.max(Date.now(), REPAIR.publishedAt, told)), false], [new Date('2099-01-01T00:00:00Z'), true]]) {
    const html = withLabHealth(renderLabs('site'), 'site', { now })[HEALTH_PAGE];
    const [stale, steps, repair, table] = ['id="stale"', 'id="repair-measured-blind-2026-12-20"', 'id="repair"', 'id="health"'].map(id => html.indexOf(id));
    assert.ok(stale > 0 && stale < steps && steps < repair && repair < table);
    const named = [...html.slice(stale, steps).matchAll(/<li>.*?>(Lab \d+):/g)].map(m => m[1]).sort();
    const past = [...html.slice(table).matchAll(/<tr>.*?<\/tr>/g)].filter(m => /past the 48h daily window/.test(m[0])).map(m => /Lab \d+/.exec(m[0])[0]).sort();
    if (some) assert.ok(past.length > 0 && /Lab 06 is stale again/.test(text(html)));
    assert.deepEqual(named, past);
    assert.doesNotMatch(html, /undefined|NaN/);
  }
});

// The repairs of site/data/lab-repairs.json. No test here states whether Lab 13 is stale today: its record grows by itself.
const LAB13 = readRepairs('site', { required: true }).find(r => r.lab === 'measured-blind' && r.lastRun === '2026-12-20T06:00:45Z');
const later = new Date('2026-12-26T15:00:00Z'), atLater = { now: later, staleAfterHours: STALE_AFTER_HOURS };
const lab13 = (...newer) => { const counted = ['2026-12-19T05:57:04Z', '2026-12-20T06:00:45Z', ...newer], latest = counted.at(-1); return { ...blind, latest, ranAt: counted, counted, ageHours: (later - new Date(latest)) / HOUR }; };
const stepsOf = html => [...html.matchAll(/<li( data-step="open")?>.*?<h3>([^<]+)<.*?<\/li>/g)].map(m => [m[2], m[1] ? 'open' : 'done']);
const state = html => /<p class="lab-badge" data-state="([a-z-]+)"><strong>([^<]+)</.exec(html).slice(1);
const tell = (entry, repair = LAB13) => renderRepairSteps([repair], [entry], atLater);

test('a repair whose record has no newer run is in progress: the steps so far are done, the others open, in words too', () => {
  const html = tell(lab13(), { ...LAB13, steps: LAB13.steps.slice(0, 2) }), said = text(html);
  assert.deepEqual(state(html), ['in-progress', 'In progress']);
  assert.deepEqual(stepsOf(html), [['Went stale', 'done'], ['Cause found', 'done'], ['Repair prepared', 'done'], ['Repair and update merged', 'open'], ['New runs published', 'open'], ['Current again', 'open']]);
  assert.match(said, /This delay began 22 Dec 2026, 06:00 UTC/, '48 hours after the last counted run, computed');
  assert.match(said, /New runs published open Not yet\. When this page was built, Lab 13's record held no newer counted run\./);
  assert.match(said, /Current again open Not yet\./);
  assert.deepEqual(pageLeaks(html), []);
});

test('the same entry turns into current again from the lab\'s runs alone, and says stale when the newest is too old', () => {
  // The backlog of a lab that never stopped running: its newest run is from before the repair was merged.
  const back = tell(lab13('2026-12-21T06:07:00Z', '2026-12-26T07:34:00Z'));
  assert.deepEqual(state(back), ['current', 'Current again']);
  assert.deepEqual(stepsOf(back).map(s => s[1]), Array(6).fill('done'));
  assert.match(text(back), /now holds newer counted runs\. The newest is from 26 Dec, 07:34 UTC\./);
  assert.match(text(back), /the newest counted run was 7\.4 hours old/);
  assert.doesNotMatch(text(back), /Not yet/);
  const old = tell(lab13('2026-12-21T06:07:00Z'));
  assert.deepEqual(state(old), ['published', 'Newer runs published']);
  assert.deepEqual(stepsOf(old).map(s => s[1]), Array(6).fill('done'), 'this repair is not called unfinished');
  assert.match(text(old), /Current again not at this build, 26 Dec, 15:00 UTC Newer runs are published\. But when this page was built, the newest counted one was 5\.4 days old, past the 48 hours, so the lab was stale then\./);
});

test('an uncounted later run does not close a repair, and an entry that starts from no published run stops the build', () => {
  const uncounted = { ...lab13(), uncounted: true };
  uncounted.ranAt = [...uncounted.ranAt, '2026-12-26T07:34:00Z'];
  assert.deepEqual(state(tell(uncounted)), ['in-progress', 'In progress']);
  assert.throws(() => tell(lab13(), { ...LAB13, lastRun: '2026-12-20T06:00:46Z' }), /is not among its published runs/);
  // Also when the entry itself is not shown yet, and for a lab this site does not run daily.
  const before = { ...atLater, now: new Date('2026-12-26T04:00:00Z') };
  assert.throws(() => renderRepairSteps([{ ...LAB13, lastRun: '2026-12-20T06:00:46Z' }], [lab13()], before), /is not among its published runs/);
  assert.throws(() => tell(lab13(), { ...LAB13, lab: 'measured-blnd' }), /measured-blnd is not a daily lab of this site/);
  assert.throws(() => tell({ ...lab13(), cadence: 'one-shot' }), /is not a daily lab/);
  // A cause told before the lab was stale is no repair of a stale lab: it is stale after 48 hours, not at 48 hours.
  const cause = at => ({ ...LAB13, steps: [{ ...LAB13.steps[0], at }] });
  assert.throws(() => tell(lab13(), cause('2026-12-22T06:00:45Z')), /from before the lab went stale/);
  assert.doesNotThrow(() => tell(lab13(), cause('2026-12-22T06:00:46Z')));
});

test('a record that later cites another version does not stop the build on an old repair', () => {
  const moved = lab13('2026-12-26T14:12:00Z');
  moved.counted = ['2026-12-26T14:12:00Z'];
  assert.deepEqual(state(tell(moved)), ['current', 'Current again']);
});

test('the words of Lab 13\'s repair say who did what, what was not repaired, and that it did not start by itself', () => {
  const said = text(tell(lab13()));
  assert.match(said, /A person started an AI session/);
  assert.match(said, /A separate AI reviewer, not the session that wrote it, sent the repair back twice and approved the third version\. The automatic checks passed/);
  assert.match(said, /This did not start by itself\./);
  assert.match(said, /That was not enough\. The lab's next update was stopped before it was offered, by our own screen for public text/);
  assert.match(said, /did not change the screen\. Then the update was offered, with the runs of 21 to 26 December, and merged at 14:42 UTC\./);
  assert.match(said, /This repair corrects only what stopped the update on 26 December\. It does not change what held the update back from 21 to 25 December, so that can happen again/);
  assert.match(said, /What you cannot check: the review/);
});

test('stale now links to the repair of this delay only', () => {
  const link = /<a href="#(repair-measured-blind-2026-12-20)">The cause and the repair, step by step<\/a>/;
  const now13 = renderStaleNow([lab13()], { ...atLater, repairs: [LAB13] });
  assert.ok(tell(lab13()).includes(`id="${link.exec(now13)[1]}"`), 'the link leads to the section');
  assert.doesNotMatch(now13, /does not tell the cause/);
  // A later delay of the same lab, and a build from before the entry's last step: not this repair.
  assert.match(renderStaleNow([lab13('2026-12-21T06:07:00Z')], { ...atLater, repairs: [LAB13] }), /<a href="#repair-measured-blind-2026-12-20">The last repair of this lab that this page tells<\/a>\. It may not be about this delay\./);
  // Another stale lab never links to Lab 13's repair.
  assert.match(renderStaleNow([{ ...review, ageHours: 60 }], { ...atLater, repairs: [LAB13] }), /does not tell the cause/);
  const before = new Date(Date.parse(LAB13.steps.at(-1).at) - 1000);
  assert.match(renderStaleNow([lab13()], { ...atLater, now: before, repairs: [LAB13] }), /does not tell the cause/);
  assert.equal(renderRepairSteps([LAB13], [lab13()], { ...atLater, now: before }), '');
});

test('a repair under way shows the steps so far, and a lab that recovers without them never stops the build', () => {
  const found = { ...LAB13, steps: LAB13.steps.slice(0, 1) };
  assert.deepEqual(repairProblems(found), []);
  assert.deepEqual(stepsOf(tell(lab13(), found)).map(s => s[1]), ['done', 'done', 'open', 'open', 'open', 'open']);
  const back = tell(lab13('2026-12-26T07:34:00Z'), found);
  assert.deepEqual(state(back), ['current', 'Current again']);
  assert.match(text(back), /Repair prepared open Not written down here\./);
});

test('the data file is refused with a link outside the public repository, a step out of order, or nothing said', () => {
  assert.deepEqual(repairProblems(LAB13), []);
  const change = fn => { const r = structuredClone(LAB13); fn(r); return repairProblems(r).join('\n'); };
  for (const href of ['https://github.com/odin-labs-ai/another/pull/440', 'https://github.com/odin-labs-ai/odin-rnd/actions/runs/1', 'https://github.com/odin-labs-ai/odin-rnd/pull/440/../../../another/pull/1', 'http://github.com/odin-labs-ai/odin-rnd/pull/440', 'https://github.com/odin-labs-ai/odin-rnd/commit/21aa684'])
    assert.match(change(r => { r.steps[1].links[0].href = href; }), /only those/, href);
  assert.match(change(r => r.steps.reverse()), /in that order/);
  assert.match(change(r => { const { step, ...unnamed } = r.steps[2]; r.steps.push(unnamed); }), /in that order/, 'a fourth step without a name');
  assert.match(change(r => r.steps.shift()), /in that order/);
  assert.match(change(r => { r.steps[1].at = '2026-12-26T04:00:00Z'; }), /is before the step before it/);
  assert.match(change(r => { r.steps[0].at = '2026-12-19T04:00:00Z'; }), /is before the step before it/);
  assert.match(change(r => { r.steps[2].at = '2026-12-26T25:00:00Z'; }), /not a real time/);
  assert.match(change(r => { r.steps[2].what = []; }), /says nothing/);
  assert.match(change(r => { r.steps[2].links = []; }), /needs links/);
  assert.match(change(r => { r.honest = []; }), /honest and check/);
  assert.match(change(r => { r.lastRun = 'yesterday'; }), /lastRun is not a real time/);
});

test('on a site with a newer counted run in the record, the page says current again with the data file untouched', () => {
  const root = mkdtempSync(join(tmpdir(), 'lab-repair-steps-'));
  try {
    assert.deepEqual(readRepairs(root), [], 'a test\'s own root may be without the file');
    assert.throws(() => readRepairs(root, { required: true }), /lab-repairs\.json/, 'the published site may not');
    for (const dir of ['data/labs', 'data/failover', 'labs', 'journal']) cpSync(join('site', dir), join(root, dir), { recursive: true });
    writeFileSync(join(root, REPAIRS_FILE), JSON.stringify({ repairs: [LAB13] })); // this repair only, however many the site tells
    const file = join(root, 'data/labs/measured-blind/record.json'), pin = join(root, 'data/labs/measured-blind/record.sha256');
    const record = JSON.parse(readFileSync(file, 'utf8'));
    // Both runs are copies of a run the record cites today, so a record that moves to another version cannot turn this red.
    const cited = record.runs.filter(r => boundToRecord(record, r)).at(-1);
    const runAt = ranAt => { const r = { ...structuredClone(cited), ranAt, replicatedOn: [], differedOn: [] }; r.recordHash = recordHash(r); return r; };
    // One moment after every committed run of any lab; the newer run is a few hours before it.
    const newest = Math.max(...readTiles('site').filter(t => t.record).flatMap(t => { const f = join('site', t.record.href); return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')).runs ?? []) : []; }).map(r => Date.parse(r.ranAt)).filter(Number.isFinite), Date.parse(LAB13.steps.at(-1).at));
    const now = new Date(newest + 4 * HOUR), ranAt = new Date(newest).toISOString().replace('.000Z', 'Z');
    const page = () => withLabHealth(renderLabs('site'), root, { now })[HEALTH_PAGE];
    const build = runs => {
      const bytes = JSON.stringify({ ...record, runs });
      writeFileSync(file, bytes);
      writeFileSync(pin, readFileSync(pin, 'utf8').replace(/[0-9a-f]{64}/, createHash('sha256').update(bytes).digest('hex')));
      const html = page(), from = html.indexOf('id="repair-measured-blind-2026-12-20"');
      assert.ok(from > 0);
      return html.slice(from, html.indexOf('</section>', from));
    };
    assert.deepEqual(state(build([runAt(LAB13.lastRun)])), ['in-progress', 'In progress']);
    assert.match(page(), /Lab 13: [^<]*<\/a><\/p><p>Newest counted run: .{0,200}<a href="#repair-measured-blind-2026-12-20">The cause and the repair/, 'the stale list of the whole page links to it');
    assert.deepEqual(state(build([runAt(LAB13.lastRun), runAt(ranAt)])), ['current', 'Current again']);
    // The reader itself refuses a bad entry, so the page is not built with it.
    const bad = JSON.parse(readFileSync(join(root, REPAIRS_FILE), 'utf8'));
    bad.repairs[0].steps[0].links[0].href = 'https://example.org/';
    writeFileSync(join(root, REPAIRS_FILE), JSON.stringify(bad));
    assert.throws(page, /Lab repairs refused:[^]*only those/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a known later run never turns back into not yet, and an earlier repair is never told as the cause of a later delay', () => {
  // The next repair starts from the run of 26 December, which the record then no longer cites.
  const next = { ...LAB13, lastRun: '2026-12-26T14:12:00Z', steps: [{ ...LAB13.steps[0], at: '2026-12-29T09:00:00Z' }] };
  const now = new Date('2026-12-30T00:00:00Z'), limit = { now, staleAfterHours: STALE_AFTER_HOURS }, both = [next, LAB13];
  const entry = { ...lab13('2026-12-26T14:12:00Z'), counted: lab13().counted, latest: LAB13.lastRun, ageHours: (now - new Date(LAB13.lastRun)) / HOUR };
  const html = renderRepairSteps(both, [entry], limit), earlier = html.slice(html.indexOf('id="repair-measured-blind-2026-12-20"'));
  assert.deepEqual(state(earlier), ['published', 'Newer runs published']);
  assert.match(text(earlier), /a run of 26 Dec, 14:12 UTC A newer run was published after this delay/);
  assert.doesNotMatch(text(earlier), /Not yet/);
  const list = renderStaleNow([entry], { ...limit, repairs: both });
  assert.match(list, /#repair-measured-blind-2026-12-26">The last repair of this lab/);
  assert.doesNotMatch(list, /The cause and the repair, step by step/);
});

test('on a whole page, a run the record does not cite sets no age, and may still be where an old repair starts', () => {
  const root = mkdtempSync(join(tmpdir(), 'lab-uncounted-'));
  try {
    for (const dir of ['data/labs', 'data/failover', 'labs', 'journal']) cpSync(join('site', dir), join(root, dir), { recursive: true });
    const file = join(root, 'data/labs/rogue/record.json'), pin = join(root, 'data/labs/rogue/record.sha256');
    const record = JSON.parse(readFileSync(file, 'utf8')), cited = record.runs.filter(r => boundToRecord(record, r)).at(-1);
    const runAt = (ranAt, uncited) => {
      const r = { ...structuredClone(cited), ranAt, replicatedOn: [], differedOn: [] };
      if (uncited) r.inputs = r.inputs.map(i => i.role === 'runner' ? { ...i, sha256: 'a'.repeat(64) } : i);
      r.recordHash = recordHash(r);
      return r;
    };
    const now = new Date('2099-01-01T00:00:00Z'), old = '2098-12-20T00:00:00Z', late = '2098-12-31T00:00:00Z';
    const build = runs => {
      const bytes = JSON.stringify({ ...record, runs: [...record.runs, ...runs] });
      writeFileSync(file, bytes);
      writeFileSync(pin, readFileSync(pin, 'utf8').replace(/[0-9a-f]{64}/, createHash('sha256').update(bytes).digest('hex')));
      const html = withLabHealth(renderLabs('site'), root, { now })[HEALTH_PAGE];
      return { html, stale: html.slice(html.indexOf('id="stale"'), html.indexOf('id="repair')), entry: labHealth(root, { now }).find(e => e.experiment === 'rogue') };
    };
    // The newest run is one the record does not cite: the lab's age stays that of the cited run, so it is stale.
    const a = build([runAt(old), runAt(late, true)]);
    assert.ok(a.entry.ranAt.includes(late) && !a.entry.counted.includes(late), 'published, not counted');
    assert.deepEqual([a.entry.latest, a.entry.ageHours], [old, (now - new Date(old)) / HOUR]);
    assert.match(a.stale, /Lab 05: /);
    // A repair that starts from a run the record no longer cites, and a newer run that it does cite.
    const steps = LAB13.steps.map((s, i) => ({ ...s, at: `2098-12-2${i + 5}T00:00:00Z` }));
    writeFileSync(join(root, REPAIRS_FILE), JSON.stringify({ repairs: [{ ...LAB13, lab: 'rogue', lastRun: old, steps }] }));
    const b = build([runAt(old, true), runAt(late)]);
    assert.ok(!b.entry.counted.includes(old));
    assert.deepEqual(state(b.html.slice(b.html.indexOf('id="repair-rogue-2098-12-20"'))), ['current', 'Current again']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
