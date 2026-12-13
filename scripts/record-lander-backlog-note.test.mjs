import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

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

test('the EXP 023 pre-registration update does not claim the plan was published before the capture, and its "about eleven minutes" is the note\'s own stated time', () => {
  const entry = feed.updates.find(u => u.key === 'exp-023-preregistration');
  assert.ok(entry, 'the feed lists the EXP 023 pre-registration');
  assert.doesNotMatch(entry.text, /published before any counted run/);
  assert.match(entry.text, /committed before the counted capture was fetched, but the branch carrying that commit reached this repository only about eleven minutes after it/);
  // The note states only what was observed: the branch's first push (the repository's public activity record, a
  // branch_creation event) and the pull request's own createdAt. It no longer claims when the commit reached GitHub.
  assert.ok(!note.includes('the commit reached GitHub itself'));
  const fixedInAdvance = note.slice(note.indexOf('<h2>What was fixed in advance</h2>'), note.indexOf('</p>', note.indexOf('<h2>What was fixed in advance</h2>')));
  assert.match(fixedInAdvance, /and the pull request that published it opened at 09:17:11Z\./);
  const pushed = /the branch carrying that commit was first pushed to this repository at (\d{2}:\d{2}:\d{2})Z/.exec(fixedInAdvance);
  assert.ok(pushed, 'the note states when the branch first reached this repository');
  const arrival = Date.parse(`${results.capturedAt.slice(0, 10)}T${pushed[1]}Z`);
  const mins = (arrival - Date.parse(results.capturedAt)) / 60000;
  assert.ok(mins >= 10.5 && mins < 11.5, `the branch arrived ${mins.toFixed(2)} min after the capture, which is not "about eleven minutes"`);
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
