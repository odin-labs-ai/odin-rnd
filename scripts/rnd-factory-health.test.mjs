import test from 'node:test';
import assert from 'node:assert/strict';
import { WORKFLOWS, ageLabel, health, main, openRecordsPRs, renderLines, workflowRuns } from './rnd-factory-health.mjs';

function withFetch(t, handler) {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return handler(String(url), calls.length); };
  return calls;
}

function withConsole(t) {
  const real = { log: console.log, error: console.error };
  t.after(() => { console.log = real.log; console.error = real.error; });
  const out = [], err = [];
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  return { out, err };
}

// The RAW shape GitHub's API returns (snake_case), for mocking fetch responses.
const run = (overrides = {}) => ({
  conclusion: 'success', status: 'completed', html_url: 'https://example.invalid/run', created_at: '2026-11-01T00:00:00Z', ...overrides,
});
// The shape workflowRuns() actually returns and health() stores in report.workflows[].runs (camelCase) -- what
// renderLines() itself reads. Using `run()`'s raw shape here would silently leave createdAt undefined, since
// renderLines never sees created_at at all in production.
const processedRun = (overrides = {}) => ({
  conclusion: 'success', status: 'completed', htmlUrl: 'https://example.invalid/run', createdAt: '2026-11-01T00:00:00Z', ...overrides,
});

// A mock split by event query param, so the fixture can tell a 'schedule' fetch from a 'workflow_run' fetch (and,
// in the filtering test, from a 'pull_request' one the real code never requests).
const byEvent = (t, perEvent) => withFetch(t, url => {
  const event = new URL(url).searchParams.get('event');
  return new Response(JSON.stringify({ workflow_runs: perEvent[event] ?? [] }), { status: 200 });
});

test('workflowRuns reads one path per cron event, merges, reverses to oldest-first, and maps the fields', async t => {
  const calls = byEvent(t, {
    schedule: [run({ created_at: '2026-11-03T00:00:00Z' }), run({ created_at: '2026-11-01T00:00:00Z' })],
    workflow_run: [run({ created_at: '2026-11-02T00:00:00Z', conclusion: 'failure' })],
  });
  const runs = await workflowRuns({ repo: 'odin-labs-ai/odin-labs', file: 'lab-waiting.yml' }, 'tok', 3);
  assert.deepEqual(calls.map(c => c.url).sort(), [
    'https://api.github.com/repos/odin-labs-ai/odin-labs/actions/workflows/lab-waiting.yml/runs?event=schedule&per_page=3',
    'https://api.github.com/repos/odin-labs-ai/odin-labs/actions/workflows/lab-waiting.yml/runs?event=workflow_run&per_page=3',
  ]);
  assert.equal(calls[0].init.headers.authorization, 'bearer tok');
  assert.deepEqual(runs.map(r => r.createdAt), ['2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', '2026-11-03T00:00:00Z']);
  assert.deepEqual(runs.map(r => r.conclusion), ['success', 'failure', 'success']);
});

test('workflowRuns never asks for, and would ignore, a pull_request or push run: only schedule and workflow_run are requested', async t => {
  const calls = byEvent(t, { schedule: [run()], workflow_run: [run()], pull_request: [run(), run(), run()], push: [run(), run(), run()] });
  await workflowRuns({ repo: 'r', file: 'f.yml' }, 'tok', 7);
  const events = calls.map(c => new URL(c.url).searchParams.get('event')).sort();
  assert.deepEqual(events, ['schedule', 'workflow_run']);
});

test('workflowRuns caps at n even when GitHub answers more across both events', async t => {
  byEvent(t, { schedule: [run(), run()], workflow_run: [run(), run()] });
  const runs = await workflowRuns({ repo: 'r', file: 'f.yml' }, 'tok', 2);
  assert.equal(runs.length, 2);
});

test('workflowRuns throws a readable error on a non-200 answer, naming the path', async t => {
  withFetch(t, () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 }));
  await assert.rejects(workflowRuns({ repo: 'odin-labs-ai/x', file: 'y.yml' }, 'tok'), /y\.yml.*404.*Not Found/s);
});

test('a 200 answer whose body is not valid JSON is a real failure, not a silent {} that reads as zero runs or an empty PR list', async t => {
  withFetch(t, () => new Response('not valid json{{{', { status: 200 }));
  await assert.rejects(workflowRuns({ repo: 'r', file: 'f.yml' }, 'tok'), /./, 'a malformed 200 body must reject, not resolve to []');
  await assert.rejects(openRecordsPRs('tok'), /./, 'same for the PR listing: a malformed page must not silently end pagination and report a partial count as complete');
});

