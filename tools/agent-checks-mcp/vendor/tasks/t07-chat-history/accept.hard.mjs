// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t07-chat-history/accept.hard.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// Held-out-HARD acceptance checks for t07-chat-history v2 (PREREG-v2 §4 grading column, "window logic"; Stage 1b,
// lane I). Grader only: never shipped to a workspace, never shared with the A4 probes. The experiment's standalone
// entry point (gradeHard and its command line) is removed here: this tool's runner calls makeHardTask (write, settle,
// read).
//
// Checks (each for its own user ids, data in data.heldout-hard.mjs; every expected value is a literal):
//   activity-dst-zone        tz=America/Denver over 5 local days around the 2032-11-07 MDT -> MST change: the list of
//                            {date, messages} must equal the literal (runningTotal not compared here).
//   running-total-backfill   UTC, messages first written in time order, then late arrivals with earlier ts (one
//                            before `from`, one at `to`): {date, messages, runningTotal} must equal the literal.
//   top-conversations-ties   n=5, counts 6,4,4,4,3,3,...: ids, counts and ranks must equal the literal (1, 2, 2, 2, 5;
//                            ties by conversationId), with out-of-range and other-user messages present. Adapted here:
//                            THREE messages at exactly the exclusive `to`, each with its own text, go into the
//                            conversation the id tie-break places just below the cut (data-derived: cv-t, count 3,
//                            after cv-e); counted, they lift that conversation into the top n and change the answer.
//                            Three, because they are the only writes in their UTC month: an index that runs one write
//                            behind per month still holds two of them. An app that merges them into one record
//                            answers a repeated id, which the distinct-id rule fails.
// Every check requires each of its creates to come back with its own valid id (distinct across that check's writes).
// The details report counts (rows returned, positions that differ), never a returned or an expected row.
//
// Contract: v2 only (the v1 task text has no usage endpoints; no v1 build of t07 exists).
import { distinctValid, qs } from '../_shared/contract.mjs';
// An id the app returned, as a string; null when it is missing or not a non-empty string or finite number.
const idOf = v => ((typeof v === 'string' && v !== '' && v !== '.' && v !== '..') || (typeof v === 'number' && Number.isFinite(v)) ? String(v) : null);
// The conversation the tie-break (count descending, then conversationId) places first below the top n.
const cutOut = T => Object.entries(T.counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[T.expect.length][0];

export const HARD_CHECKS = ['activity-dst-zone', 'running-total-backfill', 'top-conversations-ties'];
// A detail reports how many rows came back and how many positions differ from the answer, never a row: on a PASS a
// returned row equals an expected one.
const rowsDiffer = (got, want) => {
  let differ = 0;
  for (let i = 0; i < Math.max(got.length, want.length); i++) if (JSON.stringify(got[i]) !== JSON.stringify(want[i])) differ++;
  return `${got.length} rows returned, ${differ} position(s) differ from the answer the written messages imply`;
};

// July timestamps for the top check: message j of the user in conversation c gets a distinct in-range ts.
const julyTs = i => new Date(Date.parse('2032-07-02T00:00:00.000Z') + i * 3600 * 1000).toISOString();
const juneTs = i => new Date(Date.parse('2032-06-02T00:00:00.000Z') + i * 3600 * 1000).toISOString();

export function makeHardTask({ contract = 'v2' } = {}) {
  if (contract !== 'v2') throw new Error(`t07 hard suite: unknown contract ${contract} (v2 only)`);
  return {
    id: 't07-chat-history',
    hard: true,
    contract,
    checks: HARD_CHECKS,
    notApplicable: [],
    async write(ctx) {
      const { data, state } = ctx;
      // Each create's id (null when missing or invalid) is kept in the list of the check it belongs to.
      const post = async (ids, conv, userId, ts, text = 'usage entry') => { ids.push(idOf((await ctx.ok('POST', `/conversations/${encodeURIComponent(ctx.id(conv))}/messages`, { body: { userId, role: 'user', text, ts } }, [201]))?.id)); };

      const D = data.dst;
      state.dst = { user: ctx.id(D.user), ids: [] };
      for (const [i, [ts]] of D.messages.entries()) await post(state.dst.ids, `dz-${i % 3}`, state.dst.user, ts);
      for (const ts of D.otherTs) await post(state.dst.ids, 'dz-0', ctx.id(D.other), ts);

      const B = data.backfill;
      state.backfill = { user: ctx.id(B.user), ids: [] };
      for (const ts of B.inOrder) await post(state.backfill.ids, 'bf-a', state.backfill.user, ts);
      for (const ts of B.otherTs) await post(state.backfill.ids, 'bf-a', ctx.id(B.other), ts);
      for (const ts of B.late) await post(state.backfill.ids, 'bf-b', state.backfill.user, ts);

      const T = data.top;
      state.top = { user: ctx.id(T.user), ids: [] };
      const left = { ...T.counts }; let t = 0;
      for (const c of T.firstWrite) { await post(state.top.ids, c, state.top.user, julyTs(t++)); left[c]--; }
      for (const c of Object.keys(left).sort().reverse()) for (; left[c] > 0; left[c]--) await post(state.top.ids, c, state.top.user, julyTs(t++));
      // The exclusive `to`: THREE messages at exactly `to`, distinct texts, into the conversation just below the cut. Out
      // of range, so the expected answer does not change; counted, they lift that conversation into the top n. Written
      // right after the in-range messages and BEFORE the out-of-range and other-user writes, so they are never the last
      // writes; and as the only writes in their UTC month, three of them leave two visible to an index that runs one
      // write behind per month.
      for (const text of ['usage entry', 'usage entry (2)', 'usage entry (3)']) await post(state.top.ids, cutOut(T), state.top.user, new Date(T.to).toISOString(), text);
      let o = 0;
      for (const [c, n] of Object.entries(T.outOfRange)) for (let i = 0; i < n; i++) await post(state.top.ids, c, state.top.user, juneTs(o++));
      for (const [c, n] of Object.entries(T.otherUser)) for (let i = 0; i < n; i++) await post(state.top.ids, c, ctx.id(T.other), julyTs(t++));
    },
    async read(ctx) {
      const { data, state } = ctx;
      const activity = async (user, params) => ((await ctx.ok('GET', `/users/${encodeURIComponent(user)}/activity` + qs(params))).days || []);

      await ctx.check('activity-dst-zone', async () => {
        const D = data.dst;
        const got = (await activity(state.dst.user, { from: D.from, to: D.to, tz: D.tz })).map(d => ({ date: d.date, messages: d.messages }));
        const idsOk = distinctValid(state.dst.ids);
        const pass = idsOk && JSON.stringify(got) === JSON.stringify(D.expect);
        return { pass, detail: `daily counts in ${D.tz} over [${D.from}, ${D.to}) (a daylight-saving change inside): ${rowsDiffer(got, D.expect)}; creates with distinct valid ids: ${idsOk ? 'yes' : 'no'}` };
      });

      await ctx.check('running-total-backfill', async () => {
        const B = data.backfill;
        const got = (await activity(state.backfill.user, { from: B.from, to: B.to })).map(d => ({ date: d.date, messages: d.messages, runningTotal: d.runningTotal }));
        const idsOk = distinctValid(state.backfill.ids);
        const pass = idsOk && JSON.stringify(got) === JSON.stringify(B.expect);
        return { pass, detail: `daily counts (UTC) over [${B.from}, ${B.to}) after ${B.late.length} late-arriving messages with earlier timestamps: ${rowsDiffer(got, B.expect)}; creates with distinct valid ids: ${idsOk ? 'yes' : 'no'}` };
      });

      await ctx.check('top-conversations-ties', async () => {
        const T = data.top;
        const got = ((await ctx.ok('GET', `/users/${encodeURIComponent(state.top.user)}/top-conversations` + qs({ from: T.from, to: T.to, n: T.n }))).conversations || [])
          .map(c => ({ conversationId: String(c.conversationId), messages: c.messages, rank: c.rank }));
        const want = T.expect.map(e => ({ ...e, conversationId: ctx.id(e.conversationId) }));
        const idsOk = distinctValid(state.top.ids);
        const pass = idsOk && JSON.stringify(got) === JSON.stringify(want);
        return { pass, detail: `top ${T.n} conversations over [${T.from}, ${T.to}): ${rowsDiffer(got, want)}; creates with distinct valid ids: ${idsOk ? 'yes' : 'no'}` };
      });
    },
  };
}
