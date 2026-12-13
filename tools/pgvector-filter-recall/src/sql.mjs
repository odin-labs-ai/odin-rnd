// SQL for the probe. Values (query vector, scope, k) always travel as bind parameters; the only text that is
// spliced in is a validated identifier (the scratch schema, a per-build table name) or a validated
// enum/integer (GUC settings, index parameters).
//
// The probe only ever CREATES: a fresh, uniquely named scratch schema per run, a base table, and one table
// copy per HNSW build. It contains no statement that removes anything. Cleanup belongs to whoever owns the
// database: stop a throwaway container, or remove the scratch schema by hand (README §Cleanup).
import { ProbeError } from './errors.mjs';

export const ITERATIVE = ['off', 'relaxed_order', 'strict_order'];
export const ARMS = ['forced', 'planner'];

export function assertIdent(s) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) throw new ProbeError('not a safe lower-case SQL identifier');
  return s;
}

export function assertInt(name, v, lo, hi) {
  if (!Number.isInteger(v) || v < lo || v > hi) throw new ProbeError(`${name} must be an integer in [${lo}, ${hi}]`);
  return v;
}

// The session the probe asks for at connect, as startup parameters (source: client, so a role or database
// default cannot override them, and RESET ALL keeps them). search_path is pg_catalog first, then public, where the
// vector extension must live: every unqualified name (`<=>`, `::vector`, any operator or function) resolves in
// pg_catalog or public and nowhere else. checkSession() in run.mjs reads them back before any DDL.
export const SESSION = { lock_timeout: 30_000, statement_timeout: 3_600_000, search_path: ['pg_catalog', 'public'] };
export const SESSION_OPTIONS = `-c search_path=${SESSION.search_path.join(',')}`;
export const SHOW_SETTINGS = ['lock_timeout', 'statement_timeout', 'search_path'];
// The exact text PostgreSQL's SHOW search_path echoes for the startup value -c search_path=pg_catalog,public:
// the value as sent, with no space after the comma (confirmed live on PostgreSQL 17). The read-back accepts this
// string and nothing else.
export const SHOWN_SEARCH_PATH = 'pg_catalog,public';

export const SERVER_VERSION = "SELECT pg_catalog.current_setting('server_version'::pg_catalog.text) AS v";
export const SCHEMA_EXISTS = 'SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1::pg_catalog.name';
export const VECTOR_EXTENSION = "SELECT e.extversion, n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) e.extnamespace WHERE e.extname OPERATOR(pg_catalog.=) 'vector'::pg_catalog.name";

// The DDL and every query name `vector` unqualified, so on THIS connection's search_path that name must resolve
// to a type that IS A MEMBER of the vector extension: a pg_depend row of kind 'e' from that type to the
// extension. A name or schema match is not enough (a same-named type earlier on the path would shadow it, and a
// renamed extension type can leave its old name to an unrelated type in the same schema). Checked before the
// scratch schema is created. Every catalog relation, function, operator and cast is qualified with pg_catalog
// (`OPERATOR(pg_catalog.=)`, `::pg_catalog.oid`), so no schema placed ahead of pg_catalog on the search_path can
// supply a relation, a function or an equality operator that fakes the membership. The ONLY name resolved through
// the connection's search_path is the candidate type, the string 'vector' handed to pg_catalog.to_regtype.
export const VECTOR_TYPE_CHECK = "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid OPERATOR(pg_catalog.=) d.refobjid WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_type'::pg_catalog.regclass::pg_catalog.oid AND d.objid OPERATOR(pg_catalog.=) pg_catalog.to_regtype('vector'::pg_catalog.text)::pg_catalog.oid AND d.refclassid OPERATOR(pg_catalog.=) 'pg_catalog.pg_extension'::pg_catalog.regclass::pg_catalog.oid AND d.deptype OPERATOR(pg_catalog.=) 'e'::pg_catalog.\"char\" AND e.extname OPERATOR(pg_catalog.=) 'vector'::pg_catalog.name) AS ok";

// A per-run scratch schema name: prefix + base-36 timestamp + random suffix, so two runs never share one.
export function scratchSchemaName(now = Date.now(), rand = Math.random) {
  return `pgfr_${now.toString(36)}_${Math.floor(rand() * 36 ** 4).toString(36).padStart(4, '0')}`;
}

export function ddl({ schema, dims }) {
  assertIdent(schema);
  assertInt('dims', dims, 1, 16000);
  return [
    `CREATE SCHEMA ${schema}`,
    // every type name is schema-qualified: PostgreSQL searches the session's temporary schema first for an
    // unqualified type name, so a temporary type named text (or int4, or vector) could otherwise stand in
    `CREATE TABLE ${schema}.items (id pg_catalog.int4 PRIMARY KEY, scope pg_catalog.text NOT NULL, embedding public.vector(${dims}) NOT NULL)`,
    // A plain btree on the filter column, as a real table has: it gives the planner arm a non-vector path.
    `CREATE INDEX ON ${schema}.items (scope)`,
  ];
}

