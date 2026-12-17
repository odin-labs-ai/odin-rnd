// EXP 026's six charts, as pinned in experiments/planted-fault-replay/charts.json by scripts/planted-fault-replay-charts.py.
// CI cannot redraw them (no matplotlib) and does not read their pixels. The renderer reads back from each drawn figure
// every visible string with the panel it sits in (items) and what every bar and heat-map cell encodes (marks: the bar's
// length or the cell's value, with the category label at its position). This test binds the manifest to the PNG bytes,
// to the two public records and to the renderer, then rebuilds from the records the COMPLETE list of strings each panel
// must show and compares it exactly, in order, and checks each mark against the record value for its panel and label.
// Numeric axis tick labels are the only strings not rebuilt; they must be an even progression from zero. That the PNG
// pixels show these items and marks rests on the renderer: `python3 scripts/planted-fault-replay-charts.py --check`
// redraws the PNGs and compares their bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

const MANIFEST = 'experiments/planted-fault-replay/charts.json';
const SCRIPT = 'scripts/planted-fault-replay-charts.py';
const ASSETS = 'site/assets/planted-fault-replay';
const DATA = 'site/data/planted-fault-replay';
const NOTE = 'site/journal/planted-fault-replay-results.html';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const M = JSON.parse(readFileSync(MANIFEST, 'utf8'));
const results = JSON.parse(readFileSync(`${DATA}/results.json`, 'utf8'));
const plan = JSON.parse(readFileSync(`${DATA}/preregistration.json`, 'utf8'));
const R = results.results;
const note = readFileSync(NOTE, 'utf8');
const chart = name => M.charts.find(c => c.file === `${ASSETS}/${name}`);
const count = list => (Array.isArray(list) ? list.length : list.publicEntries.length + list.privateRepositoryEntries);
const pubs = list => (Array.isArray(list) ? list : list.publicEntries);
const ws = s => String(s).replace(/\s+/g, ' ').trim();
const STAGES = ['S1', 'S2-adj', 'S3'];
const VIEWS = ['S1', 'S2-raw', 'S2-adj', 'S3'];
const RULES = ['leadBased', 'harmonised'];
const TREATMENTS = ['as-real', 'excluded'];

