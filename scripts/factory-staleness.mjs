// scripts/factory-staleness.mjs — a $0, no-model-call staleness probe for the R&D factory.
//
// Three fail-closed REST signals, no secret, same-repo GITHUB_TOKEN only:
//   1. deploy-drift   HEAD vs the newest github-pages deployment with a success status.
//   2. record-pr-age  open records/* PRs (this repo's own head only) older than 3h.
//   3. lab-run-age    age of lab-kits.yml's newest scheduled success run ("re-run age", not
//                      record freshness -- the daily record itself comes from an upstream
//                      runner this token cannot read; see the PR body).
//
// Deliberately narrower than scripts/rnd-factory-health.mjs's own PR tracking: this probe's filter
// and output cover only the records/* prefix below, nothing wider.
//
//   node scripts/factory-staleness.mjs [--out DIR] [--fixture DIR] [--now ISO] [--post]
//
// --fixture DIR replaces every network call with the raw API bodies captured under DIR
// (commit-main.json, deployments.json, deployment-statuses.json, publish-runs.json, pulls.json,
// lab-kits-runs.json) and --now fixes the clock, so a fixture run is fully deterministic.
// --post is opt-in; the workflow never passes it. With --post, the markdown is pushed to
// MM_WEBHOOK_URL, and a missing MM_WEBHOOK_URL refuses (exit 2) rather than silently skipping it.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.github.com';
const OWNER = 'odin-labs-ai';
const REPO = 'odin-rnd';

const DEPLOY_DRIFT_MINUTES = 30;
const RECORD_PR_AGE_HOURS = 3;
const LAB_RUN_AGE_HOURS = 26;

// How many github-pages deployments to look back through for one with a success status. A few
// failed or in-progress redeploys in a row must not read as "nothing ever deployed": a failed
// redeploy does not replace the one already live.
const DEPLOYMENT_LOOKBACK = 30;
// The open-PR list is paged; past this many full pages the read is refused (RED/unreadable)
// rather than silently cut short.
const MAX_PR_PAGES = 10;
// A stalled call must become its own signal's RED/unreadable row, not eat the whole job. Each call
// gets REQUEST_TIMEOUT_MS, and the whole live run gets RUN_BUDGET_MS, so the report is always
// written well inside the workflow's 5-minute timeout.
export const REQUEST_TIMEOUT_MS = 15000;
export const RUN_BUDGET_MS = 150000;

async function get(path, ctx) {
  const signal = AbortSignal.any([AbortSignal.timeout(ctx.timeoutMs), ctx.deadline]);
  try {
    const response = await fetch(`${API}${path}`, {
      headers: { authorization: `bearer ${ctx.token}`, accept: 'application/vnd.github+json', 'user-agent': 'odin-rnd-factory-staleness' },
      signal,
    });
    if (response.status !== 200) {
      const body = await response.json().catch(() => ({}));
      throw new Error(`${path}: GitHub answered ${response.status}${body.message ? ` (${body.message})` : ''}`);
    }
    // Same reasoning as rnd-factory-health.mjs's get(): a 200 whose body is not valid JSON, or is
    // valid JSON of the wrong shape, is a real read failure and must reject, never resolve to a
    // value an empty-but-healthy answer would also produce. The abort signal also covers this read.
    return await response.json();
  } catch (error) {
    if (signal.aborted) throw new Error(`${path}: no answer in time (${ctx.deadline.aborted ? 'run budget spent' : `${ctx.timeoutMs}ms request timeout`})`);
    throw error;
  }
}

const readFixture = (dir, name) => JSON.parse(readFileSync(join(dir, name), 'utf8'));

async function fetchDeployDriftRaw(ctx) {
  const commit = await get(`/repos/${OWNER}/${REPO}/commits/main`, ctx);
  const deployments = await get(`/repos/${OWNER}/${REPO}/deployments?environment=github-pages&per_page=${DEPLOYMENT_LOOKBACK}`, ctx);
  if (!Array.isArray(deployments)) throw new Error('deployments: response is not an array');
  const statusesById = {};
  for (const d of deployments) {
    const statuses = await get(`/repos/${OWNER}/${REPO}/deployments/${d.id}/statuses`, ctx);
    if (!Array.isArray(statuses)) throw new Error(`deployments/${d.id}/statuses: response is not an array`);
    statusesById[d.id] = statuses;
    if (statuses.some(s => s.state === 'success')) break; // newest-first: stop at the first success
  }
  const publishRuns = await get(`/repos/${OWNER}/${REPO}/actions/workflows/publish.yml/runs?branch=main&per_page=5`, ctx);
  return { commit, deployments, statusesById, publishRuns };
}

