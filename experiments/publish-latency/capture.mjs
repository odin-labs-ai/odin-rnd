// EXP 025 capture: one pull over the window in protocol.json, from the PUBLIC GitHub REST API and a public clone of
// this repository. Not pre-registered (see protocol.json's experiment.note).
//
//   node experiments/publish-latency/capture.mjs --clone <path> [--cache <dir>]
//
//   --clone  a git clone of this repository that has every commit up to the end of the observation period. It is
//            used for one question only: does a deployed commit contain a given merge commit (git merge-base
//            --is-ancestor). No other repository is read.
//   --cache  optional directory of raw API responses. A rerun reads a cached page instead of asking the API again,
//            so a pull that stops at the anonymous rate limit can resume. The cache is not committed.
//
// No token is needed: everything read is public. If GITHUB_TOKEN is set it is sent, only to raise the rate limit, and
// only to https://api.github.com: every URL read, including a next-page link from a response or from the cache, must
// be on that origin, and a redirect is never followed, or the capture stops.
//
// The capture keeps raw rows and classifies nothing; analyse.mjs does every classification from the committed files.
// It fails closed: an API read that cannot be completed or that answers with a redirect, a list that is cut off, a
// clone whose main is older than the end of the observation period, or a merge commit or deployed commit missing from
// the clone stops the capture with a non-zero exit, and nothing is written. Missing evidence is never written down as
// a negative outcome.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = 'odin-labs-ai/odin-rnd';
const API = 'https://api.github.com';

