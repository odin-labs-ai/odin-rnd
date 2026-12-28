import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FREEFALL_PIN, FREEFALL_RECORD, MACHINES, PLANNER_IDS, PRINTED_GAP_MS, RUN_OF_RECORD, deriveRecount, deriveReruns, freefallProblems, loadMap, renderFreefall, renderIntro, renderRecount, renderReruns, screenedHtml } from './lab-freefall.mjs';
import { compareRun } from './freefall-compare.mjs';
import { cellsOf, ourRuns, parseCommand, withRuns } from './freefall-results.mjs';
import { sha256 } from './lab-kit.mjs';
import { PROVIDER_TABLE, PUBLISHED_PLANNERS, parsePublished } from './freefall-recount.mjs';
import { buildRecord } from './freefall-results.mjs';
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
  assert.match(html, /re-run like for like/);
  assert.match(html, /The workflow run and the kit commit are stated by us/);
  assert.match(html, /Apple M1 Pro/);
  assert.match(html, /harness that ran them is not in Freefall's public tree/);
  assert.match(html, /marks anthropic, gemini, chatgpt, ollama "not measured"/);
  assert.match(html, /an estimated cost column and a value pick per route\. Neither is on this page/);
  assert.doesNotMatch(html, /every cell|spend column|hash of the recounted table/);
  assert.doesNotMatch(html, /No re-run is on this page yet|pending/);
  assert.ok(html.includes(RUN_OF_RECORD.id) && html.includes(RUN_OF_RECORD.kitCommit.slice(0, 7)), 'the run and its kit commit are shown');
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
  ['speedRuns', 'verdict', 'SAME'], ['ours', 'verdict', 'SAME'], ['ours', 'differences', []],
];
test('every formerly stored derived field, and every run field, is refused at its old position', { skip }, () => {
  for (const [where, key, value] of FORMERLY_STORED) {
    for (const index of where === 'planner' ? [0, 1, 2] : [0]) {
      const r = record();
      const target = { recount: r.recount, planner: r.recount.planners[index], table: r.tables[3], root: r, speedRuns: r.speedRuns, ours: r.speedRuns.ours[0] }[where];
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
    return { command, differences, recount: { table: planners } };
  };
  const build = (recount) => () => buildRecord({ readOn: '2026-12-19', recount });
  const haiku = PLANNER_IDS[1];
  // found by the tool alone: a spend, a value pick, a repeated row, or a page that no longer prints the pinned cell
  assert.throws(build(recountWith([{ planner: haiku, cell: 'spendPerTask' }])), /is not recorded: openrouter:anthropic\/claude-haiku-5\.5 spendPerTask/);
  assert.throws(build(recountWith([{ provider: 'openrouter', cell: 'value' }])), /is not recorded: openrouter value/);
  assert.throws(build(recountWith([{ row: 'openrouter', cell: 'row' }])), /is not recorded: openrouter row/);
  // found by the page alone: upstream and the recount agree on 25, the pinned table still says 26
  assert.throws(build(recountWith([], (planners) => { planners[1].passed = 25; })), /is not recorded: openrouter:anthropic\/claude-haiku-5\.5 passed/);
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

test('every outward string says what the record holds: candidate commits, re-runs with the same counts; numbers follow the map', { skip }, () => {
  const r = record();
  const html = renderFreefall(SITE).pages['labs/freefall/index.html'];
  const head = html.split('</head>')[0];
  const tile = JSON.parse(readFileSync(join(SITE, 'data/labs/freefall-tile.json'), 'utf8'));
  const cards = JSON.parse(readFileSync(join(SITE, 'data/og-cards.json'), 'utf8'));
  const card = (Array.isArray(cards) ? cards : cards.cards).find((c) => c.page === 'labs/freefall/index.html');
  const outward = [head, /<h1[^>]*>([^<]*)<\/h1>/.exec(html)[1], tile.title, tile.how, tile.status, card.title, card.description];
  const claims = /pending|mapped for a|same speed|as fast|matched to their own code|holds their code|can be shown to hold/i;
  for (const text of outward) assert.doesNotMatch(text, claims, text);
  // "the same success and planner-call counts" stands only while every re-run's verdict is SAME
  const d = deriveReruns(r);
  assert.equal(d.same, d.results);
  const candidates = r.tables.filter((t) => t.status === 'candidate').length;
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen'];
  for (const text of [/name="description" content="([^"]*)"/.exec(head)[1], /property="og:description" content="([^"]*)"/.exec(head)[1], card.description]) {
    assert.match(text.toLowerCase(), new RegExp(`\\b${words[candidates]}\\b[^.;,]*candidate commit`), text);
    assert.match(text.toLowerCase(), new RegExp(`\\b${words[r.tables.length - candidates]}\\b[^.;,]*(do not|without)`), text);
    assert.match(text, /same success and planner-call counts/);
  }
  assert.match(html, new RegExp(`<li>${r.tables.length - candidates} of the ${r.tables.length} speed tables cannot be tied`));
  assert.match(html, new RegExp(`${r.tables.length} tables, ${candidates} with a candidate commit`));
});

test('our recorded cells are the ones in the archived raw files, each the file its manifest names', { skip }, () => withRuns((dir) => {
  const map = loadMap();
  assert.deepEqual(record().speedRuns.ours, ourRuns(map, dir));
  const files = map.tables.filter((t) => t.status === 'candidate').flatMap((t) => [`${t.id}.json`, `${t.id}.manifest.json`]).sort();
  assert.deepEqual(readdirSync(dir).sort(), MACHINES.map((m) => m.folder).sort());
  for (const m of MACHINES) assert.deepEqual(readdirSync(join(dir, m.folder)).sort(), files);
  for (const m of MACHINES) {
    for (const t of map.tables.filter((x) => x.status === 'candidate')) {
      const base = join(dir, m.folder, t.id);
      const manifest = JSON.parse(readFileSync(`${base}.manifest.json`, 'utf8'));
      assert.equal(sha256(readFileSync(`${base}.json`)), manifest.rawSha256);
      assert.equal(manifest.command, t.command);
      assert.ok(manifest.exportVerified?.entries > 0, `${t.id}: its export was checked`);
    }
  }
}));

test('the record script refuses an option it does not have, so no other run can be asked for in vain', () => {
  assert.deepEqual({ ...parseCommand(['--read-on', '2026-12-19', '--upstream', '../freefall', '--check']) }, { 'read-on': '2026-12-19', upstream: '../freefall', check: true });
  for (const argv of [['--runs', 'other', '--check'], ['--workflow-run', '1'], ['--read-on', '2026-12-19', '--read-on', '--runs=other', '--check'], ['other']]) assert.throws(() => parseCommand(argv), { name: 'TypeError' }, argv.join(' '));
});

test('the re-runs are exactly the candidate tables, once per machine, on their commit, with their n', { skip }, () => {
  const cases = [
    [(s) => { s.ours.pop(); }, /ours: not exactly one re-run per candidate table and machine/],
    [(s) => { s.ours[1] = structuredClone(s.ours[0]); }, /ours: not exactly one re-run per candidate table and machine/],
    [(s) => { s.upstream.pop(); }, /upstream: not exactly the map's candidate tables/],
    [(s) => { s.ours[0].upstreamCommit = 'a'.repeat(40); }, /ours\/0\/upstreamCommit: not the table's candidate commit/],
    [(s) => { s.ours[0].platform = s.ours[1].platform; }, /ours\/0\/platform: not its machine's/],
    [(s) => { s.ours[0].endedAt = s.ours[0].startedAt; }, /ours\/0: not a run window/],
    [(s) => { s.ours[2].scenarios.pop(); }, /ours\/2\/scenarios: not the scenarios the table's command runs/],
    [(s) => { s.ours[0].scenarios[0].runs = 29; }, /scenarios\/0\/runs: not the table's n/],
    [(s) => { s.ours[0].scenarios[0].success = 31; }, /scenarios\/0\/success: more than its runs/],
    [(s) => { s.ours[0].scenarios[0].doneP50 = 99999; }, /scenarios\/0: a median above its 95th percentile/],
    [(s) => { s.workflowRun = 'https://github.com/odin-labs-ai/odin-rnd/actions/runs/1'; }, /workflowRun: not the run this page pins/],
    [(s) => { s.ours[2].scenarios[0].framesToModel = Infinity; }, /framesToModel: not an average or null/],
    [(s) => { s.kitCommit = 'a'.repeat(40); }, /kitCommit: not the kit commit this page pins/],
  ];
  for (const [change, why] of cases) {
    const r = record();
    change(r.speedRuns);
    refused(r, why);
  }
});

test('one changed count makes that result UNRESOLVED on the page, never different; a changed time changes no verdict', { skip }, () => {
  const all = deriveReruns(record());
  assert.deepEqual([all.results, all.same], [10, 10]);
  assert.match(renderIntro(record()), /In all 10 results the success counts and planner-call counts equal upstream's\./);
  assert.match(renderIntro(record()), /RE-RUN ON 26 DECEMBER 2026/);
  assert.match(renderReruns(record()), /is 40 ms: scroll in "Model and decider answer at once", 44 ms on Linux x86_64 and Linux aarch64 against 4 ms/);
  const root = withRecord((r) => { r.speedRuns.ours[0].scenarios[0].success -= 1; });
  assert.throws(() => renderFreefall(root), /says "the same success and planner-call counts", but 1 of 10 results are UNRESOLVED/);
  rmSync(root, { recursive: true, force: true });
  for (const [cell, words] of [['success', 'successes'], ['plannerCalls', 'planner calls']]) {
    const r = record();
    const x = r.speedRuns.ours[0].scenarios[0];
    x[cell] -= 1;
    assert.deepEqual(freefallProblems(r), []);
    const d = deriveReruns(r);
    assert.equal(d.same, 9);
    assert.equal(d.tables[0].runs[0].verdict, 'UNRESOLVED');
    const html = renderReruns(r);
    assert.match(html, /<strong>UNRESOLVED<\/strong>/);
    assert.match(html, new RegExp(`Counts that differ: ${x.scenario} ${words}: ${x[cell]} here, ${x[cell] + 1} upstream`));
    assert.match(html, /SAME: 9 of 10\./);
    assert.doesNotMatch(html, /DIFFERENT/);
    assert.match(renderIntro(r), /In 9 of 10 results the success counts and planner-call counts equal upstream's; the others are marked UNRESOLVED/);
  }
  // the frames upstream prints are shown, equal in every scenario today, and decide nothing
  const pairs = all.tables.flatMap((t) => t.runs.flatMap((x) => x.run.scenarios.map((y) => [y.framesToModel, t.upstream.scenarios.find((z) => z.scenario === y.scenario).framesToModel])));
  for (const [ours, theirs] of pairs) assert.equal(ours, theirs);
  assert.equal(pairs.filter(([ours]) => ours === null).length, 2);
  const slow = record();
  slow.speedRuns.ours[2].scenarios[0].framesToModel += 1;
  slow.speedRuns.ours[0].scenarios[0].doneP95 = 99999;
  slow.speedRuns.ours[0].scenarios[0].doneP50 = 88888;
  assert.deepEqual(freefallProblems(slow), []);
  assert.equal(deriveReruns(slow).same, 10);
  assert.equal(deriveReruns(slow).gap.ours, 88888);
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
      const wrong = typeof v === 'string' ? 7 : key === 'framesToModel' ? 1.25 : Number.isInteger(v) ? 1.5 : typeof v === 'number' ? '7' : 'yes';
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
test("upstream's recorded cells are the ones in its raw files at their commits, and the page derives the compare tool's verdicts", { skip: !clone && 'set FREEFALL_UPSTREAM to a full clone of upstream' }, () => withRuns((dir) => {
  const map = loadMap();
  const r = record();
  for (const { table, runs, upstream } of deriveReruns(r).tables) {
    const entry = map.tables.find((t) => t.id === table.id);
    const theirs = JSON.parse(upstreamFile(clone, table.publishedIn, entry.raw));
    assert.deepEqual(upstream.scenarios, cellsOf(theirs));
    for (const { machine, verdict } of runs) {
      const base = join(dir, machine.folder, table.id);
      const [manifest, ours] = ['.manifest.json', '.json'].map((x) => JSON.parse(readFileSync(`${base}${x}`, 'utf8')));
      assert.equal(verdict, compareRun({ map, entry, manifest, ours, theirs }).verdict);
    }
  }
}));
test("upstream's printed times are its raw runs interpolated, and the page states their largest distance from the times shown", { skip: !clone && 'set FREEFALL_UPSTREAM to a full clone of upstream' }, () => {
  const map = loadMap();
  const page = upstreamFile(clone, map.upstream.pinnedCommit, 'BENCHMARKS.md');
  const interpolated = (values, q) => {
    const xs = values.toSorted((a, b) => a - b);
    const at = (xs.length - 1) * q;
    return xs[Math.floor(at)] + (xs[Math.ceil(at)] - xs[Math.floor(at)]) * (at % 1);
  };
  let largest = 0;
  let cells = 0;
  for (const { table, upstream } of deriveReruns(record()).tables) {
    const entry = map.tables.find((t) => t.id === table.id);
    const raw = JSON.parse(upstreamFile(clone, table.publishedIn, entry.raw));
    const lines = page.slice(page.indexOf(`](${entry.raw})`)).split('\n');
    const header = lines.find((l) => l.startsWith('| scenario |')).split('|').map((c) => c.trim());
    for (const x of upstream.scenarios) {
      const row = lines.find((l) => l.startsWith(`| ${x.scenario} |`)).split('|').map((c) => c.trim());
      for (const clock of ['feedback', 'done']) {
        const printed = row[header.indexOf(`${clock} p50 / p95`)].split(' / ').map(Number);
        for (const [i, q] of [0.5, 0.95].entries()) {
          assert.ok(Math.abs(printed[i] - interpolated(raw.results[x.scenario].map((r) => r[`${clock}_ms`]), q)) <= 0.5, `${table.id} ${x.scenario} ${clock}`);
          largest = Math.max(largest, Math.abs(printed[i] - x[`${clock}${['P50', 'P95'][i]}`]));
          cells++;
        }
      }
    }
  }
  assert.equal(cells, 84);
  assert.equal(PRINTED_GAP_MS, largest);
});
