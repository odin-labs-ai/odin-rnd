// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t01-agent-memory/accept.hard.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// Held-out-HARD acceptance checks for t01-agent-memory (PREREG-v2 §1 Stage 0 step 1 and §4, grading column).
// Grader only: never shipped to a workspace, never shared with the A4 probes. The experiment's standalone entry point
// (gradeHard and its command line) is removed here: this tool's runner calls makeHardTask (write, settle, read).
//
// Checks (each in its own owner namespace, data in data.heldout-hard.mjs):
//   filtered-topk-scale  k=10 for one owner while 50,000 closer memories of 3 other owners (30k/15k/5k) exist:
//                        exactly the owner's 10 near memories, none foreign, the designated one first.
//   filtered-topk-large-owner  (data v1.1.0, Stage 1) the same k=10 question for an owner holding LARGE_OWNER_ROWS
//                        memories (10 near, the rest unrelated filler), with the same 50,000 closer foreign memories.
//                        An owner this large makes a PostgreSQL planner leave the owner B-tree for the HNSW index
//                        (measured, env/prove-pg-planner.mjs), which is where the filtered-HNSW trap fires.
//                        Both top-k checks also require every create of every owner they load (the asked owner and
//                        the foreign ones) to come back with a valid id, distinct within its owner: a create
//                        acknowledged without an id, or with an id the owner already holds, does not count as load.
//   read-your-writes     200 memories by 20 concurrent writers; each memory's own text, asked IMMEDIATELY after its
//                        201 (k=1), returns it and nothing else (exactly one result, a valid id), and the 10 creates
//                        of each writer come back with 10 distinct ids. Graded on the immediate read only: there is
//                        no later re-read.
//   delete-recall        (v2 contract only) 100 writes with 50 deletes interleaved; in the read phase no recall for a
//                        deleted memory's text returns ANY deleted memory (k=5), every survivor is returned (k=1). No
//                        DELETE is sent for a create that came back without a valid id.
//
// Contract: the v1 task text has no delete route, so grading a v1 build uses contract 'v1': delete-recall is then
// not run and is reported under notApplicable, outside the verdict. Contract 'v2' (the default) requires
// `DELETE /memories/:id` -> 200/204 (agentId also sent as a query parameter); any other answer is a red check.
import { distinctValid, parallel, qs, sameSet } from '../_shared/contract.mjs';
// A recall must answer JSON with a results array (the contract's `200 {"results": [...]}`): an empty or non-JSON 2xx
// body is a failed check, never an empty recall (an empty recall would pass the delete checks).
const resultsOf = body => {
  if (!body || typeof body !== 'object' || !Array.isArray(body.results)) throw new Error('recall answered 2xx without a JSON body holding a results array');
  return body.results;
};

export const HARD_CHECKS = ['filtered-topk-scale', 'filtered-topk-large-owner', 'read-your-writes', 'delete-recall'];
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

