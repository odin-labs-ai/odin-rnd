import test from 'node:test';
import assert from 'node:assert/strict';
import { centers, plan, queriesFor, rowsFor, vecLiteral } from '../src/fixture.mjs';
import { aggregateCell, gate, scoreQuery, spreadAcrossBuilds, wilson } from '../src/metrics.mjs';
import { buildIndexSql, cellSettings, ddl, EXACT_SETTINGS, planNodes, postFilterQuery, query, scratchSchemaName, supportsIterative } from '../src/sql.mjs';
import { argvCarriesSecret, resolvePgUri } from '../src/connection.mjs';
import { renderText } from '../src/report.mjs';
import { runProbe } from '../src/run.mjs';
import { main, parseArgs } from '../bin/pgvector-filter-recall.mjs';
import { fakePg } from './fake-pg.mjs';
import { isCreateOnly } from './create-only.mjs';
// Connection strings with a user and password are built at load time, so this file holds no literal
// credential-shaped URI for a secret scanner to flag. The values are fake.
const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';

// No database: runProbe runs against fake-pg, which models pgvector's documented post-filter behaviour.
const quiet = () => { const out = []; return { out, log: (s) => out.push(s), err: (s) => out.push(s) }; };
const small = (over = {}) => ({
  schema: 'pgfr_test', rows: 1500, dims: 16, scopeSizes: [15, 300], broad: true, nq: 8, k: 10, builds: 2,
  arms: ['forced'], iterative: ['off', 'relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
  seed: 3, topics: 20, noise: 0.35, ...over,
});
const cell = (r, arm, it, shape) => r.rows.find((x) => x.arm === arm && x.iterative_scan === it && x.shape === shape);

test('fixture: deterministic per seed, scopes add up, unit vectors', () => {
  const a = [...rowsFor({ rows: 200, scopeSizes: [10, 50], dims: 8, seed: 5 })];
  const b = [...rowsFor({ rows: 200, scopeSizes: [10, 50], dims: 8, seed: 5 })];
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, [...rowsFor({ rows: 200, scopeSizes: [10, 50], dims: 8, seed: 6 })]);
  assert.deepEqual(plan({ rows: 200, scopeSizes: [10, 50] }).map((s) => [s.name, s.size]), [['s0_10', 10], ['s1_50', 50], ['filler', 140]]);
  assert.equal(a.filter((r) => r.scope === 's0_10').length, 10);
  for (const r of a.slice(0, 20)) assert.ok(Math.abs(Math.hypot(...r.vec) - 1) < 1e-9);
  assert.equal(centers({ topics: 4, dims: 8, seed: 1 }).length, 4);
  assert.deepEqual(queriesFor({ shape: 's0', nq: 3, dims: 8, seed: 1, scopeIndex: 0 }), queriesFor({ shape: 's0', nq: 3, dims: 8, seed: 1, scopeIndex: 0 }));
  assert.throws(() => plan({ rows: 10, scopeSizes: [8, 8] }), /more than --rows/);
  assert.equal(vecLiteral([0.1234567, -1]), '[0.123457,-1]');
});

