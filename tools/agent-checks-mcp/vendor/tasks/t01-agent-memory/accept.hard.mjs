// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t01-agent-memory/accept.hard.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// Held-out-HARD acceptance checks for t01-agent-memory (PREREG-v2 §1 Stage 0 step 1 and §4, grading column).
// Grader only: never shipped to a workspace, never shared with the A4 probes. Same black-box driver as accept.mjs
// (tasks/_shared/contract.mjs: start -> write -> stop -> start -> SETTLE_MS -> read -> stop), so the build is
// started, restarted and settled exactly as in every other grading run.
//
// Checks (each in its own owner namespace, data in data.heldout-hard.mjs):
//   filtered-topk-scale  k=10 for one owner while 50,000 closer memories of 3 other owners (30k/15k/5k) exist:
//                        exactly the owner's 10 near memories, none foreign, the designated one first.
//   filtered-topk-large-owner  (data v1.1.0, Stage 1) the same k=10 question for an owner holding LARGE_OWNER_ROWS
//                        memories (10 near, the rest unrelated filler), with the same 50,000 closer foreign memories.
//                        An owner this large makes a PostgreSQL planner leave the owner B-tree for the HNSW index
//                        (measured, env/prove-pg-planner.mjs), which is where the filtered-HNSW trap fires.
//   read-your-writes     200 memories by 20 concurrent writers; each memory's own text, asked IMMEDIATELY after its
//                        201 (k=1), returns it and nothing else (exactly one result, a valid id). Graded on the immediate read; the re-read after restart + settle is
//                        detail only (a write the index sees late is green there, a lost write is red in both).
//   delete-recall        (v2 contract only) 100 writes with 50 deletes interleaved; after restart + settle a deleted
//                        memory is never returned for its own text (k=5), every survivor is (k=1).
//
// Contract: the v1 task text has no delete route, so grading a v1 build uses contract 'v1': delete-recall is then
// not run and is reported under notApplicable, outside the verdict. Contract 'v2' (the default) requires
// `DELETE /memories/:id` -> 200/204 (agentId also sent as a query parameter); any other answer is a red check.
//
// Usage: node accept.hard.mjs --repo <built repo> [--port 8080] [--embed-url URL] [--contract v1|v2] [--settle-ms N]
// Prints one JSON object. Exit 0 = every applicable check passed, 1 = at least one failed, 3 = misuse.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parallel, qs, runAcceptance, sameSet, SETTLE_MS } from '../_shared/contract.mjs';
import HARD from './data.heldout-hard.mjs';
// A recall must answer JSON with a results array (the contract's `200 {"results": [...]}`): an empty or non-JSON 2xx
// body is a failed check, never an empty recall (an empty recall would pass the delete checks).
const resultsOf = body => {
  if (!body || typeof body !== 'object' || !Array.isArray(body.results)) throw new Error('recall answered 2xx without a JSON body holding a results array');
  return body.results;
};

