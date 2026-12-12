// Rows for the recheck-1 round (row c7d62415). Each is red on the previous head (1c19b9a). No database and no
// network: the drivers are in-process fakes. Credential-shaped values are assembled at load time and are fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { sessionAnswer } from './pg-fake-session.mjs';
import { resolveUri } from '../src/connection.mjs';
import { measureSettle, renderText } from '../src/meter.mjs';
import { atlasVectorAdapter } from '../src/adapters/atlas-vector.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';
import { main } from '../bin/search-settle-meter.mjs';

const pg = 'postgresql://' + ['rcuser', 'rcpass'].join(':') + '@';
const quiet = () => { const out = []; return { out, log: (s) => out.push(s), err: (s) => out.push(s) }; };

// A server that answers a repeated create with IDENTICAL options OK (as some versions do) and refuses one with
// different options (NamespaceExists, code 48). Both runs share it and see the database empty.
function idempotentCreateServer() {
  const created = new Map();
  const coll = {
    async insertOne() { return { acknowledged: true }; },
    async createSearchIndex() {},
    listSearchIndexes() { return { toArray: async () => [{ queryable: true }] }; },
    aggregate(p) { return { toArray: async () => [{ probe: p[0].$vectorSearch.filter.probe.$eq }] }; },
  };
  class MongoClient {
    async connect() {}
    db(name) {
      return {
        listCollections: () => ({ toArray: async () => [] }),
        collection: () => coll,
        async createCollection(c, opts) {
          const { maxTimeMS, ...options } = opts ?? {};
          const key = `${name}.${c}`;
          const sig = JSON.stringify(options);
          if (created.has(key) && created.get(key) !== sig) throw Object.assign(new Error(`Collection ${key} already exists.`), { code: 48 });
          created.set(key, sig);
          return coll;
        },
        command: async () => ({ version: 'fake' }),
      };
    }
    async close() {}
  }
  return async () => ({ MongoClient });
}

test('recheck #13: two runs on the same Atlas database name submit different claim options; only the first claims', async () => {
  const server = idempotentCreateServer();
  const first = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_same', loadDriver: server }), { n: 1 });
  const second = await measureSettle(atlasVectorAdapter({ uri: 'mongodb://h', dims: 4, dbName: 'settle_meter_same', loadDriver: server }), { n: 1 });
  assert.equal(first.verdict, 'OK', first.reason);
  assert.deepEqual(first.scratch, { collection: 'settle_meter_same.probes' });
  assert.equal(second.scratch, undefined, 'the second run also recorded ownership of the same collection');
  assert.match(second.error ?? '', /settle_meter_same\.probes already exists/);
});

test('recheck #18: with an explicit --target, --help exits 0 only when the options fit that target', async () => {
  for (const args of [['--help', '--target', 'atlas', '--dims', '8193'], ['--help', '--target', 'atlas', '--sim-lag-ms', '1'], ['--help', '--target', 'pgvector', '--dims', '2001'], ['--help', '--target', 'simulated', '--connection-file', 'pg.env']]) {
    assert.equal(await main(args, { ...quiet(), env: {} }), 2, args.join(' '));
  }
  for (const args of [['--help'], ['--help', '--target', 'atlas', '--dims', '8192'], ['--help', '--target', 'simulated', '--sim-lag-ms', '1']]) {
    assert.equal(await main(args, { ...quiet(), env: {} }), 0, args.join(' '));
  }
});

test('recheck cleanup: an unconfirmed schema is named for inspection, with no removal recommended', async () => {
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q) {
      const sql = typeof q === 'string' ? q : q.text;
      const session = sessionAnswer(sql);
      if (session) return session;
      if (sql.includes('pg_catalog.to_regtype')) return { rows: [{ ok: true }] };
      if (sql.startsWith('CREATE SCHEMA')) throw new Error('Query read timeout'); // the reply is lost
      return { rows: [] };
    }
  }
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_unk', loadDriver: async () => ({ Client }) }), { n: 1 });
  const text = renderText(r);
  assert.match(text, /settle_meter_unk/);
  assert.doesNotMatch(text, /remove it when done/, 'the report recommends removing a schema this run may not own');
  assert.match(text, /do not remove it/);
  assert.match(text, /does not prove this run created it/);
  assert.match(text, /confirm ownership independently/);
});

test('recheck tabs: a tab, CR or LF anywhere in a PostgreSQL URI is refused before parsing', () => {
  for (const uri of [pg + 'h/my db?por\tt=5432', pg + 'h:5432/my db?sslmode=disable&por\tt=5432', pg + 'h:5432/d\tb', pg + 'h:5432/d?sslmode=dis\rable', pg + 'h:5432/d\nb']) {
    let caught;
    try { resolveUri('pgvector', { env: { PG_URI: uri } }); } catch (e) { caught = e; }
    assert.equal(caught?.message, 'the PG_URI from env PG_URI contains a tab, carriage return or line feed; remove it', JSON.stringify(uri));
  }
});