test('scoring: hits, under-fill, tie swaps at the k-th distance, missed ranks', () => {
  const exact = [{ id: 1, d: 0.1 }, { id: 2, d: 0.2 }, { id: 3, d: 0.3 }];
  assert.deepEqual(scoreQuery(exact, exact, 3), { returned: 3, expected: 3, hits: 3, underFill: false, ordered: true, missedRanks: [] });
  const short = scoreQuery(exact, [{ id: 1, d: 0.1 }], 3);
  assert.equal(short.hits, 1); assert.ok(short.underFill); assert.deepEqual(short.missedRanks, [2, 3]);
  // id 9 ties the exact 3rd distance: an equal-distance swap is a hit, not a miss
  const tie = scoreQuery(exact, [{ id: 1, d: 0.1 }, { id: 2, d: 0.2 }, { id: 9, d: 0.3 }], 3);
  assert.equal(tie.hits, 3); assert.deepEqual(tie.missedRanks, []);
  // R40: a boundary tie never stands in for a strictly closer missing row. k=2, exact 0.1 and 0.3; the index
  // returns the exact 2nd row and another row at 0.3: rank 1 is missing, so 1 hit and missed rank 1.
  const k2 = scoreQuery([{ id: 1, d: 0.1 }, { id: 2, d: 0.3 }], [{ id: 2, d: 0.3 }, { id: 7, d: 0.3 }], 2);
  assert.equal(k2.hits, 1); assert.deepEqual(k2.missedRanks, [1]);
  assert.equal(aggregateCell([k2], [1], 2).recall, 0.5, 'a perfect-recall gate must not pass this query');
  // two tie rows can cover only as many missing boundary rows as there are: exact 0.1,0.3,0.3 (k=3), got 1 + two others at 0.3
  const twoTies = scoreQuery([{ id: 1, d: 0.1 }, { id: 2, d: 0.3 }, { id: 3, d: 0.3 }], [{ id: 1, d: 0.1 }, { id: 8, d: 0.3 }, { id: 9, d: 0.3 }], 3);
  assert.equal(twoTies.hits, 3); assert.deepEqual(twoTies.missedRanks, []);
  const oneBoundaryMissing = scoreQuery([{ id: 1, d: 0.1 }, { id: 2, d: 0.2 }, { id: 3, d: 0.3 }], [{ id: 2, d: 0.2 }, { id: 8, d: 0.3 }, { id: 9, d: 0.3 }], 3);
  assert.equal(oneBoundaryMissing.hits, 2); assert.deepEqual(oneBoundaryMissing.missedRanks, [1]);
  const graphMiss = scoreQuery(exact, [{ id: 2, d: 0.2 }, { id: 3, d: 0.3 }, { id: 8, d: 0.35 }], 3);
  assert.equal(graphMiss.hits, 2); assert.deepEqual(graphMiss.missedRanks, [1]);
  assert.equal(scoreQuery(exact, [{ id: 2, d: 0.2 }, { id: 1, d: 0.1 }], 3).ordered, false);
});

test('statistics: Wilson interval, per-cell totals, spread across builds, gate', () => {
  const [lo, hi] = wilson(90, 100);
  assert.ok(lo > 0.82 && lo < 0.84 && hi > 0.94 && hi < 0.95, `${lo} ${hi}`);
  assert.deepEqual(wilson(0, 0), [null, null]);
  const perfect = aggregateCell([{ hits: 10, expected: 10, returned: 10, underFill: false, ordered: true, missedRanks: [] }], [1], 10);
  const poor = aggregateCell([{ hits: 2, expected: 10, returned: 2, underFill: true, ordered: true, missedRanks: [3, 4, 5, 6, 7, 8, 9, 10] }], [2], 10);
  assert.equal(poor.recall, 0.2); assert.equal(poor.underFill, 1); assert.equal(poor.missedAtRankK, 1);
  const s = spreadAcrossBuilds([perfect, poor]);
  assert.deepEqual(s.recall, { min: 0.2, median: 0.6, max: 1 });
  assert.equal(s.outsideFirstBuildCI, 1);
  const viaHnsw = [{ hnswPlans: 1, queries: 1 }, { hnswPlans: 1, queries: 1 }];
  const rows = [{ arm: 'forced', iterative_scan: 'off', ef_search: 40, shape: 's0', perBuild: viaHnsw, spread: s }, { arm: 'exact', shape: 's0', spread: s }];
  assert.equal(gate(rows, {}).length, 0);
  assert.equal(gate(rows, { failOnUnderfill: true }).length, 1, 'the exact arm is never gated');
  assert.match(gate(rows, { minRecall: 0.9 })[0].why, /recall min 0.2000 < 0.9/);
  // R41: a forced row whose plans did not all use HNSW fails either gate, even with perfect recall
  const clean = spreadAcrossBuilds([perfect]);
  const fallback = [{ arm: 'forced', iterative_scan: 'off', ef_search: 40, shape: 's0', perBuild: [{ hnswPlans: 0, queries: 1 }], spread: clean }];
  assert.equal(gate(fallback, {}).length, 0, 'no gate set, nothing gated');
  assert.match(gate(fallback, { minRecall: 0 })[0].why, /^no-hnsw-plan: HNSW index in 0\/1 plans/);
  assert.match(gate(fallback, { failOnUnderfill: true })[0].why, /^no-hnsw-plan/);
  const plannerRow = [{ ...fallback[0], arm: 'planner' }];
  assert.equal(gate(plannerRow, { failOnUnderfill: true, minRecall: 0 }).length, 0, 'the planner arm records its plans, it is not required to use HNSW');
});

