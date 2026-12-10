// The probe, against an injected node-postgres-shaped client ({ query(text, params) -> { rows } }).
// 1. load a seeded synthetic table into a NEW, uniquely named scratch schema
// 2. ground truth per shape: the exact scan on the base table, once (the rows never change)
// 3. for each HNSW build (a fresh table copy + its own index): arm x iterative_scan x ef_search x shape,
//    every query scored against the exact answer
// 4. fold: per build, then the spread across builds
// Nothing is ever removed: the report names the scratch schema so its owner can clean it up (README §Cleanup).
// report.schemaCreated is true only once THIS run's CREATE SCHEMA has succeeded; a refused run (the schema
// already exists) never marks someone else's schema as the probe's. It is null when the CREATE SCHEMA got no
// reply (the connection failed while it ran): the schema may or may not exist, and the report says so.
// A forced cell is HNSW evidence only when every query's EXPLAIN names the build's HNSW index: each row
// carries hnswEveryPlan, and gate() fails a forced row without it (README §Gates).
import { aggregateCell, scoreQuery, spreadAcrossBuilds } from './metrics.mjs';
import { plan, queriesFor, rowsFor, vecLiteral } from './fixture.mjs';
import { buildIndexSql, buildTable, cellSettings, ddl, EXACT_SETTINGS, planNodes, postFilterQuery, query, supportsIterative, VECTOR_TYPE_CHECK } from './sql.mjs';

const hr = () => Number(process.hrtime.bigint()) / 1e6;

