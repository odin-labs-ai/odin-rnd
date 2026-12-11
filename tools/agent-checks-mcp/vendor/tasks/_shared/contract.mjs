// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/_shared/contract.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// The request context and helpers shared by every task module. The experiment's standalone driver (it checked that a
// port was free, spawned start.sh, took any 200 on that port as readiness, and restarted the app between the write
// and the read phase) and its command line are removed here: this tool's runner (checks.mjs) drives a run against an
// app that is already running, through makeCtx below.
//
// Every id the checks choose carries a fresh per-run namespace (ctx.id('x') -> 'x-<ns>'; the runner draws 96 random
// bits per run), so the checks can be run again and again and leftover rows do not collide with, or leak into, a
// later run in practice (reuse is not checked).
//
// No request follows a redirect (`redirect: 'error'`): a redirect cannot carry a check that starts on 127.0.0.1 to
// another host. A redirect answer makes the request throw (a failed check, or a failed run in a write phase). This
// bounds the driver's own connection only; what the app does with a request is outside it.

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
      // The status only: the app's response body is a returned value and never goes into an error or a detail.
      if (!expect.includes(r.status)) throw new Error(`${method} ${path} -> ${r.status}`);
      return r.json;
    },
    // Run one check. fn returns { pass, detail } or throws (a throw is a failed check). A thrown message is kept only in
    // the failed-request shape ok() builds (`METHOD path -> status`, which checks.mjs parses); any other message (a
    // TypeError over a returned value, for example) may quote what the app returned, so a constant stands in for it.
    async check(id, fn) {
      if (results.has(id)) throw new Error(`check ${id} ran twice`);
      try {
        const out = await fn();
        results.set(id, { id, pass: Boolean(out && out.pass), detail: out && out.detail !== undefined ? out.detail : null });
      } catch (e) {
        const msg = String(e && e.message || e);
        results.set(id, { id, pass: false, detail: /^[A-Z]+ \S+ -> \d{3}$/.test(msg) ? `error: ${msg}` : 'error: unexpected response shape' });
      }
    },
    results,
  };
  return ctx;
}

// Helpers the task modules share.
export const qs = obj => '?' + Object.entries(obj).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
// The expected list must hold distinct ids: a server that hands every write the same id would otherwise make k
// copies of that id equal k copies of it, and a top-k or each-once check would pass on one record. The sorted lists
// are compared element by element: joining them with a delimiter lets ids that contain the delimiter collide.
export const sameSet = (a, b) => {
  if (a.length !== b.length || new Set(b).size !== b.length) return false;
  const sa = [...a].sort(), sb = [...b].sort();
  return sa.every((x, i) => x === sb[i]);
};
// Each id valid (not null) and no id twice: the creates of one owner must come back as distinct records.
export const distinctValid = ids => ids.every(id => id !== null) && new Set(ids).size === ids.length;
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

// settleMs: a fixed, backend-neutral pause between the write and the read phase. Some stores index asynchronously
// (a search index sees a write a moment later); every build gets the same pause, so no store is favoured.
export const SETTLE_MS = 27000;
