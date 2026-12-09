// Rows for the second review round. Each is red on the previous version of the meter. No database and no network:
// the drivers are in-process fakes, and the CLI rows use PostgreSQL URIs that name a unix socket directory that does
// not exist inside the test's own temp directory. Credential-shaped values are assembled at load time and are fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUri } from '../src/connection.mjs';
import { measureSettle, renderText } from '../src/meter.mjs';
import { fakeClock, simulatedAdapter } from '../src/adapters/simulated.mjs';
import { atlasVectorAdapter } from '../src/adapters/atlas-vector.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';
import { main } from '../bin/search-settle-meter.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'search-settle-meter.mjs');
const USER = ['fix', 'user'].join('');
const PASS = ['fix', 'pass', 'word'].join('');
const SOCK = 'nosuchsock';
const cred = (scheme) => scheme + '://' + [USER, PASS].join(':') + '@';
const leaks = (s) => [USER, PASS, SOCK].filter((x) => s.includes(x));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// A run that never finishes resolves to 'HUNG' after 3 s instead of hanging the test file.
const orHung = (p) => {
  let timer;
  return Promise.race([p, new Promise((r) => { timer = setTimeout(() => r('HUNG'), 3000); })]).finally(() => clearTimeout(timer));
};

// One fake node-postgres: an EventEmitter like the real Client. A setup statement may arrive as a query config.
function fakePg({ log = [], configs = [], delayNonSelectMs = 0, delayVersionMs = 0, dropAfterProbe = false, endRejects = false, state = {}, regtype = 'vector' } = {}) {
  class Client extends EventEmitter {
    constructor(cfg) { super(); configs.push(cfg); this.dead = false; }
    async connect() {}
    async end() { if (endRejects) throw Object.assign(new Error(`could not close ${USER}`), { code: 'EPIPE' }); }
    drop() {
      this.dead = true;
      // The real Client emits `error` on a connection that dies while idle; with no listener Node ends the process.
      if (this.listenerCount('error') === 0) { state.unhandled = true; return; }
      this.emit('error', Object.assign(new Error(`read ECONNRESET ${SOCK}.example for ${USER}`), { code: 'ECONNRESET' }));
    }
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.text;
      log.push(typeof q === 'string' ? { sql } : { sql, queryTimeout: q.query_timeout });
      if (this.dead) throw new Error('Client has encountered a connection error and is not queryable');
      if (!sql.startsWith('SELECT') && delayNonSelectMs) await wait(delayNonSelectMs);
      if (sql.startsWith('SELECT extversion')) return { rows: [{ extversion: '0.8.0' }] };
      if (sql.startsWith('SELECT to_regtype')) return { rows: [{ resolved: regtype ? 16385 : null, owned: regtype === 'vector' }] };
      if (sql.startsWith('SELECT current_setting')) { if (delayVersionMs) await wait(delayVersionMs); return { rows: [{ pg: '17', vector: '0.8.0' }] }; }
      if (sql.startsWith('SELECT probe')) {
        // The connection dies right after this search answered (emitted at once, so the fake needs no timing).
        if (dropAfterProbe && !this.dead) this.drop();
        return { rows: [{ probe: params[0] }] };
      }
      return { rows: [] };
    }
  }
  return async () => ({ Client });
}

function fakeMongo({ delayBuildInfoMs = 0, closeRejects = false, opts = [] } = {}) {
  const coll = {
    async insertOne() { return { acknowledged: true }; },
    async createSearchIndex() {},
    listSearchIndexes(name, o) { opts.push(['index status', o]); return { toArray: async () => [{ queryable: true }] }; },
    aggregate(p) { return { toArray: async () => [{ probe: p[0].$vectorSearch.filter.probe.$eq }] }; },
  };
  class MongoClient {
    async connect() {}
    db() {
      return {
        listCollections: (f, o) => { opts.push(['scratch check', o]); return { toArray: async () => [] }; },
        collection: () => coll,
        async createCollection(c, o) { opts.push(['claim create', o]); return coll; },
        command: async () => { if (delayBuildInfoMs) await wait(delayBuildInfoMs); return { version: 'fake' }; },
      };
    }
    async close() { if (closeRejects) throw Object.assign(new Error(`close failed for ${USER}`), { code: 'ECONNRESET' }); }
  }
  return async () => ({ MongoClient });
}

