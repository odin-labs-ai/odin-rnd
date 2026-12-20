import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { COMBINATIONS, FREEFALL_PIN, FREEFALL_RECORD, PLANNER_IDS, RECORD_SCHEMA, combinationProblems, deriveRecount, freefallProblems, loadMap, picksMatch, renderFreefall, renderRecount, screenedHtml } from './lab-freefall.mjs';
import { sha256 } from './lab-kit.mjs';
import { PROVIDER_TABLE, parsePublished } from './freefall-recount.mjs';
import { upstreamFile } from './freefall-upstream.mjs';

const SITE = new URL('../site/', import.meta.url).pathname;
const present = existsSync(join(SITE, FREEFALL_RECORD));
const skip = !present && 'no record yet';
const record = () => JSON.parse(readFileSync(join(SITE, FREEFALL_RECORD), 'utf8'));
const refused = (r, pattern) => assert.ok(freefallProblems(r).some((p) => pattern.test(p)), `${pattern}: ${freefallProblems(r).join(' | ')}`);

/** A copy of the site's lab files with a changed record, pinned again, so only the record's own checks decide. */
function withRecord(mutate) {
  const root = mkdtempSync(join(tmpdir(), 'freefall-lab-'));
  cpSync(join(SITE, 'labs/freefall'), join(root, 'labs/freefall'), { recursive: true });
  cpSync(join(SITE, 'data/labs/freefall'), join(root, 'data/labs/freefall'), { recursive: true });
  const r = record();
  mutate(r);
  const text = `${JSON.stringify(r)}\n`;
  writeFileSync(join(root, FREEFALL_RECORD), text);
  writeFileSync(join(root, FREEFALL_PIN), `${sha256(text)}  results.json\n`);
  return root;
}