const fixtureDeployDriftRaw = dir => ({
  commit: readFixture(dir, 'commit-main.json'),
  deployments: readFixture(dir, 'deployments.json'),
  statusesById: readFixture(dir, 'deployment-statuses.json'),
  publishRuns: readFixture(dir, 'publish-runs.json'),
});

/** Pure: {commit, deployments, statusesById, publishRuns} (already-fetched raw API shapes) + now -> the
 * deploy-drift signal. RED only when the newest successfully-deployed sha differs from HEAD AND HEAD is
 * already older than the threshold -- a sha mismatch alone is normal for the first few minutes after a push. */
export function deployDriftSignal({ commit, deployments, statusesById, publishRuns }, now) {
  const headSha = commit.sha;
  const headDate = commit.commit.committer.date;
  const deployed = deployments.find(d => (statusesById[d.id] ?? statusesById[String(d.id)] ?? []).some(s => s.state === 'success'));
  if (!deployed) {
    return { id: 'deploy-drift', status: 'RED', observed: null, threshold: `${DEPLOY_DRIFT_MINUTES}m`,
      evidence: { cause: 'unreadable', reason: 'no github-pages deployment with a success status in the lookback window', headSha, headDate } };
  }
  // Compare the RAW gap against the threshold, before any rounding: rounding first (e.g. 30.4m -> 30)
  // can slide a true positive across the boundary and read it as GREEN.
  const rawGapMinutes = (Date.parse(now) - Date.parse(headDate)) / 60000;
  // A non-finite gap (a missing/malformed headDate, or main()'s own --now validation somehow bypassed)
  // must fail closed: `NaN > threshold` is false, which would otherwise read as GREEN.
  if (!Number.isFinite(rawGapMinutes)) {
    return { id: 'deploy-drift', status: 'RED', observed: null, threshold: `${DEPLOY_DRIFT_MINUTES}m`,
      evidence: { cause: 'unreadable', reason: 'the gap is not a finite number', headSha, headDate, now } };
  }
  const gapMinutes = Math.round(rawGapMinutes);
  const same = deployed.sha === headSha;
  const run = (publishRuns.workflow_runs ?? []).find(r => r.head_sha === headSha) ?? null;
  const status = !same && rawGapMinutes > DEPLOY_DRIFT_MINUTES ? 'RED' : 'GREEN';
  return {
    id: 'deploy-drift', status,
    observed: same ? `deployed matches head ${headSha.slice(0, 7)}` : `deployed ${deployed.sha.slice(0, 7)} vs head ${headSha.slice(0, 7)}, gap ${gapMinutes}m`,
    threshold: `${DEPLOY_DRIFT_MINUTES}m`,
    evidence: { headSha, headDate, deployedSha: deployed.sha, deployedAt: deployed.created_at, gapMinutes,
      publishRunForHead: run ? { id: run.id, conclusion: run.conclusion } : null },
  };
}

/** Every page of open PRs, not just the first: the list is newest-first, so the oldest (stale)
 * records/* PR is exactly the one a single page would drop once more than 100 PRs are open. Same
 * loop as rnd-factory-health.mjs's openRecordsPRs(); a non-array page, or more than MAX_PR_PAGES
 * full pages, is a refused read (RED/unreadable), never a partial list reported as complete. */
async function fetchRecordPRsRaw(ctx) {
  const prs = [];
  for (let page = 1; page <= MAX_PR_PAGES; page++) {
    const json = await get(`/repos/${OWNER}/${REPO}/pulls?state=open&per_page=100&page=${page}`, ctx);
    if (!Array.isArray(json)) throw new Error(`pulls page ${page}: response is not an array`);
    prs.push(...json);
    if (json.length < 100) return prs;
  }
  throw new Error(`pulls: more than ${MAX_PR_PAGES} full pages of open PRs; refusing a partial read`);
}
const fixtureRecordPRsRaw = dir => readFixture(dir, 'pulls.json');

/** A fork PR's head lives in the fork, not this repo, but the API still reports whatever ref name the
 * fork author chose (same hazard rnd-factory-health.mjs's openRecordsPRs() defends against) -- only a
 * records/* head whose own repo is this one is this factory's own automation. Never widened to
 * any other prefix: this probe tracks records/* only. */
