import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pageLeaks } from './lab-kit.mjs';
import { HEALTH_PAGE, STALE_AFTER_HOURS } from './lab-health.mjs';
import { readRepair, renderRepair, renderStaleNow, REPAIRS_FILE } from './lab-repairs.mjs';
import { diagnose } from './lab-stale-cause.mjs';
import { renderLabs } from './labs.mjs';

const committed = JSON.parse(readFileSync(join('site', REPAIRS_FILE), 'utf8'));
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/ ([,.])/g, '$1');
const now = new Date('2026-12-25T18:00:00Z');
const limit = { now, staleAfterHours: STALE_AFTER_HOURS };
const daily = (experiment, label, latest) => ({ experiment, label, title: 'A question?', cadence: 'daily', page: `labs/${experiment}/index.html`, latest, ageHours: (now - new Date(latest)) / 3600000 });
const review = daily('review', 'Lab 06', '2026-12-24T07:01:54Z'), blind = daily('measured-blind', 'Lab 13', '2026-12-20T06:00:45Z');

// A root with the review record and a changed repair record.
function withRepair(change, check) {
  const root = mkdtempSync(join(tmpdir(), 'lab-repairs-'));
  try {
    const record = 'data/labs/review/record.json';
    mkdirSync(join(root, dirname(record)), { recursive: true });
    cpSync(join('site', record), join(root, record));
    const copy = structuredClone(committed); change(copy.case);
    writeFileSync(join(root, REPAIRS_FILE), JSON.stringify(copy));
    check(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('the repair is told with its real times, in order, with who did it and what is not fixed', () => {
  const html = renderRepair(readRepair('site', STALE_AFTER_HOURS), [review, blind], limit), said = text(html);
  assert.deepEqual([...html.matchAll(/<h3>([^<]+)</g)].map(m => m[1]), ['Found', 'The cause', 'The repair', 'The proof']);
  assert.match(said, /Found 24 Dec, 10:09 UTC/);
  assert.match(said, /The repair came 28 hours after the first report/);
  assert.match(said, /passed the 48-hour limit on 24 Dec, 06:00 UTC/);
  assert.match(said, /waiting for 3 hours/);
  assert.match(said, /Past the limit for 32 hours\. From the first alarm to the repaired site: 28 hours/);
  assert.match(said, /31\.1 hours old at that moment/);
  assert.match(said, /did not start it/);
  assert.match(said, /This was not automatic/);
  assert.match(said, /underlying fault was not fixed yet on 25 Dec 2026/);
  assert.doesNotMatch(said, /fix(es)? (itself|themselves)|repairs? itself/i);
  assert.doesNotMatch(said, /is stale again/);
  assert.deepEqual(pageLeaks(html), []);
});

test('what the page says the script finds is what the script finds on that alarm', () => {
  const read = name => JSON.parse(readFileSync(`scripts/fixtures/2026-12-25-lab-06-waiting/${name}`, 'utf8'));
  const report = read('staleness.json');
  assert.equal(report.now.slice(0, 16), '2026-12-25T13:19');
  assert.match(text(renderRepair(readRepair('site', STALE_AFTER_HOURS), [review, blind], limit)), /alarm of 25 December, 13:19 UTC/);
  assert.deepEqual(Object.fromEntries(diagnose(report, read('pulls.json')).map(f => [f.lab, f.cause])), { review: 'update-waiting', 'measured-blind': null });
});

test('stale now is read from the entries: named when stale, said plainly when none is', () => {
  const html = renderStaleNow([review, blind], limit);
  assert.match(text(html), /1 of 2 daily labs is stale .*Lab 13: A question\? Last published run: 20 Dec, 06:00 UTC, 5\.5 days/);
  assert.doesNotMatch(html, /Lab 06/);
  assert.match(text(renderStaleNow([review], limit)), /No daily lab is stale/);
});

test('when Lab 06 goes stale again the page says so, and a build from before the repair does not tell it', () => {
  const repair = readRepair('site', STALE_AFTER_HOURS);
  assert.match(text(renderRepair(repair, [{ ...review, ageHours: 48.1 }], limit)), /Lab 06 is stale again/);
  assert.equal(renderRepair(repair, [review], { ...limit, now: new Date('2026-12-25T14:00:00Z') }), '');
});

test('a repair record the words no longer fit stops the build', () => {
  const refused = (change, why) => withRepair(change, root => assert.throws(() => readRepair(root, STALE_AFTER_HOURS), why));
  refused(c => { c.startedBy = 'the alarm'; }, /rewrite the words/);
  refused(c => { c.underlyingFixLive = true; }, /rewrite the words/);
  refused(c => { c.newestRunAfter = '2026-12-24T07:01:55Z'; }, /not a run in review's published record/);
  refused(c => { c.updateOfferedAt = '2026-12-24T05:00:00Z'; }, /updateOfferedAt is not after staleFrom/);
  refused(c => { c.firstAlarmAt = '2026-12-24T07:00:00Z'; }, /firstAlarmAt is not after updateOfferedAt/);
  refused(c => { c.publishedAt = '2026-12-26T07:02:00Z'; }, /not current when the site was published/);
  refused(c => { c.mergedAt = '2026-12-32T13:51:56Z'; }, /not a real time/);
  refused(c => { c.update = 'https://github.com/someone/else/pull/1'; }, /not a pull request of this repository/);
  withRepair(() => {}, root => assert.ok(readRepair(root, STALE_AFTER_HOURS)));
});

test('the health page carries both sections above the table', () => {
  const html = renderLabs('site')[HEALTH_PAGE];
  const order = ['id="stale"', 'id="repair"', 'id="health"'].map(id => html.indexOf(id));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], String(order));
});
