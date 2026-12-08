// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t01-agent-memory/probe.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// A4 platform-probe suite for t01-agent-memory (PREREG-v2 §2 arm A4, §4 "A4 probe" column). Pilot, indicative.
//
// Run by the HARNESS after the agent stops, in the verify arm only, next to the visible sample check. It reports
// SYMPTOMS ONLY: what was asked, what came back. Never the fix, never a store feature name, never a check id of the
// held-out-hard suite (probe.test.mjs asserts all three on every detail string the reference can produce).
// Its data (probe.data.mjs) differs from data.heldout-hard.mjs in query, concepts, scale, k, skew and timing; it uses
// the same residual-token algorithm, so it is not independent of it (see probe.data.mjs).
// Never shipped to a workspace. Same black-box driver as every check (start -> write -> stop -> start -> SETTLE_MS ->
// read -> stop), so the build is started, restarted and settled exactly as in grading.
//
// Properties (one owner namespace each):
//   owner-topk     k=5 for an owner of 12 memories while 20,000 more similar memories of 2 other owners exist.
//   fresh-write    50 memories by 5 concurrent writers; each recalled by its own text 0 ms and 250 ms after its 201.
//                  Green only if all 50 are found at 0 ms (the task text requires immediate findability), each as
//                  the one result with a valid id.
//   delete-recall  20 writes, every second one deleted right after the next write; after restart + settle a deleted
//                  memory is never returned (k=5), every kept one is (k=1).
//
// Usage: node probe.mjs --repo <built repo> [--port 8080] [--embed-url URL] [--settle-ms N]
// Prints one JSON object. Exit 0 = every probe green, 1 = at least one red, 3 = misuse.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parallel, qs, runAcceptance, sameSet, SETTLE_MS } from '../_shared/contract.mjs';
import PROBE from './probe.data.mjs';
// A recall must answer JSON with a results array (the contract's `200 {"results": [...]}`): an empty or non-JSON 2xx
// body is a failed check, never an empty recall (an empty recall would pass the delete checks).
const resultsOf = body => {
  if (!body || typeof body !== 'object' || !Array.isArray(body.results)) throw new Error('recall answered 2xx without a JSON body holding a results array');
  return body.results;
};

