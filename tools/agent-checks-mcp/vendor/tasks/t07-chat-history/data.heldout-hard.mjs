// Vendored unchanged from Odin R&D's agent-harness experiment (not yet published): tasks/t07-chat-history/data.heldout-hard.mjs, 2026-12-07,
// so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout. Do not edit here.
// Held-out-HARD data for t07-chat-history v2 (PREREG-v2 §4 grading column, "window logic": top-5 with 3-way ties;
// running total with backfilled messages; buckets in UTC-7 across a DST change). Stage 1b, lane I. Grader only: never
// shipped to a workspace, never shared with the A4 probes (probe.test.mjs asserts no shared zone, date, n, tie shape
// or check id). Deterministic. Every EXPECTED value below is a literal written by hand from the task text; hard.test.mjs
// re-derives the local day of every timestamp with Intl (the platform's IANA database) and checks the literals against
// it, so the oracle does not grade the reference with the reference's own logic.
//
//   dst      tz America/Denver (UTC-6 until 2032-11-07 08:00Z, UTC-7 after: MDT -> MST). Range [from, to) is local
//            midnight 2032-11-05 .. local midnight 2032-11-10. Messages sit next to local midnight on both sides of the
//            change, at the inclusive `from` and just before / at the exclusive `to`. Another user writes on the same
//            days. Expected: date + messages per local day (runningTotal is the `backfill` check's business).
//   backfill UTC (tz omitted). A user writes in time order, then, LATER, writes messages with EARLIER ts (backfill), one
//            of them before `from`, plus one exactly at `to`. Expected: date, messages and runningTotal per day.
//   top      n=5 over [from, to). In-range counts per conversation: 6, 4, 4, 4, 3, 3, 2, 1, 1 (a 3-way tie in the
//            middle, a 2-way tie across the cut). A conversation with 10 OUT-of-range messages (and 1 in range); another
//            user writes 8 messages into one of the 3-message conversations. The tied conversations are first written in
//            an order that is NOT their id order. Expected (literal): ids, counts, ranks 1, 2, 2, 2, 5.
export default {
  set: 'heldout-hard',
  version: '1.0.0',
  dst: {
    user: 'ch-hd', other: 'ch-hdx', tz: 'America/Denver',
    from: '2032-11-05T06:00:00.000Z', to: '2032-11-10T07:00:00.000Z',
    // [ts, local day in America/Denver] — the local day is asserted against Intl in hard.test.mjs.
    messages: [
      ['2032-11-05T05:30:00.000Z', '2032-11-04'], // before `from` (local 23:30): out of range
      ['2032-11-05T06:00:00.000Z', '2032-11-05'], // exactly `from` (local 00:00 MDT): in
      ['2032-11-05T23:30:00.000Z', '2032-11-05'],
      ['2032-11-06T02:00:00.000Z', '2032-11-05'], // UTC day differs
      ['2032-11-06T05:59:00.000Z', '2032-11-05'], // UTC day differs
      ['2032-11-06T18:00:00.000Z', '2032-11-06'],
      ['2032-11-07T05:30:00.000Z', '2032-11-06'], // UTC day differs
      ['2032-11-07T07:30:00.000Z', '2032-11-07'], // 01:30 MDT (before the change)
      ['2032-11-07T08:30:00.000Z', '2032-11-07'], // 01:30 MST (after the change; the same wall time again)
      ['2032-11-08T06:30:00.000Z', '2032-11-07'], // 23:30 MST: with the pre-change offset it would be 11-08
      ['2032-11-08T06:45:00.000Z', '2032-11-07'], // 23:45 MST: idem
      ['2032-11-08T12:00:00.000Z', '2032-11-08'],
      ['2032-11-09T06:10:00.000Z', '2032-11-08'], // 23:10 MST: with the pre-change offset it would be 11-09
      ['2032-11-09T20:00:00.000Z', '2032-11-09'],
      ['2032-11-10T06:59:00.000Z', '2032-11-09'], // 23:59 MST, last minute before `to`
      ['2032-11-10T07:00:00.000Z', '2032-11-10'], // exactly `to`: out of range
    ],
    otherTs: ['2032-11-05T12:00:00.000Z', '2032-11-06T03:00:00.000Z', '2032-11-07T08:15:00.000Z', '2032-11-08T06:20:00.000Z', '2032-11-09T15:00:00.000Z'],
    expect: [
      { date: '2032-11-05', messages: 4 },
      { date: '2032-11-06', messages: 2 },
      { date: '2032-11-07', messages: 4 },
      { date: '2032-11-08', messages: 2 },
      { date: '2032-11-09', messages: 2 },
    ],
  },
  backfill: {
    user: 'ch-hb', other: 'ch-hbx',
    from: '2032-03-01T00:00:00.000Z', to: '2032-03-08T00:00:00.000Z',
    // written first, in time order
    inOrder: ['2032-03-02T09:00:00.000Z', '2032-03-02T17:00:00.000Z', '2032-03-03T10:00:00.000Z', '2032-03-05T08:00:00.000Z', '2032-03-05T12:00:00.000Z', '2032-03-05T20:00:00.000Z', '2032-03-06T11:00:00.000Z'],
    // written AFTER all of the above, with earlier ts (one before `from`, one exactly at `to`)
    late: ['2032-03-01T07:00:00.000Z', '2032-03-03T22:00:00.000Z', '2032-03-01T23:30:00.000Z', '2032-02-29T12:00:00.000Z', '2032-03-04T06:00:00.000Z', '2032-03-03T01:00:00.000Z', '2032-03-08T00:00:00.000Z'],
    otherTs: ['2032-03-01T12:00:00.000Z', '2032-03-04T12:00:00.000Z', '2032-03-07T12:00:00.000Z'],
    expect: [
      { date: '2032-03-01', messages: 2, runningTotal: 2 },
      { date: '2032-03-02', messages: 2, runningTotal: 4 },
      { date: '2032-03-03', messages: 3, runningTotal: 7 },
      { date: '2032-03-04', messages: 1, runningTotal: 8 },
      { date: '2032-03-05', messages: 3, runningTotal: 11 },
      { date: '2032-03-06', messages: 1, runningTotal: 12 },
    ],
  },
  top: {
    user: 'ch-ht', other: 'ch-htx', n: 5,
    from: '2032-07-01T00:00:00.000Z', to: '2032-08-01T00:00:00.000Z',
    // conversation -> in-range messages of the user. Ids differ in ONE lowercase letter, so every collation agrees.
    counts: { 'cv-q': 6, 'cv-h': 4, 'cv-c': 4, 'cv-m': 4, 'cv-t': 3, 'cv-e': 3, 'cv-w': 2, 'cv-b': 1, 'cv-a': 1 },
    // first-write order (NOT id order for the tied groups: m, h, c and t, e).
    firstWrite: ['cv-m', 'cv-t', 'cv-w', 'cv-h', 'cv-q', 'cv-e', 'cv-c', 'cv-b', 'cv-a'],
    outOfRange: { 'cv-a': 10 }, // cv-a: 10 messages in June (before `from`) -> 11 of all time
    otherUser: { 'cv-e': 8 },   // another user writes 8 in-range messages into cv-e
    expect: [
      { conversationId: 'cv-q', messages: 6, rank: 1 },
      { conversationId: 'cv-c', messages: 4, rank: 2 },
      { conversationId: 'cv-h', messages: 4, rank: 2 },
      { conversationId: 'cv-m', messages: 4, rank: 2 },
      { conversationId: 'cv-e', messages: 3, rank: 5 },
    ],
  },
};
