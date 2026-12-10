// Rows for the author-review round (row 4c2e4e15). Each is red on the original version of the meter. No database and
// no network: drivers are in-process fakes, CLI rows use the simulated target or a connection string refused before
// any client connects. Child processes run through spawnSync (it returns after the child exited and its output
// closed). Named pipes are made with the system `mkfifo` inside the test's own temp directory. Credential-shaped
// values are assembled at load time and are fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { sessionAnswer } from './pg-fake-session.mjs';
import { linkSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUri } from '../src/connection.mjs';
import { claimOutput } from '../src/safe-write.mjs';
import { measureSettle } from '../src/meter.mjs';
import { fakeClock, simulatedAdapter } from '../src/adapters/simulated.mjs';
import { atlasVectorAdapter } from '../src/adapters/atlas-vector.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';
import { main } from '../bin/search-settle-meter.mjs';
import { driverFailure } from '../src/errors.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'search-settle-meter.mjs');
const USER = ['row', 'user'].join('');
const PASS = ['row', 'pass', 'word'].join('');
const cred = (scheme) => scheme + '://' + [USER, PASS].join(':') + '@';
const withDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'settle-fix3-'));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const quiet = () => { const out = []; return { out, log: (s) => out.push(s), err: (s) => out.push(s) }; };
const orHung = (p, ms = 3000) => {
  let timer;
  return Promise.race([p, new Promise((r) => { timer = setTimeout(() => r('HUNG'), ms); })]).finally(() => clearTimeout(timer));
};
const mkfifo = (p) => assert.equal(spawnSync('mkfifo', [p]).status, 0, 'mkfifo failed');

function fakeMongo({ collectionExists = false, log = [] } = {}) {
  const coll = {
    async insertOne(doc) { log.push(`insert ${doc._id ?? doc.probe}`); return { acknowledged: true }; },
    async createSearchIndex() {},
    listSearchIndexes() { return { toArray: async () => [{ queryable: true }] }; },
    aggregate(p) { return { toArray: async () => [{ probe: p[0].$vectorSearch.filter.probe.$eq }] }; },
  };
  class MongoClient {
    async connect() {}
    db() {
      return {
        listCollections: () => ({ toArray: async () => [] }), // another client creates `probes` right after this
        collection: () => coll,
        async createCollection(name) {
          log.push(`create ${name}`);
          if (collectionExists) throw Object.assign(new Error(`Collection ${name} already exists.`), { code: 48 });
          return coll;
        },
        command: async () => ({ version: 'fake' }),
      };
    }
    async close() {}
  }
  return async () => ({ MongoClient });
}

function fakePg({ queries = [], resolved = 16385, owned = true, createSchema = 'ok' } = {}) {
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.text;
      queries.push(sql);
      const session = sessionAnswer(sql);
      if (session) return session;
      if (sql.includes('pg_catalog.to_regtype')) return { rows: [{ ok: Boolean(resolved) && owned }] };
      if (sql.startsWith('CREATE SCHEMA') && createSchema === 'lost') throw new Error('Query read timeout'); // committed, reply lost
      if (sql.startsWith('SELECT probe')) return { rows: [{ probe: params[0] }] };
      return { rows: [] };
    }
  }
  return async () => ({ Client });
}

// ---- #13 --------------------------------------------------------------------------------------------------------
test('#13: an Atlas probes collection created by another client after the check is never claimed', async () => {
  const log = [];
  const r = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_c13', loadDriver: fakeMongo({ collectionExists: true, log }) }), { n: 1 });
  assert.match(r.error ?? '', /settle_meter_c13\.probes already exists/);
  assert.equal(r.scratch, undefined, 'someone else\'s collection was reported as scratch to remove');
  assert.equal(r.exitCode, 1);
  assert.ok(!log.some((l) => l.startsWith('insert')), log.join(' | '));
});

// ---- #14 --------------------------------------------------------------------------------------------------------
test('#14: a CREATE SCHEMA whose reply is lost still names the schema, marked unconfirmed', async () => {
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_c14', loadDriver: fakePg({ createSchema: 'lost' }) }), { n: 1 });
  assert.equal(r.exitCode, 1);
  assert.equal(r.scratch?.schema, 'settle_meter_c14');
  assert.match(String(r.scratch?.creation), /not confirmed/);
});

