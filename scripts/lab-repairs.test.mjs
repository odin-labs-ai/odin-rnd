import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pageLeaks } from './lab-kit.mjs';
import { HEALTH_PAGE, STALE_AFTER_HOURS, withLabHealth } from './lab-health.mjs';
import { REPAIR, renderRepair, renderStaleNow, repairInRecord } from './lab-repairs.mjs';
import { LAB_RECORD_AGE_HOURS } from './factory-staleness.mjs';
import { renderLabs } from './labs.mjs';

const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/ ([,.])/g, '$1');
const HOUR = 3600000;
const now = new Date('2026-12-25T23:00:00Z');
const limit = { now, staleAfterHours: STALE_AFTER_HOURS };
const daily = (experiment, label, latest) => ({ experiment, label, title: 'A question?', cadence: 'daily', page: `labs/${experiment}/index.html`, latest, ageHours: (now - new Date(latest)) / 3600000 });
const review = daily('review', 'Lab 06', '2026-12-24T07:01:54Z'), blind = daily('measured-blind', 'Lab 13', '2026-12-20T06:00:45Z');

test('the repair is told with its real times, in order, with who did it and what is not fixed', () => {
  const html = renderRepair([review, blind], limit), said = text(html);
  assert.deepEqual([...html.matchAll(/<h3>([^<]+)</g)].map(m => m[1]), ['Found', 'The cause', 'The repair', 'The proof']);
  assert.match(said, /Found 24 Dec, 10:09 UTC/);
  assert.match(said, /The repair came 28 hours after the first report/);
  assert.match(said, /passed the 48-hour limit on 24 Dec, 06:00 UTC/);
  assert.match(said, /waiting for 3 hours/);
  assert.match(said, /Past the limit for 32 hours\. From the first alarm to the repaired site: 28 hours/);
  assert.match(said, /31\.1 hours old at that moment/);
  assert.match(said, /did run on 23 Dec, 06:16 UTC/);
  assert.match(said, /with the runs of 23 Dec and 24 Dec\./);
  assert.match(said, /did not start it/);
  assert.match(said, /This was not automatic/);
  assert.match(said, /fixed afterwards\. A correction to the merge check was merged later on 25 December\. We have not yet seen it handle a real waiting update/);
  assert.doesNotMatch(said, /fix(es)? (itself|themselves)|repairs? itself/i);
  assert.doesNotMatch(said, /is stale again/);
  assert.deepEqual(pageLeaks(html), []);
});

test('the limits the page names are the ones this site and the alarm use', () => {
  assert.equal(REPAIR.staleFrom - REPAIR.lastRunBefore, STALE_AFTER_HOURS * HOUR);
  const said = text(renderRepair([review, blind], limit));
  assert.equal(Number(/It reports a daily lab after (\d+) hours/.exec(said)[1]), LAB_RECORD_AGE_HOURS);
  assert.ok(REPAIR.publishedAt - REPAIR.newestRunAfter > LAB_RECORD_AGE_HOURS * HOUR, 'right after the repair the alarm still named the lab');
});

test('stale now is read from the entries: named when stale, said plainly when none is', () => {
  const html = renderStaleNow([review, blind], limit);
  assert.match(text(html), /1 of 2 daily labs is stale .*Lab 13: A question\? Last published run: 20 Dec, 06:00 UTC, 5\.7 days/);
  assert.doesNotMatch(html, /Lab 06/);
  assert.match(text(renderStaleNow([review], limit)), /No daily lab is stale/);
});

test('when Lab 06 goes stale again the page says so, and a build from before the repaired site does not tell it', () => {
  assert.match(text(renderRepair([{ ...review, ageHours: 48.1 }], limit)), /Lab 06 is stale again/);
  assert.equal(renderRepair([review], { ...limit, now: new Date(REPAIR.publishedAt - 1000) }), '');
  assert.notEqual(renderRepair([review], { ...limit, now: REPAIR.publishedAt }), '');
});

test('the build stops when the published record no longer holds a run the page names, and skips a root without the lab', () => {
  assert.equal(repairInRecord('site'), true);
  const root = mkdtempSync(join(tmpdir(), 'lab-repairs-'));
  try {
    assert.equal(repairInRecord(root), false);
    mkdirSync(join(root, 'data/labs/review'), { recursive: true });
    const { runs } = JSON.parse(readFileSync('site/data/labs/review/record.json', 'utf8'));
    for (const gone of ['2026-12-22T06:00:22Z', '2026-12-23T06:16:48Z', '2026-12-24T07:01:54Z']) {
      writeFileSync(join(root, 'data/labs/review/record.json'), JSON.stringify({ runs: runs.filter(r => r.ranAt !== gone) }));
      assert.throws(() => repairInRecord(root), /is not in it/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a daily lab without a readable age stops the build, and stale now is about this delay only', () => {
  assert.throws(() => renderStaleNow([{ ...review, ageHours: null }], limit), /without a readable age/);
  assert.match(text(renderStaleNow([{ ...review, ageHours: 48.1 }], limit)), /no repair is published yet for this delay/);
});

test('on the real site, both sections stand above the table and stale now names exactly the labs the table calls past the window', () => {
  // Today, whatever is stale; and a far moment, at which every daily lab is.
  for (const [now, some] of [[new Date(Math.max(Date.now(), REPAIR.publishedAt)), false], [new Date('2099-01-01T00:00:00Z'), true]]) {
    const html = withLabHealth(renderLabs('site'), 'site', { now })[HEALTH_PAGE];
    const [stale, repair, table] = ['id="stale"', 'id="repair"', 'id="health"'].map(id => html.indexOf(id));
    assert.ok(stale > 0 && stale < repair && repair < table);
    const named = [...html.slice(stale, repair).matchAll(/<li>.*?>(Lab \d+):/g)].map(m => m[1]).sort();
    const past = [...html.slice(table).matchAll(/<tr>.*?<\/tr>/g)].filter(m => /past the 48h daily window/.test(m[0])).map(m => /Lab \d+/.exec(m[0])[0]).sort();
    if (some) assert.ok(past.length > 0 && /Lab 06 is stale again/.test(text(html)));
    assert.deepEqual(named, past);
    assert.doesNotMatch(html, /undefined|NaN/);
  }
});