/** The PNG chunk types in file order, and the IHDR size. */
function png(bytes) {
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  const chunks = [];
  for (let i = 8; i < bytes.length;) {
    const len = bytes.readUInt32BE(i);
    chunks.push(bytes.toString('latin1', i + 4, i + 8));
    i += 12 + len;
  }
  return { chunks, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// ---------------------------------------------------------------- what each chart must show, rebuilt from the records
const num = (re, text) => {
  const m = re.exec(text);
  assert.ok(m, `the plan's sentence matches ${re}`);
  return m.slice(1);
};
function planFacts() {
  const H2 = plan.decisionRules.H2, H3 = plan.decisionRules.H3, p2 = H2.predicates, p3 = H3.predicates;
  const [lyE, lyC] = num(/U has < (\d+) entries or spans < (\d+) clusters/, p2.LY);
  const [dom] = num(/misses \(U minus the catches of s\) at most (\d+) union entries/, p2.DOM);
  const [supE, supC] = num(/has >= (\d+) entries spanning >= (\d+) clusters/, p2.SUP);
  const [mcItems] = num(/fewer than (\d+) resolved PAIRED raw items/, p3.MC);
  const [mcComp, mcM] = num(/fewer than (\d+) components with m_k >= (\d+)/, p3.MC);
  const [neE] = num(/E < (\d+)/, p3.NE);
  const [precG, precPct] = num(/G >= ([\d.]+) AND gain > 0 in at least (\d+)% of the ELIGIBLE components/, p3.PREC);
  const [nullRaw, nullG, nullG2, nullPct] = num(/\(precision_raw >= ([\d.]+) AND G < ([\d.]+)\) OR \(G < ([\d.]+) AND gain <= 0 in at least (\d+)% of the ELIGIBLE/, p3.NULL);
  const [recD] = num(/recall_adj >= recall_raw - (\d+(?:\.\d+)?)/, p3.REC);
  const [guardN] = num(/The guard set is the (\d+) primary entries/, H2.ascertainmentGuard);
  const guard = [...H2.ascertainmentGuard.split('. GM:')[0].matchAll(/\b(rnd\d+-[a-z0-9-]+[a-z0-9])\b/g)].map(m => m[1]);
  const eff = plan.effectiveN.find(e => e.set === 'H2 primary set');
  const f = x => String(Number(x));
  return { lyE, lyC, dom, supE, supC, mcItems, mcComp, mcM, neE, precG: f(precG), precPct, nullRaw: f(nullRaw), nullG: f(nullG), nullG2: f(nullG2), nullPct, recD: f(recD), guard, guardN: Number(guardN), effEntries: Number(eff.units.split(' ')[0]), effClusters: eff.clusters };
}
const F = planFacts();
const W = results.window, P = results.producedBy;
assert.match(P.command, /under preregistration v9 and amendment 13$/);
assert.match(W.dropLevel, /^D3:/);
const WINDOW = `window: ${W.stageCalls} stage calls ${W.stageWindow} and ${W.raterBatches.toLocaleString('en-US')} rater batches ${W.raterWindow} | engines named by role`;
const FOOT = `source: EXP 026 results.json, its results block (the --score output of ${P.writtenAt} at drop level D3, preregistration v9, amendment 13, in its public edition) | ${WINDOW}`;
const FOOT_SPEND = `source: EXP 026 results.json, its spend block (the run and rate passes' own summaries, not the scorer) and postReviewAdditions.capReconciliation (added ${results.corrections.entries[0].date}) | ${WINDOW}`;
const badge = v => ({ SUPPORTED: '✓ ', PARTIAL: '◐ ', REFUTED: '✗ ' }[v] ?? '– ') + v;
const yn = b => { assert.equal(typeof b, 'boolean'); return b ? 'yes' : 'no'; };
const yn3 = b => (b === null || b === undefined ? 'n/c' : yn(b));
const cells = (rows) => rows.flatMap((row, r) => row.map((text, c) => ({ kind: 'cell', row: r, col: c, text })).filter(x => x.text !== ''));

/** chart name -> { panel: { kind: [strings in order] | 'numeric' } } plus marks, axis limits and colour groups. */
function expected(name) {
  const e = { figure: { text: [], legend: [] } };
  const limits = {}, same = [];
  const put = (panel, kind, ...texts) => { ((e[panel] ??= {})[kind] ??= []).push(...texts); };
  const marks = [];
  if (name === 'detection.png') {
    const ft = R.finderTable, finders = Object.keys(ft).sort();
    put('figure', 'text', 'Conditional detection rate per replay stage (estimand.definition; finder x stage table first)',
      'cells caught/applicable on the reachable entries, harmonised catch rule, primary repeat rule; MISSING cells excluded from both and counted. S1 on pool-found entries is a REPLICATION rate, not a detection by an independent stage.',
      'Not in the --score output: per-engine S2 rates, the leave-own-finds-out table and the H3 recall counts. The last two are in results.json postReviewAdditions.', FOOT);
    put('finders', 'xtick', ...VIEWS); put('finders', 'ytick', ...finders);
    for (const f of finders) for (const v of VIEWS) {
      const c = ft[f][v];
      put('finders', 'text', { text: c.applicable || c.missing ? `${c.caught}/${c.applicable}${c.missing ? `\n${c.missing} MISSING` : ''}` : 'n/a', x: VIEWS.indexOf(v), y: finders.indexOf(f) });
      marks.push({ panel: 'finders', row: f, col: v, value: c.applicable ? c.caught / c.applicable : null });
    }
    put('pooled', 'title', 'all finders pooled'); put('pooled', 'xtick', ...VIEWS); e.pooled.ytick = 'numeric'; limits.pooled = { ylim: [0, 1.2] };
    for (const v of VIEWS) {
      const t = finders.reduce((a, f) => ({ c: a.c + ft[f][v].caught, n: a.n + ft[f][v].applicable, m: a.m + ft[f][v].missing }), { c: 0, n: 0, m: 0 });
      put('pooled', 'text', { text: `${t.c}/${t.n}${t.m ? `, ${t.m} MISSING` : ''}`, x: VIEWS.indexOf(v), y: (t.n ? t.c / t.n : 0) + 0.03 });
      marks.push({ panel: 'pooled', label: v, value: t.n ? t.c / t.n : 0, visible: t.n > 0 });
    }
  } else if (name === 'h2.png') {
    put('figure', 'text', 'H2: on faults some original process caught, differently-roled stages catch different faults (decisionRules.H2)',
      'combined verdict (frozen join of the two catch rules):', badge(R.H2.H2),
      `No interval: H2 is decided by the predicate truth table, not by an estimate; the scoring has no CI. Primary set n = ${F.effEntries} entries in ${F.effClusters} clusters.`);
    for (const rule of RULES) {
      const { diagnostics: d, verdict, predicates: p } = R.H2.perCatchRule[rule];
      const U = count(d.U), miss = Object.fromEntries(STAGES.map(s => [s, U - count(d.catches[s])]));
      const excluded = Array.isArray(d.excludedMissing) ? d.excludedMissing : d.excludedMissing.publicEntries;
      put('figure', 'text', 'per-rule verdict:', badge(verdict));
      put(`${rule}:bars`, 'title', `${rule} catch rule: catches per stage\n(of ${d.comparedEntries} compared entries; dashed line = |U| = ${U})`);
      e[`${rule}:bars`].xtick = 'numeric';
      limits[`${rule}:bars`] = { xlim: [0, Math.max(U, 1, ...STAGES.map(s => count(d.catches[s]))) * 1.25], lines: [{ vertical: true, at: U }] };
      same.push({ panel: `${rule}:bars` });
      put(`${rule}:bars`, 'ytick', ...[...STAGES].reverse());
      put(`${rule}:bars`, 'text', ...[...STAGES].reverse().map((s, i) => ({ text: ` ${count(d.catches[s])}`, x: count(d.catches[s]), y: i })));
      for (const s of STAGES) marks.push({ panel: `${rule}:bars`, label: s, value: count(d.catches[s]), start: 0 });
      const sp = d.supParts;
      e[`${rule}:predicates`] = { cell: cells([
        ['predicate', 'value (from results.json)', 'threshold (decisionRules)', 'holds'],
        ['LY low yield', `|U| = ${U}, clusters = ${d.clustersInU.length}`, `< ${F.lyE} entries or < ${F.lyC} clusters`, yn(p.LY)],
        ['GM guard missing', `guard entries MISSING: ${F.guard.filter(g => excluded.includes(g)).length}`, 'any guard cell MISSING', yn(p.GM)],
        ['GF guard failed', `guard caught: ${count(d.guardCaught)} of ${F.guardN}`, `< ${F.guardN} caught`, yn(p.GF)],
        ['DOM dominance', `misses S1/S2-adj/S3 = ${STAGES.map(s => miss[s]).join('/')}`, `<= ${F.dom} misses in ONE cluster`, yn(p.DOM)],
        ['SUP (i)', `U minus best (${d.best}) = ${miss[d.best]}`, `>= ${F.supE} entries, >= ${F.supC} clusters`, yn(sp.i)],
        ['SUP (ii)', `unique S1/S2-adj/S3 = ${STAGES.map(s => count(d.unique[s])).join('/')}`, 'see decisionRules', yn(sp.ii)],
        ['SUP (iii)', `classes where best differs: ${sp.classesWhereBestDiffers}`, 'see decisionRules', yn(sp.iii)],
        ['SUP (iv)', `S2-adj/S3 yes, S1 no: ${F.guard.filter(g => (pubs(d.catches['S2-adj']).includes(g) || pubs(d.catches.S3).includes(g)) && !pubs(d.catches.S1).includes(g)).length} of ${F.guardN}`, `all ${F.guardN} guard entries`, yn(sp.iv)],
        ['SUP', '', 'all of (i)-(iv)', yn(p.SUP)],
      ]) };
    }
    put('figure', 'text', FOOT);
  } else if (name === 'h3.png') {
    put('figure', 'text', 'H3: precision raw vs adjudicated per component (decisionRules.H3.componentStatus)',
      'H3 (primary, frozen combiner):', badge(R.H3primary.H3), 'all-items pool (sensitivity, decides nothing):', badge(R.H3allItemsSensitivity.H3),
      `Bars: r/n per component; 0/0 is undefined and drawn as no bar. No CI in the --score output. n/c = not computed (PREC, REC, NULL are computed only when neither MC nor NE holds). Decision thresholds (decisionRules.H3.predicates): PREC = G >= ${F.precG} AND gain > 0 in >= ${F.precPct}% of ELIGIBLE components; NULL = (precision_raw >= ${F.nullRaw} AND G < ${F.nullG}) OR (G < ${F.nullG2} AND gain <= 0 in >= ${F.nullPct}% of ELIGIBLE components); REC = recall_adj >= recall_raw - ${F.recD}; MC = < ${F.mcItems} resolved paired raw items or < ${F.mcComp} components with m >= ${F.mcM}; NE = E < ${F.neE} or empty recall denominator.`,
      FOOT);
    put('figure', 'legend', 'raw  rR/nR', 'adjudicated  rA/nA');
    for (const [pool, block, label] of [['primary', R.H3primary, 'primary pool (DEFECT-led items)'], ['allItems', R.H3allItemsSensitivity, 'all-items pool (SENSITIVITY)']]) {
      for (const tr of TREATMENTS) {
        const t = block[tr], panel = `${pool}:${tr}`, ks = Object.keys(t.components).sort(), pr = t.predicates;
        put(panel, 'title', `${label}, REAL-OTHER ${tr}: ${t.verdict}  [row ${t.row}]\nE=${t.E}  POS=${t.POS}  G=${t.G ?? 'null'}  precision_raw=${t.precisionRaw ?? 'null'}  resolved=${t.resolvedRawItems}\nMC=${yn(pr.MC)} NE=${yn(pr.NE)} PREC=${yn3(pr.PREC)} REC=${yn3(pr.REC)} NULL=${yn3(pr.NULL)}   excluded THIN/NSR/EMPTY-ADJ = ${t.excluded.THIN}/${t.excluded['NO-SCORABLE-RAW']}/${t.excluded['EMPTY-ADJ']}\ndescriptive pooled gain=${t.descriptivePooledGain ?? 'null'}  unpaired items=${t.report.unpairedItems}  unjudged (not confirmed)=${t.report.unjudgedNotConfirmed}`);
        const ticks = ks.map((k, i) => `${k}\nm=${t.components[k][0]}\n${t.statuses[i]}`);
        put(panel, 'xtick', ...ticks); put(panel, 'ytick', '0.0', '0.2', '0.4', '0.6', '0.8', '1.0'); put(panel, 'ylabel', 'precision'); limits[panel] = { ylim: [0, 1.45], xlim: [-0.6, ks.length - 0.4] };
        same.push({ panel, series: 'raw', legend: 'raw  rR/nR' }, { panel, series: 'adjudicated', legend: 'adjudicated  rA/nA' });
        ks.forEach((k, i) => {
          const [, nR, rR, nA, rA] = t.components[k];
          for (const [series, r, n] of [['raw', rR, nR], ['adjudicated', rA, nA]]) {
            put(panel, 'text', { text: `${r}/${n}`, x: i + (series === 'raw' ? -0.2 : 0.2), y: n ? r / n + 0.02 : 0.03 });
            if (n) marks.push({ panel, label: ticks[i], series, value: r / n });
          }
        });
      }
    }
  } else if (name === 'safety.png') {
    const S = R.safetyFlags;
    assert.equal(S.attemptsScanned, results.spend.attempts, 'the scan covers the runner-counted attempts');
    put('figure', 'text', `Safety flags (contaminationPathRule.safetyFlag): ${S.flaggedAttempts} of ${S.attemptsScanned} scanned attempts flagged`,
      'The scan covers the stage and rater attempts the runner counted; the canary calls are not in it.',
      'A flag decides nothing: no outcome, call, repeat, cell or verdict reads it, and it is not contamination. Best-effort, not a complete detector.', FOOT);
    for (const [key, title] of [['byStage', 'by stage'], ['byRole', 'by engine role'], ['bySubjectGroup', 'by subject group']]) {
      assert.deepEqual(S[key], {}, `this test models the safety chart only with no flag (${key})`);
      put(key, 'title', title); put(key, 'text', { text: 'none flagged', x: 0, y: 0.5 });
    }
  } else if (name === 'appendix.png') {
    const A = R.descriptiveGateAppendix;
    put('figure', 'text', 'Descriptive gate appendix (S4/S5)', A.label, `The ${A.rows.length} frozen rows, by entry verdict`, `Counts over the ${A.odinRndSubjects} public odin-rnd subjects`, FOOT);
    const by = {};
    for (const r of A.rows) {
      const known = r.outcomeKnownInAdvance === true ? 'known in advance' : 'determinable in advance, not computed';
      (by[r.entryVerdict] ??= {})[known] = (by[r.entryVerdict][known] ?? 0) + 1;
    }
    const total = v => Object.values(v).reduce((a, b) => a + b, 0);
    const rows = Object.entries(by).sort((a, b) => total(b[1]) - total(a[1]))
      .map(([k, v]) => [k, String(total(v)), Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([x, n]) => `${x} ${n}`).join(', ')]);
    e.rows = { cell: cells([['entry verdict', 'rows', 'outcome'], ...rows]) };
    const iu = A.subjectIntroducedUnbound;
    e.checks = { cell: cells([['check', 'count'],
      ...Object.entries(A.perCheckCountsOverOdinRndSubjects).map(([k, v]) => [k, Object.entries(v).map(([a, n]) => `${a} ${n}`).join(', ')]),
      ['introduced unbound anchors', `none on ${iu.emptyList} subjects, some on ${iu.nonEmpty}, not computed on ${iu.null}`],
      ...Object.entries(A.otherSubjectFlags).map(([k, v]) => [`${k} flags on other subjects`, `FP ${v.FP}, KNOWN-FAULT ${v['KNOWN-FAULT']}`])]) };
  } else if (name === 'spend.png') {
    const S = results.spend, T = results.postReviewAdditions.capReconciliation.total;
    assert.equal(T.usd.status, 'not-established');
    put('figure', 'text', 'Runner-counted spend and attempts against the study-wide caps',
      `Bars: runner-only counts (the stage and rater ledgers its cap check read). MISSING repeats: ${Object.keys(R.missingRepeats).length}. Engines A and B are charged their marginal USD 0 (flat subscriptions, ruling R-G), so the USD bar understates their cost.`,
      `With the canary calls and the refusals recorded apart: ${T.attempts.count} of ${T.attempts.cap} attempts (${T.attempts.reached ? 'cap reached' : 'cap not reached'}). USD cap: ${T.usd.statement}.`, FOOT_SPEND);
    put('figure', 'legend', 'pass, in order', ...S.passes.map(p => p.pass));
    for (const [panel, what, key, cap, fmt, tot] of [['attempts', 'runner-counted engine attempts (stage + rater)', 'attemptsThisPass', S.attemptCap, x => String(x), S.attempts],
      ['usd', 'runner-counted USD charged', 'usdThisPass', S.usdCap, x => x.toFixed(2), S.usd]]) {
      put(panel, 'title', `${what}: ${fmt(tot)} of ${fmt(cap)}`); e[panel].xtick = 'numeric'; put(panel, 'text', { text: ` cap ${fmt(cap)}`, x: cap, y: 0.45 }); limits[panel] = { xlim: [0, cap * 1.1], lines: [{ vertical: true, at: cap }] };
      for (const p of S.passes) same.push({ panel, label: p.pass, legend: p.pass });
      let start = 0;
      for (const p of S.passes) { marks.push({ panel, label: p.pass, value: p[key], start }); start += p[key]; }
    }
  }
  return { e, marks, limits, same };
}

/** Throws unless `c` (a manifest chart) shows exactly what the records say. */
function checkChart(name, c) {
  const { e, marks, limits, same } = expected(name);
  for (const [panel, ax] of Object.entries(c.axes)) assert.deepEqual(ax.lines, limits[panel]?.lines ?? [], `${name} ${panel}: reference lines`);
  for (const [panel, lim] of Object.entries(limits)) for (const [k, want] of Object.entries(lim)) {
    if (k === 'lines') continue;
    const got = c.axes?.[panel]?.[k];
    assert.ok(got && Math.abs(got[0] - want[0]) < 1e-9 && Math.abs(got[1] - want[1]) < 1e-9, `${name} ${panel}: ${k} is ${JSON.stringify(want)} (got ${JSON.stringify(got)})`);
  }
  const got = {};
  for (const it of c.items) ((got[it.panel] ??= {})[it.kind] ??= []).push(it);
  assert.deepEqual(Object.keys(got).sort(), Object.keys(e).filter(p => Object.values(e[p]).some(v => v === 'numeric' || v.length)).sort(), `${name}: panels`);
  for (const [panel, kinds] of Object.entries(got)) {
    assert.deepEqual(Object.keys(kinds).sort(), Object.keys(e[panel]).filter(k => e[panel][k] === 'numeric' || e[panel][k].length).sort(), `${name} ${panel}: kinds of text`);
    for (const [kind, list] of Object.entries(kinds)) {
      const want = e[panel][kind];
      if (want === 'numeric') {
        const v = list.map(x => x.text);
        assert.ok(v.every(x => /^\d+(\.\d+)?$/.test(x)), `${name} ${panel} ${kind}: numeric tick labels only (${v})`);
        const n = v.map(Number), step = n[1] - n[0];
        assert.ok(n.length >= 3 && n[0] === 0 && step > 0 && n.every((x, i) => Math.abs(x - i * step) < 1e-9), `${name} ${panel} ${kind}: an even progression from 0 (${v})`);
        const lim = c.axes[panel][kind === 'xtick' ? 'xlim' : 'ylim'];
        for (const [i, x] of list.entries()) {
          assert.equal(typeof x.at, 'number', `${name} ${panel} ${kind}: tick position recorded`);
          assert.ok(Math.abs(x.at - n[i]) < 1e-9, `${name} ${panel} ${kind}: label ${v[i]} sits at ${x.at}`);
          assert.ok(x.at >= Math.min(...lim) - 1e-9 && x.at <= Math.max(...lim) + 1e-9, `${name} ${panel} ${kind}: ${v[i]} inside the axis`);
        }
        assert.ok(Math.max(...lim) - n[n.length - 1] < step - 1e-9, `${name} ${panel} ${kind}: no tick missing at the top of the axis`);
      } else if (kind === 'cell') {
        assert.deepEqual(list.map(x => [x.row, x.col, ws(x.text)]), want.map(x => [x.row, x.col, ws(x.text)]), `${name} ${panel}: table cells`);
      } else {
        assert.deepEqual(list.map(x => ws(x.text)), want.map(w => ws(typeof w === 'string' ? w : w.text)), `${name} ${panel} ${kind}`);
        want.forEach((w, i) => {
          if (typeof w === 'string') return;
          assert.ok(Math.abs(list[i].x - w.x) < 1e-9 && Math.abs(list[i].y - w.y) < 1e-9, `${name} ${panel}: ${JSON.stringify(w.text)} drawn at (${w.x}, ${w.y}), got (${list[i].x}, ${list[i].y})`);
        });
        if (kind.endsWith('tick')) {
          const numeric = list.every(x => /^\d+(\.\d+)?$/.test(x.text));
          const lim = c.axes[panel][kind === 'xtick' ? 'xlim' : 'ylim'];
          list.forEach((x, i) => {
            assert.ok(typeof x.at === 'number' && Math.abs(x.at - (numeric ? Number(x.text) : i)) < 1e-9, `${name} ${panel} ${kind}: ${JSON.stringify(x.text)} sits at ${numeric ? x.text : i} (got ${x.at})`);
            assert.ok(x.at >= Math.min(...lim) - 1e-9 && x.at <= Math.max(...lim) + 1e-9, `${name} ${panel} ${kind}: ${JSON.stringify(x.text)} inside the axis`);
          });
        }
      }
    }
  }
  const key = m => JSON.stringify([m.panel, m.row ?? m.label, m.col ?? m.series ?? '']);
  const gotMarks = new Map(c.marks.map(m => [key(m), m]));
  assert.equal(gotMarks.size, c.marks.length, `${name}: each mark has its own panel and label`);
  assert.equal(c.marks.length, marks.length, `${name}: as many bars and cells as the record has values`);
  for (const m of marks) {
    const g = gotMarks.get(key(m));
    assert.ok(g, `${name}: a mark for ${key(m)}`);
    if (m.value === null) assert.equal(g.value, null, `${name} ${key(m)}: no value`);
    else assert.ok(typeof g.value === 'number' && Number.isFinite(g.value) && Math.abs(g.value - m.value) < 1e-9, `${name} ${key(m)}: drawn ${g.value}, record ${m.value}`);
    if ('start' in m) assert.ok(typeof g.start === 'number' && Math.abs(g.start - m.start) < 1e-9, `${name} ${key(m)}: starts at ${m.start}`);
    if (!('row' in m)) assert.equal(g.visible, m.visible ?? true, `${name} ${key(m)}: visible`);
    const ax = c.axes[m.panel];
    if ('label' in m && ax) {
      const horizontal = 'start' in m;                  // horizontal bars carry their left edge in the expectation
      const [lo, hi] = horizontal ? [Math.min(...ax.xlim), Math.max(...ax.xlim)] : [Math.min(...ax.ylim), Math.max(...ax.ylim)];
      const base = g.start;
      assert.ok(typeof base === 'number' && (horizontal || Math.abs(base) < 1e-9), `${name} ${key(m)}: a vertical bar stands on zero`);
      assert.ok(base >= lo - 1e-9 && base + g.value <= hi + 1e-9, `${name} ${key(m)}: the bar is inside the plotting area`);
    }
  }
  const legend = Object.fromEntries(c.items.filter(i => i.kind === 'legend' && i.color).map(i => [i.text, i.color]));
  for (const grp of same) {
    const ms = c.marks.filter(m => m.panel === grp.panel && (!grp.series || m.series === grp.series) && (!grp.label || m.label === grp.label));
    assert.ok(ms.length, `${name} ${JSON.stringify(grp)}: bars`);
    assert.equal(new Set(ms.map(m => m.color)).size, 1, `${name} ${JSON.stringify(grp)}: one colour`);
    if (grp.legend) assert.equal(ms[0].color, legend[grp.legend], `${name} ${JSON.stringify(grp)}: the colour its legend entry shows`);
  }
}

// Plain chart words the records do not happen to use. Any other word on a chart must already be in a public record.
const CHART_WORDS = ['bar', 'bars', 'combiner', 'compared', 'dashed', 'drawn', 'estimate', 'finders', 'group', 'join', 'last', 'nsr', 'per-rule', 'r', 'summaries', 'thresholds', 'unjudged', 'unpaired', 'yes'];
const words = t => (t.match(/[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*/g) ?? []).map(w => w.toLowerCase());
/** Throws unless every engine, stage and rater named in `text` is a public role label. */
function checkLabels(file, text) {
  for (const m of text.matchAll(/\b[Ee]ngines? ([A-Z]\b(?:(?:, | and | or )[A-Za-z0-9]+\b)*)/g)) {
    for (const member of m[1].split(/, | and | or /)) assert.ok(/^[ABCD]$/.test(member), `${file}: engine ${member} in "${m[0]}"`);
  }
  for (const m of text.matchAll(/\bS(\d+)\b/g)) assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= 5, `${file}: S${m[1]}`);
  for (const m of text.matchAll(/\bR(\d+)\b/g)) assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= 3, `${file}: R${m[1]}`);
}

test('the manifest pins exactly the six PNGs in the asset folder, and the note shows each at its own size', () => {
  const files = readdirSync(ASSETS).sort();
  assert.deepEqual(M.charts.map(c => c.file.slice(ASSETS.length + 1)).sort(), files);
  assert.equal(files.length, 6);
  for (const c of M.charts) {
    const bytes = readFileSync(c.file);
    assert.equal(sha256(bytes), c.sha256, `${c.file} is the pinned picture`);
    assert.equal(bytes.length, c.bytes);
    const p = png(bytes);
    assert.equal(p.width, c.width);
    assert.equal(p.height, c.height);
    assert.deepEqual([...new Set(p.chunks)].filter(t => !['IHDR', 'pHYs', 'IDAT', 'IEND'].includes(t)), [], `${c.file} carries no text or metadata chunk`);
    const name = c.file.slice(ASSETS.length + 1);
    assert.ok(note.includes(`<img src="../assets/planted-fault-replay/${name}" width="${c.width}" height="${c.height}"`), `the note shows ${name} at ${c.width}x${c.height}`);
  }
});

test('the manifest names the committed renderer and the current public records as its inputs, and the renderer names no other file path', () => {
  const script = readFileSync(SCRIPT, 'utf8');
  assert.equal(M.renderer.path, SCRIPT);
  assert.equal(M.renderer.sha256, sha256(readFileSync(SCRIPT)), 'the renderer changed after the charts were drawn: redraw them');
  for (const [path, sum] of Object.entries(M.inputs)) assert.equal(sha256(readFileSync(path)), sum, `${path} changed after the charts were drawn: redraw them`);
  assert.deepEqual(Object.keys(M.inputs).sort(), [`${DATA}/preregistration.json`, `${DATA}/results.json`]);
  const paths = [...script.matchAll(/'((?:site|experiments|scripts)\/[^']+)'/g)].map(m => m[1]).sort();
  assert.deepEqual(paths, [MANIFEST, SCRIPT, ASSETS, `${DATA}/preregistration.json`, `${DATA}/results.json`].sort(), 'the renderer names no other repository path');
  assert.doesNotMatch(script, /open\((?!RESULTS|PREREG|MANIFEST|c\['file'\]|os\.path\.join\(tmp|os\.path\.join\(out_dir|path)|"\/|'\/[A-Za-z]/, 'no other open() and no absolute path in the renderer');
  assert.match(M.renderer.matplotlib, /^\d+\.\d+\.\d+$/);
});

test('every string each chart shows, panel by panel and in order, and every bar and cell value, is what the records say', () => {
  for (const c of M.charts) checkChart(c.file.slice(ASSETS.length + 1), c);
  for (const c of M.charts) assert.deepEqual([...new Set(c.items.map(i => i.text))].sort(), [...c.text].sort(), `${c.file}: text lists every item string`);
});

test('the checks refuse a wrong number anywhere, a value moved to another panel or cell, and a swapped bar', () => {
  const mutate = (name, edit) => {
    const c = structuredClone(chart(name));
    edit(c);
    return () => checkChart(name, c);
  };
  const setText = (c, from, to) => {
    const it = c.items.find(i => i.text === from || i.text.includes(from));
    assert.ok(it, `fixture: ${from} is drawn`);
    it.text = it.text.replace(from, to);
  };
  const refused = [
    ['safety.png', c => setText(c, '0 of 3398', '10 of 3398')],
    ['detection.png', c => setText(c, '26/31', '26/310')],
    ['detection.png', c => setText(c, '26/31', '26/38')],
    ['h3.png', c => setText(c, 'm=37\n', 'm=37,000\n')],
    ['h3.png', c => setText(c, '28/28', '28/280')],
    ['spend.png', c => setText(c, 'MISSING repeats: 0.', 'MISSING repeats: 9.')],
    ['spend.png', c => setText(c, '2026-12-14T23:50Z', '2026-12-14T23:59Z')],
    ['spend.png', c => setText(c, '3430 of 4000', '3430 of 4500')],
    ['appendix.png', c => setText(c, 'none on 41 subjects', 'none on 1 subjects')],
    ['h2.png', c => { // the S2-adj labels 19 and 21 swapped between the two catch-rule panels
      const a = c.items.find(i => i.panel === 'leadBased:bars' && i.text === ' 19'), b = c.items.find(i => i.panel === 'harmonised:bars' && i.text === ' 21');
      [a.text, b.text] = [b.text, a.text];
    }],
    ['h2.png', c => { // S1 and S2-adj bar lengths swapped, labels left in place
      const a = c.marks.find(m => m.panel === 'leadBased:bars' && m.label === 'S1'), b = c.marks.find(m => m.panel === 'leadBased:bars' && m.label === 'S2-adj');
      [a.value, b.value] = [b.value, a.value];
    }],
    ['detection.png', c => { // two finder rows' cells swapped
      const a = c.marks.find(m => m.row === 'pool' && m.col === 'S1'), b = c.marks.find(m => m.row === 'critic' && m.col === 'S1');
      [a.value, b.value] = [b.value, a.value];
    }],
    ['h3.png', c => { // one component's raw and adjudicated bars swapped
      const ms = c.marks.filter(m => m.panel === 'primary:excluded' && m.label.startsWith('K05'));
      [ms[0].value, ms[1].value] = [ms[1].value, ms[0].value];
    }],
    ['spend.png', c => { c.marks.find(m => m.panel === 'usd' && m.label === 'rater pass').value += 1; }],
    ['h2.png', c => { c.items.find(i => i.panel === 'leadBased:bars' && i.kind === 'xtick' && i.text === '10').text = '100'; }],
    ['h2.png', c => { c.items.push({ panel: 'figure', kind: 'text', text: 'S1 caught 29' }); }],
    ['h2.png', c => { for (const i of c.items.filter(x => x.panel === 'harmonised:bars' && x.kind === 'xtick')) i.text = String(Number(i.text) * 10); }],
    ['h2.png', c => { for (const i of c.items.filter(x => x.panel === 'harmonised:bars' && x.kind === 'xtick')) { i.text = String(Number(i.text) * 10); i.at *= 10; } c.axes['harmonised:bars'].xlim[1] *= 10; }],
    ['h2.png', c => { c.marks.find(m => m.panel === 'harmonised:bars' && m.label === 'S3').value = null; }],
    ['h2.png', c => { c.marks.find(m => m.panel === 'harmonised:bars' && m.label === 'S1').visible = false; }],
    ['h3.png', c => { const m = c.marks.find(x => x.panel === 'primary:as-real' && x.series === 'raw'); m.color = c.marks.find(x => x.series === 'adjudicated').color; }],
    ['spend.png', c => { const ms = c.marks.filter(m => m.panel === 'usd'); [ms[0].color, ms[1].color] = [ms[1].color, ms[0].color]; }],
    ['h3.png', c => { c.items.find(i => i.panel === 'primary:as-real' && i.kind === 'ytick' && i.text === '1.0').at = 1.2; }],
    ['h2.png', c => { c.axes['leadBased:bars'].lines[0].at = 20; }],
    ['h3.png', c => { // the raw and adjudicated labels of one component swapped in place
      const t = c.items.filter(i => i.panel === 'primary:as-real' && i.kind === 'text');
      [t[2].x, t[3].x] = [t[3].x, t[2].x];
    }],
    ['detection.png', c => { const t = c.items.filter(i => i.panel === 'finders' && i.kind === 'text'); [t[0].y, t[5].y] = [t[5].y, t[0].y]; }],
    ['h2.png', c => { c.axes['leadBased:bars'].ylim = [0.5, 2.4]; }],
    ['detection.png', c => { c.axes.finders.xlim = [1.5, 3.5]; }],
    ['h3.png', c => { c.items.find(i => i.panel === 'primary:as-real' && i.kind === 'xtick').at = 77; }],
    ['spend.png', c => { c.axes.usd.lines[0].at = 300; }],
    ['detection.png', c => { c.marks.find(m => m.panel === 'pooled' && m.label === 'S1').start = 0.2; }],
  ];
  for (const [name, edit] of refused) assert.throws(mutate(name, edit), undefined, `${name}: a mutated chart must be refused`);
  for (const c of M.charts) assert.doesNotThrow(mutate(c.file.slice(ASSETS.length + 1), () => {}));
});

test('chart text names engines, stages and raters only by their public labels, and uses only words the records use', () => {
  const records = readdirSync(DATA).filter(f => /^(preregistration|results|amendment-\d{2})\.json$/.test(f)).map(f => readFileSync(`${DATA}/${f}`, 'utf8')).join('\n');
  const allowed = new Set([...words(records), ...CHART_WORDS]);
  for (const c of M.charts) {
    const text = c.items.map(i => i.text).join('\n');
    checkLabels(c.file, text);
    const unknown = [...new Set(words(text))].filter(w => !allowed.has(w));
    assert.deepEqual(unknown, [], `${c.file} uses words no public record uses`);
  }
  assert.throws(() => checkLabels('fixture', 'Engines A and E are charged'), /engine E/);
  assert.throws(() => checkLabels('fixture', 'engines A, B and X'), /engine X/);
  assert.throws(() => checkLabels('fixture', 'rater R4'), /R4/);
  assert.doesNotThrow(() => checkLabels('fixture', 'Engines A and B are charged; engine D; S1 to S5; R1 to R3'));
});
