import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendDay, appendDays, byDay, dayProblems } from './append-rogue-runs.mjs';
import { recordHash } from './lab-record.mjs';
import { readRogue, ROGUE_RECORD } from './lab-rogue.mjs';
import { runAnchor, RUNS_PAGE, runsProblems, withLabRuns } from './lab-runs.mjs';
import { renderLabs } from './labs.mjs';

// The lab runner's record PR (WO-04) appends one day of org-runner records to Lab 05's runs[]. The fixtures are the
// exact shape it writes: Lab 05's Mac re-run moved to the two org machine classes, re-hashed, each leg naming the other.
// Every fixture starts from Lab 05's record with only its laptop re-run, whatever org-runner days main already holds.
const committed = JSON.parse(readFileSync('site/data/labs/rogue/record.json', 'utf8'));
const record = { ...committed, runs: committed.runs.filter(r => r.runner === 'laptop') };
const raw = `${JSON.stringify(record, null, 1)}\n`;
const mac = record.runs[0];
// What a Lab 05 day is checked against: the files and state hash the published record cites (the CLI reads them from it).
const cited = { vendoredFiles: committed.vendored.files, stateHash: committed.stateHash };
const IMAGE = `python:3.12-bookworm@sha256:${'cb23ba7f04101d51ce157de82b98b34f9bbd3fa24f9aea5ac8a237a22512382c'}`;
const leg = (runner, machineClass, ranAt, change = {}) => {
  const r = { ...structuredClone(mac), runner, machineClass, image: IMAGE, ranAt, replicatedOn: [], differedOn: [], ...change };
  return { ...r, recordHash: recordHash(r) };
};
const day = (a, b) => {
  const list = a.recordHash === b.recordHash ? 'replicatedOn' : 'differedOn';
  return [{ ...a, [list]: [{ machineClass: b.machineClass, recordHash: b.recordHash }] }, { ...b, [list]: [{ machineClass: a.machineClass, recordHash: a.recordHash }] }];
};
const hosted = leg('github-hosted', 'ubuntu-latest', '2026-10-28T03:00:00Z');
const org = leg('org-hosted', 'org-ci-heavy', '2026-10-28T03:00:40Z');
const refused = (runs, d, re) => assert.ok(dayProblems(runs, d, cited).some(p => re.test(p)), JSON.stringify(dayProblems(runs, d, cited)));
const state = pages => /data-state="([a-z]+)"/.exec(pages['labs/index.html'])[1];
// The published Labs index without its runs (as scripts/lab-runs.test.mjs does); each test re-renders the runs on its
// own record.
const pages = { 'labs/index.html': renderLabs()['labs/index.html'].replace(/<div class="lab-provenance [^]*?<\/div>(?=<ul class="lab-tile-links">)/, '') };
// What the runs reader and Lab 05's pinned-record reader read, copied to a temporary root (as scripts/lab-runs.test.mjs does).
const FILES = ['data/labs/rogue-tile.json', 'data/labs/rogue/record.json', 'data/labs/rogue/record.sha256', 'labs/rogue/index.html', RUNS_PAGE];

function inSite(fn) {
  const root = mkdtempSync(join(tmpdir(), 'rogue-runs-'));
  try {
    for (const file of FILES) { mkdirSync(join(root, file, '..'), { recursive: true }); cpSync(join('site', file), join(root, file)); }
    writeFileSync(join(root, 'data/labs/rogue/record.json'), raw);
    writeFileSync(join(root, 'data/labs/rogue/record.sha256'), `${createHash('sha256').update(raw).digest('hex')}  record.json\n`);
    return fn(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
// The real readers on that root: the pinned Lab 05 record (pin, schema, Lab 05's checks) and the runs reader's card.
const build = root => { readRogue(root); return withLabRuns(pages, root); };

test('the first two-leg day appends after the Mac run, re-pins, and turns the Lab 05 card to "reproduced"', () => {
  inSite(root => {
    const files = day(hosted, org).map((r, i) => { const f = join(root, `leg${i}.json`); writeFileSync(f, `${JSON.stringify(r, null, 1)}\n`); return f; });
    assert.equal(state(build(root)), 'laptop');
    const out = execFileSync('node', ['scripts/append-rogue-runs.mjs', '--root', root, ...files], { encoding: 'utf8' });
    assert.match(out, /appended 2 run\(s\).*runs: 3/);
    const bytes = readFileSync(join(root, 'data/labs/rogue/record.json'));
    assert.equal(readFileSync(join(root, 'data/labs/rogue/record.sha256'), 'utf8'), `${createHash('sha256').update(bytes).digest('hex')}  record.json\n`);
    const runs = JSON.parse(bytes).runs;
    assert.deepEqual(runs[0], mac, 'the Mac run stays runs[0], unchanged');
    const after = build(root);
    assert.equal(state(after), 'reproduced');
    assert.match(after[RUNS_PAGE], /<tr id="run-rogue-org-ci-heavy-20261028030040-/);
    assert.match(after[RUNS_PAGE], /<tr id="run-rogue-ubuntu-latest-20261028030000-/);
  });
});

test('two legs that differ on the day are appended as such, each naming the other in differedOn, and the card says so', () => {
  const other = leg('org-hosted', 'org-ci-heavy', '2026-10-28T03:00:40Z', { result: { ...mac.result, now: '0000000000000000', verdict: 'DIFFERENT' } });
  const d = day(hosted, other);
  assert.deepEqual(dayProblems(record.runs, d, cited), []);
  inSite(root => {
    writeFileSync(join(root, 'data/labs/rogue/record.json'), `${JSON.stringify(appendDay(record, d, cited), null, 1)}\n`);
    const bytes = readFileSync(join(root, 'data/labs/rogue/record.json'));
    writeFileSync(join(root, 'data/labs/rogue/record.sha256'), `${createHash('sha256').update(bytes).digest('hex')}  record.json\n`);
    assert.equal(state(build(root)), 'different');
  });
});

// Lab 05's record with `days` appended one at a time, each through appendDay (the record PR's path), written and pinned
// on a temporary root; returns the rendered pages.
function afterDays(root, days) {
  let r = record;
  for (const d of days) r = appendDay(r, d, cited);
  const bytes = `${JSON.stringify(r, null, 1)}\n`;
  writeFileSync(join(root, 'data/labs/rogue/record.json'), bytes);
  writeFileSync(join(root, 'data/labs/rogue/record.sha256'), `${createHash('sha256').update(bytes).digest('hex')}  record.json\n`);
  return build(root);
}

test('a different hash is sticky for its commit (#128): day 1 differ, day 2 agree on the same commit -> still "different"; a new commit agreeing -> "reproduced"', () => {
  // Day 1's hosted leg printed another hash from the cited files (a leg of other files is refused at append time).
  const otherHash = { result: { ...mac.result, now: '0'.repeat(16), verdict: 'DIFFERENT' } };
  const d1hosted = leg('github-hosted', 'ubuntu-latest', '2026-10-26T12:00:00Z', otherHash);
  const d1org = leg('org-hosted', 'org-ci-heavy', '2026-10-26T12:00:40Z');
  const d2hosted = leg('github-hosted', 'ubuntu-latest', '2026-10-27T18:00:00Z');
  const d2org = leg('org-hosted', 'org-ci-heavy', '2026-10-27T18:00:40Z');
  const day1 = day(d1hosted, d1org), day2 = day(d2hosted, d2org);
  assert.ok(day1.every(r => r.differedOn.length === 1 && !r.replicatedOn.length) && day2.every(r => r.replicatedOn.length === 1 && !r.differedOn.length));
  assert.deepEqual(dayProblems([...record.runs, ...day1], day2, cited), []);
  inSite(root => {
    const html = afterDays(root, [day1, day2])['labs/index.html'];
    assert.equal(/data-state="([a-z]+)"/.exec(html)[1], 'different', 'a later matching day never clears it');
    // Both hashes listed, each with its newest run per class, linked to its row on the runs page.
    assert.ok(html.includes(`record <code>${d2org.recordHash.slice(0, 12)}</code> on `));
    assert.ok(html.includes(`record <code>${d1hosted.recordHash.slice(0, 12)}</code> on <a href="runs/#${runAnchor(d1hosted)}">`));
    assert.ok(html.includes(`<a href="runs/#${runAnchor(d2org)}">`) && html.includes(`<a href="runs/#${runAnchor(d2hosted)}">`));
    assert.doesNotMatch(/<div class="lab-provenance [^]*?<\/div>/.exec(html)[0], /same hash/i);
  });
  // A new commit starts fresh. Its record hash, 237b291c..., is the case that once tripped the feeds' screen (#130).
  const fresh = { commit: { sha: 'd'.repeat(40), mainHead: 'd'.repeat(40), compare: 'identical', onMain: true } };
  const day3 = day(leg('github-hosted', 'ubuntu-latest', '2026-10-28T05:00:00Z', fresh), leg('org-hosted', 'org-ci-heavy', '2026-10-28T05:00:40Z', fresh));
  inSite(root => assert.equal(state(afterDays(root, [day1, day2, day3])), 'reproduced'));
});

test('a single-machine day (the other leg wrote no record) is published as one, and the card says "Single machine"', () => {
  const alone = leg('org-hosted', 'org-ci-heavy', '2026-10-27T13:00:40Z');
  assert.deepEqual(dayProblems(record.runs, [alone], cited), []);
  inSite(root => assert.equal(state(afterDays(root, [[alone]])), 'single'));
});

test('a leg whose own check printed DIFFERENT is a different-hash day, published as one', () => {
  const red = leg('org-hosted', 'org-ci-heavy', '2026-10-28T03:00:40Z', { result: { ...mac.result, now: '0000000000000000', verdict: 'DIFFERENT' } });
  const d = day(hosted, red);
  assert.ok(d.every(r => r.differedOn.length === 1 && !r.replicatedOn.length));
  assert.deepEqual(dayProblems(record.runs, d, cited), []);
  inSite(root => assert.equal(state(afterDays(root, [d])), 'different'));
});

test('a backlog of days lands at once, each day kept separate (siblings within its day only), oldest first', () => {
  const d1 = day(leg('github-hosted', 'ubuntu-latest', '2026-10-25T05:23:00Z'), leg('org-hosted', 'org-ci-heavy', '2026-10-25T05:23:40Z'));
  const d2 = [leg('org-hosted', 'org-ci-heavy', '2026-10-26T05:23:40Z')];
  const d3 = day(leg('github-hosted', 'ubuntu-latest', '2026-10-27T05:23:00Z'), leg('org-hosted', 'org-ci-heavy', '2026-10-27T05:23:40Z'));
  const shuffled = [d3[1], d1[0], d2[0], d3[0], d1[1]];
  assert.deepEqual(byDay(shuffled).map(d => d.map(r => r.ranAt)), [[d1[0].ranAt, d1[1].ranAt], [d2[0].ranAt], [d3[1].ranAt, d3[0].ranAt]]);
  const out = appendDays(record, shuffled, cited);
  assert.equal(out.runs.length, record.runs.length + 5);
  assert.deepEqual(out.runs.slice(1).map(r => r.ranAt.slice(0, 10)), ['2026-10-25', '2026-10-25', '2026-10-26', '2026-10-27', '2026-10-27']);
  inSite(root => {
    const files = shuffled.map((r, i) => { const f = join(root, `b${i}.json`); writeFileSync(f, JSON.stringify(r)); return f; });
    assert.match(execFileSync('node', ['scripts/append-rogue-runs.mjs', '--root', root, ...files], { encoding: 'utf8' }), /appended 5 run\(s\) on 3 day\(s\)/);
    assert.equal(state(build(root)), 'reproduced');
  });
});

test('refused: a day the record already holds (one per lab per day), and a backlog with one bad day writes nothing', () => {
  const once = appendDay(record, day(hosted, org), cited);
  refused(once.runs, [leg('org-hosted', 'org-ci-heavy', '2026-10-28T09:00:40Z')], /already holds org runs of 2026-10-28; one day of a lab is published once/);
  const good = [leg('org-hosted', 'org-ci-heavy', '2026-10-25T05:23:40Z')];
  const bad = [{ ...leg('org-hosted', 'org-ci-heavy', '2026-10-26T05:23:40Z'), recordHash: 'e'.repeat(64) }];
  assert.throws(() => appendDays(record, [...good, ...bad], cited), /2026-10-26: .*recordHash/);
  assert.throws(() => appendDays(record, [], cited), /no record to append/);
  // A leg that names a sibling on another day is refused even when that day is in the same backlog.
  const cross = [{ ...good[0], replicatedOn: [{ machineClass: 'ubuntu-latest', recordHash: good[0].recordHash }] }, leg('github-hosted', 'ubuntu-latest', '2026-10-26T05:23:00Z')];
  assert.throws(() => appendDays(record, cross, cited), /2026-10-25: day\[0\]\/replicatedOn: does not name exactly its same-day siblings/);
});

test('refused: no record, a laptop run, a wrong lab, two commits, one class twice', () => {
  refused(record.runs, [], /one or more records/);
  refused(record.runs, day(hosted, { ...org, runner: 'laptop', machineClass: 'mac' }), /laptop run is not an org runner's/);
  refused(record.runs, day(hosted, { ...org, lab: 'other' }), /is not rogue/);
  refused(record.runs, day(hosted, leg('org-hosted', 'org-ci-heavy', '2026-10-28T03:00:40Z', { commit: { ...mac.commit, sha: 'b'.repeat(40), mainHead: 'b'.repeat(40) } })), /not all of one commit/);
  refused(record.runs, day(hosted, leg('github-hosted', 'ubuntu-latest', '2026-10-28T03:01:00Z')), /two records of one machine class/);
  refused(record.runs, day(hosted, leg('org-hosted', 'org-ci-heavy', '2026-10-25T03:00:40Z')), /did not all run on one UTC day/);
});

test('refused: a leg that does not name exactly its same-day sibling (none, the Mac, itself, the wrong list)', () => {
  const [a, b] = day(hosted, org);
  refused(record.runs, [{ ...a, replicatedOn: [] }, b], /day\[0\]\/replicatedOn: does not name exactly/);
  refused(record.runs, [{ ...a, replicatedOn: [...a.replicatedOn, { machineClass: 'mac', recordHash: mac.recordHash }] }, b], /day\[0\]\/replicatedOn/);
  refused(record.runs, [{ ...a, replicatedOn: [{ machineClass: a.machineClass, recordHash: a.recordHash }] }, b], /day\[0\]\/replicatedOn/);
  refused(record.runs, [{ ...a, replicatedOn: [], differedOn: a.replicatedOn }, b], /day\[0\]\/(replicatedOn|differedOn)/);
});

test('refused: a class that already holds a run at that second, and a record the reader would refuse', () => {
  const once = appendDay(record, day(hosted, org), cited).runs;
  refused(once, day(hosted, org), /already holds a run at 2026-10-28T03:00:00Z/);
  const [a, b] = day(hosted, org);
  refused(record.runs, [{ ...a, recordHash: 'e'.repeat(64) }, b], /recordHash|replicatedOn/);
  refused(record.runs, day(leg('github-hosted', 'ubuntu-latest', '2999-01-01T00:00:00Z'), leg('org-hosted', 'org-ci-heavy', '2999-01-01T00:00:40Z')), /ranAt: after the check/);
});

test('the command line refuses a refused day with exit 1 and writes nothing, and refuses a number not written as an integer', () => {
  inSite(root => {
    const before = readFileSync(join(root, 'data/labs/rogue/record.json'), 'utf8');
    const f = join(root, 'one.json');
    writeFileSync(f, JSON.stringify(hosted));
    // A single leg that claims a sibling it does not have is refused (a single-machine day names no one).
    writeFileSync(f, JSON.stringify({ ...hosted, replicatedOn: [{ machineClass: 'org-ci-heavy', recordHash: hosted.recordHash }] }));
    assert.throws(() => execFileSync('node', ['scripts/append-rogue-runs.mjs', '--root', root, f], { stdio: 'pipe' }), e => e.status === 1 && /does not name exactly its same-day siblings/.test(e.stderr.toString()));
    const [a, b] = day(hosted, org);
    writeFileSync(f, JSON.stringify(a).replace('"breaches":0', '"breaches":0.0'));
    const g = join(root, 'two.json');
    writeFileSync(g, JSON.stringify(b));
    assert.throws(() => execFileSync('node', ['scripts/append-rogue-runs.mjs', '--root', root, f, g], { stdio: 'pipe' }), e => e.status === 1 && /not written as a plain integer/.test(e.stderr.toString()));
    // Two legs days apart that name each other: refused, both files unchanged.
    const pinBefore = readFileSync(join(root, 'data/labs/rogue/record.sha256'), 'utf8');
    const [x, y] = day(hosted, leg('org-hosted', 'org-ci-heavy', '2026-10-25T03:00:40Z'));
    writeFileSync(f, JSON.stringify(x));
    writeFileSync(g, JSON.stringify(y));
    // Grouped by day, each is a single-machine day that names a sibling of ANOTHER day: refused.
    assert.throws(() => execFileSync('node', ['scripts/append-rogue-runs.mjs', '--root', root, f, g], { stdio: 'pipe' }), e => e.status === 1 && /does not name exactly its same-day siblings/.test(e.stderr.toString()));
    assert.equal(readFileSync(join(root, 'data/labs/rogue/record.json'), 'utf8'), before);
    assert.equal(readFileSync(join(root, 'data/labs/rogue/record.sha256'), 'utf8'), pinBefore);
  });
});

// Lab 05's binding: a new day must have checked the files the record cites and reproduced (or not) its state hash.
// Real runs: from 2026-12-01 the org machines checked a newer version of the demo. The first two of those days are
// published (they stay, and stay valid); a later day, 2026-12-03, is the fixture, exactly as its runner wrote it.
const NEWER = 'checked files this record does not cite (a newer version of the demo); not appended';
const newerDay = JSON.parse(readFileSync('scripts/fixtures/lab05-newer-version-day.fixture.json', 'utf8'));
const citedSha = role => committed.vendored.files.find(f => f.role === role).sha256;
const checksCitedFiles = r => ['runner', 'runs'].every(role => r.inputs.filter(x => x.role === role).every(x => x.sha256 === citedSha(role)))
  && committed.stateHash.startsWith(r.result.committed);
const dayOf = (runs, date) => runs.filter(r => r.runner !== 'laptop' && r.ranAt.startsWith(date));
const before = (runs, date) => runs.filter(r => r.ranAt.slice(0, 10) < date);
// A temporary root holding `rec` as Lab 05's record (and its pin) and `records` as leg files; returns [root, files].
function withRecord(rec, records, fn) {
  const root = mkdtempSync(join(tmpdir(), 'rogue-cited-'));
  try {
    mkdirSync(join(root, 'data/labs/rogue'), { recursive: true });
    const bytes = `${JSON.stringify(rec, null, 1)}\n`;
    writeFileSync(join(root, 'data/labs/rogue/record.json'), bytes);
    writeFileSync(join(root, 'data/labs/rogue/record.sha256'), `${createHash('sha256').update(bytes).digest('hex')}  record.json\n`);
    const files = records.map((r, i) => { const f = join(root, `leg${i}.json`); writeFileSync(f, `${JSON.stringify(r, null, 1)}\n`); return f; });
    return fn(root, files);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
// The record PR's own command line: `node scripts/append-rogue-runs.mjs --lab rogue <leg.json> ...`, on that root.
const cli = (root, files) => spawnSync('node', ['scripts/append-rogue-runs.mjs', '--root', root, '--lab', 'rogue', ...files], { encoding: 'utf8' });

test('Lab 05: the record as published still validates, its runs of a newer version of the demo included (only new days are bound)', () => {
  assert.doesNotThrow(() => readRogue('site'));
  assert.deepEqual(runsProblems(committed.runs, { lab: 'rogue', where: ROGUE_RECORD }), []);
  const unbound = committed.runs.filter(r => !checksCitedFiles(r));
  assert.deepEqual(unbound.map(r => r.ranAt.slice(0, 10)).sort(), ['2026-12-01', '2026-12-01', '2026-12-02', '2026-12-02']);
  assert.ok(committed.runs.filter(r => r.runner !== 'laptop').length > unbound.length);
});

test('Lab 05: a published day that checked the cited files (2026-11-30) is accepted, by dayProblems and by the command line', () => {
  const day30 = dayOf(committed.runs, '2026-11-30');
  assert.equal(day30.length, 2);
  assert.ok(day30.every(checksCitedFiles));
  const prior = before(committed.runs, '2026-11-30');
  assert.deepEqual(dayProblems(prior, day30, cited), []);
  withRecord({ ...committed, runs: prior }, day30, (root, files) => {
    const out = cli(root, files);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /appended 2 run\(s\) on 1 day\(s\)/);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'data/labs/rogue/record.json'), 'utf8')).runs.slice(-2), day30);
  });
});

test('Lab 05: a day that checked a newer version of the demo (2026-12-03) is refused, by dayProblems and by the command line', () => {
  assert.deepEqual(newerDay.map(r => r.ranAt.slice(0, 10)), ['2026-12-03', '2026-12-03']);
  assert.ok(newerDay.every(r => !checksCitedFiles(r)));
  // Refused for that reason alone: every other check of the day passes.
  assert.deepEqual(dayProblems(before(committed.runs, '2026-12-03'), newerDay, cited), [`day[0]: ${NEWER}`, `day[1]: ${NEWER}`]);
  assert.deepEqual(dayProblems(record.runs, newerDay, cited), [`day[0]: ${NEWER}`, `day[1]: ${NEWER}`]);
  // The published 2026-12-02 day, offered again as a new day, would be refused the same way.
  assert.deepEqual(dayProblems(before(committed.runs, '2026-12-02'), dayOf(committed.runs, '2026-12-02'), cited), [`day[0]: ${NEWER}`, `day[1]: ${NEWER}`]);
  // The record PR's command line, on the record as published: exit 1, nothing written.
  withRecord(committed, newerDay, (root, files) => {
    const bytes = readFileSync(join(root, 'data/labs/rogue/record.json'), 'utf8');
    const pin = readFileSync(join(root, 'data/labs/rogue/record.sha256'), 'utf8');
    const out = cli(root, files);
    assert.equal(out.status, 1);
    assert.ok(out.stderr.includes(`2026-12-03: day[0]: ${NEWER}`) && out.stderr.includes(`2026-12-03: day[1]: ${NEWER}`), out.stderr);
    assert.equal(readFileSync(join(root, 'data/labs/rogue/record.json'), 'utf8'), bytes);
    assert.equal(readFileSync(join(root, 'data/labs/rogue/record.sha256'), 'utf8'), pin);
  });
  // A backlog of a cited day and that day: nothing is written, the cited day included.
  const prior = before(committed.runs, '2026-11-30');
  withRecord({ ...committed, runs: prior }, [...dayOf(committed.runs, '2026-11-30'), ...newerDay], (root, files) => {
    const bytes = readFileSync(join(root, 'data/labs/rogue/record.json'), 'utf8');
    const out = cli(root, files);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /2026-12-03: day\[0\]: checked files this record does not cite/);
    assert.equal(readFileSync(join(root, 'data/labs/rogue/record.json'), 'utf8'), bytes);
  });
});

test('Lab 05: each half of the binding refuses on its own (other runner, other run record, a committed hash not of this state)', () => {
  const swap = (role, sha) => mac.inputs.map(x => (x.role === role ? { ...x, sha256: sha } : x));
  const other = '8'.repeat(64);
  for (const change of [
    { inputs: swap('runner', other) },
    { inputs: swap('runs', other) },
    { inputs: [...mac.inputs, { role: 'runner', sha256: other }] },
    { inputs: mac.inputs.filter(x => x.role !== 'runs') },
    { result: { ...mac.result, committed: '4049942da5bd7b36', now: '4049942da5bd7b36' } },
    { result: { ...mac.result, committed: 'e41d', now: 'e41d' } },
  ]) refused(record.runs, [leg('org-hosted', 'org-ci-heavy', '2026-10-28T03:00:40Z', change)], /day\[0\]: checked files this record does not cite \(a newer version of the demo\); not appended/);
  assert.deepEqual(dayProblems(record.runs, [org], cited), [], 'the cited files and state hash pass');
});

test('Lab 05: a day without the binding is refused (fail closed), whoever leaves it out', () => {
  const need = /a rogue day is checked against the files and state hash the published record cites: it needs vendoredFiles/;
  const d = day(hosted, org);
  const { runner: _runner, ...noRunner } = Object.fromEntries(committed.vendored.files.map(f => [f.role, f]));
  for (const options of [
    undefined,
    { lab: 'rogue' },
    { lab: 'rogue', stateHash: committed.stateHash },
    { lab: 'rogue', vendoredFiles: committed.vendored.files },
    { lab: 'rogue', vendoredFiles: Object.values(noRunner), stateHash: committed.stateHash },
    { lab: 'rogue', vendoredFiles: [...committed.vendored.files, committed.vendored.files.find(f => f.role === 'runs')], stateHash: committed.stateHash },
    { lab: 'rogue', vendoredFiles: committed.vendored.files, stateHash: '' },
  ]) assert.ok(dayProblems(record.runs, d, options).some(p => need.test(p)), JSON.stringify(options));
  assert.throws(() => appendDays(record, d), need);
  assert.throws(() => appendDay(record, d), need);
  // The command line reads them from the published record: a record that does not cite them refuses, nothing written.
  withRecord({ ...record, vendored: { ...record.vendored, files: [] } }, d, (root, files) => {
    const bytes = readFileSync(join(root, 'data/labs/rogue/record.json'), 'utf8');
    const out = cli(root, files);
    assert.equal(out.status, 1);
    assert.match(out.stderr, need);
    assert.equal(readFileSync(join(root, 'data/labs/rogue/record.json'), 'utf8'), bytes);
  });
});

test('a re-vendor carries the org runs forward (vendor-rogue keeps every run after the laptop\'s)', () => {
  const src = readFileSync('scripts/vendor-rogue.mjs', 'utf8');
  assert.match(src, /runs: \[laptopRun\(source, hashes, reproduction\), \.\.\.orgRuns\(\)\]/);
  assert.match(src, /\.runs\.filter\(r => r\.runner !== 'laptop'\)/);
});