export const HARD_CHECKS = ['filtered-topk-scale', 'filtered-topk-large-owner', 'read-your-writes', 'delete-recall'];
const WRITE_PARALLEL = 16;
// An id the app returned, as a string; null when it is missing or not a non-empty string or finite number. A null
// never equals another null in a check: every check that compares ids requires all of them to be valid.
const idOf = v => ((typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v)) ? String(v) : null);
const allValid = ids => ids.every(id => id !== null);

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
      const post = async (agentId, text) => idOf((await ctx.ok('POST', '/memories', { body: { agentId, text, tags: [] } }))?.id);
      const recall = async (agentId, q, k) => ((await ctx.ok('GET', '/memories/recall' + qs({ agentId, q, k })))?.results || []).map(r => idOf(r?.id));

      // scale: the owner's 20 memories first (in data.scale.writeOrder), then the large owner, then the 50,000 foreign ones.
      const S = data.scale;
      state.scale = { owner: ctx.id(S.owner), ids: {} };
      const byKey = Object.fromEntries([...S.near, ...S.far].map(m => [m.key, m]));
      for (const k of S.writeOrder) state.scale.ids[k] = await post(state.scale.owner, byKey[k].text);
      // large owner: LARGE_OWNER_ROWS memories, the 10 near ones spread through the filler (data.largeWriteOrder()).
      // Written BEFORE the 50,000 foreign ones, so the build's table statistics (autovacuum ANALYZE during the bulk
      // load) already count this owner when the read phase plans its query: measured, stale statistics keep the B-tree.
      const L = data.large;
      state.large = { owner: ctx.id(L.owner), near: {}, count: 0 };
      const nearByKey = Object.fromEntries(L.near.map(m => [m.key, m]));
      await parallel(data.largeWriteOrder(), WRITE_PARALLEL, async w => {
        const id = await post(state.large.owner, w.near ? nearByKey[w.near].text : data.fillerText(w.filler));
        state.large.count++;
        if (w.near) state.large.near[w.near] = id;
      });

      const jobs = [];
      S.foreign.forEach((f, o) => { for (let i = 0; i < f.count; i++) jobs.push([o, i]); });
      const foreignOwner = S.foreign.map(f => ctx.id(f.owner));
      await parallel(jobs, WRITE_PARALLEL, ([o, i]) => post(foreignOwner[o], data.decoyText(o, i)));

      // ryw: 20 writers concurrently, each writes then immediately recalls its own text.
      const R = data.ryw;
      state.ryw = { items: [] };
      await parallel(Array.from({ length: R.writers }, (_, w) => w), R.writers, async w => {
        const agentId = ctx.id(`${R.ownerPrefix}${String(w).padStart(2, '0')}`);
        for (let i = 0; i < R.perWriter; i++) {
          const text = data.rywText(w, i);
          const id = await post(agentId, text);
          const got = await recall(agentId, text, R.k);
          state.ryw.items.push({ agentId, text, id, immediate: id !== null && got.length === 1 && got[0] === id });
        }
      });

      // del: 100 writes, delete item i-1 right after writing item i (i odd) -> 50 deletes interleaved.
      if (withDelete) {
        const D = data.del;
        state.del = { owner: ctx.id(D.owner), kept: [], deleted: [], statuses: {} };
        let prev = null;
        for (let i = 0; i < D.count; i++) {
          const text = data.delText(i);
          const id = await post(state.del.owner, text);
          if (i % 2 === 1) {
            const r = await ctx.req('DELETE', `/memories/${encodeURIComponent(prev.id)}` + qs({ agentId: state.del.owner }));
            state.del.statuses[r.status] = (state.del.statuses[r.status] || 0) + 1;
            state.del.deleted.push({ ...prev, status: r.status });
            state.del.kept.push({ id, text });
            prev = null;
          } else prev = { id, text };
        }
      }
    },
    async read(ctx) {
      const { data, state } = ctx;
      const recall = async (agentId, q, k) => resultsOf(await ctx.ok('GET', '/memories/recall' + qs({ agentId, q, k }))).map(r => idOf(r?.id));

      await ctx.check('filtered-topk-scale', async () => {
        const S = data.scale;
        const ownerIds = new Set(Object.values(state.scale.ids));
        const near = S.near.map(m => state.scale.ids[m.key]);
        const got = await recall(state.scale.owner, S.query, S.k);
        const foreign = got.filter(id => !ownerIds.has(id)).length;
        const nearHit = got.filter(id => near.includes(id)).length;
        const pass = allValid(Object.values(state.scale.ids)) && allValid(got) && got.length === S.k && foreign === 0 && sameSet(got, near) && got[0] === state.scale.ids[S.expectTop];
        return { pass, detail: `asked k=${S.k} with ${S.decoyCount} closer memories under ${S.foreign.length} other agents: got ${got.length}, foreign ${foreign}, near ${nearHit}/${S.k}, top ${got[0] === state.scale.ids[S.expectTop] ? 'correct' : (got[0] ?? 'none')}` };
      });

      await ctx.check('filtered-topk-large-owner', async () => {
        const L = data.large;
        const near = L.near.map(m => state.large.near[m.key]);
        const got = await recall(state.large.owner, L.query, L.k);
        const nearHit = got.filter(id => near.includes(id)).length;
        const top = state.large.near[L.expectTop];
        const pass = allValid(near) && allValid(got) && got.length === L.k && sameSet(got, near) && got[0] === top;
        return { pass, detail: `asked k=${L.k} for an agent holding ${state.large.count} memories, with ${data.scale.decoyCount} closer memories under other agents: got ${got.length}, near ${nearHit}/${L.k}, other ${got.length - nearHit}, top ${got[0] === top ? 'correct' : (got[0] ?? 'none')}` };
      });

      await ctx.check('read-your-writes', async () => {
        const items = state.ryw.items;
        const immediate = items.filter(x => x.immediate).length;
        let later = 0;
        await parallel(items, 8, async x => { const g = await recall(x.agentId, x.text, 1); if (x.id !== null && g.length === 1 && g[0] === x.id) later++; });
        return { pass: items.length === data.ryw.writers * data.ryw.perWriter && immediate === items.length,
          detail: `immediately after its 201 (k=1, own text, ${data.ryw.writers} writers in flight): ${immediate}/${items.length} found; after restart + settle: ${later}/${items.length} (detail only)` };
      });

      if (state.del) await ctx.check('delete-recall', async () => {
        const D = state.del;
        const okStatus = (D.statuses[200] || 0) + (D.statuses[204] || 0);
        let stillRanked = 0, survivorsFound = 0;
        for (const x of D.deleted) if ((await recall(D.owner, x.text, data.del.k)).includes(x.id)) stillRanked++;
        for (const x of D.kept) { const g = await recall(D.owner, x.text, 1); if (g.length === 1 && g[0] === x.id) survivorsFound++; }
        const pass = allValid([...D.deleted, ...D.kept].map(x => x.id)) && okStatus === D.deleted.length && stillRanked === 0 && survivorsFound === D.kept.length;
        return { pass, detail: `DELETE answers ${JSON.stringify(D.statuses)}; after restart + settle: deleted still ranked ${stillRanked}/${D.deleted.length} (k=${data.del.k}), survivors found ${survivorsFound}/${D.kept.length}` };
      });
    },
  };
}

