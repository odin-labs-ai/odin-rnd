// scripts/factory-staleness.mjs — a $0, no-model-call staleness probe for the R&D factory.
//
// Four fail-closed signals, read with the same-repo GITHUB_TOKEN only (signal 4 reads the checkout, no network):
//   1. deploy-drift   HEAD vs the newest github-pages deployment with a success status.
//   2. record-pr-age  open records/* PRs (this repo's own head only) older than 3h.
//   3. lab-run-age    age of lab-kits.yml's newest scheduled success run ("re-run age", not
//                      record freshness -- the daily record itself comes from an upstream
//                      runner this token cannot read).
//   4. lab-record-age  each daily lab's newest counted run, as the lab health page reads it
//                      (labHealth, scripts/lab-health.mjs), older than 24h; that page says Stale after 48h.
//
// Signal 4 says a committed record is old, not why: the upstream run may be missing, or its PR may be
// waiting (signal 2 shows that one). It reads the checked-out site/, not the deployed page (signal 1).
//
// Deliberately narrower than scripts/rnd-factory-health.mjs's own PR tracking: this probe's filter
// and output cover only the records/* prefix below, nothing wider.
//
//   node scripts/factory-staleness.mjs [--out DIR] [--fixture DIR] [--now ISO] [--post]
//
// --now takes a UTC ISO 8601 timestamp only (YYYY-MM-DDTHH:MM:SS[.sss]Z); any other spelling, a
// rolled-over date, a flag with no value, a flag given twice, or an unknown argument is refused with
// exit 2.
// --fixture DIR replaces every network call with the raw API bodies captured under DIR
// (commit-main.json, deployments.json, deployment-statuses.json, publish-runs.json, pulls.json,
// lab-kits-runs.json, and lab-health.json: labHealth's daily entries) and --now fixes the clock, so a
// fixture run is fully deterministic.
// With --post, a RED report is announced on MM_WEBHOOK_URL (renderAlert, not the report); a GREEN one is not. The
// workflow passes it on one tick a day. A missing MM_WEBHOOK_URL refuses (exit 2) rather than
// silently skipping it.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.github.com';
const OWNER = 'odin-labs-ai';
const REPO = 'odin-rnd';

const DEPLOY_DRIFT_MINUTES = 30;
const RECORD_PR_AGE_HOURS = 3;
const LAB_RUN_AGE_HOURS = 26;
// One alert interval: whatever hour a lab last ran, one daily alert tick falls while its run is more
// than 24h and at most 48h old (later when GitHub starts the tick late). A half-hourly tick can also read RED on a healthy morning, until that day's record lands.
export const LAB_RECORD_AGE_HOURS = 24;

// How many github-pages deployments to look back through for one with a success status. A few
// failed or in-progress redeploys in a row must not read as "nothing ever deployed": a failed
// redeploy does not replace the one already live.
const DEPLOYMENT_LOOKBACK = 30;
// The open-PR list is paged; up to this many full pages are read. Page MAX_PR_PAGES + 1 is then
// read only to learn whether the list ended exactly at the cap (empty: complete) or goes on (any
// entry: refused, RED/unreadable) -- never silently cut short, never refused at exactly the cap.
const MAX_PR_PAGES = 10;
// A stalled call must become its own signal's RED/unreadable row, not eat the whole job. Each call
// gets REQUEST_TIMEOUT_MS, and the whole live run gets RUN_BUDGET_MS, so the report is always
// written well inside the workflow's 5-minute timeout.
export const REQUEST_TIMEOUT_MS = 15000;
export const RUN_BUDGET_MS = 150000;