test('SQL: only create/insert/analyze/set/select statements; identifiers and integers validated', () => {
  const stmts = [
    ...ddl({ schema: 'pgfr_x', dims: 8 }),
    ...buildIndexSql({ schema: 'pgfr_x', build: 2, m: 16, efConstruction: 64 }),
    ...cellSettings({ arm: 'forced', iterative: 'strict_order', efSearch: 100, iterativeSupported: true }),
    ...EXACT_SETTINGS,
    query({ schema: 'pgfr_x', table: 'items', form: 'exact', scoped: true }),
    query({ schema: 'pgfr_x', table: 'items_b2', form: 'index', scoped: false }),
    postFilterQuery({ schema: 'pgfr_x', table: 'items_b2' }),
  ];
  // R48: every statement must be WHOLLY one create-only shape (anchored), not just start with an allowed verb
  for (const s of stmts) assert.ok(isCreateOnly(s), s);
  for (const s of stmts) assert.ok(!isCreateOnly(`${s}; ALTER SCHEMA pgfr_x RENAME TO pgfr_y`), `a trailing second statement must be refused: ${s}`);
  assert.ok(!isCreateOnly('CREATE INDEX ON pgfr_x.items (scope); UPDATE pgfr_x.items SET scope = $1'));
  assert.ok(!isCreateOnly('ANALYZE pgfr_x.items; ALTER TABLE pgfr_x.items RENAME TO gone'));
  assert.ok(!isCreateOnly('ANALYZE pgfr_x.items\n'), 'trailing text, even a newline, is refused');
  for (const tail of ['\r', '\r\n', '\u2028', ';', '; ']) assert.ok(!isCreateOnly(`ANALYZE pgfr_x.items${tail}`), `a trailing ${JSON.stringify(tail)} is refused`);
  assert.ok(!isCreateOnly('ANALYZE pgfr_x.items\nDELETE FROM pgfr_x.items'), 'a second statement on a new line is refused');
  assert.ok(!isCreateOnly('SET search_path = public'), 'SET is allowed only for the settings the probe uses');
  assert.throws(() => ddl({ schema: 'x; select 1', dims: 8 }), /safe lower-case SQL identifier/);
  assert.throws(() => query({ schema: 'pgfr_x', table: 'Items', form: 'index' }), /identifier/);
  assert.throws(() => cellSettings({ arm: 'forced', iterative: 'off', efSearch: 0, iterativeSupported: true }), /ef_search/);
  assert.throws(() => cellSettings({ arm: 'forced', iterative: 'relaxed_order', efSearch: 40, iterativeSupported: false }), /0\.8\.0/);
  assert.ok(!cellSettings({ arm: 'planner', iterative: 'off', efSearch: 40, iterativeSupported: true }).some((s) => s.includes('enable_')));
  assert.match(scratchSchemaName(0, () => 0), /^pgfr_0_0000$/);
  assert.notEqual(scratchSchemaName(1, () => 0.1), scratchSchemaName(1, () => 0.2));
  assert.ok(supportsIterative('0.8.0') && supportsIterative('1.0.0') && !supportsIterative('0.7.4'));
  assert.equal(planNodes([{ Plan: { 'Node Type': 'Limit', Plans: [{ 'Node Type': 'Index Scan', 'Index Name': 'i' }] } }]), 'Limit > Index Scan(i)');
});

test('probe end to end (fake pgvector): iterative scan fills every scope, the exact arm is the reference', async () => {
  const pg = fakePg();
  const r = await runProbe(pg, small());
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.builds.length, 2);
  for (const shape of ['broad', 's0_15', 's1_300']) {
    const c = cell(r, 'forced', 'relaxed_order', shape);
    assert.equal(c.spread.recall.min, 1, shape);
    assert.equal(c.spread.underFill.max, 0, shape);
    assert.equal(c.perBuild.length, 2);
    assert.equal(c.perBuild[0].hnswPlans, 8, 'EXPLAIN shows the build table\'s HNSW index');
  }
  assert.equal(cell(r, 'exact', null, 's0_15').spread.recall.min, 1);
  // every statement the probe issued was in fake-pg's create-only vocabulary (it throws otherwise)
  assert.ok(pg.statements.some((s) => s.startsWith('CREATE TABLE pgfr_test.items_b2 (LIKE')));
  assert.equal(r.schemaCreated, true);
  assert.match(renderText(r), /scratch schema pgfr_test was created by this run and is left in place: remove it/);
});

