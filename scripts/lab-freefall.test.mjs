import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FREEFALL_PIN, FREEFALL_RECORD, freefallProblems, renderFreefall } from './lab-freefall.mjs';
import { sha256 } from './lab-kit.mjs';

const SITE = new URL('../site/', import.meta.url).pathname;
const present = existsSync(join(SITE, FREEFALL_RECORD));
const record = () => JSON.parse(readFileSync(join(SITE, FREEFALL_RECORD), 'utf8'));

/** A copy of the site's lab files with a changed record, pinned again, so only the record's own checks decide. */
function withRecord(mutate) {
  const root = mkdtempSync(join(tmpdir(), 'freefall-lab-'));
  cpSync(join(SITE, 'labs/freefall'), join(root, 'labs/freefall'), { recursive: true });
  const r = record();
  mutate(r);
  const text = `${JSON.stringify(r)}\n`;
  cpSync(join(SITE, 'data/labs/freefall'), join(root, 'data/labs/freefall'), { recursive: true });
  writeFileSync(join(root, FREEFALL_RECORD), text);
  writeFileSync(join(root, FREEFALL_PIN), `${sha256(text)}  results.json\n`);
  return root;
}

test('the committed record renders, passes its checks and the page screen', { skip: !present && 'no record yet' }, () => {
  assert.deepEqual(freefallProblems(record()), []);
  const html = renderFreefall(SITE).pages['labs/freefall/index.html'];
  assert.match(html, /Apple M1 Pro/);
  assert.match(html, /harness that ran them is not in Freefall's public tree/);
  assert.match(html, /only the direct anthropic and gemini routes, chatgpt and ollama are marked "not measured"/);
  assert.doesNotMatch(html, /#1\b/);
});

test('a record whose bytes are not the pinned ones is refused', { skip: !present && 'no record yet' }, () => {
  const root = withRecord(() => {});
  writeFileSync(join(root, FREEFALL_PIN), `${'0'.repeat(64)}  results.json\n`);
  assert.throws(() => renderFreefall(root), /does not pin the sha256/);
  rmSync(root, { recursive: true, force: true });
});

// A re-run in the record's shape, for a candidate table: counts as [here, upstream].
const rerun = (t, verdict, counted = { success: [20, 20], plannerCalls: [20, 20] }) => ({ id: t.id, table: t.id, upstreamCommit: t.publishedIn, verdict, why: 'x', window: { start: '2026-12-19T00:00:00Z', end: '2026-12-19T00:10:00Z' }, ourMachine: 'GitHub-hosted ubuntu-latest (x86_64)', scenarios: [{ scenario: 'find', n: [20, 20], counted, measured: {} }] });
const RUN = 'https://github.com/odin-labs-ai/odin-rnd/actions/runs/1';
const candidate = (r) => r.tables.find((x) => x.status === 'candidate');

test('a re-run is refused when called DIFFERENT, on another commit, with a verdict its counts do not give, or with no workflow run', { skip: !present && 'no record yet' }, () => {
  const ok = record();
  candidate(ok).reruns = [rerun(candidate(ok), 'SAME')];
  ok.workflowRun = RUN;
  assert.deepEqual(freefallProblems(ok), []);
  const cases = [
    [(r) => { candidate(r).reruns = [rerun(candidate(r), 'DIFFERENT')]; }, /SAME or UNRESOLVED/],
    [(r) => { candidate(r).reruns = [{ ...rerun(candidate(r), 'SAME'), upstreamCommit: r.upstream.pinnedCommit }]; }, /another commit/],
    [(r) => { candidate(r).reruns = [rerun(candidate(r), 'SAME', { success: [0, 30] })]; }, /does not follow from its counts/],
    [(r) => { candidate(r).reruns = [rerun(candidate(r), 'UNRESOLVED')]; }, /does not follow from its counts/],
  ];
  for (const [mutate, want] of cases) {
    const r = record();
    r.workflowRun = RUN;
    mutate(r);
    assert.ok(freefallProblems(r).some((p) => want.test(p)), String(want));
  }
  const noRun = record();
  candidate(noRun).reruns = [rerun(candidate(noRun), 'SAME')];
  assert.ok(freefallProblems(noRun).some((p) => /workflowRun/.test(p)));
});

test("a verdict on today's code, a today's run off the pin, or a compared table not re-runnable is refused", { skip: !present && 'no record yet' }, () => {
  const today = (r, extra) => ({ id: 'today-default', upstreamCommit: r.upstream.pinnedCommit, command: '.venv/bin/python scripts/bench_speed.py', n: 30, verdict: null, label: "today's code", why: 'x', window: { start: '2026-12-19T00:00:00Z', end: '2026-12-19T00:10:00Z' }, ourMachine: 'm', summary: {}, ...extra });
  const r = record();
  r.workflowRun = RUN;
  r.today = [today(r, { verdict: 'SAME' })];
  assert.ok(freefallProblems(r).some((p) => /today's code carries no verdict/.test(p)));
  const r2 = record();
  r2.workflowRun = RUN;
  r2.today = [today(r2, { upstreamCommit: r2.tables[0].publishedIn })];
  assert.ok(freefallProblems(r2).some((p) => /pinned commit/.test(p)));
  const r3 = record();
  const shut = r3.tables.find((x) => x.status === 'not-re-runnable');
  shut.reruns = [rerun(shut, 'SAME')];
  r3.workflowRun = RUN;
  assert.ok(freefallProblems(r3).some((p) => /never compared/.test(p)));
});

test('no money figure: a money word, a number under a spend key, or a spend difference with values is refused', { skip: !present && 'no record yet' }, () => {
  const r = record();
  r.recount.planners[0].costPerTask = 1;
  assert.ok(freefallProblems(r).some((p) => /money/.test(p)));
  const r2 = record();
  r2.recount.planners[0].spendPerTask = 0.004;
  assert.ok(freefallProblems(r2).some((p) => /spendPerTask/.test(p)));
  const r3 = record();
  r3.recount.verdict = 'DIFFERENT';
  r3.recount.differences = [{ planner: r3.recount.planners[0].planner, cell: 'spendPerTask', published: '0.0012', recounted: '0.0013' }];
  assert.ok(freefallProblems(r3).some((p) => /spend difference shows a value/.test(p)));
});

test('the recount verdict must follow from its cells', { skip: !present && 'no record yet' }, () => {
  const r = record();
  r.recount.planners[0].passed -= 1;
  assert.ok(freefallProblems(r).some((p) => /does not follow from its cells/.test(p)));
});

test('only strings of a fixed shape are masked: an outside link in a command or a planner id is screened and refused', { skip: !present && 'no record yet' }, () => {
  for (const mutate of [(r) => { r.recount.command = 'https://example.com/elsewhere'; }, (r) => { r.recount.published[0].planner = 'https://example.com/elsewhere'; }, (r) => { r.recount.published[0].planner = 'openai:'; }]) {
    const r = record();
    mutate(r);
    assert.ok(freefallProblems(r).length > 0);
  }
});

test('the page refuses text the screen does not pass, such as an outside link', { skip: !present && 'no record yet' }, () => {
  const root = withRecord((r) => {
    r.tables[0].reason = 'See https://example.com/elsewhere for why.';
  });
  assert.throws(() => renderFreefall(root), /a link to somewhere other than this lab/);
  rmSync(root, { recursive: true, force: true });
});

test('the titles and the tile say a re-run happened only when the record holds one', { skip: !present && 'no record yet' }, () => {
  const r = record();
  const runs = r.tables.some((t) => t.reruns.length) || r.today.length > 0;
  const html = renderFreefall(SITE).pages['labs/freefall/index.html'];
  const titles = [/<title>([^<]*)<\/title>/.exec(html)[1], /property="og:title" content="([^"]*)"/.exec(html)[1], /<h1[^>]*>([^<]*)<\/h1>/.exec(html)[1]];
  const tile = JSON.parse(readFileSync(join(SITE, 'data/labs/freefall-tile.json'), 'utf8'));
  const tileText = [tile.title, tile.how, tile.status].join(' ');
  const claimsRun = /re-run like for like|are re-run there|only those are re-run\b/i;
  const saysPending = /mapped for a|to be re-run|re-run pending/i;
  for (const text of [...titles, tileText]) {
    if (runs) assert.doesNotMatch(text, saysPending, text);
    else assert.doesNotMatch(text, claimsRun, text);
  }
  if (!runs) for (const t of titles) assert.match(t, /mapped for a like-for-like re-run/);
  // With a run recorded, the builder switches the page titles (the tile switches in the pull request adding the run).
  const withRun = withRecord((x) => {
    const c = x.tables.find((t) => t.status === 'candidate');
    c.reruns = [{ id: c.id, table: c.id, upstreamCommit: c.publishedIn, verdict: 'SAME', why: 'x', window: { start: '2026-12-19T00:00:00Z', end: '2026-12-19T00:10:00Z' }, ourMachine: 'm', scenarios: [{ scenario: 'find', n: [30, 30], counted: { success: [30, 30], plannerCalls: [30, 30] }, measured: { feedback: { p50: [1, 1] }, action: { p50: [1, 1] }, answer: { p50: [null, null] }, done: { p50: [1, 1], p95: [1, 1] }, framesToModel: [null, null] } }] }];
    x.workflowRun = 'https://github.com/odin-labs-ai/odin-rnd/actions/runs/1';
  });
  const runHtml = renderFreefall(withRun).pages['labs/freefall/index.html'];
  assert.match(/<title>([^<]*)<\/title>/.exec(runHtml)[1], /re-run like for like/);
  assert.doesNotMatch(runHtml.split('</head>')[0], /mapped for a/);
  rmSync(withRun, { recursive: true, force: true });
});

test('the page claims no more than a candidate commit: counts follow the map, and no sentence says a commit holds the code', { skip: !present && 'no record yet' }, () => {
  const r = record();
  const html = renderFreefall(SITE).pages['labs/freefall/index.html'];
  const notRun = r.tables.filter((t) => t.status !== 'candidate').length;
  const candidates = r.tables.length - notRun;
  assert.match(html, new RegExp(`<li>${notRun} of the ${r.tables.length} speed tables were recorded on code states`));
  assert.match(html, new RegExp(`${r.tables.length} tables, ${candidates} re-runnable`));
  assert.doesNotMatch(html, /commit that holds their code|can be shown to hold/);
});

test('the lab is listed in the sitemap', () => {
  assert.match(readFileSync(join(SITE, 'sitemap.xml'), 'utf8'), /\/labs\/freefall\/<\/loc>/);
});
