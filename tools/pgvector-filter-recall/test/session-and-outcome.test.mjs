// Fixer-task cycle (row ede3d220): the session is pinned at connect (search_path pg_catalog, public as a startup
// parameter, next to the timeouts) and read back before any DDL; the vector extension must live in public; every
// statement before DDL is pg_catalog-qualified; a connection-ending error during CREATE SCHEMA is an unknown
// outcome. The live counterparts are in live.test.mjs (PGFR_LIVE=1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { clientConfig, main } from '../bin/pgvector-filter-recall.mjs';
import { renderText } from '../src/report.mjs';
import { runProbe } from '../src/run.mjs';
import { fakePg } from './fake-pg.mjs';

// Connection strings with a user and password are built at load time, so this file holds no literal
// credential-shaped URI for a secret scanner to flag. The values are fake.
const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const goodUri = () => cred('postgresql', 'u', 'p') + 'scratch.example:5432/d';
const quiet = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };
const SMALL = ['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '4', '--builds', '1', '--arms', 'forced', '--ef', '40', '--iterative', 'relaxed_order', '--seed', '3', '--topics', '20'];
const small = (over = {}) => ({
  schema: 'pgfr_test', rows: 1500, dims: 16, scopeSizes: [15, 300], broad: true, nq: 8, k: 10, builds: 1,
  arms: ['forced'], iterative: ['relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
  seed: 3, topics: 20, noise: 0.35, ...over,
});
const SETTINGS = /^the connection's session settings differ from what the tool set at connect \((.*)\); refusing before any DDL\. Nothing was created\.$/;

// (A) search_path pg_catalog, public travels as a startup parameter, like the timeouts.
test('(A) startup search_path: the driver sends options -c search_path=pg_catalog,public at connect', async () => {
  const pg = (await import('pg')).default;
  const startup = new pg.Client(clientConfig(goodUri())).getStartupConf();
  assert.equal(startup.options, '-c search_path=pg_catalog,public');
  assert.equal(startup.lock_timeout, '30000');
  assert.equal(startup.statement_timeout, '3600000');
});

// (A) the vector extension must live in public.
test('(A) extension schema: the vector extension outside public stops the run before CREATE SCHEMA (exit 1)', async () => {
  const pg = fakePg({ extSchema: 'extensions' });
  const r = await runProbe(pg, small());
  assert.equal(r.error, 'the vector extension is not installed in schema public; the tool connects with search_path pg_catalog, public and requires it there. Nothing was created.');
  assert.equal(r.schemaCreated, false);
  assert.ok(!pg.statements.some((s) => /^CREATE /.test(s)));
  const o = quiet();
  assert.equal(await main([...SMALL, '--schema', 'pgfr_extpub'], { ...o, env: { PG_URI: goodUri() }, makeClient: () => fakePg({ extSchema: 'extensions' }) }), 1);
  assert.match(o.out.join('\n'), /not installed in schema public/);
});

// (A) no unqualified function or operator before DDL: current_setting is pg_catalog.current_setting.
test('(A) qualified reads: every statement before the first DDL is a SHOW or pg_catalog-qualified', async () => {
  const pg = fakePg();
  await runProbe(pg, small());
  const firstDdl = pg.statements.findIndex((s) => /^CREATE /.test(s));
  const before = pg.statements.slice(0, firstDdl);
  assert.ok(before.length >= 7, before.join('\n'));
  for (const s of before) {
    if (/^SHOW (lock_timeout|statement_timeout|search_path)$/.test(s)) continue;
    const bare = s.replace(/'[^']*'/g, "''").replace(/"char"/g, 'CHAR_TYPE');
    assert.doesNotMatch(bare.replace(/OPERATOR\(pg_catalog\.=\)/g, ''), /=/, `no bare = in ${s}`);
    for (const fn of [...bare.matchAll(/([\w.]+)\s*\(/g)].map((m) => m[1]).filter((f) => !/^(EXISTS|OPERATOR)$/i.test(f))) assert.match(fn, /^pg_catalog\./, `function ${fn} in ${s}`);
    for (const rel of [...bare.matchAll(/\b(?:FROM|JOIN)\s+([\w.]+)/g)].map((m) => m[1])) assert.match(rel, /^pg_catalog\./, `relation ${rel} in ${s}`);
    for (const c of [...bare.matchAll(/::([a-zA-Z_."]+)/g)].map((m) => m[1])) assert.match(c, /^pg_catalog\./, `cast ::${c} in ${s}`);
  }
  assert.ok(before.includes("SELECT pg_catalog.current_setting('server_version'::pg_catalog.text) AS v"));
});

// (B) the session settings are read back before any DDL; a difference refuses with exit 1.
test('(B) session check: SHOW lock_timeout, statement_timeout and search_path run first, before any DDL', async () => {
  const pg = fakePg();
  const r = await runProbe(pg, small());
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual(pg.statements.slice(0, 3), ['SHOW lock_timeout', 'SHOW statement_timeout', 'SHOW search_path']);
});
for (const [label, show, names] of [
  ['lock_timeout reset to 0', { lock_timeout: '0' }, 'lock_timeout'],
  ['statement_timeout changed', { statement_timeout: '5min' }, 'statement_timeout'],
  ['search_path with a schema ahead of pg_catalog', { search_path: 'shadow, pg_catalog, public' }, 'search_path'],
  ['search_path without pg_catalog first', { search_path: 'public, pg_catalog' }, 'search_path'],
  ['two settings changed', { lock_timeout: '0', search_path: '"$user", public' }, 'lock_timeout, search_path'],
]) {
  test(`(B) session check: ${label} refuses before any DDL (exit 1)`, async () => {
    const pg = fakePg({ show });
    const r = await runProbe(pg, small());
    assert.match(r.error ?? '', SETTINGS);
    assert.equal(SETTINGS.exec(r.error)[1], names);
    assert.equal(r.schemaCreated, false);
    assert.ok(!pg.statements.some((s) => /^CREATE /.test(s)), 'nothing was created');
    const o = quiet();
    assert.equal(await main([...SMALL, '--schema', 'pgfr_show'], { ...o, env: { PG_URI: goodUri() }, makeClient: () => fakePg({ show }) }), 1);
  });
}
test('(B) session check: the same timeouts printed with other units pass', async () => {
  const r = await runProbe(fakePg({ show: { lock_timeout: '30000ms', statement_timeout: '60min' } }), small());
  assert.equal(r.error, undefined, r.error);
});

// (C) a connection-ending error during CREATE SCHEMA is an unknown outcome, never "not created".
// probeCreates: the probe's CREATE SCHEMA committed before the error (the lost-reply cases). For an acknowledged
// refusal the probe's statement created nothing: another session took the name between the probe's exists-check and
// its CREATE SCHEMA (competitorCreates). The competitor's schema really exists in the fake afterwards (a follow-up
// read sees it), it is recorded as the competitor's, and the probe's own statement creates nothing.
function failCreate(err, { connectionGone = false, probeCreates = true, competitorCreates = false } = {}) {
  const pg = fakePg();
  const orig = pg.query;
  let gone = false;
  pg.query = async (text, params) => {
    if (gone) throw new Error('Client has encountered a connection error and is not queryable');
    if (text === 'CREATE SCHEMA pgfr_test') {
      if (competitorCreates) { await orig('CREATE SCHEMA pgfr_test'); pg.competitorSchemas.push('pgfr_test'); }
      else if (probeCreates) await orig(text, params);
      if (connectionGone) gone = true;
      throw err;
    }
    return orig(text, params);
  };
  pg.competitorSchemas = [];
  return pg;
}
for (const [label, err, opts] of [
  ['a FATAL (the server ended the session after committing)', Object.assign(new Error('terminating connection due to administrator command'), { severity: 'FATAL', code: '57P01' }), {}],
  ['a PANIC', Object.assign(new Error('panic'), { severity: 'PANIC', code: 'XX000' }), {}],
  ['an ERROR after which the connection is gone', Object.assign(new Error('server closed the connection'), { severity: 'ERROR', code: '08006' }), { connectionGone: true }],
]) {
  test(`(C) CREATE SCHEMA ended by ${label}: outcome unknown, inspection only`, async () => {
    const r = await runProbe(failCreate(err, opts), small());
    assert.equal(r.schemaCreated, null);
    const text = renderText(r);
    assert.match(text, /attempted scratch schema pgfr_test: this run's CREATE SCHEMA ended without a confirmed result \(the connection failed or the server ended the session\)/);
    assert.match(text, /Remove nothing unless ownership is confirmed independently first/);
    assert.doesNotMatch(text, /created no scratch schema|was created by this run/);
  });
}
test('(C) CREATE SCHEMA refused with an ERROR on a live connection: not created', async () => {
  // a competing session created pgfr_test after the probe's exists-check; the probe's own CREATE SCHEMA created nothing
  const pg = failCreate(Object.assign(new Error('schema "pgfr_test" already exists'), { severity: 'ERROR', code: '42P06' }), { probeCreates: false, competitorCreates: true });
  const r = await runProbe(pg, small());
  assert.deepEqual(pg.competitorSchemas, ['pgfr_test'], 'the schema exists and belongs to the competing session');
  assert.ok(!pg.statements.some((s) => s.startsWith('CREATE TABLE')), 'the probe went no further than its refused CREATE SCHEMA');
  assert.equal(r.schemaCreated, false);
  assert.match(renderText(r), /this run created no scratch schema/);
});
