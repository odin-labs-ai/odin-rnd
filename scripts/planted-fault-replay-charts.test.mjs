// EXP 026's six charts, as pinned in experiments/planted-fault-replay/charts.json by scripts/planted-fault-replay-charts.py.
// CI cannot redraw them (no matplotlib) and does not read their pixels. This test binds the manifest to the PNG bytes, to
// the two public records the renderer reads and to the renderer itself, and checks the text the renderer read back from
// each figure: every number in it is the record's, and every word in it is a word the public records already use.
// That the pixels show that text rests on the renderer; `python3 scripts/planted-fault-replay-charts.py --check` redraws
// the PNGs and compares bytes.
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
const R = results.results;
const note = readFileSync(NOTE, 'utf8');
const chart = name => M.charts.find(c => c.file === `${ASSETS}/${name}`);
// A drawn string shows `want` only as whole tokens: where `want` starts or ends with a letter, digit or one of . / - _,
// the drawn character next to it must not be one of those. So "0 of 3398" is not found in "10 of 3398", "26/38" not in
// "26/380" or "126/38", "291.64" not in "291.645". Line breaks inside a drawn string match any whitespace in `want`.
const TOKEN = /[A-Za-z0-9_./-]/;
function shows(drawn, want) {
  const a = drawn.replace(/\s+/g, ' '), w = want.replace(/\s+/g, ' ');
  for (let i = a.indexOf(w); i >= 0; i = a.indexOf(w, i + 1)) {
    const before = i === 0 ? '' : a[i - 1], after = a[i + w.length] ?? '';
    if (TOKEN.test(w[0]) && TOKEN.test(before)) continue;
    if (TOKEN.test(w[w.length - 1]) && TOKEN.test(after)) continue;
    return true;
  }
  return false;
}
const has = (name, s) => assert.ok(chart(name).text.some(t => shows(t, s)), `${name} shows ${JSON.stringify(s)} as whole tokens`);
/** A drawn string that is exactly `s` (a bar label, a table cell). */
const exact = (name, s) => assert.ok(chart(name).text.includes(s), `${name} draws exactly ${JSON.stringify(s)}`);
const count = list => (Array.isArray(list) ? list.length : list.publicEntries.length + list.privateRepositoryEntries);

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

test('the manifest names the committed renderer and the current public records as its inputs, and the renderer reads no other file', () => {
  const script = readFileSync(SCRIPT, 'utf8');
  assert.equal(M.renderer.path, SCRIPT);
  assert.equal(M.renderer.sha256, sha256(readFileSync(SCRIPT)), 'the renderer changed after the charts were drawn: redraw them');
  for (const [path, sum] of Object.entries(M.inputs)) assert.equal(sha256(readFileSync(path)), sum, `${path} changed after the charts were drawn: redraw them`);
  assert.deepEqual(Object.keys(M.inputs).sort(), [`${DATA}/preregistration.json`, `${DATA}/results.json`]);
  const paths = [...script.matchAll(/'((?:site|experiments|scripts)\/[^']+)'/g)].map(m => m[1]).sort();
  assert.deepEqual(paths, [MANIFEST, SCRIPT, ASSETS, `${DATA}/preregistration.json`, `${DATA}/results.json`].sort(), 'the renderer names no other file');
  assert.match(M.renderer.matplotlib, /^\d+\.\d+\.\d+$/);
});

