import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appendDays, dayProblems } from './append-rogue-runs.mjs';
import { PINNED_LABS, recordHash, recordProblems } from './lab-record.mjs';
import { ROGUE_CORRECTION, readRogue } from './lab-rogue.mjs';
import { boundToRecord, daySeries, renderDaySeries, renderLabRunsSection, renderProvenance, runsProblems, runState } from './lab-runs.mjs';
import { renderLabs } from './labs.mjs';

// Lab 05 is a pinned lab (scripts/lab-record.mjs PINNED_LABS): its org runner may check the demo at the commit the
// record cites (vendored.commit), not at the demo's moving main, so an org record may name a later main head and say
// "ahead". The runs already published (all "identical") stay valid; a pinned run is still appended only when it checked
// the files and the state hash the record cites. The fixtures are the published record itself.
const record = JSON.parse(readFileSync('site/data/labs/rogue/record.json', 'utf8'));
const published = record.runs.filter(r => r.ranAt < '2026-12-03');
const cited = { vendoredFiles: record.vendored.files, stateHash: record.stateHash };
// The day a pinned run is checked on, given explicitly so the test reads the same on any later day.
const NOW = new Date('2026-12-13T12:00:00Z');
const GOLDEN = '47c9ab93279dae96f8423aabc985beda6492f2e498da82e055d9ba9fa44aacf8';
// A later main head of the demo, one the record already publishes (the 2026-12-02 runs ran at it).
const laterHead = published.find(r => r.ranAt.startsWith('2026-12-02')).commit.sha;
const rehash = r => ({ ...r, recordHash: recordHash(r) });
// Visible text for assertions only (never rendered): drop tags, then any '<' a tag strip could leave behind.
const text = html => html.replace(/<[^>]+>/g, '').replace(/</g, '');

// A real 2026-11-30 day, with only what a pinned runner writes differently: the commit it ran (the cited one), the
// main head it read, the compare, and when it ran. The two legs name each other again.
function pinnedDay(base = published.filter(r => r.ranAt.startsWith('2026-11-30')), change = {}) {
  const legs = base.map((r, i) => rehash({
    ...structuredClone(r),
    commit: { sha: record.vendored.commit, mainHead: laterHead, compare: 'ahead', onMain: true },
    ranAt: `2026-12-13T05:29:${i ? '29' : '15'}Z`,
    replicatedOn: [],
    differedOn: [],
    ...change,
  }));
  return legs.map(r => {
    const other = legs.find(s => s !== r);
    return { ...r, [other.recordHash === r.recordHash ? 'replicatedOn' : 'differedOn']: [{ machineClass: other.machineClass, recordHash: other.recordHash }] };
  });
}

test('Lab 05 is pinned, and every run already in its record still validates (all of them say identical)', () => {
  assert.ok(PINNED_LABS.includes('rogue'));
  assert.equal(record.vendored.commit, 'aa35e6dbf07d5e61d5d836389daa214bd9c5e49a', 'the commit the record cites');
  assert.equal(published.length, 73);
  assert.ok(published.every(r => r.commit.compare === 'identical' && r.commit.sha === r.commit.mainHead));
  for (const [i, run] of record.runs.entries()) assert.deepEqual(recordProblems(run, `runs[${i}]`), [], run.ranAt);
  assert.deepEqual(runsProblems(record.runs, { lab: 'rogue', where: 'record' }), []);
  assert.ok(readRogue(), 'the pinned Lab 05 record reads');
});

test('a pinned run (the cited commit, a later main head, compare ahead) is an honest record v1 on both org runners', () => {
  const day = pinnedDay();
  assert.deepEqual(day.map(r => r.machineClass).sort(), ['org-ci-heavy', 'ubuntu-latest']);
  for (const r of day) {
    assert.deepEqual(r.commit, { sha: 'aa35e6dbf07d5e61d5d836389daa214bd9c5e49a', mainHead: laterHead, compare: 'ahead', onMain: true });
    assert.notEqual(r.commit.mainHead, r.commit.sha);
    assert.deepEqual(recordProblems(r, r.machineClass, NOW), [], r.machineClass);
    // The record hash covers the commit that ran, not the main head: the same as the Mac re-run of that commit.
    assert.equal(r.recordHash, GOLDEN);
  }
  // Pinned is not "anything goes": behind or diverged is still refused, and ahead of itself is no main check.
  for (const compare of ['behind', 'diverged']) {
    const [bad] = pinnedDay(undefined, { commit: { sha: record.vendored.commit, mainHead: laterHead, compare, onMain: false } });
    assert.ok(recordProblems(bad, 'bad', NOW).some(p => /\/commit\/compare: the .* runner runs lab rogue at a pinned commit of main/.test(p)), compare);
  }
  const [self] = pinnedDay(undefined, { commit: { sha: record.vendored.commit, mainHead: record.vendored.commit, compare: 'ahead', onMain: true } });
  assert.ok(recordProblems(self, 'self', NOW).some(p => /\/commit\/compare: does not agree/.test(p)));
});

