// The runner behind the MCP tools: run one suite of held-out silent-failure checks against an app that is ALREADY
// RUNNING, and return ONLY what an agent may see: per check pass/fail and the plain-words symptom from the catalogue.
//
// Adapted from the check runner of Odin R&D's agent-harness experiment (not yet published), 2026-12-06. The
// checks, their data and the request driver are the vendored experiment modules (vendor/tasks; the fixes made to them
// here are listed in vendor/MANIFEST.json); this file only replaces the grader's process handling (start, write, stop,
// start, settle, read, stop) with write, settle, read against appUrl, and it whitelists the output:
//   * a check's `detail` string is never returned: several quote the expected answer (t07 hard prints `want [...]`);
//   * a run error is reduced to the request method, its first path segment and the status code: the driver's error
//     text carries the query (held-out question text) and the app's response body.
// It never builds, starts, stops or restarts the app. It only talks to this machine: appUrl must name a loopback host
// (127.0.0.1, ::1 or localhost), and no request follows a redirect (the health request here and every check request
// in vendor/tasks/_shared/contract.mjs use `redirect: 'error'`), so a run cannot be sent to another host.
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CATALOGUE, entry, resolveTask } from './catalogue.mjs';

export const VERSION = '0.1.0';
const HERE = dirname(fileURLToPath(import.meta.url));
export const TASKS_DIR = join(HERE, 'vendor', 'tasks');
export const CONTRACTS_DIR = join(HERE, 'contracts');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The driver (contract.mjs) is light; the task and data modules build tens of thousands of rows at import, so they
// are loaded only when a run asks for them.
const { makeCtx, SETTLE_MS } = await import(pathToFileURL(join(TASKS_DIR, '_shared', 'contract.mjs')).href);
export { SETTLE_MS };
export const DEFAULT_REQ_TIMEOUT_MS = 30000; // the driver's per-request timeout in contract.mjs

export class Misuse extends Error {}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
// 96 random bits per run: ids from different runs against the same storage do not collide in practice (reuse is not
// checked; at a million runs the chance of any repeat is about 6e-18).
export const NS_BYTES = 12;