test('a 200 answer of VALID JSON but the wrong shape is a real failure too, not an undecodable-body-only error class', async t => {
  // {} decodes fine but has no workflow_runs array, and isn't an array either -- the recheck's point: the earlier
  // fix only covered a body that fails to decode at all, not valid JSON shaped unexpectedly (a GitHub API change,
  // a proxy error page served as 200, etc.).
  withFetch(t, () => new Response(JSON.stringify({}), { status: 200 }));
  await assert.rejects(workflowRuns({ repo: 'r', file: 'f.yml' }, 'tok'), /workflow_runs/, 'valid JSON with no workflow_runs array must reject, not resolve to []');
  await assert.rejects(openRecordsPRs('tok'), /not an array/, 'valid JSON that is not an array must reject, not silently end pagination as if the page were empty');
});

const sameRepoHead = ref => ({ ref, repo: { full_name: 'odin-labs-ai/odin-rnd' } });

test('openRecordsPRs keeps only records/* and data/broker-probe-* heads, drops everything else, sorted oldest first', async t => {
  withFetch(t, () => new Response(JSON.stringify([
    { number: 1, title: 'a', head: sameRepoHead('records/rogue-20261101-010000'), created_at: '2026-11-02T00:00:00Z', html_url: 'u1' },
    { number: 2, title: 'b', head: sameRepoHead('feature/unrelated'), created_at: '2026-11-01T00:00:00Z', html_url: 'u2' },
    { number: 3, title: 'c', head: sameRepoHead('data/broker-probe-2026-W47-43824588528'), created_at: '2026-11-01T00:00:00Z', html_url: 'u3' },
  ]), { status: 200 }));
  const prs = await openRecordsPRs('tok');
  assert.deepEqual(prs.map(p => p.number), [3, 1]);
  assert.equal(prs[0].headRefName, 'data/broker-probe-2026-W47-43824588528');
});

test('openRecordsPRs drops a fork PR even when its head ref matches records/* or data/broker-probe-* exactly', async t => {
  withFetch(t, () => new Response(JSON.stringify([
    { number: 1, title: 'genuine', head: sameRepoHead('records/rogue-20261101-010000'), created_at: '2026-11-02T00:00:00Z', html_url: 'u1' },
    { number: 2, title: 'fork, same-looking ref', head: { ref: 'records/rogue-20261101-010000', repo: { full_name: 'someone-else/odin-rnd' } }, created_at: '2026-11-01T00:00:00Z', html_url: 'u2' },
    { number: 3, title: 'fork, source repo deleted', head: { ref: 'data/broker-probe-2026-W47-x', repo: null }, created_at: '2026-11-01T00:00:00Z', html_url: 'u3' },
  ]), { status: 200 }));
  const prs = await openRecordsPRs('tok');
  assert.deepEqual(prs.map(p => p.number), [1], 'only the same-repo PR counts; the fork and the deleted-source PR do not, despite matching head refs');
});

test('openRecordsPRs pages until a short page, then stops, requesting consecutive page numbers (not merely as many times as a full page happened to be returned)', async t => {
  let seen = 0;
  const calls = withFetch(t, url => {
    seen += 1;
    const page = Number(new URL(url).searchParams.get('page'));
    // A safety valve: if a regression ever re-requests page=1 forever, this stops the fixture (not the real code)
    // from looping past a few calls, so the bug shows up as a wrong-page-sequence assertion, not a hung test.
    if (seen > 5) return new Response(JSON.stringify([]), { status: 200 });
    const body = page === 1
      ? Array.from({ length: 100 }, (_, i) => ({ number: i, title: 't', head: sameRepoHead('records/x'), created_at: '2026-11-01T00:00:00Z', html_url: 'u' }))
      : page === 2
        ? [{ number: 999, title: 't', head: sameRepoHead('records/y'), created_at: '2026-11-02T00:00:00Z', html_url: 'u' }]
        : [];
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const prs = await openRecordsPRs('tok');
  assert.deepEqual(calls.map(c => Number(new URL(c.url).searchParams.get('page'))), [1, 2], 'the actual page= requested each call, not just the call count');
  assert.equal(prs.length, 101);
});

test('health() captures a per-workflow error without failing the other workflows', async t => {
  withFetch(t, url => (url.includes('lab-waiting.yml')
    ? new Response(JSON.stringify({ message: 'boom' }), { status: 500 })
    : url.includes('/pulls')
      ? new Response(JSON.stringify([]), { status: 200 })
      : new Response(JSON.stringify({ workflow_runs: [run()] }), { status: 200 })));
  const report = await health('tok', { runs: 1 });
  assert.equal(report.format, 'odin-rnd-factory-health');
  assert.equal(report.version, 1);
  assert.equal(report.workflows.length, WORKFLOWS.length);
  const waiting = report.workflows.find(w => w.file === 'lab-waiting.yml');
  assert.equal(waiting.runs.length, 0);
  assert.match(waiting.error, /500/);
  const others = report.workflows.filter(w => w.file !== 'lab-waiting.yml');
  assert.ok(others.every(w => w.runs.length === 1 && !w.error));
  assert.deepEqual(report.openRecordsPRs, []);
});

test('health() records an openRecordsPRs error separately and still reports every workflow', async t => {
  withFetch(t, url => (url.includes('/pulls')
    ? new Response(JSON.stringify({ message: 'nope' }), { status: 403 })
    : new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 })));
  const report = await health('tok');
  assert.deepEqual(report.openRecordsPRs, []);
  assert.match(report.openRecordsPRsError, /403/);
  assert.equal(report.workflows.length, WORKFLOWS.length);
});

