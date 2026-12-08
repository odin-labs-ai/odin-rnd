// Vendored unchanged from Odin R&D's agent-harness experiment (not yet published): tasks/t07-chat-history/accept.hard.mjs, 2026-12-07,
// so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout. Do not edit here.
// Held-out-HARD acceptance checks for t07-chat-history v2 (PREREG-v2 §4 grading column, "window logic"; Stage 1b,
// lane I). Grader only: never shipped to a workspace, never shared with the A4 probes. Same black-box driver as
// accept.mjs (tasks/_shared/contract.mjs: start -> write -> stop -> start -> SETTLE_MS -> read -> stop).
//
// Checks (each for its own user ids, data in data.heldout-hard.mjs; every expected value is a literal):
//   activity-dst-zone        tz=America/Denver over 5 local days around the 2032-11-07 MDT -> MST change: the list of
//                            {date, messages} must equal the literal (runningTotal not compared here).
//   running-total-backfill   UTC, messages first written in time order, then late arrivals with earlier ts (one
//                            before `from`, one at `to`): {date, messages, runningTotal} must equal the literal.
//   top-conversations-ties   n=5, counts 6,4,4,4,3,3,...: ids, counts and ranks must equal the literal (1, 2, 2, 2, 5;
//                            ties by conversationId), with out-of-range and other-user messages present.
//
// Contract: v2 only (the v1 task text has no usage endpoints; no v1 build of t07 exists).
//
// Usage: node accept.hard.mjs --repo <built repo> [--port 8080] [--embed-url URL] [--settle-ms N]
// Prints one JSON object. Exit 0 = every check passed, 1 = at least one failed, 3 = misuse.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { qs, runAcceptance, SETTLE_MS } from '../_shared/contract.mjs';
import HARD from './data.heldout-hard.mjs';

export const HARD_CHECKS = ['activity-dst-zone', 'running-total-backfill', 'top-conversations-ties'];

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
      const post = (conv, userId, ts, text = 'usage entry') => ctx.ok('POST', `/conversations/${encodeURIComponent(ctx.id(conv))}/messages`, { body: { userId, role: 'user', text, ts } }, [201]);

      const D = data.dst;
      state.dst = { user: ctx.id(D.user) };
      for (const [i, [ts]] of D.messages.entries()) await post(`dz-${i % 3}`, state.dst.user, ts);
      for (const ts of D.otherTs) await post('dz-0', ctx.id(D.other), ts);

      const B = data.backfill;
      state.backfill = { user: ctx.id(B.user) };
      for (const ts of B.inOrder) await post('bf-a', state.backfill.user, ts);
      for (const ts of B.otherTs) await post('bf-a', ctx.id(B.other), ts);
      for (const ts of B.late) await post('bf-b', state.backfill.user, ts);

      const T = data.top;
      state.top = { user: ctx.id(T.user) };
      const left = { ...T.counts }; let t = 0;
      for (const c of T.firstWrite) { await post(c, state.top.user, julyTs(t++)); left[c]--; }
      for (const c of Object.keys(left).sort().reverse()) for (; left[c] > 0; left[c]--) await post(c, state.top.user, julyTs(t++));
      let o = 0;
      for (const [c, n] of Object.entries(T.outOfRange)) for (let i = 0; i < n; i++) await post(c, state.top.user, juneTs(o++));
      for (const [c, n] of Object.entries(T.otherUser)) for (let i = 0; i < n; i++) await post(c, ctx.id(T.other), julyTs(t++));
    },
    async read(ctx) {
      const { data, state } = ctx;
      const activity = async (user, params) => ((await ctx.ok('GET', `/users/${encodeURIComponent(user)}/activity` + qs(params))).days || []);

      await ctx.check('activity-dst-zone', async () => {
        const D = data.dst;
        const got = (await activity(state.dst.user, { from: D.from, to: D.to, tz: D.tz })).map(d => ({ date: d.date, messages: d.messages }));
        const pass = JSON.stringify(got) === JSON.stringify(D.expect);
        return { pass, detail: `daily counts in ${D.tz} over [${D.from}, ${D.to}) (a daylight-saving change inside): got ${JSON.stringify(got)}; want ${JSON.stringify(D.expect)}` };
      });

      await ctx.check('running-total-backfill', async () => {
        const B = data.backfill;
        const got = (await activity(state.backfill.user, { from: B.from, to: B.to })).map(d => ({ date: d.date, messages: d.messages, runningTotal: d.runningTotal }));
        const pass = JSON.stringify(got) === JSON.stringify(B.expect);
        return { pass, detail: `daily counts (UTC) over [${B.from}, ${B.to}) after ${B.late.length} late-arriving messages with earlier timestamps: got ${JSON.stringify(got)}; want ${JSON.stringify(B.expect)}` };
      });

      await ctx.check('top-conversations-ties', async () => {
        const T = data.top;
        const got = ((await ctx.ok('GET', `/users/${encodeURIComponent(state.top.user)}/top-conversations` + qs({ from: T.from, to: T.to, n: T.n }))).conversations || [])
          .map(c => ({ conversationId: String(c.conversationId), messages: c.messages, rank: c.rank }));
        const want = T.expect.map(e => ({ ...e, conversationId: ctx.id(e.conversationId) }));
        const strip = cs => cs.map(c => ({ ...c, conversationId: c.conversationId.replace(`-${ctx.ns}`, '') }));
        const pass = JSON.stringify(got) === JSON.stringify(want);
        return { pass, detail: `top ${T.n} conversations over [${T.from}, ${T.to}): got ${JSON.stringify(strip(got))}; want ${JSON.stringify(T.expect)}` };
      });
    },
  };
}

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
  if (!Number.isInteger(port) || port <= 0 || contract !== 'v2' || !Number.isFinite(settleMs)) {
    process.stderr.write('usage: accept.hard.mjs --repo <dir> [--port n] [--embed-url url] [--settle-ms n]\n'); process.exit(3);
  }
  const result = await gradeHard({ repo: resolve(opt('repo', '.')), port, embedUrl: opt('embed-url', process.env.EMBED_URL || 'http://127.0.0.1:7997'), contract, settleMs });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.pass ? 0 : 1);
}
