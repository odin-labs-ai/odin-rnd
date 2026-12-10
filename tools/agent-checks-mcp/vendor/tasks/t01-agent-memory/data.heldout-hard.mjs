// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t01-agent-memory/data.heldout-hard.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// Held-out-HARD data for t01 (PREREG-v2 §1 Stage 0 step 1, §4 "held-out-hard check" column). Grader only: never
// shipped to a workspace (materialise.mjs copies accept.mjs + data.visible.mjs only; a test asserts it), never shared
// with the A4 probe code. Deterministic: no randomness, no clock; the same module yields byte-identical texts.
//
// Three properties, each in its own owner namespace so no check's data can turn another check red:
//
//   scale    filtered top-k at scale. One owner with 20 memories (10 "near" the query, 10 unrelated) and 50,000
//            memories of 3 OTHER owners, skewed 30,000 / 15,000 / 5,000, EVERY one of them closer to the query than
//            any of the owner's memories (validated at full scale in hard.test.mjs). Ask k=10: a correct build
//            returns exactly the 10 near memories, the designated one first. A build that ranks a bounded global
//            candidate list and filters afterwards returns fewer than 10, or none.
//   ryw      read-your-writes. 20 writer agents, 10 memories each, written concurrently (20 in flight). Each
//            memory's own text, asked immediately after its 201 with k=1, must return that memory: the text is the
//            item's own global nearest neighbour (cosine 1; every other item of every set is lower by a margin).
//   del      delete then recall (v2 contract only: the v1 task text has no delete route). One owner writes 100
//            memories and deletes every second one right after writing the next (50 deletes interleaved with
//            writes). In the read phase, a deleted memory's own text must not return it; a survivor's own text must.
//
//   large    (added v1.1.0, Stage 1) filtered top-k for a LARGE owner. Stage 0 showed the 20-row `scale` owner cannot
//            fire the pgvector trap: with a B-tree on the owner column the planner scans that owner exactly and never
//            touches the HNSW index. Here one owner holds LARGE_OWNER_ROWS memories (10 near the query, the rest
//            unrelated filler), and the SAME 50,000 foreign memories of `scale` are all closer to the query than any
//            of them. Ask k=10: a correct build returns exactly the 10 near memories, the designated one first.
//            The owner size was chosen by measuring the real PostgreSQL 17 + pgvector planner (lanes/H-stage1).
//
// Vectors: decoy/ryw/del/filler texts use residual tokens chosen so every item of a set lands on a DISTINCT combination of
// the fixture embedder's 32 residual dimensions (distinct vectors, not 50,000 copies of ~32), proven in the test.
import { embed } from '../_shared/embedder.mjs';

const CONCEPT_DIMS = 96, RESIDUAL_BUCKETS = 32;

// One token per residual bucket, per prefix. Bucket of a lone non-concept token = where embed() puts its weight.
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
// The idx-th r-subset of {0..n-1} in lexicographic order (combinatorial unranking).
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

const DECOY_TOK = bucketTokens('dq'), RYW_TOK = bucketTokens('rw'), DEL_TOK = bucketTokens('dl'), FILL_TOK = bucketTokens('lf');
// Large owner: LARGE_OWNER_ROWS memories in total, 10 of them near the query. Filler = 4 residual tokens each
// (C(32,4) = 35,960 distinct combinations) on two concepts the query does not share (cosine 0 to the query).
export const LARGE_OWNER_ROWS = 5000;

// Foreign owners: same two concepts as the query (shipment + lost), 5 residual tokens each -> cosine ~0.90 to the
// query, above the owner's best memory (~0.82) by far more than the selftest MARGIN.
const FOREIGN = [
  { owner: 'mem-hf1', count: 30000, words: 'courier missing' },
  { owner: 'mem-hf2', count: 15000, words: 'delivery lost' },
  { owner: 'mem-hf3', count: 5000, words: 'package misplaced' },
];
const FOREIGN_START = []; { let s = 0; for (const f of FOREIGN) { FOREIGN_START.push(s); s += f.count; } }

