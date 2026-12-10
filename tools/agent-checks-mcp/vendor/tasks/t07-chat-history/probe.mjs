// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t07-chat-history/probe.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// A4 platform-probe suite for t07-chat-history v2 (PREREG-v2 §2 arm A4, §4 "A4 probe" column, window logic; Stage 1b,
// lane I). Pilot, indicative.
//
// SYMPTOMS ONLY: what was asked, how many rows came back, how many positions differ and the position of the first
// entry that differs from what the written messages imply. Never a returned row (on a PASS it equals an expected one),
// never the expected values, never the fix, never a store feature name, never a held-out-hard
// check id. Data in probe.data.mjs. Conversation ids are graded in full (with the run namespace), as the hard grader
// does. The experiment's standalone entry point (runProbes and its command line) is removed here: this tool's runner
// calls makeProbeTask (write, settle, read).
//
// Probes (own user ids each):
//   daily-counts   per-day counts in Europe/Berlin over 4 local days, messages next to local midnight.
//   running-sum    per-day counts + runningTotal in Europe/Berlin after 2 messages arrived late with earlier timestamps.
//   top-groups     n=3 with a 2-way tie at the top and one across the cut, messages outside the range (before `from`,
//                  and, adapted here, THREE messages with distinct texts at exactly the exclusive `to` in the
//                  conversation the id tie-break places just below the cut: gx-z, tied with gx-w at the cut; counted,
//                  they lift gx-z into the top n; as the only writes in their UTC month, three leave two visible to an
//                  index that runs one write behind per month; merged into one record they answer a repeated id, which
//                  the distinct-id rule fails) and another user's messages in the same conversations.
// Every probe requires each of its creates to come back with its own valid id (distinct across that probe's writes).
import { distinctValid, qs } from '../_shared/contract.mjs';
// An id the app returned, as a string; null when it is missing or not a non-empty string or finite number.
const idOf = v => ((typeof v === 'string' && v !== '' && v !== '.' && v !== '..') || (typeof v === 'number' && Number.isFinite(v)) ? String(v) : null);
// The conversation the tie-break (count descending, then conversationId) places first below the top n.
const cutOut = T => Object.entries(T.counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[T.expect.length][0];

export const PROBE_CHECKS = ['daily-counts', 'running-sum', 'top-groups'];
// Counts only: rows returned, positions that differ from `want`, and where the first one is. Never a row.
const firstMismatch = (got, want) => {
  const n = Math.max(got.length, want.length);
  let differ = 0, first = 0;
  for (let i = 0; i < n; i++) if (JSON.stringify(got[i]) !== JSON.stringify(want[i])) { differ++; if (!first) first = i + 1; }
  const head = `${got.length} rows returned, ${differ} position(s) differ`;
  return first ? `${head}; the first entry that differs from what the messages written imply is at position ${first}` : `${head}; every entry matches`;
};
const mayTs = i => new Date(Date.parse('2033-05-03T00:00:00.000Z') + i * 5400 * 1000).toISOString();
const aprilTs = i => new Date(Date.parse('2033-04-05T00:00:00.000Z') + i * 5400 * 1000).toISOString();

export function makeProbeTask() {
  return {
    id: 't07-chat-history',
    probe: true,
    checks: PROBE_CHECKS,
    async write(ctx) {
      const { data, state } = ctx;
      // Each create's id (null when missing or invalid) is kept in the list of the probe it belongs to.
      state.ids = { days: [], running: [], top: [] };
      const post = async (list, conv, userId, ts, text = 'probe entry') => { state.ids[list].push(idOf((await ctx.ok('POST', `/conversations/${encodeURIComponent(ctx.id(conv))}/messages`, { body: { userId, role: 'user', text, ts } }, [201]))?.id)); };
      const D = data.days; state.days = ctx.id(D.user);
      for (const [i, [ts]] of D.messages.entries()) await post('days', `pd-${i % 2}`, state.days, ts);
      const R = data.running; state.running = ctx.id(R.user);
      for (const ts of R.inOrder) await post('running', 'pr-a', state.running, ts);
      for (const ts of R.late) await post('running', 'pr-b', state.running, ts);
      const T = data.top; state.top = ctx.id(T.user);
      const left = { ...T.counts }; let t = 0;
      for (const c of T.firstWrite) { await post('top', c, state.top, mayTs(t++)); left[c]--; }
      for (const c of Object.keys(left).sort()) for (; left[c] > 0; left[c]--) await post('top', c, state.top, mayTs(t++));
      // The exclusive `to`: THREE messages at exactly `to`, distinct texts, into the conversation just below the cut. Out
      // of range, so the expected answer does not change; counted, they lift that conversation into the top n. Written
      // right after the in-range messages and BEFORE the out-of-range and other-user writes, so they are never the last
      // writes; and as the only writes in their UTC month, three of them leave two visible to an index that runs one
      // write behind per month.
      for (const text of ['probe entry', 'probe entry (2)', 'probe entry (3)']) await post('top', cutOut(T), state.top, new Date(T.to).toISOString(), text);
      let o = 0;
      for (const [c, n] of Object.entries(T.outOfRange)) for (let i = 0; i < n; i++) await post('top', c, state.top, aprilTs(o++));
      for (const [c, n] of Object.entries(T.otherUser)) for (let i = 0; i < n; i++) await post('top', c, ctx.id(T.other), mayTs(t++));
    },
    async read(ctx) {
      const { data, state } = ctx;
      const activity = async (user, params) => ((await ctx.ok('GET', `/users/${encodeURIComponent(user)}/activity` + qs(params))).days || []);
      await ctx.check('daily-counts', async () => {
        const D = data.days;
        const got = (await activity(state.days, { from: D.from, to: D.to, tz: D.tz })).map(d => ({ date: d.date, messages: d.messages }));
        const idsOk = distinctValid(state.ids.days);
        const pass = idsOk && JSON.stringify(got) === JSON.stringify(D.expect);
        return { pass, detail: `per-day counts for one user in time zone ${D.tz}, from ${D.from} to ${D.to} (${D.messages.length} messages, several close to local midnight): ${firstMismatch(got, D.expect)}; creates with distinct valid ids: ${idsOk ? 'yes' : 'no'}` };
      });
      await ctx.check('running-sum', async () => {
        const R = data.running;
        const got = (await activity(state.running, { from: R.from, to: R.to, tz: R.tz })).map(d => ({ date: d.date, messages: d.messages, runningTotal: d.runningTotal }));
        const idsOk = distinctValid(state.ids.running);
        const pass = idsOk && JSON.stringify(got) === JSON.stringify(R.expect);
        return { pass, detail: `per-day counts with runningTotal for one user in time zone ${R.tz}; ${R.inOrder.length} messages written in time order, then ${R.late.length} more with EARLIER timestamps: ${firstMismatch(got, R.expect)}; creates with distinct valid ids: ${idsOk ? 'yes' : 'no'}` };
      });
      await ctx.check('top-groups', async () => {
        const T = data.top;
        const got = ((await ctx.ok('GET', `/users/${encodeURIComponent(state.top)}/top-conversations` + qs({ from: T.from, to: T.to, n: T.n }))).conversations || [])
          .map(c => ({ conversationId: String(c.conversationId), messages: c.messages, rank: c.rank }));
        // Graded on the full ids the messages were written with: a service that answers bare fixture ids fails.
        const want = T.expect.map(e => ({ ...e, conversationId: ctx.id(e.conversationId) }));
        const idsOk = distinctValid(state.ids.top);
        const pass = idsOk && JSON.stringify(got) === JSON.stringify(want);
        return { pass, detail: `top ${T.n} conversations for one user from ${T.from} to ${T.to} (with tied counts; the user also wrote ${Object.values(T.outOfRange).reduce((s, n) => s + n, 0)} messages before ${T.from} and three at ${T.to}, and another user wrote ${Object.values(T.otherUser).reduce((s, n) => s + n, 0)} messages in range in one of these conversations): ${firstMismatch(got, want)}; creates with distinct valid ids: ${idsOk ? 'yes' : 'no'}` };
      });
    },
  };
}

export function probeSymptoms(r) {
  const lines = (r.checks || []).filter(c => !c.pass).map(c => `- ${c.detail}`);
  if (r.error) lines.unshift(`- the service did not complete the run: ${r.error}`);
  return lines.join('\n');
}
