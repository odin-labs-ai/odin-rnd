// The probe's complete statement vocabulary, one anchored pattern per statement shape. A statement is allowed
// only when one pattern matches it WHOLE (^...$), so an allowed statement followed by a second statement
// (`...; <anything>`) or any other trailing text is rejected. fake-pg.mjs refuses anything outside this list,
// and probe.test.mjs runs every statement of a full run through it. Nothing here removes data.
const I = '[a-z_][a-z0-9_]{0,62}';
const T = `${I}\\.${I}`; // schema.table
const VECQ = '\\(embedding <=> \\$1::public\\.vector\\)';
const VALUES_TUPLE = '\\(\\$\\d+, \\$\\d+, \\$\\d+::public\\.vector\\)';

export const CREATE_ONLY = [
  // catalog reads
  /^SHOW (lock_timeout|statement_timeout|search_path)$/,
  /^SELECT pg_catalog\.current_setting\('server_version'::pg_catalog\.text\) AS v$/,
  /^SELECT 1 FROM pg_catalog\.pg_namespace WHERE nspname OPERATOR\(pg_catalog\.=\) \$1::pg_catalog\.name$/,
  /^SELECT e\.extversion, n\.nspname FROM pg_catalog\.pg_extension e JOIN pg_catalog\.pg_namespace n ON n\.oid OPERATOR\(pg_catalog\.=\) e\.extnamespace WHERE e\.extname OPERATOR\(pg_catalog\.=\) 'vector'::pg_catalog\.name$/,
  /^SELECT EXISTS \(SELECT 1 FROM pg_catalog\.pg_depend d JOIN pg_catalog\.pg_extension e ON e\.oid OPERATOR\(pg_catalog\.=\) d\.refobjid WHERE d\.classid OPERATOR\(pg_catalog\.=\) 'pg_catalog\.pg_type'::pg_catalog\.regclass::pg_catalog\.oid AND d\.objid OPERATOR\(pg_catalog\.=\) pg_catalog\.to_regtype\('vector'::pg_catalog\.text\)::pg_catalog\.oid AND d\.refclassid OPERATOR\(pg_catalog\.=\) 'pg_catalog\.pg_extension'::pg_catalog\.regclass::pg_catalog\.oid AND d\.deptype OPERATOR\(pg_catalog\.=\) 'e'::pg_catalog\."char" AND e\.extname OPERATOR\(pg_catalog\.=\) 'vector'::pg_catalog\.name\) AS ok$/,
  // ddl()
  new RegExp(`^CREATE SCHEMA ${I}$`),
  new RegExp(`^CREATE TABLE ${T} \\(id pg_catalog\\.int4 PRIMARY KEY, scope pg_catalog\\.text NOT NULL, embedding public\\.vector\\(\\d+\\) NOT NULL\\)$`),
  new RegExp(`^CREATE INDEX ON ${T} \\(scope\\)$`),
  // load
  new RegExp(`^INSERT INTO ${T} \\(id, scope, embedding\\) VALUES ${VALUES_TUPLE}(,${VALUES_TUPLE})*$`),
  new RegExp(`^ANALYZE ${T}$`),
  // buildIndexSql()
  new RegExp(`^CREATE TABLE ${T} \\(LIKE ${T} INCLUDING ALL\\)$`),
  new RegExp(`^INSERT INTO ${T} SELECT \\* FROM ${T} ORDER BY id$`),
  new RegExp(`^CREATE INDEX ${I}_hnsw ON ${T} USING hnsw \\(embedding public\\.vector_cosine_ops\\) WITH \\(m = \\d+, ef_construction = \\d+\\)$`),
  // session settings, by name
  /^RESET ALL$/,
  /^SET hnsw\.ef_search = \d+$/,
  /^SET hnsw\.iterative_scan = (off|relaxed_order|strict_order)$/,
  /^SET enable_(seqscan|bitmapscan|sort|incremental_sort|indexscan|indexonlyscan) = off$/,
  // query() exact / index form, postFilterQuery(), each optionally under EXPLAIN (FORMAT JSON)
  new RegExp(`^(EXPLAIN \\(FORMAT JSON\\) )?SELECT id, ${VECQ} AS d FROM ${T} (WHERE scope = \\$2 )?ORDER BY (d, id|embedding <=> \\$1::public\\.vector) LIMIT \\$[23]$`),
  new RegExp(`^(EXPLAIN \\(FORMAT JSON\\) )?SELECT id, d FROM \\(SELECT id, scope, ${VECQ} AS d FROM ${T} ORDER BY embedding <=> \\$1::public\\.vector LIMIT \\$3\\) top WHERE scope = \\$2 ORDER BY d$`),
];

// A statement separator or any line break anywhere is refused before the patterns run, so no statement can carry a
// second one, whatever a regular-expression engine does with a line terminator at `$`.
export const isCreateOnly = (stmt) => typeof stmt === 'string' && !/[;\r\n\u2028\u2029]/.test(stmt) && CREATE_ONLY.some((re) => re.test(stmt));
