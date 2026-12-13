// Rows for the mirror survivors on de634c2 (41e/new-2, full-8). No database and no network: the pg driver is an
// in-process fake. Each row is red on the previous head. Credential-shaped values are assembled at load time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argvCarriesSecret } from '../src/connection.mjs';
import { measureSettle } from '../src/meter.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';
import { main, parseArgs } from '../bin/search-settle-meter.mjs';
import { sessionAnswer } from './pg-fake-session.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'search-settle-meter.mjs');
const MARK = ['MARK', 'pw', '7q'].join('');

function pgFake({ queries = [], show = {} } = {}) {
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.text;
      queries.push(sql);
      const session = sessionAnswer(sql, { show });
      if (session) return session;
      if (/to_regtype/.test(sql)) return { rows: [{ ok: true }] };
      if (sql.startsWith('SELECT probe')) return { rows: [{ probe: params[0] }] };
      return { rows: [] };
    }
  }
  return async () => ({ Client });
}

// ---- 41e / new-2 -------------------------------------------------------------------------------------------------
for (const [label, path] of [
  ['a leading U+00A0', ' pg_catalog,public'],
  ['a leading ASCII space', ' pg_catalog,public'],
  ['a space after the comma', 'pg_catalog, public'],
  ['quoted names', '"pg_catalog", "public"'],
]) {
  test(`41e/new-2: SHOW search_path with ${label} is refused before any DDL (only the exact echoed string passes)`, async () => {
    const queries = [];
    const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_nbsp', loadDriver: pgFake({ queries, show: { search_path: path } }) }), { n: 1, dims: 4 });
    assert.equal(r.error, "the connection's session settings differ from what the tool set at connect (search_path); refusing before any DDL. Nothing was created.");
    assert.equal(r.exitCode, 1);
    assert.ok(!queries.some((q) => /^CREATE/.test(q)), queries.join(' | '));
  });
}

// ---- full-8 ------------------------------------------------------------------------------------------------------
test('full-8: a connection string pasted onto an option name is refused without printing it', async () => {
  const arg = '--connection-file' + 'postgresql://' + ['u', MARK].join(':') + '@h:5432/db';
  assert.equal(argvCarriesSecret([arg]), true);
  assert.equal(argvCarriesSecret(['--x' + 'mongodb+srv://' + ['u', MARK].join(':') + '@c0.example/']), true);
  const out = [];
  assert.equal(await main(['--target', 'pgvector', arg], { env: {}, log: (s) => out.push(s), err: (s) => out.push(s) }), 2);
  assert.ok(!out.join('\n').includes(MARK), out.join('\n'));
  const r = spawnSync(process.execPath, [BIN, '--target', 'pgvector', arg], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 2);
  assert.ok(!(r.stdout + r.stderr).includes(MARK), r.stdout + r.stderr);
});

test('full-8: the unknown-option message is constant and never carries the token', () => {
  assert.equal(parseArgs(['--target', 'simulated', `--bogus${MARK}`]).error, 'unknown option (see --help)');
});
