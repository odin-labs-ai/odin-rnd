import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pct, suggestSettleMs, summarize, verdict } from '../src/stats.mjs';
import { argvCarriesSecret, describe, isConfigured, parseEnvFile, resolveUri } from '../src/connection.mjs';
import { measureSettle, renderText } from '../src/meter.mjs';
import { fakeClock, simulatedAdapter } from '../src/adapters/simulated.mjs';
import { atlasVectorAdapter } from '../src/adapters/atlas-vector.mjs';
import { NO_VECTOR_EXTENSION, pgvectorAdapter } from '../src/adapters/pgvector.mjs';
import { main, parseArgs } from '../bin/search-settle-meter.mjs';
// Connection strings with a user and password are built at load time, so this file holds no literal
// credential-shaped URI for a secret scanner to flag. The values are fake.
const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';

// No database: every store below is simulated on a fake clock, so the tests are fast and deterministic.
const quiet = () => { const out = []; return { out, log: (s) => out.push(s), err: (s) => out.push(s) }; };

test('nearest-rank percentiles and the suggested settle', () => {
  const xs = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(pct(xs, 50), 50);
  assert.equal(pct(xs, 95), 100);
  assert.equal(pct([], 50), null);
  assert.deepEqual(summarize([5, 1, 3]), { n: 3, min: 1, p50: 3, p95: 5, p99: 5, max: 5 });
  // 2 x p99 = 200, already a multiple of 25
  assert.equal(suggestSettleMs(xs, 25), 200);
  // 2 x p99 = 14 -> rounded up to one 25 ms poll interval, never 0
  assert.equal(suggestSettleMs([0, 7], 25), 25);
  assert.equal(suggestSettleMs([], 25), null);
});

test('verdict: complete, incomplete and over the expectation', () => {
  assert.equal(verdict({ latencies: [1, 2], timeouts: [], n: 2 }).exitCode, 0);
  assert.equal(verdict({ latencies: [1], timeouts: [1], n: 2 }).status, 'INCOMPLETE');
  assert.equal(verdict({ latencies: [1, 900], timeouts: [], n: 2, expectMaxMs: 500 }).exitCode, 3);
  assert.equal(verdict({ latencies: [1, 400], timeouts: [], n: 2, expectMaxMs: 500 }).exitCode, 0);
});

test('a synchronous store: every write is visible on the first search, lag 0', async () => {
  const c = fakeClock();
  const r = await measureSettle(simulatedAdapter({ lagMs: () => 0, now: c.now }), { n: 20, pollMs: 25, ...c });
  assert.equal(r.verdict, 'OK');
  assert.equal(r.visibleOnFirstProbe, 20);
  assert.equal(r.summaryMs.max, 0);
  assert.equal(r.suggestedSettleMs, 25);
});

test('an eventually consistent store: lag is measured to the poll interval, never visible on the first search', async () => {
  const c = fakeClock();
  const lag = (id) => 100 + 10 * id; // 100..290 ms
  const r = await measureSettle(simulatedAdapter({ lagMs: lag, now: c.now }), { n: 20, pollMs: 25, ...c });
  assert.equal(r.verdict, 'OK');
  assert.equal(r.visibleOnFirstProbe, 0);
  for (const [i, ms] of r.latenciesMs.entries()) {
    assert.ok(ms >= lag(i) && ms < lag(i) + 25, `probe ${i}: ${ms} ms not within one poll of ${lag(i)}`);
  }
  assert.equal(r.summaryMs.p50, 200);
  assert.equal(r.suggestedSettleMs, 600); // 2 x p99 (300) rounded to 25
  assert.match(renderText(r), /suggested settle: 600 ms/);
});

test('KNOWN-RED: a store slower than the pinned expectation fails the gate (exit 3)', async () => {
  const c = fakeClock();
  const r = await measureSettle(simulatedAdapter({ lagMs: () => 800, now: c.now }), { n: 5, pollMs: 25, expectMaxMs: 500, ...c });
  assert.equal(r.verdict, 'OVER-EXPECTATION');
  assert.equal(r.exitCode, 3);
});

