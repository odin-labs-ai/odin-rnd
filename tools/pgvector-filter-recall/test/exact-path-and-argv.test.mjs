// Mirror de634c2: 41e/new-2 (the search_path read-back accepts only the exact string PostgreSQL echoes for the
// value the probe sent: no trim, no split, no quote stripping) and full-8 (an unknown option never prints its
// token; a connection string anywhere in an argument is refused as one).
import test from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../bin/pgvector-filter-recall.mjs';
import { argvCarriesSecret } from '../src/connection.mjs';
import { runProbe } from '../src/run.mjs';
import { fakePg } from './fake-pg.mjs';

const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const MARK = ['MA', 'RK', 'x7q'].join('');
const quiet = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };
const small = () => ({
  schema: 'pgfr_test', rows: 1500, dims: 16, scopeSizes: [15, 300], broad: true, nq: 8, k: 10, builds: 1,
  arms: ['forced'], iterative: ['relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
  seed: 3, topics: 20, noise: 0.35,
});
const REFUSED = "the connection's session settings differ from what the tool set at connect (search_path); refusing before any DDL. Nothing was created.";

// 41e/new-2: only 'pg_catalog,public' (what PostgreSQL 17 echoes for -c search_path=pg_catalog,public, with no
// space; confirmed live) passes.
test('41e exact search_path: the echoed string passes', async () => {
  const r = await runProbe(fakePg({ show: { search_path: 'pg_catalog,public' } }), small());
  assert.equal(r.error, undefined, r.error);
});
for (const [label, value] of [
  ['a leading U+00A0', ' pg_catalog,public'],
  ['a trailing U+00A0', 'pg_catalog,public '],
  ['a leading space', ' pg_catalog,public'],
  ['a space after the comma', 'pg_catalog, public'],
  ['a U+00A0 before the spaced form', ' pg_catalog, public'],
  ['quoted names', '"pg_catalog","public"'],
  ['a tab after the comma', 'pg_catalog,\tpublic'],
]) {
  test(`41e exact search_path: ${label} is refused before any DDL`, async () => {
    const pg = fakePg({ show: { search_path: value } });
    const r = await runProbe(pg, small());
    assert.equal(r.error, REFUSED);
    assert.equal(r.schemaCreated, false);
    assert.ok(!pg.statements.some((s) => /^CREATE /.test(s)), 'nothing was created');
  });
}

// full-8: the unknown-option message is constant; a scheme anywhere in an argument is refused as a connection string.
for (const [label, argv] of [
  ['a URI glued to an option name', () => ['--connection-file' + cred('postgresql', 'u', MARK) + 'h:5432/db']],
  ['a URI glued to an unknown option', () => ['--nope' + cred('mongodb+srv', 'u', MARK) + 'c0.example/']],
  ['a URI inside a short-option cluster', () => ['-x' + cred('postgres', 'u', MARK) + 'h:5432/db']],
]) {
  test(`full-8 argv: ${label} is refused (exit 2) without printing it`, async () => {
    const o = quiet(); let made = 0;
    const code = await main(argv(), { ...o, env: {}, makeClient: () => { made++; return fakePg(); } });
    assert.equal(code, 2);
    assert.equal(made, 0);
    const text = o.out.join('\n');
    assert.ok(!text.includes(MARK), text);
    assert.match(text, /a connection string was passed on the command line/);
  });
}
test('full-8 argv: an unknown option prints the constant text, never the token', async () => {
  const o = quiet();
  assert.equal(await main(['--fail-on-underfil' + MARK], { ...o, env: {} }), 2);
  const text = o.out.join('\n');
  assert.equal(text, 'unknown option (see --help)');
  assert.ok(!text.includes(MARK));
});
test('full-8 argv: the guard matches the scheme anywhere and nothing without it', () => {
  assert.equal(argvCarriesSecret(['--connection-file' + 'postgresql://h:5432/db']), true);
  assert.equal(argvCarriesSecret(['x' + 'MongoDB+SRV://c0']), true);
  assert.equal(argvCarriesSecret(['--connection-file', 'pg.env', '--schema', 'pgfr_x']), false);
});
