import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { feedProblems, renderFeeds, runEntryId, SITE_URL } from './lab-feeds.mjs';
import { renderLatestRuns } from './lab-latest.mjs';
import { recordHash } from './lab-record.mjs';
import { readRogue } from './lab-rogue.mjs';
import { BADGES, boundToRecord, daySeries, readLabRuns, renderDaySeries, renderProvenance, renderRuns, runAnchor, runsProblems, runState, UNCITED_RUN } from './lab-runs.mjs';
import { renderLabs } from './labs.mjs';

// Lab 05's org runs are bound to what its record cites (scripts/lab-runs.mjs boundToRecord): the runner and run-record
// inputs are the vendored files of those roles, and the state hash each run compared against is the record's. From
// 2026-12-01 the org machines checked a newer version of the demo: those runs stay in the record and stay valid, and
// every reader labels them and never counts them as reproductions. The fixtures are the published record itself, cut
// at 2026-12-02 so later days cannot change what these tests read.
const record = JSON.parse(readFileSync('site/data/labs/rogue/record.json', 'utf8'));
const history = record.runs.filter(r => r.ranAt < '2026-12-03');
const NEW_RUNNER = '8d730b5334870c9e0c62f5b9503d0f9d4d33faba66600297d8cdd7b104996d57';
const NEW_RUNS = 'eb706fef8187d87a31b7aed5168d53b879b930d175da4813bf42b6243467ab48';
const uncited = history.filter(r => r.ranAt >= '2026-12-01');
const tile = JSON.parse(readFileSync('site/data/labs/rogue-tile.json', 'utf8'));
const lab = { tile, href: 'data/labs/rogue/record.json', runs: history, page: 'labs/rogue/index.html', record };
const rehash = r => ({ ...r, recordHash: recordHash(r) });
const day = (base, ranAt) => {
  const a = rehash({ ...structuredClone(base), runner: 'github-hosted', machineClass: 'ubuntu-latest', ranAt, replicatedOn: [], differedOn: [] });
  const b = rehash({ ...structuredClone(base), runner: 'org-hosted', machineClass: 'org-ci-heavy', ranAt: ranAt.replace(/:00Z$/, ':40Z'), replicatedOn: [], differedOn: [] });
  return [{ ...a, replicatedOn: [{ machineClass: b.machineClass, recordHash: b.recordHash }] }, { ...b, replicatedOn: [{ machineClass: a.machineClass, recordHash: a.recordHash }] }];
};
const badge = html => /<p class="lab-badge" data-state="([a-z]+)"><strong>([^<]+)<\/strong>/.exec(html).slice(1);
const text = html => html.replace(/<[^>]+>/g, '');

test('the runs on main: every run to 2026-11-30 is bound; the four of 2026-12-01 and 2026-12-02 are not', () => {
  const bound = history.filter(r => boundToRecord(record, r));
  assert.equal(history.length, 73);
  assert.equal(bound.length, 69);
  assert.ok(bound.every(r => r.ranAt < '2026-12-01'), 'the last bound run is on 2026-11-30');
  assert.deepEqual(uncited.map(r => `${r.ranAt.slice(0, 10)} ${r.machineClass}`).sort(), ['2026-12-01 org-ci-heavy', '2026-12-01 ubuntu-latest', '2026-12-02 org-ci-heavy', '2026-12-02 ubuntu-latest']);
  for (const r of uncited) {
    assert.equal(boundToRecord(record, r), false, r.ranAt);
    assert.deepEqual(r.inputs.map(i => i.sha256), [NEW_RUNNER, NEW_RUNS], 'they checked other files than the record cites');
    assert.ok(!record.stateHash.startsWith(r.result.committed), 'and compared against another state hash');
    assert.equal(r.result.verdict, 'SAME', 'each printed SAME: it reproduced its own version, not this record');
  }
});

