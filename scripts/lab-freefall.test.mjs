import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FREEFALL_PIN, FREEFALL_RECORD, PLANNER_IDS, freefallProblems, loadMap, picksMatch, renderFreefall, screenedHtml } from './lab-freefall.mjs';
import { sha256 } from './lab-kit.mjs';
import { parsePublished } from './freefall-recount.mjs';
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
    refused(r, /this version renders the map and the recount; a record with runs is refused/);
  }
});

test("finding 2: the record's table list must be the map's: a promoted table, a changed commit and a duplicate id are refused", { skip }, () => {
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

test('finding 4: the recount covers the page\'s planners both ways, its totals add up, and its picks equal the provider table', { skip }, () => {
  const removed = record();
  removed.recount.planners = removed.recount.planners.slice(1);
  refused(removed, /recount\/planners: not exactly the planners/);
  const pick = record();
  pick.recount.picks.openai.overall = 'gpt-other';
  assert.equal(picksMatch(pick.recount), false);
  refused(pick, /does not follow from its cells and picks/);
  const total = record();
  total.recount.n.rows = 89;
  refused(total, /totals do not add up/);
  const extraRoute = record();
  extraRoute.recount.providers.ollama.overall = 'llama';
  refused(extraRoute, /does not follow from its cells and picks/);
});

test('finding 1: only fixed strings, in the fields where they belong, pass the screen', { skip }, () => {
  // an invented planner id is refused, and screened (not exempted) where it is not one of the page's ids
  const invented = record();
  invented.recount.verdict = 'DIFFERENT';
  invented.recount.differences = [{ planner: 'route:archive/report.json', cell: 'passed', published: 1, recounted: 2 }];
  refused(invented, /a file path or file name/);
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
  const word = record();
  word.recount.planners[0].costPerTask = 1;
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

test('the lab is listed in the sitemap', () => {
  assert.match(readFileSync(join(SITE, 'sitemap.xml'), 'utf8'), /\/labs\/freefall\/<\/loc>/);
});

const clone = process.env.FREEFALL_UPSTREAM;
test('the pinned planner ids are the ones upstream\'s page prints at the pinned commit', { skip: !clone && 'set FREEFALL_UPSTREAM to a full clone of upstream' }, () => {
  const page = upstreamFile(clone, loadMap().upstream.pinnedCommit, 'BENCHMARKS.md');
  assert.deepEqual(parsePublished(page).planners.map((p) => p.planner).sort(), [...PLANNER_IDS].sort());
});
