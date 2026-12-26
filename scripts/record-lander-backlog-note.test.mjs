import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { PREREG_TEXT } from './updates.mjs';

// EXP 023's results note (site/journal/record-lander-backlog-results.html): the four coverage figures it states must
// be exactly the ones the frozen analysis computed, not retyped by hand where they could drift from the record.
const results = JSON.parse(readFileSync('experiments/record-lander-backlog/results.json', 'utf8'));
const note = readFileSync('site/journal/record-lander-backlog-results.html', 'utf8');

test('the note states each lab\'s own coverage, exactly as results.json computed it', () => {
  for (const lab of ['rogue', 'review', 'red-build', 'measured-blind']) {
    // results.json writes a whole coverage as the plain integer 1 (lab-record.mjs's own "plain integer" number
    // rule); the note renders it to one decimal place (1.0) so the column reads consistently against 0.333/0.267.
    const value = results.perLab[lab].coverage;
    const coverage = Number.isInteger(value) ? value.toFixed(1) : String(value);
    const row = note.slice(note.indexOf(`<th scope="row">${lab === 'red-build' ? 'Red-build' : lab === 'measured-blind' ? 'Measured-blind' : lab[0].toUpperCase() + lab.slice(1)}</th>`));
    const cell = row.slice(0, row.indexOf('</tr>'));
    assert.ok(cell.includes(`<td>${coverage}</td>`), `${lab}: coverage ${coverage} is stated verbatim`);
  }
});

test('the note states each lab\'s own days-landed, median and max latency, and its outstanding count, exactly as computed, each in its own column', () => {
  for (const [lab, label] of [['rogue', 'Rogue'], ['review', 'Review'], ['red-build', 'Red-build'], ['measured-blind', 'Measured-blind']]) {
    const row = note.slice(note.indexOf(`<th scope="row">${label}</th>`));
    const cell = row.slice(0, row.indexOf('</tr>'));
    const p = results.perLab[lab];
    // The same one-decimal rule as the coverage test above: a whole coverage (the integer 1) reads 1.0.
    const coverageText = Number.isInteger(p.coverage) ? p.coverage.toFixed(1) : String(p.coverage);
    const cells = [...cell.matchAll(/<td>(.*?)<\/td>/g)].map(m => m[1]);
    assert.deepEqual(cells, [`${p.daysLanded} / ${p.daysInWindow}`, coverageText, `${p.medianLatencyDays} d`, `${p.maxLatencyDays} d`, String(p.stillOutstanding.length), p.verdict], `${lab}: every column holds its own computed value`);
  }
});