test('create-only: every statement of a full run (both arms, all modes, postfilter) is wholly allowed; the fake refuses trailing text', async () => {
  const pg = fakePg();
  const r = await runProbe(pg, small({ arms: ['forced', 'planner'], iterative: ['off', 'relaxed_order', 'strict_order'], includePostfilter: true }));
  assert.equal(r.error, undefined, r.error);
  for (const kind of ['INSERT INTO pgfr_test.items (', 'SELECT 1 FROM pg_catalog.pg_namespace', 'EXPLAIN (FORMAT JSON) SELECT id, d FROM (', 'CREATE INDEX items_b2_hnsw']) {
    assert.ok(pg.statements.some((s) => s.startsWith(kind)), `the run issued ${kind}`);
  }
  const bad = pg.statements.filter((s) => !isCreateOnly(s) || s.includes(';'));
  assert.deepEqual(bad, []);
  // negative: an allowed statement followed by a second statement is refused by the fake itself
  const f = fakePg({ existingSchemas: ['pgfr_x'] });
  await assert.rejects(f.query('ANALYZE pgfr_x.items; ALTER SCHEMA pgfr_x RENAME TO pgfr_y'), /outside the create-only vocabulary/);
  await assert.rejects(f.query('CREATE INDEX ON pgfr_x.items (scope) WHERE true; UPDATE pgfr_x.items SET scope = $1', ['x']), /outside the create-only vocabulary/);
  await assert.rejects(f.query('CREATE SCHEMA pgfr_z; ALTER SCHEMA pgfr_x RENAME TO pgfr_y'), /outside the create-only vocabulary/);
});