const pgA = (opts, extra = {}) => pgvectorAdapter({ uri: 'postgresql://h/d', dims: 4, schema: 'settle_meter_f', loadDriver: fakePg(opts), ...extra });
const atlasA = (opts) => atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_f', loadDriver: fakeMongo(opts) });

// ---- #6 ---------------------------------------------------------------------------------------------------------
test('#6: a connection string without an explicit host (pgvector: or database) is refused before any client exists', async () => {
  for (const [target, uri, ok] of [
    ['pgvector', 'postgresql://', false],
    ['pgvector', 'postgres://', false],
    ['pgvector', 'postgresql:///db', false],
    ['pgvector', cred('postgresql') + '/db', false],
    ['pgvector', 'postgresql://h', false],
    ['pgvector', 'postgresql://h/', false],
    ['pgvector', 'postgresql://?host=h', false],
    // each missing exactly one part, with an explicit valid port: a port-only check cannot pass these
    ['pgvector', cred('postgresql') + ':5432/db', false],
    ['pgvector', 'postgresql:///db?port=5432', false],
    ['pgvector', cred('postgresql') + 'h:5432', false],
    ['pgvector', cred('postgresql') + 'h:5432/', false],
    ['pgvector', cred('postgresql') + 'h:5432/db', true],
    ['pgvector', cred('postgresql') + encodeURIComponent('/tmp/' + SOCK) + ':5432/db', true],
    ['pgvector', 'postgresql:///db?host=%2Ftmp&port=5432', true],
    ['atlas', 'mongodb://', false],
    ['atlas', cred('mongodb') + '/x', false],
    ['atlas', 'mongodb+srv://', false],
    ['atlas', cred('mongodb') + 'h:27017/', true],
  ]) {
    const key = target === 'atlas' ? 'ATLAS_URI' : 'PG_URI';
    if (ok) { assert.equal(resolveUri(target, { env: { [key]: uri } }).uri, uri, uri); continue; }
    let caught;
    try { resolveUri(target, { env: { [key]: uri } }); } catch (e) { caught = e; }
    assert.ok(caught, `${uri} was accepted`);
    assert.equal(caught.message, target === 'atlas'
      ? 'refused: the atlas connection string from env ATLAS_URI names no host; write the host into the connection string'
      : 'the PG_URI from env PG_URI must name a host, a port and a database (postgresql://user:password@host:port/db), each once');
    assert.deepEqual(leaks(caught.message), []);
  }
  const dir = mkdtempSync(join(tmpdir(), 'settle-fix-'));
  try {
    const out = [];
    const code = await main(['--target', 'pgvector', '--json', join(dir, 'r.json')], { env: { PG_URI: 'postgresql://', PGHOST: '/nonexistent', PGDATABASE: 'other' }, log: (s) => out.push(s), err: (s) => out.push(s) });
    assert.equal(code, 2, out.join('\n'));
    assert.equal(existsSync(join(dir, 'r.json')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- #12 --------------------------------------------------------------------------------------------------------
test('#12: --dims above the pgvector HNSW limit exits 2 and leaves an existing report byte-identical', () => {
  const dir = mkdtempSync(join(tmpdir(), 'settle-fix-'));
  try {
    const env = { PATH: process.env.PATH, PG_URI: cred('postgresql') + encodeURIComponent(join(dir, SOCK)) + ':5432/db' };
    const old = '{"kept":true}\n';
    writeFileSync(join(dir, 'old.json'), old);
    for (const dims of ['2001', '16001']) {
      for (const [file, extra] of [['old.json', ['--overwrite']], ['new.json', []]]) {
        const r = spawnSync(process.execPath, [BIN, '--target', 'pgvector', '--dims', dims, '--n', '1', '--json', file, ...extra], { cwd: dir, env, encoding: 'utf8', timeout: 30000 });
        assert.equal(r.status, 2, `--dims ${dims} ${file}: exit ${r.status}\n${r.stdout}${r.stderr}`);
        assert.match(r.stderr, /--dims for pgvector must be an integer from 1 to 2000/);
        assert.equal(readFileSync(join(dir, 'old.json'), 'utf8'), old, `--dims ${dims}: the existing report changed`);
        assert.equal(existsSync(join(dir, 'new.json')), false, `--dims ${dims}: a report was created`);
        assert.deepEqual(leaks(r.stdout + r.stderr), []);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- #13 --------------------------------------------------------------------------------------------------------
test('#13: a PostgreSQL connection that drops mid-run is reported by class and code, never left to end the process', async () => {
  const state = {};
  const r = await orHung(measureSettle(pgA({ dropAfterProbe: true, state }), { n: 3, pollMs: 5, giveUpMs: 200 }));
  assert.notEqual(r, 'HUNG');
  assert.equal(state.unhandled, undefined, 'the client had no error listener: Node would have ended the process here');
  assert.match(r.error, /^pgvector connection failed \(ECONNRESET\)/);
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.scratch, { schema: 'settle_meter_f' });
  assert.deepEqual(leaks(renderText(r) + JSON.stringify(r)), []);
  // a drop after the last probe still reaches the report, through teardown
  const state2 = {};
  const last = await orHung(measureSettle(pgA({ dropAfterProbe: true, state: state2 }), { n: 1, pollMs: 5, giveUpMs: 200 }));
  assert.notEqual(last, 'HUNG');
  assert.equal(state2.unhandled, undefined);
  assert.deepEqual(last.latenciesMs.length, 1);
  assert.match(last.teardownError, /^pgvector connection failed \(ECONNRESET\)/);
  assert.equal(last.verdict, 'ERROR');
  assert.equal(last.suggestedSettleMs, null);
});

// ---- #14 --------------------------------------------------------------------------------------------------------
test('#14: the PostgreSQL client gets a finite connectionTimeoutMillis', async () => {
  const configs = [];
  await measureSettle(pgA({ configs }), { n: 1 });
  assert.equal(configs.length, 1);
  assert.ok(Number.isFinite(configs[0].connectionTimeoutMillis) && configs[0].connectionTimeoutMillis > 0, JSON.stringify(Object.keys(configs[0])));
});

// ---- #15 --------------------------------------------------------------------------------------------------------
test('#15: a setup that never finishes ends in a reported failure and a teardown, never a hang', async () => {
  let tornDown = false;
  const a = { name: 'stalls', teardownAlways: true, setup: () => new Promise(() => {}), async write() {}, async probe() { return true; }, async teardown() { tornDown = true; } };
  const r = await orHung(measureSettle(a, { n: 2, setupTimeoutMs: 40 }));
  assert.notEqual(r, 'HUNG', 'the run hung on a setup that never finished');
  assert.match(r.error, /setup did not finish within 40 ms/);
  assert.equal(r.exitCode, 1);
  assert.equal(r.suggestedSettleMs, null);
  assert.ok(tornDown);
});

test('#15: the report names scratch that a cut-off setup step created, read after teardown', async () => {
  // setup stays pending through the deadline; teardown (closing the client) releases it, and the abandoned step
  // then assigns the scratch name, as a CREATE whose reply arrives while the connection closes would
  let created = null;
  let release;
  const gate = new Promise((r) => { release = r; });
  const a = {
    name: 'late-claim', teardownAlways: true, get createdScratch() { return created; },
    async setup() { await gate; created = { schema: 'settle_meter_late' }; }, async write() {}, async probe() { return true; },
    async teardown() { release(); await new Promise((r) => setImmediate(r)); },
  };
  const r = await orHung(measureSettle(a, { n: 1, setupTimeoutMs: 40 }));
  assert.notEqual(r, 'HUNG');
  assert.match(r.error, /setup did not finish within 40 ms/);
  assert.deepEqual(r.scratch, { schema: 'settle_meter_late' });
});

test('#15: every pgvector setup statement carries a client-side query_timeout', async () => {
  const log = [];
  const run = await measureSettle(pgA({ log }), { n: 1 });
  assert.equal(run.verdict, 'OK', run.reason); // setup completed, so every setup statement was issued
  const firstInsert = log.findIndex((q) => q.sql.startsWith('INSERT'));
  assert.ok(firstInsert > 0, 'no INSERT was recorded');
  const setup = log.slice(0, firstInsert);
  assert.ok(setup.length >= 5);
  for (const q of setup) assert.ok(Number.isFinite(q.queryTimeout) && q.queryTimeout > 0, `no query_timeout on: ${q.sql}`);
});

test('#15: the Atlas scratch check, claiming create and index-status reads carry maxTimeMS', async () => {
  const opts = [];
  const r = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_f', loadDriver: fakeMongo({ opts }) }), { n: 1 });
  assert.equal(r.verdict, 'OK', r.reason);
  assert.deepEqual(opts.map(([step]) => step), ['scratch check', 'claim create', 'index status']);
  for (const [step, o] of opts) assert.ok(Number.isFinite(o?.maxTimeMS) && o.maxTimeMS > 0, `no maxTimeMS on the ${step}`);
});

// ---- #16 --------------------------------------------------------------------------------------------------------
for (const label of ['atlas', 'pgvector']) {
  test(`#16: a connection close that fails makes the ${label} run an error with no suggested settle`, async () => {
    const r = await measureSettle(label === 'atlas' ? atlasA({ closeRejects: true }) : pgA({ endRejects: true }), { n: 2, pollMs: 5 });
    assert.equal(r.latenciesMs.length, 2);
    assert.equal(r.verdict, 'ERROR');
    assert.equal(r.exitCode, 1);
    assert.equal(r.suggestedSettleMs, null);
    assert.match(r.teardownError, new RegExp(`^${label} teardown failed`));
    assert.deepEqual(leaks(renderText(r) + JSON.stringify(r)), []);
  });
}

// ---- #17 --------------------------------------------------------------------------------------------------------
test('#17: a probe times the SELECT alone; slow non-SELECT statements never turn an on-time hit into a timeout', async () => {
  const log = [];
  // the previous probe paid for at least 7 statements around its SELECT (700 ms here), far past the 300 ms give-up
  const r = await orHung(measureSettle(pgA({ log, delayNonSelectMs: 100 }), { n: 2, pollMs: 5, giveUpMs: 300 }));
  assert.notEqual(r, 'HUNG');
  assert.equal(r.verdict, 'OK', r.reason);
  assert.deepEqual(r.timeouts, []);
  const afterSetup = log.slice(log.findIndex((q) => q.sql.startsWith('INSERT')));
  assert.deepEqual([...new Set(afterSetup.map((q) => q.sql.split(' ')[0]))].sort(), ['INSERT', 'SELECT']);
  assert.ok(log.some((q) => q.sql === 'SET enable_seqscan = off'), 'the planner settings are made during setup');
});

// ---- #32 --------------------------------------------------------------------------------------------------------
test('#32: when every search times out, the text still gives the first-search count and suggested settle: none', async () => {
  const c = fakeClock();
  const r = await measureSettle(simulatedAdapter({ lagMs: () => Infinity, now: c.now }), { n: 3, pollMs: 25, giveUpMs: 100, ...c });
  assert.equal(r.summaryMs, null);
  const text = renderText(r);
  assert.match(text, /returned by the first search after the write, within the give-up window: 0 of 3/);
  assert.match(text, /suggested settle: none/);
});

// ---- #33 --------------------------------------------------------------------------------------------------------
for (const label of ['pgvector', 'atlas']) {
  test(`#33: ${label} index create -> queryable excludes the version query that follows it`, async () => {
    const r = await measureSettle(label === 'atlas' ? atlasA({ delayBuildInfoMs: 1000 }) : pgA({ delayVersionMs: 1000 }), { n: 1 });
    assert.equal(r.verdict, 'OK', r.reason);
    assert.ok(Number.isFinite(r.indexReadyMs) && r.indexReadyMs >= 0, `indexReadyMs is ${r.indexReadyMs}, not a duration`);
    assert.ok(r.indexReadyMs < 500, `indexReadyMs ${r.indexReadyMs} includes the 1000 ms version query`);
  });
}