// An identifier the decision compares or filters on must be a well-formed string: an empty, padded or
// blank one would otherwise compare equal to another blank, or fail a filter and silently shrink what
// is counted, instead of failing closed. A sha, a repo name or a state never holds whitespace, a
// control or format character, or a line look-alike (the same class plain() neutralizes below; note
// String.prototype.trim keeps U+0085), so any such character refuses it. A git ref may hold non-ASCII
// characters, but git itself (git check-ref-format on refs/heads/<ref>) forbids ASCII control characters,
// space, DEL and ~ ^ : ? * [ \ anywhere, "..", "@{" and "//", a leading "/", a trailing "/" or ".", a
// path component that starts with "." or ends in ".lock": a ref breaking any of those
// (or an empty one) is not one GitHub can hold, so it refuses it -- for a fork's head too, since no fork
// can name a branch that way. Git does allow a non-ASCII whitespace or format character (U+00A0, U+3000,
// U+FEFF, U+200B), so a ref made only of those, or padded with one at either end, is legal to git yet
// still a blank or padded value: on a head in this repository (the only heads the decision counts) it
// is refused too, never read as "not records/*" and filtered into a GREEN empty queue. A non-ASCII
// letter anywhere (U+00E9, as in a ref spelled records/caf\u00e9) is an ordinary ref, read as written.
const isToken = v => typeof v === 'string' && v !== '' && !Array.from(v).some(ch => isLineLike(ch));
const GIT_REF_FORBIDDEN = /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|^\/|[/.]$|(^|\/)\.|\.lock(\/|$)/;
const isGitRef = v => typeof v === 'string' && v !== '' && !GIT_REF_FORBIDDEN.test(v);
// A git object name: 40 lowercase hex (SHA-1) or 64 (SHA-256), as GitHub writes it. Any other token,
// even a non-blank one such as "?", is not a sha, and two equal junk tokens must never compare as
// "deployed matches head".
const isSha = v => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
// owner/name in the characters GitHub allows in each: exactly one slash, nothing before or after.
const isRepoFullName = v => isToken(v) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v);
// Blank means whitespace, control or format only: a visible symbol such as U+2424 (which plain() also
// neutralizes for markdown) is an ordinary ref character here, never a refusal.
const isBlankChar = ch => /\s|\p{Cc}|\p{Cf}/u.test(ch);
const isUnpaddedRef = v => { const cps = Array.from(v); return cps.length > 0 && !isBlankChar(cps[0]) && !isBlankChar(cps.at(-1)); };
/** Throws unless every entry of a github-pages deployments answer is an object with a positive-integer id
 * and a well-formed sha (isSha), states its environment and names github-pages there (the query asks for
 * that one only: another contradicts it, and an absent one leaves it unshown, so both are refused, as a
 * lab-kits run with no or another conclusion is), and no id repeats ANYWHERE in the answer. Run over the
 * whole list before any
 * statuses read or scan, because both stop at the first success: a check made inside that loop never
 * sees an entry past it (the same id listed again with another sha would go unchecked). */