test('the headline states red-build\'s and measured-blind\'s own days-landed and coverage figures next to that lab\'s name, exactly as computed (catches "12 of 30", "110 of 30" and the two labs\' figures swapped)', () => {
  const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headline = note.slice(note.indexOf('<p id="result">'), note.indexOf('</p>', note.indexOf('<p id="result">')));
  for (const lab of ['red-build', 'measured-blind']) {
    const p = results.perLab[lab];
    // "days" is stated once (red-build's own clause) and elided for measured-blind's, which follows in the same
    // sentence, so it is optional here rather than assumed present for both. The lab's own name must come right before
    // its figures, and neither number may run on into a longer one.
    assert.match(headline, new RegExp(`\\b${esc(lab)}(?: landed)? (?<![\\d.])${esc(p.daysLanded)} of ${esc(p.daysInWindow)}(?![\\d.])\\s*(?:days\\s+)?\\(coverage ${esc(p.coverage)}\\)`), lab);
  }
});

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const humanDate = iso => { const d = new Date(iso); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const humanTime = iso => { const d = new Date(iso); return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`; };

test('the note states the window and capture time exactly as frozen (derived from results.json, not retyped), and the zero anomaly count', () => {
  const from = new Date(results.window.from), to = new Date(results.window.to);
  const windowText = `${from.getUTCDate()} ${MONTHS[from.getUTCMonth()]}–${humanDate(results.window.to)}`;
  assert.ok(from.getUTCFullYear() === to.getUTCFullYear(), 'this format assumes one calendar year; revisit if the window ever spans two');
  assert.match(note, new RegExp(windowText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(note, new RegExp(`${humanDate(results.capturedAt)} ${humanTime(results.capturedAt)} UTC`));
  assert.equal(results.anomalies.length, 0);
  assert.match(note, /Zero anomalies/);
});

test('the published results copy is byte-identical to the frozen record, and the pre-registration it names matches its own pin', () => {
  const published = readFileSync('site/data/record-lander-backlog/results.json');
  const frozen = readFileSync('experiments/record-lander-backlog/results.json');
  assert.ok(published.equals(frozen));
  // results.json has no pin of its own; what ties it to the frozen plan is the pre-registration hash it records.
  const preregBytes = readFileSync('experiments/record-lander-backlog/preregistration.json');
  const preregPin = readFileSync('experiments/record-lander-backlog/preregistration.sha256', 'utf8').trim().split(/\s+/)[0];
  assert.equal(preregPin, createHash('sha256').update(preregBytes).digest('hex'));
  assert.equal(results.preregistrationSha256, preregPin);
});

test('the note links all four corrective records (amendment 01, errata 01-03)', () => {
  for (const file of ['amendment-01.json', 'erratum-01.json', 'erratum-02.json', 'erratum-03.json']) {
    assert.ok(note.includes(`experiments/record-lander-backlog/${file}`), `links ${file}`);
  }
});

test('the headline describes the two separate uncovered stretches erratum 03 records, not one chain back to the window start', () => {
  const headline = note.slice(note.indexOf('<p id="result">'), note.indexOf('</p>', note.indexOf('<p id="result">')));
  assert.doesNotMatch(headline, /stretching back to the start of the window/);
  // A listed day (YYYYMMDD) as the headline writes it: "29 Oct".
  const shortDay = d => `${Number(d.slice(6))} ${MONTHS[Number(d.slice(4, 6)) - 1]}`;
  const trailingTexts = new Set();
  for (const lab of ['red-build', 'measured-blind']) {
    const days = results.perLab[lab].stillOutstanding.map(d => d.day);
    // The listed days split into an early block and a trailing gap that starts the day after the lab's last landing.
    const breakAt = days.map((d, i) => i > 0 && Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`) - Date.parse(`${days[i - 1].slice(0, 4)}-${days[i - 1].slice(4, 6)}-${days[i - 1].slice(6)}`) > 86400000).reduce((at, isBreak, i) => (isBreak ? [...at, i] : at), []);
    assert.equal(breakAt.length, 1, `${lab}: exactly one break, so exactly two stretches`);
    const early = days.slice(0, breakAt[0]), trailing = days.slice(breakAt[0]);
    assert.ok(headline.includes(`${shortDay(early[0])}–${shortDay(early.at(-1))} for ${lab}`), `${lab}: early stretch ${shortDay(early[0])}–${shortDay(early.at(-1))}`);
    trailingTexts.add(`trailing gap from ${shortDay(trailing[0])} (listed through ${shortDay(trailing.at(-1))}`);
  }
  // The headline states the trailing gap once, for both labs, so both labs must have the same one.
  assert.equal(trailingTexts.size, 1, 'both labs share one trailing gap');
  assert.ok(headline.includes([...trailingTexts][0]), [...trailingTexts][0]);
});

test('the precedence sentence cites erratum 02 alone (amendment 01 only lists the precedence as unchanged)', () => {
  const para = note.slice(note.lastIndexOf('<p>', note.indexOf('this precedence explicitly')), note.indexOf('this precedence explicitly'));
  assert.ok(para.includes('erratum-02.json'));
  assert.ok(!para.includes('amendment-01.json'));
});

test('the note names every field the capture holds, the pull-request number included', () => {
  const capture = JSON.parse(readFileSync('experiments/record-lander-backlog/capture/records-prs.json', 'utf8'));
  assert.deepEqual(Object.keys(capture).sort(), ['fetchedAt', 'pullRequests']);
  for (const row of capture.pullRequests) assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'headRefName', 'mergedAt', 'number', 'state']);
  assert.ok(note.includes('(its number, head ref, state, creation time and merge time), plus the capture\'s own fetch time, and nothing else.'));
  assert.ok(note.includes('a pull-request number, a branch name, a state, and two timestamps.'));
});

const feed = JSON.parse(readFileSync('site/data/updates.json', 'utf8'));