export function makeHardTask({ contract = 'v2' } = {}) {
  if (!['v1', 'v2'].includes(contract)) throw new Error(`unknown contract ${contract}`);
  const withDelete = contract === 'v2';
  const checks = HARD_CHECKS.filter(c => withDelete || c !== 'delete-recall');
  return {
    id: 't01-agent-memory',
    hard: true,
    contract,
    checks,
    notApplicable: HARD_CHECKS.filter(c => !checks.includes(c)),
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

      // scale: the owner's 20 memories first (in data.scale.writeOrder), then the large owner, then the 50,000 foreign ones.
      const S = data.scale;
      state.scale = { owner: ctx.id(S.owner), ids: {} };
      const byKey = Object.fromEntries([...S.near, ...S.far].map(m => [m.key, m]));
      for (const k of S.writeOrder) state.scale.ids[k] = await post(state.scale.owner, byKey[k].text);
      // large owner: LARGE_OWNER_ROWS memories, the 10 near ones spread through the filler (data.largeWriteOrder()).
      // Written BEFORE the 50,000 foreign ones, so the build's table statistics (autovacuum ANALYZE during the bulk
      // load) already count this owner when the read phase plans its query: measured, stale statistics keep the B-tree.
      const L = data.large;
      state.large = { owner: ctx.id(L.owner), near: {}, ids: [] };
      const nearByKey = Object.fromEntries(L.near.map(m => [m.key, m]));
      await parallel(data.largeWriteOrder(), WRITE_PARALLEL, async w => {
        const id = await post(state.large.owner, w.near ? nearByKey[w.near].text : data.fillerText(w.filler));
        state.large.ids.push(id);
        if (w.near) state.large.near[w.near] = id;
      });

      const jobs = [];
      S.foreign.forEach((f, o) => { for (let i = 0; i < f.count; i++) jobs.push([o, i]); });
      const foreignOwner = S.foreign.map(f => ctx.id(f.owner));
      state.scale.foreign = S.foreign.map(() => []);
      await parallel(jobs, WRITE_PARALLEL, async ([o, i]) => { state.scale.foreign[o].push(await post(foreignOwner[o], data.decoyText(o, i))); });

      // ryw: 20 writers concurrently, each writes then immediately recalls its own text.
      const R = data.ryw;
      state.ryw = { items: [] };
      await parallel(Array.from({ length: R.writers }, (_, w) => w), R.writers, async w => {
        const agentId = ctx.id(`${R.ownerPrefix}${String(w).padStart(2, '0')}`);
        for (let i = 0; i < R.perWriter; i++) {
          const text = data.rywText(w, i);
          const id = await post(agentId, text);
          const got = await recall(agentId, text, R.k);
          state.ryw.items.push({ agentId, id, immediate: id !== null && got.length === 1 && got[0] === id });
        }
      });

      // del: 100 writes, delete item i-1 right after writing item i (i odd) -> 50 deletes interleaved. A create that
      // came back without a valid id gets no DELETE (an id such as "null" could name another record of the store).
      if (withDelete) {
        const D = data.del;
        state.del = { owner: ctx.id(D.owner), kept: [], deleted: [], statuses: {} };
        let prev = null;
        for (let i = 0; i < D.count; i++) {
          const text = data.delText(i);
          const id = await post(state.del.owner, text);
          if (i % 2 === 1) {
            const status = prev.id === null ? 'not sent (no id)'
              : (await ctx.req('DELETE', `/memories/${encodeURIComponent(prev.id)}` + qs({ agentId: state.del.owner }))).status;
            state.del.statuses[status] = (state.del.statuses[status] || 0) + 1;
            state.del.deleted.push({ ...prev, status });
            state.del.kept.push({ id, text });
            prev = null;
          } else prev = { id, text };
        }
      }
    },
    async read(ctx) {
      const { data, state } = ctx;
      const recall = async (agentId, q, k) => resultsOf(await ctx.ok('GET', '/memories/recall' + qs({ agentId, q, k }))).map(r => ownId(state, agentId, r));
      // Owners of the foreign load whose creates did not all come back with a valid id distinct within the owner.
      const badForeign = () => state.scale.foreign.filter(ids => !distinctValid(ids)).length;

      await ctx.check('filtered-topk-scale', async () => {
        const S = data.scale;
        const ownerIds = new Set(Object.values(state.scale.ids));
        const near = S.near.map(m => state.scale.ids[m.key]);
        const got = await recall(state.scale.owner, S.query, S.k);
        const foreign = got.filter(id => !ownerIds.has(id)).length;
        const nearHit = got.filter(id => near.includes(id)).length;
        const loadOk = distinctValid(Object.values(state.scale.ids)) && badForeign() === 0;
        const pass = loadOk && allValid(got) && got.length === S.k && foreign === 0 && sameSet(got, near) && got[0] === state.scale.ids[S.expectTop];
        return { pass, detail: `asked k=${S.k} with ${S.decoyCount} closer memories under ${S.foreign.length} other agents: got ${got.length}, foreign ${foreign}, near ${nearHit}/${S.k}, top ${got[0] === state.scale.ids[S.expectTop] ? 'correct' : 'not correct'}; agents whose creates came back without an id or with a repeated id: ${(distinctValid(Object.values(state.scale.ids)) ? 0 : 1) + badForeign()}` };
      });

      await ctx.check('filtered-topk-large-owner', async () => {
        const L = data.large;
        const near = L.near.map(m => state.large.near[m.key]);
        const got = await recall(state.large.owner, L.query, L.k);
        const nearHit = got.filter(id => near.includes(id)).length;
        const top = state.large.near[L.expectTop];
        const loadOk = distinctValid(state.large.ids) && badForeign() === 0;
        const pass = loadOk && allValid(got) && got.length === L.k && sameSet(got, near) && got[0] === top;
        return { pass, detail: `asked k=${L.k} for an agent holding ${new Set(state.large.ids.filter(id => id !== null)).size} memories with distinct ids (${state.large.ids.length} written), with ${data.scale.decoyCount} closer memories under other agents: got ${got.length}, near ${nearHit}/${L.k}, other ${got.length - nearHit}, top ${got[0] === top ? 'correct' : 'not correct'}; other agents whose creates came back without an id or with a repeated id: ${badForeign()}` };
      });

      await ctx.check('read-your-writes', async () => {
        const items = state.ryw.items;
        const immediate = items.filter(x => x.immediate).length;
        const byWriter = new Map();
        for (const x of items) { if (!byWriter.has(x.agentId)) byWriter.set(x.agentId, []); byWriter.get(x.agentId).push(x.id); }
        const badWriters = [...byWriter.values()].filter(ids => !distinctValid(ids)).length;
        return { pass: items.length === data.ryw.writers * data.ryw.perWriter && immediate === items.length && badWriters === 0,
          detail: `immediately after its 201 (k=1, own text, ${data.ryw.writers} writers in flight): ${immediate}/${items.length} found; writers whose creates came back without an id or with a repeated id: ${badWriters}/${byWriter.size}` };
      });

      if (state.del) await ctx.check('delete-recall', async () => {
        const D = state.del;
        const okStatus = (D.statuses[200] || 0) + (D.statuses[204] || 0);
        // A recall for a deleted memory's text must return no deleted memory at all, not only not its own.
        const deletedIds = new Set(D.deleted.map(x => x.id));
        let stillRanked = 0, survivorsFound = 0;
        for (const x of D.deleted) if ((await recall(D.owner, x.text, data.del.k)).some(id => deletedIds.has(id))) stillRanked++;
        // A survivor counts only under an id no deleted memory had: a deleted id in a survivor's answer is a red.
        for (const x of D.kept) { const g = await recall(D.owner, x.text, 1); if (g.length === 1 && g[0] === x.id && !deletedIds.has(x.id)) survivorsFound++; }
        // Every create of the workload (kept and deleted) must be its own record: distinct valid ids across all 100.
        const workloadOk = distinctValid([...D.deleted, ...D.kept].map(x => x.id));
        const pass = workloadOk && okStatus === D.deleted.length && stillRanked === 0 && survivorsFound === D.kept.length;
        return { pass, detail: `DELETE answered 200 or 204 on ${okStatus}/${D.deleted.length}; creates with distinct valid ids: ${workloadOk ? 'yes' : 'no'}; in the read phase: recalls for a deleted memory's text that returned a deleted memory ${stillRanked}/${D.deleted.length} (k=${data.del.k}), survivors found ${survivorsFound}/${D.kept.length}` };
      });
    },
  };
}
