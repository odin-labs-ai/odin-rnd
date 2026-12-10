// The runner behind the MCP tools: run one suite of held-out silent-failure checks against an app that is ALREADY
// RUNNING, and return ONLY what an agent may see: per check pass/fail and the plain-words symptom from the catalogue.
//
// Adapted from the check runner of Odin R&D's agent-harness experiment (not yet published), 2026-12-06. The
// checks, their data and the request driver are the vendored experiment modules (vendor/tasks; the fixes made to them
// here are listed in vendor/MANIFEST.json); this file only replaces the grader's process handling (start, write, stop,
// start, settle, read, stop) with write, settle, read against appUrl, and it whitelists the output:
//   * a check's `detail` string is never returned: it describes what the grader saw, and a symptom from the catalogue
//     is returned instead;
//   * a run error is reduced to the request method, its first path segment and the status code: the driver's error
//     text carries the query (held-out question text) and the app's response body.
// It never builds, starts, stops or restarts the app, so restart durability is not checked. The connection it makes
// goes to this machine only: appUrl must name a loopback address as written (the literal text 127.0.0.1 or [::1]; no
// host name, localhost included, no other spelling the URL parser would turn into one, and the host is never
// rewritten), and no request follows a redirect (the health request here and every check request in
// vendor/tasks/_shared/contract.mjs use `redirect: 'error'`). That bounds the runner's own connection only: what the
// app at that address does with a request (a local proxy that forwards it, a remote database) is outside it.
// Node's environment proxy (NODE_USE_ENV_PROXY or --use-env-proxy) would make fetch hand even a numeric loopback
// request to a proxy, so a run refuses to start while it is switched on, whether or not a proxy variable is set (see
// envProxyApplies).
// A cancelled run (the MCP request's abort signal) dispatches no new request; the requests in flight settle first
// (answered, failed or timed out on this side: a write that timed out may still be committed by the app).
// A request that fails without a usable answer (refused, reset, timed out, redirected) in the write or the read phase
// makes the run NOT COMPLETE, and no new request is dispatched after it; it is never graded as a failed check. After
// a cancel or such a failure, the checks that had not finished are NOT RUN, never FAIL.
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CATALOGUE, entry, FIXTURE_ORDER_CHECKS, resolveTask } from './catalogue.mjs';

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

// Loopback addresses only, never a name: a name (even localhost) would reach the app as the Host header, where a local
// reverse proxy can route by it. The URL parser writes the IPv6 loopback as [::1].
const LOCAL_HOSTS = new Set(['127.0.0.1', '[::1]']);
const LITERAL_LOCAL = /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d*)?(?:\/|$)/i;
// 96 random bits per run: ids from different runs against the same storage do not collide in practice (reuse is not
// checked; at a million runs the chance of any repeat is about 6e-18).
export const NS_BYTES = 12;

// The argument object of a tool call: a plain object whose own keys are all in `known` (an unknown key, such as a typo
// of a known one, is refused by name; the name is the caller's own key, never a value).
export function checkArgObject(a, known) {
  if (a === null || typeof a !== 'object' || Array.isArray(a)) throw new Misuse('arguments must be an object');
  for (const k of Object.keys(a)) if (!known.includes(k)) throw new Misuse(`unknown argument ${k}`);
  return a;
}

// A whole-number argument: a JSON number that is an integer in [min, max]. A string (blank or not), null, a fraction
// or an out-of-range value is refused; absent means the default. Never Number(): Number('') and Number(' ') are 0.
function intArg(v, name, min, max, dflt) {
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Misuse(`${name} must be an integer in [${min}, ${max}]`);
  return v;
}

