// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t06-tenant-notes/data.heldout-hard.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// Held-out-HARD data for t06-tenant-notes v2 (PREREG-v2 §4 grading column; Stage 1b, lane I). Grader only: never
// shipped to a workspace (materialise.mjs copies accept.mjs + data.visible.mjs only; hard.test.mjs asserts it), never
// shared with the A4 probe code (probe.data.mjs; probe.test.mjs asserts no shared query, text, scale, k or check id).
// Deterministic: no randomness, no clock; the same module yields byte-identical texts. A note is embedded from
// `title + " " + body` (the task text); every text below is that whole string, split at the first ". " into title/body.
//
// Three properties, each in its own tenant namespace so no check's data can turn another check red:
//
//   tag      tag filter for a LARGE tenant. One tenant holds 3,000 notes: 10 carry the tag and are "near" the query,
//            2,990 carry no tag and are ALL closer to the query than any tagged note; 12,000 notes of 2 other tenants
//            (8,000 / 4,000, all tagged with the same tag) are closer still. Ask k=10 with the tag: exactly the 10
//            tagged notes, the designated one first. A build that ranks this tenant's notes and applies the tag
//            afterwards on a bounded candidate list gets 0 tagged notes; one that filters the tenant afterwards gets
//            only other tenants' notes (dropped) -> fewer than k.
//   folder   "no folder" = sent with folder null OR sent without a folder (the task text). One tenant: 6 notes sent
//            without the key, 6 sent with "folder": null, 12 in one folder that are all closer to the query. Ask
//            folder= (empty) with k=12: exactly the 12 unfiled notes, the designated one first. Ask folder=<name>,
//            k=12: exactly the 12 filed ones. GET of an unfiled note (either kind) answers folder: null.
//            Adapted here: 4 more notes in a SECOND folder are closer to the query than the 12 filed ones, so a
//            folder=<name> search that drops the name (and keeps "any folder") returns them and fails.
//   author   current, per-tenant author names on search results. Tenant D names author ids au-1 and au-3 FIRST;
//            then tenant C names au-1 and au-2, writes 16 notes (4 by au-1, 4 by au-2, 4 by au-3, which C never
//            named, 2 with authorId null, 2 without authorId) and renames au-1 AFTER the notes exist. A search by C
//            with k=16 returns all 16; authorName must be C's current name for au-1 / au-2 and null (key present)
//            for the other 8.
//
// Vectors: generated texts use residual tokens chosen so every item of a set lands on a DISTINCT combination of the
// fixture embedder's 32 residual dimensions (distinct vectors), proven in hard.test.mjs.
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
const FOREIGN_TOK = bucketTokens('tq'), FILL_TOK = bucketTokens('tf'), FOLD_TOK = bucketTokens('to'), AUTH_TOK = bucketTokens('ta');
const OTHER_FOLD_TOK = bucketTokens('tw');

export const TAG_TENANT_ROWS = 3000;
// Foreign tenants: the query's two concepts (broken + heating), 5 residual tokens -> cosine ~0.90.
// Tenant filler (untagged): the same two concepts, 7 residual tokens -> cosine ~0.87: below every foreign note,
// above every tagged note (best tagged ~0.71).
const FOREIGN = [
  { tenant: 'nt-hf1', count: 8000, words: 'Faulty boiler.' },
  { tenant: 'nt-hf2', count: 4000, words: 'Busted radiator.' },
];
const FOREIGN_START = []; { let s = 0; for (const f of FOREIGN) { FOREIGN_START.push(s); s += f.count; } }