test('the binding needs both inputs AND the state hash; a missing field is not bound; other labs are not bound here', () => {
  const good = history.find(r => r.ranAt.startsWith('2026-11-30'));
  assert.equal(boundToRecord(record, good), true);
  const inputs = (runner, runs) => ({ ...good, inputs: [{ role: 'runner', sha256: runner }, { role: 'runs', sha256: runs }] });
  assert.equal(boundToRecord(record, inputs(NEW_RUNNER, good.inputs[1].sha256)), false, 'the runner differs');
  assert.equal(boundToRecord(record, inputs(good.inputs[0].sha256, NEW_RUNS)), false, 'the run record differs');
  assert.equal(boundToRecord(record, { ...good, result: { ...good.result, committed: '4049942da5bd7b36' } }), false, 'the same files, another state hash');
  assert.equal(boundToRecord(record, { ...good, result: { ...good.result, committed: '' } }), false, 'an empty prefix is no binding');
  assert.equal(boundToRecord(record, { ...good, inputs: [good.inputs[0]] }), false, 'the run-record input is missing');
  assert.equal(boundToRecord({ ...record, vendored: { ...record.vendored, files: [] } }, good), false, 'the record cites no files');
  assert.equal(boundToRecord({ ...record, stateHash: undefined }, good), false, 'the record holds no state hash');
  assert.equal(boundToRecord(record, { ...uncited[0], lab: 'review' }), true, 'Lab 06 and the recounts bind at append time, not here');
});

test('nothing turns red: the 2026-12-01 and 2026-12-02 runs stay valid in every whole-record check', () => {
  assert.deepEqual(runsProblems(history, { lab: 'rogue', where: 'fixture' }), []);
  assert.deepEqual(runsProblems(record.runs, { lab: 'rogue', where: 'fixture' }), []);
  assert.ok(readRogue(), 'the pinned Lab 05 record reads, with its runs');
  assert.ok(readLabRuns().find(l => l.tile.experiment === 'rogue').record, 'the runs reader carries the record it bound to');
  const pages = renderLabs();
  for (const path of ['labs/index.html', 'labs/rogue/index.html', 'labs/runs/index.html', 'feed.xml', 'labs/rogue/feed.xml']) assert.ok(pages[path], path);
});

