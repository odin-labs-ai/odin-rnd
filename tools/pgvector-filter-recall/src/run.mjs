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
import { errorText, ProbeError } from './errors.mjs';
import { aggregateCell, scoreQuery, spreadAcrossBuilds } from './metrics.mjs';
import { plan, queriesFor, rowsFor, vecLiteral } from './fixture.mjs';
import { buildIndexSql, buildTable, cellSettings, ddl, EXACT_SETTINGS, planNodes, postFilterQuery, query, SCHEMA_EXISTS, SERVER_VERSION, SESSION, SHOW_SETTINGS, SHOWN_SEARCH_PATH, supportsIterative, VECTOR_EXTENSION, VECTOR_TYPE_CHECK } from './sql.mjs';

// SHOW prints a duration with the largest unit that divides it (30s, 1h); compared as milliseconds.
const UNIT_MS = { ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 };
function durationMs(text) {
  const m = /^(\d+)\s*(ms|s|min|h|d)?$/.exec(String(text).trim());
  return m ? Number(m[1]) * UNIT_MS[m[2] ?? 'ms'] : NaN;
}

// Reads lock_timeout, statement_timeout and search_path back on this connection and refuses (before any DDL)
// when one differs from what the probe set at connect (SESSION): a pooler, an init script or a SET by someone
// else on this connection could have changed it.
export async function checkSession(q) {
  const differ = [];
  for (const name of SHOW_SETTINGS) {
    const v = (await q(`SHOW ${name}`)).rows[0]?.[name];
    // search_path: the exact string PostgreSQL echoes for the value the probe sent, nothing else (no trimming, no
    // splitting, no quote stripping); the timeouts by value, since "30s" and "30000ms" are the same setting
    const ok = name === 'search_path' ? v === SHOWN_SEARCH_PATH : durationMs(v) === SESSION[name];
    if (!ok) differ.push(name);
  }
  if (differ.length) throw new ProbeError(`the connection's session settings differ from what the tool set at connect (${differ.join(', ')}); refusing before any DDL. Nothing was created.`);
}

const hr = () => Number(process.hrtime.bigint()) / 1e6;

export async function runProbe(client, cfg, { log = () => {} } = {}) {
  const { schema, rows, dims, scopeSizes, nq, k, builds, arms, iterative, efSearch, m, efConstruction, seed, topics, noise, broad = true, includePostfilter = false } = cfg;
  const q = (text, params) => client.query(text, params);
  const report = { tool: 'pgvector-filter-recall', label: 'synthetic rows; one host, one load level: indicative', at: new Date().toISOString(), config: { ...cfg }, scratchSchema: schema, schemaCreated: false, builds: [], rows: [] };
  const cells = new Map();
  try {
    // The session must be the one the probe asked for at connect, before any other statement runs.
    await checkSession(q);
    report.server = (await q(SERVER_VERSION)).rows[0].v;
    // The catalog reads before any DDL are pg_catalog-qualified (relation, operator, cast, function), like the
    // membership guard: nothing they call can come from another schema.
    if ((await q(SCHEMA_EXISTS, [schema])).rows.length) throw new ProbeError(`schema ${schema} already exists; the probe only writes into a new scratch schema of its own`);
    // The probe never installs the extension: it is database-wide and outside the scratch schema. Check first, create nothing if it is missing.
    const ext = (await q(VECTOR_EXTENSION)).rows[0];
    if (!ext) throw new ProbeError('the vector extension is not installed in this database; install it yourself on a throwaway database you own (CREATE EXTENSION vector;). The probe never installs it.');
    if (ext.nspname !== 'public') throw new ProbeError('the vector extension is not installed in schema public; the tool connects with search_path pg_catalog, public and requires it there. Nothing was created.');
    report.pgvector = ext.extversion;
    if (!(await q(VECTOR_TYPE_CHECK)).rows[0]?.ok) throw new ProbeError("the type `vector` on this connection's search_path is not the vector extension's type (no extension-membership record links the type named vector on the path pg_catalog, public to the vector extension). Nothing was created.");
    // the version is known here: an iterative mode this pgvector lacks is refused before any DDL
    const iterativeSupported = supportsIterative(report.pgvector);
    if (iterative.some((it) => it !== 'off') && !iterativeSupported) throw new ProbeError(`pgvector ${report.pgvector} has no hnsw.iterative_scan; run with --iterative off. Nothing was created.`);
    for (const s of ddl({ schema, dims })) {
      if (s !== `CREATE SCHEMA ${schema}`) { await q(s); continue; }
      try { await q(s); } catch (e) {
        // Refused and not created ONLY when PostgreSQL answered with an ERROR (severity exactly 'ERROR') and the
        // connection still answers the next catalog read. Anything else is an unknown outcome: a FATAL or PANIC
        // ends the session (the server may have committed the schema first), and so does a lost connection, the
        // driver's read timeout, or an ERROR after which the connection is gone.
        let refused = e?.severity === 'ERROR';
        if (refused) { try { await q(SCHEMA_EXISTS, [schema]); } catch { refused = false; } }
        if (!refused) report.schemaCreated = null;
        throw e;
      }
      report.schemaCreated = true;
    }

    // 1. load
    const tLoad = hr();
    let batch = [];
    const flush = async () => {
      if (!batch.length) return;
      const params = []; const vals = [];
      for (const r of batch) { const p = params.length; params.push(r.id, r.scope, vecLiteral(r.vec)); vals.push(`($${p + 1}, $${p + 2}, $${p + 3}::public.vector)`); }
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
        if (res.length !== want) throw new ProbeError(`the exact scan for shape ${sh.id} returned ${res.length} rows, expected ${want} from the loaded fixture; the rows are not all visible, so nothing is scored`);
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
    // the probe's own messages as written; any other error by its code only (errors.mjs), never an empty error
    report.error = errorText(e);
  } finally {
    await q('RESET ALL').catch(() => {});
  }
  // Every measured cell goes into the report, on the error path too: a run that fails in build two keeps build
  // one's cells (each cell's perBuild lists the builds it was measured in).
  for (const c of cells.values()) report.rows.push({ ...c, hnswEveryPlan: c.perBuild.every((b) => b.hnswPlans === b.queries), spread: spreadAcrossBuilds(c.perBuild) });
  return report;
}
