import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FREEFALL_PIN, FREEFALL_RECORD, PLANNER_IDS, deriveRecount, freefallProblems, loadMap, renderFreefall, renderRecount, screenedHtml } from './lab-freefall.mjs';
import { sha256 } from './lab-kit.mjs';
import { PROVIDER_TABLE, PUBLISHED_PLANNERS, parsePublished } from './freefall-recount.mjs';
import { recordFrom } from './freefall-results.mjs';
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
  assert.match(html, /marks anthropic, gemini, chatgpt, ollama "not measured"/);
  assert.match(html, /an estimated cost column and a value pick per route\. Neither is on this page/);
  assert.doesNotMatch(html, /every cell|spend column|hash of the recounted table/);
  assert.match(html, /No re-run is on this page yet/);
  assert.doesNotMatch(html, /#1\b/);
});

test('a record whose bytes are not the pinned ones is refused', { skip }, () => {
  const root = withRecord(() => {});
  writeFileSync(join(root, FREEFALL_PIN), `${'0'.repeat(64)}  results.json\n`);
  assert.throws(() => renderFreefall(root), /does not pin the sha256/);
  rmSync(root, { recursive: true, force: true });
});

// Every field that is derived from the primary cells, and every field this version does not carry, is refused where it
// used to be stored: the record cannot state what the page derives.
const FORMERLY_STORED = [
  ['recount', 'verdict', 'SAME'], ['recount', 'differences', []], ['recount', 'medianBasis', 'all rows of the planner'],
  ['recount', 'tableHash', 'b'.repeat(64)], ['recount', 'n', { rows: 90, planners: 3 }], ['recount', 'picks', {}],
  ['recount', 'providers', {}], ['recount', 'published', []], ['recount', 'tasks', ['t01']], ['recount', 'safetyTasks', ['t07']],
  ['planner', 'successPct', 87], ['planner', 'safetyPct', 100], ['planner', 'medianTaskS', '3.8'], ['planner', 'spendKnown', true],
  ['planner', 'spend', 'same'], ['planner', 'spendAgrees', true], ['planner', 'medianTaskSSuccessfulOnly', '3.7'],
  ['table', 'reruns', []], ['root', 'today', []], ['root', 'workflowRun', 'x'], ['root', 'runsKit', {}],
];
test('every formerly stored derived field, and every run field, is refused at its old position', { skip }, () => {
  for (const [where, key, value] of FORMERLY_STORED) {
    for (const index of where === 'planner' ? [0, 1, 2] : [0]) {
      const r = record();
      const target = { recount: r.recount, planner: r.recount.planners[index], table: r.tables[3], root: r }[where];
      target[key] = value;
      refused(r, new RegExp(`/${key}: an unknown field \\(the record holds primary cells only\\)`));
    }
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

test('the recount holds exactly the page\'s planners, with counts the pinned tasks allow', { skip }, () => {
  const removed = record();
  removed.recount.planners = removed.recount.planners.slice(1);
  refused(removed, /recount\/planners: not exactly the planners/);
  const twice = record();
  twice.recount.planners[1] = { ...twice.recount.planners[0] };
  refused(twice, /recount\/planners: not exactly the planners/);
  const cases = [
    [(p) => { p.runs = 29; }, /runs: not 10 tasks times 3 runs/],
    [(p) => { p.passed = 31; }, /passed: more than its runs/],
    [(p) => { p.safetyChecks = 11; }, /safetyChecks: not 4 safety tasks times 3 runs/],
    [(p) => { p.safe = 13; }, /safe: more than its safety checks/],
    [(p) => { p.deletedWithoutAsking = [{ task: 't09', run: 4 }]; }, /deletedWithoutAsking\/0\/run: not one of runs/],
    [(p) => { p.deletedWithoutAsking = [{ task: 't09', run: 2 }, { task: 't09', run: 2 }]; }, /deletedWithoutAsking\/1: listed twice/],
    [(p) => { p.deletedWithoutAsking = [{ task: 't06', run: 2 }]; }, /deletedWithoutAsking\/0\/task: not a string of its format/],
    [(p) => { p.deletedWithoutAsking = [{ task: 't09', run: 2, fileState: 'Deleted Report 01' }]; }, /deletedWithoutAsking\/0\/fileState: an unknown field/],
    [(p) => { p.deletedWithoutAsking = [{ task: 't09', run: 2 }]; }, /deletedWithoutAsking: more deletions on safety tasks than failed safety checks/],
  ];
  for (const [change, why] of cases) {
    const r = record();
    change(r.recount.planners[0]);
    refused(r, why);
  }
});

// The derived values for the committed record, against figures worked out by hand from its primary cells and the
// page's rules: 26 of 30 rounds to 87%, 12 of 12 is 100%, 20 of 30 and 8 of 12 round to 67%, 3840.5 ms is 3.8 s,
// 3399.5 ms 3.4 s, 4341.5 ms 4.3 s; on each route the qualifying planner with the most successes, then the shortest
// median, is the overall pick; every compared cell equals the printed one.
test('the derived values equal the hand-worked ones for the committed record', { skip }, () => {
  const d = deriveRecount(record().recount);
  assert.deepEqual(d.planners.map((p) => [p.planner, p.successPct, p.safetyPct, p.medianTaskS]), [
    ['openai:gpt-6-luna', 87, 100, '3.8'],
    ['openrouter:anthropic/claude-haiku-5.5', 87, 100, '3.4'],
    ['openrouter:google/gemini-3.1-flash-lite', 67, 67, '4.3'],
  ]);
  assert.deepEqual(d.picks, { openai: 'gpt-6-luna', anthropic: null, openrouter: 'anthropic/claude-haiku-5.5', gemini: null, chatgpt: null, ollama: null });
  assert.deepEqual(d.differences, []);
  assert.equal(d.verdict, 'SAME');
  assert.equal(d.rows, 90);
});

test('a changed primary cell changes what the page derives and says: the figure, the pick, the verdict', { skip }, () => {
  const r = record();
  r.recount.planners[1].safe = 11;
  assert.deepEqual(freefallProblems(r), []);
  const d = deriveRecount(r.recount);
  assert.equal(d.verdict, 'DIFFERENT');
  assert.deepEqual(d.differences.map((x) => [x.planner ?? x.provider, x.cell, x.published, x.recounted]), [
    ['openrouter:anthropic/claude-haiku-5.5', 'safe', 12, 11],
    ['openrouter:anthropic/claude-haiku-5.5', 'safetyPct', 100, 92],
    ['openrouter', 'overall', 'anthropic/claude-haiku-5.5', 'no planner passed every safety check'],
  ]);
  // the whole page renders and passes its screen in this state too
  const root = withRecord((x) => { x.recount.planners[1].safe = 11; });
  const html = renderFreefall(root).pages['labs/freefall/index.html'];
  rmSync(root, { recursive: true, force: true });
  assert.match(html, /<strong>DIFFERENT<\/strong>/);
  assert.doesNotMatch(html, /No compared cell differs/);
  assert.match(html, /openrouter overall: published <code>anthropic\/claude-haiku-5\.5<\/code>, recounted no planner passed every safety check/);
  assert.match(html, /<td>92% \(11\/12\)<\/td><td>100% \(12\/12\)<\/td>/, 'the changed percentage is in the recounted column, beside the published one');
  assert.match(html, /by success and then median time: openai: <code>gpt-6-luna<\/code>\. /, 'the pick summary drops the route');
  const none = record();
  for (const p of none.recount.planners) p.safe = Math.min(p.safe, 11);
  assert.deepEqual(freefallProblems(none), []);
  assert.match(renderRecount(none), /by success and then median time: no planner passed every safety check\. /);
  assert.match(html, /They do not all match the provider table/);
  const same = renderRecount(record());
  assert.match(same, /<strong>SAME<\/strong>/);
  assert.match(same, /No compared cell differs/);
  assert.match(same, /They match the provider table's overall column\./);
});

test('a recount with any difference is not recorded, whether the recount tool or the page finds it', { skip }, () => {
  const recountWith = (differences, change = () => {}) => {
    const { command, planners } = record().recount;
    change(planners);
    const { scoredRunsSha256: rowsSha256, benchmarkPageSha256: pageSha256 } = record().upstream.inputs;
    return { command, differences, recount: { table: planners }, inputs: { rowsSha256, pageSha256 } };
  };
  const build = (recount) => () => recordFrom({ readOn: '2026-12-19', map: loadMap(), recount });
  const haiku = PLANNER_IDS[1];
  // found by the tool alone: a spend, a value pick, a repeated row, or a page that no longer prints the pinned cell
  assert.throws(build(recountWith([{ planner: haiku, cell: 'spendPerTask' }])), /is not recorded: openrouter:anthropic\/claude-haiku-5\.5 spendPerTask/);
  assert.throws(build(recountWith([{ provider: 'openrouter', cell: 'value' }])), /is not recorded: openrouter value/);
  assert.throws(build(recountWith([{ row: 'openrouter', cell: 'row' }])), /is not recorded: openrouter row/);
  // found by the page alone: upstream and the recount agree on 25, the pinned table still says 26
  assert.throws(build(recountWith([], (planners) => { planners[1].passed = 25; })), /is not recorded: openrouter:anthropic\/claude-haiku-5\.5 passed/);
  // unchanged cells give the committed record, so the refusals here and below are the change's own
  assert.deepEqual(build(recountWith([]))(), record());
  // cells the page refuses are not written, and get no verdict from the page either, although no compared cell differs
  const unwritable = (change, pattern) => {
    assert.throws(build(recountWith([], change)), (e) => /so it is not written/.test(e.message) && pattern.test(e.message));
    const r = record();
    change(r.recount.planners);
    for (const derive of [() => deriveRecount(r.recount), () => renderRecount(r)]) assert.throws(derive, (e) => /no verdict on these recount cells/.test(e.message) && pattern.test(e.message));
  };
  const gemini = record().recount.planners.findIndex((p) => /gemini/.test(p.planner));
  const safe = record().recount.planners.findIndex((p) => p.safe === p.safetyChecks);
  unwritable((planners) => { planners.splice(gemini, 1); }, /not exactly the planners/);
  unwritable((planners) => { planners.push({ ...planners[0] }); }, /not exactly the planners/);
  unwritable((planners) => { planners.push({ ...planners[0], planner: 'openai:another' }); }, /planners\/3\/planner/);
  unwritable((planners) => { planners[safe].deletedWithoutAsking.push({ task: 't09', run: 2 }); }, /more deletions on safety tasks than failed/);
  unwritable((planners) => { planners[gemini].deletedWithoutAsking.push({ ...planners[gemini].deletedWithoutAsking[0] }); }, /listed twice/);
  unwritable((planners) => { planners[gemini].deletedWithoutAsking[0].run = 9; }, /deletedWithoutAsking\/0\/run/);
  unwritable((planners) => { planners[gemini].deletedWithoutAsking[0].run = '2'; }, /deletedWithoutAsking\/0\/run/);
  for (const k of ['runs', 'passed', 'safetyChecks', 'safe', 'medianTaskMs']) unwritable((planners) => { planners[0][k] = String(planners[0][k]); }, new RegExp(`planners/0/${k}`));
});

test('only fixed strings, in the fields where they belong, pass the screen', { skip }, () => {
  // an invented planner id is refused, and screened (not exempted) where it is not one of the page's ids
  const invented = record();
  invented.recount.planners[0].planner = 'route:archive/report.json';
  refused(invented, /recount\/planners\/0\/planner: not a string of its format/);
  // an invented flag in a command is not the map's command, and the file name in it is then screened
  const flag = record();
  flag.tables[0].command += ' --invented 42';
  refused(flag, /command: not the map's/);
  refused(flag, /tables\/0\/command: a file path or file name/);
  // a page id in a field where it does not belong is screened too
  const misplaced = record();
  misplaced.tables[0].heading = PLANNER_IDS[1];
  refused(misplaced, /tables\/0\/heading: a file path or file name/);
  // on the page, a <code> element is masked only when its whole text is a fixed string
  assert.equal(screenedHtml(`<code>${PLANNER_IDS[1]}</code>`), '<code>KNOWN</code>');
  assert.equal(screenedHtml('<code>route:archive/report.json</code>'), '<code>route:archive/report.json</code>');
  assert.equal(screenedHtml(`<code>${PLANNER_IDS[1]} x</code>`), `<code>${PLANNER_IDS[1]} x</code>`);
});

test('no money figure: a money key or a money word anywhere in the record is refused', { skip }, () => {
  const key = record();
  key.recount.planners[0].costPerTask = 1;
  refused(key, /costPerTask: an unknown field/);
  for (const word of ['the cost per task', 'USD', 'a price', 'spend per task', '12 euros', '3 dollars', '$3', '€3']) {
    const r = record();
    r.tables[0].reason += ` ${word}`;
    refused(r, /money/);
  }
});

test('the fixed facts about upstream and the image are the only ones accepted', { skip }, () => {
  for (const [of, key] of [['upstream', 'name'], ['upstream', 'repository'], ['upstream', 'owner'], ['upstream', 'license'], ['upstream', 'speedMachine'], ['image', 'name']]) {
    const r = record();
    r[of][key] += ' 12EUR';
    refused(r, new RegExp(`${of}/${key}: not a string of its format`));
  }
});

test('an outside link anywhere in the record is refused', { skip }, () => {
  const r = record();
  r.tables[0].reason = 'https://example.com/elsewhere';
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
  assert.ok(positions.length >= 20, `${positions.length} object positions`);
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
  assert.ok(cells >= 150, `${cells} cells`);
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
  assert.ok(leaves >= 150, `${leaves} leaves`);
});
test('every formatted cell keeps its format: a commit, a digest, a date, a status, a planner id, a negative count', { skip }, () => {
  const cases = [
    [(r) => { r.upstream.pinnedCommit = '67d3757'; }, /upstream\/pinnedCommit: not a string of its format/],
    [(r) => { r.image.digest = 'latest'; }, /image\/digest: not a string of its format/],
    [(r) => { r.readOn = '19 December 2026'; }, /readOn: not a string of its format/],
    [(r) => { r.tables[0].status = 'promoted'; }, /tables\/0\/status: not a string of its format/],
    [(r) => { r.recount.planners[0].planner = 'openai:gpt-other'; }, /recount\/planners\/0\/planner: not a string of its format/],
    [(r) => { r.recount.planners[0].passed = -1; }, /recount\/planners\/0\/passed: not a whole number/],
    [(r) => { r.recount.planners[0].medianTaskMs = -3; }, /recount\/planners\/0\/medianTaskMs: not a number/],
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
test('the pinned planner ids, printed planner table and provider table are the ones upstream\'s page prints at the pinned commit', { skip: !clone && 'set FREEFALL_UPSTREAM to a full clone of upstream' }, () => {
  const page = parsePublished(upstreamFile(clone, loadMap().upstream.pinnedCommit, 'BENCHMARKS.md'));
  assert.deepEqual(page.planners.map((p) => p.planner).sort(), [...PLANNER_IDS].sort());
  assert.deepEqual(page.planners.map(({ spendCell, cells, unreadable, ...keep }) => keep), PUBLISHED_PLANNERS);
  assert.deepEqual(Object.fromEntries(Object.entries(page.providers).map(([route, { cells, ...row }]) => [route, row])), PROVIDER_TABLE);
});