test('the day series: a bound 2026-11-30 still reads 2 of 2 reproduced; 2026-12-01 and 2026-12-02 read 0 of 2 and say why', () => {
  const points = daySeries(history, { record });
  const at = d => points.find(p => p.day === d);
  assert.deepEqual([at('2026-11-30').state, at('2026-11-30').values.reproduced, at('2026-11-30').uncited], ['same', 2, 0]);
  for (const d of ['2026-12-01', '2026-12-02']) assert.deepEqual([at(d).state, at(d).values.reproduced, at(d).uncited], ['uncited', 0, 2], d);
  assert.equal(points.filter(p => p.state === 'uncited').length, 2, 'no bound day is marked');
  // Without the record (a fixture of runs alone) nothing is bound to anything, as before.
  assert.equal(daySeries(history).find(p => p.day === '2026-12-01').values.reproduced, 2);
  const html = renderDaySeries(history, { record });
  assert.match(html, /<li data-state="same"><time datetime="2026-11-30">2026-11-30<\/time>: same hash on both org machines, 2 of 2 reproduced this page's state hash; record /);
  for (const d of ['2026-12-01', '2026-12-02']) assert.match(html, new RegExp(`<li data-state="uncited"><time datetime="${d}">${d}</time>: both org machines checked a newer version of the demo than this page cites; 0 of 2 reproduced this page's state hash; record `), d);
  assert.match(html, /<p>One point per day the record holds org runs for: how many org machines reproduced this page's state hash\./);
  assert.doesNotMatch(html, /reproduced the committed/);
});

test('the day line counts the machines it had: one uncited run reads "the one org machine … 0 of 1"; a mixed day counts only the bound run', () => {
  const one = renderDaySeries([...history.filter(r => r.ranAt < '2026-12-01'), uncited.find(r => r.ranAt.startsWith('2026-12-01'))], { record });
  assert.match(one, /<time datetime="2026-12-01">2026-12-01<\/time>: the one org machine checked a newer version of the demo than this page cites; 0 of 1 reproduced this page's state hash;/);
  const cited = history.find(r => r.ranAt.startsWith('2026-11-30') && r.machineClass === 'ubuntu-latest');
  const [hosted] = day(cited, '2026-12-03T05:30:00Z');
  const [, other] = day(uncited[0], '2026-12-03T05:30:00Z');
  const point = daySeries([...history, hosted, other], { record }).find(p => p.day === '2026-12-03');
  assert.deepEqual([point.state, point.values.reproduced, point.uncited], ['different', 1, 1]);
  assert.match(renderDaySeries([...history, hosted, other], { record }), /2026-12-03<\/time>: a different hash, 1 of 2 reproduced this page's state hash; 1 of 2 checked a newer version of the demo than this page cites;/);
});

test('the badge: built from the latest bound runs; when the latest runs are uncited it says so, never "Matching record hash"', () => {
  const html = renderProvenance(history, { record, runsHref: '../runs/' });
  assert.deepEqual(badge(html), ['uncited', `${BADGES.uncited}.`]);
  assert.equal(BADGES.uncited, 'Another version of the demo');
  assert.doesNotMatch(html, new RegExp(BADGES.reproduced));
  const lastCited = history.filter(r => boundToRecord(record, r)).at(-1);
  assert.equal(text(html).match(/Another version[^]*?(?=This checks)/)[0], `${BADGES.uncited}. The latest runs checked a newer version of the demo than the lab's record cites, so they are not counted as reproducing its state hash. The latest run of the version the record cites was on 30 Nov 2026, commit ${lastCited.commit.sha.slice(0, 8)}. The same record hash on org-ci-heavy, ubuntu-latest.`);
  assert.equal(runState(history, { record }).cited.state, 'reproduced', 'the state of the latest bound group');
  // A record with no bound run says that, and nothing else.
  assert.match(text(renderProvenance(uncited, { record })), /The record holds no run of the version it cites\./);
  // A later bound day turns the badge back, from the bound runs only.
  const next = day(lastCited, '2026-12-13T05:30:00Z');
  assert.deepEqual(badge(renderProvenance([...history, ...next], { record })), ['reproduced', `${BADGES.reproduced}.`]);
  // Without the record, as before: the latest group, unbound.
  assert.equal(runState(history).state, 'reproduced');
});

test('the badge: uncited latest runs of one commit that print different hashes read "Different hash", not "Another version"', () => {
  const [a, b] = day(uncited[0], '2026-12-13T05:30:00Z');
  const other = rehash({ ...b, result: { ...b.result, breaches: 1 } });
  assert.notEqual(other.recordHash, a.recordHash);
  assert.equal(other.commit.sha, a.commit.sha, 'one commit');
  assert.deepEqual([boundToRecord(record, a), boundToRecord(record, other)], [false, false], 'neither run is bound');
  const runs = [...history, a, other];
  assert.equal(runState(runs, { record }).state, 'different');
  const html = renderProvenance(runs, { record, runsHref: '../runs/' });
  assert.deepEqual(badge(html), ['different', `${BADGES.different}.`]);
  assert.doesNotMatch(html, new RegExp(BADGES.uncited));
});

test('the runs page rows, the feeds and the latest-runs window label the uncited runs, and only them', () => {
  const rows = renderRuns([lab]);
  for (const r of history) {
    const row = new RegExp(`<tr id="${runAnchor(r)}">(.*?)</tr>`).exec(rows)[1];
    assert.equal(row.includes(`SAME, 0 breaches; ${UNCITED_RUN}`), !boundToRecord(record, r), r.ranAt);
  }
  assert.match(rows, new RegExp(`A row marked as ${UNCITED_RUN} checked files its lab's record does not cite`));
  assert.doesNotMatch(rows, /org machine|daily/i);
  assert.equal(UNCITED_RUN, 'a run of another version of the demo');
  const feeds = renderFeeds([lab], [], { anchor: runAnchor, cited: (l, run) => boundToRecord(l.record, run) });
  for (const path of ['feed.xml', 'labs/rogue/feed.xml']) {
    const xml = feeds[path];
    assert.deepEqual(feedProblems(xml, { self: `${SITE_URL}${path}` }), [], path);
    const entries = Object.fromEntries([...xml.matchAll(/<entry><id>([^<]+)<\/id>(.*?)<\/entry>/g)].map(m => [m[1], m[2]]));
    for (const r of history) {
      const body = entries[runEntryId(r)];
      assert.ok(body, `${path}: the entry id of ${r.ranAt} does not move`);
      assert.equal(body.includes(`<title>Lab 05: ${UNCITED_RUN}, on ${r.machineClass}`), !boundToRecord(record, r), `${path} ${r.ranAt}`);
      assert.equal(body.includes('not counted as a reproduction'), !boundToRecord(record, r), `${path} ${r.ranAt}`);
    }
    assert.doesNotMatch(xml, /org machine|daily/i);
  }
  const latest = renderLatestRuns([lab], { now: new Date('2026-12-12T00:00:00Z') });
  assert.match(latest, new RegExp(`This is ${UNCITED_RUN}: the files it checked are not the ones its lab's record cites, so it is not counted as a reproduction\\.`));
  const bound = renderLatestRuns([{ ...lab, runs: history.filter(r => boundToRecord(record, r)) }], { now: new Date('2026-12-12T00:00:00Z') });
  assert.doesNotMatch(bound, /another version/);
});

test('the published pages carry the labels: Lab 05\'s day list, its runs rows and both feeds', () => {
  const pages = renderLabs();
  const page = pages['labs/rogue/index.html'];
  assert.match(page, /<time datetime="2026-12-01">2026-12-01<\/time>: both org machines checked a newer version of the demo than this page cites; 0 of 2 reproduced this page's state hash;/);
  assert.match(page, /<time datetime="2026-11-30">2026-11-30<\/time>: same hash on both org machines, 2 of 2 reproduced this page's state hash;/);
  for (const r of uncited) {
    // Each row is read only up to its own closing tag, so a label in a later row cannot stand in for it.
    const row = new RegExp(`<tr id="${runAnchor(r)}">(.*?)</tr>`).exec(pages['labs/runs/index.html']);
    assert.ok(row, `${r.ranAt}: its row is on the runs page`);
    assert.ok(row[1].includes(`; ${UNCITED_RUN}</td>`), r.ranAt);
    for (const path of ['feed.xml', 'labs/rogue/feed.xml']) assert.ok(pages[path].includes(`<id>${runEntryId(r)}</id><title>Lab 05: ${UNCITED_RUN}, on ${r.machineClass}`), `${path} ${r.ranAt}`);
  }
  // The card and the lab page show the badge the runs reader gives with the record.
  const rogue = readLabRuns().find(l => l.tile.experiment === 'rogue');
  const { state } = runState(rogue.runs, { record: rogue.record });
  assert.ok(page.includes(`data-state="${state}"><strong>${BADGES[state]}.</strong>`));
  const index = pages['labs/index.html'];
  const card = index.slice(index.indexOf('aria-labelledby="lab-tile-rogue">'), index.indexOf('</article>', index.indexOf('aria-labelledby="lab-tile-rogue">')));
  assert.deepEqual(badge(card), [state, `${BADGES[state]}.`]);
  if (state === 'uncited') assert.doesNotMatch(card, new RegExp(BADGES.reproduced));
});
