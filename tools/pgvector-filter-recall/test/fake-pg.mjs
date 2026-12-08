// An in-memory stand-in for a node-postgres client, just enough for runProbe. It models the one pgvector
// behaviour the probe exists to catch, as the pgvector README documents it: an HNSW scan returns its
// ef_search nearest rows FIRST and the WHERE clause is applied AFTER, so with hnsw.iterative_scan = off a
// small scope comes back short; with iterative scan on the index keeps scanning until the LIMIT is filled.
// The exact form and the iterative forms return the true top-k. Any statement outside the probe's
// create-only vocabulary throws, so a passing run also proves which statements the probe issues.
const ALLOWED = /^(CREATE (EXTENSION IF NOT EXISTS vector|SCHEMA|TABLE|INDEX)|INSERT INTO|ANALYZE|SET|RESET ALL|SELECT|EXPLAIN \(FORMAT JSON\) SELECT)\b/;

const parseVec = (s) => s.slice(1, -1).split(',').map(Number);
function cosineDistance(a, b) {
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function fakePg({ pgvector = '0.8.0', server = '17.0 (fake)', existingSchemas = [] } = {}) {
  const tables = new Map(); // "schema.table" -> rows [{ id, scope, vec }]
  const schemas = new Set(existingSchemas);
  let settings = {};
  const statements = [];

  const ranked = (rows, qv) => rows.map((r) => ({ id: r.id, scope: r.scope, d: cosineDistance(r.vec, qv) })).sort((a, b) => a.d - b.d || a.id - b.id);

  function search(text, params) {
    const from = text.match(/FROM (\w+\.\w+)/)[1];
    const rows = tables.get(from);
    if (!rows) throw new Error(`relation ${from} does not exist`);
    const qv = parseVec(params[0]);
    if (/\) top WHERE scope = \$2/.test(text)) { // known-red post-filter form
      return ranked(rows, qv).slice(0, Number(params[2])).filter((r) => r.scope === params[1]);
    }
    const scoped = /WHERE scope = \$2/.test(text);
    const k = Number(scoped ? params[2] : params[1]);
    const all = ranked(rows, qv);
    const isIndexForm = /ORDER BY embedding <=>/.test(text) && /_b\d+ /.test(text + ' ');
    if (scoped && isIndexForm && (settings['hnsw.iterative_scan'] ?? 'off') === 'off') {
      const ef = Number(settings['hnsw.ef_search'] ?? 40);
      return all.slice(0, Math.max(ef, k)).filter((r) => r.scope === params[1]).slice(0, k);
    }
    return (scoped ? all.filter((r) => r.scope === params[1]) : all).slice(0, k);
  }

  return {
    statements,
    tables,
    async connect() {},
    async end() {},
    async query(text, params = []) {
      const t = text.trim();
      statements.push(t);
      if (!ALLOWED.test(t)) throw new Error(`fake-pg: statement outside the create-only vocabulary: ${t.slice(0, 60)}`);
      if (t.startsWith("SELECT current_setting('server_version')")) return { rows: [{ v: server }] };
      if (t.startsWith('SELECT 1 FROM pg_namespace')) return { rows: schemas.has(params[0]) ? [{ '?column?': 1 }] : [] };
      if (t.startsWith('SELECT extversion')) return { rows: [{ extversion: pgvector }] };
      if (t.startsWith('CREATE EXTENSION')) return { rows: [] };
      let m;
      if ((m = t.match(/^CREATE SCHEMA (\w+)$/))) { if (schemas.has(m[1])) throw new Error(`schema ${m[1]} exists`); schemas.add(m[1]); return { rows: [] }; }
      if ((m = t.match(/^CREATE TABLE (\w+\.\w+)/))) { if (tables.has(m[1])) throw new Error(`table ${m[1]} exists`); tables.set(m[1], []); return { rows: [] }; }
      if (t.startsWith('CREATE INDEX') || t.startsWith('ANALYZE')) return { rows: [] };
      if ((m = t.match(/^INSERT INTO (\w+\.\w+) SELECT \* FROM (\w+\.\w+)/))) { tables.set(m[1], tables.get(m[2]).map((r) => ({ ...r }))); return { rows: [] }; }
      if ((m = t.match(/^INSERT INTO (\w+\.\w+) \(id, scope, embedding\) VALUES/))) {
        const rows = tables.get(m[1]);
        for (let i = 0; i < params.length; i += 3) rows.push({ id: Number(params[i]), scope: params[i + 1], vec: parseVec(params[i + 2]) });
        return { rows: [] };
      }
      if (t === 'RESET ALL') { settings = {}; return { rows: [] }; }
      if ((m = t.match(/^SET ([\w.]+) = (\w+)$/))) { settings[m[1]] = m[2]; return { rows: [] }; }
      if ((m = t.match(/^EXPLAIN \(FORMAT JSON\) SELECT .* FROM \w+\.(\w+)/))) {
        const table = m[1];
        const plan = /_b\d+$/.test(table)
          ? { 'Node Type': 'Limit', Plans: [{ 'Node Type': 'Index Scan', 'Index Name': `${table}_hnsw` }] }
          : { 'Node Type': 'Limit', Plans: [{ 'Node Type': 'Sort', Plans: [{ 'Node Type': 'Seq Scan' }] }] };
        return { rows: [{ 'QUERY PLAN': [{ Plan: plan }] }] };
      }
      if (t.startsWith('SELECT id,')) return { rows: search(t, params).map((r) => ({ id: r.id, d: r.d })) };
      throw new Error(`fake-pg: unhandled statement ${t.slice(0, 80)}`);
    },
  };
}