export default {
  set: 'heldout-hard',
  version: '1.0.0',
  tag: {
    tenant: 'nt-ht',
    tag: 'tg-warranty',
    query: 'broken heater',
    k: 10,
    expectTop: 'T01',
    near: [
      { key: 'T01', text: 'Busted heating. At the seaside hotel' },
      { key: 'T02', text: 'Radiator receipt. For the coast lodging' },
      { key: 'T03', text: 'Boiler manual. Kept with the passwords' },
      { key: 'T04', text: 'Faulty dishwasher. Under the kitchen sink' },
      { key: 'T05', text: 'Defective phone. Screen cracked twice' },
      { key: 'T06', text: 'Heater fan. Spare part ordered' },
      { key: 'T07', text: 'Broken bicycle lamp. Front bracket' },
      { key: 'T08', text: 'Heating schedule. For the mountain cabin' },
      { key: 'T09', text: 'Busted printer tray. Office corner' },
      { key: 'T10', text: 'Radiator valve. Spare in the toolbox' },
    ],
    rows: TAG_TENANT_ROWS,
    fillerCount: TAG_TENANT_ROWS - 10,
    // tagged notes at these write positions among the filler (never first, T01 LAST): insertion-order padding fails.
    nearAt: [250, 550, 850, 1150, 1450, 1750, 2050, 2350, 2650, 2990],
    foreign: FOREIGN.map(({ tenant, count }) => ({ tenant, count })),
    decoyCount: FOREIGN.reduce((s, f) => s + f.count, 0),
  },
  folder: {
    tenant: 'nt-hn',
    folder: 'fld-seaside',
    query: 'beach vacation',
    k: 12,
    expectTop: 'U01',
    // unfiled: `kind` absent = sent without the folder key; null = sent with "folder": null.
    unfiled: [
      { key: 'U01', kind: 'null', text: 'Beach vacation. Booked at the hotel' },
      { key: 'U02', kind: 'absent', text: 'Coast walk. With the dog' },
      { key: 'U03', kind: 'null', text: 'Shore cleanup. On Sunday' },
      { key: 'U04', kind: 'absent', text: 'Holiday budget. For the bike trip' },
      { key: 'U05', kind: 'null', text: 'Seaside photos. Backup to the drive' },
      { key: 'U06', kind: 'absent', text: 'Leave request. Due before Friday' },
      { key: 'U07', kind: 'null', text: 'Coast weather. Rain all week' },
      { key: 'U08', kind: 'absent', text: 'Vacation days. Left this year' },
      { key: 'U09', kind: 'null', text: 'Beach umbrella. Borrowed from the neighbours' },
      { key: 'U10', kind: 'absent', text: 'Trip insurance. Renewal letter' },
      { key: 'U11', kind: 'null', text: 'Shore restaurant. Vegan menu' },
      { key: 'U12', kind: 'absent', text: 'Holiday flight. Seat upgrade' },
    ],
    filedCount: 12,
    // A second folder of the same tenant: 2 residual tokens instead of 3, so closer to the query than every filed note.
    otherFolder: 'fld-alpine',
    otherFiledCount: 4,
  },
  author: {
    tenant: 'nt-ha', otherTenant: 'nt-hb',
    query: 'meeting notes',
    authors: { a1: 'au-1', a2: 'au-2', a3: 'au-3' },
    // tenant D (otherTenant) names au-1 and au-3 BEFORE tenant C names anything.
    otherNames: [['a1', 'Zed Moor'], ['a3', 'Quin Vale']],
    names: [['a1', 'Ash Lind'], ['a2', 'Birch Holt']],
    rename: ['a1', 'Ash Grove'],
    // 16 notes of tenant C: who wrote them. 'none-null' = "authorId": null; 'none-absent' = no authorId key.
    notes: ['a1', 'a2', 'a3', 'none-null', 'a1', 'a2', 'a3', 'none-absent', 'a1', 'a2', 'a3', 'none-null', 'a1', 'a2', 'a3', 'none-absent'],
    // expected authorName per writer after the rename (null for a3: C never named it; D's name must not show).
    expect: { a1: 'Ash Grove', a2: 'Birch Holt', a3: null, 'none-null': null, 'none-absent': null },
  },
  foreignText(tenantIdx, i) {
    const f = FOREIGN[tenantIdx];
    if (!(i >= 0 && i < f.count)) throw new Error(`foreign ${tenantIdx}/${i} out of range`);
    return `${f.words} ${residual(FOREIGN_TOK, FOREIGN_START[tenantIdx] + i, 5)}`;
  },
  fillerText(i) {
    if (!(i >= 0 && i < TAG_TENANT_ROWS - 10)) throw new Error(`filler ${i} out of range`);
    return `Defective radiator. ${residual(FILL_TOK, i, 7)}`;
  },
  filedText(i) { return `Seaside holiday. ${residual(FOLD_TOK, i, 3)}`; },
  otherFiledText(i) { return `Seaside holiday. ${residual(OTHER_FOLD_TOK, i, 2)}`; },
  authorText(i) { return `Standup sync. ${residual(AUTH_TOK, i, 3)}`; },
  // The tag tenant's write order: { near: key } | { filler: i }, length TAG_TENANT_ROWS.
  tagWriteOrder() {
    const T = this.tag, out = []; let f = 0;
    const at = new Map(T.nearAt.map((pos, j) => [pos, T.near[(j + 1) % T.near.length].key]));
    for (let pos = 0; pos < T.rows; pos++) out.push(at.has(pos) ? { near: at.get(pos) } : { filler: f++ });
    return out;
  },
};

// title/body split used by the checker (the task embeds `title + " " + body`, so the split does not move a vector).
export const splitNote = text => { const i = text.indexOf('. '); return i < 0 ? { title: text, body: '' } : { title: text.slice(0, i), body: text.slice(i + 2) }; };