export function normalizeRecordPRs(raw) {
  return raw
    .filter(pr => pr.head?.repo?.full_name === `${OWNER}/${REPO}` && /^records\//.test(pr.head?.ref ?? ''))
    .map(pr => ({ number: pr.number, ref: pr.head.ref, createdAt: pr.created_at }));
}

/** Pure: normalized records/* PRs + now -> the record-pr-age signal. RED if any one PR is older than
 * the threshold; every open PR is still listed (not only the stale ones), so a reader sees the whole
 * queue, not just the part that already tripped. */
export function recordPrAgeSignal(prs, now) {
  // `over` is decided on the RAW age, before rounding to one decimal for display: rounding first
  // (2h59m30s -> 3.0h) can slide a true positive across the boundary and read it as GREEN. A
  // non-finite age (a missing/malformed createdAt) must fail closed the same way a read failure
  // does: `NaN > threshold` is false, which would otherwise read as GREEN.
  let unreadable = false;
  const items = prs
    .map(pr => {
      const raw = (Date.parse(now) - Date.parse(pr.createdAt)) / 3600000;
      const finite = Number.isFinite(raw);
      if (!finite) unreadable = true;
      return { number: pr.number, ref: pr.ref, ageHours: finite ? Math.round(raw * 10) / 10 : null, over: !finite || raw > RECORD_PR_AGE_HOURS };
    })
    .sort((a, b) => (b.ageHours ?? Infinity) - (a.ageHours ?? Infinity));
  const status = items.some(pr => pr.over) ? 'RED' : 'GREEN';
  const evidence = { prs: items };
  if (unreadable) evidence.cause = 'unreadable';
  return { id: 'record-pr-age', status,
    observed: items.length ? `${items.length} open records/* PR(s), oldest ${items[0].ageHours ?? 'unreadable'}h` : '0 open records/* PRs',
    threshold: `${RECORD_PR_AGE_HOURS}h`, evidence };
}

async function fetchLabRunRaw(ctx) {
  const json = await get(`/repos/${OWNER}/${REPO}/actions/workflows/lab-kits.yml/runs?event=schedule&status=success&per_page=1`, ctx);
  if (!Array.isArray(json.workflow_runs)) throw new Error('lab-kits runs: response has no workflow_runs array');
  return json.workflow_runs[0] ?? null;
}
const fixtureLabRunRaw = dir => readFixture(dir, 'lab-kits-runs.json').workflow_runs?.[0] ?? null;

/** Pure: {id, created_at} | null (the newest scheduled-success lab-kits.yml run, raw shape) + now -> the
 * lab-run-age signal. null (never a run found) is RED/unreadable, same as a read failure -- fail closed,
 * never read "nothing found yet" as healthy. Labelled "re-run age" on purpose: lab-kits.yml writes no
 * record itself, so this is not a record-freshness signal (that is signals 1 and 2; see the PR body). */
export function labRunAgeSignal(run, now) {
  if (!run) return { id: 'lab-run-age', status: 'RED', observed: null, threshold: `${LAB_RUN_AGE_HOURS}h`,
    evidence: { cause: 'unreadable', reason: 'no scheduled success run of lab-kits.yml found' } };
  // Same reasoning as recordPrAgeSignal: compare the RAW age against the threshold, round only for
  // display, and fail closed on a non-finite age (a missing/malformed created_at) instead of letting
  // `NaN > threshold` read as GREEN.
  const rawAgeHours = (Date.parse(now) - Date.parse(run.created_at)) / 3600000;
  if (!Number.isFinite(rawAgeHours)) {
    return { id: 'lab-run-age', status: 'RED', observed: null, threshold: `${LAB_RUN_AGE_HOURS}h`,
      evidence: { cause: 'unreadable', reason: 'the age is not a finite number', runId: run.id, createdAt: run.created_at } };
  }
  const ageHours = Math.round(rawAgeHours * 10) / 10;
  return { id: 'lab-run-age', status: rawAgeHours > LAB_RUN_AGE_HOURS ? 'RED' : 'GREEN',
    observed: `${ageHours}h since lab-kits.yml's last scheduled success (re-run age, not record freshness)`,
    threshold: `${LAB_RUN_AGE_HOURS}h`, evidence: { runId: run.id, createdAt: run.created_at, ageHours } };
}

const unreadable = (id, threshold, error) => ({ id, status: 'RED', observed: null, threshold, evidence: { cause: 'unreadable', error: error.message } });

/** The full report. Each signal's own gather-and-compute step is isolated: a read failure on one
 * signal is reported as that signal's own RED/unreadable row, never a thrown exception that would
 * drop the other two signals along with it. */
export async function buildReport({ token, fixtureDir, now, requestTimeoutMs = REQUEST_TIMEOUT_MS, runBudgetMs = RUN_BUDGET_MS }) {
  const ctx = { token, timeoutMs: requestTimeoutMs, deadline: AbortSignal.timeout(runBudgetMs) };
  const signals = [];
  try {
    const raw = fixtureDir ? fixtureDeployDriftRaw(fixtureDir) : await fetchDeployDriftRaw(ctx);
    signals.push(deployDriftSignal(raw, now));
  } catch (error) { signals.push(unreadable('deploy-drift', `${DEPLOY_DRIFT_MINUTES}m`, error)); }

  try {
    const raw = fixtureDir ? fixtureRecordPRsRaw(fixtureDir) : await fetchRecordPRsRaw(ctx);
    signals.push(recordPrAgeSignal(normalizeRecordPRs(raw), now));
  } catch (error) { signals.push(unreadable('record-pr-age', `${RECORD_PR_AGE_HOURS}h`, error)); }

  try {
    const raw = fixtureDir ? fixtureLabRunRaw(fixtureDir) : await fetchLabRunRaw(ctx);
    signals.push(labRunAgeSignal(raw, now));
  } catch (error) { signals.push(unreadable('lab-run-age', `${LAB_RUN_AGE_HOURS}h`, error)); }

  return { now, signals, overall: signals.some(s => s.status === 'RED') ? 'RED' : 'GREEN' };
}

// Built from numeric code points only, same defense and same four characters as
// rnd-factory-health.mjs's isLineLike/plain: a git ref is not sanitized by git itself, and these are
// the one Unicode newline look-alike class Mattermost's parser (and a GitHub Step Summary renderer)
// will treat as a real line break before looking for a closing fence.
const LINE_LIKE_CODE_POINTS = new Set([0x2424, 0x2028, 0x2029, 0x0085]);
const isLineLike = ch => LINE_LIKE_CODE_POINTS.has(ch.codePointAt(0)) || /\s|\p{Cc}|\p{Cf}/u.test(ch);
const plain = text => Array.from(String(text), ch => (isLineLike(ch) ? ' ' : ch)).join('').replaceAll('`', "'").trim();

/** The report as a markdown table, safe to drop straight into a GitHub Step Summary or a Mattermost
 * post: every attacker-reachable string (a PR's head ref, a GitHub error message) goes through
 * plain() first, since both render as markdown and a ref is public-repo, fork-PR-controlled text. */
export function renderMarkdown(report) {
  const emoji = s => (s === 'RED' ? '\u{1F534}' : '\u{1F7E2}');
  const lines = [
    `### Factory staleness: ${emoji(report.overall)} ${report.overall}`,
    `as of ${report.now}`,
    '',
    '| Signal | Status | Observed | Threshold |',
    '|---|---|---|---|',
    ...report.signals.map(s => `| ${s.id} | ${emoji(s.status)} ${s.status} | ${plain(s.observed ?? `unreadable: ${s.evidence?.error ?? s.evidence?.reason ?? 'see evidence'}`)} | ${s.threshold} |`),
  ];
  const prs = report.signals.find(s => s.id === 'record-pr-age')?.evidence?.prs ?? [];
  if (prs.length) {
    lines.push('', 'Open records/* PRs:');
    for (const pr of prs) lines.push(`- #${pr.number} (${plain(pr.ref)}) ${pr.ageHours}h${pr.over ? ' -- over threshold' : ''}`);
  }
  return lines.join('\n');
}

async function postToMattermost(markdown) {
  const url = process.env.MM_WEBHOOK_URL;
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: markdown }) });
  if (response.status >= 300) throw new Error(`factory-staleness: webhook answered ${response.status}`);
}