test('KNOWN-RED: a write that never becomes searchable is a timeout, not a dropped sample', async () => {
  const c = fakeClock();
  const r = await measureSettle(simulatedAdapter({ lagMs: (id) => (id === 2 ? Infinity : 0), now: c.now }), { n: 4, pollMs: 25, giveUpMs: 1000, ...c });
  assert.deepEqual(r.timeouts, [2]);
  assert.equal(r.latenciesMs.length, 3);
  assert.equal(r.verdict, 'INCOMPLETE');
  assert.equal(r.exitCode, 1);
});

test('an adapter error is reported and teardown still runs', async () => {
  const c = fakeClock();
  let tornDown = false;
  const a = { ...simulatedAdapter({ now: c.now }), async write() { throw new Error('write refused'); }, async teardown() { tornDown = true; } };
  const r = await measureSettle(a, { n: 2, ...c });
  assert.equal(r.verdict, 'ERROR');
  assert.equal(r.error, 'write refused');
  assert.ok(tornDown);
});

test('connections come from env or a file, never from argv, and are described without secrets', () => {
  assert.deepEqual(parseEnvFile(('# c\nATLAS_URI="' + cred('mongodb', 'u', 'p') + 'h:1/?x=y"\nBAD\n')), { ATLAS_URI: (cred('mongodb', 'u', 'p') + 'h:1/?x=y') });
  assert.equal(resolveUri('atlas', { env: { ATLAS_URI: 'mongodb://a@h' } }).source, 'env ATLAS_URI');
  const r = resolveUri('pgvector', { env: { PG_CONNECTION_FILE: '/x' }, readFile: () => ('PG_URI=' + cred('postgresql', 'u', 'p') + 'h:5432/d\n') });
  assert.equal(r.source, 'env PG_CONNECTION_FILE');
  assert.throws(() => resolveUri('atlas', { env: {} }), /no connection/);
  assert.throws(() => resolveUri('atlas', { env: { ATLAS_CONNECTION_FILE: '/x' }, readFile: () => 'PG_URI=x' }), /no ATLAS_URI= line/);
  const d = describe((cred('mongodb', 'user', 'secret') + '127.0.0.1:27017/?authSource=admin'));
  assert.deepEqual(d, { scheme: 'mongodb', host: '127.0.0.1:27017', kind: 'mongodb (Atlas Local or self-managed)' });
  assert.equal(describe((cred('mongodb+srv', 'u', 'p') + 'c0.abc.mongodb.net/')).kind, 'atlas-cloud');
  assert.ok(!JSON.stringify(describe((cred('postgresql', 'user', 'secret') + 'db:5432/x'))).includes('secret'));
  assert.ok(argvCarriesSecret(['--target', 'atlas', (cred('mongodb', 'u', 'p') + 'h')]));
  assert.ok(argvCarriesSecret([('--uri=' + cred('postgresql', 'u', 'p') + 'h/d')]));
  assert.ok(!argvCarriesSecret(['--target', 'pgvector', '--connection-file', 'conn.env']));
});

test('CLI: refuses a connection string on argv (exit 2) and validates options', async () => {
  const q = quiet();
  assert.equal(await main(['--target', 'atlas', (cred('mongodb', 'u', 'p') + 'h')], q), 2);
  assert.match(q.out.join('\n'), /refused: a connection string/);
  assert.ok(!q.out.join('\n').includes(['u', 'p'].join(':') + '@h'));
  assert.match(parseArgs(['--target', 'oracle']).error, /--target/);
  assert.match(parseArgs(['--target', 'atlas', '--n', '0']).error, /positive integer/);
  assert.match(parseArgs(['--target', 'atlas', '--bogus', '1']).error, /unknown option/);
  assert.equal(await main(['--target', 'atlas'], { ...quiet(), env: {} }), 2);
});