test('every number the charts state is the record\'s', () => {
  const ft = R.finderTable;
  const views = ['S1', 'S2-raw', 'S2-adj', 'S3'];
  for (const [finder, row] of Object.entries(ft)) {
    has('detection.png', finder);
    for (const v of views) {
      assert.equal(row[v].missing, 0);
      exact('detection.png', row[v].applicable ? `${row[v].caught}/${row[v].applicable}` : 'n/a');
    }
  }
  for (const v of views) {
    const t = Object.values(ft).reduce((a, f) => ({ c: a.c + f[v].caught, n: a.n + f[v].applicable }), { c: 0, n: 0 });
    exact('detection.png', `${t.c}/${t.n}`);
  }
  has('h2.png', R.H2.H2);
  for (const rule of ['leadBased', 'harmonised']) {
    const { diagnostics: d, verdict, predicates: p } = R.H2.perCatchRule[rule];
    has('h2.png', `${rule} catch rule: catches per stage\n(of ${d.comparedEntries} compared entries; dashed line = |U| = ${count(d.U)})`);
    has('h2.png', verdict);
    for (const s of ['S1', 'S2-adj', 'S3']) exact('h2.png', ` ${count(d.catches[s])}`);
    has('h2.png', `guard caught: ${count(d.guardCaught)} of 2`);
    has('h2.png', `unique S1/S2-adj/S3 = ${['S1', 'S2-adj', 'S3'].map(s => count(d.unique[s])).join('/')}`);
    assert.equal(typeof p.GF, 'boolean');
  }
  for (const [block, label] of [[R.H3primary, 'primary pool (DEFECT-led items)'], [R.H3allItemsSensitivity, 'all-items pool (SENSITIVITY)']]) {
    for (const tr of ['as-real', 'excluded']) {
      const t = block[tr];
      has('h3.png', `${label}, REAL-OTHER ${tr}: ${t.verdict}  [row ${t.row}]\nE=${t.E}  POS=${t.POS}  G=${t.G}  precision_raw=${t.precisionRaw}  resolved=${t.resolvedRawItems}`);
      for (const [m, nR, rR, nA, rA] of Object.values(t.components)) {
        if (nR) exact('h3.png', `${rR}/${nR}`);
        if (nA) exact('h3.png', `${rA}/${nA}`);
        has('h3.png', `m=${m}`);
      }
    }
    has('h3.png', block.H3);
  }
  const sf = R.safetyFlags;
  has('safety.png', `${sf.flaggedAttempts} of ${sf.attemptsScanned} attempts flagged`);
  const s = results.spend;
  has('spend.png', `runner-counted engine attempts (stage + rater): ${s.attempts} of ${s.attemptCap}`);
  has('spend.png', `runner-counted USD charged: ${s.usd.toFixed(2)} of ${s.usdCap.toFixed(2)}`);
  const t = results.postReviewAdditions.capReconciliation.total;
  has('spend.png', `${t.attempts.count} of ${t.attempts.cap} attempts (cap not reached)`);
  has('spend.png', `USD cap: ${t.usd.statement}.`);
  assert.ok(!chart('spend.png').text.some(x => /at most|293\.28|upper bound|cap not reached on/i.test(x)), 'spend.png states no assumed USD bound');
  assert.ok(!chart('spend.png').text.some(x => /No cap was reached/.test(x)));
  for (const p of s.passes) has('spend.png', p.pass);
  const A = R.descriptiveGateAppendix;
  const byVerdict = {};
  for (const r of A.rows) byVerdict[r.entryVerdict] = (byVerdict[r.entryVerdict] ?? 0) + 1;
  assert.deepEqual(byVerdict, { 'GATE-CATCH': 5, 'ENTRY-INCONCLUSIVE': 1 });
  const cells = chart('appendix.png').text;
  for (const [v, n] of Object.entries(byVerdict)) {
    const i = cells.indexOf(v);
    assert.ok(i >= 0 && cells[i + 1] === String(n), `appendix.png counts ${n} ${v}`);
  }
  has('appendix.png', `none on ${A.odinRndSubjects} subjects, some on 0, not computed on 0`);
  for (const r of A.rows) assert.ok(!cells.some(x => x.includes(r.entry)), `appendix.png draws no row entry (${r.entry})`);
  assert.ok(!cells.some(x => /\b(?:rnd|labs)\d+-/.test(x)), 'appendix.png draws no entry identifier');
  for (const [check, c] of Object.entries(A.perCheckCountsOverOdinRndSubjects)) {
    has('appendix.png', check);
    has('appendix.png', Object.entries(c).map(([k, v]) => `${k} ${v}`).join(', '));
  }
  has('appendix.png', `Counts over the ${A.odinRndSubjects} public odin-rnd subjects`);
});