test('the EXP 023 pre-registration update does not claim the plan was published before the capture, only that a pull request published it about eleven minutes after', () => {
  const entry = feed.updates.find(u => u.key === 'exp-023-preregistration');
  assert.ok(entry, 'the feed lists the EXP 023 pre-registration');
  assert.doesNotMatch(entry.text, /published before any counted run/);
  assert.match(entry.text, /committed before the counted capture was fetched, and published in a pull request opened about eleven minutes after it/);
  // published after the counted capture, so not Pre-registered as How we test defines the word
  assert.equal(entry.kind, 'Registered privately');
});

// What this repository can verify on its own about when EXP 023's plan was fixed: the plan commit (named by the
// frozen records), the capture's own fetch time, and the opening of the public pull request that published the plan.
// When a branch was first pushed is not in the committed capture or the pull request, so no surface may state it.
test('no EXP 023 surface claims when the plan\'s branch was pushed to, or reached, this repository', () => {
  const noArrival = /\bpush(?:ed|es|ing)?\b|first reached|reached this repository|reached GitHub|\barriv/i;
  // Only EXP 023's own items on the two rendered pages, so an unrelated record's wording cannot trip this.
  const exp023Items = html => [...html.matchAll(/<li class="update-item"[\s\S]*?<\/li>/g)].map(m => m[0]).filter(li => li.includes('· EXP 023<'));
  const home = readFileSync('site/index.html', 'utf8');
  const page = readFileSync('site/updates/index.html', 'utf8');
  const journalRow = home.slice(home.indexOf('<a class="journal-row" href="journal/record-lander-backlog-results.html">'));
  const pageItems = exp023Items(page);
  assert.ok(pageItems.some(li => li.includes('committed before the counted capture was fetched')), 'the updates page renders the EXP 023 pre-registration line');
  const surfaces = { note, homeJournalRow: journalRow.slice(0, journalRow.indexOf('</a>')), ...Object.fromEntries(exp023Items(home).map((li, i) => [`home item ${i}`, li])), ...Object.fromEntries(pageItems.map((li, i) => [`updates page item ${i}`, li])), ...Object.fromEntries(feed.updates.filter(u => u.experiment === 'EXP 023').map(u => [u.key, u.text])) };
  for (const [key, text] of PREREG_TEXT) surfaces[`PREREG_TEXT ${key}`] = text;
  for (const [where, text] of Object.entries(surfaces)) assert.doesNotMatch(text, noArrival, where);
});

