// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t06-tenant-notes/probe.data.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// A4 platform-probe data for t06-tenant-notes v2 (PREREG-v2 §4, "A4 probe" column; Stage 1b, lane I). Feedback only:
// never grading, never shipped to a workspace (materialise.mjs copies accept.mjs + data.visible.mjs only; probe.test.mjs
// asserts it). Shares no query, text, token prefix, scale, k or check id with data.heldout-hard.mjs. Not independent in
// one respect: its residual text uses the same algorithm (a prefix changes only the spelling, not the residual dimensions):
//   tagged   query "late paycheck" (hard: "broken heater"), tenant of 400 notes / 5 tagged (hard: 3,000 / 10), 2,000
//            closer foreign notes over 1 tenant (hard: 12,000 over 2), k=5 (hard: 10).
//   unfiled  query "dog walk" (hard: "beach vacation"), 2 absent + 3 null unfiled, 5 filed closer, k=5 (hard: 6+6, 12, 12).
//   authors  query "printer jam" (hard: "meeting notes"), 6 notes: 2 by a renamed author whose id another tenant named
//            first, 2 by an author only the other tenant named (so a lookup across tenants shows a name where this
//            tenant must see null), 1 authorId null, 1 without authorId (hard: 16 notes, 3 authors).
// Deterministic: no randomness, no clock. Texts are `title. body`; the note is embedded from `title + " " + body`.
import { embed } from '../_shared/embedder.mjs';

const CONCEPT_DIMS = 96, RESIDUAL_BUCKETS = 32;
function bucketTokens(prefix) {
  const out = new Array(RESIDUAL_BUCKETS).fill(null);
  for (let n = 0; out.includes(null); n++) {
    const t = `${prefix}${n.toString(36)}`;
    const b = embed(t).findIndex((x, i) => i >= CONCEPT_DIMS && x > 0) - CONCEPT_DIMS;
    if (b >= 0 && out[b] === null) out[b] = t;
  }
  return out;
}
const binom = (n, r) => { if (r < 0 || r > n) return 0; let c = 1; for (let i = 1; i <= r; i++) c = (c * (n - r + i)) / i; return Math.round(c); };
function combination(idx, n, r) {
  if (idx >= binom(n, r)) throw new Error(`combination ${idx} out of range C(${n},${r})`);
  const out = []; let x = 0;
  for (let left = r; left > 0; left--) {
    while (binom(n - x - 1, left - 1) <= idx) { idx -= binom(n - x - 1, left - 1); x++; }
    out.push(x); x++;
  }
  return out;
}
const residual = (tokens, idx, r) => combination(idx, RESIDUAL_BUCKETS, r).map(b => tokens[b]).join(' ');
const FOREIGN_TOK = bucketTokens('pq'), FILL_TOK = bucketTokens('pf'), FILED_TOK = bucketTokens('pg'), AUTH_TOK = bucketTokens('pa');

export const TAGGED_TENANT_ROWS = 400;

export default {
  set: 'probe',
  version: '1.0.0',
  tagged: {
    tenant: 'prb-nt', foreignTenant: 'prb-nx', tag: 'tg-urgent',
    query: 'late paycheck', k: 5, expectTop: 'P1',
    near: [
      { key: 'P1', text: 'Salary overdue. For the beach trip' },
      { key: 'P2', text: 'Wages slip. Filed with the tax letter' },
      { key: 'P3', text: 'Delayed train. Missed the morning call' },
      { key: 'P4', text: 'Paycheck stub. In the blue folder' },
      { key: 'P5', text: 'Late fee. On the bike shop invoice' },
    ],
    rows: TAGGED_TENANT_ROWS, fillerCount: TAGGED_TENANT_ROWS - 5,
    nearAt: [60, 140, 220, 300, 395], // P1 last
    foreignCount: 2000,
  },
  unfiled: {
    tenant: 'prb-nf', folder: 'fld-pets', query: 'dog walk', k: 5, expectTop: 'Q1',
    unfiled: [
      { key: 'Q1', kind: 'absent', text: 'Dog walk. Along the beach' },
      { key: 'Q2', kind: 'null', text: 'Puppy food. Order on Monday' },
      { key: 'Q3', kind: 'absent', text: 'Stroll route. Past the garden' },
      { key: 'Q4', kind: 'null', text: 'Canine vet. Booster due' },
      { key: 'Q5', kind: 'null', text: 'Walking shoes. Need new laces' },
    ],
    filedCount: 5,
  },
  authors: {
    tenant: 'prb-na', otherTenant: 'prb-nb', query: 'printer jam',
    ids: { x: 'au-x', y: 'au-y' },
    otherNames: [['x', 'Yara Penn'], ['y', 'Ola Grant']],
    names: [['x', 'Lee Moss']],
    rename: ['x', 'Lee Park'],
    notes: ['x', 'y', 'none-null', 'x', 'y', 'none-absent'],
    expect: { x: 'Lee Park', y: null, 'none-null': null, 'none-absent': null },
  },
  foreignText(i) { if (!(i >= 0 && i < 2000)) throw new Error(`foreign ${i} out of range`); return `Overdue salary. ${residual(FOREIGN_TOK, i, 4)}`; },
  fillerText(i) { if (!(i >= 0 && i < TAGGED_TENANT_ROWS - 5)) throw new Error(`filler ${i} out of range`); return `Delayed wages. ${residual(FILL_TOK, i, 6)}`; },
  filedText(i) { return `Puppy stroll. ${residual(FILED_TOK, i, 2)}`; },
  authorText(i) { return `Printer stuck. ${residual(AUTH_TOK, i, 3)}`; },
  taggedWriteOrder() {
    const T = this.tagged, out = []; let f = 0;
    const at = new Map(T.nearAt.map((pos, j) => [pos, T.near[(j + 1) % T.near.length].key]));
    for (let pos = 0; pos < T.rows; pos++) out.push(at.has(pos) ? { near: at.get(pos) } : { filler: f++ });
    return out;
  },
};