test('a pinned day is appended to the published record and reads as bound: 2 of 2 reproduced, badge reproduced', () => {
  const day = pinnedDay();
  assert.deepEqual(dayProblems(published, day, { lab: 'rogue', now: NOW, ...cited }), []);
  const out = appendDays({ ...record, runs: published }, day, { lab: 'rogue', now: NOW, ...cited });
  assert.equal(out.runs.length, published.length + 2);
  for (const r of day) assert.equal(boundToRecord(record, r), true, r.machineClass);
  const point = daySeries(out.runs, { record }).find(p => p.day === '2026-12-13');
  assert.deepEqual([point.state, point.values.reproduced, point.uncited], ['same', 2, 0]);
  assert.match(renderDaySeries(out.runs, { record }), /<time datetime="2026-12-13">2026-12-13<\/time>: same hash on both org machines, 2 of 2 reproduced this page's state hash; record <code>47c9ab93279d<\/code>;/);
  // The latest runs are bound again, so the badge is built from them, not "Another version of the demo".
  assert.equal(runState(out.runs, { record }).state, 'reproduced');
  const html = renderProvenance(out.runs, { record, runsHref: '../runs/' });
  assert.match(html, /data-state="reproduced"><strong>Matching record hash on two org machine classes\.<\/strong>/);
  assert.match(html, /commit <code>aa35e6db<\/code>/);
  assert.doesNotMatch(html, /Another version/);
});

test('pinning does not bind: a pinned-looking day that checked a newer version of the demo is still refused', () => {
  const newer = published.filter(r => r.ranAt.startsWith('2026-12-02'));
  assert.equal(newer.length, 2);
  const day = pinnedDay(newer);
  for (const r of day) assert.deepEqual(recordProblems(r, r.machineClass, NOW), [], 'a valid record v1');
  assert.ok(dayProblems(published, day, { lab: 'rogue', now: NOW, ...cited }).some(p => /checked files this record does not cite \(a newer version of the demo\); not appended/.test(p)));
});

const CORRECTION = "Correction, 12 Dec 2026. From 1 Dec to the date of this correction, the daily runs on the org machines checked a newer version of the demo, whose source was rewritten on 30 Nov. They reproduced that version's own state hash, 4049942da5bd7b36, not this page's, e41d9422648239dd. The four runs of 1 and 2 Dec are kept and marked, and are not counted as reproductions; later runs of that version are not published. The last org run of this page's state before 1 Dec was on 30 Nov.";
const count = (haystack, needle) => haystack.split(needle).length - 1;

test('the dated correction is on /labs/rogue/ once, word for word, just before the day series', () => {
  assert.equal(`${ROGUE_CORRECTION.lead} ${ROGUE_CORRECTION.text}`, CORRECTION);
  const pages = renderLabs();
  const page = pages['labs/rogue/index.html'];
  assert.equal(count(text(page), CORRECTION), 1, 'once on the lab page');
  assert.equal(count(page, 'class="lab-correction"'), 1);
  assert.match(page, /<p class="lab-correction" id="correction-2026-12-12"><strong>Correction, <time datetime="2026-12-12">12 Dec 2026<\/time>\.<\/strong> From 1 Dec to the date of this correction, /);
  const at = page.indexOf('class="lab-correction"');
  assert.ok(at > page.indexOf('id="lab-runs"') && at < page.indexOf('id="lab-day-series"'), 'in the runs section, before the day series');
  // A sentence about the runner being pinned is not on the page: it is true only once pinned runs exist.
  assert.doesNotMatch(page, /From 13 Dec/);
  for (const path of ['labs/index.html', 'labs/runs/index.html', 'feed.xml', 'labs/rogue/feed.xml']) assert.equal(count(text(pages[path]), 'Correction, 12 Dec 2026'), 0, path);
});

test('the correction is shown only while the record holds runs it corrects', () => {
  const bound = published.filter(r => boundToRecord(record, r));
  assert.equal(bound.length, 69);
  assert.doesNotMatch(renderLabRunsSection({ runs: bound, record }), /lab-correction/, 'nothing to correct');
  assert.match(renderLabRunsSection({ runs: published, record }), /lab-correction/);
  assert.doesNotMatch(renderLabRunsSection({ runs: published }), /lab-correction/, 'no record, no binding');
});

test('the correction stays once the latest runs are bound again: a pinned day after the runs it corrects', () => {
  const out = appendDays({ ...record, runs: published }, pinnedDay(), { lab: 'rogue', now: NOW, ...cited });
  assert.equal(runState(out.runs, { record }).state, 'reproduced');
  const html = renderLabRunsSection({ runs: out.runs, record });
  assert.equal(count(html, 'class="lab-correction"'), 1);
  assert.ok(html.indexOf('class="lab-correction"') < html.indexOf('id="lab-day-series"'));
  // Its words stay true beside a newer reproduced day: the period it covers is closed, and "30 Nov" is the last org
  // run of this page's state before the correction's date, not the last one ever.
  assert.equal(count(text(html), CORRECTION), 1);
  assert.match(text(html), /2026-12-13: same hash on both org machines, 2 of 2 reproduced this page's state hash/);
  assert.doesNotMatch(text(html), /From 1 Dec the/);
  assert.doesNotMatch(text(html), /(^|\. )The last org run of this page's state was on 30 Nov/);
});