test('renderLines draws a green/red/pending grid, the newest run\'s age, and the open-PR line', () => {
  const report = {
    asOf: '2026-11-03T00:00:00Z', // 2 days after every run below's createdAt (2026-11-01T00:00:00Z)
    workflows: [
      { repo: 'r', file: 'a.yml', runs: [processedRun(), processedRun({ conclusion: 'failure' }), processedRun({ status: 'in_progress', conclusion: null })] },
      { repo: 'r', file: 'b.yml', runs: [], error: 'unreachable' },
    ],
    openRecordsPRs: [{ number: 261, headRefName: 'data/broker-probe-2026-W47-x' }],
  };
  const lines = renderLines(report);
  assert.equal(lines[0], 'r/a.yml: 🟢🔴⏳ (newest 2d ago)');
  assert.equal(lines[1], 'r/b.yml: (no runs) ERROR: unreachable', 'no runs means no age to show');
  assert.equal(lines[2], '1 open records/data PR(s): #261 (data/broker-probe-2026-W47-x)');
});

test('renderLines gives a by-design skip and a neutral conclusion the same benign glyph, but cancelled its own caution glyph (distinct from both) and failure its own red: a healthy skip must not read as an outage, and cancelled must not read as unambiguously fine either', () => {
  const report = {
    workflows: [{ repo: 'r', file: 'a.yml', runs: [run({ conclusion: 'skipped' }), run({ conclusion: 'cancelled' }), run({ conclusion: 'neutral' }), run({ conclusion: 'failure' })] }],
    openRecordsPRs: [],
  };
  assert.equal(renderLines(report)[0], 'r/a.yml: ⚪🟡⚪🔴');
});

test('ageLabel: hours under a day, days at and above a day, and null (never a crash) on an unparseable timestamp', () => {
  assert.equal(ageLabel('2026-11-01T12:00:00Z', '2026-11-01T00:00:00Z'), '12h ago');
  assert.equal(ageLabel('2026-11-01T23:54:00Z', '2026-11-01T00:00:00Z'), '23.9h ago', 'just under the 24h boundary still reads in hours');
  assert.equal(ageLabel('2026-11-02T00:00:00Z', '2026-11-01T00:00:00Z'), '1d ago', 'exactly 24h is the day branch, not "24h ago"');
  assert.equal(ageLabel('2026-11-03T00:00:00Z', '2026-11-01T00:00:00Z'), '2d ago');
  assert.equal(ageLabel(undefined, '2026-11-01T00:00:00Z'), null);
  assert.equal(ageLabel('2026-11-01T00:00:00Z', 'not-a-date'), null);
});

test('renderLines shows a stopped cron\'s stale all-green history as stale: the newest run\'s own age never reads as freshly healthy just because every glyph is green', () => {
  const report = {
    asOf: '2026-12-15T00:00:00Z', // 17 days after the lone run below
    workflows: [{ repo: 'r', file: 'a.yml', runs: [processedRun({ createdAt: '2026-11-28T00:00:00Z' })] }],
    openRecordsPRs: [],
  };
  assert.equal(renderLines(report)[0], 'r/a.yml: 🟢 (newest 17d ago)');
});

