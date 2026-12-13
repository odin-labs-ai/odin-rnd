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

test('the note states each lab\'s own days-landed, median and max latency, and its outstanding count, exactly as computed', () => {
  for (const [lab, label] of [['rogue', 'Rogue'], ['review', 'Review'], ['red-build', 'Red-build'], ['measured-blind', 'Measured-blind']]) {
    const row = note.slice(note.indexOf(`<th scope="row">${label}</th>`));
    const cell = row.slice(0, row.indexOf('</tr>'));
    const p = results.perLab[lab];
    assert.ok(cell.includes(`<td>${p.daysLanded} / ${p.daysInWindow}</td>`), `${lab}: ${p.daysLanded} / ${p.daysInWindow} days landed`);
    assert.ok(cell.includes(`${p.medianLatencyDays} d`), `${lab}: median ${p.medianLatencyDays} d`);
    assert.ok(cell.includes(`${p.maxLatencyDays} d`), `${lab}: max ${p.maxLatencyDays} d`);
    assert.ok(cell.includes(`<td>${p.stillOutstanding.length}</td>`), `${lab}: ${p.stillOutstanding.length} still outstanding`);
    assert.ok(cell.includes(`>${p.verdict}<`), `${lab}: verdict ${p.verdict}`);
  }
});

test('the headline states red-build\'s and measured-blind\'s own days-landed and coverage figures, exactly as computed (discriminating: catches a "10 of 30" retyped as "12 of 30")', () => {
  const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const lab of ['red-build', 'measured-blind']) {
    const p = results.perLab[lab];
    // "days" is stated once (red-build's own clause) and elided for measured-blind's, which follows in the same
    // sentence, so it is optional here rather than assumed present for both.
    assert.match(note, new RegExp(`${esc(p.daysLanded)}\\s+of\\s+${esc(p.daysInWindow)}\\s*(?:days\\s+)?\\(coverage\\s+${esc(p.coverage)}\\)`));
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

test('the published site/data copy is byte-identical to the frozen experiment record and matches its pin', () => {
  const published = readFileSync('site/data/record-lander-backlog/results.json');
  const frozen = readFileSync('experiments/record-lander-backlog/results.json');
  assert.ok(published.equals(frozen));
  const preregBytes = readFileSync('experiments/record-lander-backlog/preregistration.json');
  const preregPin = readFileSync('experiments/record-lander-backlog/preregistration.sha256', 'utf8');
  assert.equal(preregPin.trim().split(/\s+/)[0], createHash('sha256').update(preregBytes).digest('hex'));
});

test('the note links all four corrective records (amendment 01, errata 01-03)', () => {
  for (const file of ['amendment-01.json', 'erratum-01.json', 'erratum-02.json', 'erratum-03.json']) {
    assert.ok(note.includes(`experiments/record-lander-backlog/${file}`), `links ${file}`);
  }
});

test('the headline describes the two separate uncovered stretches erratum 03 records, not one chain back to the window start', () => {
  const headline = note.slice(note.indexOf('<p id="result">'), note.indexOf('</p>', note.indexOf('<p id="result">')));
  assert.doesNotMatch(headline, /stretching back to the start of the window/);
  for (const lab of ['red-build', 'measured-blind']) {
    const days = results.perLab[lab].stillOutstanding.map(d => d.day);
    // The listed days split into an early block and a trailing gap that starts the day after the lab's last landing.
    const breaks = days.filter((d, i) => i > 0 && Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`) - Date.parse(`${days[i - 1].slice(0, 4)}-${days[i - 1].slice(4, 6)}-${days[i - 1].slice(6)}`) > 86400000);
    assert.deepEqual(breaks, ['20261114'], `${lab}: one break, at the start of the trailing gap`);
    assert.equal(days.at(-1), '20261124', `${lab}: the listed gap stops at 24 Nov`);
  }
  assert.match(headline, /29 Oct–3 Nov for red-build/);
  assert.match(headline, /29 Oct–5 Nov for measured-blind/);
  assert.match(headline, /trailing gap from 14 Nov \(listed through 24 Nov/);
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

test('the EXP 023 pre-registration update does not claim the plan was published before the capture', () => {
  const feed = JSON.parse(readFileSync('site/data/updates.json', 'utf8'));
  const entry = feed.updates.find(u => u.key === 'exp-023-preregistration');
  assert.ok(entry, 'the feed lists the EXP 023 pre-registration');
  assert.doesNotMatch(entry.text, /published before any counted run/);
  assert.match(entry.text, /committed before the counted capture was fetched, but reached GitHub only about eleven minutes after it/);
  const captured = Date.parse(results.capturedAt);
  assert.ok(Date.parse('2026-11-28T09:17:11Z') - captured > 10 * 60 * 1000, 'the plan reached GitHub more than ten minutes after the capture');
});
