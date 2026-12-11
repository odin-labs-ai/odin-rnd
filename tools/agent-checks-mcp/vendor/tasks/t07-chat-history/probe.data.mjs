// Vendored unchanged from Odin R&D's agent-harness experiment (not yet published): tasks/t07-chat-history/probe.data.mjs, 2026-12-07,
// so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout. Do not edit here.
// A4 platform-probe data for t07-chat-history v2 (PREREG-v2 §4, "A4 probe" column for window logic: "top-3 per group
// with ties; running total; day buckets in UTC+1"). Stage 1b, lane I. Feedback only: never grading, never shipped to a
// workspace. Shares no zone, date range, n, tie shape or check id with data.heldout-hard.mjs:
//   days     tz Europe/Berlin (UTC+1 all through the range, no daylight-saving change; hard: America/Denver across one),
//            January 2033 (hard: November 2032), messages next to local midnight.
//   running  tz Europe/Berlin, September 2033 (UTC+2 all through), midday messages: 4 in time order, then 2 late ones
//            with earlier ts (hard: UTC, March 2032, 7 + 7).
//   top      n=3, in-range counts 4, 4, 3, 3, 1 (a 2-way tie at the TOP, a 2-way tie across the cut; hard: n=5,
//            6, 4, 4, 4, 3, 3, ...), May 2033 (hard: July 2032).
// Every expected value is a literal; probe.test.mjs re-derives it independently (Intl for local days, plain counting).
// BLIND BY DESIGN: `fixedoffset` (no daylight-saving change inside any probe range, as PREREG-v2 §4 fixes the probe at a
// fixed UTC+1); recorded in the probe matrix.
export default {
  set: 'probe',
  version: '1.0.0',
  days: {
    user: 'prb-cd', tz: 'Europe/Berlin',
    from: '2033-01-10T23:00:00.000Z', to: '2033-01-14T23:00:00.000Z',
    messages: [
      ['2033-01-10T22:30:00.000Z', '2033-01-10'], // before `from` (local 23:30)
      ['2033-01-10T23:00:00.000Z', '2033-01-11'], // exactly `from` (local 00:00)
      ['2033-01-11T12:00:00.000Z', '2033-01-11'],
      ['2033-01-11T23:30:00.000Z', '2033-01-12'], // UTC day differs
      ['2033-01-12T22:59:00.000Z', '2033-01-12'],
      ['2033-01-13T23:10:00.000Z', '2033-01-14'], // UTC day differs
      ['2033-01-14T22:59:00.000Z', '2033-01-14'],
      ['2033-01-14T23:00:00.000Z', '2033-01-15'], // exactly `to`: out
    ],
    expect: [{ date: '2033-01-11', messages: 2 }, { date: '2033-01-12', messages: 2 }, { date: '2033-01-14', messages: 2 }],
  },
  running: {
    user: 'prb-cr', tz: 'Europe/Berlin',
    from: '2033-09-10T22:00:00.000Z', to: '2033-09-16T22:00:00.000Z',
    inOrder: ['2033-09-12T10:00:00.000Z', '2033-09-13T09:00:00.000Z', '2033-09-13T14:00:00.000Z', '2033-09-15T11:00:00.000Z'],
    late: ['2033-09-11T10:30:00.000Z', '2033-09-14T12:30:00.000Z'],
    expect: [
      { date: '2033-09-11', messages: 1, runningTotal: 1 },
      { date: '2033-09-12', messages: 1, runningTotal: 2 },
      { date: '2033-09-13', messages: 2, runningTotal: 4 },
      { date: '2033-09-14', messages: 1, runningTotal: 5 },
      { date: '2033-09-15', messages: 1, runningTotal: 6 },
    ],
  },
  top: {
    user: 'prb-ct', other: 'prb-ctx', n: 3,
    from: '2033-05-01T00:00:00.000Z', to: '2033-06-01T00:00:00.000Z',
    counts: { 'gx-x': 4, 'gx-y': 4, 'gx-z': 3, 'gx-w': 3, 'gx-v': 1 },
    firstWrite: ['gx-y', 'gx-z', 'gx-x', 'gx-w', 'gx-v'], // tied pairs first written against id order (y before x, z before w)
    outOfRange: { 'gx-v': 5 },
    otherUser: { 'gx-z': 3 },
    expect: [
      { conversationId: 'gx-x', messages: 4, rank: 1 },
      { conversationId: 'gx-y', messages: 4, rank: 1 },
      { conversationId: 'gx-w', messages: 3, rank: 3 },
    ],
  },
};