test('renderLines caps the open-PR list, keeps the real total, and says how many were left out', () => {
  const many = Array.from({ length: 13 }, (_, i) => ({ number: 100 + i, headRefName: `records/rogue-2026110${i % 9}-010000` }));
  const report = { workflows: [], openRecordsPRs: many };
  const line = renderLines(report)[0];
  assert.match(line, /^13 open records\/data PR\(s\): /);
  assert.equal((line.match(/#\d+/g) ?? []).length, 10, 'at most 10 PRs are named');
  assert.match(line, /, \+3 more$/);
});

test('renderLines does not say "more" when the open-PR count is at or under the cap', () => {
  const ten = Array.from({ length: 10 }, (_, i) => ({ number: 100 + i, headRefName: `records/rogue-2026110${i}-010000` }));
  assert.doesNotMatch(renderLines({ workflows: [], openRecordsPRs: ten })[0], /more/);
});

// Built from numeric code points only (never a literal escape or glyph in source) to avoid any ambiguity about which
// character is actually under test: 0x2424 SYMBOL FOR NEWLINE, 0x2028 LINE SEPARATOR, 0x2029 PARAGRAPH SEPARATOR,
// 0x0085 NEXT LINE. All four are legal in a git ref (git check-ref-format only refuses ASCII control characters and
// a small punctuation set) and Mattermost's own parser turns them into real newlines before it looks for a closing
// fence -- the same class of bug rnd-weekly.mjs's inert() exists for (its own "refute pr39 final-8" test).
const NEWLINE_LOOKALIKES = [0x2424, 0x2028, 0x2029, 0x0085].map(cp => String.fromCodePoint(cp));
const TRIPLE_BACKTICK = String.fromCharCode(96, 96, 96);

test('renderLines neutralizes an attacker-controlled head ref: no Unicode newline look-alike or backtick survives into the fenced block (a PR branch name is not sanitized by git)', () => {
  for (const sep of NEWLINE_LOOKALIKES) {
    const ref = ['records/x', sep, TRIPLE_BACKTICK, sep, 'evil markdown', sep, TRIPLE_BACKTICK].join('');
    const report = { workflows: [], openRecordsPRs: [{ number: 1, headRefName: ref }] };
    const line = renderLines(report)[0];
    for (const bad of NEWLINE_LOOKALIKES) assert.ok(!line.includes(bad), `separator U+${bad.codePointAt(0).toString(16)} must not survive`);
    assert.ok(!line.includes(String.fromCharCode(96)), 'a backtick must not survive (it could close the surrounding fence)');
  }
});

test('renderLines also neutralizes an attacker-controlled workflow-read error message the same way', () => {
  const sep = NEWLINE_LOOKALIKES[0];
  const error = ['boom', sep, TRIPLE_BACKTICK, sep, 'evil', sep, TRIPLE_BACKTICK].join('');
  const report = { workflows: [{ repo: 'r', file: 'a.yml', runs: [], error }], openRecordsPRs: [] };
  const line = renderLines(report)[0];
  for (const bad of NEWLINE_LOOKALIKES) assert.ok(!line.includes(bad));
  assert.ok(!line.includes(String.fromCharCode(96)));
});

test('renderLines says so when nothing is open', () => {
  assert.equal(renderLines({ workflows: [], openRecordsPRs: [] })[0], '0 open records/data PR(s)');
});

test('main() refuses cleanly with no token, before any network call', async t => {
  const { err } = withConsole(t);
  delete process.env.GH_TOKEN;
  const code = await main([]);
  assert.equal(code, 1);
  assert.match(err.join('\n'), /GH_TOKEN/);
});

test('main() refuses even with GITHUB_TOKEN set, since it cannot read the private repo this script needs', async t => {
  const { err } = withConsole(t);
  delete process.env.GH_TOKEN;
  process.env.GITHUB_TOKEN = 'x';
  const code = await main([]);
  delete process.env.GITHUB_TOKEN;
  assert.equal(code, 1);
  assert.match(err.join('\n'), /GH_TOKEN/);
});

test('main() --json prints exactly health()\'s report', async t => {
  withFetch(t, url => (url.includes('/pulls') ? new Response(JSON.stringify([]), { status: 200 }) : new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 })));
  const { out } = withConsole(t);
  const writes = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = chunk => { writes.push(chunk); return true; };
  t.after(() => { process.stdout.write = realWrite; });
  process.env.GH_TOKEN = 'tok';
  const code = await main(['--json', '--runs', '2']);
  delete process.env.GH_TOKEN;
  assert.equal(code, 0);
  assert.equal(out.length, 0);
  const report = JSON.parse(writes.join(''));
  assert.equal(report.format, 'odin-rnd-factory-health');
});

test('main() rejects a bad --runs value before making any call', async t => {
  const { err } = withConsole(t);
  process.env.GH_TOKEN = 'tok';
  const code = await main(['--runs', '0']);
  delete process.env.GH_TOKEN;
  assert.equal(code, 2);
  assert.match(err.join('\n'), /--runs/);
});