export function parseRunArgs(a = {}) {
  checkArgObject(a, ['appUrl', 'task', 'suite', 'settleMs', 'reqTimeoutMs']);
  const task = resolveTask(a.task);
  if (!task) throw new Misuse('task must be one of t01, t06, t07 (or t01-agent-memory, t06-tenant-notes, t07-chat-history)');
  if (!['hard', 'probe'].includes(a.suite)) throw new Misuse('suite must be probe or hard');
  if (typeof a.appUrl !== 'string') throw new Misuse('appUrl must be a base URL, e.g. http://127.0.0.1:8080');
  // The URL parser trims surrounding spaces and drops tabs and newlines inside: refuse them instead of guessing.
  if (/[\s\u0000-\u001f\u007f]/.test(a.appUrl)) throw new Misuse('appUrl must be a base URL without spaces or control characters, e.g. http://127.0.0.1:8080');
  // A query or fragment would swallow the endpoint paths appended to the base (`#` turns `/health` into a fragment).
  if (/[?#]/.test(a.appUrl)) throw new Misuse('appUrl must be a base URL without a query (?) or fragment (#), e.g. http://127.0.0.1:8080');
  let url;
  try { url = new URL(a.appUrl); } catch { throw new Misuse('appUrl must be a base URL, e.g. http://127.0.0.1:8080'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Misuse('appUrl must be http(s)');
  if (url.username || url.password) throw new Misuse('appUrl must not carry credentials');
  // The host as written, too: the parser normalizes other spellings of loopback (127.1, 0x7f.1, 2130706433, a
  // trailing dot, http:127.0.0.1 without the slashes) to 127.0.0.1. Only the literal text is accepted.
  if (!LOCAL_HOSTS.has(url.hostname) || !LITERAL_LOCAL.test(a.appUrl)) {
    throw new Misuse('appUrl host is not this machine\'s loopback address. Give 127.0.0.1 or [::1]; no host name is accepted, not even this machine\'s own name (a name reaches the app as the Host header, and a local proxy can route by it to another site). The checks write test data and leave it behind (t01 hard: about 55,000 memories). Run your app locally.');
  }
  const settleMs = intArg(a.settleMs, 'settleMs', 0, 600000, SETTLE_MS);
  const reqTimeoutMs = intArg(a.reqTimeoutMs, 'reqTimeoutMs', 1000, 600000, DEFAULT_REQ_TIMEOUT_MS);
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

// True when Node's environment proxy may be switched on for this process: NODE_USE_ENV_PROXY present with any value
// (the empty string and 0 included), or the
// text `use-env-proxy` anywhere on the command line or in NODE_OPTIONS once every quote and backslash is removed and
// every `_` read as `-` (Node accepts the option quoted, even partly: `--use-"env"-proxy`, and with `_` for `-`; no
// option parsing is attempted). Whether a proxy variable is set is not read: the switch alone refuses. Measured on
// Node 22.22: with it on and HTTP_PROXY set, fetch to http://127.0.0.1:<port> opens a CONNECT tunnel through the proxy.
// A Node configuration file can carry the same option without it showing on the command line or in the environment,
// so a server started with any config-file option (`--experimental-config-file[=...]`,
// `--experimental-default-config-file`, also spelled with `_`; Node 22.22 refuses both in NODE_OPTIONS, which is read
// the same way all the same) is refused too: the effective setting is not established from the file.
export function envProxyApplies(env = process.env, execArgv = process.execArgv) {
  const norm = s => s.replace(/["'\\]/g, '').replaceAll('_', '-');
  const named = s => { const n = norm(s); return n.includes('use-env-proxy') || n.includes('config-file'); };
  return env.NODE_USE_ENV_PROXY !== undefined || execArgv.some(named) || named(env.NODE_OPTIONS || '');
}
// Constant: it names the settings, never their values.
export const ENV_PROXY_REFUSED = 'run refused: Node\'s environment proxy is switched on for this server process, or may be (NODE_USE_ENV_PROXY, --use-env-proxy, or a Node config-file option such as --experimental-config-file / --experimental-default-config-file, whose file can switch it on), so fetch could send the run to a proxy instead of your app on this machine. Start the server without NODE_USE_ENV_PROXY, --use-env-proxy and any config-file option, and run again. No request was sent.';

export class Cancelled extends Error {}
const CANCELLED = 'the run was cancelled: no request was sent after the cancel, the requests in flight settled (a write that timed out may still be committed by the app)';
const sleepUnlessAborted = (ms, signal) => new Promise(r => {
  if (signal?.aborted) return r();
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); r(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

// Run one suite. `progress(message)` is called at each stage and every few seconds of the settle pause. `signal`
// (the MCP request's abort signal) cancels the run: from then on the request helper throws before it dispatches, the
// requests already in flight are awaited (the vendored parallel() drains), and only then does runChecks return.
// `env` and `execArgv` are this process's own unless a test injects them (the proxy check reads them).
export async function runChecks(args, { progress = () => {}, signal, env = process.env, execArgv = process.execArgv } = {}) {
  const { appUrl, task, suite, settleMs, reqTimeoutMs } = parseRunArgs(args);
  if (envProxyApplies(env, execArgv)) throw new Misuse(ENV_PROXY_REFUSED);
  const t0 = Date.now();
  const { t, data, dataVersion } = await loadSuite(task, suite);
  const ns = randomBytes(NS_BYTES).toString('hex');
  const ctx = makeCtx({ base: appUrl, data, embedUrl: null, ns });
  const dispatch = ctx.req;
  // The driver's request throws only when no answer arrived (connection refused or reset, a timeout, a redirect).
  // ctx.check records any throw as a failed check. So the first such throw, or the cancel itself (the moment the
  // abort signal fires, even with no request asked for after it), stops the run: `stopped` keeps the run error, the
  // checks finished by then are kept, the others (including one whose request was in flight and answers later) are
  // reported NOT RUN, and every later request throws before it is dispatched (a grader that catches the throw and
  // moves on to the next check sends nothing). The requests already in flight are awaited by the vendored drivers.
  let stopped = null, finishedBefore = null;
  const stop = reason => { if (!stopped) { stopped = reason; finishedBefore = new Set(ctx.results.keys()); } };
  const onAbort = () => stop(CANCELLED);
  signal?.addEventListener('abort', onAbort, { once: true });
  ctx.req = async (...a) => {
    if (signal?.aborted) stop(CANCELLED);
    if (stopped) throw new Cancelled(stopped);
    try { return await dispatch(...a); } catch (e) {
      stop(sanitizeError(errorText(e)));
      throw e;
    }
  };
  let error = signal?.aborted ? CANCELLED : await health(appUrl, reqTimeoutMs);
  if (!error) {
    try {
      await withReqTimeout(reqTimeoutMs, async () => {
        progress(`write phase (run namespace ${ns})`);
        await t.write(ctx);
        for (let left = settleMs; left > 0 && !signal?.aborted; left -= 5000) {
          progress(`settle pause, ${Math.ceil(left / 1000)} s left`);
          await sleepUnlessAborted(Math.min(5000, left), signal);
        }
        if (signal?.aborted) throw new Cancelled(CANCELLED);
        progress('read phase');
        await t.read(ctx);
      });
    } catch (e) { error = stopped ?? (e instanceof Cancelled ? CANCELLED : sanitizeError(errorText(e))); }
  }
  // The run is over: a cancel from here on changes nothing.
  signal?.removeEventListener('abort', onAbort);
  // A read that got no answer, or a cancel, is a failed run, never a failed check.
  if (!error && stopped) error = stopped;
  if (!error && signal?.aborted) error = CANCELLED;
  const checks = t.checks.map(id => {
    const r = stopped && !finishedBefore.has(id) ? undefined : ctx.results.get(id);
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
    `run namespace ${r.runNamespace} (owner, tenant, user and other ids the checks choose carry it, not the ids your app assigns; the data stays behind)  data ${r.dataVersion}  settle ${r.settleMs} ms  restart between write and read: no`];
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
export function listChecks(args = {}) {
  const { task, suite } = checkArgObject(args, ['task', 'suite']);
  const tasks = task === undefined ? Object.keys(CATALOGUE) : [resolveTask(task)];
  if (tasks.includes(null)) throw new Misuse('task must be one of t01, t06, t07');
  if (suite !== undefined && !['hard', 'probe'].includes(suite)) throw new Misuse('suite must be probe or hard');
  return tasks.map(id => ({
    task: id,
    contract: join(CONTRACTS_DIR, `${id}.md`),
    suites: Object.fromEntries(Object.entries(CATALOGUE[id])
      .filter(([s]) => suite === undefined || s === suite)
      .map(([s, list]) => [s, list.map(c => ({ id: c.id, redMeans: c.symptom, dependsOnFixtureEmbedderOrder: FIXTURE_ORDER_CHECKS.includes(c.id), ...(c.notes ? { note: c.notes } : {}) }))])),
  }));
}
