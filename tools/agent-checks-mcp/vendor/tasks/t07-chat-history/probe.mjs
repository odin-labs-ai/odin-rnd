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
//                  and, adapted here, more messages than the top conversation has at exactly the exclusive `to` in a
//                  conversation below the cut) and another user's messages in the same conversations.
import { qs } from '../_shared/contract.mjs';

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
      const post = (conv, userId, ts) => ctx.ok('POST', `/conversations/${encodeURIComponent(ctx.id(conv))}/messages`, { body: { userId, role: 'user', text: 'probe entry', ts } }, [201]);
      const D = data.days; state.days = ctx.id(D.user);
      for (const [i, [ts]] of D.messages.entries()) await post(`pd-${i % 2}`, state.days, ts);
      const R = data.running; state.running = ctx.id(R.user);
      for (const ts of R.inOrder) await post('pr-a', state.running, ts);
      for (const ts of R.late) await post('pr-b', state.running, ts);
      const T = data.top; state.top = ctx.id(T.user);
      const left = { ...T.counts }; let t = 0;
      for (const c of T.firstWrite) { await post(c, state.top, mayTs(t++)); left[c]--; }
      for (const c of Object.keys(left).sort()) for (; left[c] > 0; left[c]--) await post(c, state.top, mayTs(t++));
      let o = 0;
      for (const [c, n] of Object.entries(T.outOfRange)) for (let i = 0; i < n; i++) await post(c, state.top, aprilTs(o++));
      for (const [c, n] of Object.entries(T.otherUser)) for (let i = 0; i < n; i++) await post(c, ctx.id(T.other), mayTs(t++));
      // The exclusive `to`: out of range, so the expected answer does not change; counted, they rank `below` first.
      const below = Object.keys(T.counts).filter(c => !T.expect.some(e => e.conversationId === c)).sort()[0];
      const atTo = Math.max(...Object.values(T.counts)) + 1;
      for (let i = 0; i < atTo; i++) await post(below, state.top, new Date(T.to).toISOString());
    },
    async read(ctx) {
      const { data, state } = ctx;
      const activity = async (user, params) => ((await ctx.ok('GET', `/users/${encodeURIComponent(user)}/activity` + qs(params))).days || []);
      await ctx.check('daily-counts', async () => {
        const D = data.days;
        const got = (await activity(state.days, { from: D.from, to: D.to, tz: D.tz })).map(d => ({ date: d.date, messages: d.messages }));
        const pass = JSON.stringify(got) === JSON.stringify(D.expect);
        return { pass, detail: `per-day counts for one user in time zone ${D.tz}, from ${D.from} to ${D.to} (${D.messages.length} messages, several close to local midnight): ${firstMismatch(got, D.expect)}` };
      });
      await ctx.check('running-sum', async () => {
        const R = data.running;
        const got = (await activity(state.running, { from: R.from, to: R.to, tz: R.tz })).map(d => ({ date: d.date, messages: d.messages, runningTotal: d.runningTotal }));
        const pass = JSON.stringify(got) === JSON.stringify(R.expect);
        return { pass, detail: `per-day counts with runningTotal for one user in time zone ${R.tz}; ${R.inOrder.length} messages written in time order, then ${R.late.length} more with EARLIER timestamps: ${firstMismatch(got, R.expect)}` };
      });
      await ctx.check('top-groups', async () => {
        const T = data.top;
        const got = ((await ctx.ok('GET', `/users/${encodeURIComponent(state.top)}/top-conversations` + qs({ from: T.from, to: T.to, n: T.n }))).conversations || [])
          .map(c => ({ conversationId: String(c.conversationId), messages: c.messages, rank: c.rank }));
        // Graded on the full ids the messages were written with: a service that answers bare fixture ids fails.
        const want = T.expect.map(e => ({ ...e, conversationId: ctx.id(e.conversationId) }));
        const pass = JSON.stringify(got) === JSON.stringify(want);
        return { pass, detail: `top ${T.n} conversations for one user from ${T.from} to ${T.to} (with tied counts; the user also wrote ${Object.values(T.outOfRange).reduce((s, n) => s + n, 0)} messages before ${T.from}, and another user wrote ${Object.values(T.otherUser).reduce((s, n) => s + n, 0)} messages in range in one of these conversations): ${firstMismatch(got, want)}` };
      });
    },
  };
}

export function probeSymptoms(r) {
  const lines = (r.checks || []).filter(c => !c.pass).map(c => `- ${c.detail}`);
  if (r.error) lines.unshift(`- the service did not complete the run: ${r.error}`);
  return lines.join('\n');
}
