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

test('the note states each lab\'s own median and max latency, and its outstanding count, exactly as computed', () => {
  for (const [lab, label] of [['rogue', 'Rogue'], ['review', 'Review'], ['red-build', 'Red-build'], ['measured-blind', 'Measured-blind']]) {
    const row = note.slice(note.indexOf(`<th scope="row">${label}</th>`));
    const cell = row.slice(0, row.indexOf('</tr>'));
    const p = results.perLab[lab];
    assert.ok(cell.includes(`${p.medianLatencyDays} d`), `${lab}: median ${p.medianLatencyDays} d`);
    assert.ok(cell.includes(`${p.maxLatencyDays} d`), `${lab}: max ${p.maxLatencyDays} d`);
    assert.ok(cell.includes(`<td>${p.stillOutstanding.length}</td>`), `${lab}: ${p.stillOutstanding.length} still outstanding`);
    assert.ok(cell.includes(`>${p.verdict}<`), `${lab}: verdict ${p.verdict}`);
  }
});

test('the note states the window and capture time exactly as frozen, and the zero anomaly count', () => {
  assert.match(note, /29 Oct–28 Nov 2026/);
  assert.match(note, /28 Nov 2026 09:06:04 UTC/);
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

test('the "Observation after the window" paragraph is separate and carries no number from results.json', () => {
  const marker = '<h2>Observation after the window</h2>';
  assert.ok(note.includes(marker));
  const section = note.slice(note.indexOf(marker), note.indexOf('<h2>Evidence'));
  // Only the distinctive multi-digit decimals (coverage/latency figures with more than one significant digit):
  // a bare "1" (rogue/review's coverage) would false-positive on incidental digits elsewhere in the paragraph
  // (dates, commit shas, PR numbers) and is not the risk this test guards against.
  for (const lab of ['rogue', 'review', 'red-build', 'measured-blind']) {
    const n = results.perLab[lab];
    for (const figure of [n.medianLatencyDays, n.maxLatencyDays]) assert.doesNotMatch(section, new RegExp(String(figure).replace('.', '\\.')));
    if (n.coverage < 1) assert.doesNotMatch(section, new RegExp(String(n.coverage).replace('.', '\\.')));
  }
});
