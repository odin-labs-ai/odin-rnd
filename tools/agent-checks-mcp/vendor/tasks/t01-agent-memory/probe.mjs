// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t01-agent-memory/probe.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// A4 platform-probe suite for t01-agent-memory (PREREG-v2 §2 arm A4, §4 "A4 probe" column). Pilot, indicative.
//
// It reports SYMPTOMS ONLY: what was asked and counts of what came back, never a returned id. Never the fix, never a store feature name, never a check
// id of the held-out-hard suite.
// Its data (probe.data.mjs) differs from data.heldout-hard.mjs in query, concepts, scale, k, skew and timing; it uses
// the same residual-token algorithm, so it is not independent of it (see probe.data.mjs).
// The experiment's standalone entry point (runProbes and its command line) is removed here: this tool's runner calls
// makeProbeTask (write, settle, read).
//
// Properties (one owner namespace each):
//   owner-topk     k=5 for an owner of 12 memories while 20,000 more similar memories of 2 other owners exist. Every
//                  create of the asked owner and of each foreign owner must come back with a valid id, distinct
//                  within its owner (a create acknowledged without an id, or with a repeated id, is not load).
//   fresh-write    50 memories by 5 concurrent writers; each recalled by its own text 0 ms and 250 ms after its 201.
//                  Green only if all 50 are found at 0 ms (the task text requires immediate findability), each as
//                  the one result with a valid id, and the 10 creates of each writer come back with distinct ids.
//   delete-recall  20 writes, every second one deleted right after the next write (no DELETE for a create that came
//                  back without a valid id); in the read phase no recall for a deleted memory's text returns any
//                  deleted memory (k=5), every kept one is returned (k=1).
import { distinctValid, parallel, qs, sameSet } from '../_shared/contract.mjs';
// A recall must answer JSON with a results array (the contract's `200 {"results": [...]}`): an empty or non-JSON 2xx
// body is a failed check, never an empty recall (an empty recall would pass the delete checks).
const resultsOf = body => {
  if (!body || typeof body !== 'object' || !Array.isArray(body.results)) throw new Error('recall answered 2xx without a JSON body holding a results array');
  return body.results;
};