// Plain chart words the records do not happen to use. Any other word on a chart must already be in a public record.
const CHART_WORDS = ['bar', 'bars', 'combiner', 'compared', 'dashed', 'drawn', 'estimate', 'finders', 'group', 'join', 'nsr', 'per-rule', 'r', 'thresholds', 'unjudged', 'unpaired', 'yes'];

test('chart text names engines, stages and raters only by their public labels, and uses only words the records use', () => {
  const words = t => (t.match(/[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*/g) ?? []).map(w => w.toLowerCase());
  const records = readdirSync(DATA).filter(f => /^(preregistration|results|amendment-\d{2})\.json$/.test(f)).map(f => readFileSync(`${DATA}/${f}`, 'utf8')).join('\n');
  const allowed = new Set([...words(records), ...CHART_WORDS]);
  for (const c of M.charts) {
    const text = c.text.join('\n');
    for (const m of text.matchAll(/\b[Ee]ngines? ([A-Z])\b/g)) assert.ok('ABCD'.includes(m[1]), `${c.file}: engine ${m[1]}`);
    for (const m of text.matchAll(/\bS(\d)\b/g)) assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= 5, `${c.file}: S${m[1]}`);
    for (const m of text.matchAll(/\bR(\d)\b/g)) assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= 3, `${c.file}: R${m[1]}`);
    const unknown = [...new Set(words(text))].filter(w => !allowed.has(w));
    assert.deepEqual(unknown, [], `${c.file} uses words no public record uses`);
  }
  assert.ok(chart('spend.png').text.includes('pass, in order'));
});

test('the drawn-text matcher takes whole tokens only: a number inside a longer number never passes', () => {
  const fails = [
    ['10 of 3398 attempts flagged', '0 of 3398 attempts flagged'],
    ['26/380', '26/38'], ['126/38', '26/38'], ['226/38 caught', '26/38'],
    ['none on 41 subjects', 'none on 1 subjects'], ['11 of 41', '1 of 41'], ['1 of 410', '1 of 41'],
    ['USD 291.645 recorded', 'USD 291.64'], ['m=370', 'm=37'], ['S4-BIND-X', 'S4-BIND'], ['3398 of 40000', '3398 of 4000'],
  ];
  for (const [drawn, want] of fails) assert.equal(shows(drawn, want), false, `${JSON.stringify(want)} must not be found in ${JSON.stringify(drawn)}`);
  const passes = [
    ['0 of 3398 attempts flagged', '0 of 3398 attempts flagged'], ['Safety flags: 0 of 3398 attempts flagged', '0 of 3398 attempts flagged'],
    ['26/38', '26/38'], ['26/38, 1 MISSING', '26/38'], ['K02\nm=37\nNONPOS', 'm=37'], ['(of 29 compared entries)', '29 compared'],
    ['a\nwrapped line', 'a wrapped line'],
  ];
  for (const [drawn, want] of passes) assert.equal(shows(drawn, want), true, `${JSON.stringify(want)} must be found in ${JSON.stringify(drawn)}`);
  // and against the real charts: the wrong number is refused where the right one is drawn
  const sf = R.safetyFlags;
  assert.equal(chart('safety.png').text.some(t => shows(t, `${sf.flaggedAttempts + 10} of ${sf.attemptsScanned} attempts flagged`)), false);
  assert.equal(chart('safety.png').text.some(t => shows(t, `${sf.flaggedAttempts} of ${sf.attemptsScanned} attempts flagged`)), true);
  assert.equal(chart('detection.png').text.some(t => shows(t, '26/380')), false);
});
