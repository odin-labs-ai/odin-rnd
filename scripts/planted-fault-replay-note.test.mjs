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
// noteHas(s): the note contains s, and where s starts or ends with a digit, letter or . / - _, the note's neighbouring
// character is not one of those and not a digit group (",000"), so "is 26" never matches "is 260" and "of 41" never "of 410".
const TOKEN = /[A-Za-z0-9_./-]/;
// plain(x): an approximation of the text a reader sees (not an HTML renderer): HTML entities decoded, and no-break or thin spaces kept as one digit-group mark
// (U+202F) so "38&#8239;000" or "38&nbsp;000" still reads as one number; other whitespace runs become one space.
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', thinsp: '\u2009' };
// Tags: a tag whose full name is in BLOCK_TAGS (the note's block and table tags) becomes a space (a browser breaks text
// there); every other tag, known or not, is removed with nothing in its place, so text separated only by tags is joined
// ("38,<span>000</span>" and "0.<ins>50</ins>" read as one number). An entity not in NAMED becomes a digit-group mark, so
// an unknown spacing entity can never separate a number from its continuation.
// Tag names are compared in full (never by prefix): <p-cost> is not <p>.
const BLOCK_TAGS = new Set(['article', 'caption', 'div', 'h2', 'h3', 'li', 'p', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']);
// HTML whitespace is exactly TAB, LF, FF, CR and SPACE (U+00A0 and other Unicode spaces are NOT tag separators).
const tagName = t => (/^<\/?[\t\n\f\r ]*([^\t\n\f\r />]+)/.exec(t)?.[1] ?? '').toLowerCase();
function plain(x) {
  return String(x)
    .replace(/<[^>]*>/g, t => (BLOCK_TAGS.has(tagName(t)) ? ' ' : ''))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => NAMED[n.toLowerCase()] ?? '\u202f')
    .replace(/[\u00a0\u2007\u2009\u202f]/g, '\u202f')
    .replace(/[ \t\r\n]+/g, ' ');
}
function within(text, s) {
  text = plain(text); s = plain(s);
  for (let i = text.indexOf(s); i >= 0; i = text.indexOf(s, i + 1)) {
    const before = text.slice(Math.max(0, i - 2), i), after = text.slice(i + s.length, i + s.length + 2);
    // a letter, digit or _ next to s continues it; so does . / - or a digit-group separator joined to one
    if (TOKEN.test(s[0]) && (/[A-Za-z0-9_]$/.test(before) || /[A-Za-z0-9][./,'\u202f-]$/.test(before))) continue;
    if (TOKEN.test(s[s.length - 1]) && (/^[A-Za-z0-9_]/.test(after) || /^[./,'\u202f-][A-Za-z0-9]/.test(after))) continue;
    // s ends in a number followed by punctuation ("38,"): a digit straight after it would make "38,000"
    if (/\d[,.'\u202f]$/.test(s) && /^\d/.test(after)) continue;
    if (/^[,.'\u202f]\d/.test(s) && /\d$/.test(before)) continue;
    return true;
  }
  return false;
}
const noteHas = s => within(note, s);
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
    assert.ok(noteHas(html), `row ${label}: ${html}`);
  }
  const total = v => Object.values(ft).reduce((t, f) => ({ caught: t.caught + f[v].caught, applicable: t.applicable + f[v].applicable }), { caught: 0, applicable: 0 });
  assert.ok(noteHas(`<tr><th scope="row">All</th>${views.map(v => `<td>${cell(total(v))}</td>`).join('')}</tr>`));
  for (const v of views) assert.equal(Object.values(ft).reduce((n, f) => n + f[v].missing, 0), 0, `${v} has no MISSING cell`);
});

test('the H2 table states each catch rule\'s union, catches, guard and verdict as results.json holds them', () => {
  assert.equal(R.H2.H2, 'INCONCLUSIVE');
  for (const [rule, label] of [['leadBased', 'Blocking findings only'], ['harmonised', 'Every finding']]) {
    const { diagnostics: d, predicates: p, verdict } = R.H2.perCatchRule[rule];
    const yn = b => (b ? 'yes' : 'no');
    const sup = d.supParts.i && d.supParts.ii && d.supParts.iii ? 'hold' : 'fail';
    const html = `<tr><th scope="row">${label}</th><td>${count(d.U)} in ${d.clustersInU.length} clusters</td><td>${['S1', 'S2-adj', 'S3'].map(s => count(d.catches[s])).join(' / ')}</td><td>${d.guardCaught.length} of 2</td><td>${yn(p.LY)}</td><td>${yn(p.DOM)}</td><td>${sup}</td><td>${yn(d.supParts.iv)}</td><td>${verdict}</td></tr>`;
    assert.ok(noteHas(html), `H2 ${rule}: ${html}`);
    assert.equal(d.comparedEntries, 29);
  }
  assert.ok(noteHas('<h3>H2: INCONCLUSIVE (ascertainment)</h3>'));
});

test('the H3 table states each treatment\'s counts and verdict as results.json holds them, and the combined verdict', () => {
  assert.equal(R.H3primary.H3, 'INCONCLUSIVE (REAL-OTHER treatments disagree)');
  for (const [t, label] of [['as-real', 'Counted as real'], ['excluded', 'Left out']]) {
    const b = R.H3primary[t];
    const html = `<tr><th scope="row">${label}</th><td>${b.E}</td><td>${b.POS}</td><td>${b.precisionRaw}</td><td>${b.G}</td><td>${b.row}</td><td>${b.verdict}</td></tr>`;
    assert.ok(noteHas(html), `H3 ${t}: ${html}`);
    assert.equal(b.resolvedRawItems, 641);
    assert.equal(b.predicates.REC, true, `${t}: recall kept`);
  }
  assert.ok(noteHas('<h3>H3: INCONCLUSIVE (the two treatments disagree)</h3>'));
  assert.equal(R.H3allItemsSensitivity['as-real'].verdict, 'REFUTED');
  assert.equal(R.H3allItemsSensitivity.excluded.verdict, 'SUPPORTED');
});

test('the note states the spend, the safety flags and the missing repeats as the record holds them', () => {
  const n = x => x.toLocaleString('en-US');
  // the runner's cap-check sentence holds a USD amount: it is compared, whole block, by checkUsdBlocks
  assert.equal(results.spend.passes.reduce((t, p) => t + p.attemptsThisPass, 0), results.spend.attempts);
  assert.ok(noteHas(`raised on ${R.safetyFlags.flaggedAttempts} of the ${n(R.safetyFlags.attemptsScanned)} stage and rater attempts it scanned`));
  assert.deepEqual(R.missingRepeats, {});
  assert.ok(noteHas('No repeat ended MISSING.'));
});

test('the note, its home row and the feed say the plan was registered privately and published after the run', () => {
  assert.ok(noteHas('<strong>This plan was not published before the run.</strong>'));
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

test('every block of the note that mentions USD is, as whole visible text, the text built from the records, and the record explains its rounding and its quota refusals', () => {
  const s = results.spend;
  const n = x => x.toLocaleString('en-US');
  // no USD amount is token-matched: each block holding USD is compared whole, by exact string equality (checkUsdBlocks)
  assert.doesNotThrow(() => checkUsdBlocks(note));
  assert.equal(usdBlocks(articleOf(note)).length, expectedUsdBlocks().length);
  assert.equal(Math.round(s.usdUnrounded * 100) / 100, s.usd, 'usd is the unrounded total rounded to the cent');
  const passSum = s.passes.reduce((t, p) => t + p.usdThisPass, 0);
  assert.ok(Math.abs(passSum - s.usdPassSum) < 1e-9, 'usdPassSum is the sum of the per-pass values');
  assert.ok(Math.abs(passSum - s.usdUnrounded) <= 0.005 * s.passes.length, 'the per-pass values differ from the total only by rounding');
  const refused = s.quotaRefusals.stage + s.quotaRefusals.rater;
  assert.equal(s.attempts - refused, s.attemptsWithoutQuotaRefusals);
  assert.ok(noteHas(`A further ${s.quotaRefusalsOutsideTheCount} quota refusals, retries of one rater batch under ruling R-O, are recorded apart and are in neither count.`));
  assert.equal(s.attemptsWithoutQuotaRefusals, results.window.stageCalls + results.window.raterBatches + 8, 'the rest are calls, batches and 8 label-less rater re-runs');
  assert.ok(noteHas(`The attempt count includes ${refused} quota refusals (${s.quotaRefusals.stage} stage and ${s.quotaRefusals.rater} rater attempts) that rulings R-M and R-P say are not attempts; without them the run made ${n(s.attemptsWithoutQuotaRefusals)},`));
  assert.ok(noteHas(`after ${n(results.window.stageCalls)} stage calls`) && noteHas(`and ${n(results.window.raterBatches)} rater batches`));
  assert.ok(noteHas('<h3>First: which stage caught what, by original finder</h3>'));
  assert.doesNotMatch(note, /in the order the plan fixed/, 'the page does not follow the plan\'s results order, so it does not claim to');
});

test('the prose numbers around the tables are the record\'s', () => {
  const p = R.H3primary;
  const frac = f => { const [a, b] = f.split('/').map(Number); return a / b; };
  const [num, den] = p['as-real'].precisionRaw.split('/');
  assert.ok(noteHas(`raw precision is already ${num} of ${den} and adjudication adds about ${frac(p['as-real'].G).toFixed(2)} (${p['as-real'].G})`));
  assert.ok(noteHas(`adjudication adds about ${frac(p.excluded.G).toFixed(2)} (${p.excluded.G}), over the bar, but only four of six eligible components gain`));
  assert.equal(p.excluded.POS, 4);
  assert.equal(p.excluded.E, 6);
  const s = R.H3allItemsSensitivity;
  assert.ok(noteHas(`also disagrees with itself (${s['as-real'].verdict} counting them as real, ${s.excluded.verdict} leaving them out); there ${s['as-real'].resolvedRawItems} findings were resolved and ${s['as-real'].resolvedRawItems - Number(s['as-real'].precisionRaw.split('/')[1])} of them called too vague, so its raw precision is over ${s['as-real'].precisionRaw.split('/')[1]}.`));
  assert.ok(noteHas(`${p['as-real'].resolvedRawItems} resolved raw findings. One of them both H3 raters called too vague to judge, which counts as neither real nor wrong, so raw precision is over ${den}.</caption>`));
  assert.equal(p['as-real'].resolvedRawItems - Number(den), 1);
  const d = R.H2.perCatchRule.harmonised.diagnostics;
  const ft = R.finderTable;
  const all = v => Object.values(ft).reduce((t, f) => t + f[v].applicable, 0);
  const plan = json('preregistration');
  const nonPool = Object.entries(plan.corpus.defectsByOriginalFinder).filter(([k]) => k !== 'pool').reduce((t, [, v]) => t + v, 0);
  const nonPoolApplicable = Object.entries(ft).filter(([k]) => k !== 'pool').reduce((t, [, f]) => t + f.S1.applicable, 0);
  assert.equal(nonPool, 8);
  assert.equal(all('S1'), plan.corpus.entries.defects - 1, 'the table counts every fault but the one no stage can reach');
  assert.ok(noteHas(`that is why the table counts ${all('S1')} faults, and ${nonPoolApplicable} that the pool did not find first.`));
  assert.ok(noteHas(`S3, which sees only the title and description, caught ${Object.values(ft).reduce((t, f) => t + f.S3.caught, 0)} of ${all('S3')} applicable faults.`));
  assert.ok(noteHas(`so the AI stages reviewed ${plan.corpus.entries.controls - 1} controls on ${plan.corpus.subjects.total - 1} subjects.`));
  assert.match(results.window.subjects, new RegExp(`^the ${plan.corpus.subjects.total - 1} subjects left after D1`));
  assert.doesNotMatch(note, /Three blind raters labelled every finding/);
  assert.ok(noteHas('R1 and R2 rated all 562 batches of findings, and R3 rated 534 of them'));
  assert.match(json('amendment-13').outage, /R1 562 and R2 562 completed, R3 105 completed and 429 refused/);
  const budget = plan.budget.plannedCalls;
  const rows = Object.entries(budget).filter(([k]) => !['total', 'canaries'].includes(k)).map(([, v]) => Number(/= (\d+)$/.exec(v)[1]));
  assert.equal(rows.reduce((t, v) => t + v, 0), 3318);
  assert.match(budget.canaries, /^about 10$/);
  assert.match(budget.total, /^about 3328\b/);
  assert.ok(noteHas('about 3,328 is its stage and rater rows (3,318) plus about 10 canary calls'));
});

test('the amendments section says which rulings changed which calls count', () => {
  assert.ok(noteHas('never change a hypothesis, decision rule, threshold, prompt, corpus, drop order or cap. Rulings R-M to R-Q are the exception: after outputs existed, they changed which calls count under the frozen completion rule'));
  for (const [file, ids] of [['amendment-12', ['R-M', 'R-N', 'R-O']], ['amendment-13', ['R-P', 'R-Q']]]) {
    for (const id of ids) assert.ok(json(file).rulings[id], `${file} holds ${id}`);
  }
});

test('nothing calls EXP 026 pre-registered: its plan has its own feed kind, page label and Find stage', () => {
  assert.doesNotMatch(note, /pre-registered treatments/);
  assert.ok(noteHas('the two treatments the private plan fixed'));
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

test('the corrections: no record still says the amendments changed no rule, and each correction quotes what it replaced', () => {
  const NONE = 'Every amendment implements or executes the frozen rules; none changes';
  const plan = json('preregistration');
  for (let n = 1; n <= 13; n++) {
    const a = json(`amendment-${String(n).padStart(2, '0')}`);
    assert.ok(!a.publicEdition.includes(NONE), `amendment ${n}: publicEdition`);
    assert.match(a.publicEdition, /Two change the frozen completion rule: rulings R-M, R-N and R-O \(amendment 12\) and R-P and R-Q \(amendment 13\)/);
    const fields = a.corrections.entries.map(e => e.field);
    assert.ok(fields.includes('publicEdition'));
    assert.ok(a.corrections.entries.find(e => e.field === 'publicEdition').before.includes(NONE), 'the correction quotes the old sentence');
    for (const e of a.corrections.entries) assert.match(e.date, /^2026-12-1[789]$/);
  }
  const a12 = json('amendment-12');
  assert.doesNotMatch(a12.why, /change no prompt, order, rule or threshold/);
  assert.match(a12.why, /change the frozen completion rule/);
  assert.match(a12.corrections.entries.find(e => e.field === 'why').before, /They change no prompt, order, rule or threshold/);
  assert.doesNotMatch(json('amendment-04').changes.join(' '), /no amendment can change a frozen rule/);
  assert.doesNotMatch(plan.completion.note, /did not foresee \(a call directory with no engine started, a failed engine preflight, and a quota refusal\)/);
  assert.match(plan.completion.note, /the frozen rule names a refusal as a failed attempt/);
  assert.doesNotMatch(plan.experiment.summary, /three blind raters label every finding/);
  assert.match(plan.roles.stages.ratersAnnotation, /R1 and R2 each rated 562 batches and R3 534/);
  assert.ok(plan.corrections.entries.length >= 4);
  assert.ok(!noteHas('under the rules we froze before the run.</strong>'));
  assert.ok(noteHas('<h2>Corrections, 17 to 19 December 2026</h2>'));
  const row = readFileSync('site/index.html', 'utf8');
  assert.doesNotMatch(row, /INCONCLUSIVE under the frozen rules/);
  assert.doesNotMatch(readFileSync('site/data/updates.json', 'utf8'), /INCONCLUSIVE under the frozen rules/);
});

test('the scoring without the quota rulings is in the records and the note, and the verdict strings do not move', () => {
  const sc = results.postReviewAdditions.completionRuleSensitivity.scenarios;
  assert.deepEqual(Object.keys(sc), ['asPublished', 'withoutRMRN', 'withoutRPRQ', 'withoutAny']);
  const P = sc.asPublished;
  assert.equal(P.H2, R.H2.H2);
  assert.equal(P.H3primary.combined, R.H3primary.H3);
  assert.equal(P.H3primary.asReal, R.H3primary['as-real'].verdict);
  assert.equal(P.H3primary.excluded, R.H3primary.excluded.verdict);
  assert.equal(P.H3allItems.excluded, R.H3allItemsSensitivity.excluded.verdict);
  assert.equal(P.H3primary.resolvedRawItems, R.H3primary['as-real'].resolvedRawItems);
  assert.deepEqual(P.missingRetainedRepeats, R.missingRepeats);
  for (const rule of ['leadBased', 'harmonised']) assert.deepEqual(P.H2predicates[rule], R.H2.perCatchRule[rule].predicates);
  const rows = [['As published', 'asPublished'], ['Without R-M and R-N', 'withoutRMRN'], ['Without R-P and R-Q (and R-O)', 'withoutRPRQ'], ['Without any of them', 'withoutAny']];
  for (const [label, key] of rows) {
    const x = sc[key];
    const h2 = x.H2predicates.leadBased.GM ? `${x.H2perCatchRule.leadBased}; guard cells MISSING, DOM holds` : x.H2perCatchRule.leadBased;
    assert.equal(x.H2perCatchRule.leadBased, x.H2perCatchRule.harmonised);
    assert.equal(x.H2predicates.leadBased.DOM, x.H2predicates.leadBased.GM, 'the row text pairs GM with DOM');
    const r = x.h3Recall.primary;
    const html = `<tr><th scope="row">${label}</th><td>${h2}</td><td>${x.H3primary.asReal} / ${x.H3primary.excluded}</td><td>${x.H3allItems.asReal} / ${x.H3allItems.excluded}</td><td>${r.rawCaught} / ${r.adjudicatedCaught} of ${r.denominator}</td></tr>`;
    assert.ok(noteHas(html), `${key}: ${html}`);
    assert.equal(x.H3primary.combined, 'INCONCLUSIVE (REAL-OTHER treatments disagree)');
    assert.equal(x.H2, 'INCONCLUSIVE');
  }
  const M = sc.withoutRMRN;
  assert.ok(noteHas(`S2 repeat 2 on ${M.missingRetainedRepeats['S2 r2']} subjects and S3 repeat 2 on ${M.missingRetainedRepeats['S3 r2']}, so ${M.h2PrimaryMissingCells} cells of the H2 primary set are MISSING, ${M.guardMissingCells} of them guard cells.`));
  assert.ok(noteHas(`only ${sc.withoutRPRQ.H3primary.eligibleComponents.excluded} eligible components and is not evaluable`));
  assert.equal(json('amendment-12').withoutTheseRulings.includes('postReviewAdditions.completionRuleSensitivity.scenarios.withoutRMRN'), true);
  assert.equal(json('amendment-13').withoutTheseRulings.includes('postReviewAdditions.completionRuleSensitivity.scenarios.withoutRPRQ'), true);
});

test('H3 recall: the plan defines it, the results count it, and the note states the counts the REC predicate used', () => {
  const def = json('preregistration').decisionRules.H3.recall;
  for (const k of ['definition', 'aggregation', 'catchRule', 'treatments', 'quoting']) assert.ok(def[k], k);
  assert.match(def.definition, /An UNRESOLVED label \(R2 and R3 disagree, or either label is absent\) is no catch/);
  assert.match(def.definition, /an entry with a MISSING cell leaves the denominator/);
  const rec = results.postReviewAdditions.h3Recall;
  for (const [k, block] of [['primary', R.H3primary], ['allItemsSensitivity', R.H3allItemsSensitivity]]) {
    const r = rec[k];
    const holds = 10 * r.adjudicatedCaught >= 10 * r.rawCaught - r.denominator;
    assert.equal(holds, block['as-real'].predicates.REC);
    assert.equal(holds, block.excluded.predicates.REC);
  }
  const p = rec.primary, a = rec.allItemsSensitivity;
  assert.ok(noteHas(`raw findings caught ${p.rawCaught} of them and adjudicated findings ${p.adjudicatedCaught}, within the allowed 0.10 (10 x ${p.adjudicatedCaught} &gt;= 10 x ${p.rawCaught} - ${p.denominator})`));
  assert.ok(noteHas(`in the all-items sensitivity the counts are ${a.rawCaught} and ${a.adjudicatedCaught}`));
  assert.equal(p.denominator, 38);
  assert.doesNotMatch(note, /\brecall of \d+%|\d+% recall/i, 'no absolute-recall sentence');
});

test('the leave-own-finds-out table is the finder table regrouped, and the note shows it', () => {
  const ft = R.finderTable;
  const lofo = results.postReviewAdditions.leaveOwnFindsOut;
  const sum = (finders, v) => finders.reduce((t, f) => ({ caught: t.caught + ft[f][v].caught, applicable: t.applicable + ft[f][v].applicable }), { caught: 0, applicable: 0 });
  const all = Object.keys(ft);
  const want = { S1: sum(all.filter(f => f !== 'pool'), 'S1'), 'S2-raw': sum(all, 'S2-raw'), 'S2-adj': sum(all, 'S2-adj'), S3: sum(all.filter(f => f !== 'critic'), 'S3') };
  for (const [stage, w] of Object.entries(want)) {
    assert.equal(lofo[stage].caught, w.caught, stage);
    assert.equal(lofo[stage].applicable, w.applicable, stage);
    assert.ok(new RegExp(`<tr><th scope="row">${stage}</th><td>[^<]+</td><td>${w.caught}/${w.applicable}</td></tr>`).test(note), `note row ${stage}`);
  }
  const lofoAt = note.indexOf("<h3>Leaving each stage's own finds out</h3>"), h2At = note.indexOf('<h3>H2: INCONCLUSIVE (ascertainment)</h3>');
  assert.ok(lofoAt >= 0 && h2At >= 0 && lofoAt < h2At, 'both headings exist, the leave-own-finds-out table first');
});

test('raters, canaries, the R-O deviation and the omitted analyses are stated, and the publication says it is incomplete', () => {
  const add = results.postReviewAdditions;
  assert.deepEqual(add.raterCoverage.batches, { R1: 562, R2: 562, R3: 534 });
  assert.equal(Object.values(add.raterCoverage.withoutR3).reduce((t, v) => t + v, 0), 562 - 534);
  const cr = add.capReconciliation;
  assert.equal(cr.total.attempts.count, results.spend.attempts + cr.quotaRefusalsRecordedApart.attempts + cr.canaries.attempts);
  assert.equal(cr.quotaRefusalsRecordedApart.attempts, results.spend.quotaRefusalsOutsideTheCount);
  assert.equal(cr.total.usd.recorded, Math.round((results.spend.usdUnrounded + cr.canaries.usdRecorded) * 100) / 100);
  const t = cr.total;
  assert.equal(t.attempts.count, results.spend.attempts + cr.quotaRefusalsRecordedApart.attempts + cr.canaries.attempts);
  assert.equal(t.attempts.reached, t.attempts.count >= t.attempts.cap);
  assert.equal(t.attempts.reached, false);
  assert.equal(cr.canaries.byEngine.D.costNotRecorded, 4);
  assert.equal(t.attempts.basis.startsWith('Established:'), true, 'the attempt cap is established');
  assert.equal(t.usd.status, 'not-established');
  assert.equal(t.usd.recorded, 291.64);
  assert.equal(t.usd.recordedIs, 'a lower bound');
  assert.equal(t.usd.statement, `not established: USD ${t.usd.recorded.toFixed(2)} recorded (a lower bound); four engine D canary attempts recorded no cost, and nothing in the records bounds them`);
  assert.deepEqual(Object.keys(t.usd).sort(), ['cap', 'recorded', 'recordedBasis', 'recordedIs', 'statement', 'status']);
  const can = cr.canaries;
  const sub = Object.values(can.byEngine).reduce((a, b) => a + b.usdRecordedUnrounded, 0);
  assert.ok(Math.abs(sub - can.usdRecordedUnrounded) < 1e-6, 'the per-engine unrounded subtotals sum to the unrounded canary total');
  assert.equal(Math.round(can.usdRecordedUnrounded * 100) / 100, can.usdRecorded);
  for (const b of Object.values(can.byEngine)) assert.equal(Math.round(b.usdRecordedUnrounded * 100) / 100, b.usdRecorded);
  assert.match(can.rounding, /rounded to the cent/);
  // the canary cost sentence holds USD amounts: it is compared, whole block, by checkUsdBlocks
  for (const p of ['experiments/planted-fault-replay/results.json', NOTE]) {
    const text = readFileSync(p, 'utf8');
    assert.doesNotMatch(text, /at most USD|upperBound|upper bound on|upper bound of USD|293\.28|reachedAtUpperBound|USD cap not reached|USD cap was not reached/i, `${p} states no assumed USD upper bound`);
  }
  assert.match(results.spend.capReachedScope, /^runner-only:/);
  assert.ok(!('capReached' in t), 'no single cap verdict for the reconciled total');
  assert.doesNotMatch(note, /no cap was reached|still under both caps/);
  assert.ok(noteHas(`they make ${t.attempts.count.toLocaleString('en-US')} of ${t.attempts.cap.toLocaleString('en-US')} attempts, so the attempt cap was not reached.`));
  // the USD compliance sentence is compared, whole block, by checkUsdBlocks
  assert.ok(noteHas(`The ${cr.canaries.attempts} canary calls of five rounds before the run were outside it, and no ruling excluded them.`));
  assert.match(json('amendment-13').executionDeviation, /the runner recognised a quota refusal only by engine C's marker; the private amendment 12 records/);
  assert.ok(noteHas('Amendment 13 records this as an execution deviation.'));
  assert.match(add.reportingCompleteness, /^INCOMPLETE\./);
  const statuses = add.plannedAnalyses.map(a => a.status);
  assert.ok(statuses.filter(s => s.startsWith('omitted')).length >= 10);
  assert.ok(add.plannedAnalyses.some(a => /human-labelled subsample/.test(a.analysis) && a.status.startsWith('NOT-DONE')));
  assert.ok(noteHas('<strong>Incomplete against the registered reporting requirements.</strong>'));
  assert.ok(noteHas('The human-labelled subsample is NOT-DONE'));
  assert.doesNotMatch(note, /H2 can only be decided with more faults/);
  assert.ok(noteHas('This run cannot decide H2.'));
});

test('review 3: invariance is claimed for the primary verdicts only, execution order, provenance, chronology, labels and corrections are stated', () => {
  const add = results.postReviewAdditions;
  const sc = add.completionRuleSensitivity;
  assert.match(sc.reading, /^In every scenario the two primary verdicts are the published ones/);
  assert.match(sc.reading, /without R-P and R-Q its left-out treatment changes from SUPPORTED to INCONCLUSIVE \(not evaluable\)/);
  assert.equal(sc.scenarios.withoutRPRQ.H3allItems.excluded, 'INCONCLUSIVE (not evaluable)');
  assert.equal(sc.scenarios.asPublished.H3allItems.excluded, 'SUPPORTED');
  for (const key of ['withoutRMRN', 'withoutRPRQ']) assert.ok(sc[key].includes(`postReviewAdditions.completionRuleSensitivity.scenarios.${key}`), `${key} cites the scenario, not itself`);
  assert.match(json('amendment-13').withoutTheseRulings, /The primary verdicts stay the same, but the all-items sensitivity, which decides nothing, changes from REFUTED \/ SUPPORTED to REFUTED \/ INCONCLUSIVE \(not evaluable\)\./);
  assert.doesNotMatch(note, /Every combined verdict stays the same|the verdicts are the same and some of their reasons are not/);
  assert.ok(noteHas('Both primary verdicts stay the same'));
  assert.ok(noteHas('Scored without them, the two primary verdicts are the same; the all-items sensitivity and some of the reasons are not.'));
  const a12 = json('amendment-12');
  assert.doesNotMatch(a12.why, /no prompt, call order/);
  assert.match(a12.why, /not the frozen call schedule\. They do change the order in which calls were executed/);
  assert.doesNotMatch(note, /no prompt, call order/);
  assert.match(results.corrections.entries.map(e => e.field).join(' '), /postReviewAdditions/);
  for (const e of results.corrections.entries) assert.match(e.date, /^2026-12-1[789]$/);
  const L = add.h3ResolvedLabels;
  // numerators from the label counts: real = REAL-OTHER (counted as real) + the MATCHES-ORACLE items that map to real
  for (const [key, block] of [['primary', R.H3primary], ['allItemsSensitivity', R.H3allItemsSensitivity]]) reconcileLabels(key, L[key], block);
  for (const [key, block, raw] of [['primary', R.H3primary, 'resolvedRawItems'], ['allItemsSensitivity', R.H3allItemsSensitivity, 'resolvedRawItems']]) {
    const l = L[key];
    assert.equal(l.resolved, block['as-real'][raw]);
    assert.equal(l.resolved, l['label:MATCHES-ORACLE'] + l['label:REAL-OTHER'] + l['label:WRONG'] + l['label:VAGUE']);
    assert.equal(Number(block['as-real'].precisionRaw.split('/')[1]), l.resolved - l['label:VAGUE'], `${key}: as-real precision is over resolved minus VAGUE`);
    assert.equal(Number(block.excluded.precisionRaw.split('/')[1]), l['label:MATCHES-ORACLE'] + l['label:WRONG'], `${key}: excluded precision is over MATCHES-ORACLE + WRONG`);
  }
  assert.match(json('preregistration').hypotheses.H3.scopeAnnotation, /does not follow from the scoring rule/);
  assert.ok(note.startsWith('<!doctype html>'));
  assert.ok(noteHas('<p>The finder table, the H2 and H3 tables, the safety flags and the gate appendix show the values the scoring command wrote'));
  assert.ok(noteHas('in the public edition that results.json publicEdition describes'));
  assert.doesNotMatch(note, /Every detection, H2, H3, safety-flag and gate number is exactly/);
  for (const p of ['scripts/updates.mjs', 'site/methods/index.html', 'site/data/updates.json']) {
    const t = readFileSync(p, 'utf8');
    assert.doesNotMatch(t, /EXP 026[^]{0,300}before any counted call|frozen privately as hashed files before any counted call/, `${p}: no "before any counted call" for EXP 026`);
  }
  const why = JSON.parse(readFileSync('site/data/note-openings.json', 'utf8')).notes['journal/planted-fault-replay-results.html'].why;
  assert.match(why, /counted a quota refusal as a failed attempt and had no way to recover a call whose every attempt was refused/);
});

test('pre-review: named quantitative sentences, the sensitivity narratives, recall triples, canary sums and cross-record hashes are checked against the records', () => {
  const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  const H = R.H2.perCatchRule, lead = H.leadBased.diagnostics, harm = H.harmonised.diagnostics;
  assert.equal(count(lead.catches.S3) + count(harm.catches.S3), 0, 'S3 caught nothing, so "unique" is S1 against S2-adj');
  assert.ok(noteHas(`(S1 ${WORDS[count(lead.unique.S1)]} or ${WORDS[count(harm.unique.S1)]}, S2-adj ${WORDS[count(lead.unique['S2-adj'])]}, depending on the rule)`));
  assert.equal(count(lead.unique['S2-adj']), count(harm.unique['S2-adj']));
  const A = R.descriptiveGateAppendix;
  assert.ok(noteHas(`On the ${A.odinRndSubjects} public subjects the binding check failed on ${A.perCheckCountsOverOdinRndSubjects['S4-BIND'].FAIL},`));
  assert.equal(A.subjectIntroducedUnbound.nonEmpty, 0);
  const start = W => /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})Z to /.exec(W)[2];
  assert.ok(noteHas(`The run started at ${start(results.window.stageWindow)}.`));
  assert.match(json('amendment-08').timing, new RegExp(`the run started at 2026-12-14T${start(results.window.stageWindow)}Z$`));
  assert.ok(json('amendment-04').why.includes('(0 of 488 direct network targets reached)'));
  assert.doesNotMatch(note, /\b488\b/, 'the note no longer states the probe count; the amendment record does');
  const ft = R.finderTable, tot = v => Object.values(ft).reduce((a, f) => [a[0] + f[v].caught, a[1] + f[v].applicable], [0, 0]);
  const L = results.postReviewAdditions.h3ResolvedLabels;
  assert.ok(noteHas(`Leaving real-other findings out, ${L.primary['label:MATCHES-ORACLE'] + L.primary['label:WRONG']} primary and ${L.allItemsSensitivity['label:MATCHES-ORACLE'] + L.allItemsSensitivity['label:WRONG']} all-items findings are scorable`));
  const G = results.postReviewAdditions.guardByView;
  assert.equal(G.caughtByAnyView, false);
  for (const e of Object.values(G.entries)) for (const v of ['S1', 'S2-raw', 'S2-adj', 'S3']) for (const r of ['leadBased', 'harmonised']) assert.equal(e[v][r], 'NOT CAUGHT');
  // the sensitivity narratives and table, bound to their scenario numbers
  const sc = results.postReviewAdditions.completionRuleSensitivity, P = sc.scenarios.asPublished, M = sc.scenarios.withoutRMRN, Q = sc.scenarios.withoutRPRQ;
  for (const x of Object.values(sc.scenarios)) assert.deepEqual(x.H2predicates.leadBased, x.H2predicates.harmonised, 'both catch rules agree in every scenario');
  const m = (text, s) => assert.ok(within(text, s), `"${s}" in the narrative`);
  const mr = M.missingRetainedRepeats;
  for (const text of [sc.withoutRMRN, json('amendment-12').withoutTheseRulings]) {
    m(text, `Then ${mr['S2 r2'] + mr['S3 r2']} retained repeats are MISSING (S2 repeat 2 on ${mr['S2 r2']} subjects, S3 repeat 2 on ${mr['S3 r2']})`);
    m(text, `and ${Object.values(M.missingCellsByView).reduce((a, b) => a + b, 0)} cells (S2-raw, S2-adj and S3 on ${M.entriesWithAMissingCell} reachable defect entries), ${M.h2PrimaryMissingCells} of them in the H2 primary set and ${M.guardMissingCells} of the 6 guard cells`);
    m(text, `Its recall denominator falls from ${P.h3Recall.primary.denominator} to ${M.h3Recall.primary.denominator} entries (${M.h3Recall.primary.rawCaught} caught raw, ${M.h3Recall.primary.adjudicatedCaught} adjudicated)`);
  }
  for (const text of [sc.withoutRPRQ, json('amendment-13').withoutTheseRulings]) {
    m(text, `${Q.pairedS2ItemsWithoutR2R3Consensus.withoutConsensus} of the ${Q.pairedS2ItemsWithoutR2R3Consensus.of} paired S2 findings`);
    m(text, `against ${P.pairedS2ItemsWithoutR2R3Consensus.withoutConsensus} with the rulings`);
    m(text, `keeps ${Q.H3primary.resolvedRawItems} resolved raw findings instead of ${P.H3primary.resolvedRawItems}`);
    m(text, `(${Q.h3Recall.primary.rawCaught} of ${Q.h3Recall.primary.denominator} raw, ${Q.h3Recall.primary.adjudicatedCaught} adjudicated)`);
  }
  assert.ok(noteHas(`S2 repeat 2 on ${mr['S2 r2']} subjects and S3 repeat 2 on ${mr['S3 r2']}, so ${M.h2PrimaryMissingCells} cells of the H2 primary set are MISSING, ${M.guardMissingCells} of them guard cells.`));
  // recall triples: the plan's denominator is the reachable faults, and the published counts are the as-published scenario's
  const rec = results.postReviewAdditions.h3Recall, reach = tot('S2-raw')[1];
  for (const [k, sk] of [['primary', 'primary'], ['allItemsSensitivity', 'allItems']]) {
    assert.deepEqual([rec[k].denominator, rec[k].rawCaught, rec[k].adjudicatedCaught], [P.h3Recall[sk].denominator, P.h3Recall[sk].rawCaught, P.h3Recall[sk].adjudicatedCaught], `${k}: the scenario's triple`);
    assert.equal(rec[k].denominator, reach, `${k}: every reachable fault, none MISSING`);
  }
  // canaries: one rounding of the unrounded sum; per-engine attempts add up
  const can = results.postReviewAdditions.capReconciliation.canaries;
  const unr = Object.values(can.byEngine).reduce((t, b) => t + b.usdRecordedUnrounded, 0);
  assert.equal(Math.round(unr * 100) / 100, can.usdRecorded);
  assert.equal(Object.values(can.byEngine).reduce((t, b) => t + b.attempts, 0), can.attempts);
  assert.equal(results.postReviewAdditions.capReconciliation.quotaRefusalsRecordedApart.usd, 0, 'the refusals recorded apart cost nothing');
  assert.equal(Math.round((results.spend.usdUnrounded + can.usdRecordedUnrounded) * 100) / 100, results.postReviewAdditions.capReconciliation.total.usd.recorded);
  // cross-record commitments
  const plan = json('preregistration');
  const chain = Object.fromEntries(plan.registration.chain.map(c => [c.version, c.sha256]));
  for (let n = 1; n <= 13; n++) {
    const id = String(n).padStart(2, '0'), a = json(`amendment-${id}`);
    const v = a.amends.privatePlanVersion;
    assert.equal(a.amends.privatePlanSha256, chain[Number(v.slice(1))], `amendment ${id} names private plan ${v} by its chain hash`);
    assert.equal(v, n <= 4 ? 'v6' : 'v9');
    if (n <= 4) assert.equal(a.privateAmendmentSha256, plan.registration.amendmentsUnderV6.sha256[id], `amendment ${id}: the plan lists the same private hash`);
  }
  assert.equal(results.producedBy.privatePreregistrationV9Sha256, chain[plan.registration.bindingVersion]);
  assert.equal(plan.registration.bindingVersion, 9);
  assert.equal(new Set(Object.values(chain)).size, 9, 'nine distinct private versions');
});

test('pre-review 2: the matcher, guard evidence, caps, recall, resolved labels, analysis inventory and chronology are checked against the records', () => {
  for (const [text, want] of [['failed on 38,000 subjects', 'failed on 38,'], ['the run made 2,424,000', 'the run made 2,424,'], ['is 260;', 'is 26'], ['of 410', 'of 41'], ['m=37,000', 'm=37'], ['0.150', '0.15']]) {
    assert.equal(within(text, want), false, `${JSON.stringify(want)} must not be found in ${JSON.stringify(text)}`);
  }
  for (const [text, want] of [['failed on 38, and', 'failed on 38,'], ['is 26; S1', 'is 26'], ['of 41.', 'of 41']]) assert.equal(within(text, want), true);
  const plan = json('preregistration');
  // guard: exactly the plan's two guard faults, every view, both rules; the aggregate follows from the cells
  const guard = [...plan.decisionRules.H2.ascertainmentGuard.split('. GM:')[0].matchAll(/\b(rnd\d+-[a-z0-9-]+[a-z0-9])\b/g)].map(m => m[1]).sort();
  const G = results.postReviewAdditions.guardByView;
  assert.deepEqual(Object.keys(G.entries).sort(), guard);
  for (const e of guard) {
    assert.deepEqual(Object.keys(G.entries[e]).sort(), ['S1', 'S2-adj', 'S2-raw', 'S3']);
    for (const v of Object.values(G.entries[e])) assert.deepEqual(Object.keys(v).sort(), ['harmonised', 'leadBased']);
  }
  assert.equal(G.caughtByAnyView, guard.some(e => Object.values(G.entries[e]).some(v => Object.values(v).includes('CAUGHT'))));
  // caps: the same caps everywhere, and the runner's verdict from the runner's own counts
  const sp = results.spend, cr = results.postReviewAdditions.capReconciliation;
  assert.equal(sp.attemptCap, plan.budget.caps.calls); assert.equal(sp.usdCap, plan.budget.caps.usd);
  assert.equal(cr.total.attempts.cap, plan.budget.caps.calls); assert.equal(cr.total.usd.cap, plan.budget.caps.usd);
  assert.equal(sp.capReached, sp.attempts >= sp.attemptCap || sp.usdUnrounded >= sp.usdCap);
  // recall in every scenario: adjudicated catches are a subset of raw ones, both within the denominator; without R-P
  // and R-Q no fault is caught on both repeats, because every R3 batch for S2's second repeat was refused
  const reach = Object.values(R.finderTable).reduce((t, f) => t + f['S2-raw'].applicable, 0);
  for (const [name, x] of Object.entries(results.postReviewAdditions.completionRuleSensitivity.scenarios)) {
    for (const pool of ['primary', 'allItems']) {
      const r = x.h3Recall[pool];
      assert.ok(r.adjudicatedCaught <= r.rawCaught && r.rawCaught <= r.denominator && r.denominator <= reach, `${name} ${pool}: ${JSON.stringify(r)}`);
      for (const v of [r.denominator, r.rawCaught, r.adjudicatedCaught]) assert.ok(Number.isInteger(v) && v >= 0, `${name} ${pool}: whole counts`);
      assert.equal(x.missingCellsByView['S2-raw'] ?? 0, x.missingCellsByView['S2-adj'] ?? 0, `${name}: S2-raw and S2-adj are MISSING together`);
      assert.equal(r.denominator, reach - (x.missingCellsByView['S2-raw'] ?? 0), `${name} ${pool}: the denominator loses exactly the faults whose S2 cells are MISSING`);
      if (/RPRQ|Any/.test(name)) assert.deepEqual([r.rawCaught, r.adjudicatedCaught], [0, 0], `${name} ${pool}: no catch without the rater make-up`);
    }
  }
  // resolved labels and precision, recomputed exactly from the published tuples
  const add = results.postReviewAdditions, L = add.h3ResolvedLabels;
  const fr = (a, b) => { const g = (x, y) => (y ? g(y, x % y) : x); const d = g(Math.abs(a), Math.abs(b)) || 1; return `${a / d}/${b / d}`; };
  for (const [key, block] of [['primary', R.H3primary], ['allItemsSensitivity', R.H3allItemsSensitivity]]) {
    const m = Object.values(block['as-real'].components).reduce((t, c) => t + c[0], 0);
    assert.equal(L[key].resolved + L[key].unresolved, m, `${key}: resolved + unresolved = every paired raw item`);
    for (const tr of ['as-real', 'excluded']) {
      const C = Object.values(block[tr].components), sum = i => C.reduce((t, c) => t + c[i], 0);
      assert.equal(block[tr].precisionRaw, fr(sum(2), sum(1)), `${key} ${tr}: precision_raw`);
      assert.equal(block[tr].G, fr(sum(4) * sum(1) - sum(2) * sum(3), sum(3) * sum(1)), `${key} ${tr}: G`);
    }
  }
  // the planned-analysis inventory, exactly
  const inv = add.plannedAnalyses;
  assert.equal(inv.length, 31);
  const status = name => inv.find(a => a.analysis.startsWith(name))?.status;
  for (const [name, st] of [['the H2 decision', 'reported'], ['H3 per engine', 'omitted'], ['H3 pooled recall counts', 'reported, added during review'], ['the leave-own-finds-out table', 'reported, added during review, regrouped from the finder table'], ['95% cluster bootstrap', 'omitted']]) assert.equal(status(name), st, name);
  assert.equal(new Set(inv.map(a => a.analysis)).size, inv.length);
  assert.ok(inv.some(a => /rater self-preference/.test(a.analysis) && a.status === 'omitted'));
  for (const a of inv) {
    assert.match(a.status, /^(reported|omitted|NOT-DONE)/);
    if (a.where) { const path = a.where.split('.'); let o = path[0] === 'results' ? R : path[0] === 'postReviewAdditions' ? add : undefined; for (const k of path.slice(1)) o = o?.[k]; assert.ok(o !== undefined, `${a.where} exists`); }
  }
  assert.match(plan.threatsAnnotation, /results\.json postReviewAdditions\.plannedAnalyses lists them as omitted/);
  // chronology: windows, scoring time and milestones from the records, in order
  const W = results.window, t = s => /(\d{2}):(\d{2})Z/.exec(s).slice(1).join(':');
  assert.ok(noteHas(`on 16 December 2026 at ${t(results.producedBy.writtenAt)} UTC`));
  assert.ok(noteHas(`after ${W.stageCalls} stage calls (14 Dec ${t(W.stageWindow.split(' to ')[0])} to 15 Dec ${t(W.stageWindow.split(' to ')[1])} UTC) and ${W.raterBatches.toLocaleString('en-US')} rater batches (15 Dec ${t(W.raterWindow.split(' to ')[0])} to 16 Dec ${t(W.raterWindow.split(' to ')[1])} UTC)`));
  const order = [W.stageWindow.split(' to ')[0], W.stageWindow.split(' to ')[1], W.raterWindow.split(' to ')[0], W.raterWindow.split(' to ')[1], results.producedBy.writtenAt];
  assert.deepEqual([...order].sort(), order, 'stage run, rater run, then scoring');
  assert.ok(noteHas(`The run had crashed at 02:28 after ${results.spend.passes[0].attemptsThisPass} calls`));
  assert.match(json('amendment-10').timing, new RegExp(`with ${results.spend.passes[0].attemptsThisPass} calls made$`));
  assert.ok(noteHas('The run resumed at 12:52.') && /resumed at 2026-12-15T12:52Z/.test(json('amendment-11').timing));
  assert.ok(noteHas(`so the AI stages reviewed ${plan.corpus.entries.controls - 1} controls on ${plan.corpus.subjects.total - 1} subjects`));
  assert.ok(noteHas(`so it reviewed only the ${/\((\d+) diff-mode/.exec(W.subjects)[1]} diff-mode subjects, not the ${/(\d+) tree-mode\)/.exec(W.subjects)[1]} tree-mode ones`));
  assert.ok(noteHas(`39 faults (${plan.corpus.defectsByRepository.publicOdinRnd} from public pull requests`));
  assert.ok(noteHas(`${plan.corpus.defectsByRepository.privateRepository} from a private repository)`));
  // the 58 calls and 429 batches, against the attempt ledgers' counts
  assert.equal(results.spend.quotaRefusals.stage, 2 * 58); assert.equal(results.spend.quotaRefusals.rater, 2 * 429);
  assert.ok(within(json('amendment-12').why, 'without them those 58 calls are MISSING') && within(json('amendment-12').why, 'the 58 refused calls were re-made'));
  assert.ok(within(json('amendment-13').why, 'Without R-P and R-Q, 429 R3 batches would have no R3 label'));
  assert.ok(within(json('amendment-13').outage, 'R3 105 completed and 429 refused, each refused twice (858 attempts, USD 0)'));
});

// ---------------------------------------------------------------- the results tables, cell by cell
// The results tables are read by a tokenizer and an exact grammar, never by searching the markup. The table source is
// split into a flat list of tags and text runs, and the token list must be exactly, with n the number of column headers
// (n >= 2):
//   <table id=X> [<caption> TEXT </caption>] <thead> <tr> (<th scope="col"> TEXT </th>){n} </tr> </thead>
//   <tbody> (<tr> <th scope="row"> HEAD </th> (<td> TEXT </td>){n-1} </tr>)+ </tbody> </table>
// so a body row is one row header followed by exactly n - 1 data cells: the row header sits under the first column
// header, and each data cell under one of the others. Only whitespace may sit between structural tags, and TEXT is a
// text run with no tag and only the entities &amp; &lt; &gt; &nbsp; &#8239;. HEAD is TEXT in every table but
// t-amendments, where it must be exactly <a href="../data/planted-fault-replay/amendment-NN.json"> NN </a>, the link to
// that row's own record (NN the row's number); a plain-text row header there fails. Headers, cells and links are read
// only from the token stream the grammar accepted.
const ENTITY_OK = new Set(['&amp;', '&lt;', '&gt;', '&nbsp;', '&#8239;']);
// The article fails closed. The page must hold exactly one <article> open tag and one close tag, counted over the whole
// file in any case or spacing. Every tag in the article must be well formed, with double-quoted attributes only, and
// must match ARTICLE_TAGS exactly: the full tag name, every attribute name, and the attribute value where it is fixed.
// Any other tag name (custom elements, <ins>, <wbr>, comments ...) or attribute fails before any table is read.
const ANY = /^[^"<>]*$/;
const ARTICLE_TAGS = {
  article: [{ class: /^article-body$/ }],
  p: [{}, { id: /^result$/ }, { class: /^article-note$/ }],
  div: [{ class: /^table-scroll$/, role: /^region$/, 'aria-label': ANY, tabindex: /^0$/ }],
  table: [{ id: /^t-[a-z0-9-]+$/ }],
  th: [{ scope: /^(col|row)$/ }],
  a: [{ href: ANY }],
  h2: [{}], h3: [{}], ul: [{}], li: [{}], em: [{}], strong: [{}], caption: [{}], thead: [{}], tbody: [{}], tr: [{}], td: [{}],
};
function checkArticleTag(t) {
  const m = /^<(\/?)([a-z0-9]+)((?:[\t\n\f\r ]+[a-z-]+="[^"]*")*)>$/.exec(t);
  assert.ok(m, `a tag written otherwise than <name attr="value" ...>: ${t}`);
  const [, close, name, attrs] = m;
  assert.ok(Object.hasOwn(ARTICLE_TAGS, name), `the tag <${close}${name}> is not one the note uses`);
  if (close) { assert.equal(attrs, '', `a closing tag carries no attribute: ${t}`); return; }
  const got = Object.fromEntries([...attrs.matchAll(/[\t\n\f\r ]+([a-z-]+)="([^"]*)"/g)].map(x => [x[1], x[2]]));
  assert.equal(Object.keys(got).length, [...attrs.matchAll(/[\t\n\f\r ]+([a-z-]+)=/g)].length, `a repeated attribute: ${t}`);
  const ok = ARTICLE_TAGS[name].some(allowed => Object.keys(allowed).length === Object.keys(got).length
    && Object.entries(got).every(([k, v]) => Object.hasOwn(allowed, k) && allowed[k].test(v)));
  assert.ok(ok, `attributes not allowed on <${name}>: ${t}`);
}
// The whole page, article and everything outside it, is read by ONE quote-aware, fail-closed tokenizer (tokenize):
// after a leading <!doctype html>, the source must be a sequence of tags <name attr="value" ...> or </name> (lower-case
// names, HTML whitespace between attributes, every value double-quoted and made only of characters other than < > " '
// and &, or the entity &amp;) and text runs holding no < or >. Anything else (a comment, an unquoted or single-quoted
// value, a > or " inside a value, an upper-case or spaced tag name, a stray angle bracket) makes the page fail to parse.
// Then, over the whole page:
// - tags outside the article must be ones the page uses (PAGE_TAGS), and tags inside it must match ARTICLE_TAGS exactly;
// - the tags are well nested: void elements (meta, link, img) are never closed, every close tag closes the innermost
//   open element, and every element is closed, so a stray or unmatched close tag fails;
// - content model: tr only directly inside table, thead or tbody; td and th only directly inside tr; thead, tbody and
//   caption only directly inside table; li only directly inside ul or ol. A table-internal element anywhere else fails.
const PAGE_TAGS = new Set(['html', 'head', 'meta', 'title', 'link', 'body', 'a', 'header', 'img', 'span', 'strong', 'nav', 'main', 'p', 'h1', 'footer', 'div']);
const VOID_TAGS = new Set(['meta', 'link', 'img']);
const PARENTS = { tr: ['table', 'thead', 'tbody'], td: ['tr'], th: ['tr'], thead: ['table'], tbody: ['table'], caption: ['table'], li: ['ul', 'ol'] };
const DOCTYPE = '<!doctype html>';
/** Parses and checks the whole page as above; returns the tokens outside the article (its own tags excluded). */
function checkPage(src) {
  assert.ok(src.startsWith(DOCTYPE), `the page starts with ${DOCTYPE}`);
  const open = [], outside = [];
  let articles = 0;
  for (const t of tokenize(src.slice(DOCTYPE.length))) {
    const inArticle = open.includes('article');
    if (!('tag' in t)) { if (!inArticle) outside.push(t); continue; }
    if (inArticle || t.name === 'article') checkArticleTag(t.tag);
    else assert.ok(PAGE_TAGS.has(t.name), `the tag <${t.name}> is not one the page uses`);
    if (t.close) {
      assert.ok(!t.attrs && !VOID_TAGS.has(t.name), `a close tag with attributes or for a void element: ${t.tag}`);
      const top = open.pop();
      assert.equal(top, t.name, `the close tag </${t.name}> does not close the innermost open element <${top ?? 'none'}>`);
    } else {
      const parent = open[open.length - 1];
      if (PARENTS[t.name]) assert.ok(PARENTS[t.name].includes(parent), `<${t.name}> directly inside <${parent ?? 'none'}>: it may only be directly inside ${PARENTS[t.name].map(p => `<${p}>`).join(' or ')}`);
      if (t.name === 'article') { articles++; assert.ok(!inArticle, 'no article inside the article'); }
      if (!VOID_TAGS.has(t.name)) open.push(t.name);
    }
    if (!inArticle && t.name !== 'article') outside.push(t);
  }
  assert.deepEqual(open, [], 'every element on the page is closed');
  assert.equal(articles, 1, 'the page has exactly one article');
  return outside;
}
/** The article of an HTML page, checked as above; an HTML comment anywhere in it fails too, before any parsing. */
function articleOf(src) {
  const opens = [...src.matchAll(/<\s*article(?=[\s>/])/gi)].length, closes = [...src.matchAll(/<\s*\/\s*article\s*>/gi)].length;
  assert.ok(opens === 1 && closes === 1, `the page has exactly one <article> and one </article> (found ${opens} and ${closes})`);
  const a = src.search(/<\s*article(?=[\s>/])/i), b = src.search(/<\s*\/\s*article\s*>/i);
  assert.ok(a >= 0 && b > a, 'the article closes after it opens');
  const art = src.slice(a, b) + src.slice(b).match(/^<\s*\/\s*article\s*>/i)[0];
  assert.ok(!art.includes('<!--') && !art.includes('-->'), 'no HTML comment in the article: a commented row would be parsed but not shown');
  checkArticleChars(art);
  checkPage(src);
  return art.slice(0, art.length - '</article>'.length);
}
// Characters: every numeric entity in the article (with or without its semicolon, as a browser reads it) is decoded,
// and no decoded character may be a format (Cf: U+200B, U+2060, U+FEFF ...), private-use (Co) or unassigned (Cn)
// character, written raw or as an entity, in text or in an attribute. Then every & must start one of the entities
// ENTITY_OK allows, so a named entity the matcher does not decode (&ZeroWidthSpace;, &shy;) fails too.
const FORMAT_OR_UNASSIGNED = /[\p{Cf}\p{Co}\p{Cn}]/u;
/** Checks a stretch of the page as above and returns it with its numeric entities decoded. */
function checkChars(text, where = 'the article') {
  const cp = (x, base) => { const v = parseInt(x, base); assert.ok(v <= 0x10ffff, `an entity beyond Unicode: ${x}`); return String.fromCodePoint(v); };
  const decoded = text.replace(/&#x([0-9a-f]+);?/gi, (_, h) => cp(h, 16)).replace(/&#(\d+);?/g, (_, d) => cp(d, 10));
  const bad = FORMAT_OR_UNASSIGNED.exec(decoded);
  assert.ok(!bad, `a format, private-use or unassigned character (Cf/Co/Cn) in ${where}: U+${bad?.[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
  for (const m of text.matchAll(/&/g)) {
    assert.ok([...ENTITY_OK].some(e => text.startsWith(e, m.index)), `an entity outside &amp; &lt; &gt; &nbsp; &#8239; in ${where}: ${text.slice(m.index, m.index + 12)}`);
  }
  return decoded;
}
const checkArticleChars = art => checkChars(art);
// USD: no amount is token-matched. The article (already checked by articleOf) is cut into blocks at every BLOCK_TAGS
// tag; a block's visible text is plain() of its text runs and inline tags, trimmed. Every block whose text holds "USD"
// (any case) is returned, in page order, for exact string comparison with the text built from the records.
function usdBlocks(art) {
  const blocks = [];
  let cur = '';
  for (const t of tokenize(art)) {
    if ('tag' in t && BLOCK_TAGS.has(t.name)) { blocks.push(cur); cur = ''; } else cur += t.tag ?? t.text;
  }
  blocks.push(cur);
  return blocks.map(b => plain(b).trim()).filter(b => /usd/i.test(b));
}
/** The text of every block of the note that mentions USD, in page order, each built from the records. */
function expectedUsdBlocks() {
  const s = results.spend, recon = results.postReviewAdditions.capReconciliation, can = recon.canaries, t = recon.total;
  const { A, B, C, D } = can.byEngine;
  const WORD = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen'];
  const plan = json('preregistration'), budget = plan.budget.plannedCalls;
  const planRows = Object.entries(budget).filter(([k]) => !['total', 'canaries'].includes(k)).reduce((n, [, v]) => n + Number(/= (\d+)$/.exec(v)[1]), 0);
  const planCanaries = Number(/^about (\d+)$/.exec(budget.canaries)[1]), planTotal = Number(/^about (\d+)\b/.exec(budget.total)[1]);
  const [, , r3Refused] = /R3 (\d+) completed and (\d+) refused/.exec(json('amendment-13').outage).map(Number);
  const refused = s.quotaRefusals.stage + s.quotaRefusals.rater, sf = R.safetyFlags;
  assert.equal(A.usdRecorded, 0); assert.equal(B.usdRecorded, 0);
  const amendments = readdirSync(DIR).filter(f => /^amendment-\d{2}\.json$/.test(f)).length;
  return [
    `The cap accounting left out the canary calls and did not say why a stop rule did not stop the rater pass. Both are now stated; the USD figure the runner counted is labelled runner-only, and whether the USD cap held is not established, because ${WORD[D.costNotRecorded]} canary calls recorded no cost.`,
    `Budget. Caps of ${fmt(s.attemptCap)} attempts and USD ${s.usdCap}. The plan's call estimate of about ${fmt(planTotal)} is its stage and rater rows (${fmt(planRows)}) plus about ${planCanaries} canary calls, which use no subject. Drops D1 to D3 of the plan's drop order were applied on projected cost before any subject ran: one independent control removed, some control findings rated by two raters with the third only on their disagreements, and S2's third repeat dropped, so every stage is scored on repeats 1 and 2, and a fault counts as caught only when both repeats catch it.`,
    `The safety flag for reads of an engine's mounted login was raised on ${sf.flaggedAttempts} of the ${fmt(sf.attemptsScanned)} stage and rater attempts it scanned (the canary calls are not in that scan); it is best-effort, not a complete detector, and decides nothing. `
      + `The runner's own cap check counted ${fmt(s.attempts)} of ${fmt(s.attemptCap)} attempts and USD ${s.usd.toFixed(2)} of ${s.usdCap} (runner-only spend); that check never stopped the run. `
      + `The attempt count includes ${refused} quota refusals (${s.quotaRefusals.stage} stage and ${s.quotaRefusals.rater} rater attempts) that rulings R-M and R-P say are not attempts; without them the run made ${fmt(s.attemptsWithoutQuotaRefusals)}, so counting them made the cap stricter, not looser. `
      + `A further ${s.quotaRefusalsOutsideTheCount} quota refusals, retries of one rater batch under ruling R-O, are recorded apart and are in neither count. `
      + `The ${WORD[s.passes.length]} per-pass USD figures are each rounded to the cent and sum to ${s.usdPassSum.toFixed(2)}; the total is the unrounded run total, ${s.usdUnrounded}, rounded. `
      + `That check counted only the stage and rater ledgers. The ${can.attempts} canary calls of ${WORD[can.rounds]} rounds before the run were outside it, and no ruling excluded them. `
      + `Added to the counted attempts and the ${recon.quotaRefusalsRecordedApart.attempts} refusals recorded apart, they make ${fmt(t.attempts.count)} of ${fmt(t.attempts.cap)} attempts, so the attempt cap was not reached. `
      + `For USD, compliance with the cap is not established: USD ${t.usd.recorded.toFixed(2)} is recorded, but that is a lower bound, because ${WORD[D.costNotRecorded]} engine D canary calls recorded no cost and nothing in the records bounds them; it is a bound on the total under ruling R-G's cost basis, not on real cost. `
      + `The recorded canary cost is USD ${C.usdRecorded.toFixed(2)} for engine C and USD ${D.usdRecorded.toFixed(2)} for engine D (unrounded ${C.usdRecordedUnrounded} and ${D.usdRecordedUnrounded}; their sum, ${can.usdRecordedUnrounded}, rounds to the ${can.usdRecorded.toFixed(2)} in the total, while the two rounded subtotals sum to ${(C.usdRecorded + D.usdRecorded).toFixed(2)}). `
      + `Ruling R-O, which should stop a pass cleanly when a quota refusal persists through three retries (after 30, 60 and 120 s), did not stop the main rater pass: the runner then knew only engine C's quota marker, so engine D's ${r3Refused} refused batches ran as ordinary failures, two attempts each, counted against the caps. Amendment 13 records this as an execution deviation. `
      + `Engines A and B run on flat subscriptions and are charged their marginal USD ${A.usdRecorded} by ruling R-G, so the USD figure understates their real cost.`,
    `Runner-counted attempts and USD per pass, as each pass printed them (runner-only; the canary calls and the ${s.quotaRefusalsOutsideTheCount} refusals recorded apart are not in it). Each pass's USD figure is rounded to the cent on its own, so the pass rows sum to USD ${s.usdPassSum.toFixed(2)}; the total row is the unrounded run total, ${s.usdUnrounded}, rounded to the cent.`,
    'USD',
    `Raters share engines with stages; engine A and B costs are recorded at USD ${B.usdRecorded}.`,
    `Registered privately as hash-frozen files on 14 December 2026, before any stage call; published with the results after the run. Records: the plan, ${WORD[amendments]} amendments and the results. Runner-counted spend USD ${s.usd.toFixed(2)} of a USD ${s.usdCap} cap; with the canary calls, compliance with the USD cap is not established. Measured 16 December 2026; corrected 17, 18 and 19 December 2026.`,
  ];
}
/** Throws unless the page's article passes articleOf and its USD blocks are exactly expectedUsdBlocks(), in order, and
 * the page outside the article passes the same character and entity checks and never mentions USD, in text or markup. */
function checkUsdBlocks(src) {
  const art = articleOf(src);
  const a = src.search(/<\s*article(?=[\s>/])/i), b = src.search(/<\s*\/\s*article\s*>/i);
  const outsideSource = src.slice(0, a) + src.slice(b).replace(/^<\s*\/\s*article\s*>/i, '');
  // the source, attribute values included
  assert.doesNotMatch(checkChars(outsideSource, 'the page outside the article'), /usd/i, 'the page outside the article does not mention USD in its source');
  // the visible text, from the page tokens only (never regex-stripped source): block tags as a space, other tags joined,
  // and every tag removed with nothing in its place
  const outside = checkPage(src);
  const joined = outside.map(t => ('text' in t ? t.text : BLOCK_TAGS.has(t.name) ? ' ' : '')).join('');
  assert.doesNotMatch(plain(joined), /usd/i, 'the page outside the article does not mention USD in its text, tags joined');
  assert.doesNotMatch(plain(outside.map(t => t.text ?? '').join('')), /usd/i, 'the page outside the article does not mention USD with every tag removed');
  assert.deepEqual(usdBlocks(art), expectedUsdBlocks(), 'every block that mentions USD, as whole visible text, in page order');
}
/** The one tokenizer (see checkPage): tags { tag, close, name, attrs } and text runs { text }; fails closed. */
// Characters no page token may hold, in text or in an attribute value: every C0 control but TAB, LF and CR (so NUL,
// which a browser drops, cannot join "US\0D" into USD), DEL, the C1 controls U+0080 to U+009F, lone surrogates and the
// Unicode noncharacters (U+FDD0 to U+FDEF and the last two code points of every plane). One of them anywhere on the
// page is a parse error. Tags are separated by TAB, LF, CR or SPACE only.
const NONCHARS = Array.from({ length: 17 }, (_, p) => `\\u{${(p * 0x10000 + 0xfffe).toString(16)}}\\u{${(p * 0x10000 + 0xffff).toString(16)}}`).join('');
const NOT_IN_TOKENS = `\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F\\uD800-\\uDFFF\\uFDD0-\\uFDEF${NONCHARS}`;
const TAG_RE = new RegExp(`<(\\/?)([a-z][a-z0-9]*)((?:[\\t\\n\\r ]+[a-z][a-z-]*="(?:[^<>"'&${NOT_IN_TOKENS}]|&amp;)*")*)[\\t\\n\\r ]*>`, 'yu');
const TEXT_RE = new RegExp(`[^<>${NOT_IN_TOKENS}]+`, 'yu');
function tokenize(src) {
  const out = [];
  for (let i = 0; i < src.length;) {
    TAG_RE.lastIndex = i;
    let m = TAG_RE.exec(src);
    if (m) { out.push({ tag: m[0], close: m[1] === '/', name: m[2], attrs: m[3] }); i = TAG_RE.lastIndex; continue; }
    TEXT_RE.lastIndex = i;
    m = TEXT_RE.exec(src);
    assert.ok(m, `the page does not parse at offset ${i}: ${JSON.stringify(src.slice(i, i + 40))}`);
    out.push({ text: m[0] });
    i = TEXT_RE.lastIndex;
  }
  assert.equal(out.map(t => t.tag ?? t.text).join(''), src, 'the tokens cover the source exactly');
  return out;
}
function textRun(id, t) {
  assert.ok(t && 'text' in t, `${id}: expected text, got ${JSON.stringify(t?.tag)}`);
  for (const ent of t.text.matchAll(/&[^;\s<]*;?/g)) assert.ok(ENTITY_OK.has(ent[0]), `${id}: entity ${ent[0]} is not allowed`);
  return plain(t.text).trim();
}
/** The table with this id, parsed by the grammar above: { cols: [header...], rows: { rowKey: { colHeader: text } },
 * links: { rowKey: href } } (links in t-amendments only). */
const TABLE_IDS = ['t-finder', 't-lofo', 't-h2', 't-h3-components', 't-h3-components-all', 't-h3', 't-spend', 't-safety', 't-gate-rows', 't-gate-checks', 't-amendments', 't-sensitivity'];
/** Every <table ...> tag in the article, however written, must be exactly <table id="ID"> for a results-table id, and each
 * id must appear exactly once; any other table, quoting, attribute or duplicate fails. */
function checkTableTags(art) {
  const tags = [...art.matchAll(/<table\b[^>]*>/gi)].map(m => m[0]);
  for (const t of tags) assert.match(t, /^<table id="[a-z0-9-]+">$/, `a table tag written otherwise: ${t}`);
  assert.deepEqual(tags.map(t => /id="([^"]+)"/.exec(t)[1]), TABLE_IDS, 'exactly the results tables, each once, in order');
}
function table(id, src = note) {
  const art = articleOf(src);
  checkTableTags(art);
  const open = `<table id="${id}">`;
  const at = art.indexOf(open);
  assert.ok(at >= 0 && art.indexOf(open, at + 1) < 0, `the note has exactly one table with id ${id}`);
  const end = art.indexOf('</table>', at);
  assert.ok(end > at, `${id}: the table is closed`);
  const toks = tokenize(art.slice(at, end + '</table>'.length)).filter(t => !('text' in t) || t.text.trim() !== '');
  let k = 0;
  const next = () => toks[k++];
  const peek = () => toks[k]?.tag;
  const tag = want => { const t = next(); assert.ok(t && t.tag === want, `${id}: expected ${want}, got ${JSON.stringify(t?.tag ?? t?.text)}`); };
  tag(open);
  if (peek() === '<caption>') { tag('<caption>'); textRun(id, next()); tag('</caption>'); }
  tag('<thead>'); tag('<tr>');
  const cols = [];
  while (peek() === '<th scope="col">') { tag('<th scope="col">'); cols.push(textRun(id, next())); tag('</th>'); }
  assert.ok(cols.length >= 2, `${id}: a header row of at least two column headers`);
  tag('</tr>'); tag('</thead>'); tag('<tbody>');
  const rows = {}, links = {};
  while (peek() === '<tr>') {
    tag('<tr>'); tag('<th scope="row">');
    let key, href;
    if (id === 't-amendments') {
      const a = next();
      const link = /^<a href="(\.\.\/data\/planted-fault-replay\/amendment-(\d{2})\.json)">$/.exec(a?.tag ?? '');
      assert.ok(link, `${id}: a row header is the link to its amendment record, got ${JSON.stringify(a?.tag ?? a?.text)}`);
      key = textRun(id, next());
      assert.equal(key, link[2], `${id}: the row's link names its own amendment`);
      href = link[1];
      tag('</a>');
    } else key = textRun(id, next());
    tag('</th>');
    const cells = [];
    while (peek() === '<td>') { tag('<td>'); cells.push(textRun(id, next())); tag('</td>'); }
    tag('</tr>');
    assert.equal(cells.length, cols.length - 1, `${id} ${key}: one row header and one <td> per column header after the first`);
    assert.ok(!(key in rows), `${id}: row ${key} once`);
    rows[key] = Object.fromEntries(cols.slice(1).map((c, n) => [c, cells[n]]));
    if (href) links[key] = href;
  }
  assert.ok(Object.keys(rows).length >= 1, `${id}: at least one body row`);
  tag('</tbody>'); tag('</table>');
  assert.equal(k, toks.length, `${id}: nothing after </table>`);
  return { cols, rows, links };
}
const fmt = n => n.toLocaleString('en-US');

/** Throws unless one pool's resolved-label counts reproduce its published precision numerators and denominators. */
function reconcileLabels(key, l, block) {
  const num = b => Number(b.precisionRaw.split('/')[0]), den = b => Number(b.precisionRaw.split('/')[1]);
  assert.equal(l.matchesOracleReal + l.matchesOracleWrong, l['label:MATCHES-ORACLE'], `${key}: every MATCHES-ORACLE item maps to real or wrong`);
  assert.equal(num(block['as-real']), l['label:REAL-OTHER'] + l.matchesOracleReal, `${key}: as-real numerator`);
  assert.equal(num(block.excluded), l.matchesOracleReal, `${key}: left-out numerator`);
  assert.equal(den(block.excluded), l.matchesOracleReal + l.matchesOracleWrong + l['label:WRONG'], `${key}: left-out denominator`);
  assert.equal(den(block['as-real']), l['label:REAL-OTHER'] + l['label:MATCHES-ORACLE'] + l['label:WRONG'], `${key}: as-real denominator`);
}

test('the cells the parser reads from each results table\'s plain markup are the record\'s values for their row and column', () => {
  const body = articleOf(note);
  assert.doesNotThrow(() => checkTableTags(body), 'exactly the results tables, each once, in order');
  assert.deepEqual(TABLE_IDS, ['t-finder', 't-lofo', 't-h2', 't-h3-components', 't-h3-components-all', 't-h3', 't-spend', 't-safety', 't-gate-rows', 't-gate-checks', 't-amendments', 't-sensitivity']);
  assert.ok(body.length > 1000);
  assert.doesNotMatch(body, /<img\b|<figure\b|<svg\b|<canvas\b/, 'no image in the article');
  assert.doesNotMatch(note, /assets\/planted-fault-replay/, 'no chart asset is referenced');
  const want = {};
  const ft = R.finderTable, V = ['S1', 'S2-raw', 'S2-adj', 'S3'];
  const cell = c => (c.applicable ? `${c.caught}/${c.applicable}` : 'n/a');
  const FIND = { pool: 'Review pool', reader: 'Reader', critic: 'Critic', 'fix-lane (not in the stage enum)': 'Fix lane', 'ci-codeql (not in the stage enum)': 'CI code scanning alert' };
  want['t-finder'] = { cols: ['Original finder', ...V], rows: Object.fromEntries(Object.entries(FIND).map(([k, label]) => [label, Object.fromEntries(V.map(v => [v, cell(ft[k][v])]))])) };
  want['t-finder'].rows.All = Object.fromEntries(V.map(v => [v, cell(Object.values(ft).reduce((t, f) => ({ caught: t.caught + f[v].caught, applicable: t.applicable + f[v].applicable }), { caught: 0, applicable: 0 }))]));
  const lofo = results.postReviewAdditions.leaveOwnFindsOut;
  want['t-lofo'] = { cols: ['Stage', 'Faults scored', 'Caught'], rows: {
    S1: { 'Faults scored': 'not first found by the pool', Caught: `${lofo.S1.caught}/${lofo.S1.applicable}` },
    'S2-raw': { 'Faults scored': 'all (no in-run counterpart found any first)', Caught: `${lofo['S2-raw'].caught}/${lofo['S2-raw'].applicable}` },
    'S2-adj': { 'Faults scored': 'all (no in-run counterpart found any first)', Caught: `${lofo['S2-adj'].caught}/${lofo['S2-adj'].applicable}` },
    S3: { 'Faults scored': 'not first found by the critic', Caught: `${lofo.S3.caught}/${lofo.S3.applicable}` } } };
  const yn = b => (b ? 'yes' : 'no');
  want['t-h2'] = { cols: ['Catch rule', 'Union caught', 'S1 / S2-adj / S3', 'Guard caught', 'Low yield', 'Dominance', 'SUP (i)–(iii)', 'SUP (iv)', 'Verdict'], rows: {} };
  for (const [rule, label] of [['leadBased', 'Blocking findings only'], ['harmonised', 'Every finding']]) {
    const { diagnostics: d, predicates: p, verdict } = R.H2.perCatchRule[rule];
    want['t-h2'].rows[label] = { 'Union caught': `${count(d.U)} in ${d.clustersInU.length} clusters`, 'S1 / S2-adj / S3': ['S1', 'S2-adj', 'S3'].map(x => count(d.catches[x])).join(' / '),
      'Guard caught': `${d.guardCaught.length} of 2`, 'Low yield': yn(p.LY), Dominance: yn(p.DOM), 'SUP (i)–(iii)': d.supParts.i && d.supParts.ii && d.supParts.iii ? 'hold' : 'fail', 'SUP (iv)': yn(d.supParts.iv), Verdict: verdict };
  }
  want['t-h3'] = { cols: ['Real-other findings', 'Eligible components', 'Positive gain', 'Raw precision', 'Pooled gain G', 'Row', 'Verdict'], rows: {} };
  for (const [t, label] of [['as-real', 'Counted as real'], ['excluded', 'Left out']]) {
    const b = R.H3primary[t];
    want['t-h3'].rows[label] = { 'Eligible components': String(b.E), 'Positive gain': String(b.POS), 'Raw precision': b.precisionRaw, 'Pooled gain G': b.G, Row: b.row, Verdict: b.verdict };
  }
  for (const [id, block] of [['t-h3-components', R.H3primary], ['t-h3-components-all', R.H3allItemsSensitivity]]) {
    const a = block['as-real'], e = block.excluded, ks = Object.keys(a.components).sort();
    want[id] = { cols: ['Component', 'Raw items', 'Raw, real-other as real', 'Adjudicated, real-other as real', 'Status, real-other as real', 'Raw, real-other left out', 'Adjudicated, real-other left out', 'Status, real-other left out'], rows: {} };
    ks.forEach((k, i) => {
      const [m, nR, rR, nA, rA] = a.components[k], [m2, nR2, rR2, nA2, rA2] = e.components[k];
      assert.equal(m, m2, `${id} ${k}: the same raw items under both treatments`);
      want[id].rows[k] = { 'Raw items': String(m), 'Raw, real-other as real': `${rR}/${nR}`, 'Adjudicated, real-other as real': `${rA}/${nA}`, 'Status, real-other as real': a.statuses[i],
        'Raw, real-other left out': `${rR2}/${nR2}`, 'Adjudicated, real-other left out': `${rA2}/${nA2}`, 'Status, real-other left out': e.statuses[i] };
    });
  }
  const sp = results.spend;
  want['t-spend'] = { cols: ['Pass', 'Attempts', 'USD'], rows: Object.fromEntries(sp.passes.map(p => [p.pass, { Attempts: fmt(p.attemptsThisPass), USD: p.usdThisPass.toFixed(2) }])) };
  want['t-spend'].rows['Runner-counted total'] = { Attempts: fmt(sp.attempts), USD: sp.usd.toFixed(2) };
  // the t-spend caption holds a USD amount: it is compared, whole block, by checkUsdBlocks
  assert.equal(sp.passes.reduce((a, p) => a + p.attemptsThisPass, 0), sp.attempts);
  const sf = R.safetyFlags;
  want['t-safety'] = { cols: ['Safety flag', 'Count'], rows: { 'Attempts scanned': { Count: fmt(sf.attemptsScanned) }, 'Attempts flagged': { Count: String(sf.flaggedAttempts) },
    'Stages with a flag': { Count: String(Object.keys(sf.byStage).length) }, 'Engine roles with a flag': { Count: String(Object.keys(sf.byRole).length) }, 'Subject groups with a flag': { Count: String(Object.keys(sf.bySubjectGroup).length) } } };
  const A = R.descriptiveGateAppendix, by = {};
  for (const r of A.rows) { const k = r.outcomeKnownInAdvance === true ? 'known in advance' : 'determinable in advance, not computed'; (by[r.entryVerdict] ??= {})[k] = (by[r.entryVerdict][k] ?? 0) + 1; }
  want['t-gate-rows'] = { cols: ['Entry verdict', 'Rows', 'Outcome'], rows: Object.fromEntries(Object.entries(by).map(([v, o]) => [v, { Rows: String(Object.values(o).reduce((a, b) => a + b, 0)), Outcome: Object.entries(o).sort(([x], [y]) => (x < y ? -1 : 1)).map(([x, n]) => `${x} ${n}`).join(', ') }])) };
  const iu = A.subjectIntroducedUnbound;
  want['t-gate-checks'] = { cols: ['Check', 'Count'], rows: {
    ...Object.fromEntries(Object.entries(A.perCheckCountsOverOdinRndSubjects).map(([k, v]) => [k, { Count: Object.entries(v).map(([a, n]) => `${a} ${n}`).join(', ') }])),
    'Introduced unbound anchors': { Count: `none on ${iu.emptyList} subjects, some on ${iu.nonEmpty}, not computed on ${iu.null}` },
    ...Object.fromEntries(Object.entries(A.otherSubjectFlags).map(([k, v]) => [`${k} flags on other subjects`, { Count: `FP ${v.FP}, KNOWN-FAULT ${v['KNOWN-FAULT']}` }])) } };
  const sc = results.postReviewAdditions.completionRuleSensitivity.scenarios;
  const h2c = x => (x.H2predicates.leadBased.GM ? `${x.H2perCatchRule.leadBased}; guard cells MISSING, DOM holds` : x.H2perCatchRule.leadBased);
  want['t-sensitivity'] = { cols: ['Scored', 'H2, both catch rules', 'H3 counted as real / left out', 'All-items H3', 'Recall raw / adjudicated'], rows: Object.fromEntries(
    [['As published', 'asPublished'], ['Without R-M and R-N', 'withoutRMRN'], ['Without R-P and R-Q (and R-O)', 'withoutRPRQ'], ['Without any of them', 'withoutAny']].map(([label, k]) => {
      const x = sc[k], r = x.h3Recall.primary;
      return [label, { 'H2, both catch rules': h2c(x), 'H3 counted as real / left out': `${x.H3primary.asReal} / ${x.H3primary.excluded}`, 'All-items H3': `${x.H3allItems.asReal} / ${x.H3allItems.excluded}`, 'Recall raw / adjudicated': `${r.rawCaught} / ${r.adjudicatedCaught} of ${r.denominator}` }];
    })) };
  for (const [id, w] of Object.entries(want)) {
    const t = table(id);
    assert.deepEqual(t.cols, w.cols, `${id}: column headers`);
    assert.deepEqual(t.rows, w.rows, `${id}: every cell, by row and column`);
  }
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const am = { cols: ['No.', 'Written', 'Gate', "What it did (the record's title)"], rows: {} };
  for (let n = 1; n <= 13; n++) {
    const id = String(n).padStart(2, '0'), a = json(`amendment-${id}`);
    const [, month, day, hhmm] = /^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(a.writtenAt);
    am.rows[id] = { Written: `${Number(day)} ${MONTHS[Number(month) - 1]} ${hhmm}`, Gate: a.go ? 'GO' : 'NO-GO', "What it did (the record's title)": a.title.replace(/^Amendment \d{2}: /, '') };
    assert.match(a.title, new RegExp(`^Amendment ${id}: `));
  }
  const tam = table('t-amendments');
  assert.deepEqual(tam.cols, am.cols, 't-amendments: column headers');
  assert.deepEqual(tam.rows, am.rows, 't-amendments: every cell, by row and column');
  // the links are read from the parsed rows only (the grammar requires one per row header), never from the page
  assert.deepEqual(tam.links, Object.fromEntries(Object.keys(am.rows).map(id => [id, `../data/planted-fault-replay/amendment-${id}.json`])), 't-amendments: each row header links its own record');
});

test('the matcher decodes entities and narrow spaces before matching, so these cases cannot hide a longer number', () => {
  for (const [text, want] of [['failed on 38,&#48;00 subjects', 'failed on 38,'], ['failed on 38&#8239;000', 'failed on 38'], ['of 41&nbsp;000', 'of 41'], ['is 2&#54;0;', 'is 26'], ['USD 291.33&#x30;', 'USD 291.33']]) {
    assert.equal(within(text, want), false, `${JSON.stringify(want)} must not be found in ${JSON.stringify(text)}`);
  }
  for (const [text, want] of [['failed on 38, and', 'failed on 38,'], ['10 x 20 &gt;= 10', '10 x 20 >= 10'], ['of 41.', 'of 41']]) assert.equal(within(text, want), true);
});

test('the label reconciliation refuses a label moved between classes, and the matcher reads through tags and unknown entities', () => {
  const L0 = results.postReviewAdditions.h3ResolvedLabels.primary;
  assert.doesNotThrow(() => reconcileLabels('primary', L0, R.H3primary));
  const L = structuredClone(L0);
  L['label:WRONG'] -= 1; L['label:MATCHES-ORACLE'] += 1;           // one WRONG label moved to MATCHES-ORACLE
  assert.throws(() => reconcileLabels('primary', L, R.H3primary), /every MATCHES-ORACLE item maps to real or wrong/);
  const M = structuredClone(L0);
  M.matchesOracleReal += 1; M.matchesOracleWrong -= 1;               // one wrong oracle match recounted as real
  assert.throws(() => reconcileLabels('primary', M, R.H3primary), /numerator/);
  for (const [text, want] of [['failed on 38,<span>000</span> subjects', 'failed on 38,'], ['38&ThinSpace;000', '38'], ['38&hairsp;000', '38'], ['2<b>6</b>0', '26'], ['USD 0.<ins>50</ins>.', 'USD 0'], ['USD 0<foo>.50</foo>', 'USD 0'], ['of 4<x-y>1</x-y>0', 'of 41'], ['failed on 38,<wbr>000', 'failed on 38,'], ['USD 0.<p-cost>50</p-cost>.', 'USD 0'], ['of 4<pre-x>1</pre-x>0', 'of 41']]) {
    assert.equal(within(text, want), false, `${JSON.stringify(want)} must not be found in ${JSON.stringify(text)}`);
  }
});

test('the grammar refuses every must-fail fixture the reviews named, and reads the unmodified tables', (t) => {
  const S0 = note.slice(note.indexOf('<table id="t-safety">'), note.indexOf('</table>', note.indexOf('<table id="t-safety">')) + 8);
  const cap = /<caption>[^<]*<\/caption>/.exec(S0)[0];
  const head = '<thead><tr><th scope="col">Safety flag</th><th scope="col">Count</th></tr></thead>';
  const row = '<tr><th scope="row">Attempts flagged</th><td>0</td></tr>';
  assert.ok(S0.includes(head) && S0.includes(row));
  const fix = edit => { const t = edit(S0); assert.notEqual(t, S0, 'fixture changes the table'); return note.replace(S0, t); };
  const pageFixtures = {
    'row 2b7015c0 item 1: a nested <article></article> before a single-quoted duplicate t-safety table': note.replace(S0, `${S0}<article></article><table id='t-safety'>${S0.slice('<table id="t-safety">'.length).replace('<td>0</td>', '<td>999</td>')}`),
    'row f887266e item 3: U+00A0 after a block tag name (HTML reads <p\u00a0class=...> as an unknown inline tag)': note.replace('engine A and B costs are recorded at USD 0.', 'engine A and B costs are recorded at USD 0.<p\u00a0class="article-note">50</p>.'),
    'row 2b7015c0 item 3: <p-cost> around digits in the article': note.replace('engine A and B costs are recorded at USD 0.', 'engine A and B costs are recorded at USD 0.<p-cost>50</p-cost>.'),
    'an <ins> element in the article': note.replace('engine A and B costs are recorded at USD 0.', 'engine A and B costs are recorded at USD 0.<ins>50</ins>.'),
    'a <wbr> element in the article': note.replace('engine A and B costs are recorded at USD 0.', 'engine A and B costs are recorded at USD 0<wbr>.'),
    'an <x-y> custom element in the article': note.replace(S0, `<x-y>${S0}</x-y>`),
    'an unknown attribute on <p>': note.replace('<p id="result">', '<p id="result" data-x="1">'),
    'a second </article>': note.replace('</article>', '</article></article>'),
    'an <article> with different spacing and case': note.replace(S0, `${S0}< ARTICLE >`),
    'row 7225c6a5 item 1: a second t-safety table with single-quoted id': note.replace(S0, `${S0}<table id='t-safety'>${S0.slice('<table id="t-safety">'.length).replace('<td>0</td>', '<td>999</td>')}`),
    'a table with its id after another attribute': note.replace(S0, S0.replace('<table id="t-safety">', '<table class="x" id="t-safety">')),
    'an extra table with no id': note.replace(S0, `${S0}<table><tbody><tr><td>999</td></tr></tbody></table>`),
    'row 1fe7780b item 5: an extra <td>Other</td> between the column headers': fix(t => t.replace('<th scope="col">Safety flag</th>', '<th scope="col">Safety flag</th><td>Other</td>')),
    'row 1fe7780b item 6: a body row wrapped in an HTML comment': fix(t => t.replace(row, `<!-- ${row} -->`)),
    'row f0c53e3f item 25: a column header after the header row, inside <thead>': fix(t => t.replace('</tr></thead>', '</tr><th scope="col">Count (thousands)</th></thead>')),
    'row c29a39e3 item 26: structural tags inside <caption>': fix(t => t.replace(cap, '<caption>x<thead><tr><th scope="col">Safety flag</th><th scope="col">Thousands</th></tr></thead></caption>')),
    'a <thead> repeated after the <tbody>': fix(t => t.replace('</tbody>', `</tbody>${head}`)),
    'a <tr> directly in <table>, before the <thead>': fix(t => t.replace('<thead>', `${row}<thead>`)),
    'a tag inside a <td>': fix(t => t.replace(row, '<tr><th scope="row">Attempts flagged</th><td><span>0</span></td></tr>')),
    'a column header inside the body': fix(t => t.replace(row, `${row}<tr><th scope="col">Attempts flagged</th><td>999</td></tr>`)),
    'stray text between body rows': fix(t => t.replace(row, `${row}stray`)),
    'stray text between </thead> and <tbody>': fix(t => t.replace('</thead><tbody>', '</thead>x<tbody>')),
    'an attribute on a row': fix(t => t.replace(row, row.replace('<tr>', '<tr class="extra">'))),
    'an entity outside the allowlist in a cell': fix(t => t.replace(row, row.replace('<td>0</td>', '<td>3&ThinSpace;398</td>'))),
    'a row one cell short': fix(t => t.replace(row, '<tr><th scope="row">Attempts flagged</th></tr>')),
    'a row one cell long': fix(t => t.replace(row, '<tr><th scope="row">Attempts flagged</th><td>0</td><td>9</td></tr>')),
    'the row header after its cell': fix(t => t.replace(row, '<tr><td>0</td><th scope="row">Attempts flagged</th></tr>')),
    'row 01a38448 item 2: a stray </p> in the article': note.replace('engine A and B costs are recorded at USD 0.', 'engine A and B costs are recorded at USD 0.</p>'),
    'row 01a38448 item 2: a stray </table> after a table': note.replace(S0, `${S0}</table>`),
  };
  // USD: every block that mentions USD is compared whole (checkUsdBlocks); each fixture edits one USD block
  const sub = (from, to) => { assert.ok(note.includes(from), `fixture anchor: ${from}`); return note.replace(from, to); };
  const LIM = 'engine A and B costs are recorded at USD 0.', FOOT = 'Runner-counted spend USD 291.33 of', CAPS = 'Caps of 4,000 attempts and USD 350.';
  const usdFixtures = {
    'row 1fe7780b item 7: USD 0&#46;50 in the Limits occurrence of USD 0': sub(LIM, 'engine A and B costs are recorded at USD 0&#46;50.'),
    'row 201ff8b7 item 84: a zero-width space (&#8203;) inside an amount': sub(LIM, 'engine A and B costs are recorded at USD 0.&#8203;50.'),
    'row 201ff8b7 item 84: a word joiner (&#x2060;) inside an amount': sub(FOOT, 'Runner-counted spend USD 291.&#x2060;33 of'),
    'row 201ff8b7 item 84: a zero-width no-break space (&#xFEFF;) inside an amount': sub(CAPS, 'Caps of 4,000 attempts and USD 35&#xFEFF;0.'),
    'a raw U+200B inside an amount': sub(LIM, 'engine A and B costs are recorded at USD 0.​50.'),
    'a raw U+2060 inside an amount': sub(FOOT, 'Runner-counted spend USD 291.⁠33 of'),
    'a raw U+FEFF inside an amount': sub(CAPS, 'Caps of 4,000 attempts and USD 35﻿0.'),
    'a semicolon-less &#8203 inside an amount': sub(LIM, 'engine A and B costs are recorded at USD 0&#8203.50.'),
    'a named &ZeroWidthSpace; inside an amount': sub(LIM, 'engine A and B costs are recorded at USD 0.&ZeroWidthSpace;50.'),
    'an amount continued inside an allowed inline tag (<em>)': sub(LIM, 'engine A and B costs are recorded at USD 0.<em>50</em>.'),
    'an amount continued after a space (a sentence split would pass it)': sub(LIM, 'engine A and B costs are recorded at USD 0. 50.'),
    'a USD block dropped': sub(LIM, 'engine A and B costs are recorded at no cost.'),
  };
  // markup around the USD blocks: the page outside the article may not mention USD at all (the article's blocks are the
  // only USD text), and the article must be well nested
  const outsideFixtures = {
    'row 01a38448 item 1: USD split by an inline tag after the article': sub('</article>', '</article><p>Spend US<em>D</em> 999.</p>'),
    'row 01a38448 item 2: an unmatched </td> splitting USD in the article, outside a table': sub('</article>', '<p>Spend US</td>D 999.</p></article>'),
    'row 211744e0 item P1: a > inside a quoted attribute value, splitting USD after the article': sub('</article>', '</article><p>Spend US<em title=">">D</em> 999.</p>'),
    'row 211744e0 item P2: a paired <td></td> splitting USD in the article, outside a table': sub('</article>', '<p>Spend US<td></td>D 999.</p></article>'),
    'a <tr> inside a <p> in the article': sub('</article>', '<p>Spend<tr></tr> 0.</p></article>'),
    'a <th> directly inside a <table>': sub('<table id="t-safety">', '<table id="t-safety"><th scope="col">Spend</th>'),
    'an <li> directly inside a <p>': sub('</article>', '<p>Spend<li>US</li>D 999.</p></article>'),
    'row ff07b04f item 2: NUL inside a USD amount in the article': sub(LIM, 'engine A and B costs are recorded at USD 0.\u000050.'),
    'row ff07b04f item 2: NUL splitting USD after the article': sub('</article>', '</article><p>Spend US\u0000D 999.</p>'),
    'row ff07b04f item 2: U+0001 splitting USD after the article': sub('</article>', '</article><p>Spend US\u0001D 999.</p>'),
    'row ff07b04f item 2: U+007F splitting USD in the article': sub('</article>', '<p>Spend US\u007fD 999.</p></article>'),
    'row ff07b04f item 2: U+0085 splitting USD after the article': sub('</article>', '</article><p>Spend US\u0085D 999.</p>'),
    'a form feed inside a tag outside the article': sub('<main id="main"', '<main\fid="main"'),
    'a lone surrogate after the article': sub('</article>', '</article><p>Spend US\ud800D 999.</p>'),
    'a noncharacter (U+FFFE) after the article': sub('</article>', '</article><p>Spend US￾D 999.</p>'),
    'a noncharacter (U+10FFFF) in an attribute value outside the article': sub('<main id="main"', '<main id="m\u{10ffff}"'),
    'a USD amount added after the article': sub('</article>', '</article><p>Spend USD 999.</p>'),
    'a USD amount added after the article, spelled with an entity': sub('</article>', '</article><p>Spend US&#68; 999.</p>'),
  };
  // amendments: the row header must be the link to its own record, read from the parsed table only
  const H01 = '<th scope="row"><a href="../data/planted-fault-replay/amendment-01.json">01</a></th>';
  const amendmentFixtures = {
    'a plain-text amendment row header': sub(H01, '<th scope="row">01</th>'),
    'row 201ff8b7 item 85: the linked header moved into a comment outside the article, plain 01 in the table': sub(H01, '<th scope="row">01</th>').replace('</article>', `</article><!-- ${H01} -->`),
    'a row header linking another amendment\'s record': sub(H01, H01.replace('amendment-01.json', 'amendment-02.json')),
  };
  const fixtures = [
    ...Object.entries(pageFixtures).map(([name, src]) => [name, src, s => table('t-safety', s)]),
    ...Object.entries(usdFixtures).map(([name, src]) => [name, src, checkUsdBlocks]),
    ...Object.entries(outsideFixtures).map(([name, src]) => [name, src, checkUsdBlocks]),
    ...Object.entries(amendmentFixtures).map(([name, src]) => [name, src, s => table('t-amendments', s)]),
  ];
  for (const [name, src, check] of fixtures) assert.throws(() => check(src), e => e instanceof assert.AssertionError, `must fail: ${name}`);
  // the whole-block comparison alone, with the article's character and tag checks skipped, refuses every USD fixture
  const rawArticle = src => src.slice(src.indexOf('<article'), src.indexOf('</article>'));
  for (const [name, src] of Object.entries(usdFixtures)) assert.notDeepEqual(usdBlocks(rawArticle(src)), expectedUsdBlocks(), `whole-block equality alone: ${name}`);
  assert.deepEqual(usdBlocks(rawArticle(note)), expectedUsdBlocks());
  for (const name of Object.keys(usdFixtures).filter(n => /U\+|&#|&Zero/.test(n))) {
    assert.throws(() => articleOf(usdFixtures[name]), /Cf\/Co\/Cn|an entity outside/, `the character check alone: ${name}`);
  }
  // each review-row 01a38448 case fails for its own reason: the joined visible text, and the nesting check
  // the reviewer's <em> is not a tag the page uses outside the article, so it now fails the page allowlist first; the
  // joined-text checks are shown with tags the page does use there (an inline <strong>, a block <p> inside a <div>)
  assert.throws(() => checkUsdBlocks(outsideFixtures['row 01a38448 item 1: USD split by an inline tag after the article']), /is not one the page uses/);
  assert.throws(() => checkUsdBlocks(sub('</article>', '</article><p>Spend US<strong>D</strong> 999.</p>')), /tags joined/);
  assert.throws(() => checkUsdBlocks(sub('</article>', '</article><div>Spend US<p>D</p> 999.</div>')), /with every tag removed/);
  assert.throws(() => checkUsdBlocks(outsideFixtures['row 01a38448 item 2: an unmatched </td> splitting USD in the article, outside a table']), /does not close the innermost open element/);
  for (const k of ['row 01a38448 item 2: a stray </p> in the article', 'row 01a38448 item 2: a stray </table> after a table']) assert.throws(() => articleOf(pageFixtures[k]), /does not close the innermost open element/, k);
  // review row 211744e0: the quoted > makes the page fail to parse; table-internal elements fail the content model
  assert.throws(() => checkUsdBlocks(outsideFixtures['row 211744e0 item P1: a > inside a quoted attribute value, splitting USD after the article']), /the page does not parse/);
  for (const k of ['row 211744e0 item P2: a paired <td></td> splitting USD in the article, outside a table', 'a <tr> inside a <p> in the article', 'a <th> directly inside a <table>', 'an <li> directly inside a <p>']) {
    assert.throws(() => checkUsdBlocks(outsideFixtures[k]), /it may only be directly inside/, k);
  }
  // review row ff07b04f: controls, lone surrogates and noncharacters are parse errors, in the article and outside it
  for (const k of Object.keys(outsideFixtures).filter(n => /ff07b04f|form feed|surrogate|noncharacter/.test(n))) {
    assert.throws(() => checkPage(outsideFixtures[k]), /the page does not parse/, k);
  }
  // the page grammar also refuses, anywhere on the page: a comment, a single-quoted or unquoted value, an & in a value
  for (const [k, src] of [['a comment after the article', sub('</article>', '</article><!-- x -->')], ['a single-quoted value outside the article', sub('<main id="main"', "<main id='main'")],
    ['an unquoted value outside the article', sub('<main id="main"', '<main id=main')], ['an & in a value outside the article', sub('<main id="main"', '<main id="a&b"')], ['an upper-case tag outside the article', sub('<main id="main"', '<MAIN id="main"')]]) {
    assert.throws(() => checkPage(src), /the page does not parse|the page starts with/, k);
  }
  t.diagnostic(`must-fail fixtures: ${fixtures.length}`);
  // the unmodified note parses, every table and every USD block
  for (const id of TABLE_IDS) assert.doesNotThrow(() => table(id), id);
  assert.doesNotThrow(() => checkUsdBlocks(note));
});