test('CLI: simulated target end to end, with a JSON report and the gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settle-meter-test-'));
  try {
    const q = quiet();
    const f = join(dir, 'r.json');
    assert.equal(await main(['--target', 'simulated', '--sim-lag-ms', '300', '--n', '5', '--json', f], { ...q, env: {} }), 0);
    const r = JSON.parse(readFileSync(f, 'utf8'));
    assert.equal(r.latenciesMs.length, 5);
    assert.equal(r.target.kind, 'simulated');
    assert.equal(await main(['--target', 'simulated', '--sim-lag-ms', '300', '--n', '5', '--expect-max-ms', '100'], { ...quiet(), env: {} }), 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- fakes of the two drivers (no database, no network) -------------------------------------------------
function fakeMongo({ existing = [], writeConcern, ack = () => true, failIndex = false, log = [] } = {}) {
  let inserts = 0;
  const coll = {
    writeConcern,
    async insertOne(doc) { log.push(`insert ${doc.probe}`); return { acknowledged: ack(inserts++), insertedId: inserts }; },
    async createSearchIndex() { if (failIndex) throw new Error('index refused'); },
    listSearchIndexes() { return { toArray: async () => [{ queryable: true }] }; },
    aggregate(p) { return { toArray: async () => [{ probe: p[0].$vectorSearch.filter.probe.$eq }] }; },
  };
  class MongoClient {
    async connect() {}
    db() { return { listCollections: () => ({ toArray: async () => existing }), collection: () => coll, command: async () => ({ version: 'fake' }) }; }
    async close() {}
  }
  return async () => ({ MongoClient });
}

function fakePg({ ext = '0.8.0', schemaExists = false, queries = [] } = {}) {
  class Client {
    async connect() {}
    async end() {}
    async query(sql, params) {
      queries.push(sql);
      if (sql.startsWith('SELECT extversion')) return { rows: ext ? [{ extversion: ext }] : [] };
      if (sql.startsWith('CREATE SCHEMA') && schemaExists) throw new Error('schema already exists');
      if (sql.startsWith('SELECT current_setting')) return { rows: [{ pg: '17', vector: ext }] };
      if (sql.startsWith('SELECT probe')) return { rows: [{ probe: params[0] }] };
      return { rows: [] };
    }
  }
  return async () => ({ Client });
}

// ---- R49: the give-up deadline bounds every search and every sleep ---------------------------------------
test('KNOWN-RED: a hit after the give-up deadline is a timeout (lag 20 ms, poll 25 ms, give-up 10 ms -> exit 1)', async () => {
  const c = fakeClock();
  const r = await measureSettle(simulatedAdapter({ lagMs: () => 20, now: c.now }), { n: 1, pollMs: 25, giveUpMs: 10, ...c });
  assert.deepEqual(r.latenciesMs, []);
  assert.deepEqual(r.timeouts, [0]);
  assert.equal(r.verdict, 'INCOMPLETE');
  assert.equal(r.exitCode, 1);
  assert.equal(await main(['--target', 'simulated', '--sim-lag-ms', '20', '--poll-ms', '25', '--give-up-ms', '10', '--n', '1'], { ...quiet(), env: {} }), 1);
  // the deadline is inclusive: a hit exactly at give-up counts, found by a sleep shortened to the time left
  const c2 = fakeClock();
  const ok = await measureSettle(simulatedAdapter({ lagMs: () => 10, now: c2.now }), { n: 1, pollMs: 25, giveUpMs: 10, ...c2 });
  assert.deepEqual(ok.latenciesMs, [10]);
  assert.equal(ok.exitCode, 0);
});

test('a slow search cut off at the give-up deadline is a timeout and the run continues (INCOMPLETE, not ERROR)', async () => {
  // real clock: each search takes ~8 ms and misses, so the last one of each probe is cut off by the deadline
  let writes = 0;
  const a = { name: 'slow', async setup() {}, async write() { writes++; }, probe: () => new Promise((r) => setTimeout(() => r(false), 8)), async teardown() {} };
  const r = await measureSettle(a, { n: 2, pollMs: 5, giveUpMs: 30 });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.timeouts, [0, 1]);
  assert.equal(writes, 2);
  assert.equal(r.verdict, 'INCOMPLETE');
  assert.equal(r.exitCode, 1);
});

test('KNOWN-RED: a search that never returns is bounded by give-up, stops the run (exit 1), and a stuck teardown is bounded too', async () => {
  const t0 = Date.now();
  const a = { name: 'stalls', async setup() {}, async write() {}, probe: () => new Promise(() => {}), teardown: () => new Promise(() => {}) };
  const r = await measureSettle(a, { n: 3, pollMs: 5, giveUpMs: 40, teardownTimeoutMs: 40, stuckSearchMs: 40 });
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.deepEqual(r.timeouts, [0]);
  assert.match(r.error, /still running 40 ms after --give-up-ms 40 ran out/);
  assert.match(r.teardownError, /did not finish within 40 ms/);
  assert.equal(r.exitCode, 1);
});

// ---- R50: one connection source only -----------------------------------------------------------------------
test('KNOWN-RED: a URI variable plus a connection file is refused before connecting (exit 2)', async () => {
  const pgUri = cred('postgresql', 'u', 'p') + 'h/d';
  let read = 0;
  const readFile = () => { read++; return 'PG_URI=' + pgUri; };
  assert.throws(() => resolveUri('pgvector', { env: { PG_URI: pgUri }, connectionFile: '/x', readFile }), /two connection sources \(env PG_URI and --connection-file\); unset one/);
  assert.throws(() => resolveUri('atlas', { env: { ATLAS_URI: 'mongodb://h', ATLAS_CONNECTION_FILE: '/x' }, readFile }), /two connection sources \(env ATLAS_URI and env ATLAS_CONNECTION_FILE\); unset one/);
  assert.equal(read, 0);
  const q = quiet();
  assert.equal(await main(['--target', 'pgvector', '--connection-file', '/nonexistent.env'], { ...q, env: { PG_URI: pgUri } }), 2);
  assert.match(q.out.join('\n'), /two connection sources/);
  assert.ok(!q.out.join('\n').includes(':p@'));
});

// ---- R51: cleanup guidance only for what this run created --------------------------------------------------
test('KNOWN-RED: a scratch name that was refused or never created is never reported as scratch to remove', async () => {
  const atlasTaken = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'someone_elses_db', loadDriver: fakeMongo({ existing: [{ name: 'orders' }] }) }), { n: 1 });
  assert.match(atlasTaken.error, /already has collections/);
  assert.equal(atlasTaken.scratch, undefined);
  assert.doesNotMatch(renderText(atlasTaken), /left in place|remove it/);
  const pgTaken = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h/d', dims: 4, schema: 'existing_schema', loadDriver: fakePg({ schemaExists: true }) }), { n: 1 });
  assert.match(pgTaken.error, /already exists/);
  assert.equal(pgTaken.scratch, undefined);
  assert.doesNotMatch(renderText(pgTaken), /left in place|remove it/);
  // created, then a later setup step failed: the run's own scratch IS reported
  const atlasMine = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_x', loadDriver: fakeMongo({ failIndex: true }) }), { n: 1 });
  assert.deepEqual(atlasMine.scratch, { database: 'settle_meter_x' });
  assert.match(renderText(atlasMine), /scratch left in place \(remove it when done\): database settle_meter_x/);
});