test('the note states the plan commit, the capture fetch and the publishing pull request\'s opening, in that order, with the fetch time taken from the capture itself', () => {
  const capture = JSON.parse(readFileSync('experiments/record-lander-backlog/capture/records-prs.json', 'utf8'));
  assert.equal(results.capturedAt, capture.fetchedAt, 'results.json and the capture agree on the fetch time');
  const fixedInAdvance = note.slice(note.indexOf('<h2>What was fixed in advance</h2>'), note.indexOf('</p>', note.indexOf('<h2>What was fixed in advance</h2>')));
  const iso = '(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z)';
  const committed = new RegExp(`committed \\(<code>([0-9a-f]{7,40})</code>, ${iso}\\)`).exec(fixedInAdvance);
  const fetched = new RegExp(`fetched \\(${iso}\\)`).exec(fixedInAdvance);
  const opened = /the pull request that opened at (\d{2}:\d{2}:\d{2})Z, about eleven minutes after the capture\./.exec(fixedInAdvance);
  // Neither the plan commit's time nor the publishing pull request's creation time is held in this repository's data
  // (the capture holds only records/<lab>-* pull requests, and a CI checkout is too shallow to hold the freeze commit),
  // so both are pinned here as the observed values: the freeze commit's committer time, and the public pull request's
  // createdAt. Only the fetch time is read from the capture below.
  assert.equal(committed?.[2], '2026-11-28T09:02:43Z', 'the freeze commit\'s own committer time');
  assert.equal(opened?.[1], '09:17:11', 'the publishing pull request\'s own creation time');
  assert.ok(committed, 'the note states the plan commit and its time');
  assert.ok(fetched, 'the note states the capture fetch time');
  assert.ok(opened, 'the note states when the publishing pull request opened');
  assert.ok(committed.index < fetched.index && fetched.index < opened.index, 'commit, fetch, pull request: stated in that order');

  // The commit is the freeze commit the frozen records themselves name.
  const freeze = /freeze commit ([0-9a-f]{7,40})/.exec(readFileSync('experiments/record-lander-backlog/erratum-01.json', 'utf8'));
  assert.equal(committed[1], 'b2e0c448', 'the note names the freeze commit by its observed abbreviation, exactly');
  assert.ok(freeze && committed[1].startsWith(freeze[1]), `the note's commit ${committed[1]} is the frozen records' freeze commit ${freeze && freeze[1]}`);
  // In a full checkout the commit must resolve and its committer time must be the one stated; only a shallow CI
  // checkout (which does not hold the commit) may skip this, and it says so by being shallow.
  const git = args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  // The probe must answer exactly 'true' or 'false'; a git error or any other answer fails the test (never a skip).
  const shallowAnswer = git(['rev-parse', '--is-shallow-repository']);
  assert.ok(shallowAnswer === 'true' || shallowAnswer === 'false', `git rev-parse --is-shallow-repository answered ${JSON.stringify(shallowAnswer)}`);
  if (shallowAnswer === 'false') {
    const commitTime = git(['log', '-1', '--format=%cI', `${committed[1]}^{commit}`]);
    assert.equal(new Date(commitTime).toISOString(), new Date(committed[2]).toISOString(), 'the stated commit time is git\'s own');
  }

  // The fetch time is the capture's, not retyped.
  assert.equal(fetched[1], capture.fetchedAt);
  const fetchedAt = Date.parse(capture.fetchedAt);
  const committedAt = Date.parse(committed[2]);
  const openedAt = Date.parse(`${capture.fetchedAt.slice(0, 10)}T${opened[1]}Z`);
  assert.ok(committedAt < fetchedAt, 'the plan was committed before the capture was fetched');
  assert.ok(fetchedAt < openedAt, 'the publishing pull request opened after the capture was fetched');
  const mins = (openedAt - fetchedAt) / 60000;
  assert.ok(mins >= 10.5 && mins < 11.5, `the pull request opened ${mins.toFixed(2)} min after the capture, which is not "about eleven minutes"`);
});

test('the EXP 023 erratum 02 update says what that erratum\'s own record says changed in results.json', () => {
  const entry = feed.updates.find(u => u.key === 'exp-023-erratum-02');
  assert.ok(entry, 'the feed lists EXP 023 erratum 02');
  // Its own parent record: every counted number unchanged, but the preregistrationSha256 line did change.
  assert.doesNotMatch(entry.text, /leave results\.json unchanged/);
  assert.ok(entry.text.includes('every counted number'));
  assert.ok(entry.text.includes('preregistrationSha256'));
});

test('no EXP 023 summary says rogue and review land every day (coverage counts days a merged pull request names, not days with a merge)', () => {
  const home = readFileSync('site/index.html', 'utf8');
  const page = readFileSync('site/updates/index.html', 'utf8');
  const description = /<meta name="description" content="([^"]*)"/.exec(note)[1];
  const row = home.slice(home.indexOf('<a class="journal-row" href="journal/record-lander-backlog-results.html">'));
  const surfaces = { description, journalRow: row.slice(0, row.indexOf('</a>')), page, ...Object.fromEntries(feed.updates.filter(u => u.experiment === 'EXP 023').map(u => [u.key, u.text])) };
  for (const [where, text] of Object.entries(surfaces)) assert.doesNotMatch(text, /land every day/, where);
  assert.ok(description.includes('Rogue and review cover all 30 in-window days (coverage 1.0) and are current.'));
  assert.ok(surfaces.journalRow.includes('Rogue and review cover all 30 in-window days (coverage 1.0) and are current.'));
});

test('the note says where its "landed on main" rests, since the capture itself holds no base branch', () => {
  const capture = JSON.parse(readFileSync('experiments/record-lander-backlog/capture/records-prs.json', 'utf8'));
  assert.ok(capture.pullRequests.every(row => !('baseRefName' in row)), 'the frozen capture holds no base branch');
  assert.ok(note.includes('landed on main'));
  assert.ok(note.includes('The capture has no base-branch field; <a href="https://github.com/odin-labs-ai/odin-rnd/blob/main/experiments/record-lander-backlog/erratum-02.json">erratum 02</a> (correction 7) records a separate read-only check that every one of the ' + capture.pullRequests.length + ' captured pull requests targets main.'));
});
