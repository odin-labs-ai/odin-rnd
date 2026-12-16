// EXP 026 (planted-fault replay): the records are pinned and chained, and every number the note's tables state is the
// number results.json holds. The plan was registered privately and published after the run; the note must say so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = 'experiments/planted-fault-replay';
const NOTE = 'site/journal/planted-fault-replay-results.html';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const pinOf = name => readFileSync(`${DIR}/${name}.sha256`, 'utf8').trim().split(/\s+/)[0];
const json = name => JSON.parse(readFileSync(`${DIR}/${name}.json`, 'utf8'));
const note = readFileSync(NOTE, 'utf8');
const results = json('results');
const R = results.results;
const count = list => (Array.isArray(list) ? list.length : list.publicEntries.length + list.privateRepositoryEntries);

test('every EXP 026 record matches its pin, and the plan is the one each amendment and the results name', () => {
  const plan = pinOf('preregistration');
  assert.equal(sha256(readFileSync(`${DIR}/preregistration.json`)), plan);
  assert.equal(json('preregistration').experiment.id, 'EXP 026');
  assert.equal(sha256(readFileSync(`${DIR}/results.json`)), pinOf('results'));
  assert.equal(results.preregistrationSha256, plan);
  assert.equal(results.experiment.id, 'EXP 026');
});

test('the amendments run 01 to 13 with no gap, each pinned, dated by the day it was written, and naming the pinned plan', () => {
  const files = readdirSync(DIR).filter(f => /^amendment-\d{2}\.json$/.test(f)).sort();
  assert.deepEqual(files, Array.from({ length: 13 }, (_, i) => `amendment-${String(i + 1).padStart(2, '0')}.json`));
  let last = '';
  for (const file of files) {
    const name = file.slice(0, -'.json'.length);
    const a = json(name);
    assert.equal(sha256(readFileSync(`${DIR}/${file}`)), pinOf(name), `${file} pin`);
    assert.equal(a.experiment, 'EXP 026');
    assert.equal(a.amendment, name.slice(-2));
    assert.equal(a.amends.preregistrationSha256, pinOf('preregistration'), `${file} names the pinned plan`);
    assert.equal(a.date, a.writtenAt.slice(0, 10), `${file} is dated by the day it was written`);
    assert.ok(a.writtenAt > last, `${file} was written after the amendment before it`);
    last = a.writtenAt;
    assert.match(a.privateAmendmentSha256, /^[0-9a-f]{64}$/);
    for (const [id, r] of Object.entries(a.rulings ?? {})) assert.match(r.quoting, /^(verbatim|edited for publication)/, `${file} ${id} says how it is quoted`);
  }
});

test('the finder table in the note states the counts results.json holds', () => {
  const ft = R.finderTable;
  const rows = [['pool', 'Review pool'], ['reader', 'Reader'], ['critic', 'Critic'], ['fix-lane (not in the stage enum)', 'Fix lane'], ['ci-codeql (not in the stage enum)', 'CI code scanning alert']];
  const views = ['S1', 'S2-raw', 'S2-adj', 'S3'];
  assert.deepEqual(Object.keys(ft).sort(), rows.map(r => r[0]).sort());
  const cell = c => (c.applicable ? `${c.caught}/${c.applicable}` : 'n/a');
  for (const [key, label] of rows) {
    const html = `<tr><th scope="row">${label}</th>${views.map(v => `<td>${cell(ft[key][v])}</td>`).join('')}</tr>`;
    assert.ok(note.includes(html), `row ${label}: ${html}`);
  }
  const total = v => Object.values(ft).reduce((t, f) => ({ caught: t.caught + f[v].caught, applicable: t.applicable + f[v].applicable }), { caught: 0, applicable: 0 });
  assert.ok(note.includes(`<tr><th scope="row">All</th>${views.map(v => `<td>${cell(total(v))}</td>`).join('')}</tr>`));
  for (const v of views) assert.equal(Object.values(ft).reduce((n, f) => n + f[v].missing, 0), 0, `${v} has no MISSING cell`);
});