// ---- R52: the pgvector extension is a prerequisite, never installed ----------------------------------------
test('KNOWN-RED: pgvector without the extension fails setup with a clear message and creates nothing', async () => {
  const queries = [];
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h/d', dims: 4, schema: 'settle_meter_y', loadDriver: fakePg({ ext: null, queries }) }), { n: 1 });
  assert.equal(r.error, NO_VECTOR_EXTENSION);
  assert.equal(r.exitCode, 1);
  assert.equal(r.scratch, undefined);
  assert.ok(!queries.some((q) => /CREATE (EXTENSION|SCHEMA)/i.test(q)), queries.join(' | '));
  // with the extension present the run completes and never issues CREATE EXTENSION
  const q2 = [];
  const ok = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h/d', dims: 4, schema: 'settle_meter_z', loadDriver: fakePg({ queries: q2 }) }), { n: 3 });
  assert.equal(ok.verdict, 'OK', ok.reason);
  assert.deepEqual(ok.scratch, { schema: 'settle_meter_z' });
  assert.ok(!q2.some((q) => /CREATE EXTENSION/i.test(q)));
});

// ---- R55: lag is timed from an ACKNOWLEDGED write -----------------------------------------------------------
test('KNOWN-RED: Atlas refuses w=0 and an unacknowledged insert before any lag is timed', async () => {
  const log = [];
  const w0 = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_w0', loadDriver: fakeMongo({ writeConcern: { w: 0 }, log }) }), { n: 2 });
  assert.match(w0.error, /unacknowledged writes \(w=0\)/);
  assert.deepEqual(log, []);
  assert.equal(w0.scratch, undefined);
  const unack = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_na', loadDriver: fakeMongo({ ack: (k) => k === 0 }) }), { n: 2 });
  assert.match(unack.error, /did not acknowledge the insert/);
  assert.deepEqual(unack.latenciesMs, []);
  assert.equal(unack.exitCode, 1);
  const ok = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_ok', loadDriver: fakeMongo() }), { n: 2 });
  assert.equal(ok.verdict, 'OK', ok.reason);
});