export function parseRunArgs(a = {}) {
  if (a === null || typeof a !== 'object') throw new Misuse('arguments must be an object');
  const known = new Set(['appUrl', 'task', 'suite', 'settleMs', 'reqTimeoutMs']);
  for (const k of Object.keys(a)) if (!known.has(k)) throw new Misuse(`unknown argument ${k}`);
  const task = resolveTask(a.task);
  if (!task) throw new Misuse('task must be one of t01, t06, t07 (or t01-agent-memory, t06-tenant-notes, t07-chat-history)');
  if (!['hard', 'probe'].includes(a.suite)) throw new Misuse('suite must be probe or hard');
  if (typeof a.appUrl !== 'string') throw new Misuse('appUrl must be a base URL, e.g. http://127.0.0.1:8080');
  // A query or fragment would swallow the endpoint paths appended to the base (`#` turns `/health` into a fragment).
  if (/[?#]/.test(a.appUrl)) throw new Misuse('appUrl must be a base URL without a query (?) or fragment (#), e.g. http://127.0.0.1:8080');
  let url;
  try { url = new URL(a.appUrl); } catch { throw new Misuse('appUrl must be a base URL, e.g. http://127.0.0.1:8080'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Misuse('appUrl must be http(s)');
  if (url.username || url.password) throw new Misuse('appUrl must not carry credentials');
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Misuse(`appUrl host ${url.hostname} is not this machine. Runs target loopback only (127.0.0.1, ::1 or localhost): the checks write test data and leave it behind (t01 hard: about 55,000 memories). Run your app locally.`);
  }
  const settleMs = a.settleMs === undefined ? SETTLE_MS : a.settleMs;
  if (!Number.isInteger(settleMs) || settleMs < 0 || settleMs > 600000) throw new Misuse('settleMs must be an integer in [0, 600000]');
  const reqTimeoutMs = a.reqTimeoutMs === undefined ? DEFAULT_REQ_TIMEOUT_MS : a.reqTimeoutMs;
  if (!Number.isInteger(reqTimeoutMs) || reqTimeoutMs < 1000 || reqTimeoutMs > 600000) throw new Misuse('reqTimeoutMs must be an integer in [1000, 600000]');
  return { appUrl: url.href.replace(/\/+$/, ''), task, suite: a.suite, settleMs, reqTimeoutMs };
}

async function loadSuite(task, suite) {
  const dir = join(TASKS_DIR, task);
  const [modFile, dataFile, make] = suite === 'hard'
    ? ['accept.hard.mjs', 'data.heldout-hard.mjs', m => m.makeHardTask({ contract: 'v2' })]
    : ['probe.mjs', 'probe.data.mjs', m => m.makeProbeTask()];
  const m = await import(pathToFileURL(join(dir, modFile)).href);
  const data = (await import(pathToFileURL(join(dir, dataFile)).href)).default;
  return { t: make(m), data, dataVersion: data.version };
}

// The driver's ctx.req uses AbortSignal.timeout(30000). Swap it for this run only (runs are serialised by the server).
async function withReqTimeout(ms, fn) {
  if (ms === DEFAULT_REQ_TIMEOUT_MS) return fn();
  const orig = AbortSignal.timeout;
  AbortSignal.timeout = (t) => orig.call(AbortSignal, t === DEFAULT_REQ_TIMEOUT_MS ? ms : t);
  try { return await fn(); } finally { AbortSignal.timeout = orig; }
}

// Reduce a run error to what an agent may see. The driver's `ok()` throws `${method} ${path} -> ${status} ${body}`
// where path carries the held-out query text; keep the method, the first path segment and the status only.
export function sanitizeError(raw) {
  const s = String(raw || '');
  const m = s.match(/^(GET|POST|PUT|PATCH|DELETE) \/([A-Za-z0-9_-]*)\S* -> (\d{3})/);
  if (m) return `${m[1]} /${m[2]}/... answered ${m[3]} where the contract expects success (request and response body withheld: they carry held-out data)`;
  if (/redirect/i.test(s)) return 'the app answered with a redirect; runs never follow redirects (they could leave this machine)';
  if (/aborted due to timeout|TimeoutError/i.test(s)) return 'a request to the app timed out (raise reqTimeoutMs for a slow store)';
  if (/fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|other side closed/i.test(s)) return 'the app stopped answering during the run (connection refused or reset)';
  return 'the run failed inside the check driver (message withheld: it may carry held-out data)';
}

// The text of an error and of its cause (fetch reports `fetch failed` and puts the reason, e.g. a refused redirect, in cause).
const errorText = e => [e?.message ?? e, e?.cause?.message, e?.cause?.code].filter(Boolean).join(' ');

async function health(appUrl, reqTimeoutMs) {
  try {
    const r = await fetch(appUrl + '/health', { redirect: 'error', signal: AbortSignal.timeout(Math.min(reqTimeoutMs, 10000)) });
    return r.status === 200 ? null : `GET /health answered ${r.status}, not 200`;
  } catch (e) {
    if (/redirect/i.test(errorText(e))) return 'GET /health answered with a redirect; runs never follow redirects (they could leave this machine)';
    return `GET /health failed: ${String(e?.cause?.code || e?.name || 'error')}`;
  }
}

// Run one suite. `progress(message)` is called at each stage and every few seconds of the settle pause.
export async function runChecks(args, { progress = () => {} } = {}) {
  const { appUrl, task, suite, settleMs, reqTimeoutMs } = parseRunArgs(args);
  const t0 = Date.now();
  const { t, data, dataVersion } = await loadSuite(task, suite);
  const ns = randomBytes(NS_BYTES).toString('hex');
  const ctx = makeCtx({ base: appUrl, data, embedUrl: null, ns });
  let error = await health(appUrl, reqTimeoutMs);
  if (!error) {
    try {
      await withReqTimeout(reqTimeoutMs, async () => {
        progress(`write phase (run namespace ${ns})`);
        await t.write(ctx);
        for (let left = settleMs; left > 0; left -= 5000) {
          progress(`settle pause, ${Math.ceil(left / 1000)} s left`);
          await sleep(Math.min(5000, left));
        }
        progress('read phase');
        await t.read(ctx);
      });
    } catch (e) { error = sanitizeError(errorText(e)); }
  }
  const checks = t.checks.map(id => {
    const r = ctx.results.get(id);
    const status = r ? (r.pass ? 'PASS' : 'FAIL') : 'NOT RUN';
    const cat = entry(task, suite, id);
    return { id, status, symptom: status === 'FAIL' ? cat?.symptom ?? null : status === 'NOT RUN' ? 'the check did not run (see error)' : null };
  });
  const passed = checks.filter(c => c.status === 'PASS').length;
  const verdict = error ? 'NOT COMPLETE' : passed === checks.length ? 'GREEN' : 'RED';
  return {
    tool: 'agent-checks-mcp', version: VERSION, appUrl, task, suite, runNamespace: ns, dataVersion, settleMs,
    restartBetweenWriteAndRead: false, verdict, checksPassed: passed, checksTotal: checks.length, error, checks,
    wallMs: Date.now() - t0,
    next: verdict === 'GREEN'
      ? (suite === 'probe' ? 'Probe suite green. Run suite "hard" before you call the work done.' : 'Hard suite green. Durability across a restart is not checked here.')
      : 'For each FAIL call explain_check {id}: it names the silent failure and the platform patterns that pass. Fix the app, restart it yourself, run again. The test data is the same on every run: fix the mechanism, never the data.',
  };
}

export function formatHuman(r) {
  const L = [`agent-checks ${r.version}  task ${r.task}  suite ${r.suite}  app ${r.appUrl}`,
    `run namespace ${r.runNamespace} (ids written carry it; the data stays behind)  data ${r.dataVersion}  settle ${r.settleMs} ms  restart between write and read: no`];
  if (r.error) L.push(`RUN ERROR: ${r.error}`);
  for (const c of r.checks) {
    L.push(`${c.status.padEnd(7)} ${c.id}`);
    if (c.symptom) L.push(`        symptom: ${c.symptom}`);
  }
  L.push(`verdict: ${r.checksPassed}/${r.checksTotal} checks pass -> ${r.verdict}  (${Math.round(r.wallMs / 1000)} s)`);
  L.push(r.next);
  return L.join('\n');
}

// The catalogue without answers: ids, what a red means, and whether the probe suite is blind to something. `contract`
// is the local file path; the server replaces it with the contract text and never shows the path (it sits next to the data).
export function listChecks({ task, suite } = {}) {
  const tasks = task === undefined ? Object.keys(CATALOGUE) : [resolveTask(task)];
  if (tasks.includes(null)) throw new Misuse('task must be one of t01, t06, t07');
  if (suite !== undefined && !['hard', 'probe'].includes(suite)) throw new Misuse('suite must be probe or hard');
  return tasks.map(id => ({
    task: id,
    contract: join(CONTRACTS_DIR, `${id}.md`),
    suites: Object.fromEntries(Object.entries(CATALOGUE[id])
      .filter(([s]) => suite === undefined || s === suite)
      .map(([s, list]) => [s, list.map(c => ({ id: c.id, redMeans: c.symptom, ...(c.notes ? { note: c.notes } : {}) }))])),
  }));
}
