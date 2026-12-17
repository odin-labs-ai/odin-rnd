// EXP 026 (planted-fault replay): the records are pinned and chained, and every number the note's tables state is the
// number results.json holds. The plan was registered privately and published after the run; the note must say so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { KIND_ORDER, PREREG_KIND } from './updates.mjs';
import { KINDS } from './rnd-weekly.mjs';
import { STAGE_LABELS } from '../site/assets/find.mjs';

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

test('each amendment row states the time its record was written and whether it opened the gate', () => {
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  for (let n = 1; n <= 13; n++) {
    const id = String(n).padStart(2, '0');
    const a = json(`amendment-${id}`);
    const [, month, day, hhmm] = /^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(a.writtenAt);
    const row = `<tr><td><a href="../data/planted-fault-replay/amendment-${id}.json">${id}</a></td><td>${Number(day)} ${MONTHS[Number(month) - 1]} ${hhmm}</td><td>${a.go ? 'GO' : 'NO-GO'}</td>`;
    assert.ok(note.includes(row), `amendment ${id}: ${row}`);
  }
});

test('every USD and attempt figure in the note is the record\'s, and the record explains its rounding and its quota refusals', () => {
  const s = results.spend;
  const n = x => x.toLocaleString('en-US');
  const usd = [...note.matchAll(/USD (\d+\.\d{2})/g)].map(m => m[1]);
  assert.ok(usd.length >= 3, 'the note states the total spend in its text, its spend chart and its footer');
  for (const v of usd) assert.equal(v, s.usd.toFixed(2));
  assert.equal(Math.round(s.usdUnrounded * 100) / 100, s.usd, 'usd is the unrounded total rounded to the cent');
  const passSum = s.passes.reduce((t, p) => t + p.usdThisPass, 0);
  assert.ok(Math.abs(passSum - s.usdPassSum) < 1e-9, 'usdPassSum is the sum of the per-pass values');
  assert.ok(Math.abs(passSum - s.usdUnrounded) <= 0.005 * s.passes.length, 'the per-pass values differ from the total only by rounding');
  assert.ok(note.includes(`sum to ${s.usdPassSum.toFixed(2)}; the total is the unrounded run total, ${s.usdUnrounded}, rounded.`));
  const refused = s.quotaRefusals.stage + s.quotaRefusals.rater;
  assert.equal(s.attempts - refused, s.attemptsWithoutQuotaRefusals);
  assert.ok(note.includes(`A further ${s.quotaRefusalsOutsideTheCount} quota refusals, retries of one rater batch under ruling R-O, are recorded apart and are in neither count.`));
  assert.equal(s.attemptsWithoutQuotaRefusals, results.window.stageCalls + results.window.raterBatches + 8, 'the rest are calls, batches and 8 label-less rater re-runs');
  assert.ok(note.includes(`The attempt count includes ${refused} quota refusals (${s.quotaRefusals.stage} stage and ${s.quotaRefusals.rater} rater attempts) that rulings R-M and R-P say are not attempts; without them the run made ${n(s.attemptsWithoutQuotaRefusals)},`));
  assert.ok(note.includes(`after ${n(results.window.stageCalls)} stage calls`) && note.includes(`and ${n(results.window.raterBatches)} rater batches`));
  assert.ok(note.includes('<h3>First: which stage caught what, by original finder</h3>'));
  assert.doesNotMatch(note, /in the order the plan fixed/, 'the page does not follow the plan\'s results order, so it does not claim to');
});

