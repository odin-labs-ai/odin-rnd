// Deterministic synthetic fixture: clustered unit vectors, rows assigned to named scopes (a tenant, a
// project, a user: whatever your WHERE clause filters on). Every value derives from the seed, so two runs
// load the same rows and ask the same queries; only the HNSW build differs between builds.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Standard normal from two uniforms (Box-Muller).
function gauss(r) {
  const u = Math.max(r(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

export function normalize(v) {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

export function centers({ topics, dims, seed }) {
  const r = mulberry32(seed * 7919 + 1);
  return Array.from({ length: topics }, () => normalize(Array.from({ length: dims }, () => gauss(r))));
}

// A point near a topic center. `noise` sets how tight a cluster is; tighter clusters = more near-ties.
export function pointNear(center, r, noise) {
  return normalize(center.map((c) => c + noise * gauss(r) / Math.sqrt(center.length)));
}

// The topics a scope draws most of its rows from (5 by default), spread across the topic range.
export function scopeTopics(scopeIndex, topics, perScope = 5) {
  return Array.from({ length: perScope }, (_, j) => (scopeIndex * 7 + j * 31 + 3) % topics);
}

// Plan: named scopes of the given sizes plus a 'filler' scope that brings the table to `rows` rows.
// Filler rows draw from every topic, so a scope's neighbours in vector space are mostly OTHER scopes' rows:
// the situation in which a post-filtered index scan comes back short.
export function plan({ rows, scopeSizes }) {
  const named = scopeSizes.map((n, i) => ({ name: `s${i}_${n}`, size: n, index: i }));
  const used = named.reduce((a, s) => a + s.size, 0);
  if (used > rows) throw new Error(`scope sizes add up to ${used}, more than --rows ${rows}`);
  return [...named, { name: 'filler', size: rows - used, index: named.length }];
}

// Row generator: yields { id, scope, vec } for every row, in id order.
export function* rowsFor({ rows, scopeSizes, dims, topics = 50, noise = 0.35, inScopeShare = 0.8, seed = 1 }) {
  const cs = centers({ topics, dims, seed });
  const r = mulberry32(seed * 104729 + 2);
  let id = 1;
  for (const s of plan({ rows, scopeSizes })) {
    const own = scopeTopics(s.index, topics);
    for (let j = 0; j < s.size; j++) {
      const t = s.name !== 'filler' && r() < inScopeShare ? own[Math.floor(r() * own.length)] : Math.floor(r() * topics);
      yield { id: id++, scope: s.name, vec: pointNear(cs[t], r, noise) };
    }
  }
}

// Query vectors for a shape. A scoped shape asks near its own topics (the realistic case: a tenant searches
// its own subject matter); the 'broad' shape (no filter) asks near every topic in turn.
export function queriesFor({ shape, nq, dims, topics = 50, noise = 0.35, seed = 1, scopeIndex = null }) {
  const cs = centers({ topics, dims, seed });
  const r = mulberry32(seed * 15485863 + 3 + (scopeIndex ?? 999) * 1009);
  const own = scopeIndex === null ? null : scopeTopics(scopeIndex, topics);
  return Array.from({ length: nq }, (_, q) => pointNear(cs[own ? own[q % own.length] : q % topics], r, noise));
}

export const vecLiteral = (v) => `[${v.map((x) => Number(x.toFixed(6))).join(',')}]`;
