// Rows for the code round (pool row 6361a576). No database and no network: drivers are in-process fakes. Each row is
// red on the previous head (bbdc817).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { measureSettle, renderText } from '../src/meter.mjs';
import { atlasVectorAdapter } from '../src/adapters/atlas-vector.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';
import { MeterError } from '../src/errors.mjs';
import { sessionAnswer } from './pg-fake-session.mjs';

// ---- pos 22 ------------------------------------------------------------------------------------------------------
function mongoWithCreate(createCollection) {
  const coll = {
    async insertOne() { return { acknowledged: true }; },
    async createSearchIndex() {},
    listSearchIndexes() { return { toArray: async () => [{ queryable: true }] }; },
    aggregate(p) { return { toArray: async () => [{ probe: p[0].$vectorSearch.filter.probe.$eq }] }; },
  };
  class MongoClient {
    async connect() {}
    db() {
      return { listCollections: () => ({ toArray: async () => [] }), collection: () => coll, createCollection: (c, o) => createCollection(coll), command: async () => ({ version: 'fake' }) };
    }
    async close() {}
  }
  return async () => ({ MongoClient });
}

test('pos 22: an Atlas create whose reply is lost still names the collection, as not confirmed, for inspection only', async () => {
  const lost = mongoWithCreate(async () => { throw Object.assign(new Error('connection closed'), { name: 'MongoNetworkError' }); });
  const r = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_lost', loadDriver: lost }), { n: 1, dims: 4 });
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.scratch, { collection: 'settle_meter_lost.probes', creation: 'not confirmed' });
  const text = renderText(r);
  assert.match(text, /scratch NOT confirmed \(inspect it, do not remove it on the strength of this report\): collection settle_meter_lost\.probes/);
  assert.doesNotMatch(text, /remove it when done/);
  // a definitive "already exists" (code 48) clears the name; a successful create confirms it
  const taken = mongoWithCreate(async () => { throw Object.assign(new Error('exists'), { code: 48 }); });
  const t = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_taken', loadDriver: taken }), { n: 1, dims: 4 });
  assert.equal(t.scratch, undefined);
  const mine = mongoWithCreate(async (coll) => coll);
  const m = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_mine', loadDriver: mine }), { n: 1, dims: 4 });
  assert.deepEqual(m.scratch, { collection: 'settle_meter_mine.probes' });
});

// ---- pos 29 ------------------------------------------------------------------------------------------------------
test('pos 29: a search that rejects after its deadline, before the deadline timer fires, is recorded as a timeout', async () => {
  let clock = 0;
  const now = () => clock;
  const sleep = async (ms) => { clock += ms; };
  let writes = 0;
  const a = {
    name: 'late-reject',
    async setup() {},
    async write() { writes++; },
    // the clock passes the 100 ms deadline while this search runs, and it then fails at once (a microtask, well
    // before the real-time deadline timer of within() could fire)
    probe: () => { clock += 150; return Promise.reject(new MeterError('late-reject search failed (57014)')); },
    async teardown() {},
  };
  const r = await measureSettle(a, { n: 3, pollMs: 25, giveUpMs: 100, now, sleep });
  assert.deepEqual(r.timeouts, [0], 'the probe whose search failed after its deadline is not in timeouts');
  assert.equal(r.error, 'late-reject search failed (57014)');
  assert.equal(r.exitCode, 1);
  assert.equal(writes, 1);
});

// a search that fails INSIDE its window is an error, not a timeout (the inclusive boundary is kept)
test('pos 29: a search that rejects inside its window stops the run without a timeout sample', async () => {
  let clock = 0;
  const a = { name: 'early-reject', async setup() {}, async write() {}, probe: () => Promise.reject(new MeterError('early-reject search failed')), async teardown() {} };
  const r = await measureSettle(a, { n: 2, pollMs: 25, giveUpMs: 100, now: () => clock, sleep: async (ms) => { clock += ms; } });
  assert.deepEqual(r.timeouts, []);
  assert.equal(r.error, 'early-reject search failed');
});

// ---- pos 10 sibling ----------------------------------------------------------------------------------------------
test('pos 10 sibling: every type and operator class in the meter\'s DDL, writes and searches is schema-qualified', async () => {
  const queries = [];
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.text;
      queries.push(sql);
      const session = sessionAnswer(sql);
      if (session) return session;
      if (/to_regtype/.test(sql)) return { rows: [{ ok: true }] };
      if (sql.startsWith('SELECT probe')) return { rows: [{ probe: params[0] }] };
      return { rows: [] };
    }
  }
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_q10', loadDriver: async () => ({ Client }) }), { n: 1, dims: 4 });
  assert.equal(r.verdict, 'OK', r.reason);
  const find = (p) => queries.find((q) => q.startsWith(p)) ?? '';
  assert.equal(find('CREATE TABLE'), 'CREATE TABLE settle_meter_q10.probes (probe pg_catalog.int4 NOT NULL, embedding public.vector(4) NOT NULL)');
  assert.equal(find('CREATE INDEX'), 'CREATE INDEX ON settle_meter_q10.probes USING hnsw (embedding public.vector_cosine_ops)');
  assert.match(find('INSERT INTO'), /\$2::public\.vector\)$/);
  assert.match(find('SELECT probe'), /<=> \$2::public\.vector LIMIT 1$/);
  // no unqualified type or operator class anywhere in what the meter sent after its catalog reads
  for (const q of queries.filter((s) => /^(CREATE (TABLE|INDEX)|INSERT|SELECT probe)/.test(s))) {
    assert.doesNotMatch(q.replace(/public\.vector(_cosine_ops)?/g, ''), /\bvector\b|\binteger\b|\btext\b/, q);
  }
});

// ---- pos 30 ------------------------------------------------------------------------------------------------------
test('pos 30: the unconfirmed-create text is true for a lost reply and a session-ending error alike', async () => {
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q) {
      const sql = typeof q === 'string' ? q : q.text;
      const session = sessionAnswer(sql);
      if (session) return session;
      if (/to_regtype/.test(sql)) return { rows: [{ ok: true }] };
      if (sql.startsWith('CREATE SCHEMA')) throw Object.assign(new Error('terminating connection'), { severity: 'FATAL', code: '57P01' });
      return { rows: [] };
    }
  }
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_fatal30', loadDriver: async () => ({ Client }) }), { n: 1, dims: 4 });
  const text = renderText(r);
  assert.doesNotMatch(text, /got no reply/);
  assert.match(text, /ended without a confirmed result \(a lost reply or a session-ending error\)/);
});