export async function runProbe(client, cfg, { log = () => {} } = {}) {
  const { schema, rows, dims, scopeSizes, nq, k, builds, arms, iterative, efSearch, m, efConstruction, seed, topics, noise, broad = true, includePostfilter = false } = cfg;
  const q = (text, params) => client.query(text, params);
  const report = { tool: 'pgvector-filter-recall', label: 'synthetic rows; one host, one load level: indicative', at: new Date().toISOString(), config: { ...cfg }, scratchSchema: schema, schemaCreated: false, builds: [], rows: [] };
  const cells = new Map();
  try {
    report.server = (await q("SELECT current_setting('server_version') AS v")).rows[0].v;
    // The catalog reads before any DDL are pg_catalog-qualified (relation, operator, cast), like the membership
    // guard: an `=` from a schema ahead of pg_catalog on the search_path must not decide them either.
    if ((await q('SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1::pg_catalog.name', [schema])).rows.length) throw new Error(`schema ${schema} already exists; the probe only writes into a new scratch schema of its own`);
    // The probe never installs the extension: it is database-wide and outside the scratch schema. Check first, create nothing if it is missing.
    const ext = (await q("SELECT extversion FROM pg_catalog.pg_extension WHERE extname OPERATOR(pg_catalog.=) 'vector'::pg_catalog.name")).rows[0];
    if (!ext) throw new Error('the vector extension is not installed in this database; install it yourself on a throwaway database you own (CREATE EXTENSION vector;). The probe never installs it.');
    report.pgvector = ext.extversion;
    if (!(await q(VECTOR_TYPE_CHECK)).rows[0]?.ok) throw new Error("the type `vector` on this connection's search_path is not the vector extension's type (no extension-membership record links it to the vector extension: the extension's schema is not on the search_path, another type named vector comes first, or the type of that name is not the extension's); put the extension's schema first on the search_path of the role or database you connect as. Nothing was created.");
    for (const s of ddl({ schema, dims })) {
      if (s !== `CREATE SCHEMA ${schema}`) { await q(s); continue; }
      try { await q(s); } catch (e) {
        // A server reply (an error carrying a severity) means PostgreSQL refused the statement and nothing was
        // created. Anything else (a lost connection, the driver's read timeout) leaves the outcome unknown: the
        // server may have committed the schema before the reply was lost.
        if (typeof e?.severity !== 'string') report.schemaCreated = null;
        throw e;
      }
      report.schemaCreated = true;
    }
    const iterativeSupported = supportsIterative(report.pgvector);
    if (iterative.some((it) => it !== 'off') && !iterativeSupported) throw new Error(`pgvector ${report.pgvector} has no hnsw.iterative_scan; run with --iterative off`);

    // 1. load
    const tLoad = hr();
    let batch = [];
    const flush = async () => {
      if (!batch.length) return;
      const params = []; const vals = [];
      for (const r of batch) { const p = params.length; params.push(r.id, r.scope, vecLiteral(r.vec)); vals.push(`($${p + 1}, $${p + 2}, $${p + 3}::vector)`); }
      await q(`INSERT INTO ${schema}.items (id, scope, embedding) VALUES ${vals.join(',')}`, params);
      batch = [];
    };
    for (const r of rowsFor({ rows, scopeSizes, dims, topics, noise, seed })) { batch.push(r); if (batch.length === 500) await flush(); }
    await flush();
    await q(`ANALYZE ${schema}.items`);
    report.loadMs = Math.round(hr() - tLoad);
    report.scopes = plan({ rows, scopeSizes }).map((s) => ({ name: s.name, rows: s.size }));
    log(`loaded ${rows} rows into scratch schema ${schema} in ${report.loadMs} ms`);

    // 2. shapes + ground truth (base table, no vector index)
    const shapes = [];
    if (broad) shapes.push({ id: 'broad', scoped: false, scope: null, scopeIndex: null, rowsInFilter: rows });
    for (const s of plan({ rows, scopeSizes })) if (s.name !== 'filler') shapes.push({ id: s.name, scoped: true, scope: s.name, scopeIndex: s.index, rowsInFilter: s.size });
    const truth = {};
    for (const sh of shapes) {
      const qs = queriesFor({ shape: sh.id, nq, dims, topics, noise, seed, scopeIndex: sh.scopeIndex }).map(vecLiteral);
      for (const s of EXACT_SETTINGS) await q(s);
      const text = query({ schema, table: 'items', form: 'exact', scoped: sh.scoped });
      const answers = []; const ms = [];
      for (const v of qs) {
        const t0 = hr();
        const res = (await q(text, sh.scoped ? [v, sh.scope, k] : [v, k])).rows.map((x) => ({ id: Number(x.id), d: Number(x.d) }));
        // The fixture holds rowsInFilter rows for this shape, so the exact scan must return min(k, rowsInFilter).
        // Fewer means loaded rows are not visible; scoring against that would count empty answers as filled.
        const want = Math.min(k, sh.rowsInFilter);
        if (res.length !== want) throw new Error(`the exact scan for shape ${sh.id} returned ${res.length} rows, expected ${want} from the loaded fixture; the rows are not all visible, so nothing is scored`);
        ms.push(hr() - t0); answers.push(res);
      }
      truth[sh.id] = { qs, answers };
      const agg = aggregateCell(answers.map((a) => scoreQuery(a, a, k)), ms, k);
      report.rows.push({ arm: 'exact', iterative_scan: null, ef_search: null, shape: sh.id, rowsInFilter: sh.rowsInFilter, perBuild: [agg], spread: spreadAcrossBuilds([agg]) });
      log(`exact ${sh.id}: ${sh.rowsInFilter} rows in filter, exact p50 ${agg.p50Ms.toFixed(1)} ms`);
    }

    // 3. builds x grid
    const record = (key, meta, agg) => {
      if (!cells.has(key)) cells.set(key, { ...meta, perBuild: [] });
      cells.get(key).perBuild.push(agg);
    };
    const runCell = async (table, text, sh, buildNo) => {
      const per = []; const ms = []; let hnswPlans = 0;
      for (let i = 0; i < nq; i++) {
        const params = sh.scoped ? [truth[sh.id].qs[i], sh.scope, k] : [truth[sh.id].qs[i], k];
        const p = planNodes((await q(`EXPLAIN (FORMAT JSON) ${text}`, params)).rows[0]['QUERY PLAN']);
        if (p.includes(`${table}_hnsw`)) hnswPlans++;
        const t1 = hr();
        const got = (await q(text, params)).rows.map((x) => ({ id: Number(x.id), d: Number(x.d) }));
        ms.push(hr() - t1);
        per.push(scoreQuery(truth[sh.id].answers[i], got, k));
      }
      return { build: buildNo, hnswPlans, ...aggregateCell(per, ms, k) };
    };
    for (let b = 1; b <= builds; b++) {
      const table = buildTable(b);
      await q('RESET ALL');
      const t0 = hr();
      for (const s of buildIndexSql({ schema, build: b, m, efConstruction })) await q(s);
      const buildMs = Math.round(hr() - t0);
      report.builds.push({ build: b, table, buildMs });
      log(`build ${b}/${builds}: table ${table}, HNSW m=${m} ef_construction=${efConstruction}, ${buildMs} ms`);
      for (const arm of arms) for (const it of iterative) for (const ef of efSearch) for (const sh of shapes) {
        for (const s of cellSettings({ arm, iterative: it, efSearch: ef, iterativeSupported })) await q(s);
        const agg = await runCell(table, query({ schema, table, form: 'index', scoped: sh.scoped }), sh, b);
        record(`${arm}|${it}|${ef}|${sh.id}`, { arm, iterative_scan: it, ef_search: ef, shape: sh.id, rowsInFilter: sh.rowsInFilter }, agg);
        log(`  b${b} ${arm} ${it} ef${ef} ${sh.id}: recall ${agg.recall.toFixed(3)} under-fill ${agg.underFill}/${nq} hnsw ${agg.hnswPlans}/${nq}`);
      }
      if (includePostfilter) for (const ef of efSearch) for (const sh of shapes.filter((x) => x.scoped)) {
        for (const s of cellSettings({ arm: 'planner', iterative: 'off', efSearch: ef, iterativeSupported })) await q(s);
        const agg = await runCell(table, postFilterQuery({ schema, table }), sh, b);
        record(`postfilter|off|${ef}|${sh.id}`, { arm: 'postfilter', iterative_scan: 'off', ef_search: ef, shape: sh.id, rowsInFilter: sh.rowsInFilter }, agg);
        log(`  b${b} postfilter (known-red) ef${ef} ${sh.id}: recall ${agg.recall.toFixed(3)} under-fill ${agg.underFill}/${nq}`);
      }
    }
  } catch (e) {
    report.error = e.message;
  } finally {
    await q('RESET ALL').catch(() => {});
  }
  // Every measured cell goes into the report, on the error path too: a run that fails in build two keeps build
  // one's cells (each cell's perBuild lists the builds it was measured in).
  for (const c of cells.values()) report.rows.push({ ...c, hnswEveryPlan: c.perBuild.every((b) => b.hnswPlans === b.queries), spread: spreadAcrossBuilds(c.perBuild) });
  return report;
}