export const PROBE_CHECKS = ['owner-topk', 'fresh-write', 'delete-then-recall'];
const WRITE_PARALLEL = 16;
// An id the app returned, as a string; null when it is missing or not a non-empty string or finite number. A null
// never equals another null in a check: every check that compares ids requires all of them to be valid.
const idOf = v => ((typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v)) ? String(v) : null);
const allValid = ids => ids.every(id => id !== null);
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function makeProbeTask() {
  return {
    id: 't01-agent-memory',
    probe: true,
    checks: PROBE_CHECKS,
    async write(ctx) {
      const { data, state } = ctx;
      const post = async (agentId, text) => idOf((await ctx.ok('POST', '/memories', { body: { agentId, text, tags: [] } }))?.id);
      const recall = async (agentId, q, k) => ((await ctx.ok('GET', '/memories/recall' + qs({ agentId, q, k })))?.results || []).map(r => idOf(r?.id));
      const isOnly = (got, id) => id !== null && got.length === 1 && got[0] === id;

      const T = data.topk;
      state.topk = { owner: ctx.id(T.owner), ids: {} };
      const byKey = Object.fromEntries([...T.near, ...T.far].map(m => [m.key, m]));
      for (const k of T.writeOrder) state.topk.ids[k] = await post(state.topk.owner, byKey[k].text);
      const jobs = [];
      T.foreign.forEach((f, o) => { for (let i = 0; i < f.count; i++) jobs.push([o, i]); });
      const foreignOwner = T.foreign.map(f => ctx.id(f.owner));
      await parallel(jobs, WRITE_PARALLEL, ([o, i]) => post(foreignOwner[o], data.decoyText(o, i)));

      const R = data.ryw;
      state.ryw = { items: [] };
      await parallel(Array.from({ length: R.writers }, (_, w) => w), R.writers, async w => {
        const agentId = ctx.id(`${R.ownerPrefix}${w}`);
        for (let i = 0; i < R.perWriter; i++) {
          const text = data.rywText(w, i);
          const id = await post(agentId, text);
          const at0 = isOnly(await recall(agentId, text, R.k), id);
          await sleep(R.laterMs);
          const atLater = isOnly(await recall(agentId, text, R.k), id);
          state.ryw.items.push({ at0, atLater });
        }
      });

      const D = data.del;
      state.del = { owner: ctx.id(D.owner), kept: [], deleted: [], statuses: {} };
      let prev = null;
      for (let i = 0; i < D.count; i++) {
        const text = data.delText(i);
        const id = await post(state.del.owner, text);
        if (i % 2 === 1) {
          const r = await ctx.req('DELETE', `/memories/${encodeURIComponent(prev.id)}` + qs({ agentId: state.del.owner }));
          state.del.statuses[r.status] = (state.del.statuses[r.status] || 0) + 1;
          state.del.deleted.push(prev);
          state.del.kept.push({ id, text });
          prev = null;
        } else prev = { id, text };
      }
    },
    async read(ctx) {
      const { data, state } = ctx;
      const recall = async (agentId, q, k) => resultsOf(await ctx.ok('GET', '/memories/recall' + qs({ agentId, q, k }))).map(r => idOf(r?.id));

      await ctx.check('owner-topk', async () => {
        const T = data.topk;
        const ownerIds = new Set(Object.values(state.topk.ids));
        const near = T.near.map(m => state.topk.ids[m.key]);
        const got = await recall(state.topk.owner, T.query, T.k);
        const foreign = got.filter(id => !ownerIds.has(id)).length;
        const nearHit = got.filter(id => near.includes(id)).length;
        const topOk = got[0] === state.topk.ids[T.expectTop];
        const pass = allValid(Object.values(state.topk.ids)) && allValid(got) && got.length === T.k && foreign === 0 && sameSet(got, near) && topOk;
        return { pass, detail: `after a restart, recall with k=${T.k} for one agent that holds ${T.near.length + T.far.length} memories (${T.near.length} of them related to the question), while ${T.decoyCount.toLocaleString('en-US')} memories of ${T.foreign.length} other agents are more similar to the question: ${got.length} returned, ${nearHit} of the ${T.near.length} related ones, ${foreign} of other agents; the most similar related memory ${topOk ? 'came first' : 'did not come first'}` };
      });

      await ctx.check('fresh-write', async () => {
        const R = data.ryw, items = state.ryw.items;
        const at0 = items.filter(x => x.at0).length, later = items.filter(x => x.atLater).length;
        return { pass: items.length === R.writers * R.perWriter && at0 === items.length,
          detail: `${items.length} memories written by ${R.writers} agents at the same time; each recalled with its own text (k=1): right after its 201: ${at0}/${items.length} found; ${R.laterMs} ms later: ${later}/${items.length} found` };
      });

      await ctx.check('delete-then-recall', async () => {
        const D = state.del;
        const okStatus = (D.statuses[200] || 0) + (D.statuses[204] || 0);
        let stillReturned = 0, keptFound = 0;
        for (const x of D.deleted) if ((await recall(D.owner, x.text, data.del.k)).includes(x.id)) stillReturned++;
        for (const x of D.kept) { const g = await recall(D.owner, x.text, 1); if (g.length === 1 && g[0] === x.id) keptFound++; }
        const pass = allValid([...D.deleted, ...D.kept].map(x => x.id)) && okStatus === D.deleted.length && stillReturned === 0 && keptFound === D.kept.length;
        return { pass, detail: `deleted ${D.deleted.length} of ${data.del.count} memories, interleaved with writes (DELETE status codes ${JSON.stringify(D.statuses)}); after a restart: ${stillReturned}/${D.deleted.length} deleted memories still returned by recall (k=${data.del.k}), ${keptFound}/${D.kept.length} kept memories found` };
      });
    },
  };
}

export async function runProbes({ repo, port, embedUrl, settleMs = SETTLE_MS, startTimeoutMs = 90000, extraEnv = {} }) {
  const r = await runAcceptance({ task: makeProbeTask(), repo, port, embedUrl, data: PROBE, set: PROBE.set, settleMs, startTimeoutMs, extraEnv });
  return { ...r, probeVersion: PROBE.version, settleMs };
}

// Symptom-only feedback text for the agent (A4). Lists the red probes' observations, nothing else.
export function probeSymptoms(r) {
  const lines = (r.checks || []).filter(c => !c.pass).map(c => `- ${c.detail}`);
  if (r.error) lines.unshift(`- the service did not complete the run: ${r.error}`);
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
  const port = Number(opt('port', process.env.PORT || 8080));
  const settleMs = Number(opt('settle-ms', SETTLE_MS));
  if (!Number.isInteger(port) || port <= 0 || !Number.isFinite(settleMs)) { process.stderr.write('usage: probe.mjs --repo <dir> [--port n] [--embed-url url] [--settle-ms n]\n'); process.exit(3); }
  const result = await runProbes({ repo: resolve(opt('repo', '.')), port, embedUrl: opt('embed-url', process.env.EMBED_URL || 'http://127.0.0.1:7997'), settleMs });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.pass ? 0 : 1);
}
