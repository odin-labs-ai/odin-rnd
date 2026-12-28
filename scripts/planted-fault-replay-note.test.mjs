// EXP 026 (planted-fault replay): the records are pinned and chained, and every number the note's tables state is the
// number results.json holds. The plan was registered privately and published after the run; the note must say so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { KIND_ORDER, PREREG_KIND } from './updates.mjs';
import { KINDS } from './rnd-weekly.mjs';
import { STAGE_LABELS } from '../site/assets/find.mjs';
import { NOTE_PATH, TEMPLATE_ATTRIBUTES, TEMPLATE_CLASSES, TEMPLATE_DIGITS, TEMPLATE_ELEMENTS, TEMPLATE_PATH, assertNoteCurrent, checkNote, checkTemplate, checkTemplateDigits, loadRecords, renderNote, tables } from './planted-fault-replay-note.mjs';
import { BLOCK_TAGS, decodeCharRefs, textOf, tokenize } from './html-text.mjs';

const DIR = 'experiments/planted-fault-replay';
const NOTE = 'site/journal/planted-fault-replay-results.html';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const pinOf = name => readFileSync(`${DIR}/${name}.sha256`, 'utf8').trim().split(/\s+/)[0];
const json = name => JSON.parse(readFileSync(`${DIR}/${name}.json`, 'utf8'));
const note = readFileSync(NOTE, 'utf8');
// noteHas(s): the note contains s, and where s starts or ends with an ASCII letter or digit or . / - _, the note's
// neighbouring character is not an ASCII letter or digit or _, nor a . / - , ' or digit-group mark joined to an ASCII
// letter or digit (",000"; "._" does not count), so "is 26" never matches "is 260" or "is 26.5" and "of 41" never
// "of 410"; a sentence-ending "." ("is 26.") still matches. Only ASCII letters and digits are
// tested: a non-ASCII one next to s ("is 26é") does not stop a match.
const TOKEN = /[A-Za-z0-9_./-]/;
// plain(x): an approximation of the text a reader sees (not an HTML renderer): the shared quote-aware tokenizer
// (scripts/html-text.mjs) reads the tags — a tag whose full name is in BLOCK_TAGS (the note's block and table tags)
// is read as a break (a space); every other tag, known or not, is removed with nothing in its
// place, so text separated only by inline tags is joined ("38,<span>000</span>" and "0.<ins>50</ins>" read as one
// number). Then every character reference written with its ';' is decoded; one without it (such as "&#48", which a
// browser may still show as "0") is left as written. An unknown named one becomes a digit-group mark, so ONE unknown
// spacing entity between digits reads as a digit group, not a break (two in a row are two marks, which the
// boundary check in within() does not join: "38&hairsp;&hairsp;000" matches "38"); no-break or thin spaces are kept as one
// digit-group mark (U+202F) so "38&#8239;000" or "38&nbsp;000" still reads as one number, and runs of space, tab,
// CR and LF become one space (other whitespace, such as a form feed, is kept as written).
// sameRows(got, want, id): a generated table's rows, as [row header, cells] pairs, are exactly want's, in order. Row
// labels must be unique first: compared as an object, a duplicate label would silently overwrite an earlier row.
function sameRows(got, want, id) {
  const labels = got.map(([k]) => k);
  assert.equal(new Set(labels).size, labels.length, `${id}: row labels are unique`);
  assert.equal(got.length, want.length, `${id}: row count`);
  assert.deepEqual(got, want, `${id}: every row in order, every cell`);
}
function plain(x) {
  return decodeCharRefs(textOf(String(x), BLOCK_TAGS))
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
  // the runner's cap-check sentence holds a USD amount: usdSentences() checks it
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

test('the note\'s spend sentences state the record, and the record explains its rounding and its quota refusals', () => {
  const s = results.spend;
  const n = x => x.toLocaleString('en-US');
  // the page is generated (every USD amount is a placeholder filled from the records); these sentences check the binding
  for (const sentence of usdSentences()) assert.ok(noteHas(sentence), sentence);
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
    for (const e of a.corrections.entries) assert.match(e.date, /^2026-12-(1[789]|20)$/);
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
  assert.ok(noteHas('<h2>Corrections, 17 to 20 December 2026</h2>'));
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
  // the canary cost sentence holds USD amounts: usdSentences() checks it
  for (const p of ['experiments/planted-fault-replay/results.json', NOTE]) {
    const text = readFileSync(p, 'utf8');
    assert.doesNotMatch(text, /at most USD|upperBound|upper bound on|upper bound of USD|293\.28|reachedAtUpperBound|USD cap not reached|USD cap was not reached/i, `${p} states no assumed USD upper bound`);
  }
  assert.match(results.spend.capReachedScope, /^runner-only:/);
  assert.ok(!('capReached' in t), 'no single cap verdict for the reconciled total');
  assert.doesNotMatch(note, /no cap was reached|still under both caps/);
  assert.ok(noteHas(`they make ${t.attempts.count.toLocaleString('en-US')} of ${t.attempts.cap.toLocaleString('en-US')} attempts, so the attempt cap was not reached.`));
  // the USD compliance sentence: usdSentences() checks it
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
  for (const e of results.corrections.entries) assert.match(e.date, /^2026-12-(1[789]|20)$/);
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

// ---------------------------------------------------------------- the generated page
// The note is generated (scripts/planted-fault-replay-note.mjs): the committed template holds the prose and markup, and
// every number, USD amount, count, date of the run and table cell is filled from the pinned records. The tests below
// check the committed page is that render byte for byte, the template states no number of its own, and the generator's
// table data equal the record's values, derived here a second time.
const TABLE_IDS = ['t-finder', 't-lofo', 't-h2', 't-h3-components', 't-h3-components-all', 't-h3', 't-spend', 't-safety', 't-gate-rows', 't-gate-checks', 't-amendments', 't-sensitivity'];
const template = readFileSync(TEMPLATE_PATH, 'utf8');
/** The sentences of the note that state a USD amount, each built from the records (they bind each amount's meaning). */
function usdSentences() {
  const s = results.spend, recon = results.postReviewAdditions.capReconciliation, can = recon.canaries, t = recon.total;
  const { A, C, D } = can.byEngine;
  return [
    `Caps of ${fmt(s.attemptCap)} attempts and USD ${s.usdCap}.`,
    `The runner's own cap check counted ${fmt(s.attempts)} of ${fmt(s.attemptCap)} attempts and USD ${s.usd.toFixed(2)} of ${s.usdCap} (runner-only spend); that check never stopped the run.`,
    `The six per-pass USD figures are each rounded to the cent and sum to ${s.usdPassSum.toFixed(2)}; the total is the unrounded run total, ${s.usdUnrounded}, rounded.`,
    `For USD, compliance with the cap is not established: USD ${t.usd.recorded.toFixed(2)} is recorded, but that is a lower bound,`,
    `The recorded canary cost is USD ${C.usdRecorded.toFixed(2)} for engine C and USD ${D.usdRecorded.toFixed(2)} for engine D (unrounded ${C.usdRecordedUnrounded} and ${D.usdRecordedUnrounded}; their sum, ${can.usdRecordedUnrounded}, rounds to the ${can.usdRecorded.toFixed(2)} in the total, while the two rounded subtotals sum to ${(C.usdRecorded + D.usdRecorded).toFixed(2)}).`,
    `Engines A and B run on flat subscriptions and are charged their marginal USD ${A.usdRecorded} by ruling R-G, so the USD figure understates their real cost.`,
    `so the pass rows sum to USD ${s.usdPassSum.toFixed(2)}; the total row is the unrounded run total, ${s.usdUnrounded}, rounded to the cent.`,
    `Raters share engines with stages; engine A and B costs are recorded at USD ${A.usdRecorded}.`,
    `Runner-counted spend USD ${s.usd.toFixed(2)} of a USD ${s.usdCap} cap; with the canary calls, compliance with the USD cap is not established.`,
  ];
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

test('the generator\'s table cells are the record\'s values for their row and column, derived here a second time', () => {
  assert.deepEqual([...template.matchAll(/\{\{table:(t-[a-z0-9-]+)\}\}/g)].map(m => m[1]), TABLE_IDS, 'the template places exactly the results tables, each once, in order');
  const body = note.slice(note.indexOf('<article class="article-body">'), note.indexOf('</article>'));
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
  // "H2, both catch rules": each rule's verdict, and only when its guard cells are MISSING (GM), what its own DOM
  // predicate says; one value when the two rules' cells read the same, both (labelled) when they differ in verdict, in
  // GM, or in DOM while GM holds. DOM is not printed when GM is false, so a DOM difference then is not shown.
  const h2one = (v, p) => (p.GM === true ? `${v}; guard cells MISSING, DOM ${p.DOM === true ? 'holds' : 'does not hold'}` : v);
  const h2c = x => {
    const lead = h2one(x.H2perCatchRule.leadBased, x.H2predicates.leadBased), every = h2one(x.H2perCatchRule.harmonised, x.H2predicates.harmonised);
    return lead === every ? lead : `blocking findings only: ${lead}; every finding: ${every}`;
  };
  want['t-sensitivity'] = { cols: ['Scored', 'H2, both catch rules', 'H3 counted as real / left out', 'All-items H3', 'Recall raw / adjudicated'], rows: Object.fromEntries(
    [['As published', 'asPublished'], ['Without R-M and R-N', 'withoutRMRN'], ['Without R-P and R-Q (and R-O)', 'withoutRPRQ'], ['Without any of them', 'withoutAny']].map(([label, k]) => {
      const x = sc[k], r = x.h3Recall.primary;
      return [label, { 'H2, both catch rules': h2c(x), 'H3 counted as real / left out': `${x.H3primary.asReal} / ${x.H3primary.excluded}`, 'All-items H3': `${x.H3allItems.asReal} / ${x.H3allItems.excluded}`, 'Recall raw / adjudicated': `${r.rawCaught} / ${r.adjudicatedCaught} of ${r.denominator}` }];
    })) };
  const gen = tables(loadRecords());
  for (const [id, w] of Object.entries(want)) {
    assert.deepEqual(gen[id].cols, w.cols, `${id}: column headers`);
    sameRows(gen[id].rows, Object.entries(w.rows), id);
  }
  // must fail: a duplicate row label is never lost in the comparison, whichever copy is wrong
  const dup = structuredClone(gen['t-safety'].rows);
  dup.unshift(['Attempts flagged', { Count: '999' }]);
  assert.throws(() => sameRows(dup, Object.entries(want['t-safety'].rows), 't-safety'), /row labels are unique/);
  assert.throws(() => sameRows([...gen['t-safety'].rows].reverse(), Object.entries(want['t-safety'].rows), 't-safety'), /every row in order/);
  // must fail: the sensitivity cell follows each rule's own GM and DOM, never one rule for both
  const recs2 = loadRecords(), s2 = recs2.results.postReviewAdditions.completionRuleSensitivity.scenarios.withoutRMRN;
  s2.H2predicates.harmonised.DOM = false;
  assert.equal(Object.fromEntries(tables(recs2)['t-sensitivity'].rows)['Without R-M and R-N']['H2, both catch rules'],
    'blocking findings only: INCONCLUSIVE (ascertainment); guard cells MISSING, DOM holds; every finding: INCONCLUSIVE (ascertainment); guard cells MISSING, DOM does not hold');
  s2.H2predicates.leadBased.DOM = false;
  assert.equal(Object.fromEntries(tables(recs2)['t-sensitivity'].rows)['Without R-M and R-N']['H2, both catch rules'], 'INCONCLUSIVE (ascertainment); guard cells MISSING, DOM does not hold');
  s2.H2perCatchRule.harmonised = 'REFUTED';
  assert.match(Object.fromEntries(tables(recs2)['t-sensitivity'].rows)['Without R-M and R-N']['H2, both catch rules'], /^blocking findings only: INCONCLUSIVE \(ascertainment\);.*; every finding: REFUTED; guard cells MISSING, DOM does not hold$/);
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const am = { cols: ['No.', 'Written', 'Gate', "What it did (the record's title)"], rows: {} };
  for (let n = 1; n <= 13; n++) {
    const id = String(n).padStart(2, '0'), a = json(`amendment-${id}`);
    const [, month, day, hhmm] = /^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(a.writtenAt);
    am.rows[id] = { Written: `${Number(day)} ${MONTHS[Number(month) - 1]} ${hhmm}`, Gate: a.go ? 'GO' : 'NO-GO', "What it did (the record's title)": a.title.replace(/^Amendment \d{2}: /, '') };
    assert.match(a.title, new RegExp(`^Amendment ${id}: `));
  }
  const tam = gen['t-amendments'];
  assert.deepEqual(tam.cols, am.cols, 't-amendments: column headers');
  assert.deepEqual(tam.rows.map(([id]) => id), Object.keys(am.rows).sort(), 't-amendments: rows 01 to 13 in order');
  sameRows(tam.rows, Object.keys(am.rows).sort().map(id => [id, am.rows[id]]), 't-amendments');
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

test('the committed note is the generator\'s render of the template and the records, byte for byte', () => {
  assert.doesNotThrow(() => assertNoteCurrent());
  const recs = loadRecords();
  assert.doesNotThrow(() => checkNote(note, template, recs));
  // any edit to the page itself fails checkNote, whatever its characters: a digit, an invisible joiner, a control
  // character, a comment, markup outside the article
  for (const [name, edited] of [
    ['an amount changed', note.replace('USD 0.</li>', 'USD 0.50.</li>')],
    ['U+034F inside USD', note.replace('USD 0.</li>', 'US\u034fD 999. USD 0.</li>')],
    ['NUL inside USD', note.replace('</article>', '<p>Spend US\u0000D 999.</p></article>')],
    ['a comment after the article', note.replace('</article>', '</article><!-- USD 999 -->')],
    ['a cell outside a table', note.replace('</article>', '<p>Spend US<td></td>D 999.</p></article>')],
  ]) {
    assert.notEqual(edited, note, name);
    assert.throws(() => checkNote(edited, template, recs), e => e instanceof assert.AssertionError, `must fail: ${name}`);
  }
});

test('the template passes its own checks: characters, entities, braces, USD binding and placeholder adjacency', () => {
  assert.doesNotThrow(() => checkTemplate(template));
  assert.doesNotThrow(() => checkTemplate(template.replace('</article>', '<p>{{defects}} faults in 0/0</p>' + '</article>')));
  const recs = loadRecords();
  const prose = 'engine A and B costs are recorded at USD {{usdA}}.';
  for (const [name, edited, why] of [
    ['a comment', template.replace('</article>', '<!-- x --></article>'), /the template uses the element <!-->, outside TEMPLATE_ELEMENTS/],
    ['a bogus closing tag', template.replace('</article>', '</ p></article>'), /the template uses the element <\/>, outside TEMPLATE_ELEMENTS/],
    ['a placeholder before an identifier digit', template.replace('</article>', '<p>{{defects}}0/0</p>' + '</article>'), /runs into a digit/],
    ['a placeholder after an identifier digit', template.replace('</article>', '<p>0/0{{defects}}</p>' + '</article>'), /runs into a digit/],
    ['a placeholder before a decimal digit', template.replace('</article>', '<p>{{defects}}.5 faults</p>' + '</article>'), /runs into a digit/],
    ['a placeholder after a digit and comma', template.replace('</article>', '<p>2,{{defects}} faults</p>' + '</article>'), /runs into a digit/],
    ['a placeholder beside an attribute digit', template.replace('</article>', '<p/ aria-label="{{defects}}0">x</p>' + '</article>'), /runs into a digit/],
    ['script text', template.replace('</article>', '<p>USD <script>x</script>{{defects}}</p>' + '</article>'), /the template uses the element <script>, outside TEMPLATE_ELEMENTS/],
    ['hidden text', template.replace('</article>', '<p>USD <span hidden>x</span>{{defects}}</p>' + '</article>'), /the template uses the attribute hidden, outside TEMPLATE_ATTRIBUTES/],
    ['a title in the body', template.replace('</article>', '<p>USD <title>x</title>{{defects}}</p>' + '</article>'), /the template has a title element outside the head/],
    ['template text', template.replace('</article>', '<p>USD <template>x</template>{{defects}}</p>' + '</article>'), /the template uses the element <template>, outside TEMPLATE_ELEMENTS/],
    ['a hidden class', template.replace('</article>', '<p>USD <span class="sr-only">x</span>{{defects}}</p>' + '</article>'), /the template uses the class sr-only, outside TEMPLATE_CLASSES/],
    ['aria-hidden text', template.replace('</article>', '<p>USD <span aria-hidden="true">x</span>{{defects}}</p>' + '</article>'), /the template uses the attribute aria-hidden, outside TEMPLATE_ATTRIBUTES/],
    ['a class placeholder', template.replace('class="article-body"', 'class="{{defects}}"'), /a placeholder inside a class value/],
    ['an inline style', template.replace('</article>', '<p STYLE="display:none">x</p>' + '</article>'), /the template uses inline styling/],
    ['a style element', template.replace('</article>', '<style></style>' + '</article>'), /the template uses inline styling/],
    ['no title', template.replace(/<title>.*?<\/title>/s, ''), /exactly one title element in the head/],
    ['a second title in the head', template.replace('</head>', '<title>x</title></head>'), /the template has a title element outside the head/],
    ['adjacency through block tags', template.replace('</article>', '<p>{{defects}}</p><p>{{controls}}</p>' + '</article>'), /they would render as one number/],
    ['USD across a block boundary', template.replace('</article>', '<div>U<p>S</p>D {{defects}}</div>' + '</article>'), /not a USD amount/],
    // the reviewer's two inputs: CSS makes a block tag inline, so "USD 39" and "3962" would display
    ['USD joined by inline styling', template.replace('</article>', '<div>U<p style="display:inline">S</p>D {{defects}}</div>' + '</article>'), /the template uses inline styling/],
    ['two placeholders joined by inline styling', template.replace('</article>', '<div>{{defects}}<p style="display:inline">{{controls}}</p></div>' + '</article>'), /the template uses inline styling/],
    ['an invisible joiner inside USD', template.replace(prose, 'engine A and B costs are recorded at US\u034fD {{defects}}.'), /a character outside the template's set/],
    ['a no-break space', template.replace(prose, 'engine A and B costs are recorded at USD\u00a0{{usdA}}.'), /a character outside the template's set/],
    ['a control character', template.replace(prose, 'engine A and B costs are recorded at US\u0000D {{usdA}}.'), /a character outside the template's set/],
    ['a named entity outside the list', template.replace(prose, 'engine A and B costs are recorded at USD&nbsp;{{usdA}}.'), /an entity outside/],
    ['USD before a count', template.replace(prose, 'engine A and B costs are recorded at USD {{defects}}.'), /not a USD amount/],
    ['USD before a count, through a tag', template.replace(prose, 'engine A and B costs are recorded at usd <em>{{defects}}</em>.'), /not a USD amount/],
    // the check reads decoded text: "&lt;" renders "<", so "USD &lt; {{defects}}" reads "USD < 39"
    ['USD before a count, through an entity', template.replace(prose, 'engine A and B costs are recorded at USD &lt; {{defects}}.'), /not a USD amount/],
    ['USD before a count, through an entity and a tag', template.replace(prose, 'engine A and B costs are recorded at USD &gt;<em> {{defects}}</em>.'), /not a USD amount/],
    // attribute values are checked too: the page's description is text a reader (and a search engine) sees
    ['USD in an attribute after a slash', template.replace('</article>', '<p/ aria-label="USD {{defects}}">x</p>' + '</article>'), /not a USD amount/],
    ['two placeholders in an attribute after a slash', template.replace('</article>', '<p/ aria-label="{{defects}},{{controls}}">x</p>' + '</article>'), /they would render as one number/],
    ['USD before a count, in an attribute', template.replace('content="A replay of our own AI review stages on {{defects}} faults', 'content="A replay of our own AI review stages at USD {{defects}} on faults'), /not a USD amount/],
    // two placeholders with at most one "." or "," between them render as one number no record holds
    ['an amount built from two placeholders', template.replace(prose, 'engine A and B costs are recorded at USD {{usdCap}}.{{defects}}.'), /they would render as one number/],
    ['a count built from two placeholders', template.replace('So we took {{defects}} faults', 'So we took {{defects}}{{controls}} faults'), /they would render as one number/],
    ['two placeholders in an attribute', template.replace('content="A replay of our own AI review stages on {{defects}} faults', 'content="A replay of our own AI review stages on {{defects}},{{controls}} faults'), /they would render as one number/],
    // a placeholder inside extra braces renders with a literal brace ("{39}")
    ['a placeholder in triple braces', template.replace('So we took {{defects}} faults', 'So we took {{{defects}}} faults'), /directly preceded by \{ or followed by \}/],
    ['a stray brace', template.replace('So we took {{defects}} faults', 'So we took {{defects}} } faults'), /well-formed placeholder/],
  ]) {
    assert.ok(template.includes(prose) && edited !== template, name);
    assert.throws(() => checkTemplate(edited), why, `must fail: ${name}`);
    // checkNote must refuse for the template's own reason, on the page the edited template renders (so byte
    // equality holds and only the template check can refuse); the committed page stands in only where the edited
    // template does not render at all.
    let page;
    try { page = renderNote(edited, recs); } catch { page = note; }
    assert.throws(() => checkNote(page, edited, recs), why, `checkNote fails for the template's reason: ${name}`);
  }
});

test('the markup allowlists are exactly what the committed template uses', () => {
  const tags = tokenize(template).filter(t => t.kind === 'tag' && !t.closing);
  const attrs = tags.filter(t => t.name !== '!doctype').flatMap(t => t.attrs);
  const unique = xs => [...new Set(xs)];
  assert.deepEqual([TEMPLATE_ELEMENTS, TEMPLATE_ATTRIBUTES, TEMPLATE_CLASSES], [
    unique(tags.map(t => t.name)),
    unique(attrs.map(([n]) => n.toLowerCase())),
    unique(attrs.filter(([n]) => n.toLowerCase() === 'class').flatMap(([, v]) => v.split(/\s+/).filter(Boolean))),
  ]);
  for (const list of [TEMPLATE_ELEMENTS, TEMPLATE_ATTRIBUTES, TEMPLATE_CLASSES]) assert.ok(Object.isFrozen(list));
});

test('the template states no number of its own: outside its placeholders every digit is an allowlisted identifier', () => {
  assert.doesNotThrow(() => checkTemplateDigits(template));
  // must fail: a literal amount or count anywhere in the template, in prose, in an attribute, in another script or by entity
  const prose = 'engine A and B costs are recorded at USD {{usdA}}.';
  assert.ok(template.includes(prose));
  for (const [name, edited] of [
    ['a literal USD 999', template.replace(prose, 'engine A and B costs are recorded at USD 999.')],
    ['a literal count', template.replace('So we took {{defects}} faults', 'So we took 39 faults')],
    ['a count in an attribute', template.replace('aria-label="Safety flags"', 'aria-label="Safety flags (39)"')],
    ['a digit in another script', template.replace(prose, 'engine A and B costs are recorded at USD \u0669.')],
    ['a superscript digit', template.replace(prose, 'engine A and B costs are recorded at USD \u00b9.')],
    ['an allowlisted id with a digit attached', template.replace('EXP 026', 'EXP 0260')],
    ['a role id with a digit attached', template.replace(' S1,', ' S12,')],
  ]) {
    assert.notEqual(edited, template, name);
    assert.throws(() => checkTemplateDigits(edited), e => e instanceof assert.AssertionError, `must fail: ${name}`);
    assert.throws(() => checkTemplate(edited), e => e instanceof assert.AssertionError, `checkTemplate fails too: ${name}`);
  }
  assert.throws(() => checkTemplate(template.replace(prose, 'engine A and B costs are recorded at USD &#57;.')), /an entity outside/, 'a numeric character reference');
  // each allowlist entry matches its identifier and nothing longer
  for (const [ok, bad] of [['EXP 026', 'EXP 0261'], ['S1', 'S10'], ['R3', 'R30'], ['H2', 'H23'], ['D1', 'D12'], ['<h2>', '<h22>'], ['t-h3', 't-h30'], ['tabindex="0"', 'tabindex="00"'], ['RESEARCH NOTE / 015', 'RESEARCH NOTE / 0150'], ['0/0', '10/0']]) {
    assert.doesNotThrow(() => checkTemplateDigits(ok), ok);
    assert.throws(() => checkTemplateDigits(bad), e => e instanceof assert.AssertionError, bad);
  }
  assert.equal(TEMPLATE_DIGITS.length, 22, 'the allowlist is the reviewed list');
});

test('the shared tokenizer reads quoted ">" as attribute text and refuses an unterminated tag or quote', () => {
  assert.deepEqual(tokenize('<p/ aria-label="a">x</p>')[0].attrs, [['aria-label', 'a']]);
  assert.deepEqual(tokenize('<a / href=x/y title="t">')[0].attrs, [['href', 'x/y'], ['title', 't']]);
  assert.equal(tokenize('<br/>')[0].name, 'br');
  assert.deepEqual(tokenize('<a title="x > y" href=\'z\'>t</a>').map(t => (t.kind === 'text' ? t.text : [t.name, t.closing, t.attrs])),
    [['a', false, [['title', 'x > y'], ['href', 'z']]], 't', ['a', true, []]]);
  assert.equal(textOf('a<p>b</p>c<em>d</em>e'), 'a b cde');
  assert.equal(textOf('EXP 026<!-- > -->0'), 'EXP 0260');
  assert.equal(textOf("<!-- ' -->x '>"), "x '>");
  assert.equal(textOf('a<!-->b'), 'ab');
  assert.equal(textOf('a<!--->b'), 'ab');
  assert.equal(textOf('a<!-- x --!>b'), 'ab');
  assert.equal(textOf('a</ p>b'), 'ab');
  assert.equal(tokenize('a</ p>b')[1].name, '/');
  assert.equal(textOf('a</>b'), 'ab');
  assert.throws(() => tokenize('a<!-- x'), /an unterminated comment/);
  assert.throws(() => tokenize("a<!x ' >b"));
  assert.deepEqual(tokenize("<!-- ' -->")[0], { kind: 'tag', name: '!--', closing: false, attrs: [], raw: "<!-- ' -->" });
  assert.deepEqual(tokenize('</ p>')[0], { kind: 'tag', name: '/', closing: false, attrs: [], raw: '</ p>' });
  assert.deepEqual(tokenize('<!DOCTYPE html>')[0], { kind: 'tag', name: '!doctype', closing: false, attrs: [['html', null]], raw: '<!DOCTYPE html>' });
  assert.equal(tokenize('<?NAME>')[0].name, '?name');
  assert.equal(textOf('a<!x>b<?x>c'), 'abc');
  assert.equal(textOf('a<!-- x --!>b-->c'), 'ab-->c');
  assert.equal(textOf('a<!-- x -->b--!>c'), 'ab--!>c');
  for (const bad of ["<!x '>", '<?x " >', "</ '>"]) assert.throws(() => tokenize(bad), /a quote/);
  for (const bad of ['<!x', '<?x', '</ p']) assert.throws(() => tokenize(bad), /an unterminated tag/);
  // one decoding pass: a reference's output is never read again ("&#x26;#48;" displays "&#48;", not "0")
  assert.equal(decodeCharRefs('&#x26;#48;'), '&#48;');
  assert.equal(decodeCharRefs('&amp;#48;'), '&#48;');
  assert.equal(decodeCharRefs('&#38;lt;'), '&lt;');
  assert.equal(decodeCharRefs('&#48;&#x31;&amp;'), '01&');
  assert.equal(decodeCharRefs('&sup2;'), ' ');
  assert.equal(decodeCharRefs('&constructor;'), ' ');
  assert.equal(decodeCharRefs('&toString;'), ' ');
  assert.equal(decodeCharRefs('&__proto__;'), '&__proto__;', 'a name must start with a letter, as in HTML');
  assert.equal(decodeCharRefs('&hasOwnProperty;'), '\u202f');
  assert.equal(decodeCharRefs('&frac12;x'), ' x');
  assert.equal(textOf('1 < 2'), '1 < 2', 'a "<" before a space starts no tag');
  for (const bad of ['text <p class="x', 'text <p', '<a title=\'x>']) assert.throws(() => tokenize(bad), /an unterminated/, bad);
  // the reviewer's CodeQL shape: a pattern that strips "<...>" once can re-join pieces into a tag it then misses. The
  // tokenizer reads the source once and never re-reads its output, so pieces that join only after a tag is removed
  // ("<<b>script>" leaves the text "<script>") stay text: every tag in the source is read as a tag
  assert.equal(textOf('<scr<script>ipt>x'), 'ipt>x', 'one pass of tokens, no re-joined tag');
});

test('the generator fails closed: an unknown or unused placeholder, or a missing table, does not render', () => {
  const recs = loadRecords();
  assert.throws(() => renderNote(template.replace('{{defects}} faults some', '{{notARecordField}} faults some'), recs), /unknown placeholder/);
  assert.throws(() => renderNote(template.replaceAll('{{usdA}}', 'nothing'), recs), /never used/);
  assert.throws(() => renderNote(template.replace('{{table:t-safety}}', ''), recs), /never placed/);
  assert.throws(() => renderNote(template.replace('{{defects}} faults some', '{{ defects }} faults some'), recs), /well-formed placeholder/);
  assert.deepEqual(Object.keys(recs.am).map(Number), Array.from({ length: readdirSync(DIR).filter(f => /^amendment-\d{2}\.json$/.test(f)).length }, (_, i) => i + 1), 'every amendment file is read, 01 to N');
  assert.equal(NOTE_PATH, NOTE);
});