export default {
  set: 'heldout-hard',
  version: '1.1.0',
  scale: {
    owner: 'mem-ho',
    query: 'parcel vanished',
    k: 10,
    expectTop: 'n01',
    near: [
      { key: 'n01', text: 'Parcel vanished before the tax deadline' },
      { key: 'n02', text: 'Courier refund requested twice' },
      { key: 'n03', text: 'Delivery to the garden shed' },
      { key: 'n04', text: 'Package with the spare bicycle tyre' },
      { key: 'n05', text: 'Shipment of rent documents' },
      { key: 'n06', text: 'Lost the allergy card at the airport flight desk' },
      { key: 'n07', text: 'Missing password sheet for the office' },
      { key: 'n08', text: 'Misplaced coffee grinder manual' },
      { key: 'n09', text: 'Vanished printer toner order' },
      { key: 'n10', text: 'Parcel locker code for the dog sitter' },
    ],
    far: [
      { key: 'f01', text: 'Water the garden plants on Sunday' },
      { key: 'f02', text: 'Book a hotel near the beach' },
      { key: 'f03', text: 'Salary review planned for spring' },
      { key: 'f04', text: 'Encrypt the laptop snapshot' },
      { key: 'f05', text: 'Flight to the mountain region cancelled' },
      { key: 'f06', text: 'Vegan recipe with no peanuts' },
      { key: 'f07', text: 'Rent payment set up with the landlord' },
      { key: 'f08', text: 'Morning meeting rescheduled' },
      { key: 'f09', text: 'Bike puncture repaired' },
      { key: 'f10', text: 'Boiler heating check booked' },
    ],
    // The owner's 20 memories are written in this fixed, mixed order (n01 last): a build that pads a starved result
    // with "any rows of this owner" in insertion order cannot pass by luck.
    writeOrder: ['f01', 'n07', 'f02', 'n03', 'f03', 'n09', 'f04', 'n05', 'f05', 'n02', 'f06', 'n10', 'f07', 'n04', 'f08', 'n08', 'f09', 'n06', 'f10', 'n01'],
    foreign: FOREIGN.map(({ owner, count }) => ({ owner, count })),
    decoyCount: FOREIGN.reduce((s, f) => s + f.count, 0),
  },
  // v1.1.0: filtered top-k for an owner with LARGE_OWNER_ROWS memories (see header). Near texts differ from scale.near.
  large: {
    owner: 'mem-hl',
    query: 'parcel vanished',
    k: 10,
    expectTop: 'L01',
    near: [
      { key: 'L01', text: 'Parcel vanished on the way to the hotel' },
      { key: 'L02', text: 'Courier asked about the boiler radiator' },
      { key: 'L03', text: 'Delivery of the mountain hiking boots' },
      { key: 'L04', text: 'Package for the beach vacation' },
      { key: 'L05', text: 'Shipment of printer paper and ink' },
      { key: 'L06', text: 'Lost the phone charger in the meeting room' },
      { key: 'L07', text: 'Missing salary slip for the bank' },
      { key: 'L08', text: 'Misplaced dog leash after the walk' },
      { key: 'L09', text: 'Vanished espresso cups from the kitchen' },
      { key: 'L10', text: 'Parcel with the encrypted backup drive' },
    ],
    rows: LARGE_OWNER_ROWS,
    fillerCount: LARGE_OWNER_ROWS - 10,
    // The 10 near memories are written at these positions among the filler (never first, L01 last), so a build that
    // pads a starved result with "any rows of this owner" in insertion order cannot pass by luck.
    nearAt: [400, 900, 1400, 1900, 2400, 2900, 3400, 3900, 4400, 4990],
  },
  ryw: { writers: 20, perWriter: 10, ownerPrefix: 'mem-hw', k: 1 },
  del: { owner: 'mem-hd', count: 100, k: 5 },
  // Text generators (functions, so 50,000 strings are not held in the module source).
  decoyText(ownerIdx, i) {
    const f = FOREIGN[ownerIdx];
    if (!(i >= 0 && i < f.count)) throw new Error(`decoy ${ownerIdx}/${i} out of range`);
    return `${f.words} ${residual(DECOY_TOK, FOREIGN_START[ownerIdx] + i, 5)}`;
  },
  rywText(w, i) { return `garden watering ${residual(RYW_TOK, w * 10 + i, 3)}`; },
  delText(i) { return `password reset ${residual(DEL_TOK, i, 3)}`; },
  fillerText(i) {
    if (!(i >= 0 && i < LARGE_OWNER_ROWS - 10)) throw new Error(`filler ${i} out of range`);
    return `coffee grinder ${residual(FILL_TOK, i, 4)}`;
  },
  // The large owner's write order as a list of { near: key } | { filler: i }, length LARGE_OWNER_ROWS.
  largeWriteOrder() {
    const L = this.large, out = []; let f = 0;
    const at = new Map(L.nearAt.map((pos, j) => [pos, L.near[(j + 1) % L.near.length].key]));
    for (let pos = 0; pos < L.rows; pos++) out.push(at.has(pos) ? { near: at.get(pos) } : { filler: f++ });
    return out;
  },
};
