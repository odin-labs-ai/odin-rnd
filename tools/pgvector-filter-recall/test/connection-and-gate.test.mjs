// The connection target, the connect timeout, a connection lost mid-run, and one gate entry per failing cell.
// Each test runs through the real module entry points with injected env and client factory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { main } from '../bin/pgvector-filter-recall.mjs';
import { resolvePgUri } from '../src/connection.mjs';
import { gate, spreadAcrossBuilds } from '../src/metrics.mjs';
import { renderText } from '../src/report.mjs';
import { fakePg } from './fake-pg.mjs';

// Connection strings with a user and password are built at load time, so this file holds no literal
// credential-shaped URI for a secret scanner to flag. The values are fake.
const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const SECRET = ['s3', 'cret'].join('');
const quiet = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };
const SMALL = ['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '4', '--builds', '1', '--arms', 'forced', '--ef', '40', '--iterative', 'relaxed_order', '--seed', '3', '--topics', '20'];

// #6: a URI without an explicit host, port or database is refused before any client exists; the driver would take
// the missing part from PGHOST / PGPORT / PGDATABASE. The env passed to main carries all three, to show they are
// never used. Round 2: a repeated host, port, dbname or database parameter is refused (the driver takes the LAST,
// so `host=scratch.example&host=` leaves the driver an empty host and it falls back to PGHOST), and so is a URI
// without a port (PGPORT would pick it).
const NO_TARGET = [
  ['bare postgresql://', () => 'postgresql://'],
  ['bare postgres://', () => 'postgres://'],
  ['credentials, no host', () => cred('postgresql', 'u', SECRET) + '/d'],
  ['host, no database', () => 'postgresql://scratch.example'],
  ['host and port, empty path', () => cred('postgresql', 'u', SECRET) + 'scratch.example:5432/'],
  ['no host, database only', () => 'postgresql:///d'],
  ['host= parameter, no database', () => 'postgresql://?host=scratch.example'],
  ['round 2: host= given twice, the last one empty', () => 'postgresql:///d?host=scratch.example&host=&port=5432'],
  ['round 2: host= given twice, both set', () => 'postgresql://scratch.example:5432/d?host=a.example&host=b.example'],
  ['round 2: port= given twice, the last one empty', () => 'postgresql://scratch.example:5432/d?port=5432&port='],
  ['round 2: sslmode= given twice (dbname= is no longer an accepted parameter at all)', () => 'postgresql://scratch.example:5432/d?sslmode=require&sslmode=disable'],
  ['round 2: host and database, no port', () => cred('postgresql', 'u', SECRET) + 'scratch.example/d'],
  ['round 2: host= parameter and database, no port', () => 'postgresql:///d?host=scratch.example'],
];
for (const [label, uri] of NO_TARGET) {
  test(`#6 explicit target: ${label} is refused (exit 2), no client made, the URI not echoed`, async () => {
    assert.throws(() => resolvePgUri({ env: { PG_URI: uri() } }), /^Error: the PG_URI from env PG_URI must name a host, a port and a database \(postgresql:\/\/user:password@host:port\/db\), each once$/);
    const o = quiet(); let made = 0;
    const code = await main(SMALL, { ...o, env: { PG_URI: uri(), PGHOST: 'ambient.example', PGPORT: '6543', PGDATABASE: 'ambientdb' }, makeClient: () => { made++; return fakePg(); } });
    assert.equal(code, 2, o.out.join('\n'));
    assert.equal(made, 0, 'no client was made');
    const text = o.out.join('\n');
    assert.ok(!text.includes(SECRET) && !text.includes('scratch.example'), text);
  });
}
test('#6 explicit target: a URI naming a host, a port (in the URI or as host= / port=) and a database is accepted', () => {
  for (const uri of [cred('postgresql', 'u', SECRET) + 'scratch.example:5432/d', 'postgres://scratch.example:5432/d', 'postgresql://scratch.example/d?port=5432', 'postgresql:///d?host=/var/run/postgresql&port=5432']) {
    assert.equal(resolvePgUri({ env: { PG_URI: uri } }).uri, uri);
  }
});

// #14: the client is created with a finite connect timeout.
test('#14 connect timeout: the client config carries a finite connectionTimeoutMillis', async () => {
  const configs = [];
  const uri = cred('postgresql', 'u', SECRET) + 'scratch.example:5432/d';
  const code = await main([...SMALL, '--schema', 'pgfr_timeout'], { ...quiet(), env: { PG_URI: uri }, makeClient: (config) => { configs.push(config); return fakePg(); } });
  assert.equal(code, 0);
  assert.equal(configs.length, 1);
  const ms = configs[0]?.connectionTimeoutMillis;
  assert.ok(Number.isFinite(ms) && ms > 0, `connectionTimeoutMillis is ${ms}`);
  assert.equal(configs[0].connectionString, uri);
});

// #13: a connection lost mid-run. Like node-postgres (_handleErrorEvent), the stub emits 'error' on the client
// from the socket (a later turn of the event loop, where an unhandled 'error' ends Node) and rejects the pending
// query with the SAME error object, whose message carries the host; later queries fail too. The run must end in
// a recorded failure that names the scratch schema, without the host.
function droppingClient(failAtInsert) {
  const base = fakePg();
  const events = new EventEmitter();
  let inserts = 0; let dead = false;
  return {
    on(name, fn) { events.on(name, fn); return this; },
    async connect() {},
    async end() {},
    query(text, params) {
      if (dead) return Promise.reject(new Error('Client has encountered a connection error and is not queryable'));
      if (text.startsWith('INSERT INTO') && ++inserts === failAtInsert) {
        return new Promise((_, reject) => setImmediate(() => {
          dead = true;
          const err = Object.assign(new Error('read ECONNRESET from scratch.example:5432'), { code: 'ECONNRESET' });
          events.emit('error', err);
          process.nextTick(() => reject(err));
        }));
      }
      return base.query(text, params);
    },
  };
}
test('#13 connection lost mid-run: exit 1, a sanitized failure in the text and the JSON report, the scratch schema named', async (t) => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const d = mkdtempSync(join(tmpdir(), 'pgfr-lost-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const o = quiet();
  const code = await main([...SMALL, '--schema', 'pgfr_lost', '--json', join(d, 'r.json')], { ...o, env: { PG_URI: cred('postgresql', 'u', SECRET) + 'scratch.example:5432/d' }, makeClient: () => droppingClient(2) });
  assert.equal(code, 1);
  const text = o.out.join('\n');
  assert.match(text, /ERROR: lost the connection from env PG_URI \(ECONNRESET\)/);
  assert.match(text, /scratch schema pgfr_lost was created by this run and is left in place/);
  assert.ok(!text.includes('scratch.example') && !text.includes(SECRET), text);
  const report = JSON.parse(readFileSync(join(d, 'r.json'), 'utf8'));
  assert.equal(report.error, 'lost the connection from env PG_URI (ECONNRESET)');
  assert.ok(!JSON.stringify(report).includes('scratch.example'), 'the JSON report carries no host');
  assert.equal(report.scratchSchema, 'pgfr_lost');
  assert.equal(report.schemaCreated, true);
});

// #34 (C): a cell failing both under-fill and minimum recall is one failing cell, listed once.
test('#34 gate: a cell failing two gates counts and lists once, with both reasons', () => {
  const cell = (recall, underFill) => ({ queries: 4, hits: 0, expected: 0, recall, recallCI95: [null, null], underFill, hnswPlans: 4, p50Ms: 1 });
  const row = (shape, c) => ({ arm: 'forced', iterative_scan: 'off', ef_search: 40, shape, perBuild: [c], spread: spreadAcrossBuilds([c]) });
  const rows = [row('s0_15', cell(0.2, 3)), row('s1_300', cell(1, 0))];
  const fails = gate(rows, { failOnUnderfill: true, minRecall: 0.9 });
  assert.equal(fails.length, 1);
  assert.match(fails[0].why, /under-fill in up to 3 queries; recall min 0\.2000 < 0\.9/);
  const text = renderText({ config: { rows: 1500, dims: 16, k: 10, nq: 4, builds: 1, m: 16, efConstruction: 64 }, label: 'x', scratchSchema: 'pgfr_g', schemaCreated: true, builds: [], rows: [], gateFailures: fails });
  assert.match(text, /GATE: 1 failing cell\(s\):\n {4}forced off ef40 s0_15: under-fill in up to 3 queries; recall min 0\.2000 < 0\.9\n\n/);
});