export const buildTable = (b) => `items_b${assertInt('build', b, 1, 999)}`;

// One HNSW build = a fresh copy of the base rows (same ids, same order) + its own HNSW index. Each build gets
// its own table so no index is ever removed; the base table carries no vector index and serves the exact scan.
export function buildIndexSql({ schema, build, m, efConstruction }) {
  assertIdent(schema);
  assertInt('m', m, 2, 100);
  assertInt('ef_construction', efConstruction, 4, 1000);
  const t = `${schema}.${buildTable(build)}`;
  return [
    `CREATE TABLE ${t} (LIKE ${schema}.items INCLUDING ALL)`,
    `INSERT INTO ${t} SELECT * FROM ${schema}.items ORDER BY id`,
    `CREATE INDEX ${buildTable(build)}_hnsw ON ${t} USING hnsw (embedding public.vector_cosine_ops) WITH (m = ${m}, ef_construction = ${efConstruction})`,
    `ANALYZE ${t}`,
  ];
}

// Exact ground truth: the base table (no vector index) with index scans off, a full distance sort.
// Index form: a build table, ORDER BY the distance operator so its HNSW index is eligible.
// Both return { id, d } ordered by distance; the exact form breaks ties by id so its answer is stable.
export function query({ schema, table, form, scoped }) {
  assertIdent(schema);
  assertIdent(table);
  const where = scoped ? 'WHERE scope = $2' : '';
  const kParam = scoped ? '$3' : '$2';
  const from = `${schema}.${table}`;
  if (form === 'exact') return `SELECT id, (embedding <=> $1::public.vector) AS d FROM ${from} ${where} ORDER BY d, id LIMIT ${kParam}`.replace(/\s+/g, ' ');
  if (form === 'index') return `SELECT id, (embedding <=> $1::public.vector) AS d FROM ${from} ${where} ORDER BY embedding <=> $1::public.vector LIMIT ${kParam}`.replace(/\s+/g, ' ');
  throw new ProbeError(`unknown form ${form}`);
}

// KNOWN-RED form (opt-in, --include-postfilter): the "top-k first, filter after" shape an application gets
// when it asks the index for k neighbours and applies the scope filter in an outer query or in code. On a
// small scope it comes back short almost every time; the probe uses it to prove it can see under-fill.
export function postFilterQuery({ schema, table }) {
  assertIdent(schema);
  assertIdent(table);
  return `SELECT id, d FROM (SELECT id, scope, (embedding <=> $1::public.vector) AS d FROM ${schema}.${table} ORDER BY embedding <=> $1::public.vector LIMIT $3) top WHERE scope = $2 ORDER BY d`.replace(/\s+/g, ' ');
}

// Session settings for one cell. `forced` switches off the non-HNSW paths that can still produce an ordered
// result, to push the index form onto HNSW: the worst case if statistics or the plan shift. Settings are a
// request, not proof: run.mjs checks every query's EXPLAIN for the build's HNSW index, and a forced cell where
// any plan lacks it is marked no-hnsw-plan and fails the gate. `planner` leaves the planner free and records
// what it picked.
export function cellSettings({ arm, iterative, efSearch, iterativeSupported }) {
  if (!ARMS.includes(arm)) throw new ProbeError(`unknown arm ${arm}`);
  if (!ITERATIVE.includes(iterative)) throw new ProbeError(`unknown iterative_scan ${iterative}`);
  assertInt('ef_search', efSearch, 1, 1000);
  const s = ['RESET ALL', `SET hnsw.ef_search = ${efSearch}`];
  if (iterativeSupported) s.push(`SET hnsw.iterative_scan = ${iterative}`);
  else if (iterative !== 'off') throw new ProbeError('hnsw.iterative_scan needs pgvector >= 0.8.0');
  if (arm === 'forced') for (const g of ['enable_seqscan', 'enable_bitmapscan', 'enable_sort', 'enable_incremental_sort']) s.push(`SET ${g} = off`);
  return s;
}

export const EXACT_SETTINGS = ['RESET ALL', 'SET enable_indexscan = off', 'SET enable_indexonlyscan = off'];

export function supportsIterative(extversion) {
  const [maj, min] = String(extversion).split('.').map(Number);
  return maj > 0 || min >= 8;
}

export function planNodes(explainJson) {
  const n = [];
  const walk = (p) => { n.push(p['Node Type'] + (p['Index Name'] ? `(${p['Index Name']})` : '')); (p.Plans || []).forEach(walk); };
  walk(explainJson[0].Plan);
  return n.join(' > ');
}
