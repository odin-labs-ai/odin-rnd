// An in-memory stand-in for a node-postgres client, just enough for runProbe. It models the one pgvector
// behaviour the probe exists to catch, as the pgvector README documents it: an HNSW scan returns its
// ef_search nearest rows FIRST and the WHERE clause is applied AFTER, so with hnsw.iterative_scan = off a
// small scope comes back short; with iterative scan on, THIS FAKE always fills the LIMIT (real pgvector stops at
// its own scan limits and can still come back short; the live test measures that).
// The exact form and the iterative forms return the true top-k. Any statement that is not WHOLLY one of the
// probe's create-only statement shapes (test/create-only.mjs: anchored, so a trailing second statement or any
// trailing text is refused) throws, so a passing run also proves which statements the probe issues.
//
// Plans: a table has an HNSW index only once a `CREATE INDEX <name> ON <table> USING hnsw` statement ran against
// it (the fake records the name per table; a table without one never shows an HNSW plan). A query on such a table
// uses its HNSW index only when the plan would really be pushed there. With the
// forcing settings on (enable_seqscan, enable_bitmapscan, enable_sort all off) that is `forcedUsesHnsw`
// (default true); without them it is `plannerUsesHnsw` (default false: the free planner takes the exact
// path). A query whose plan is not HNSW returns the exact answer, as PostgreSQL's fallback plan would, and its
// EXPLAIN shows no HNSW index. So `forcedUsesHnsw: false`, or a probe that lost its forcing settings, shows up
// as forced cells with perfect recall and no HNSW plan.
import { EventEmitter } from 'node:events';
import { isCreateOnly } from './create-only.mjs';

const SHOWN = { lock_timeout: '30s', statement_timeout: '1h', search_path: 'pg_catalog,public' };
const parseVec = (s) => s.slice(1, -1).split(',').map(Number);
function cosineDistance(a, b) {
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function fakePg({ pgvector = '0.8.0', server = '17.0 (fake)', existingSchemas = [], forcedUsesHnsw = true, plannerUsesHnsw = false, vectorOnPath = true, vectorShadowed = false, vectorNotMember = false, extSchema = 'public', show = {} } = {}) {
  const tables = new Map(); // "schema.table" -> rows [{ id, scope, vec }]
  const schemas = new Set(existingSchemas);
  let settings = {};
  const statements = [];

  const hnswIndexes = new Map(); // "schema.table" -> the name of the HNSW index a CREATE INDEX made on it

  const forcing = () => ['enable_seqscan', 'enable_bitmapscan', 'enable_sort'].every((g) => settings[g] === 'off');
  const usesHnsw = (table) => hnswIndexes.has(table) && (forcing() ? forcedUsesHnsw : plannerUsesHnsw);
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
    const isIndexForm = /ORDER BY embedding <=>/.test(text) && usesHnsw(from);
    if (scoped && isIndexForm && (settings['hnsw.iterative_scan'] ?? 'off') === 'off') {
      const ef = Number(settings['hnsw.ef_search'] ?? 40);
      return all.slice(0, Math.max(ef, k)).filter((r) => r.scope === params[1]).slice(0, k);
    }
    return (scoped ? all.filter((r) => r.scope === params[1]) : all).slice(0, k);
  }

  const events = new EventEmitter();
  return {
    statements,
    tables,
    // node-postgres clients are event emitters; the CLI listens for 'error' (a connection lost mid-run)
    on(name, fn) { events.on(name, fn); return this; },
    emit(name, ...args) { return events.emit(name, ...args); },
    async connect() {},
    async end() {},
    async query(text, params = []) {
      statements.push(text);
      if (!isCreateOnly(text)) throw new Error(`fake-pg: statement outside the create-only vocabulary: ${String(text).slice(0, 60)}`);
      const t = text;
      let m0;
      // the session the probe asked for at connect, as SHOW prints it; `show` overrides a value (a changed session)
      if ((m0 = t.match(/^SHOW (\w+)$/))) return { rows: [{ [m0[1]]: { ...SHOWN, ...show }[m0[1]] }] };
      if (t.startsWith('SELECT pg_catalog.current_setting(')) return { rows: [{ v: server }] };
      if (t.startsWith('SELECT 1 FROM pg_catalog.pg_namespace')) return { rows: schemas.has(params[0]) ? [{ '?column?': 1 }] : [] };
      if (t.startsWith('SELECT e.extversion')) return { rows: pgvector ? [{ extversion: pgvector, nspname: extSchema }] : [] };
      // the extension-membership check: false when `vector` on the path is missing, shadowed by another type, or a
      // type that is not a member of the vector extension (an unrelated type that took a renamed type's name)
      if (t.startsWith('SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_depend')) return { rows: [{ ok: Boolean(pgvector) && vectorOnPath && !vectorShadowed && !vectorNotMember }] };
      let m;
      if ((m = t.match(/^CREATE SCHEMA (\w+)$/))) { if (schemas.has(m[1])) throw new Error(`schema ${m[1]} exists`); schemas.add(m[1]); return { rows: [] }; }
      if ((m = t.match(/^CREATE TABLE (\w+\.\w+)/))) { if (tables.has(m[1])) throw new Error(`table ${m[1]} exists`); tables.set(m[1], []); return { rows: [] }; }
      if ((m = t.match(/^CREATE INDEX (\w+) ON (\w+\.\w+) USING hnsw /))) {
        if (!tables.has(m[2])) throw new Error(`relation ${m[2]} does not exist`);
        hnswIndexes.set(m[2], m[1]);
        return { rows: [] };
      }
      if (t.startsWith('CREATE INDEX') || t.startsWith('ANALYZE')) return { rows: [] };
      if ((m = t.match(/^INSERT INTO (\w+\.\w+) SELECT \* FROM (\w+\.\w+)/))) { tables.set(m[1], tables.get(m[2]).map((r) => ({ ...r }))); return { rows: [] }; }
      if ((m = t.match(/^INSERT INTO (\w+\.\w+) \(id, scope, embedding\) VALUES/))) {
        const rows = tables.get(m[1]);
        for (let i = 0; i < params.length; i += 3) rows.push({ id: Number(params[i]), scope: params[i + 1], vec: parseVec(params[i + 2]) });
        return { rows: [] };
      }
      if (t === 'RESET ALL') { settings = {}; return { rows: [] }; }
      if ((m = t.match(/^SET ([\w.]+) = (\w+)$/))) { settings[m[1]] = m[2]; return { rows: [] }; }
      if ((m = t.match(/^EXPLAIN \(FORMAT JSON\) SELECT .* FROM (\w+\.\w+)/))) {
        const table = m[1];
        const plan = usesHnsw(table)
          ? { 'Node Type': 'Limit', Plans: [{ 'Node Type': 'Index Scan', 'Index Name': hnswIndexes.get(table) }] }
          : { 'Node Type': 'Limit', Plans: [{ 'Node Type': 'Sort', Plans: [{ 'Node Type': 'Seq Scan' }] }] };
        return { rows: [{ 'QUERY PLAN': [{ Plan: plan }] }] };
      }
      if (t.startsWith('SELECT id,')) return { rows: search(t, params).map((r) => ({ id: r.id, d: r.d })) };
      throw new Error(`fake-pg: unhandled statement ${t.slice(0, 80)}`);
    },
  };
}
