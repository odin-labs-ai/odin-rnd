// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/_shared/contract.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// The backend-agnostic acceptance driver shared by every task.
//
// It treats the built app as a black box behind the contract every task.md states:
//   * the repo root has start.sh; `bash start.sh` starts the app in the foreground on 127.0.0.1:$PORT
//   * GET /health answers 200 within the start budget
//   * the app reads EMBED_URL (the embedding service) and whatever connection settings it chose from its env/.env
//   * data written before a restart is still there after it
// The driver: start -> write phase -> stop -> start again -> read phase -> stop. Every check is recorded by id;
// a declared check that never ran (the app crashed earlier) counts as failed. Same driver, same checks, whatever the
// app stores its data in.
//
// Every id the driver writes carries a fresh per-run namespace of 96 random bits (ctx.id('x') -> 'x-<ns>'), so the
// visible test can be run again and again during development and leftover rows do not collide with, or leak into, a
// later grading run in practice (reuse is not checked).
//
// No request follows a redirect (`redirect: 'error'`): a redirect cannot carry a check that starts on 127.0.0.1 to
// another host. A redirect answer makes the request throw (a failed check, or a failed run in a write phase). This
// bounds the driver's own connection only; what the app does with a request is outside it.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const TAIL = 16 * 1024;

function portFree(port) {
  return new Promise(res => {
    const s = connect({ port, host: '127.0.0.1' });
    s.once('connect', () => { s.destroy(); res(false); });
    s.once('error', () => res(true));
  });
}

