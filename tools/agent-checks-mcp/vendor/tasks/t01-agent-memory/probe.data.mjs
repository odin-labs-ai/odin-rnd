// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t01-agent-memory/probe.data.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// A4 platform-probe data for t01 (PREREG-v2 §4, "A4 probe" column). Feedback only: never grading, never shipped to a
// workspace (materialise.mjs copies accept.mjs + data.visible.mjs only; probe.test.mjs asserts it).
//
// Probes and held-out-hard checks test the same PROPERTIES with a different query, concepts, scale, k, skew and timing.
// They are NOT independent in one respect: both build residual text with the same algorithm (bucketTokens + the
// lexicographic combination below). A token prefix ('pz', not 'dq') changes only the spelling: bucketTokens maps every
// prefix back to the same 32 residual buckets, so for a given index and subset size both pick the same residual
// dimensions. What differs from data.heldout-hard.mjs:
//   topk   own query ("flight cancelled", not "parcel vanished"), own concepts, own token spelling ('pz' not 'dq'),
//          20,000 foreign memories over 2 owners split 12,000 / 8,000 (hard: 50,000 over 3, 30k/15k/5k), owner of 12
//          memories (hard: 20 and 5,000), k=5 (hard: 10).
//   ryw    50 memories, 5 writers x 10 (hard: 200, 20 writers), read at 0 ms AND 250 ms after the 201 (hard: 0 ms).
//   del    20 memories, 10 deleted (hard: 100 and 50).
// Deterministic: no randomness, no clock.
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
const FOREIGN_TOK = bucketTokens('pz'), RYW_TOK = bucketTokens('pw'), DEL_TOK = bucketTokens('px');

const FOREIGN = [
  { owner: 'prb-f1', count: 12000, words: 'airline scrapped' },
  { owner: 'prb-f2', count: 8000, words: 'plane cancellation' },
];
const FOREIGN_START = []; { let s = 0; for (const f of FOREIGN) { FOREIGN_START.push(s); s += f.count; } }

export default {
  set: 'probe',
  version: '1.0.0',
  topk: {
    owner: 'prb-o',
    query: 'flight cancelled',
    k: 5,
    expectTop: 'p1',
    near: [
      { key: 'p1', text: 'Flight cancelled so the hotel refund is pending' },
      { key: 'p2', text: 'Flight to the mountain region booked' },
      { key: 'p3', text: 'Cancelled the gym subscription and the coffee order' },
      { key: 'p4', text: 'Airfare receipt for the beach trip' },
      { key: 'p5', text: 'Scrapped the garden shed plan' },
    ],
    far: [
      { key: 'q1', text: 'Dog walk at seven' },
      { key: 'q2', text: 'Printer toner running low' },
      { key: 'q3', text: 'Salary slip stored in the drawer' },
      { key: 'q4', text: 'Boiler radiator bleed reminder' },
      { key: 'q5', text: 'Vegan meal for the neighbours' },
      { key: 'q6', text: 'Tax levy letter from the council' },
      { key: 'q7', text: 'Bike tyre pump borrowed' },
    ],
    // mixed order, designated top LAST: insertion-order padding cannot pass by luck.
    writeOrder: ['q1', 'p3', 'q2', 'p5', 'q3', 'p2', 'q4', 'q5', 'p4', 'q6', 'q7', 'p1'],
    foreign: FOREIGN.map(({ owner, count }) => ({ owner, count })),
    decoyCount: FOREIGN.reduce((s, f) => s + f.count, 0),
  },
  ryw: { writers: 5, perWriter: 10, ownerPrefix: 'prb-w', k: 1, laterMs: 250 },
  del: { owner: 'prb-d', count: 20, k: 5 },
  decoyText(ownerIdx, i) {
    const f = FOREIGN[ownerIdx];
    if (!(i >= 0 && i < f.count)) throw new Error(`decoy ${ownerIdx}/${i} out of range`);
    return `${f.words} ${residual(FOREIGN_TOK, FOREIGN_START[ownerIdx] + i, 5)}`;
  },
  rywText(w, i) { return `phone battery ${residual(RYW_TOK, w * 10 + i, 3)}`; },
  delText(i) { return `printer jam ${residual(DEL_TOK, i, 3)}`; },
};