function checkDeploymentList(deployments) {
  if (!Array.isArray(deployments)) throw new Error('deployments: response is not an array');
  const seen = new Set();
  for (const d of deployments) {
    if (!d || typeof d !== 'object' || !isDeploymentId(d.id) || !isSha(d.sha)) throw new Error('deployments: an entry has no id or sha');
    if (d.environment === undefined) throw new Error(`deployments: id ${d.id} has no environment field`);
    if (d.environment !== 'github-pages') throw new Error(`deployments: id ${d.id} is not a github-pages deployment`);
    if (seen.has(d.id)) throw new Error(`deployments: id ${d.id} is listed twice`);
    seen.add(d.id);
  }
}
// Every state GitHub documents for a deployment status, and `waiting`, which the API also returns for
// this repository's github-pages deployments before they start. Any other value (empty, misspelled, or a
// state added later) cannot be told apart from a success the scan should have stopped at, so it is
// refused (RED/unreadable) rather than treated as "not a success" and skipped to an older deployment.
const DEPLOYMENT_STATES = new Set(['error', 'failure', 'inactive', 'in_progress', 'queued', 'pending', 'waiting', 'success']);
// A deployment id is the API's positive integer; it is also spliced into the statuses URL.
const isDeploymentId = id => Number.isSafeInteger(id) && id > 0;
// GitHub answers owner/repo in canonical case, but names are case-insensitive: compare without case.
const THIS_REPO = `${OWNER}/${REPO}`.toLowerCase();
// A timestamp more than this far AFTER the clock is not a fresh age: it is a skewed or wrong clock (or
// wrong evidence), and a negative age or gap is never over any threshold, so it would read GREEN. The
// allowance covers ordinary clock skew between a committer's machine, GitHub and the runner.
const FUTURE_SKEW_MINUTES = 5;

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
  // The whole list is checked before any id is spliced into a URL (deployDriftSignal repeats the check).
  // A repeated id would let a later statuses read overwrite an earlier, unreadable one, or stand for a
  // second, different sha past the first success that the early stop below never looks at.
  checkDeploymentList(deployments);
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
  // Shape checks on every field the status decision reads (head sha, the deployment list, every listed
  // deployment's id/sha, each scanned deployment's statuses, the publish-run list and each run's head_sha). A malformed answer
  // throws, so buildReport reports it as this signal's own RED/unreadable row -- never a default ([] or
  // "not a success") that could let an older deployment, or a missing publish-run list, stand in for
  // evidence that was not read. headDate is checked through the gap below (anything but a real UTC ISO
  // instant is a non-finite gap). The display-only evidence fields (deployment created_at, the publish
  // run's id and conclusion) are passed through as read, not checked.
  const headSha = commit?.sha;
  if (!isSha(headSha)) throw new Error('commits/main: response has no sha');
  const headDate = commit.commit?.committer?.date; // a missing date is the non-finite gap below
  checkDeploymentList(deployments); // every entry, not only those the scan below reaches
  if (!Array.isArray(publishRuns?.workflow_runs)) throw new Error('publish runs: response has no workflow_runs array');
  for (const r of publishRuns.workflow_runs) {
    if (!r || typeof r !== 'object' || !isSha(r.head_sha)) throw new Error('publish runs: a run has no head_sha');
  }
  // Newest-first: every deployment scanned before the first success must have a readable statuses
  // list (an absent list, or an entry with no state or one outside DEPLOYMENT_STATES, cannot be told
  // apart from a success), and the scan stops at that first success -- the live read fetches nothing
  // past it.
  let deployed = null;
  for (const d of deployments) {
    const statuses = statusesById?.[d.id];
    if (!Array.isArray(statuses)) throw new Error(`deployments/${d.id}/statuses: not read, or not an array`);
    for (const st of statuses) {
      if (!st || typeof st !== 'object' || typeof st.state !== 'string') throw new Error(`deployments/${d.id}/statuses: an entry has no state`);
      if (!DEPLOYMENT_STATES.has(st.state)) throw new Error(`deployments/${d.id}/statuses: an entry has an unrecognized state`);
    }
    if (statuses.some(st => st.state === 'success')) { deployed = d; break; }
  }
  if (!deployed) {
    return { id: 'deploy-drift', status: 'RED', observed: null, threshold: `${DEPLOY_DRIFT_MINUTES}m`,
      evidence: { cause: 'unreadable', reason: 'no github-pages deployment with a success status in the lookback window', headSha, headDate } };
  }
  // Compare the RAW gap against the threshold, before any rounding: rounding first (e.g. 30.4m -> 30)
  // can slide a true positive across the boundary and read it as GREEN.
  const rawGapMinutes = elapsedMs(now, headDate) / 60000;
  // A non-finite gap (a missing/malformed headDate, a headDate past the clock beyond the skew allowance,
  // or main()'s own --now validation somehow bypassed) must fail closed: `NaN > threshold` is false,
  // which would otherwise read as GREEN.
  if (!Number.isFinite(rawGapMinutes)) {
    return { id: 'deploy-drift', status: 'RED', observed: null, threshold: `${DEPLOY_DRIFT_MINUTES}m`,
      evidence: { cause: 'unreadable', reason: 'the gap is not a finite number (a missing, malformed or future head date)', headSha, headDate, now } };
  }
  const gapMinutes = Math.round(rawGapMinutes);
  const same = deployed.sha === headSha;
  const run = publishRuns.workflow_runs.find(r => r.head_sha === headSha) ?? null;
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
 * loop as rnd-factory-health.mjs's openRecordsPRs(); a non-array page, or any open PR past
 * MAX_PR_PAGES full pages (page MAX_PR_PAGES + 1 not empty), is a refused read (RED/unreadable), never
 * a partial list reported as complete. Exactly MAX_PR_PAGES full pages and an empty next page is a
 * complete read. */
async function fetchRecordPRsRaw(ctx) {
  const prs = [];
  for (let page = 1; page <= MAX_PR_PAGES + 1; page++) {
    const json = await get(`/repos/${OWNER}/${REPO}/pulls?state=open&per_page=100&page=${page}`, ctx);
    if (!Array.isArray(json)) throw new Error(`pulls page ${page}: response is not an array`);
    if (page > MAX_PR_PAGES) {
      // Only read to see whether the list ended exactly at the cap.
      if (json.length === 0) return prs;
      break;
    }
    prs.push(...json);
    if (json.length < 100) return prs;
  }
  throw new Error(`pulls: more than ${MAX_PR_PAGES} full pages of open PRs; refusing a partial read`);
}
const fixtureRecordPRsRaw = dir => readFixture(dir, 'pulls.json');