test('the committed record renders, passes its checks and the page screen', { skip }, () => {
  assert.deepEqual(freefallProblems(record()), []);
  const html = renderFreefall(SITE).pages['labs/freefall/index.html'];
  assert.match(html, /mapped for a like-for-like re-run/);
  assert.match(html, /Apple M1 Pro/);
  assert.match(html, /harness that ran them is not in Freefall's public tree/);
  assert.match(html, /only the direct anthropic and gemini routes, chatgpt and ollama are marked "not measured"/);
  assert.match(html, /No re-run is on this page yet/);
  assert.doesNotMatch(html, /#1\b/);
});

test('a record whose bytes are not the pinned ones is refused', { skip }, () => {
  const root = withRecord(() => {});
  writeFileSync(join(root, FREEFALL_PIN), `${'0'.repeat(64)}  results.json\n`);
  assert.throws(() => renderFreefall(root), /does not pin the sha256/);
  rmSync(root, { recursive: true, force: true });
});

test('this version refuses a record with runs, in any run field', { skip }, () => {
  for (const mutate of [
    (r) => { r.tables[3].reruns = []; },
    (r) => { r.today = []; },
    (r) => { r.workflowRun = 'https://github.com/odin-labs-ai/odin-rnd/actions/runs/1'; },
    (r) => { r.runsKit = { commit: '0'.repeat(40) }; },
  ]) {
    const r = record();
    mutate(r);
    refused(r, /an unknown field \(this version renders the map and the recount\)/);
  }
});

test("the record's table list must be the map's: a promoted table, a changed commit and a duplicate id are refused", { skip }, () => {
  const promoted = record();
  promoted.tables.find((t) => t.status === 'not-re-runnable').status = 'candidate';
  refused(promoted, /status: not the map's/);
  const moved = record();
  moved.tables[0].publishedIn = moved.upstream.pinnedCommit;
  refused(moved, /publishedIn: not the map's commit/);
  const twice = record();
  twice.tables[1] = { ...twice.tables[0] };
  refused(twice, /an id is listed twice/);
  const reason = record();
  reason.tables[0].reason = 'Candidate: trust us.';
  refused(reason, /reason: not the map's/);
});

test('the recount covers the page\'s planners both ways, its totals add up, and its picks equal the provider table', { skip }, () => {
  const removed = record();
  removed.recount.planners = removed.recount.planners.slice(1);
  refused(removed, /recount\/planners: not exactly the planners/);
  const pick = record();
  pick.recount.picks.openai.overall = 'gpt-other';
  assert.equal(picksMatch(pick.recount), false);
  refused(pick, /recount\/verdict: SAME is not the verdict its cells give \(DIFFERENT\)/);
  const total = record();
  total.recount.n.rows = 89;
  refused(total, /totals do not add up/);
  const extraRoute = record();
  extraRoute.recount.providers.ollama.overall = 'llama';
  refused(extraRoute, /not upstream's provider table as pinned/);
});

test('only fixed strings, in the fields where they belong, pass the screen', { skip }, () => {
  // an invented planner id is refused, and screened (not exempted) where it is not one of the page's ids
  const invented = record();
  invented.recount.verdict = 'DIFFERENT';
  invented.recount.differences = [{ planner: 'route:archive/report.json', cell: 'passed', published: 1, recounted: 2 }];
  refused(invented, /differences\/0\/planner: not a string of its format/);
  // an invented flag in a command is not the map's command, and the file name in it is then screened
  const flag = record();
  flag.tables[0].command += ' --invented 42';
  refused(flag, /command: not the map's/);
  refused(flag, /tables\/0\/command: a file path or file name/);
  // a page id in a field where it does not belong is screened too
  const misplaced = record();
  misplaced.upstream.name = PLANNER_IDS[1];
  refused(misplaced, /upstream\/name: a file path or file name/);
  // on the page, a <code> element is masked only when its whole text is a fixed string
  assert.equal(screenedHtml(`<code>${PLANNER_IDS[1]}</code>`), '<code>KNOWN</code>');
  assert.equal(screenedHtml('<code>route:archive/report.json</code>'), '<code>route:archive/report.json</code>');
  assert.equal(screenedHtml(`<code>${PLANNER_IDS[1]} x</code>`), `<code>${PLANNER_IDS[1]} x</code>`);
});

test('no money figure: a money word, a number under a spend key, or a spend difference with values is refused', { skip }, () => {
  const key = record();
  key.recount.planners[0].costPerTask = 1;
  refused(key, /costPerTask: an unknown field/);
  const word = record();
  word.upstream.speedMachine = 'Apple M1 Pro, the cost per task';
  refused(word, /money/);
  const spend = record();
  spend.recount.planners[0].spendPerTask = 0.004;
  refused(spend, /spendPerTask/);
  const diff = record();
  diff.recount.verdict = 'DIFFERENT';
  diff.recount.differences = [{ planner: diff.recount.planners[0].planner, cell: 'spendPerTask', published: '0.0012', recounted: '0.0013' }];
  refused(diff, /spend difference shows a value/);
});

test('an outside link anywhere in the record is refused', { skip }, () => {
  const r = record();
  r.upstream.repository = 'https://example.com/elsewhere';
  refused(r, /a link to somewhere other than this lab/);
});

test('every outward string says what the record holds: candidate commits, re-runs pending; counts follow the map', { skip }, () => {
  const r = record();
  const html = renderFreefall(SITE).pages['labs/freefall/index.html'];
  const head = html.split('</head>')[0];
  const tile = JSON.parse(readFileSync(join(SITE, 'data/labs/freefall-tile.json'), 'utf8'));
  const cards = JSON.parse(readFileSync(join(SITE, 'data/og-cards.json'), 'utf8'));
  const card = (Array.isArray(cards) ? cards : cards.cards).find((c) => c.page === 'labs/freefall/index.html');
  const outward = [head, /<h1[^>]*>([^<]*)<\/h1>/.exec(html)[1], tile.title, tile.how, tile.status, card.title, card.description];
  const claims = /re-run like for like|are re-run there|only those are re-run\b|matched to their own code|holds their code|can be shown to hold/i;
  for (const text of outward) assert.doesNotMatch(text, claims, text);
  const candidates = r.tables.filter((t) => t.status === 'candidate').length;
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen'];
  for (const text of [/name="description" content="([^"]*)"/.exec(head)[1], /property="og:description" content="([^"]*)"/.exec(head)[1], card.description]) {
    assert.match(text.toLowerCase(), new RegExp(`\\b${words[candidates]}\\b[^.;,]*candidate commit`), text);
    assert.match(text.toLowerCase(), new RegExp(`\\b${words[r.tables.length - candidates]}\\b[^.;,]*(do not|without)`), text);
    assert.match(text, /pending/);
  }
  assert.match(html, new RegExp(`<li>${r.tables.length - candidates} of the ${r.tables.length} speed tables cannot be tied`));
  assert.match(html, new RegExp(`${r.tables.length} tables, ${candidates} with a candidate commit`));
});

// The closed schema, attacked by a loop rather than by chosen cases: an unknown key at every object position, and
// every cell deleted, each refused.
function objectPositions(value, path = []) {
  if (Array.isArray(value)) return value.flatMap((v, i) => objectPositions(v, [...path, i]));
  if (value && typeof value === 'object') return [path, ...Object.entries(value).flatMap(([k, v]) => objectPositions(v, [...path, k]))];
  return [];
}
const at = (root, path) => path.reduce((v, k) => v[k], root);
test('an unknown key at every object position of the record is refused', { skip }, () => {
  const positions = objectPositions(record());
  assert.ok(positions.length >= 30, `${positions.length} object positions`);
  for (const path of positions) {
    const r = record();
    at(r, path).unknown_field = 1;
    assert.ok(freefallProblems(r).length > 0, `/${path.join('/')}: an added key is refused`);
  }
});
test('every cell deleted from the record is refused', { skip }, () => {
  let cells = 0;
  for (const path of objectPositions(record())) {
    for (const key of Object.keys(at(record(), path))) {
      const r = record();
      delete at(r, path)[key];
      cells++;
      assert.ok(freefallProblems(r).length > 0, `/${[...path, key].join('/')}: a deleted cell is refused`);
    }
  }
  assert.ok(cells > 200, `${cells} cells`);
});
test('every cell has its type: a wrong-typed value in every leaf of the record is refused', { skip }, () => {
  let leaves = 0;
  for (const path of objectPositions(record())) {
    for (const [key, v] of Object.entries(at(record(), path))) {
      if (v !== null && typeof v === 'object') continue;
      const wrong = typeof v === 'string' ? 7 : Number.isInteger(v) ? 1.5 : typeof v === 'number' ? '7' : 'yes';
      const r = record();
      at(r, path)[key] = wrong;
      leaves++;
      assert.ok(freefallProblems(r).length > 0, `/${[...path, key].join('/')} = ${JSON.stringify(wrong)} is refused`);
    }
  }
  assert.ok(leaves > 200, `${leaves} leaves`);
});
test('every formatted cell keeps its format: a commit, a digest, a date, a task id, a status, a verdict', { skip }, () => {
  const cases = [
    [(r) => { r.upstream.pinnedCommit = '67d3757'; }, /upstream\/pinnedCommit: not a string of its format/],
    [(r) => { r.image.digest = 'latest'; }, /image\/digest: not a string of its format/],
    [(r) => { r.readOn = '19 December 2026'; }, /readOn: not a string of its format/],
    [(r) => { r.recount.tasks[0] = 'task one'; }, /recount\/tasks\/0: not a string of its format/],
    [(r) => { r.tables[0].status = 'promoted'; }, /tables\/0\/status: not a string of its format/],
    [(r) => { r.recount.verdict = 'MATCHES'; }, /recount\/verdict: not a string of its format/],
    [(r) => { r.recount.planners[0].medianTaskS = '3.84'; }, /recount\/planners\/0\/medianTaskS: not a string of its format/],
  ];
  for (const [change, why] of cases) {
    const r = record();
    change(r);
    refused(r, why);
  }
});
test("a key that spells a path, recount['planners/0/planner'], and recount.reruns are refused, never masked", { skip }, () => {
  const slash = record();
  slash.recount['planners/0/planner'] = PLANNER_IDS[0];
  refused(slash, /recount\/planners\/0\/planner: an unknown field/);
  const reruns = record();
  reruns.recount.reruns = [];
  refused(reruns, /recount\/reruns: an unknown field/);
});
test('provider rows are held to the pinned provider table: a route removed from both, a cell deleted from both', { skip }, () => {
  const gone = record();
  delete gone.recount.providers.openrouter;
  delete gone.recount.picks.openrouter;
  refused(gone, /recount\/providers\/openrouter: missing/);
  refused(gone, /recount\/picks\/openrouter: missing/);
  const cell = record();
  delete cell.recount.providers.openai.value;
  delete cell.recount.picks.openai.value;
  refused(cell, /recount\/providers\/openai\/value: missing/);
  refused(cell, /recount\/picks\/openai\/value: missing/);
  const passed = record();
  delete passed.recount.planners[0].passed;
  delete passed.recount.published[0].passed;
  refused(passed, /recount\/planners\/0\/passed: missing/);
});

// Every key list is exact and comes from pinned data; nothing depends on the stated
// verdict, which the builder derives from the cells together with the differences.
function schemaNodes(node, path = []) {
  const kids = node.t === 'object' ? Object.entries(node.keys).flatMap(([k, v]) => schemaNodes(v, [...path, k])) : node.t === 'array' ? schemaNodes(node.of, [...path, '*']) : [];
  return [{ node, path }, ...kids];
}
test('the schema has no position that admits keys by pattern or by type: every object lists its keys exactly', () => {
  const nodes = schemaNodes(RECORD_SCHEMA);
  for (const { node, path } of nodes) {
    assert.ok(['object', 'array', 'string', 'int', 'number', 'bool', 'scalar'].includes(node.t), `/${path.join('/')}: ${node.t}`);
    if (node.t === 'object') assert.ok(Object.keys(node.keys).length > 0 && node.optional.every((k) => Object.hasOwn(node.keys, k)), `/${path.join('/')}`);
  }
  const at2 = (p) => nodes.find((n) => n.path.join('/') === p).node;
  assert.deepEqual(Object.keys(at2('recount/providers').keys), Object.keys(PROVIDER_TABLE));
  assert.deepEqual(Object.keys(at2('recount/picks').keys), Object.keys(PROVIDER_TABLE).filter((r) => PROVIDER_TABLE[r].overall !== 'not measured'));
});
test("picks.openrouter deleted with verdict DIFFERENT, and picks.reruns added with verdict DIFFERENT, are refused", { skip }, () => {
  const deleted = record();
  delete deleted.recount.picks.openrouter;
  deleted.recount.verdict = 'DIFFERENT';
  refused(deleted, /recount\/picks\/openrouter: missing/);
  const added = record();
  added.recount.picks.reruns = { overall: null, value: null };
  added.recount.verdict = 'DIFFERENT';
  refused(added, /recount\/picks\/reruns: an unknown field/);
});
test('every data-keyed object refuses a key the old lowercase route pattern admitted, under either verdict', { skip }, () => {
  const rows = { picks: { overall: null, value: null }, providers: { overall: 'not measured', value: 'not measured', local: 'n/a' } };
  for (const [where, row] of Object.entries(rows)) {
    for (const key of ['reruns', 'today', 'mistral', 'zzz', 'anthropic', 'gemini']) {
      if (Object.hasOwn(record().recount[where], key)) continue;
      for (const verdict of ['SAME', 'DIFFERENT']) {
        const r = record();
        r.recount[where][key] = { ...row };
        r.recount.verdict = verdict;
        refused(r, new RegExp(`recount/${where}/${key}: an unknown field`));
      }
    }
  }
});
// A record with a real difference, its verdict and differences as the cells give them: one recounted pick changed.
function differentRecord() {
  const r = record();
  r.recount.picks.openai.overall = 'gpt-other';
  const derived = deriveRecount(r.recount);
  r.recount.verdict = derived.verdict;
  r.recount.differences = derived.differences;
  return r;
}
test('the verdict is derived: flipping it on any otherwise valid record is refused, and so is a differences list the cells do not give', { skip }, () => {
  for (const make of [record, differentRecord]) {
    const base = make();
    assert.deepEqual(freefallProblems(base), [], make.name);
    const flipped = make();
    flipped.recount.verdict = flipped.recount.verdict === 'SAME' ? 'DIFFERENT' : 'SAME';
    refused(flipped, /recount\/verdict: \w+ is not the verdict its cells give/);
  }
  const emptied = differentRecord();
  emptied.recount.differences = [];
  refused(emptied, /recount\/differences: not the differences its cells give/);
  const invented = record();
  invented.recount.differences = [{ planner: PLANNER_IDS[0], cell: 'passed', published: 26, recounted: 25 }];
  refused(invented, /recount\/differences: not the differences its cells give/);
  const cell = record();
  cell.recount.planners[0].passed -= 1;
  refused(cell, /recount\/verdict: SAME is not the verdict its cells give \(DIFFERENT\)/);
  const cellDerived = deriveRecount(cell.recount);
  assert.deepEqual(cellDerived.differences, [{ planner: PLANNER_IDS[0], cell: 'passed', published: cell.recount.published[0].passed, recounted: cell.recount.planners[0].passed }]);
  const spend = record();
  spend.recount.planners[0].spend = 'differs';
  refused(spend, /recount\/verdict: SAME is not the verdict its cells give \(DIFFERENT\)/);
});
// Dependent fields: every boolean and enum field stands only in a combination the table lists.
test('spendKnown false with spend "same" is refused: an unknown cell is not compared, never the same', { skip }, () => {
  const r = record();
  r.recount.planners[0].spendKnown = false;
  refused(r, /recount\/planners\/0: spendKnown \+ spend = false \+ "same" is not a valid combination/);
});
test('the invariant table covers every boolean and enum field of the schema', () => {
  const listed = new Set(COMBINATIONS.flatMap((g) => g.fields.map((f) => `${g.at}/${f}`)));
  const enums = schemaNodes(RECORD_SCHEMA)
    .filter(({ node, path }) => node.t === 'bool' || (node.t === 'string' && /^\/\^\(/.test(String(node.pattern)) && !path.includes('differences') && path.at(-1) !== 'planner' && path.at(-1) !== 'provider'))
    .map(({ path }) => path.join('/').replaceAll('/*', '/*'));
  for (const field of enums) assert.ok(listed.has(field), `${field} is in no combination group`);
});
test('the full truth table of each group: exactly the listed combinations are accepted', () => {
  const product = (domains) => domains.reduce((acc, d) => acc.flatMap((a) => d.map((x) => [...a, x])), [[]]);
  for (const group of COMBINATIONS) {
    for (const combo of product(group.domains)) {
      const r = record();
      const row = group.at === 'recount' ? r.recount : group.at === 'tables/*' ? r.tables[0] : r.recount.planners[0];
      group.fields.forEach((f, i) => { row[f] = combo[i]; });
      const listed = group.valid.some((v) => v.every((x, i) => x === combo[i]));
      const refusedHere = combinationProblems(r).length > 0;
      assert.equal(refusedHere, !listed, `${group.at} ${JSON.stringify(combo)}`);
    }
  }
});
test('the builder accepts each spend state exactly where the table lists it, with the verdict the cells give', { skip }, () => {
  for (const known of [true, false]) {
    for (const spend of ['same', 'differs', 'not compared']) {
      const r = record();
      Object.assign(r.recount.planners[0], { spendKnown: known, spend });
      const derived = deriveRecount(r.recount);
      Object.assign(r.recount, { verdict: derived.verdict, differences: derived.differences });
      const listed = COMBINATIONS[0].valid.some(([k, s]) => k === known && s === spend);
      assert.equal(freefallProblems(r).length === 0, listed, `${known} ${spend}: ${freefallProblems(r).join('; ')}`);
    }
  }
});
test('a spend known on neither side is named as not compared, and the page never says every cell was compared', { skip }, () => {
  const r = record();
  Object.assign(r.recount.planners[0], { spendKnown: false, spend: 'not compared' });
  assert.deepEqual(freefallProblems(r), []);
  const html = renderRecount(r);
  assert.doesNotMatch(html, /compared every cell of the planner and provider tables, the spend column included/);
  assert.match(html, /except the spend of <code>[^<]+<\/code>, which is known on neither side and was not compared/);
  assert.match(html, /it is not known and was not compared\./);
  assert.match(renderRecount(record()), /compared every cell of the planner and provider tables, the spend column included/);
});
test('the median basis must be what the median cells give', { skip }, () => {
  const basis = record();
  basis.recount.medianBasis = 'neither all rows nor successful rows';
  refused(basis, /recount\/medianBasis: not what the median cells give/);
});
test('the page text comes from the derived values: a mismatch is never printed beside "No cell differs"', { skip }, () => {
  const html = renderRecount(differentRecord());
  assert.doesNotMatch(html, /No cell differs/);
  assert.match(html, /<strong>DIFFERENT<\/strong>/);
  assert.match(html, /openai overall: published gpt-6-luna, recounted gpt-other/);
  assert.match(html, /They do not all match the provider table/);
  // Rendered straight from a record whose stated verdict and differences disagree with its cells: the page still
  // follows the cells.
  const stated = record();
  stated.recount.picks.openai.overall = 'gpt-other';
  const followed = renderRecount(stated);
  assert.doesNotMatch(followed, /No cell differs/);
  assert.match(followed, /<strong>DIFFERENT<\/strong>/);
  assert.match(followed, /openai overall: published gpt-6-luna, recounted gpt-other/);
  const same = renderRecount(record());
  assert.match(same, /No cell differs/);
  assert.match(same, /They match the provider table\./);
});

// This card's own evidence, beside the site-wide card checks: the digest the manifest registers is the
// committed picture's, and the picture decodes to 1200 by 630.
function decodePng(bytes) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'a PNG signature');
  let at8 = 8;
  let ihdr = null;
  const idat = [];
  while (at8 < bytes.length) {
    const length = bytes.readUInt32BE(at8);
    const type = bytes.subarray(at8 + 4, at8 + 8).toString('latin1');
    const data = bytes.subarray(at8 + 8, at8 + 8 + length);
    if (type === 'IHDR') ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    if (type === 'IDAT') idat.push(data);
    at8 += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  return { ...ihdr, raw };
}
test('the card registered for this page is the committed picture, by sha256, and it decodes to 1200 by 630', () => {
  const manifest = JSON.parse(readFileSync(join(SITE, 'data/og-cards.json'), 'utf8'));
  const entry = (Array.isArray(manifest) ? manifest : manifest.cards).find((c) => c.page === 'labs/freefall/index.html');
  const png = readFileSync(join(SITE, entry.image));
  assert.equal(sha256(png), entry.sha256);
  const img = decodePng(png);
  assert.deepEqual([img.width, img.height, img.depth, img.interlace], [1200, 630, 8, 0]);
  const channels = { 2: 3, 6: 4 }[img.color];
  assert.ok(channels, `colour type ${img.color}`);
  assert.equal(img.raw.length, img.height * (1 + img.width * channels), 'every row of pixels decodes');
});

test('the lab is listed in the sitemap', () => {
  assert.match(readFileSync(join(SITE, 'sitemap.xml'), 'utf8'), /\/labs\/freefall\/<\/loc>/);
});

const clone = process.env.FREEFALL_UPSTREAM;
test('the pinned planner ids and provider table are the ones upstream\'s page prints at the pinned commit', { skip: !clone && 'set FREEFALL_UPSTREAM to a full clone of upstream' }, () => {
  const page = parsePublished(upstreamFile(clone, loadMap().upstream.pinnedCommit, 'BENCHMARKS.md'));
  assert.deepEqual(page.planners.map((p) => p.planner).sort(), [...PLANNER_IDS].sort());
  assert.deepEqual(Object.fromEntries(Object.entries(page.providers).map(([route, { cells, ...row }]) => [route, row])), PROVIDER_TABLE);
});