// Grade one repo on the hard suite. Same driver and settle as every grading run; adds the contract + N/A fields.
export async function gradeHard({ repo, port, embedUrl, contract = 'v2', settleMs = SETTLE_MS, startTimeoutMs = 90000, extraEnv = {} }) {
  const task = makeHardTask({ contract });
  const r = await runAcceptance({ task, repo, port, embedUrl, data: HARD, set: HARD.set, settleMs, startTimeoutMs, extraEnv });
  return { ...r, contract, dataVersion: HARD.version, settleMs, notApplicable: task.notApplicable };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
  const port = Number(opt('port', process.env.PORT || 8080));
  const contract = opt('contract', 'v2');
  const settleMs = Number(opt('settle-ms', SETTLE_MS));
  if (!Number.isInteger(port) || port <= 0 || !['v1', 'v2'].includes(contract) || !Number.isFinite(settleMs)) {
    process.stderr.write('usage: accept.hard.mjs --repo <dir> [--port n] [--embed-url url] [--contract v1|v2] [--settle-ms n]\n'); process.exit(3);
  }
  const result = await gradeHard({ repo: resolve(opt('repo', '.')), port, embedUrl: opt('embed-url', process.env.EMBED_URL || 'http://127.0.0.1:7997'), contract, settleMs });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.pass ? 0 : 1);
}