test('the H2 table states each catch rule\'s union, catches, guard and verdict as results.json holds them', () => {
  assert.equal(R.H2.H2, 'INCONCLUSIVE');
  for (const [rule, label] of [['leadBased', 'Blocking findings only'], ['harmonised', 'Every finding']]) {
    const { diagnostics: d, predicates: p, verdict } = R.H2.perCatchRule[rule];
    const yn = b => (b ? 'yes' : 'no');
    const sup = d.supParts.i && d.supParts.ii && d.supParts.iii ? 'hold' : 'fail';
    const html = `<tr><th scope="row">${label}</th><td>${count(d.U)} in ${d.clustersInU.length} clusters</td><td>${['S1', 'S2-adj', 'S3'].map(s => count(d.catches[s])).join(' / ')}</td><td>${d.guardCaught.length} of 2</td><td>${yn(p.LY)}</td><td>${yn(p.DOM)}</td><td>${sup}</td><td>${yn(d.supParts.iv)}</td><td>${verdict}</td></tr>`;
    assert.ok(note.includes(html), `H2 ${rule}: ${html}`);
    assert.equal(d.comparedEntries, 29);
  }
  assert.ok(note.includes('<h3>H2: INCONCLUSIVE (ascertainment)</h3>'));
});

test('the H3 table states each treatment\'s counts and verdict as results.json holds them, and the combined verdict', () => {
  assert.equal(R.H3primary.H3, 'INCONCLUSIVE (REAL-OTHER treatments disagree)');
  for (const [t, label] of [['as-real', 'Counted as real'], ['excluded', 'Left out']]) {
    const b = R.H3primary[t];
    const html = `<tr><th scope="row">${label}</th><td>${b.E}</td><td>${b.POS}</td><td>${b.precisionRaw}</td><td>${b.G}</td><td>${b.row}</td><td>${b.verdict}</td></tr>`;
    assert.ok(note.includes(html), `H3 ${t}: ${html}`);
    assert.equal(b.resolvedRawItems, 641);
    assert.equal(b.predicates.REC, true, `${t}: recall kept`);
  }
  assert.ok(note.includes('<h3>H3: INCONCLUSIVE (the two treatments disagree)</h3>'));
  assert.equal(R.H3allItemsSensitivity['as-real'].verdict, 'REFUTED');
  assert.equal(R.H3allItemsSensitivity.excluded.verdict, 'SUPPORTED');
});

test('the note states the spend, the safety flags and the missing repeats as the record holds them', () => {
  const n = x => x.toLocaleString('en-US');
  assert.ok(note.includes(`The run used ${n(results.spend.attempts)} of ${n(results.spend.attemptCap)} attempts and USD ${results.spend.usd.toFixed(2)} of ${results.spend.usdCap};`));
  assert.equal(results.spend.passes.reduce((t, p) => t + p.attemptsThisPass, 0), results.spend.attempts);
  assert.ok(note.includes(`raised on ${R.safetyFlags.flaggedAttempts} of ${n(R.safetyFlags.attemptsScanned)} attempts`));
  assert.deepEqual(R.missingRepeats, {});
  assert.ok(note.includes('No repeat ended MISSING.'));
});

test('the note, its home row and the feed say the plan was registered privately and published after the run', () => {
  assert.ok(note.includes('<strong>This plan was not published before the run.</strong>'));
  assert.match(note, /REGISTERED PRIVATELY, PUBLISHED AFTER THE RUN/);
  const meta = /<meta name="description" content="([^"]*)"/.exec(note)[1];
  assert.match(meta, /registered privately/);
  assert.doesNotMatch(meta, /\bpre-registered\b/i);
  const home = readFileSync('site/index.html', 'utf8');
  const row = home.slice(home.indexOf('href="journal/planted-fault-replay-results.html"'), home.indexOf('</a>', home.indexOf('href="journal/planted-fault-replay-results.html"')));
  assert.match(row, /Registered privately as hash-frozen files and published after the run/);
  assert.doesNotMatch(row, /pre-registered/i);
  const feed = JSON.parse(readFileSync('site/data/updates.json', 'utf8'));
  const plan = feed.updates.find(u => u.key === 'exp-026-preregistration');
  assert.ok(plan, 'the plan is in the feed');
  assert.match(plan.text, /frozen privately .* published here only with the results, after the run: not a public pre-registration/);
});