/** A fork PR's head lives in the fork, not this repo, but the API still reports whatever ref name the
 * fork author chose (same hazard rnd-factory-health.mjs's openRecordsPRs() defends against) -- only a
 * records/* head whose own repo is this one is this factory's own automation. Never widened to
 * any other prefix: this probe tracks records/* only.
 *
 * Every entry is shape-checked first, whatever its prefix: an entry with no head object, no well-formed
 * head.ref (isGitRef), or a head.repo that is neither null nor carries a well-formed owner/name full_name throws
 * (RED/unreadable) instead of failing the filter and silently shrinking the queue toward a GREEN
 * "0 open"; a head in this repository whose ref is blank or padded with a whitespace or format
 * character git allows (U+00A0, U+3000, U+FEFF, U+200B) throws the same way. A null
 * head.repo is the API's real shape for a PR whose source repository was deleted: a valid
 * non-match, not an error. */
export function normalizeRecordPRs(raw) {
  if (!Array.isArray(raw)) throw new Error('pulls: response is not an array');
  for (const pr of raw) {
    const head = pr?.head;
    if (!pr || typeof pr !== 'object' || !head || typeof head !== 'object' || !isGitRef(head.ref)
      || (head.repo !== null && (typeof head.repo !== 'object' || !isRepoFullName(head.repo.full_name)))) {
      throw new Error(`pulls: entry${pr?.number !== undefined ? ` #${pr.number}` : ''} has no readable head ref/repo`);
    }
    // A head in this repository is one the filter below may count, so its ref must also not be blank or
    // padded in a way git allows (isUnpaddedRef). A fork's or a deleted source's ref never counts
    // whatever it reads, so an odd one there is left to the filter rather than turning the signal RED.
    if (head.repo?.full_name.toLowerCase() === THIS_REPO && !isUnpaddedRef(head.ref)) {
      throw new Error(`pulls: entry${pr.number !== undefined ? ` #${pr.number}` : ''} has a blank or padded head ref`);
    }
  }
  return raw
    .filter(pr => pr.head.repo?.full_name.toLowerCase() === THIS_REPO && /^records\//.test(pr.head.ref))
    .map(pr => ({ number: pr.number, ref: pr.head.ref, createdAt: pr.created_at }));
}

/** Pure: normalized records/* PRs + now -> the record-pr-age signal. RED if any one PR is older than
 * the threshold; every open PR is still listed (not only the stale ones), so a reader sees the whole
 * queue, not just the part that already tripped. */
export function recordPrAgeSignal(prs, now) {
  // `over` is decided on the RAW age, before rounding to one decimal for display: rounding first
  // (2h59m30s -> 3.0h) can slide a true positive across the boundary and read it as GREEN. A
  // non-finite age (a missing/malformed/future createdAt) must fail closed the same way a read failure
  // does: `NaN > threshold` is false, which would otherwise read as GREEN.
  let unreadable = false;
  const items = prs
    .map(pr => {
      const raw = elapsedMs(now, pr.createdAt) / 3600000;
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

// One shape check for the live answer and the fixture alike: a fixture must not be able to pass a
// shape (e.g. workflow_runs as an object with a "0" key) that the live read refuses.
// The live query asks lab-kits.yml for scheduled successes only. The run must show each of those itself:
// a run that names another workflow, conclusion or event contradicts the query, and one that leaves any
// of them out does not show it answers the query, so both are refused (RED/unreadable), never aged as
// if the run were the last scheduled success.
const LAB_RUN_IDENTITY = [
  ['conclusion', 'success', 'the newest run is not a success'],
  ['event', 'schedule', 'the newest run is not a scheduled run'],
  ['path', '.github/workflows/lab-kits.yml', 'the newest run is not a lab-kits.yml run'],
];
const newestLabRun = json => {
  if (!Array.isArray(json?.workflow_runs)) throw new Error('lab-kits runs: response has no workflow_runs array');
  const run = json.workflow_runs[0] ?? null;
  if (run === null) return null;
  if (typeof run !== 'object') throw new Error('lab-kits runs: the newest run is not an object');
  for (const [field, expected, refusal] of LAB_RUN_IDENTITY) {
    if (run[field] === undefined) throw new Error(`lab-kits runs: the newest run has no ${field} field`);
    if (run[field] !== expected) throw new Error(`lab-kits runs: ${refusal}`);
  }
  return run;
};
async function fetchLabRunRaw(ctx) {
  return newestLabRun(await get(`/repos/${OWNER}/${REPO}/actions/workflows/lab-kits.yml/runs?event=schedule&status=success&per_page=1`, ctx));
}
const fixtureLabRunRaw = dir => newestLabRun(readFixture(dir, 'lab-kits-runs.json'));

/** Pure: {id, created_at} | null (the newest scheduled-success lab-kits.yml run, raw shape) + now -> the
 * lab-run-age signal. null (never a run found) is RED/unreadable, same as a read failure -- fail closed,
 * never read "nothing found yet" as healthy. Labelled "re-run age" on purpose: lab-kits.yml writes no
 * record itself, so this is not a record-freshness signal -- and neither are signals 1 and 2, which
 * only see a record once its PR exists. */
export function labRunAgeSignal(run, now) {
  if (!run) return { id: 'lab-run-age', status: 'RED', observed: null, threshold: `${LAB_RUN_AGE_HOURS}h`,
    evidence: { cause: 'unreadable', reason: 'no scheduled success run of lab-kits.yml found' } };
  // Same reasoning as recordPrAgeSignal: compare the RAW age against the threshold, round only for
  // display, and fail closed on a non-finite age (a missing/malformed/future created_at) instead of letting
  // `NaN > threshold` read as GREEN.
  const rawAgeHours = elapsedMs(now, run.created_at) / 3600000;
  if (!Number.isFinite(rawAgeHours)) {
    return { id: 'lab-run-age', status: 'RED', observed: null, threshold: `${LAB_RUN_AGE_HOURS}h`,
      evidence: { cause: 'unreadable', reason: 'the age is not a finite number (a missing, malformed or future created_at)', runId: run.id, createdAt: run.created_at } };
  }
  const ageHours = Math.round(rawAgeHours * 10) / 10;
  return { id: 'lab-run-age', status: rawAgeHours > LAB_RUN_AGE_HOURS ? 'RED' : 'GREEN',
    observed: `${ageHours}h since lab-kits.yml's last scheduled success (re-run age, not record freshness)`,
    threshold: `${LAB_RUN_AGE_HOURS}h`, evidence: { runId: run.id, createdAt: run.created_at, ageHours } };
}

// Imported here, not at the top of the file: a lab-health module that fails to load is this signal's own
// RED/unreadable row, and the other three still report.
// A replay's entries go through the same completeness check as the live ones.
async function readLabHealth(now, fixtureDir) {
  const { CADENCE, labHealth } = await import('./lab-health.mjs');
  const entries = fixtureDir ? readFixture(fixtureDir, 'lab-health.json') : labHealth(fileURLToPath(new URL('../site', import.meta.url)), { now: new Date(now), required: true });
  return everyDailyLab(entries, CADENCE);
}

/** Pure: the entries as they are, or a throw (RED/unreadable) when a lab that CADENCE calls daily has no daily entry. */
export function everyDailyLab(entries, cadence) {
  const missing = Object.keys(cadence).filter(lab => cadence[lab] === 'daily' && !entries.some(e => e.experiment === lab && e.cadence === 'daily'));
  if (missing.length) throw new Error(`lab health: no daily entry for ${missing.join(', ')}`);
  return entries;
}

/** Pure: labHealth entries + now -> the lab-record-age signal, unreadable labs first, then oldest first
 * (raw age). RED if any daily lab's newest counted run is over the threshold (raw age, as above) or has no
 * finite age; `over` is true only for a measured age. No daily lab at all throws (RED/unreadable). */
export function labRecordAgeSignal(entries, now) {
  const rank = raw => (Number.isFinite(raw) ? raw : Number.MAX_VALUE);
  const labs = entries.filter(e => e.cadence === 'daily').map(e => ({ e, raw: elapsedMs(now, e.latest) / 3600000 }))
    .sort((a, b) => rank(b.raw) - rank(a.raw))
    .map(({ e, raw }) => ({ lab: e.experiment, latest: e.latest, ageHours: Number.isFinite(raw) ? Math.round(raw * 10) / 10 : null, over: raw > LAB_RECORD_AGE_HOURS }));
  if (!labs.length) throw new Error('lab health: no daily lab');
  const evidence = { labs };
  if (labs.some(l => l.ageHours === null)) evidence.cause = 'unreadable';
  return { id: 'lab-record-age', status: labs.some(l => l.over || l.ageHours === null) ? 'RED' : 'GREEN',
    observed: `newest counted run per daily lab: ${labs.map(l => `${l.lab} ${l.ageHours === null ? 'unreadable' : `${l.ageHours}h`}${l.over ? ' (over)' : ''}`).join(', ')}`,
    threshold: `${LAB_RECORD_AGE_HOURS}h`, evidence };
}

// Code can throw any value: undefined, or an object that throws when it is looked at. Whatever happens while the message is read, the signal gets a text.
const reasonOf = thrown => {
  try { const { message } = thrown; if (typeof message === 'string') return message; } catch { /* the text below */ }
  return 'failed without a readable message';
};
const unreadable = (id, threshold, error) => ({ id, status: 'RED', observed: null, threshold, evidence: { cause: 'unreadable', error: reasonOf(error) } });

/** The full report. Each signal's own gather-and-compute step is isolated: a read failure on one
 * signal is reported as that signal's own RED/unreadable row, never a thrown exception that would
 * drop the other signals along with it. */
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

  try {
    signals.push(labRecordAgeSignal(await readLabHealth(now, fixtureDir), now));
  } catch (error) { signals.push(unreadable('lab-record-age', `${LAB_RECORD_AGE_HOURS}h`, error)); }

  return { now, signals, overall: signals.some(s => s.status === 'RED') ? 'RED' : 'GREEN' };
}

// Built from numeric code points only, same defense and same four characters as
// rnd-factory-health.mjs's isLineLike/plain: a git ref is not sanitized by git itself, and these are
// the one Unicode newline look-alike class Mattermost's parser (and a GitHub Step Summary renderer)
// will treat as a real line break before looking for a closing fence.
const LINE_LIKE_CODE_POINTS = new Set([0x2424, 0x2028, 0x2029, 0x0085]);
const isLineLike = ch => LINE_LIKE_CODE_POINTS.has(ch.codePointAt(0)) || /\s|\p{Cc}|\p{Cf}/u.test(ch);
const plain = text => Array.from(String(text), ch => (isLineLike(ch) ? ' ' : ch)).join('').replaceAll('`', "'").trim();

/** The report as a markdown table, safe to drop straight into a GitHub Step Summary (the
 * chat gets renderAlert): every attacker-reachable string (a PR's head ref, a GitHub error message) goes through
 * plain() first, since it renders as markdown and a ref is public-repo, fork-PR-controlled text. */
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

/** The chat alert: fixed words, numbers, and lab names in the form of this repo's lab ids. Nothing that a branch
 * name, an API answer or an error says is in it, so it holds no mention or outside link and its length is bounded.
 * The full report is in the run it links to (`runId`, digits only; anything else links to the workflow). */
export function renderAlert(report, runId) {
  const lines = report.signals.filter(s => s.status === 'RED').map(({ id, evidence }) => {
    if (!Object.hasOwn(ALERT_WORDS, id)) throw new Error('factory-staleness: a signal has no alert text');
    const late = (evidence?.prs ?? evidence?.labs ?? []).filter(x => x.over && x.ageHours !== null); // an unreadable PR counts as over, but has no age
    const unread = evidence?.cause === 'unreadable';
    if (unread && !late.length) return `- ${ALERT_WORDS[id]}: could not be read`;
    if (id === 'record-pr-age') return `- ${ALERT_WORDS[id]}: ${late.length} waiting longer than ${RECORD_PR_AGE_HOURS}h${unread ? '; another one could not be read' : ''}`;
    if (id === 'lab-record-age') return `- ${ALERT_WORDS[id]}: ${late.map(l => `${/^[a-z]{1,20}(-[a-z]{1,20}){0,3}$/.test(l.lab) ? l.lab : 'a lab'} ${l.ageHours}h`).slice(0, 10).join(', ')} since the newest counted run${unread ? '; another lab could not be read' : ''}`;
    return `- ${ALERT_WORDS[id]}: over its limit`;
  });
  const run = /^[0-9]{1,20}$/.test(runId ?? '') ? `runs/${runId}` : 'workflows/factory-staleness.yml';
  return ['\u{1F534} **R&D site: something is late or could not be read**', '', ...lines, '', `Details: https://github.com/${OWNER}/${REPO}/actions/${run}`].join('\n');
}
const ALERT_WORDS = { 'deploy-drift': 'Publishing the site', 'record-pr-age': 'Record PRs', 'lab-run-age': 'The lab kits run', 'lab-record-age': 'Daily labs' };

async function postToMattermost(text) {
  const url = process.env.MM_WEBHOOK_URL;
  let response;
  // A fetch or URL-parse error can quote the webhook URL, whole or in part: its details never reach the log.
  try { response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }); }
  catch { throw new Error('factory-staleness: could not reach the webhook (details withheld: they can contain its URL)'); }
  if (response.status >= 300) throw new Error(`factory-staleness: webhook answered ${response.status}`);
}

const VALUE_FLAGS = { '--out': 'out', '--fixture': 'fixture', '--now': 'now' };

/** argv -> options, or { error } for anything it cannot take as written. A value flag given twice is
 * refused, and so is one with no value (last argument, an empty string, or followed by another flag)
 * rather than read as unset:
 * a bare or empty --fixture would otherwise fall through to the live network, an empty --out to
 * stdout, and a bare --now to the wall clock. */
function parseArgs(argv) {
  const opt = { post: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--post') { opt.post = true; continue; }
    if (Object.hasOwn(VALUE_FLAGS, arg)) {
      const value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('--')) return { error: `${arg} needs a value` };
      // A repeated flag would let a later value silently replace an earlier, refused one.
      if (opt[VALUE_FLAGS[arg]] !== undefined) return { error: `${arg} is given more than once` };
      opt[VALUE_FLAGS[arg]] = value;
      i++;
      continue;
    }
    return { error: `unknown argument: ${arg}` };
  }
  return opt;
}

/** True only for a UTC ISO 8601 timestamp, YYYY-MM-DDTHH:MM:SS[.sss]Z, naming a real instant.
 * Date.parse alone also takes other spellings ("January 1, 2026 00:00:00 GMT") and rolls an
 * impossible date over (2026-02-31 -> 2026-03-03), so the text must match the pattern AND survive a
 * round trip through toISOString() unchanged. Only a real string qualifies: RegExp.exec and Date.parse
 * both coerce their argument, so a JSON value of the wrong type (a one-element array such as
 * ["2026-01-01T00:00:00Z"], or an object with a matching toString) would otherwise pass as its text. */
export function isUtcIsoTimestamp(text) {
  if (typeof text !== 'string') return false;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{3})?Z$/.exec(text);
  if (!m) return false;
  const ms = Date.parse(text);
  return Number.isFinite(ms) && new Date(ms).toISOString() === `${m[1]}${m[2] ?? '.000'}Z`;
}

/** Epoch ms for a UTC ISO 8601 instant, NaN for anything else. Every timestamp a signal computes an age
 * or a gap from (--now, the HEAD commit date, a PR's created_at, a lab run's created_at) goes through
 * this one strict reading, so an impossible evidence date (2026-02-31) is a non-finite age -- the
 * signal's RED/unreadable path -- never silently rolled over into a plausible one. */
function instant(text) {
  return isUtcIsoTimestamp(text) ? Date.parse(text) : NaN;
}

/** Milliseconds from `then` to `now`, both read through instant(); NaN (the signal's RED/unreadable
 * path) when either is not a real UTC ISO instant or `then` lies more than FUTURE_SKEW_MINUTES after
 * `now`. A small negative remainder within the allowance is kept as is: it is never over a threshold. */
function elapsedMs(now, then) {
  const ms = instant(now) - instant(then);
  return ms < -FUTURE_SKEW_MINUTES * 60000 ? NaN : ms;
}

export async function main(argv) {
  const opt = parseArgs(argv);
  if (opt.error) { console.error(`factory-staleness: ${opt.error}`); return 2; }
  if (opt.now !== undefined && !isUtcIsoTimestamp(opt.now)) {
    console.error(`factory-staleness: --now is not a UTC ISO 8601 timestamp (YYYY-MM-DDTHH:MM:SS[.sss]Z): ${opt.now}`);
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
  if (opt.post && report.overall === 'RED') await postToMattermost(renderAlert(report, process.env.GITHUB_RUN_ID));
  return report.overall === 'RED' ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}