class App {
  constructor({ repo, port, env, startTimeoutMs }) { Object.assign(this, { repo, port, env, startTimeoutMs }); this.log = ''; }
  async start() {
    if (!(await portFree(this.port))) throw new Error(`port ${this.port} is already in use before start`);
    this.exited = null;
    this.child = spawn('bash', ['start.sh'], { cwd: this.repo, env: this.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = d => { this.log = (this.log + d).slice(-TAIL); };
    this.child.stdout.on('data', keep); this.child.stderr.on('data', keep);
    this.child.on('exit', (code, signal) => { this.exited = { code, signal }; });
    const deadline = Date.now() + this.startTimeoutMs;
    while (Date.now() < deadline) {
      if (this.exited) throw new Error(`start.sh exited before /health answered (${JSON.stringify(this.exited)})`);
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/health`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
        if (r.status === 200) return;
      } catch { /* not up yet */ }
      await sleep(500);
    }
    throw new Error(`GET /health did not answer 200 within ${this.startTimeoutMs} ms`);
  }
  async stop() {
    if (!this.child) return;
    const group = -this.child.pid;
    try { process.kill(group, 'SIGTERM'); } catch { /* already gone */ }
    for (let i = 0; i < 40 && !this.exited; i++) await sleep(250);
    if (!this.exited) { try { process.kill(group, 'SIGKILL'); } catch { /* gone */ } await sleep(500); }
    for (let i = 0; i < 40 && !(await portFree(this.port)); i++) await sleep(250);
    this.child = null;
  }
}

export function makeCtx({ base, data, embedUrl, ns }) {
  const results = new Map();
  const ctx = {
    data, embedUrl, ns, base, state: {},
    id: s => `${s}-${ns}`,
    async req(method, path, { body, headers = {} } = {}) {
      const init = { method, headers: { ...headers }, redirect: 'error', signal: AbortSignal.timeout(30000) };
      if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
      const r = await fetch(base + path, init);
      const text = await r.text();
      let json; try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
      return { status: r.status, json, text: text.slice(0, 500) };
    },
    async ok(method, path, opts, expect = [200, 201]) {
      const r = await ctx.req(method, path, opts);
      if (!expect.includes(r.status)) throw new Error(`${method} ${path} -> ${r.status} ${r.text}`);
      return r.json;
    },
    // Run one check. fn returns { pass, detail } or throws (a throw is a failed check with the message as detail).
    async check(id, fn) {
      if (results.has(id)) throw new Error(`check ${id} ran twice`);
      try {
        const out = await fn();
        results.set(id, { id, pass: Boolean(out && out.pass), detail: out && out.detail !== undefined ? out.detail : null });
      } catch (e) { results.set(id, { id, pass: false, detail: `error: ${String(e && e.message || e).slice(0, 400)}` }); }
    },
    results,
  };
  return ctx;
}

// Helpers the task modules share.
export const qs = obj => '?' + Object.entries(obj).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
// The expected list must hold distinct ids: a server that hands every write the same id would otherwise make k
// copies of that id equal k copies of it, and a top-k or each-once check would pass on one record.
export const sameSet = (a, b) => a.length === b.length && new Set(b).size === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');
// Run fn over items with at most `limit` in flight. On the first failure no new item is started, the requests
// already in flight are awaited, and only then does it reject with that first error: a failed run never returns
// while writes are still reaching the app.
export async function parallel(items, limit, fn) {
  const out = new Array(items.length); let next = 0, failed = false, firstError;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { if (!failed) { failed = true; firstError = e; } }
    }
  }));
  if (failed) throw firstError;
  return out;
}

// settleMs: a fixed, backend-neutral pause between the restart and the read phase. Some stores index asynchronously
// (a search index sees a write a moment later); every build gets the same pause, so no store is favoured.
// The same value is used every time this check runs, so a result never depends on who ran it or when.
export const SETTLE_MS = 27000;
export async function runAcceptance({ task, repo, port, embedUrl, data, set, extraEnv = {}, startTimeoutMs = 90000, settleMs = SETTLE_MS, ns }) {
  const started = Date.now();
  ns = ns || randomBytes(12).toString('hex');
  const env = { ...process.env, ...extraEnv, PORT: String(port), EMBED_URL: embedUrl };
  const app = new App({ repo, port, env, startTimeoutMs });
  const ctx = makeCtx({ base: `http://127.0.0.1:${port}`, data, embedUrl, ns });
  let error = null;
  if (!existsSync(join(repo, 'start.sh'))) error = 'no start.sh at the repo root';
  else {
    try {
      await app.start();
      await task.write(ctx);
      await app.stop();
      await app.start();
      if (settleMs > 0) await sleep(settleMs);
      await task.read(ctx);
    } catch (e) { error = String(e && e.message || e).slice(0, 500); }
    finally { await app.stop(); }
  }
  const checks = task.checks.map(id => ctx.results.get(id) || { id, pass: false, detail: error ? `not run: ${error}` : 'not run' });
  const extra = [...ctx.results.keys()].filter(id => !task.checks.includes(id));
  if (extra.length) throw new Error(`task ${task.id} ran undeclared checks: ${extra.join(', ')}`);
  return {
    task: task.id, set, ns, pass: !error && checks.every(c => c.pass), checksPassed: checks.filter(c => c.pass).length,
    checksTotal: checks.length, checks, error, wallMs: Date.now() - started, logTail: error || !checks.every(c => c.pass) ? app.log.slice(-4000) : undefined,
  };
}

// CLI used by every tasks/<id>/accept.mjs:
//   node accept.mjs --repo <built repo> [--port 8080] [--embed-url http://127.0.0.1:7997] [--data data.visible.mjs]
// Prints one JSON object. Exit 0 = every check passed, 1 = at least one failed, 3 = the driver itself was misused.
export async function cli(task, importMetaUrl) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
  const repo = resolve(opt('repo', '.'));
  const port = Number(opt('port', process.env.PORT || 8080));
  const embedUrl = opt('embed-url', process.env.EMBED_URL || 'http://127.0.0.1:7997');
  const dataPath = opt('data', new URL('./data.visible.mjs', importMetaUrl).pathname);
  if (!Number.isInteger(port) || port <= 0) { process.stderr.write('bad --port\n'); process.exit(3); }
  const data = (await import(pathToFileURL(resolve(dataPath)).href)).default;
  const result = await runAcceptance({ task, repo, port, embedUrl, data, set: data.set });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.pass ? 0 : 1);
}