function parseArgs(argv) {
  const opt = { post: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--post') { opt.post = true; continue; }
    if (argv[i] === '--out') { opt.out = argv[++i]; continue; }
    if (argv[i] === '--fixture') { opt.fixture = argv[++i]; continue; }
    if (argv[i] === '--now') { opt.now = argv[++i]; continue; }
  }
  return opt;
}

export async function main(argv) {
  const opt = parseArgs(argv);
  if (opt.now !== undefined && !Number.isFinite(Date.parse(opt.now))) {
    console.error(`factory-staleness: --now is not a valid ISO timestamp: ${opt.now}`);
    return 2;
  }
  if (opt.post && !process.env.MM_WEBHOOK_URL) { console.error('factory-staleness: --post needs MM_WEBHOOK_URL'); return 2; }
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!opt.fixture && !token) { console.error('factory-staleness: GH_TOKEN (or GITHUB_TOKEN) is not set'); return 1; }
  const now = opt.now ?? new Date().toISOString();
  const report = await buildReport({ token, fixtureDir: opt.fixture, now });
  const markdown = renderMarkdown(report);
  if (opt.out) {
    mkdirSync(opt.out, { recursive: true });
    writeFileSync(join(opt.out, 'staleness.json'), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(opt.out, 'staleness.md'), `${markdown}\n`);
  } else {
    console.log(markdown);
  }
  if (opt.post) await postToMattermost(markdown);
  return report.overall === 'RED' ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}
