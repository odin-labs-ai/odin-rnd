import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fitMapProblems, pinFor, pinProblems, readFitMap, renderFitMap, VERDICT_WORDS, withFailoverResults } from './lab-fit-map.mjs';
import { vendor } from './vendor-fit-map.mjs';
import { renderLabs } from './labs.mjs';

// "Where each store fits" (mission rnd-labs-human-first-1024). The lab's own fit map is private, so every source here
// is written by the test at run time, shaped like the real one; only the committed public file is read from site/.
const temp = mkdtempSync(join(tmpdir(), 'lab-fit-map-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const committed = JSON.parse(readFileSync('site/data/labs/fit-map.json', 'utf8'));
const hex = (n, d) => d.repeat(n);

const source = () => ({
  format: 'odin-fit-map', version: 1, built_at_commit: hex(40, 'a'),
  question: 'where does each store fit Odin? (per scenario; no overall winner)',
  rule: 'a verdict fills only from the experiment\'s committed RESULT.json; predictions are the frozen ones',
  verdict_words: [...VERDICT_WORDS],
  labs: [
    { lab: 'EXP 020', dir: '.ai/experiments/x-home', published: { odin_rnd: hex(40, 'b'), how: 'odin-rnd PR #76 (a note)' },
      prereg: { file: '.ai/experiments/x-home/PREREG.md', commit: hex(40, 'c'), status: 'main', sha256: hex(64, 'd') }, stage: 'pre-registered',
      cells: [{ scenario: 'S1', what: 'order-preserving records', verdict: null, predictions: { this_pc: 'both-fit', mongodb_advocate: 'both-fit', postgres_advocate: 'both-fit, leaning postgres-fits' } }] },
    { lab: 'Lab 02 (v1.1)', dir: '.ai/experiments/lab02-x', published: null,
      prereg: { file: '.ai/experiments/lab02-x/PREREG.md', commit: hex(40, 'e'), status: 'main', sha256: hex(64, 'f') }, stage: 'frozen, not yet published',
      cells: [{ scenario: 'F1', what: 'node death', verdict: null, predictions: { this_pc: 'mongodb-fits' } }] },
    { lab: 'Lab 03', dir: '.ai/experiments/lab02-y', published: null, stage: 'design',
      design: { file: '.ai/experiments/lab02-y/DESIGN.md', commit: hex(40, '1'), status: 'main' },
      cells: [{ scenario: 'company-store', what: 'the records (design; not yet frozen)', verdict: null, predictions: {} }] },
  ],
});
const mapping = { as: { 'EXP 020': 'EXP 020', 'Lab 02 (v1.1)': 'Lab 03', 'Lab 03': 'Lab 04' },
  title: { 'EXP 020': 'Home ground', 'Lab 02 (v1.1)': 'Failover', 'Lab 03': 'The company store' },
  page: { 'EXP 020': 'journal/mongodb-home-ground-pre-registration.html' } };
const bytes = obj => Buffer.from(JSON.stringify(obj, null, 1));
const COMMIT = hex(40, '9');

test('the committed fit map passes the build gate and shows the five published failover verdicts beside the frozen predictions', () => {
  assert.deepEqual(fitMapProblems(committed), []);
  assert.equal(committed.vendored.sourceSha256, '89870a85f42f025a79b01129a0ccae8c4292a4ab42920323ac109466199df1e5');
  assert.equal(committed.vendored.commit, '14a29c9dedc4b1d0c7edd6d3da78a55f5dadde61');
  assert.deepEqual(committed.labs.map(lab => lab.lab), ['EXP 020', 'Lab 03', 'Lab 04'], 'the site\'s numbering: Lab 03 failover, Lab 04 company store');
  assert.deepEqual(committed.vendored.transform.map(t => [t.lab, t.as]), [['EXP 020', 'EXP 020'], ['Lab 02 (v1.1)', 'Lab 03'], ['Lab 03', 'Lab 04']]);
  const cells = committed.labs.flatMap(lab => lab.cells);
  assert.equal(cells.length, 10);
  assert.deepEqual(committed.labs[1].cells.map(c => c.verdict), ['mongodb-fits', 'mongodb-fits', 'postgres-fits', 'mongodb-fits', 'postgres-fits']);
  assert.deepEqual(withFailoverResults(committed, readFileSync('site/data/failover/results.json')), committed);
  assert.equal(cells.filter(c => c.result === 'data/failover/results.json').length, 5);
  const html = renderFitMap(committed);
  assert.equal((html.match(/class="fit-pending">Pending</g) ?? []).length, 5);
  // The feed-check basis shows on exactly the two feed-decided verdicts (F2b and components) of the published Lab 03,
  // and a record without its results digest is refused before it can render (review 2bb1b73a item 39; see the next test).
  // Each scenario row is checked on its own, so a label moved to another row fails here (review be20adea item 39).
  assert.deepEqual(feedCheckRows(html), FEED_CHECK_ROWS);
  assert.equal((html.match(/<span class="fit-none">On the feed check<\/span>/g) ?? []).length, 2);
  assert.match(html, /5 of 10 scenarios, across the 3 comparisons below, have a verdict so far\./);
  assert.match(html, /<th scope="col">Predictions, frozen before the run<\/th>/);
  assert.match(html, /<li><span>PostgreSQL advocate \(an AI model\):<\/span> both-fit, leaning postgres-fits<\/li>/);
  assert.match(html, /<a href="\.\.\/journal\/mongodb-home-ground-pre-registration\.html">EXP 020: /);
  assert.match(html, /<a href="\.\.\/journal\/failover-results\.html">Lab 03: /, 'Lab 03 links its published results (EXP 021)');
  assert.match(html, /<h3 id="fit-2">Lab 04: [^<]+<\/h3>/, 'a lab without a public page is a plain label');
  const raw = readFileSync('site/data/labs/fit-map.json', 'utf8');
  for (const leak of ['.ai/', 'PREREG', 'DESIGN.md', 'RESULT.json', 'lab02-', '"dir"', 'odin_rnd', 'this_pc', 'Mac']) assert.ok(!raw.includes(leak) && !html.includes(leak), leak);
});

// Every scenario row of every lab table, in order, as [lab heading, scenario, whether the row carries the feed-check
// basis]. The basis belongs on Lab 03's F2b and components rows and nowhere else.
const FEED_CHECK = '<span class="fit-none">On the feed check</span>';
function feedCheckRows(html) {
  const rows = [];
  for (const [, heading, body] of html.matchAll(/<h3 id="fit-\d+">(?:<a [^>]*>)?([^<:]+):[\s\S]*?<\/h3>([\s\S]*?)(?=<h3 id="fit-|$)/g))
    for (const [, scenario, cells] of body.matchAll(/<tr><th scope="row"><span class="technical">([^<]+)<\/span>[^<]*<\/th>([\s\S]*?)<\/tr>/g))
      rows.push([heading, scenario, cells.split(FEED_CHECK).length - 1]);
  return rows;
}
const FEED_CHECK_ROWS = [...committed.labs.flatMap(lab => lab.cells.map(cell => [lab.lab, cell.scenario, lab.lab === 'Lab 03' && ['F2b', 'components'].includes(cell.scenario) ? 1 : 0]))];

test('the feed-check row check binds each label to its own scenario row', () => {
  const html = renderFitMap(committed);
  assert.equal(FEED_CHECK_ROWS.length, 10);
  assert.equal(FEED_CHECK_ROWS.filter(([, , n]) => n).length, 2);
  // A label moved from F2b to F1 keeps the page-wide count at two; the per-row check refuses it.
  const f2b = html.match(/<tr><th scope="row"><span class="technical">F2b<\/span>[\s\S]*?<\/tr>/)[0];
  const f1 = html.match(/<tr><th scope="row"><span class="technical">F1<\/span>[\s\S]*?<\/tr>/g).find(row => !row.includes(FEED_CHECK) && html.indexOf(row) > html.indexOf('id="fit-1"'));
  const moved = html.replace(f2b, f2b.replace(FEED_CHECK, '')).replace(f1, f1.replace('</td>', `${FEED_CHECK}</td>`));
  assert.equal(moved.split(FEED_CHECK).length - 1, 2, 'the page-wide count is unchanged');
  assert.notDeepEqual(feedCheckRows(moved), FEED_CHECK_ROWS, 'the moved label is caught');
});

test('a published failover result needs its own Lab 03 row on its pre-registration page: missing, renamed or retargeted is refused', () => {
  const cases = [
    // Retargeted to the (valid) results-study page with the verdicts blanked: nothing else would catch it.
    [map => { const lab = map.labs[1]; lab.page = 'journal/failover-results.html'; map.vendored.transform[1].page = lab.page; lab.stage = 'frozen, not yet published';
      for (const cell of lab.cells) { cell.verdict = null; cell.result = null; } delete map.vendored.failoverResultsSha256; },
      /Lab 03 links "journal\/failover-results\.html", not its pre-registration journal\/failover-pre-registration\.html/],
    [map => { map.labs.splice(1, 1); map.vendored.transform.splice(1, 1); }, /needs exactly one Lab 03 row to show them \(found 0\)/],
    [map => { map.labs[1].lab = 'Lab 05'; map.vendored.transform[1].as = 'Lab 05'; }, /needs exactly one Lab 03 row to show them \(found 0\)[\s\S]*is the page of Lab 05, not of Lab 03 alone/],
    [map => { map.labs[1].page = null; map.vendored.transform[1].page = null; }, /Lab 03 links null, not its pre-registration/],
  ];
  for (const [edit, expected] of cases) {
    const map = structuredClone(committed);
    edit(map);
    assert.match(fitMapProblems(map).join('\n'), expected, String(expected));
  }
});

// A site root before EXP 021 was published (no data/failover/results.json): the synthetic fit maps below model that stage.
const PRE = join(temp, 'site-pre-exp021');
mkdirSync(PRE, { recursive: true });
cpSync('site/journal', join(PRE, 'journal'), { recursive: true });

test('EXP 021 publication rejects a stale stage, substituted verdict or stale result digest', () => {
  for (const edit of [
    map => { map.labs[1].stage = 'frozen, not yet published'; },
    map => { map.labs[1].cells[2].verdict = 'mongodb-fits'; },
    map => { delete map.vendored.failoverResultsSha256; },
  ]) {
    const map = structuredClone(committed);
    edit(map);
    assert.match(fitMapProblems(map).join('\n'), /published failover results differ/);
  }
});

test('the Labs page carries the matrix, and the build reads it through renderLabs', () => {
  const page = renderLabs()['labs/index.html'];
  assert.match(page, /<section class="company-section company-width" id="fit-map" aria-labelledby="fit-map-title">/);
  assert.doesNotMatch(page, /<!--LABS_FIT_MAP-->/);
});

test('vendoring is reproducible byte for byte and records every change it makes', () => {
  const src = bytes(source());
  const once = `${JSON.stringify(vendor({ commit: COMMIT, fileBytes: src, ...mapping }), null, 1)}\n`;
  const file = join(temp, 'fit-map.json');
  writeFileSync(file, src);
  const cli = execFileSync(process.execPath, ['scripts/vendor-fit-map.mjs', '--commit', COMMIT, '--file', file,
    '--as', 'EXP 020=EXP 020', '--title', 'EXP 020=Home ground', '--page', 'EXP 020=journal/mongodb-home-ground-pre-registration.html',
    '--as', 'Lab 02 (v1.1)=Lab 03', '--title', 'Lab 02 (v1.1)=Failover', '--as', 'Lab 03=Lab 04', '--title', 'Lab 03=The company store'], { encoding: 'utf8' });
  assert.equal(cli, once);
  const record = JSON.parse(once);
  assert.deepEqual(fitMapProblems(record, PRE), []);
  assert.deepEqual(record.vendored.renamed.map(r => [r.fromSha256, r.to]), ['this_pc', 'mongodb_advocate', 'postgres_advocate'].map((k, i) => [createHash('sha256').update(k).digest('hex'), ['lab', 'mongodbAdvocate', 'postgresAdvocate'][i]]));
  assert.deepEqual(record.vendored.reworded, [{ field: 'rule', fromSha256: createHash('sha256').update('RESULT.json').digest('hex'), to: 'result record' }]);
  assert.deepEqual(record.labs[0].published, { commit: hex(40, 'b'), pr: 76 });
  assert.deepEqual(record.labs[2].record, { kind: 'design', commit: hex(40, '1'), status: 'main', sha256: null });
  assert.deepEqual(record.labs[0].cells[0].predictions, { lab: 'both-fit', mongodbAdvocate: 'both-fit', postgresAdvocate: 'both-fit, leaning postgres-fits' });
  for (const leak of ['.ai/', 'PREREG', 'DESIGN', 'a note', 'lab02-']) assert.ok(!once.includes(leak), leak);
});

test('the vendor refuses what it does not know: a field, a predictor, a status, a verdict, a lab without a name', () => {
  const refuse = (edit, expected, extra = {}) => {
    const s = source(); edit(s);
    assert.throws(() => vendor({ commit: COMMIT, fileBytes: bytes(s), ...mapping, ...extra }), expected, String(expected));
  };
  refuse(s => { s.labs[0].cells[0].result = 'x'; }, /cells\/0: unknown field result/);
  refuse(s => { s.labs[0].owner = 'x'; }, /\/labs\/0: unknown field owner/);
  refuse(s => { s.labs[1].cells[0].predictions.guest = 'x'; }, /unknown predictor guest/);
  refuse(s => { s.labs[1].prereg.status = 'draft'; }, /record status "draft"/);
  refuse(s => { s.labs[1].cells[0].verdict = 'mostly-mongodb'; }, /"mostly-mongodb" is not a verdict word/);
  refuse(s => { s.labs[1].cells[0].verdict = 'mongodb-fits'; }, /a verdict without --result for Lab 02 \(v1\.1\)\/F1/);
  refuse(s => { s.labs.push({ ...s.labs[2], lab: 'Lab 09' }); }, /no --as for Lab 09/);
  refuse(s => { s.verdict_words.push('maybe'); }, /verdict_words: not exactly/);
  refuse(() => {}, /--result Lab 03\/F9: the fit map has no such cell/, { result: { 'Lab 03/F9': 'labs/' } });
  const filled = source(); filled.labs[1].cells[0].verdict = 'mongodb-fits';
  // A filled cell links its own experiment's published results record; in a site where that record exists it passes.
  const filledHome = source(); filledHome.labs[0].cells[0].verdict = 'both-fit';
  const record = vendor({ commit: COMMIT, fileBytes: bytes(filledHome), ...mapping, result: { 'EXP 020/S1': 'data/mongodb-home-ground/results.json' } });
  const root = join(temp, 'site-results');
  mkdirSync(join(root, 'data/mongodb-home-ground'), { recursive: true });
  cpSync('site/journal', join(root, 'journal'), { recursive: true });
  assert.match(fitMapProblems(record, root).join(), /data\/mongodb-home-ground\/results\.json is not published on this site/);
  writeFileSync(join(root, 'data/mongodb-home-ground/results.json'), '{}');
  assert.deepEqual(fitMapProblems(record, root), []);
  assert.match(renderFitMap(record), /<a class="fit-verdict" href="\.\.\/data\/mongodb-home-ground\/results\.json">Both fit<\/a>/);
  // A lab page, or another experiment's results, is not this cell's result.
  const other = vendor({ commit: COMMIT, fileBytes: bytes(filled), ...mapping, result: { 'Lab 02 (v1.1)/F1': 'labs/agent-space/' } });
  assert.match(fitMapProblems(other, PRE).join(), /labs\/agent-space\/ is not an experiment's published results record/);
  const elsewhere = vendor({ commit: COMMIT, fileBytes: bytes(filledHome), ...mapping, result: { 'EXP 020/S1': 'data/blueprint-floor/results.json' } });
  assert.match(fitMapProblems(elsewhere, PRE).join(), /is not the results of this lab's own experiment/);
});

test('the build refuses a hand edit, an unknown verdict, a cell and its result out of step, and a link or text that may not be public', () => {
  const base = vendor({ commit: COMMIT, fileBytes: bytes(source()), ...mapping });
  const cases = [
    [r => { r.labs[0].page = 'labs'; r.vendored.transform[0].page = 'labs'; }, /page: labs is not a page \(a page ends in \/ or \.html\)/],
    [r => { r.labs[0].page = 'data/labs/fit-map.json'; r.vendored.transform[0].page = r.labs[0].page; }, /page: data\/labs\/fit-map\.json is not a page \(a page ends in/],
    [r => { r.labs[0].page = 'labs/nope.html'; r.vendored.transform[0].page = r.labs[0].page; }, /page: labs\/nope\.html is not a page of this site/],
    [r => { r.labs[0].cells[0].verdict = 'both-fit'; r.labs[0].cells[0].result = 'journal/mongodb-home-ground-pre-registration.html'; }, /result: .* is not an experiment's published results record/],
    [r => { r.vendored.transform[1].as = 'Lab 02'; }, /transform\/1: not the name, title and page lab 1 shows/],
    [r => { r.vendored.transform.pop(); }, /transform: not one entry per lab/],
    [r => { r.labs[0].cells[0].verdict = 'mostly'; r.labs[0].cells[0].result = 'labs/'; }, /verdict: "mostly" is not a verdict word/],
    [r => { r.labs[0].cells[0].verdict = 'both-fit'; }, /cells\/0: a filled cell without a result link/],
    [r => { r.labs[0].cells[0].result = 'labs/'; }, /cells\/0: a pending cell with a result link/],
    [r => { r.labs[0].cells[0].verdict = 'both-fit'; r.labs[0].cells[0].result = 'data/mongodb-home-ground/results.json'; }, /result: data\/mongodb-home-ground\/results\.json is not published on this site/],
    [r => { r.labs[0].cells[0].verdict = 'both-fit'; r.labs[0].cells[0].result = 'https://example.com/r'; }, /result: https:\/\/example\.com\/r is not an experiment's published results record/],
    [r => { r.labs[0].cells[0].verdict = 'both-fit'; r.labs[0].cells[0].result = '../data/x/results.json'; }, /result: .* is not an experiment's published results record/],
    [r => { r.labs[0].page = 'https://example.com/p'; r.vendored.transform[0].page = r.labs[0].page; }, /page: a link outside this lab/],
    [r => { r.labs[0].page = '../secret/'; r.vendored.transform[0].page = r.labs[0].page; }, /page: not a page path of this site/],
    [r => { r.labs[1].cells[0].what = 'see .ai/experiments/x/PREREG.md'; }, /what: a file path or file name/],
    [r => { r.labs[1].title = `Failover in ${[...'nrooH'].reverse().join('')}`; r.vendored.transform[1].title = r.labs[1].title; }, /title: a place name/],
    [r => { r.verdictWords = ['yes', 'no']; }, /verdictWords: not exactly/],
    [r => { r.labs[1].lab = 'Lab 02 (v1.1)'; }, /lab: does not match/],
    [r => { r.rule = 'a verdict fills only from RESULT.json'; }, /rule: a file path[\s\S]*rule does not say result record/],
  ];
  for (const [edit, expected] of cases) {
    const r = structuredClone(base); edit(r);
    assert.match(fitMapProblems(r, PRE).join('\n'), expected, String(expected));
  }
  // The same gate runs in the build: a committed file that fails it throws.
  const root = join(temp, 'site');
  mkdirSync(join(root, 'data/labs'), { recursive: true });
  cpSync('site/journal', join(root, 'journal'), { recursive: true });
  const good = Buffer.from(`${JSON.stringify(base, null, 1)}\n`);
  const pinFile = join(temp, 'fit-map.pin.json');
  writeFileSync(pinFile, JSON.stringify(pinFor(good, base)));
  writeFileSync(join(root, 'data/labs/fit-map.json'), good);
  assert.equal(readFitMap(root, pinFile).labs.length, 3);
  const bad = structuredClone(base); bad.labs[0].cells[0].predictions.lab = 'neither';
  writeFileSync(join(root, 'data/labs/fit-map.json'), JSON.stringify(bad));
  assert.throws(() => readFitMap(root, pinFile), /Fit map refused/);
  // Removing the data while its pin stays is refused too; with neither, nothing is published.
  rmSync(join(root, 'data/labs/fit-map.json'));
  assert.throws(() => readFitMap(root, pinFile), /fit-map\.json is missing, but scripts\/fit-map\.pin\.json pins it/);
  assert.equal(readFitMap(root, join(temp, 'no-pin.json')), null);
});

test('the pin is a separate file: a hand edit of the data, even one that keeps it valid, fails until the pin is changed too', () => {
  const base = vendor({ commit: COMMIT, fileBytes: bytes(source()), ...mapping });
  const good = Buffer.from(`${JSON.stringify(base, null, 1)}\n`);
  const pin = pinFor(good, base);
  assert.deepEqual(pinProblems(good, base, pin), []);
  const edits = [
    r => { r.labs[0].cells[0].predictions.lab = 'postgres-fits'; },
    r => { r.vendored.commit = hex(40, '8'); },
    r => { r.vendored.sourceSha256 = hex(64, '7'); },
    r => { r.rule = 'a verdict fills from any result record'; },
  ];
  for (const edit of edits) {
    const r = structuredClone(base); edit(r);
    const b = Buffer.from(`${JSON.stringify(r, null, 1)}\n`);
    assert.deepEqual(fitMapProblems(r, PRE), [], 'the edit alone is a valid record');
    assert.match(pinProblems(b, r, pin).join('\n'), /fileSha256 is .* the pin in scripts\/fit-map\.pin\.json says/);
  }
  assert.match(pinProblems(good, base, null).join('\n'), /the pin in scripts\/fit-map\.pin\.json says undefined/);
  // The committed file matches the committed pin.
  const committedPin = JSON.parse(readFileSync('scripts/fit-map.pin.json', 'utf8'));
  assert.deepEqual(pinProblems(readFileSync('site/data/labs/fit-map.json'), committed, committedPin), []);
  // The vendor CLI writes the pin for exactly the bytes it prints.
  const file = join(temp, 'src-pin.json'), pinOut = join(temp, 'pin-out.json');
  writeFileSync(file, bytes(source()));
  const out = execFileSync(process.execPath, ['scripts/vendor-fit-map.mjs', '--commit', COMMIT, '--file', file, '--pin-out', pinOut,
    '--as', 'EXP 020=EXP 020', '--title', 'EXP 020=Home ground', '--page', 'EXP 020=journal/mongodb-home-ground-pre-registration.html',
    '--as', 'Lab 02 (v1.1)=Lab 03', '--title', 'Lab 02 (v1.1)=Failover', '--as', 'Lab 03=Lab 04', '--title', 'Lab 03=The company store']);
  assert.deepEqual(pinProblems(out, JSON.parse(out), JSON.parse(readFileSync(pinOut, 'utf8'))), []);
});

// The refresh command documented in scripts/vendor-fit-map.mjs, run exactly as written by a shell in a disposable copy
// (review be20adea NEW-P1: a two-step "> /tmp/x" then "mv" emptied the map when the pin check refused an edit).
test('the documented EXP 021 refresh replaces the map only on success: a refused pin check keeps its bytes', () => {
  const header = readFileSync('scripts/vendor-fit-map.mjs', 'utf8').split('\nimport ')[0];
  const at = header.indexOf('// To refresh only EXP 021 verdicts');
  assert.ok(at >= 0, 'the refresh is documented');
  // The command block: the indented comment lines directly after the paragraph that introduces it.
  const after = header.slice(at).split('\n');
  const first = after.findIndex(line => line.startsWith('//   '));
  const end = after.findIndex((line, i) => i > first && !line.startsWith('//   '));
  const lines = after.slice(first, end).map(line => line.slice('//   '.length));
  assert.equal(lines.length, 1, 'the refresh is one command line');
  const command = lines[0];
  assert.match(command, /&& mv /, 'the move runs only after the vendor succeeds');
  const work = mkdtempSync(join(tmpdir(), 'lab-fit-map-refresh-'));
  try {
    cpSync('scripts', join(work, 'scripts'), { recursive: true });
    mkdirSync(join(work, 'site/data/labs'), { recursive: true });
    mkdirSync(join(work, 'site/data/failover'), { recursive: true });
    cpSync('site/data/failover/results.json', join(work, 'site/data/failover/results.json'));
    const map = join(work, 'site/data/labs/fit-map.json'), pin = join(work, 'scripts/fit-map.pin.json');
    const run = () => spawnSync('/bin/sh', ['-c', command], { cwd: work, encoding: 'utf8' });
    // A hand edit the pin does not cover: the vendor refuses, the edited map and the pin stay byte for byte.
    const edited = Buffer.from(readFileSync('site/data/labs/fit-map.json', 'utf8').replace('"both-fit, leaning postgres-fits"', '"postgres-fits"'));
    assert.notDeepEqual(edited, readFileSync('site/data/labs/fit-map.json'), 'the edit changes the map');
    writeFileSync(map, edited);
    const pinBefore = readFileSync(pin);
    const refused = run();
    assert.notEqual(refused.status, 0, 'the documented refresh fails');
    assert.match(refused.stderr, /fileSha256 is .* the pin in scripts\/fit-map\.pin\.json says/);
    assert.deepEqual(readFileSync(map), edited, 'the refused refresh keeps the map\'s bytes');
    assert.deepEqual(readFileSync(pin), pinBefore, 'and the pin\'s');
    // The committed map refreshes to itself: the same bytes, the same pin.
    cpSync('site/data/labs/fit-map.json', map);
    const ok = run();
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(readFileSync(map), readFileSync('site/data/labs/fit-map.json'));
    assert.deepEqual(readFileSync(pin), readFileSync('scripts/fit-map.pin.json'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
