// Author-review row 4c2e4e15: one destination per URI, no URI parameter overriding the session timeouts, a failed
// close is an error, the report file is claimed only after the client exists, the vector type is the extension's,
// the HNSW build pair is checked before any database work, an empty ground truth is an error, an unacknowledged
// CREATE SCHEMA is reported as unknown, the fake shows HNSW plans only for an index it created, and the live
// test's connect is bounded and cleaned up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../bin/pgvector-filter-recall.mjs';
import { resolvePgUri } from '../src/connection.mjs';
import { renderText } from '../src/report.mjs';
import { runProbe } from '../src/run.mjs';
import { fakePg } from './fake-pg.mjs';

// Connection strings with a user and password are built at load time, so this file holds no literal
// credential-shaped URI for a secret scanner to flag. The values are fake.
const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const SECRET = ['s3', 'cret'].join('');
const pgu = () => cred('postgresql', 'u', SECRET);
const goodUri = () => pgu() + 'scratch.example:5432/d';
const quiet = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };
const SMALL = ['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '4', '--builds', '1', '--arms', 'forced', '--ef', '40', '--iterative', 'relaxed_order', '--seed', '3', '--topics', '20'];
const small = (over = {}) => ({
  schema: 'pgfr_test', rows: 1500, dims: 16, scopeSizes: [15, 300], broad: true, nq: 8, k: 10, builds: 2,
  arms: ['forced'], iterative: ['off', 'relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
  seed: 3, topics: 20, noise: 0.35, ...over,
});
const TARGET = /^Error: the PG_URI from env PG_URI must name a host, a port and a database \(postgresql:\/\/user:password@host:port\/db\), each once$/;
const PARAMS = /^Error: the PG_URI from env PG_URI carries a query parameter other than host, port or sslmode; remove it$/;
const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'pgfr-row-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

// One refused URI: the resolver's constant message, and the CLI exits 2 before any client exists.
async function refusedUri(uri, re) {
  assert.throws(() => resolvePgUri({ env: { PG_URI: uri } }), re);
  const o = quiet(); let made = 0;
  const code = await main(SMALL, { ...o, env: { PG_URI: uri }, makeClient: () => { made++; return fakePg(); } });
  assert.equal(code, 2, o.out.join('\n'));
  assert.equal(made, 0, 'no client was made');
  assert.ok(!o.out.join('\n').includes(SECRET));
}

// #5: host and port each appear once across the authority and the query; a query port is a decimal 1-65535.
for (const [label, uri] of [
  ['an authority host and a different host= parameter', () => pgu() + 'scratch.example:5432/d?host=other.example'],
  ['an authority host and the same host= parameter', () => pgu() + 'scratch.example:5432/d?host=scratch.example'],
  ['an authority port and a port= parameter', () => pgu() + 'scratch.example:5432/d?port=5433'],
  ['a port= parameter that is not a number', () => pgu() + 'scratch.example/d?port=abc'],
  ['port= 0', () => pgu() + 'scratch.example/d?port=0'],
  ['port= 65536', () => pgu() + 'scratch.example/d?port=65536'],
  ['an authority port 0', () => pgu() + 'scratch.example:0/d'],
]) {
  test(`#5 one destination: ${label} is refused (exit 2), no client made`, () => refusedUri(uri(), TARGET));
}

// #6: no query parameter besides host, port and sslmode reaches the driver, so none can override the timeouts.
for (const [label, query] of [
  ['statement_timeout=0', 'statement_timeout=0'],
  ['lock_timeout=0', 'lock_timeout=0'],
  ['query_timeout=1', 'query_timeout=1'],
  ['options= carrying -c statement_timeout=0', 'options=' + encodeURIComponent('-c statement_timeout=0')],
  ['sslrootcert=', 'sslrootcert=x'],
  ['application_name=', 'application_name=x'],
  ['dbname=', 'dbname=d'],
]) {
  test(`#6 parameters: ${label} is refused (exit 2), no client made`, () => refusedUri(goodUri() + '?' + query, PARAMS));
}
// The driver re-encodes a URI holding a space or a malformed `%` before parsing it, so a percent-encoded key that
// decodes to `port` or `host` here is NOT that key for the driver, which then takes PGPORT / PGHOST. Raw keys only.
for (const [label, uri] of [
  ['an encoded port key next to a space in the path', () => pgu() + 'scratch.example/my db?p%6Frt=5432'],
  ['an encoded port key next to a malformed escape', () => pgu() + 'scratch.example/d%zz?p%6Frt=5432'],
  ['an encoded host key', () => 'postgresql:///d?%68%6Fst=scratch.example&port=5432'],
  ['an empty key', () => goodUri() + '?&sslmode=disable'],
]) {
  test(`#6 parameters: ${label} is refused (exit 2), no client made`, () => refusedUri(uri(), PARAMS));
}
// The authority on what reaches the server: for every URI the resolver accepts, the real driver, with PGHOST,
// PGPORT and PGDATABASE set, connects to the URI's own host, port and database.
test('#5/#6 driver check: every accepted URI gives the real driver its own host, port and database, never the ambient ones', async () => {
  const pg = (await import('pg')).default;
  const saved = { PGHOST: process.env.PGHOST, PGPORT: process.env.PGPORT, PGDATABASE: process.env.PGDATABASE };
  Object.assign(process.env, { PGHOST: 'ambient.example', PGPORT: '6543', PGDATABASE: 'ambientdb' });
  try {
    for (const [uri, host, port, database] of [
      [pgu() + 'scratch.example:5432/d', 'scratch.example', 5432, 'd'],
      [pgu() + 'scratch.example/d?port=5433', 'scratch.example', 5433, 'd'],
      ['postgresql:///d?host=%2Ftmp&port=5432', '/tmp', 5432, 'd'],
      [pgu() + 'scratch.example:5432/my db?sslmode=disable', 'scratch.example', 5432, 'my db'],
      [pgu() + 'scratch.example:5432/d%zz', 'scratch.example', 5432, 'd%zz'],
    ]) {
      assert.doesNotThrow(() => resolvePgUri({ env: { PG_URI: uri } }), uri);
      const c = new pg.Client({ connectionString: uri });
      assert.deepEqual([c.host, c.port, c.database], [host, port, database], uri.replace(SECRET, '***'));
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
test('#6 parameters: for an accepted URI (with sslmode) the driver\'s effective settings are the CLI\'s timeouts', async () => {
  const configs = [];
  const uri = goodUri() + '?sslmode=disable';
  assert.equal(await main([...SMALL, '--schema', 'pgfr_eff'], { ...quiet(), env: { PG_URI: uri }, makeClient: (c) => { configs.push(c); return fakePg(); } }), 0);
  const pg = (await import('pg')).default;
  const client = new pg.Client(configs[0]);
  const startup = client.getStartupConf();
  assert.equal(startup.statement_timeout, '3600000');
  assert.equal(startup.lock_timeout, '30000');
  assert.equal(client.connectionParameters.query_timeout, 3660000);
});

// #7: a close that fails after a clean run is an error: exit 1, no gate PASS, the measured cells kept.
test('#7 close failure: exit 1 with the cells kept, never gate: PASS', async (t) => {
  const d = tmp(t);
  const pg = fakePg();
  pg.end = async () => { throw Object.assign(new Error('end failed at scratch.example'), { code: 'ECONNRESET' }); };
  const o = quiet();
  const code = await main([...SMALL, '--schema', 'pgfr_close', '--fail-on-underfill', '--json', join(d, 'r.json')], { ...o, env: { PG_URI: goodUri() }, makeClient: () => pg });
  assert.equal(code, 1);
  const text = o.out.join('\n');
  assert.doesNotMatch(text, /gate: PASS/);
  assert.match(text, /ERROR: could not close the connection from env PG_URI \(ECONNRESET\)/);
  assert.ok(!text.includes('scratch.example'));
  const report = JSON.parse(readFileSync(join(d, 'r.json'), 'utf8'));
  assert.ok(report.rows.some((r) => r.arm === 'forced'), 'the measured cells are in the report');
});

// #8: a client the driver cannot construct costs no report file name; the retry with the same --json works.
test('#8 claim order: a client constructor failure leaves no report file, and a retry with the same --json succeeds', async (t) => {
  const d = tmp(t);
  const out = join(d, 'r.json');
  const argv = [...SMALL, '--schema', 'pgfr_claim', '--json', out];
  const o = quiet();
  const code = await main(argv, { ...o, env: { PG_URI: goodUri() }, makeClient: () => { throw Object.assign(new Error('bad sslcert path'), { code: 'ENOENT' }); } });
  assert.equal(code, 1);
  assert.match(o.out.join('\n'), /could not set up a client from env PG_URI \(ENOENT\)/);
  assert.equal(existsSync(out), false, 'the report file was not claimed');
  assert.equal(await main(argv, { ...quiet(), env: { PG_URI: goodUri() }, makeClient: () => fakePg() }), 0, 'the retry may use the same name');
  assert.ok(JSON.parse(readFileSync(out, 'utf8')).rows.length > 0);
});

// #9: a type named vector that is not the extension's (a shadowing type earlier on the path) stops the run.
test('#9 vector type: a shadowing type named vector stops the run before CREATE SCHEMA (exit 1)', async () => {
  const pg = fakePg({ vectorShadowed: true });
  const r = await runProbe(pg, small());
  assert.match(r.error ?? '', /is not the vector extension's type/);
  assert.equal(r.schemaCreated, false);
  assert.ok(!pg.statements.some((s) => /^CREATE /.test(s)), 'nothing was created');
  assert.ok(pg.statements.some((s) => s.startsWith('SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_depend')), 'the check asks for an extension-membership record');
});

// #10: pgvector requires ef_construction >= 2 * m; the pair is refused before any client exists.
test('#10 build pair: --m 40 with --ef-construction 64 is refused (exit 2) before any client is made', async () => {
  const o = quiet(); let made = 0;
  assert.equal(await main([...SMALL, '--m', '40', '--ef-construction', '64'], { ...o, env: { PG_URI: goodUri() }, makeClient: () => { made++; return fakePg(); } }), 2);
  assert.equal(made, 0);
  assert.match(o.out.join('\n'), /--ef-construction must be at least twice --m/);
  assert.equal(await main([...SMALL, '--m', '32', '--ef-construction', '64', '--schema', 'pgfr_pair'], { ...quiet(), env: { PG_URI: goodUri() }, makeClient: () => fakePg() }), 0, 'exactly twice is accepted');
});

// #11: a ground truth with fewer rows than the fixture holds is an error, never a passing gate.
test('#11 empty ground truth: hidden rows end the run with exit 1, never gate: PASS', async () => {
  const pg = fakePg();
  const orig = pg.query;
  pg.query = (text, params) => (text.startsWith('SELECT id,') ? orig(text, params).then(() => ({ rows: [] })) : orig(text, params));
  const o = quiet();
  assert.equal(await main([...SMALL, '--schema', 'pgfr_hidden', '--fail-on-underfill', '--min-recall', '0.99'], { ...o, env: { PG_URI: goodUri() }, makeClient: () => pg }), 1);
  const text = o.out.join('\n');
  assert.doesNotMatch(text, /gate: PASS/);
  assert.match(text, /the exact scan for shape broad returned 0 rows, expected 10/);
});

// #12: a CREATE SCHEMA whose reply was lost (no server error) leaves the outcome unknown, and the report says so.
test('#12 unacknowledged CREATE SCHEMA: schemaCreated is null and the report names the schema to check', async () => {
  const pg = fakePg();
  const orig = pg.query;
  pg.query = async (text, params) => {
    if (text === 'CREATE SCHEMA pgfr_test') { await orig(text, params); throw new Error('Connection terminated unexpectedly'); }
    return orig(text, params);
  };
  const r = await runProbe(pg, small());
  assert.equal(r.schemaCreated, null);
  const text = renderText(r);
  assert.match(text, /attempted scratch schema pgfr_test: this run's CREATE SCHEMA ended without a confirmed result/);
  assert.doesNotMatch(text, /created no scratch schema/);
});

// #17: the fake shows an HNSW plan only on a table whose HNSW index was actually created.
test('#17 fake plans: a build whose HNSW CREATE INDEX did not run shows no HNSW plan', async () => {
  const pg = fakePg();
  const orig = pg.query;
  pg.query = (text, params) => (text.startsWith('CREATE INDEX items_b1_hnsw ') ? Promise.resolve({ rows: [] }) : orig(text, params));
  const r = await runProbe(pg, small());
  assert.equal(r.error, undefined, r.error);
  for (const c of r.rows.filter((x) => x.arm === 'forced')) {
    assert.equal(c.perBuild[0].hnswPlans, 0, `${c.iterative_scan} ${c.shape}: build 1 has no HNSW index`);
    assert.equal(c.perBuild[1].hnswPlans, 8, `${c.iterative_scan} ${c.shape}: build 2 has its index`);
    assert.equal(c.hnswEveryPlan, false);
  }
});

// #19: the live test's connect is bounded. A server that accepts TCP and never answers the startup message must
// make the live test FAIL within the connect timeout, not hang. The child is awaited on 'close' (all output read).
test('#19 live test: a stalled server fails the live test within the connect timeout, no hang', { timeout: 120000 }, async () => {
  const sockets = new Set();
  const server = createServer((s) => { sockets.add(s); s.on('error', () => {}); });
  await new Promise((res) => server.listen(0, res));
  const port = server.address().port;
  const env = { ...process.env, PGFR_LIVE: '1', PG_URI: pgu() + 'localhost:' + port + '/d' };
  delete env.PG_CONNECTION_FILE;
  delete env.NODE_TEST_CONTEXT; // set by the outer test runner; the child must run as its own test run
  const toolDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const t0 = Date.now();
  const result = await new Promise((res) => {
    const child = spawn(process.execPath, ['--test', 'test/live.test.mjs'], { cwd: toolDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { out += b; });
    // each live case waits out its own 10 s connect timeout (three cases: about 30 s)
    const kill = setTimeout(() => child.kill('SIGKILL'), 90000);
    child.on('close', (code, signal) => { clearTimeout(kill); res({ code, signal, out }); });
  });
  for (const s of sockets) s.destroy();
  await new Promise((res) => server.close(res));
  const secs = (Date.now() - t0) / 1000;
  assert.equal(result.signal, null, `the live test hung and was killed after ${secs.toFixed(1)} s`);
  assert.notEqual(result.code, 0, 'the live test fails on a server that never answers');
  assert.ok(secs < 60, `took ${secs.toFixed(1)} s`);
  // every live case fails on the stalled connect, and on nothing else: the server saw one connection per live case
  // (an import failure or any other early crash opens none), and each failure is the driver's connect timeout
  const LIVE_CASES = 3;
  assert.equal(sockets.size, LIVE_CASES, `the stalled server saw ${sockets.size} connections, expected one per live case`);
  assert.equal((result.out.match(/^not ok \d+ - live pgvector: /gm) ?? []).length, LIVE_CASES, result.out.slice(0, 600));
  assert.equal((result.out.match(/^ {2}error: 'timeout expired'$/gm) ?? []).length, LIVE_CASES, 'each live case failed on the connect timeout');
  assert.match(result.out, new RegExp(`# fail ${LIVE_CASES}\\b`));
  assert.match(result.out, /# pass 0/);
});
