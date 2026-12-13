// Round 2 review items: argument values never printed, statement timeouts on the session, a failed later build
// keeps the earlier builds' cells, and the vector type must resolve on the connection's search_path.
// Each test runs through the real module entry points (main, runProbe) with injected env and the fake client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../bin/pgvector-filter-recall.mjs';
import { renderText } from '../src/report.mjs';
import { runProbe } from '../src/run.mjs';
import { fakePg } from './fake-pg.mjs';

// Connection strings with a user and password are built at load time, so this file holds no literal
// credential-shaped URI for a secret scanner to flag. The values are fake.
const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const SECRET = ['s3', 'cret'].join('');
const goodUri = () => cred('postgresql', 'u', 'p') + 'scratch.example:5432/d';
const quiet = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };
const SMALL = ['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '4', '--builds', '1', '--arms', 'forced', '--ef', '40', '--iterative', 'relaxed_order', '--seed', '3', '--topics', '20'];
const small = (over = {}) => ({
  schema: 'pgfr_test', rows: 1500, dims: 16, scopeSizes: [15, 300], broad: true, nq: 8, k: 10, builds: 2,
  arms: ['forced'], iterative: ['off', 'relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
  seed: 3, topics: 20, noise: 0.35, ...over,
});

// #6 (round 2): a credential-bearing mongodb URI in any option is refused as a connection string on argv, and
// no validation message prints the value it refuses.
const ECHO_ROWS = [
  ['a mongodb:// URI as --schema', () => ['--schema', cred('mongodb', 'u', SECRET) + 'leak.example/d']],
  ['a mongodb+srv:// URI as --schema', () => ['--schema', cred('mongodb+srv', 'u', SECRET) + 'leak.example/d']],
  ['a mongodb:// URI as --arms=', () => ['--arms=' + cred('mongodb', 'u', SECRET) + 'leak.example/d']],
  ['a bad --schema value', () => ['--schema', 'Bad-' + SECRET]],
  ['an unknown --arms entry', () => ['--arms', 'forced,' + SECRET]],
  ['an unknown --iterative mode', () => ['--iterative', SECRET]],
  ['a non-number --rows', () => ['--rows', '99' + SECRET]],
  ['a non-number --ef entry', () => ['--ef', '40,' + SECRET]],
  ['a non-number --min-recall', () => ['--min-recall', SECRET]],
  ['a non-number --noise', () => ['--noise', SECRET]],
  ['an out-of-range --rows', () => ['--rows', '9']],
  ['an option-shaped --json value', () => ['--json', '-' + SECRET]],
];
for (const [label, argv] of ECHO_ROWS) {
  test(`#6 argv: ${label} is refused (exit 2), no client made, the value not printed`, async () => {
    const o = quiet(); let made = 0;
    const a = argv();
    const code = await main(a, { ...o, env: { PG_URI: goodUri() }, makeClient: () => { made++; return fakePg(); } });
    assert.equal(code, 2, o.out.join('\n'));
    assert.equal(made, 0, 'no client was made');
    const text = o.out.join('\n');
    const value = a.length === 2 ? a[1] : a[0].slice(a[0].indexOf('=') + 1);
    assert.ok(!text.includes(SECRET) && !text.includes('leak.example') && !text.includes(value), text);
  });
}

// #5: every statement of the run is bounded; lock_timeout and statement_timeout are startup parameters (the
// session defaults), so the probe's own RESET ALL keeps them.
test('#5 timeouts: the client config bounds lock waits, statements and reads, and the driver sends the first two at startup', async () => {
  const configs = [];
  assert.equal(await main([...SMALL, '--schema', 'pgfr_bounds'], { ...quiet(), env: { PG_URI: goodUri() }, makeClient: (c) => { configs.push(c); return fakePg(); } }), 0);
  const c = configs[0] ?? {};
  for (const k of ['lock_timeout', 'statement_timeout', 'query_timeout']) assert.ok(Number.isFinite(c[k]) && c[k] > 0, `${k} is ${c[k]}`);
  const pg = (await import('pg')).default;
  const startup = new pg.Client(c).getStartupConf();
  assert.equal(startup.lock_timeout, String(c.lock_timeout));
  assert.equal(startup.statement_timeout, String(c.statement_timeout));
  // the consequence the timeout buys: a CREATE SCHEMA that gives up on a lock ends the run with exit 1 and a
  // filled --json report, not a hang with an empty file
  const d = mkdtempSync(join(tmpdir(), 'pgfr-lock-'));
  try {
    const blocked = fakePg();
    const orig = blocked.query;
    blocked.query = (text, params) => (text === 'CREATE SCHEMA pgfr_locked' ? Promise.reject(Object.assign(new Error('canceling statement due to lock timeout'), { severity: 'ERROR', code: '55P03' })) : orig(text, params));
    const o = quiet();
    assert.equal(await main([...SMALL, '--schema', 'pgfr_locked', '--json', join(d, 'r.json')], { ...o, env: { PG_URI: goodUri() }, makeClient: () => blocked }), 1);
    const report = JSON.parse(readFileSync(join(d, 'r.json'), 'utf8'));
    assert.match(report.error, /database or driver error \(55P03\)/);
    assert.equal(report.schemaCreated, false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// #8: a failure at the start of build two keeps build one's measured cells in the report.
test('#8 partial run: a failure at the start of build two keeps build one\'s cells', async () => {
  const pg = fakePg();
  const orig = pg.query;
  pg.query = (text, params) => (text.startsWith('CREATE TABLE pgfr_test.items_b2 ') ? Promise.reject(Object.assign(new Error('injected: build two failed'), { code: 'XX000' })) : orig(text, params));
  const r = await runProbe(pg, small());
  assert.match(r.error, /database or driver error \(XX000\)/);
  assert.equal(r.builds.length, 1);
  const forced = r.rows.filter((x) => x.arm === 'forced');
  assert.equal(forced.length, 6, 'all 6 forced cells of build one (2 modes x 3 shapes)');
  for (const c of forced) { assert.equal(c.perBuild.length, 1); assert.equal(c.perBuild[0].build, 1); assert.equal(c.spread.builds, 1); }
  assert.match(renderText(r), /forced {5}relaxed_order .* s0_15 /);
});

// #9: the vector type must resolve on the connection's search_path before anything is created.
test('#9 search_path: the vector type not resolving stops the run before the scratch schema, exit 1', async () => {
  const pg = fakePg({ vectorOnPath: false });
  const r = await runProbe(pg, small());
  assert.match(r.error ?? '', /the type `vector` on this connection's search_path is not the vector extension's type/);
  assert.equal(r.schemaCreated, false);
  assert.ok(!pg.statements.some((s) => /^CREATE /.test(s)), 'nothing was created');
  const o = quiet();
  assert.equal(await main([...SMALL, '--schema', 'pgfr_nopath'], { ...o, env: { PG_URI: goodUri() }, makeClient: () => fakePg({ vectorOnPath: false }) }), 1);
  assert.match(o.out.join('\n'), /is not the vector extension's type/);
  assert.match(o.out.join('\n'), /this run created no scratch schema/);
});