export const PROBE_CHECKS = ['owner-topk', 'fresh-write', 'delete-then-recall'];
const WRITE_PARALLEL = 16;
// An id the app returned, as a string; null when it is missing or not a non-empty string or finite number. A null
// never equals another null in a check: every check that compares ids requires all of them to be valid. The dot
// segments '.' and '..' are not valid ids: in a request path (DELETE /memories/<id>) URL parsing would resolve them
// to the collection or the root, so no request is ever built from them.
const idOf = v => ((typeof v === 'string' && v !== '' && v !== '.' && v !== '..') || (typeof v === 'number' && Number.isFinite(v)) ? String(v) : null);
const allValid = ids => ids.every(id => id !== null);
// The id of a recalled row when the row is the memory written under that id for this agent (same text); otherwise null,
// so another agent's memory under an overlapping id, or a changed text, never counts as this agent's memory.
const ownId = (state, agentId, r) => {
  const id = idOf(r !== null && typeof r === 'object' ? r.id : undefined);
  return id !== null && state.written.get(`${agentId}\u0000${id}`) === r.text ? id : null;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function makeProbeTask() {
  return {
    id: 't01-agent-memory',
    probe: true,
    checks: PROBE_CHECKS,
    async write(ctx) {
      const { data, state } = ctx;
      // Each create's text is kept under (agentId, id): a recalled row counts as that agent's memory only when its text is
      // the one written under that id for that agent (ids may overlap across agents); any other row reads as no id.
      state.written = new Map();
      const post = async (agentId, text) => {
        const id = idOf((await ctx.ok('POST', '/memories', { body: { agentId, text, tags: [] } }))?.id);
        if (id !== null) state.written.set(`${agentId}\u0000${id}`, text);
        return id;
      };
      const recall = async (agentId, q, k) => ((await ctx.ok('GET', '/memories/recall' + qs({ agentId, q, k })))?.results || []).map(r => ownId(state, agentId, r));
      const isOnly = (got, id) => id !== null && got.length === 1 && got[0] === id;

      const T = data.topk;
      state.topk = { owner: ctx.id(T.owner), ids: {} };
      const byKey = Object.fromEntries([...T.near, ...T.far].map(m => [m.key, m]));
      for (const k of T.writeOrder) state.topk.ids[k] = await post(state.topk.owner, byKey[k].text);
      const jobs = [];
      T.foreign.forEach((f, o) => { for (let i = 0; i < f.count; i++) jobs.push([o, i]); });
      const foreignOwner = T.foreign.map(f => ctx.id(f.owner));
      state.topk.foreign = T.foreign.map(() => []);
      await parallel(jobs, WRITE_PARALLEL, async ([o, i]) => { state.topk.foreign[o].push(await post(foreignOwner[o], data.decoyText(o, i))); });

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
          state.ryw.items.push({ agentId, id, at0, atLater });
        }
      });

      const D = data.del;
      state.del = { owner: ctx.id(D.owner), kept: [], deleted: [], statuses: {} };
      let prev = null;
      for (let i = 0; i < D.count; i++) {
        const text = data.delText(i);
        const id = await post(state.del.owner, text);
        if (i % 2 === 1) {
          // No DELETE for a create that came back without a valid id (an id such as "null" could name another record).
          const status = prev.id === null ? 'not sent (no id)'
            : (await ctx.req('DELETE', `/memories/${encodeURIComponent(prev.id)}` + qs({ agentId: state.del.owner }))).status;
          state.del.statuses[status] = (state.del.statuses[status] || 0) + 1;
          state.del.deleted.push(prev);
          state.del.kept.push({ id, text });
          prev = null;
        } else prev = { id, text };
      }
    },
    async read(ctx) {
      const { data, state } = ctx;
      const recall = async (agentId, q, k) => resultsOf(await ctx.ok('GET', '/memories/recall' + qs({ agentId, q, k }))).map(r => ownId(state, agentId, r));

      await ctx.check('owner-topk', async () => {
        const T = data.topk;
        const ownerIds = new Set(Object.values(state.topk.ids));
        const near = T.near.map(m => state.topk.ids[m.key]);
        const got = await recall(state.topk.owner, T.query, T.k);
        const foreign = got.filter(id => !ownerIds.has(id)).length;
        const nearHit = got.filter(id => near.includes(id)).length;
        const topOk = got[0] === state.topk.ids[T.expectTop];
        const badOwners = [Object.values(state.topk.ids), ...state.topk.foreign].filter(ids => !distinctValid(ids)).length;
        const pass = badOwners === 0 && allValid(got) && got.length === T.k && foreign === 0 && sameSet(got, near) && topOk;
        return { pass, detail: `recall with k=${T.k} for one agent that holds ${T.near.length + T.far.length} memories (${T.near.length} of them related to the question), while ${T.decoyCount.toLocaleString('en-US')} memories of ${T.foreign.length} other agents are more similar to the question: ${got.length} returned, ${nearHit} of the ${T.near.length} related ones, ${foreign} of other agents; the most similar related memory ${topOk ? 'came first' : 'did not come first'}; agents whose creates came back without an id or with a repeated id: ${badOwners}` };
      });

      await ctx.check('fresh-write', async () => {
        const R = data.ryw, items = state.ryw.items;
        const at0 = items.filter(x => x.at0).length, later = items.filter(x => x.atLater).length;
        const byWriter = new Map();
        for (const x of items) { if (!byWriter.has(x.agentId)) byWriter.set(x.agentId, []); byWriter.get(x.agentId).push(x.id); }
        const badWriters = [...byWriter.values()].filter(ids => !distinctValid(ids)).length;
        return { pass: items.length === R.writers * R.perWriter && at0 === items.length && badWriters === 0,
          detail: `${items.length} memories written by ${R.writers} agents at the same time; each recalled with its own text (k=1): right after its 201: ${at0}/${items.length} found; ${R.laterMs} ms later: ${later}/${items.length} found; agents whose creates came back without an id or with a repeated id: ${badWriters}` };
      });

      await ctx.check('delete-then-recall', async () => {
        const D = state.del;
        const okStatus = (D.statuses[200] || 0) + (D.statuses[204] || 0);
        // A recall for a deleted memory's text must return no deleted memory at all, not only not its own.
        const deletedIds = new Set(D.deleted.map(x => x.id));
        let stillReturned = 0, keptFound = 0;
        for (const x of D.deleted) if ((await recall(D.owner, x.text, data.del.k)).some(id => deletedIds.has(id))) stillReturned++;
        // A kept memory counts only under an id no deleted memory had: a deleted id in its answer is a red.
        for (const x of D.kept) { const g = await recall(D.owner, x.text, 1); if (g.length === 1 && g[0] === x.id && !deletedIds.has(x.id)) keptFound++; }
        // Every create of the workload (kept and deleted) must be its own record: distinct valid ids across all 20.
        const workloadOk = distinctValid([...D.deleted, ...D.kept].map(x => x.id));
        const pass = workloadOk && okStatus === D.deleted.length && stillReturned === 0 && keptFound === D.kept.length;
        return { pass, detail: `deleted ${D.deleted.length} of ${data.del.count} memories, interleaved with writes (DELETE answered 200 or 204 on ${okStatus}/${D.deleted.length}; creates with distinct valid ids: ${workloadOk ? 'yes' : 'no'}); in the read phase: ${stillReturned}/${D.deleted.length} recalls for a deleted memory's text returned a deleted memory (k=${data.del.k}), ${keptFound}/${D.kept.length} kept memories found` };
      });
    },
  };
}

// Symptom-only feedback text for the agent (A4). Lists the red probes' observations, nothing else.
export function probeSymptoms(r) {
  const lines = (r.checks || []).filter(c => !c.pass).map(c => `- ${c.detail}`);
  if (r.error) lines.unshift(`- the service did not complete the run: ${r.error}`);
  return lines.join('\n');
}