export function argValue(argv, name) {
  const at = argv.indexOf(name);
  if (at < 0) return null;
  const value = argv[at + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`);
  return value;
}

/** The URL of the rel="next" page in a GitHub Link header, or null. */
export function nextLink(link) {
  if (!link) return null;
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (m) return m[1];
  }
  return null;
}

/** Refuses any URL that is not on the GitHub API origin, so a forged or tampered next-page link (from a response or
 *  from the cache) can never send a request, or the token, anywhere else. Returns the URL unchanged. */
export function requireApiUrl(url) {
  let origin;
  try { origin = new URL(url).origin; } catch { origin = null; }
  if (origin !== API) throw new Error(`refusing ${url}: only ${API} is read`);
  return url;
}

/** Half-open [from, to) membership for an ISO timestamp. */
export function within(iso, from, to) {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= from && t < to;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** One GET, the only network read in this capture. A redirect is never followed: following one would send the
 *  request, and the token, to whatever its Location names, past requireApiUrl. Any 3xx response is refused, and the
 *  refusal is final, not retried. A network failure is marked retryable. */
export async function apiGet(url, headers) {
  let res;
  try {
    res = await fetch(url, { headers, redirect: 'manual' });
  } catch (e) {
    throw Object.assign(new Error(`GET ${url}: ${e.message}`), { retryable: true });
  }
  if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
    throw new Error(`GET ${url}: refusing a redirect (HTTP ${res.status}); a redirect is never followed`);
  }
  return res;
}

function makeClient(cacheDir) {
  let requests = 0, cached = 0;
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'odin-rnd-exp025-capture' };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  if (cacheDir) mkdirSync(cacheDir, { recursive: true });

  async function page(url) {
    requireApiUrl(url);
    const file = cacheDir ? join(cacheDir, createHash('sha256').update(url).digest('hex') + '.json') : null;
    if (file && existsSync(file)) { cached++; return JSON.parse(readFileSync(file, 'utf8')); }
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await apiGet(url, headers);
      } catch (e) {
        if (!e.retryable || attempt >= 5) throw e;
        await sleep(5000 * attempt);
        continue;
      }
      requests++;
      const remaining = res.headers.get('x-ratelimit-remaining');
      if ((res.status === 403 || res.status === 429) && remaining === '0') {
        const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
        const wait = Math.max(5000, reset - Date.now() + 5000);
        console.error(`  rate limit reached; waiting ${Math.round(wait / 1000)} s`);
        await sleep(wait);
        attempt = 0;
        continue;
      }
      if (res.status >= 500 && attempt < 5) { await sleep(5000 * attempt); continue; }
      if (res.status !== 200) throw new Error(`GET ${url}: HTTP ${res.status}`);
      const entry = { url, link: res.headers.get('link'), body: await res.json() };
      if (file) writeFileSync(file, JSON.stringify(entry));
      return entry;
    }
  }

  /** Every item of a paginated list. `pick` takes one page's body and returns its items. */
  async function all(url, pick) {
    const items = [];
    for (let next = url; next; ) {
      const { body, link } = await page(next);
      const got = pick(body);
      if (!Array.isArray(got)) throw new Error(`GET ${next}: the page has no item list`);
      items.push(...got);
      const n = nextLink(link);
      next = n === null ? null : requireApiUrl(n);
    }
    return items;
  }

  return { page, all, counts: () => ({ requests, cached }) };
}

function gitContains(clone, ancestor, descendant) {
  try {
    execFileSync('git', ['-C', clone, 'merge-base', '--is-ancestor', ancestor, descendant], { stdio: 'ignore' });
    return true;
  } catch (e) {
    if (e.status === 1) return false;
    throw new Error(`git merge-base --is-ancestor ${ancestor} ${descendant} failed (status ${e.status})`);
  }
}

function gitHasCommit(clone, sha) {
  try {
    execFileSync('git', ['-C', clone, 'cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

async function main(argv) {
  const clone = argValue(argv, '--clone');
  if (!clone) throw new Error('--clone <path to a clone of this repository> is required');
  const cacheDir = argValue(argv, '--cache');
  const protocol = JSON.parse(readFileSync(join(HERE, 'protocol.json'), 'utf8'));
  const FROM = Date.parse(protocol.window.from), TO = Date.parse(protocol.window.to);
  const UNTIL = Date.parse(protocol.window.observeUntil);
  if (![FROM, TO, UNTIL].every(Number.isFinite) || !(FROM < TO && TO <= UNTIL)) throw new Error('protocol.json window is malformed');
  const api = makeClient(cacheDir);
  const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');

  console.error('EXP 025 capture: pull requests…');
  const pulls = await api.all(`${API}/repos/${REPO}/pulls?state=closed&per_page=100&sort=created&direction=asc`, b => b);
  const merged = pulls.filter(p => p.merged_at && within(p.merged_at, FROM, TO)).sort((a, b) => a.number - b.number);
  console.error(`  ${merged.length} merged in the window, of ${pulls.length} closed`);

  console.error('EXP 025 capture: publish.yml runs created in the window…');
  const created = `${iso(FROM)}..${iso(TO)}`;
  const runsUrl = `${API}/repos/${REPO}/actions/workflows/publish.yml/runs?per_page=100&created=${encodeURIComponent(created)}`;
  const runsRaw = await api.all(runsUrl, b => b.workflow_runs);
  const totalCount = (await api.page(runsUrl)).body.total_count;
  const runs = runsRaw.filter(r => within(r.created_at, FROM, TO)).map(r => ({
    // Branch names are not kept: nothing here uses them, and the commit sha identifies the run's code.
    runId: r.id, event: r.event, headSha: r.head_sha,
    createdAt: r.created_at, runStartedAt: r.run_started_at, updatedAt: r.updated_at,
    status: r.status, conclusion: r.conclusion, runAttempt: r.run_attempt,
  })).sort((a, b) => a.runId - b.runId);
  if (new Set(runs.map(r => r.runId)).size !== runs.length) throw new Error('the run list repeats a run id');
  if (runsRaw.length !== totalCount) throw new Error(`the run list returned ${runsRaw.length} runs but reports ${totalCount}`);
  if (runs.some(r => r.status !== 'completed')) throw new Error('a run in the window has not completed');
  console.error(`  ${runs.length} runs`);

  // Every attempt's jobs, for each run whose latest attempt did not succeed or that was run more than once. A run
  // whose single attempt succeeded had no cancelled required job, so it is not read (protocol.json, metric.cancelRate).
  console.error('EXP 025 capture: jobs of every attempt, for runs that did not succeed first time…');
  const runJobs = [];
  for (const r of runs.filter(r => r.conclusion !== 'success' || r.runAttempt > 1)) {
    const jobs = await api.all(`${API}/repos/${REPO}/actions/runs/${r.runId}/jobs?filter=all&per_page=100`, b => b.jobs);
    runJobs.push({
      runId: r.runId,
      jobs: jobs.map(j => ({ jobId: j.id, runAttempt: j.run_attempt, name: j.name, status: j.status, conclusion: j.conclusion, startedAt: j.started_at, completedAt: j.completed_at }))
        .sort((a, b) => a.runAttempt - b.runAttempt || a.jobId - b.jobId),
    });
  }
  console.error(`  ${runJobs.length} runs read`);

  console.error('EXP 025 capture: github-pages deployments and every status of each one created in the period…');
  const deploymentsAll = await api.all(`${API}/repos/${REPO}/deployments?environment=github-pages&per_page=100`, b => b);
  const deployments = [];
  for (const d of deploymentsAll.filter(d => within(d.created_at, FROM, UNTIL)).sort((a, b) => a.id - b.id)) {
    const statuses = await api.all(`${API}/repos/${REPO}/deployments/${d.id}/statuses?per_page=100`, b => b);
    deployments.push({
      deploymentId: d.id, sha: d.sha, ref: d.ref, createdAt: d.created_at,
      statuses: statuses.map(s => ({ statusId: s.id, state: s.state, createdAt: s.created_at, logUrl: s.log_url ?? null }))
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.statusId - b.statusId),
    });
  }
  console.error(`  ${deployments.length} deployments`);

  // Containment: which deployed commits contain each merge commit. Every commit asked about must be in the clone.
  console.error('EXP 025 capture: commit containment from the clone…');
  const mainHead = execFileSync('git', ['-C', clone, 'rev-parse', 'origin/main'], { encoding: 'utf8' }).trim();
  const mainHeadTime = Date.parse(execFileSync('git', ['-C', clone, 'log', '-1', '--format=%cI', mainHead], { encoding: 'utf8' }).trim());
  if (!(mainHeadTime >= UNTIL)) throw new Error(`the clone's origin/main (${mainHead}) is older than observeUntil; fetch it first`);
  for (const d of deployments) {
    if (!d.sha || !gitHasCommit(clone, d.sha)) throw new Error(`deployed commit ${d.sha} is not in the clone; fetch it first`);
  }
  const rows = merged.map(p => {
    const sha = p.merge_commit_sha;
    if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error(`PR ${p.number} has no merge commit sha`);
    // A merge commit missing from the clone is unknown, not 'not on main': the capture stops instead.
    if (!gitHasCommit(clone, sha)) throw new Error(`merge commit ${sha} of PR ${p.number} is not in the clone; fetch it first`);
    return {
      prNumber: p.number,
      mergedAt: p.merged_at,
      baseRef: p.base.ref,
      mergeSha: sha,
      inClone: true,
      onMain: gitContains(clone, sha, mainHead),
      containedBy: deployments.filter(d => gitContains(clone, sha, d.sha)).map(d => d.deploymentId),
    };
  });

  const out = join(HERE, 'capture');
  mkdirSync(out, { recursive: true });
  const write = (name, value) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + '\n');
  write('merges.json', rows);
  write('runs.json', runs);
  write('run-jobs.json', runJobs);
  write('deployments.json', deployments);
  write('capture-meta.json', {
    window: protocol.window,
    repository: REPO,
    capturedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    cloneMainHead: mainHead,
    pullRequestsRead: pulls.length,
    deploymentsListed: deploymentsAll.length,
    runsReportedByApi: totalCount,
  });
  const { requests, cached } = api.counts();
  console.error(`EXP 025 capture: wrote ${rows.length} merges, ${runs.length} runs, ${runJobs.length} run job lists, ${deployments.length} deployments (${requests} API requests, ${cached} from cache)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch(e => { console.error(`EXP 025 capture FAILED: ${e.message}`); process.exit(1); });
}