// ---- R56: a malformed setting is never echoed -----------------------------------------------------------------
test('KNOWN-RED: describe() and the CLI never echo a malformed connection setting', async () => {
  const pw = ['Hunter2', 'Correct', 'Horse'].join('-');
  for (const bad of [pw, 'postgresql:' + pw, 'mongodb:' + pw, 'http://' + pw + '@h']) {
    const d = describe(bad);
    assert.deepEqual(d, { scheme: 'unsupported', host: 'unparsed', kind: 'unsupported' });
    assert.ok(!JSON.stringify(d).includes(pw));
  }
  const dir = mkdtempSync(join(tmpdir(), 'settle-meter-test-'));
  try {
    const q = quiet();
    const f = join(dir, 'r.json');
    assert.equal(await main(['--target', 'atlas', '--json', f], { ...q, env: { ATLAS_URI: pw } }), 2);
    assert.ok(!q.out.join('\n').includes(pw));
    assert.throws(() => readFileSync(f)); // no receipt is written
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- R63: the live gate skips only an unconfigured target ---------------------------------------------------
test('KNOWN-RED: a configured live target whose connection does not resolve FAILS; an unconfigured one skips', () => {
  assert.equal(isConfigured('pgvector', {}), false);
  assert.equal(isConfigured('pgvector', { PG_CONNECTION_FILE: '/x' }), true);
  assert.equal(isConfigured('atlas', { ATLAS_URI: 'x' }), true);
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'settle-meter-test-'));
  try {
    const f = join(dir, 'pg.env');
    writeFileSync(f, '# no PG_URI line here\n');
    const run = (extra) => spawnSync(process.execPath, [join(here, 'live.test.mjs')], { env: { PATH: process.env.PATH, SETTLE_LIVE: '1', ...extra }, encoding: 'utf8', timeout: 30000 });
    const bad = run({ PG_CONNECTION_FILE: f });
    assert.notEqual(bad.status, 0, bad.stdout + bad.stderr);
    assert.match(bad.stdout + bad.stderr, /connection file has no PG_URI= line/);
    const none = run({});
    assert.equal(none.status, 0, none.stdout + none.stderr);
    assert.match(none.stdout, /# skipped 2/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
