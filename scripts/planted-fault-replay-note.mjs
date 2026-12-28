// EXP 026 (planted-fault replay): the research note site/journal/planted-fault-replay-results.html is generated, never
// hand-written. renderNote() fills the committed template (TEMPLATE_PATH: the prose and markup, with named
// placeholders) from the pinned records: every number written in digits on the page (counts, USD amounts, dates and
// times of the run, table cells) comes from experiments/planted-fault-replay/{preregistration,amendment-NN,results}.json
// through values() and tables() below. Counts written as words ("thirteen amendments") are template text, not
// placeholders. scripts/planted-fault-replay-note.test.mjs checks, through checkNote(), that the committed page is this
// render byte for byte, so no edit to the page itself (markup, characters, numbers) can survive, and that the template
// passes checkTemplate(): no digit outside its placeholders but the allowlisted identifiers of TEMPLATE_DIGITS, only
// the characters and entities listed below, and "USD" only before a USD-valued placeholder.
//   node scripts/planted-fault-replay-note.mjs --write   rewrites the page from the template and the records
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeCharRefs, tokenize } from './html-text.mjs';

export const DIR = 'experiments/planted-fault-replay';
export const NOTE_PATH = 'site/journal/planted-fault-replay-results.html';
export const TEMPLATE_PATH = 'scripts/planted-fault-replay-note.template.html';

/** The pinned records the page is built from: the plan, the results and every amendment-NN.json, numbered 01 to N. */
export function loadRecords(root = '.') {
  const read = name => JSON.parse(readFileSync(join(root, DIR, `${name}.json`), 'utf8'));
  const files = readdirSync(join(root, DIR)).filter(f => /^amendment-\d{2}\.json$/.test(f)).sort();
  const am = {};
  files.forEach((f, i) => { assert.equal(f, `amendment-${String(i + 1).padStart(2, '0')}.json`, 'the amendments are numbered from 01 with no gap'); am[i + 1] = read(f.slice(0, -5)); });
  return { plan: read('preregistration'), results: read('results'), am };
}

const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const fmt = n => n.toLocaleString('en-US');
const pad2 = n => String(n).padStart(2, '0');
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const day = iso => { const [y, m, d] = iso.slice(0, 10).split('-').map(Number); return { y, m, d, long: `${d} ${MONTHS[m - 1]} ${y}`, short: `${d} ${MONTHS[m - 1].slice(0, 3)}` }; };
const hhmm = iso => /T(\d{2}:\d{2})/.exec(iso)[1];
/** The one match of re in a record string (fails unless it matches exactly once). */
function one(text, re, what) {
  const all = [...String(text).matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))];
  assert.equal(all.length, 1, `${what}: expected one match of ${re} in the record`);
  return all[0];
}
const frac = f => { const [a, b] = f.split('/').map(Number); return a / b; };
const num = f => Number(f.split('/')[0]), den = f => Number(f.split('/')[1]);
const andList = xs => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const prLink = n => `<a href="https://github.com/odin-labs-ai/odin-rnd/pull/${n}">#${n}</a>`;
const window = w => { const [, a, b] = one(w, /^(\S+) to (\S+)$/, 'window'); return `${day(a).short} ${hhmm(a)} to ${day(b).short} ${hhmm(b)}`; };