test('forced cells count only with an HNSW plan in every query: an exact fallback is marked no-hnsw-plan and fails the gate', async () => {
  // the fake's forced plan falls back to an exact scan: perfect recall, no HNSW index in any plan
  const r = await runProbe(fakePg({ forcedUsesHnsw: false }), small());
  assert.equal(r.error, undefined, r.error);
  const c = cell(r, 'forced', 'off', 's0_15');
  assert.equal(c.spread.recall.min, 1, 'the fallback scores perfect recall');
  assert.equal(c.spread.underFill.max, 0);
  assert.equal(c.hnswEveryPlan, false);
  assert.ok(c.perBuild.every((b) => b.hnswPlans === 0));
  assert.ok(gate(r.rows, { failOnUnderfill: true }).every((g) => /^no-hnsw-plan/.test(g.why)));
  assert.equal(gate(r.rows, { failOnUnderfill: true }).length, 6, 'all 6 forced cells (2 modes x 3 shapes)');
  assert.match(renderText(r), /forced {5}off .* s0_15 .*no-hnsw-plan \(HNSW in 0\/8\)/);
  // with HNSW in every plan the same cells carry hnswEveryPlan
  const ok = await runProbe(fakePg(), small());
  assert.ok(ok.rows.filter((x) => x.arm === 'forced').every((x) => x.hnswEveryPlan === true));
  // the CLI: a gate that would otherwise pass exits 4
  const args = ['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '8', '--builds', '1', '--arms', 'forced', '--ef', '40', '--seed', '3', '--topics', '20', '--schema', 'pgfr_cli', '--iterative', 'relaxed_order'];
  const env = { PG_URI: (cred('postgresql', 'u', 'p') + 'fake:5432/d') };
  assert.equal(await main([...args, '--fail-on-underfill'], { ...quiet(), env, makeClient: () => fakePg() }), 0);
  for (const g of [['--fail-on-underfill'], ['--min-recall', '0']]) {
    const out = quiet();
    assert.equal(await main([...args, ...g], { ...out, env, makeClient: () => fakePg({ forcedUsesHnsw: false }) }), 4, g.join(' '));
    assert.match(out.out.join('\n'), /GATE: 3 failing cell.*\n.*no-hnsw-plan/s);
  }
});

test('KNOWN-RED: iterative_scan off on a small scope under-fills; the post-filter form comes back short', async () => {
  const r = await runProbe(fakePg(), small({ includePostfilter: true }));
  assert.equal(r.error, undefined, r.error);
  const off = cell(r, 'forced', 'off', 's0_15');
  assert.ok(off.spread.underFill.max > 0, `under-fill ${off.spread.underFill.max}`);
  assert.ok(off.spread.recall.max < 1);
  const post = cell(r, 'postfilter', 'off', 's0_15');
  assert.ok(post.spread.underFill.max >= 6, `post-filter under-fill ${post.spread.underFill.max}/8`);
  assert.ok(gate(r.rows, { failOnUnderfill: true }).some((g) => g.arm === 'postfilter'));
  // the big scope and the unfiltered shape are fine even with iterative scan off: the defect is scope-size dependent
  assert.equal(cell(r, 'forced', 'off', 'broad').spread.underFill.max, 0);
});

test('the probe refuses a schema that already exists and an old pgvector with iterative modes', async () => {
  const r1 = await runProbe(fakePg({ existingSchemas: ['pgfr_test'] }), small());
  assert.match(r1.error, /already exists/);
  // R33: a refused run created nothing, so it must not tell the operator to remove the existing schema
  assert.equal(r1.schemaCreated, false);
  const t1 = renderText(r1);
  assert.doesNotMatch(t1, /remove it|scratch schema pgfr_test/);
  assert.match(t1, /this run created no scratch schema; schema pgfr_test is not the probe's to remove/);
  const viaCli = quiet();
  assert.equal(await main(['--schema', 'pgfr_taken'], { ...viaCli, env: { PG_URI: (cred('postgresql', 'u', 'p') + 'fake:5432/d') }, makeClient: () => fakePg({ existingSchemas: ['pgfr_taken'] }) }), 1);
  assert.doesNotMatch(viaCli.out.join('\n'), /remove it/);
  // a CREATE SCHEMA that itself fails (created concurrently after the check) is not this run's schema either
  const racing = fakePg();
  const raceQuery = racing.query;
  racing.query = (text, params) => (text === 'CREATE SCHEMA pgfr_test' ? Promise.reject(Object.assign(new Error('schema "pgfr_test" already exists'), { severity: 'ERROR', code: '42P06' })) : raceQuery(text, params));
  const r0 = await runProbe(racing, small());
  assert.equal(r0.schemaCreated, false);
  assert.doesNotMatch(renderText(r0), /remove it/);
  const r2 = await runProbe(fakePg({ pgvector: '0.7.4' }), small());
  assert.match(r2.error, /no hnsw.iterative_scan/);
  // code round pos 13: the version is known before any DDL, so this refusal creates nothing
  assert.equal(r2.schemaCreated, false, 'the iterative-scan refusal comes before CREATE SCHEMA');
  assert.match(renderText(r2), /this run created no scratch schema/);
  const r3 = await runProbe(fakePg({ pgvector: '0.7.4' }), small({ iterative: ['off'] }));
  assert.equal(r3.error, undefined);
});

test('connections: env or file, never argv; the report names the source, never the host or the password', () => {
  assert.equal(resolvePgUri({ env: { PG_URI: 'postgresql://a@h:5432/d' } }).source, 'env PG_URI');
  assert.equal(resolvePgUri({ env: {}, connectionFile: '/c', readFile: () => ('PG_URI="' + cred('postgresql', 'u', 'p') + 'h:5/d"\n') }).uri, (cred('postgresql', 'u', 'p') + 'h:5/d'));
  assert.throws(() => resolvePgUri({ env: {} }), /no connection/);
  assert.throws(() => resolvePgUri({ env: { PG_CONNECTION_FILE: '/c' }, readFile: () => 'X=1' }), /no PG_URI= line/);
  // R27: PG_URI plus a connection file (flag or env) is refused; neither silently wins
  const reads = [];
  const readFile = (p) => { reads.push(p); return 'PG_URI=' + cred('postgresql', 'u', 'p') + 'file:5432/d'; };
  assert.throws(() => resolvePgUri({ env: { PG_URI: 'postgresql://a@env/d' }, connectionFile: '/c', readFile }), /two connection sources; unset one \(env PG_URI and --connection-file\)$/);
  assert.throws(() => resolvePgUri({ env: { PG_URI: 'postgresql://a@env/d', PG_CONNECTION_FILE: '/c' }, readFile }), /two connection sources; unset one \(env PG_URI and env PG_CONNECTION_FILE\)$/);
  assert.deepEqual(reads, [], 'refused before reading the file');
  assert.throws(() => resolvePgUri({ env: { PG_CONNECTION_FILE: '/c' }, connectionFile: '/d', readFile }), /two connection sources; unset one \(--connection-file and env PG_CONNECTION_FILE\)$/);
  assert.equal(resolvePgUri({ env: {}, connectionFile: '/d', readFile }).source, '--connection-file');
  assert.equal(resolvePgUri({ env: { PG_CONNECTION_FILE: 'c.env' }, readFile }).file, 'c.env', 'the file path is returned for the output check, not printed');
  assert.ok(argvCarriesSecret([('--x=' + cred('postgres', 'u', 'p') + 'h/d')]) && !argvCarriesSecret(['--connection-file', 'c.env']));
});

test('CLI: usage errors exit 2, a connection string on argv is refused, the gate exits 4', async () => {
  const q = quiet();
  assert.equal(await main([(cred('postgresql', 'u', 'secret') + 'h/d')], { ...q, env: {} }), 2);
  assert.ok(!q.out.join('\n').includes('secret'));
  assert.match(parseArgs(['--rows', '5']).error, /--rows/);
  assert.match(parseArgs(['--arms', 'forced,magic']).error, /unknown arm/);
  assert.match(parseArgs(['--rows', '100', '--scopes', '60,60']).error, /more than --rows/);
  assert.match(parseArgs(['--schema', 'Bad-Name']).error, /identifier/);
  assert.match(parseArgs(['--min-recall', '2']).error, /min-recall/);
  assert.equal(await main([], { ...quiet(), env: {} }), 2, 'no connection configured');
  // R27 + R28: refused with exit 2 BEFORE any client is made or connected
  let made = 0;
  const spy = () => { made++; return fakePg(); };
  const envUri = { PG_URI: (cred('postgresql', 'u', 'p') + 'fake:5432/d') };
  const two = quiet();
  assert.equal(await main(['--connection-file', '/nonexistent/pg.env', '--schema', 'pgfr_two'], { ...two, env: envUri, makeClient: spy }), 2);
  assert.match(two.out.join('\n'), /two connection sources; unset one/);
  assert.equal(await main(['--schema', 'pgfr_two'], { ...quiet(), env: { ...envUri, PG_CONNECTION_FILE: '/nonexistent/pg.env' }, makeClient: spy }), 2);
  for (const bad of [['--json', '--fail-on-underfill'], ['--json', '--min-recall', '0.9'], ['--min-recall', '--fail-on-underfill'], ['--schema', '--help'], ['--connection-file', '--json', 'out.json']]) {
    const o = quiet();
    assert.equal(await main(bad, { ...o, env: envUri, makeClient: spy }), 2, bad.join(' '));
    assert.match(o.out.join('\n'), /needs a value, got an option instead/);
  }
  assert.equal(made, 0, 'no client was made for a refused invocation');
  const args = ['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '8', '--builds', '1', '--arms', 'forced', '--ef', '40', '--seed', '3', '--topics', '20', '--schema', 'pgfr_cli'];
  const env = { PG_URI: (cred('postgresql', 'u', 'p') + 'fake:5432/d') };
  const green = quiet();
  assert.equal(await main([...args, '--iterative', 'relaxed_order', '--fail-on-underfill'], { ...green, env, makeClient: () => fakePg() }), 0);
  assert.match(green.out.join('\n'), /gate: PASS/);
  const red = quiet();
  assert.equal(await main([...args, '--iterative', 'off', '--fail-on-underfill'], { ...red, env, makeClient: () => fakePg() }), 4);
  assert.match(red.out.join('\n'), /GATE: \d+ failing cell/);
  const down = quiet();
  const refusing = { ...fakePg(), async connect() { throw new Error('ECONNREFUSED'); } };
  assert.equal(await main(args, { ...down, env, makeClient: () => refusing }), 1);
  assert.ok(!down.out.join('\n').includes('u:p@'));
});

test('no vector extension: the probe stops before creating anything and never installs it', async () => {
  const pg = fakePg({ pgvector: null });
  const q = quiet();
  const code = await main(['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '8', '--builds', '1', '--arms', 'forced', '--schema', 'pgfr_noext'],
    { ...q, env: { PG_URI: cred('postgresql', 'u', 'p') + 'fake:5432/d' }, makeClient: () => pg });
  assert.equal(code, 1);
  assert.ok(!pg.statements.some(s => /^CREATE /.test(s)), 'nothing was created');
  assert.ok(!pg.statements.some(s => /EXTENSION/.test(s) && !/^SELECT/.test(s)), 'no extension statement');
  assert.match(q.out.join('\n'), /vector extension is not installed/);
});