// ---- #15 --------------------------------------------------------------------------------------------------------
test('#15: a `vector` type that is not the extension\'s own (shadowed) stops setup before CREATE SCHEMA', async () => {
  const queries = [];
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_c15', loadDriver: fakePg({ owned: false, queries }) }), { n: 1 });
  assert.match(r.error ?? '', /is not a member of the pgvector extension/);
  assert.equal(r.scratch, undefined);
  assert.ok(!queries.some((q) => q.startsWith('CREATE')), queries.join(' | '));
  assert.ok(queries.some((q) => /pg_catalog\.pg_depend/.test(q) && /d\.deptype OPERATOR\(pg_catalog\.=\) 'e'/.test(q)), 'the type is not compared with the extension-owned type');
});

// ---- #16 --------------------------------------------------------------------------------------------------------
test('#16: --dims above the Atlas limit exits 2 before an existing --overwrite report is touched', () => withDir(async (dir) => {
  const previous = '{"previous":"report"}\n';
  writeFileSync(join(dir, 'previous.json'), previous);
  for (const dims of ['8193', '4294967296']) {
    const r = spawnSync(process.execPath, [BIN, '--target', 'atlas', '--dims', dims, '--n', '1', '--json', 'previous.json', '--overwrite'], { cwd: dir, env: { PATH: process.env.PATH, ATLAS_URI: 'mongodb://scratch.invalid:27017/' }, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 2, `--dims ${dims}: exit ${r.status}\n${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /--dims for atlas must be an integer from 1 to 8192/);
    assert.equal(readFileSync(join(dir, 'previous.json'), 'utf8'), previous);
  }
  assert.doesNotThrow(() => atlasVectorAdapter({ uri: 'mongodb://h', dims: 8192, dbName: 'settle_meter_c16' }));
}));

// ---- #18 --------------------------------------------------------------------------------------------------------
test('#18: --help is honoured only after every supplied value is valid', async () => {
  for (const args of [['--help', '--n=invalid'], ['--help', '--give-up-ms', '-1'], ['--help', '--target', 'oracle']]) {
    const q = quiet();
    assert.equal(await main(args, { ...q, env: {} }), 2, args.join(' '));
  }
  assert.equal(await main(['--help'], { ...quiet(), env: {} }), 0);
  assert.equal(await main(['--help', '--n', '5'], { ...quiet(), env: {} }), 0);
});

// ---- #20 / #21 (this tool's resolver; the cross-tool table holds the rest) --------------------------------------
test('#20/#21: a query host or port next to the authority one, a bad query port, or another parameter is refused', () => {
  for (const uri of [
    cred('postgresql') + 'h:5432/db?host=other',
    cred('postgresql') + 'h:5432/db?port=6543',
    cred('postgresql') + 'h/db?port=abc',
    cred('postgresql') + 'h/db?port=0',
    cred('postgresql') + 'h/db?port=65536',
    cred('postgresql') + 'h:5432/db?options=-c%20statement_timeout%3D0',
  ]) {
    let caught;
    try { resolveUri('pgvector', { env: { PG_URI: uri } }); } catch (e) { caught = e; }
    assert.ok(caught, `${uri} was accepted`);
    assert.ok(!caught.message.includes(USER) && !caught.message.includes(PASS));
  }
});

// ---- #22 --------------------------------------------------------------------------------------------------------
test('#22: a report path that is a hard link to the connection file actually read is refused, even after its pathname was replaced', () => withDir(async (dir) => {
  const conn = 'PG_URI=' + cred('postgresql') + 'h:5432/db\n';
  writeFileSync(join(dir, 'pg.env'), conn);
  const r = resolveUri('pgvector', { env: { PG_CONNECTION_FILE: join(dir, 'pg.env') } });
  assert.ok(r.fileId, 'resolveUri did not return the identity of the file it read');
  // config rotation: the original stays reachable only through a hard link; pg.env is now a different file
  linkSync(join(dir, 'pg.env'), join(dir, 'old.json'));
  writeFileSync(join(dir, 'new.env'), 'PG_URI=rotated\n');
  renameSync(join(dir, 'new.env'), join(dir, 'pg.env'));
  assert.throws(() => claimOutput(join(dir, 'old.json'), { overwrite: true, protect: [join(dir, 'pg.env')], protectIds: [r.fileId] }), /names a connection file of this run/);
  assert.equal(readFileSync(join(dir, 'old.json'), 'utf8'), conn);
}));

// ---- #23 --------------------------------------------------------------------------------------------------------
test('#23: a connection file that is a named pipe with no writer is refused at once (exit 2), not waited on', () => withDir(async (dir) => {
  mkfifo(join(dir, 'pg.env'));
  const r = spawnSync(process.execPath, [BIN, '--target', 'pgvector', '--connection-file', 'pg.env', '--n', '1'], { cwd: dir, env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 10000 });
  assert.notEqual(r.status, null, `the CLI hung on the pipe and was killed (${r.signal})`);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /the file named by --connection-file is not a regular file/);
}));

test('#23: a --json --overwrite path that is a named pipe with no reader is refused at once (exit 2), not waited on', () => withDir(async (dir) => {
  mkfifo(join(dir, 'r.json'));
  const r = spawnSync(process.execPath, [BIN, '--target', 'simulated', '--n', '1', '--json', 'r.json', '--overwrite'], { cwd: dir, env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 10000 });
  assert.notEqual(r.status, null, `the CLI hung on the pipe and was killed (${r.signal})`);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /verdict:/);
}));

// ---- #24 --------------------------------------------------------------------------------------------------------
test('#24: a search that fails during the post-deadline grace period stops the run with its error; the timeout sample stays', async () => {
  let writes = 0;
  const a = {
    name: 'late-failure', async setup() {}, async write() { writes++; },
    // as the pgvector adapter rejects it: a MeterError from driverFailure
    probe: () => new Promise((_, reject) => setTimeout(() => reject(driverFailure('pgvector', 'search', { code: '57014', message: 'canceling statement' })), 60)),
    async teardown() {},
  };
  const r = await orHung(measureSettle(a, { n: 3, pollMs: 5, giveUpMs: 20, stuckSearchMs: 1000 }));
  assert.notEqual(r, 'HUNG');
  assert.deepEqual(r.timeouts, [0]);
  assert.match(r.error ?? '', /^pgvector search failed \(57014\)/);
  assert.equal(writes, 1, 'the run went on writing after the store reported a failed search');
  assert.equal(r.exitCode, 1);
});

// ---- #25 --------------------------------------------------------------------------------------------------------
test('#25: after a late wakeup past the deadline no further search is started', async () => {
  const c = fakeClock();
  const lateSleep = async (ms) => { await c.sleep(ms + 60); }; // every wakeup is 60 ms late
  let searches = 0;
  const sim = simulatedAdapter({ lagMs: () => Infinity, now: c.now });
  const a = { ...sim, async probe(id, v) { searches++; return sim.probe(id, v); } };
  const r = await measureSettle(a, { n: 1, pollMs: 25, giveUpMs: 100, now: c.now, sleep: lateSleep });
  // t=0 search; wake at 85 (inside) search; wake at 160 (outside): no search
  assert.equal(searches, 2);
  assert.deepEqual(r.timeouts, [0]);
  assert.equal(r.error, undefined);
  // a search exactly at the deadline still runs (inclusive boundary)
  const c2 = fakeClock();
  const at = [];
  const sim2 = simulatedAdapter({ lagMs: () => 100, now: c2.now });
  const b = { ...sim2, async probe(id, v) { at.push(c2.now()); return sim2.probe(id, v); } };
  const ok = await measureSettle(b, { n: 1, pollMs: 50, giveUpMs: 100, ...c2 });
  assert.deepEqual(at, [0, 50, 100]);
  assert.deepEqual(ok.latenciesMs, [100]);
});

// ---- #26 --------------------------------------------------------------------------------------------------------
test('#26: on the real clock a 0.3 ms search never counts as a hit inside a 0.1 ms window', async () => {
  const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end) { /* spin */ } };
  const a = { name: 'sub-ms', async setup() {}, async write() {}, async probe() { busy(0.3); return true; }, async teardown() {} };
  const r = await measureSettle(a, { n: 20, pollMs: 1, giveUpMs: 0.1 });
  assert.deepEqual(r.latenciesMs, [], `hits inside a 0.1 ms window: ${JSON.stringify(r.latenciesMs)}`);
  assert.equal(r.timeouts.length, 20);
});