test('the prose numbers around the tables are the record\'s', () => {
  const p = R.H3primary;
  const frac = f => { const [a, b] = f.split('/').map(Number); return a / b; };
  const [num, den] = p['as-real'].precisionRaw.split('/');
  assert.ok(note.includes(`raw precision is already ${num} of ${den} and adjudication adds about ${frac(p['as-real'].G).toFixed(2)} (${p['as-real'].G})`));
  assert.ok(note.includes(`adjudication adds about ${frac(p.excluded.G).toFixed(2)} (${p.excluded.G}), over the bar, but only four of six eligible components gain`));
  assert.equal(p.excluded.POS, 4);
  assert.equal(p.excluded.E, 6);
  const s = R.H3allItemsSensitivity;
  assert.ok(note.includes(`also disagrees with itself (${s['as-real'].verdict} counting them as real, ${s.excluded.verdict} leaving them out); there ${s['as-real'].resolvedRawItems} findings were resolved and ${s['as-real'].resolvedRawItems - Number(s['as-real'].precisionRaw.split('/')[1])} of them called too vague, so its raw precision is over ${s['as-real'].precisionRaw.split('/')[1]}.`));
  assert.ok(note.includes(`${p['as-real'].resolvedRawItems} resolved raw findings. One of them both H3 raters called too vague to judge, which counts as neither real nor wrong, so raw precision is over ${den}.</caption>`));
  assert.equal(p['as-real'].resolvedRawItems - Number(den), 1);
  const d = R.H2.perCatchRule.harmonised.diagnostics;
  assert.ok(note.includes(`of ${d.comparedEntries} compared faults the union of catches is ${count(d.U)}`));
  const ft = R.finderTable;
  const all = v => Object.values(ft).reduce((t, f) => t + f[v].applicable, 0);
  const plan = json('preregistration');
  const nonPool = Object.entries(plan.corpus.defectsByOriginalFinder).filter(([k]) => k !== 'pool').reduce((t, [, v]) => t + v, 0);
  const nonPoolApplicable = Object.entries(ft).filter(([k]) => k !== 'pool').reduce((t, [, f]) => t + f.S1.applicable, 0);
  assert.equal(nonPool, 8);
  assert.equal(all('S1'), plan.corpus.entries.defects - 1, 'the table counts every fault but the one no stage can reach');
  assert.ok(note.includes(`that is why the table counts ${all('S1')} faults, and ${nonPoolApplicable} that the pool did not find first.`));
  assert.ok(note.includes(`S3, which sees only the description, caught ${Object.values(ft).reduce((t, f) => t + f.S3.caught, 0)} of ${all('S3')} applicable faults.`));
  assert.ok(note.includes(`so the AI stages reviewed ${plan.corpus.entries.controls - 1} controls on ${plan.corpus.subjects.total - 1} subjects.`));
  assert.match(results.window.subjects, new RegExp(`^the ${plan.corpus.subjects.total - 1} subjects left after D1`));
  assert.doesNotMatch(note, /Three blind raters labelled every finding/);
  assert.ok(note.includes('R1 and R2 rated all 562 batches of findings, and R3 rated 534 of them'));
  assert.match(json('amendment-13').outage, /R1 562 and R2 562 completed, R3 105 completed and 429 refused/);
  const budget = plan.budget.plannedCalls;
  const rows = Object.entries(budget).filter(([k]) => !['total', 'canaries'].includes(k)).map(([, v]) => Number(/= (\d+)$/.exec(v)[1]));
  assert.equal(rows.reduce((t, v) => t + v, 0), 3318);
  assert.match(budget.canaries, /^about 10$/);
  assert.match(budget.total, /^about 3328\b/);
  assert.ok(note.includes('about 3,328 is its stage and rater rows (3,318) plus about 10 canary calls'));
});

test('the amendments section says which rulings changed which calls count', () => {
  assert.ok(note.includes('never change a hypothesis, decision rule, threshold, prompt, corpus, drop order or cap. Rulings R-M to R-Q are the exception: after outputs existed, they changed which calls count under the frozen completion rule'));
  for (const [file, ids] of [['amendment-12', ['R-M', 'R-N', 'R-O']], ['amendment-13', ['R-P', 'R-Q']]]) {
    for (const id of ids) assert.ok(json(file).rulings[id], `${file} holds ${id}`);
  }
});

test('nothing calls EXP 026 pre-registered: its plan has its own feed kind, page label and Find stage', () => {
  assert.doesNotMatch(note, /pre-registered treatments/);
  assert.ok(note.includes('the two treatments the private plan fixed'));
  assert.equal(PREREG_KIND.get('EXP 026'), 'Registered privately');
  assert.ok(KIND_ORDER.includes('Registered privately') && KINDS.includes('Registered privately'));
  assert.equal(STAGE_LABELS['registered-privately'], 'Registered privately');
  assert.match(readFileSync('scripts/site-index.mjs', 'utf8'), /'Registered privately': 'registered-privately'/);
  const feed = JSON.parse(readFileSync('site/data/updates.json', 'utf8'));
  const plan = feed.updates.find(u => u.key === 'exp-026-preregistration');
  assert.equal(plan.kind, 'Registered privately');
  for (const u of feed.updates.filter(e => e.experiment === 'EXP 026')) assert.notEqual(u.kind, 'Pre-registered', u.key);
  for (const page of ['site/index.html', 'site/updates/index.html']) {
    const html = readFileSync(page, 'utf8');
    assert.doesNotMatch(html, /PRE-REGISTERED · EXP 026/, `${page} files EXP 026 as pre-registered`);
  }
  assert.match(readFileSync('site/updates/index.html', 'utf8'), /REGISTERED PRIVATELY · EXP 026/);
  const why = JSON.parse(readFileSync('site/data/note-openings.json', 'utf8')).notes?.['journal/planted-fault-replay-results.html']?.why
    ?? JSON.stringify(JSON.parse(readFileSync('site/data/note-openings.json', 'utf8')));
  assert.doesNotMatch(why, /crashes or reads its own files; ours had to rule on each of these during the run/);
});