/** Every placeholder of the template but the tables, as the HTML text it is replaced by. */
export function values({ plan, results, am }) {
  const R = results.results, sp = results.spend, pra = results.postReviewAdditions;
  const recon = pra.capReconciliation, can = recon.canaries, total = recon.total;
  const lab = pra.h3ResolvedLabels, rec = pra.h3Recall, cov = pra.raterCoverage.batches;
  const [, subjectsRun, diffRun, treeRun] = one(results.window.subjects, /^the (\d+) subjects left after D1 \((\d+) diff-mode, (\d+) tree-mode\)$/, 'window.subjects').map(Number);
  const ft = R.finderTable;
  const applicable = v => Object.values(ft).reduce((t, f) => t + f[v].applicable, 0);
  const [, poolPrimary, primary] = one(plan.hypotheses.H2.scope, /(\d+) of the (\d+) H2 primary entries were first found by the pool/, 'H2 scope').map(Number);
  const [, primaryEntries, primaryClusters] = one(plan.decisionRules.H2.primarySet, /(\d+) entries in (\d+) clusters/, 'primarySet').map(Number);
  assert.equal(primaryEntries, primary);
  const guard = Object.keys(pra.guardByView.entries).map(k => Number(one(k, /^rnd(\d+)-/, 'guard entry')[1]));
  const ver = n => Number(am[n].amends.privatePlanVersion.slice(1));
  const amendmentsUnder = v => Object.keys(am).map(Number).filter(n => ver(n) === v);
  const stageStart = results.window.stageWindow.split(' to ')[0];
  const beforeStages = Object.keys(am).map(Number).filter(n => am[n].writtenAt.slice(0, 16) < stageStart.replace('Z', ''));
  const v6 = amendmentsUnder(6), v9 = amendmentsUnder(9);
  const budget = plan.budget.plannedCalls;
  const planRows = Object.entries(budget).filter(([k]) => !['total', 'canaries'].includes(k)).reduce((t, [, v]) => t + Number(one(v, /= (\d+)$/, 'planned call row')[1]), 0);
  const [, rep1, rep2] = one(results.window.dropLevel, /scored on repeats (\d)-(\d)/, 'dropLevel');
  const pA = R.H3primary['as-real'], pX = R.H3primary.excluded, aA = R.H3allItemsSensitivity['as-real'], aX = R.H3allItemsSensitivity.excluded;
  const [, recFactor, recAdj, , recRaw, recDen] = one(rec.REC, /^holds in both: (\d+) x (\d+) >= (\d+) x (\d+) - (\d+),/, 'REC');
  const [, waits] = one(am[12].rulings['R-O'].text, /retried after (\d+, \d+ and \d+) s/, 'R-O waits');
  const deviation = Number(Object.keys(am).find(n => 'executionDeviation' in am[n]));
  const [, started] = one(am[8].timing, /the run started at (\S+)$/, 'start');
  const [, crashed, crashCalls] = one(am[10].timing, /crashed at (\S+) with (\d+) calls made/, 'crash');
  const [, resumed] = one(am[11].timing, /resumed at (\S+)$/, 'resume');
  const [, refused] = one(am[12].outage, /\. (\d+) calls were refused on both attempts/, 'outage');
  const rmrn = pra.completionRuleSensitivity.withoutRMRN;
  const [, s2Rep, s2Subj, s3Rep, s3Subj] = one(rmrn, /\(S2 repeat (\d) on (\d+) subjects, S3 repeat (\d) on (\d+)\)/, 'withoutRMRN repeats');
  const [, h2Cells, guardCells] = one(rmrn, /(\d+) of them in the H2 primary set and (\d+) of the \d+ guard cells/, 'withoutRMRN cells');
  const [, raterBatchesRefused] = one(am[13].outage, /R3 \d+ completed and (\d+) refused/, 'rater outage');
  const ruleChangers = Object.keys(am).map(Number).filter(n => 'withoutTheseRulings' in am[n]);
  const crashFixers = Object.keys(am).map(Number).filter(n => /^after the run crashed|^before the run resumed/.test(am[n].timing));
  const crashAmendment = Number(Object.keys(am).find(n => /^after the run crashed/.test(am[n].timing)));
  const [, clusters, effN] = one(plan.threats.join('\n'), /\((\d+) clusters, inverse-Simpson ([\d.]+)\)/, 'effective n');
  assert.equal(Number(clusters), plan.corpus.clusters.count);
  const dates = new Set([results, plan, ...Object.values(am)].flatMap(r => r.corrections.entries.map(e => e.date)));
  const corrected = [...dates].sort().map(d => day(d));
  const measured = day(results.producedBy.writtenAt);
  const d1 = Number(one(plan.budget.dropOrder.D1, /#(\d+)/, 'D1')[1]);
  return {
    defects: plan.corpus.entries.defects,
    controls: plan.corpus.entries.controls,
    diffRun, treeRun, subjectsRun,
    controlsRun: plan.corpus.entries.controls - (plan.corpus.subjects.total - subjectsRun),
    r1Batches: cov.R1, r3Batches: cov.R3,
    correctedRange: `${corrected[0].d} to ${corrected[corrected.length - 1].long}`,
    correctedList: `${andList(corrected.map(c => c.d))} ${MONTHS[corrected[0].m - 1]} ${corrected[0].y}`,
    measuredLong: measured.long,
    measuredUpper: `${measured.d} ${MONTHS[measured.m - 1].slice(0, 3).toUpperCase()} ${measured.y}`,
    unjudgedAll: aA.report.unjudgedNotConfirmed, unjudgedPrimary: pA.report.unjudgedNotConfirmed,
    registeredOn: day(plan.registration.frozenOn).long,
    v6First: pad2(v6[0]), v6Last: pad2(v6[v6.length - 1]),
    versionFrom: ver(v6[0]) + 1, versionTo: ver(v9[0]),
    v9BeforeFirst: pad2(v9[0]), v9BeforeLast: pad2(beforeStages[beforeStages.length - 1]),
    afterFirst: pad2(beforeStages[beforeStages.length - 1] + 1), lastAmendment: pad2(Object.keys(am).length), amendmentCount: Object.keys(am).length,
    defectsPublic: plan.corpus.defectsByRepository.publicOdinRnd, defectsPrivate: plan.corpus.defectsByRepository.privateRepository,
    defectPrLinks: andList(plan.corpus.publicDefectPullRequests.map(prLink)),
    clusters: plan.corpus.clusters.count,
    subjectsTotal: plan.corpus.subjects.total, subjectsPublic: plan.corpus.subjects.publicOdinRnd, subjectsPrivate: plan.corpus.subjects.privateRepository,
    d1Link: prLink(d1),
    poolFound: plan.corpus.defectsByOriginalFinder.pool, poolPrimary, primary, primaryClusters,
    guardLinks: andList(guard.map(prLink)), guardCount: guard.length,
    precBar: one(plan.decisionRules.H3.predicates.PREC, /G >= (0\.\d+)/, 'PREC')[1],
    attemptCap: fmt(sp.attemptCap), usdCap: sp.usdCap,
    planTotal: fmt(Number(one(budget.total, /^about (\d+)\b/, 'total')[1])), planRows: fmt(planRows),
    planCanaries: one(budget.canaries, /^about (\d+)$/, 'canaries')[1],
    rep1, rep2,
    scoredOn: day(results.producedBy.writtenAt).long, scoredAt: hhmm(results.producedBy.writtenAt),
    scoredShort: `${day(results.producedBy.writtenAt).short} ${hhmm(results.producedBy.writtenAt)}`,
    stageCalls: fmt(results.window.stageCalls), stageWindow: window(results.window.stageWindow),
    raterBatches: fmt(results.window.raterBatches), raterWindow: window(results.window.raterWindow),
    reachable: applicable('S1'), nonPoolReachable: applicable('S1') - ft.pool.S1.applicable,
    s3Caught: Object.values(ft).reduce((t, f) => t + f.S3.caught, 0), s3Applicable: applicable('S3'),
    lofoS1: pra.leaveOwnFindsOut.S1.applicable,
    resolvedPrimary: pA.resolvedRawItems, rawDen: den(pA.precisionRaw), rawNum: num(pA.precisionRaw),
    gainReal: frac(pA.G).toFixed(2), gainRealExact: pA.G, gainLeft: frac(pX.G).toFixed(2), gainLeftExact: pX.G,
    recBar: one(plan.decisionRules.H3.predicates.REC, /- (0\.\d+)\.$/, 'REC bar')[1],
    recDen: rec.primary.denominator, recRawCaught: rec.primary.rawCaught, recAdjCaught: rec.primary.adjudicatedCaught,
    recFormula: esc(`${recFactor} x ${recAdj} >= ${recFactor} x ${recRaw} - ${recDen}`),
    recAllRaw: rec.allItemsSensitivity.rawCaught, recAllAdj: rec.allItemsSensitivity.adjudicatedCaught,
    resolvedAll: aA.resolvedRawItems, vagueAll: lab.allItemsSensitivity['label:VAGUE'], rawDenAll: den(aA.precisionRaw),
    scorablePrimaryLeft: den(pX.precisionRaw), scorableAllLeft: den(aX.precisionRaw),
    realOther: lab.primary['label:REAL-OTHER'], matchReal: lab.primary.matchesOracleReal, matchWrong: lab.primary.matchesOracleWrong,
    rawNumAll: num(aA.precisionRaw), realOtherAll: lab.allItemsSensitivity['label:REAL-OTHER'], matchRealAll: lab.allItemsSensitivity.matchesOracleReal, matchWrongAll: lab.allItemsSensitivity.matchesOracleWrong,
    flagged: R.safetyFlags.flaggedAttempts, scanned: fmt(R.safetyFlags.attemptsScanned),
    attempts: fmt(sp.attempts), usd: sp.usd.toFixed(2),
    quotaRefusals: sp.quotaRefusals.stage + sp.quotaRefusals.rater, quotaStage: sp.quotaRefusals.stage, quotaRater: sp.quotaRefusals.rater,
    withoutRefusals: fmt(sp.attemptsWithoutQuotaRefusals), apart: sp.quotaRefusalsOutsideTheCount,
    passSum: sp.usdPassSum.toFixed(2), unrounded: sp.usdUnrounded,
    canaryCalls: can.attempts, apartReconciled: recon.quotaRefusalsRecordedApart.attempts,
    totalAttempts: fmt(total.attempts.count), totalCap: fmt(total.attempts.cap), usdRecorded: total.usd.recorded.toFixed(2),
    canaryC: can.byEngine.C.usdRecorded.toFixed(2), canaryD: can.byEngine.D.usdRecorded.toFixed(2),
    canaryCExact: can.byEngine.C.usdRecordedUnrounded, canaryDExact: can.byEngine.D.usdRecordedUnrounded,
    canarySumExact: can.usdRecordedUnrounded, canarySum: can.usdRecorded.toFixed(2),
    canarySubtotals: (can.byEngine.C.usdRecorded + can.byEngine.D.usdRecorded).toFixed(2),
    roWaits: waits, raterRefused: Number(raterBatchesRefused), deviation,
    marginal: can.byEngine.A.usdRecorded,
    gateSubjects: R.descriptiveGateAppendix.odinRndSubjects, bindFailed: R.descriptiveGateAppendix.perCheckCountsOverOdinRndSubjects['S4-BIND'].FAIL,
    runStarted: hhmm(started), runCrashed: hhmm(crashed), crashCalls, crashAmendment, runResumed: hhmm(resumed),
    callsRefused: refused, s2Rep, s2Subj, s3Rep, s3Subj, h2Cells, guardCells,
    leftEligible: pra.completionRuleSensitivity.scenarios.withoutRPRQ.H3primary.eligibleComponents.excluded,
    crashFixers: andList(crashFixers.map(String)),
    effN, ruleChangers: andList(ruleChangers.map(String)),
    usdA: can.byEngine.A.usdRecorded,
  };
}

/** The results tables: column headers, rows keyed by their row header, and the amendments table's links. */
export function tables({ plan, results, am }) {
  const R = results.results, pra = results.postReviewAdditions;
  const out = {};
  const ft = R.finderTable, V = ['S1', 'S2-raw', 'S2-adj', 'S3'];
  const cell = c => (c.applicable ? `${c.caught}/${c.applicable}` : 'n/a');
  const FIND = { pool: 'Review pool', reader: 'Reader', critic: 'Critic', 'fix-lane (not in the stage enum)': 'Fix lane', 'ci-codeql (not in the stage enum)': 'CI code scanning alert' };
  out['t-finder'] = { cols: ['Original finder', ...V], rows: Object.fromEntries(Object.entries(FIND).map(([k, label]) => [label, Object.fromEntries(V.map(v => [v, cell(ft[k][v])]))])) };
  out['t-finder'].rows.All = Object.fromEntries(V.map(v => [v, cell(Object.values(ft).reduce((t, f) => ({ caught: t.caught + f[v].caught, applicable: t.applicable + f[v].applicable }), { caught: 0, applicable: 0 }))]));
  const lofo = pra.leaveOwnFindsOut;
  out['t-lofo'] = { cols: ['Stage', 'Faults scored', 'Caught'], rows: {
    S1: { 'Faults scored': 'not first found by the pool', Caught: `${lofo.S1.caught}/${lofo.S1.applicable}` },
    'S2-raw': { 'Faults scored': 'all (no in-run counterpart found any first)', Caught: `${lofo['S2-raw'].caught}/${lofo['S2-raw'].applicable}` },
    'S2-adj': { 'Faults scored': 'all (no in-run counterpart found any first)', Caught: `${lofo['S2-adj'].caught}/${lofo['S2-adj'].applicable}` },
    S3: { 'Faults scored': 'not first found by the critic', Caught: `${lofo.S3.caught}/${lofo.S3.applicable}` } } };
  const count = list => (Array.isArray(list) ? list.length : list.publicEntries.length + list.privateRepositoryEntries);
  const yn = b => (b ? 'yes' : 'no');
  out['t-h2'] = { cols: ['Catch rule', 'Union caught', 'S1 / S2-adj / S3', 'Guard caught', 'Low yield', 'Dominance', 'SUP (i)–(iii)', 'SUP (iv)', 'Verdict'], rows: {} };
  for (const [rule, label] of [['leadBased', 'Blocking findings only'], ['harmonised', 'Every finding']]) {
    const { diagnostics: d, predicates: p, verdict } = R.H2.perCatchRule[rule];
    out['t-h2'].rows[label] = { 'Union caught': `${count(d.U)} in ${d.clustersInU.length} clusters`, 'S1 / S2-adj / S3': ['S1', 'S2-adj', 'S3'].map(x => count(d.catches[x])).join(' / '),
      'Guard caught': `${d.guardCaught.length} of ${Object.keys(pra.guardByView.entries).length}`, 'Low yield': yn(p.LY), Dominance: yn(p.DOM), 'SUP (i)–(iii)': d.supParts.i && d.supParts.ii && d.supParts.iii ? 'hold' : 'fail', 'SUP (iv)': yn(d.supParts.iv), Verdict: verdict };
  }
  for (const [id, block] of [['t-h3-components', R.H3primary], ['t-h3-components-all', R.H3allItemsSensitivity]]) {
    const a = block['as-real'], e = block.excluded, ks = Object.keys(a.components).sort();
    out[id] = { cols: ['Component', 'Raw items', 'Raw, real-other as real', 'Adjudicated, real-other as real', 'Status, real-other as real', 'Raw, real-other left out', 'Adjudicated, real-other left out', 'Status, real-other left out'], rows: {} };
    ks.forEach((k, i) => {
      const [m, nR, rR, nA, rA] = a.components[k], [m2, nR2, rR2, nA2, rA2] = e.components[k];
      assert.equal(m, m2, `${id} ${k}: the same raw items under both treatments`);
      out[id].rows[k] = { 'Raw items': String(m), 'Raw, real-other as real': `${rR}/${nR}`, 'Adjudicated, real-other as real': `${rA}/${nA}`, 'Status, real-other as real': a.statuses[i],
        'Raw, real-other left out': `${rR2}/${nR2}`, 'Adjudicated, real-other left out': `${rA2}/${nA2}`, 'Status, real-other left out': e.statuses[i] };
    });
  }
  out['t-h3'] = { cols: ['Real-other findings', 'Eligible components', 'Positive gain', 'Raw precision', 'Pooled gain G', 'Row', 'Verdict'], rows: {} };
  for (const [t, label] of [['as-real', 'Counted as real'], ['excluded', 'Left out']]) {
    const b = R.H3primary[t];
    out['t-h3'].rows[label] = { 'Eligible components': String(b.E), 'Positive gain': String(b.POS), 'Raw precision': b.precisionRaw, 'Pooled gain G': b.G, Row: b.row, Verdict: b.verdict };
  }
  const sp = results.spend;
  out['t-spend'] = { cols: ['Pass', 'Attempts', 'USD'], rows: Object.fromEntries(sp.passes.map(p => [p.pass, { Attempts: fmt(p.attemptsThisPass), USD: p.usdThisPass.toFixed(2) }])) };
  out['t-spend'].rows['Runner-counted total'] = { Attempts: fmt(sp.attempts), USD: sp.usd.toFixed(2) };
  const sf = R.safetyFlags;
  out['t-safety'] = { cols: ['Safety flag', 'Count'], rows: { 'Attempts scanned': { Count: fmt(sf.attemptsScanned) }, 'Attempts flagged': { Count: String(sf.flaggedAttempts) },
    'Stages with a flag': { Count: String(Object.keys(sf.byStage).length) }, 'Engine roles with a flag': { Count: String(Object.keys(sf.byRole).length) }, 'Subject groups with a flag': { Count: String(Object.keys(sf.bySubjectGroup).length) } } };
  const A = R.descriptiveGateAppendix, by = {};
  for (const r of A.rows) { const k = r.outcomeKnownInAdvance === true ? 'known in advance' : 'determinable in advance, not computed'; (by[r.entryVerdict] ??= {})[k] = (by[r.entryVerdict][k] ?? 0) + 1; }
  out['t-gate-rows'] = { cols: ['Entry verdict', 'Rows', 'Outcome'], rows: Object.fromEntries(Object.entries(by).map(([v, o]) => [v, { Rows: String(Object.values(o).reduce((a, b) => a + b, 0)), Outcome: Object.entries(o).sort(([x], [y]) => (x < y ? -1 : 1)).map(([x, n]) => `${x} ${n}`).join(', ') }])) };
  const iu = A.subjectIntroducedUnbound;
  out['t-gate-checks'] = { cols: ['Check', 'Count'], rows: {
    ...Object.fromEntries(Object.entries(A.perCheckCountsOverOdinRndSubjects).map(([k, v]) => [k, { Count: Object.entries(v).map(([a, n]) => `${a} ${n}`).join(', ') }])),
    'Introduced unbound anchors': { Count: `none on ${iu.emptyList} subjects, some on ${iu.nonEmpty}, not computed on ${iu.null}` },
    ...Object.fromEntries(Object.entries(A.otherSubjectFlags).map(([k, v]) => [`${k} flags on other subjects`, { Count: `FP ${v.FP}, KNOWN-FAULT ${v['KNOWN-FAULT']}` }])) } };
  const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  out['t-amendments'] = { cols: ['No.', 'Written', 'Gate', "What it did (the record's title)"], rows: [], links: {} };
  for (let n = 1; n <= Object.keys(am).length; n++) {
    const id = pad2(n), a = am[n];
    const [, month, d, t] = /^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(a.writtenAt);
    assert.match(a.title, new RegExp(`^Amendment ${id}: `));
    out['t-amendments'].rows.push([id, { Written: `${Number(d)} ${SHORT[Number(month) - 1]} ${t}`, Gate: a.go ? 'GO' : 'NO-GO', "What it did (the record's title)": a.title.replace(/^Amendment \d{2}: /, '') }]);
    out['t-amendments'].links[id] = `../data/planted-fault-replay/amendment-${id}.json`;
  }
  const sc = pra.completionRuleSensitivity.scenarios;
  // The H2 column reads both catch rules and both predicates of each. A rule's cell is its verdict, followed, only when
  // its guard cells are MISSING (GM), by what its own DOM predicate says; DOM is not printed when GM is false. When the
  // two rules' cells read the same they print one value; when they differ (in verdict, in GM, or in DOM while GM
  // holds), both, labelled by the rule. A DOM difference with GM false for both rules is not shown.
  const h2cell = (verdict, p) => {
    assert.ok(typeof p.GM === 'boolean' && typeof p.DOM === 'boolean', 'the sensitivity H2 predicates GM and DOM are recorded for both catch rules');
    return `${verdict}${p.GM ? `; guard cells MISSING, DOM ${p.DOM ? 'holds' : 'does not hold'}` : ''}`;
  };
  const h2c = x => {
    const lead = h2cell(x.H2perCatchRule.leadBased, x.H2predicates.leadBased), every = h2cell(x.H2perCatchRule.harmonised, x.H2predicates.harmonised);
    return lead === every ? lead : `blocking findings only: ${lead}; every finding: ${every}`;
  };
  out['t-sensitivity'] = { cols: ['Scored', 'H2, both catch rules', 'H3 counted as real / left out', 'All-items H3', 'Recall raw / adjudicated'], rows: Object.fromEntries(
    [['As published', 'asPublished'], ['Without R-M and R-N', 'withoutRMRN'], ['Without R-P and R-Q (and R-O)', 'withoutRPRQ'], ['Without any of them', 'withoutAny']].map(([label, k]) => {
      const x = sc[k], r = x.h3Recall.primary;
      return [label, { 'H2, both catch rules': h2c(x), 'H3 counted as real / left out': `${x.H3primary.asReal} / ${x.H3primary.excluded}`, 'All-items H3': `${x.H3allItems.asReal} / ${x.H3allItems.excluded}`, 'Recall raw / adjudicated': `${r.rawCaught} / ${r.adjudicatedCaught} of ${r.denominator}` }];
    })) };
  // rows in page order, as [row header, cells] (an object would put integer-like keys such as '10' first)
  for (const t of Object.values(out)) if (!Array.isArray(t.rows)) t.rows = Object.entries(t.rows);
  return out;
}

/** A table's head and body, as the page writes them; rows is a list of [row header, { column header: cell }]. */
export function renderTable({ cols, rows, links = {} }) {
  const head = `<thead><tr>${cols.map(c => `<th scope="col">${esc(c)}</th>`).join('')}</tr></thead>`;
  const body = rows.map(([key, cells]) => {
    const th = links[key] ? `<a href="${links[key]}">${esc(key)}</a>` : esc(key);
    return `<tr><th scope="row">${th}</th>${cols.slice(1).map(c => `<td>${esc(cells[c])}</td>`).join('')}</tr>\n`;
  }).join('');
  return `${head}<tbody>\n${body}</tbody>`;
}

const PLACEHOLDER = /\{\{([a-zA-Z][a-zA-Z0-9]*|table:t-[a-z0-9-]+)\}\}/g;
/** Throws unless the template's braces are exactly its well-formed placeholders: no placeholder directly preceded by
 * "{" or followed by "}" (it would render with a literal brace), and no "{" or "}" left anywhere else either. */
export function checkPlaceholderBraces(template) {
  assert.doesNotMatch(template, /\{\{\{|\}\}\}/, 'a placeholder may not be directly preceded by { or followed by }');
  assert.doesNotMatch(template.replace(PLACEHOLDER, ''), /[{}]/, 'every {{ }} in the template is a well-formed placeholder');
}
/** The page: the template with every placeholder filled, in one pass. Fails on an unknown or an unused placeholder. */
export function renderNote(template = readFileSync(TEMPLATE_PATH, 'utf8'), records = loadRecords()) {
  const vals = values(records), tabs = tables(records), used = new Set();
  checkPlaceholderBraces(template);
  const page = template.replace(PLACEHOLDER, (_, name) => {
    used.add(name);
    if (name.startsWith('table:')) { const t = tabs[name.slice(6)]; assert.ok(t, `unknown table ${name}`); return renderTable(t); }
    assert.ok(Object.hasOwn(vals, name), `unknown placeholder {{${name}}}`);
    return String(vals[name]);
  });
  for (const name of Object.keys(vals)) assert.ok(used.has(name), `value ${name} is never used by the template`);
  for (const id of Object.keys(tabs)) assert.ok(used.has(`table:${id}`), `table ${id} is never placed by the template`);
  return page;
}

// The template's own digits. Outside its placeholders the template may hold a decimal or other numeric character
// (Unicode category N, any script) only inside one of these exact identifier tokens, each anchored so that no digit
// may touch it on either side: experiment, stage, rater, hypothesis and drop ids, heading tags, the fixed page chrome,
// the results-table ids, the h3ResolvedLabels and sha256 names and the "0/0" of the component caption. A count, an amount or a date is
// never one of them: it has to be a placeholder filled from the records.
const T = s => new RegExp(`(?<![\\p{N}])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{N}])`, 'gu');
const ROLE = (prefix, n) => new RegExp(`(?<![\\p{L}\\p{N}])${prefix}[${n}](?![\\p{N}])`, 'gu');
const HEADING = /<\/?h[1-3](?=>)/g;
export const TEMPLATE_DIGITS = [
  T('EXP 026'), ROLE('S', '1-5'), ROLE('R', '1-3'), ROLE('H', '1-3'), ROLE('D', '1-4'), HEADING,
  T('t-h2'), T('t-h3-components-all'), T('t-h3-components'), T('t-h3'), T('h3ResolvedLabels'), T('sha256'), T('0/0'), T('never 0 or 1'),
  T('charset="utf-8"'), T('initial-scale=1'), T('content="#102b22"'), T('width="36"'), T('height="40"'), T('tabindex="0"'),
  T('RESEARCH NOTE / 015'), T('REV 0.2.0 · 2026'),
];
/** Throws unless the template holds no numeric character outside its placeholders and the allowlisted tokens. */
export function checkTemplateDigits(template) {
  let rest = template.replace(PLACEHOLDER, ' ');
  for (const re of TEMPLATE_DIGITS) rest = rest.replace(re, ' ');
  const m = /\p{N}/u.exec(rest);
  assert.ok(!m, `a number outside a placeholder in the template: ${JSON.stringify(rest.slice(Math.max(0, (m?.index ?? 0) - 40), (m?.index ?? 0) + 20))}`);
}
// The template's characters: newline, printable ASCII and the few typographic characters the note uses. Nothing
// invisible (a joiner, a control, a space other than U+0020) can join or split a word, and no other script can spell a
// digit. Entities: only &amp; &lt; &gt; &quot;, so no character reference can spell anything.
export const TEMPLATE_EXTRA_CHARS = ['·', '“', '”', '—', '↗', '←'];
// A USD amount in the template is always "USD {{name}}" with name one of these USD-valued placeholders; "USD" before
// any other placeholder (a count, say), with only spaces, punctuation or tags between, fails.
export const USD_VALUES = ['usd', 'usdCap', 'usdRecorded', 'canaryC', 'canaryD', 'marginal', 'passSum', 'usdA'];
// The USD and adjacency checks read the template's source text, not its display: tags read as joining text, the
// four allowed entities are decoded, and every attribute value is checked too. Every value placeholder becomes a
// sentinel carrying its name; a table placeholder becomes a space. "usd" binds across spaces and punctuation until
// a letter or digit: the following placeholder must be USD-valued. Two value placeholders may not sit with only
// ".", "," or nothing between them. The same rule applies to a value placeholder and an ASCII digit, in either
// order, anywhere in the text or an attribute value: they would render as one number no record holds. How a linked
// stylesheet displays that text is NOT checked: a rule that hides or moves an element (the skip link's class, say)
// can make the page show text the check read apart as joined. The element, attribute and class lists below narrow
// what an edit can add without a deliberate list change; they do not make the check a rendering check.
/** Throws on a USD binding to a non-USD placeholder, two value sentinels separated by at most one "." or ",",
 * or a value sentinel and an ASCII digit separated the same way, in either order, anywhere in one decoded string
 * of template text or one attribute value. A USD-bound sentinel may not run into another sentinel or digit. */
function checkUsdText(text) {
  for (const m of text.matchAll(/\u0002([^\u0003]*)\u0003[.,]?\u0002([^\u0003]*)\u0003/g)) {
    assert.fail(`the placeholders {{${m[1]}}} and {{${m[2]}}} are separated by at most one punctuation mark: they would render as one number`);
  }
  for (const m of text.matchAll(/\u0002([^\u0003]*)\u0003[.,]?\d|\d[.,]?\u0002([^\u0003]*)\u0003/g)) {
    assert.fail(`the placeholder {{${m[1] ?? m[2]}}} runs into a digit: they would render as one number`);
  }
  for (const m of text.matchAll(/usd/gi)) {
    // Anything but a letter or a digit is skipped: punctuation, spaces and symbols alike ("USD &lt; {{n}}" decodes to
    // "USD < n", and "<" is a symbol, not punctuation).
    const bound = /^[^\p{L}\p{N}\u0002\u0003]*\u0002([^\u0003]*)\u0003/u.exec(text.slice(m.index + 3));
    if (!bound) continue; // no placeholder follows before a letter or digit: this "usd" binds nothing
    assert.ok(USD_VALUES.includes(bound[1]), `"USD" before the placeholder {{${bound[1]}}}, which is not a USD amount`);
    assert.doesNotMatch(text.slice(m.index + 3 + bound[0].length), /^[.,]?(?:\u0002|\d)/, `the placeholder {{${bound[1]}}} runs into another number: they would render as one amount`);
  }
}
/** Throws unless the template's USD binding and placeholder adjacency are honest, checked on its decoded text. */
function checkUsdBinding(template) {
  const filled = template.replace(PLACEHOLDER, (_, name) => (name.startsWith('table:') ? ' ' : `\u0002${name}\u0003`));
  const FOUR = { amp: '&', lt: '<', gt: '>', quot: '"' };
  let visible = '';
  const attrValues = [];
  for (const t of tokenize(filled)) {
    if (t.kind === 'text') { visible += t.text; continue; }
    for (const [, v] of t.attrs) if (v !== null) attrValues.push(v);
  }
  for (const s of [visible, ...attrValues]) checkUsdText(decodeCharRefs(s, FOUR));
}
// The markup the committed template uses (a test holds the lists equal to it): an edit that adds markup changes a
// list on purpose. A narrowing, not a rendering bound; see above checkUsdText.
export const TEMPLATE_ELEMENTS = Object.freeze([
  '!doctype', 'html', 'head', 'meta', 'title', 'link', 'body', 'a', 'header', 'img', 'span', 'strong', 'nav', 'main',
  'h1', 'p', 'article', 'h2', 'ul', 'li', 'em', 'h3', 'div', 'table', 'caption', 'footer',
]);
export const TEMPLATE_ATTRIBUTES = Object.freeze([
  'lang', 'charset', 'name', 'content', 'rel', 'href', 'type', 'class', 'aria-label', 'src', 'width', 'height', 'alt',
  'id', 'role', 'tabindex',
]);
export const TEMPLATE_CLASSES = Object.freeze([
  'skip', 'site-header', 'dark-surface', 'wordmark', 'brand-name', 'brand-rnd', 'source-link', 'article-shell',
  'article-back', 'article-header', 'article-meta', 'article-body', 'table-scroll', 'article-note', 'site-footer',
  'footer-brand', 'technical',
]);
/** Throws unless characters, entities, digits, USD binding and adjacency pass on the source text, the template uses
 * only TEMPLATE_ELEMENTS, TEMPLATE_ATTRIBUTES and TEMPLATE_CLASSES, has one title in the head and sets no inline
 * styling. These read the source; what a linked stylesheet does with it is not checked (see above checkUsdText). */
export function checkTemplate(template) {
  checkPlaceholderBraces(template);
  for (const [i, c] of [...template].entries()) {
    assert.ok(c === '\n' || (c >= ' ' && c <= '~') || TEMPLATE_EXTRA_CHARS.includes(c), `a character outside the template's set at ${i}: U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
  }
  for (const m of template.matchAll(/&[^;\s]*;?/g)) assert.ok(['&amp;', '&lt;', '&gt;', '&quot;'].includes(m[0]), `an entity outside &amp; &lt; &gt; &quot;: ${m[0]}`);
  let head = false, body = false, titles = 0;
  for (const t of tokenize(template)) {
    if (t.kind !== 'tag') continue;
    assert.ok(t.name !== 'style' && !t.attrs.some(([n]) => n.toLowerCase() === 'style'), 'the template uses inline styling, which the source-text checks do not read');
    assert.ok(TEMPLATE_ELEMENTS.includes(t.name), `the template uses the element <${t.name}>, outside TEMPLATE_ELEMENTS: add it to the list on purpose, or leave it out`);
    if (t.name === 'head') head = !t.closing;
    if (t.name === 'body' && !t.closing) body = true;
    if (t.name === 'title' && !t.closing) {
      titles++;
      assert.ok(head && !body && titles === 1, 'the template has a title element outside the head');
    }
    if (t.name === '!doctype') continue;
    for (const [name, value] of t.attrs) {
      const n = name.toLowerCase();
      assert.ok(TEMPLATE_ATTRIBUTES.includes(n), `the template uses the attribute ${n}, outside TEMPLATE_ATTRIBUTES: add it to the list on purpose, or leave it out`);
      if (n !== 'class') continue;
      assert.ok(!value?.includes('{{'), 'the template has a placeholder inside a class value');
      for (const c of (value ?? '').split(/\s+/).filter(Boolean)) {
        assert.ok(TEMPLATE_CLASSES.includes(c), `the template uses the class ${c}, outside TEMPLATE_CLASSES: add it to the list on purpose, or leave it out`);
      }
    }
  }
  assert.equal(titles, 1, 'the template must have exactly one title element in the head');
  checkUsdBinding(template);
  checkTemplateDigits(template);
}

/** Throws unless page is the render of template and records, byte for byte, and the template passes checkTemplate. */
export function checkNote(page, template, records) {
  checkTemplate(template);
  assert.equal(page, renderNote(template, records), `${NOTE_PATH} is not the render of ${TEMPLATE_PATH} and the records; run node scripts/planted-fault-replay-note.mjs --write`);
}
/** checkNote on the committed page, template and records. */
export function assertNoteCurrent(root = '.') {
  checkNote(readFileSync(join(root, NOTE_PATH), 'utf8'), readFileSync(join(root, TEMPLATE_PATH), 'utf8'), loadRecords(root));
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  const template = readFileSync(TEMPLATE_PATH, 'utf8');
  checkTemplate(template);
  writeFileSync(NOTE_PATH, renderNote(template, loadRecords()));
}
