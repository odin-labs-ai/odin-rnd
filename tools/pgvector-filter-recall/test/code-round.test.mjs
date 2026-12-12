// Code round (pool row 6361a576): pos 10 (every type name the probe writes is schema-qualified), pos 11 (the close
// at the end is bounded), pos 12 (a close failure is kept next to an earlier error), pos 13 (an iterative mode the
// installed pgvector lacks is refused before any DDL). Live counterpart for pos 10: live.test.mjs (PGFR_LIVE=1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../bin/pgvector-filter-recall.mjs';
import { runProbe } from '../src/run.mjs';
import { fakePg } from './fake-pg.mjs';

const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const goodUri = () => cred('postgresql', 'u', 'p') + 'scratch.example:5432/d';
const quiet = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };
const SMALL = ['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '4', '--builds', '1', '--arms', 'forced', '--ef', '40', '--iterative', 'relaxed_order', '--seed', '3', '--topics', '20'];
const small = (over = {}) => ({
  schema: 'pgfr_test', rows: 1500, dims: 16, scopeSizes: [15, 300], broad: true, nq: 8, k: 10, builds: 1,
  arms: ['forced', 'planner'], iterative: ['off', 'relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
  seed: 3, topics: 20, noise: 0.35, includePostfilter: true, ...over,
});
const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'pgfr-code-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

// pos 10: PostgreSQL searches the session's temporary schema first for an unqualified TYPE name, so a temporary type
// named text, int4 or vector could stand in for the probe's. Every type name in every statement of a full run is
// schema-qualified: column types, casts and the HNSW operator class.
test('pos 10 types: every type name in every statement of a full run is schema-qualified', async () => {
  const pg = fakePg();
  const r = await runProbe(pg, small());
  assert.equal(r.error, undefined, r.error);
  const table = pg.statements.find((s) => s.startsWith('CREATE TABLE pgfr_test.items ('));
  assert.equal(table, 'CREATE TABLE pgfr_test.items (id pg_catalog.int4 PRIMARY KEY, scope pg_catalog.text NOT NULL, embedding public.vector(16) NOT NULL)');
  assert.ok(pg.statements.some((s) => s.includes('USING hnsw (embedding public.vector_cosine_ops)')), 'the operator class is qualified');
  let casts = 0;
  for (const s of pg.statements) {
    const bare = s.replace(/'[^']*'/g, "''").replace(/"char"/g, 'CHAR_TYPE');
    for (const m of bare.matchAll(/::([A-Za-z_."]+)/g)) { casts++; assert.match(m[1], /^(pg_catalog|public)\./, `cast ::${m[1]} in ${s.slice(0, 90)}`); }
    assert.doesNotMatch(bare, /(?<![\w.])(?:integer|int4|text|vector)\s*(?:\(\d+\))?\s+(?:PRIMARY|NOT NULL)/, `an unqualified column type in ${s.slice(0, 90)}`);
    assert.doesNotMatch(bare, /\(embedding vector_cosine_ops\)/, 'an unqualified operator class');
  }
  assert.ok(casts > 50, `casts seen: ${casts}`);
});

// pos 13: the version is known before any DDL.
test('pos 13 iterative: pgvector 0.7 with an iterative mode is refused before any CREATE (exit 1)', async () => {
  const pg = fakePg({ pgvector: '0.7.4' });
  const r = await runProbe(pg, small());
  assert.match(r.error ?? '', /^pgvector 0\.7\.4 has no hnsw\.iterative_scan; run with --iterative off\. Nothing was created\.$/);
  assert.equal(r.schemaCreated, false);
  assert.ok(!pg.statements.some((s) => /^CREATE /.test(s)), `CREATE statements: ${pg.statements.filter((s) => /^CREATE /.test(s)).join(' | ')}`);
  const o = quiet();
  assert.equal(await main([...SMALL, '--schema', 'pgfr_old'], { ...o, env: { PG_URI: goodUri() }, makeClient: () => fakePg({ pgvector: '0.7.4' }) }), 1);
  assert.match(o.out.join('\n'), /this run created no scratch schema/);
});

// pos 11: a close that never completes cannot keep the report from being written.
test('pos 11 close: a client whose end() never resolves still gets its report written, exit 1, the cells kept', { timeout: 60000 }, async (t) => {
  const d = tmp(t);
  const pg = fakePg();
  pg.end = () => new Promise(() => {});
  const o = quiet();
  const t0 = Date.now();
  const code = await main([...SMALL, '--schema', 'pgfr_hang', '--fail-on-underfill', '--json', join(d, 'r.json')], { ...o, env: { PG_URI: goodUri() }, makeClient: () => pg, closeTimeoutMs: 200 });
  assert.ok(Date.now() - t0 < 10000, 'main returned');
  assert.equal(code, 1);
  const report = JSON.parse(readFileSync(join(d, 'r.json'), 'utf8'));
  assert.equal(report.error, 'could not close the connection from env PG_URI (CLOSE_TIMEOUT)');
  assert.ok(report.rows.some((r) => r.arm === 'forced'), 'the measured cells are in the report');
  assert.doesNotMatch(o.out.join('\n'), /gate: PASS/);
});

// pos 12: a close failure is kept next to an earlier error (a probe error, or a lost connection).
test('pos 12 close: a failed close after a probe error keeps both errors in the text and the JSON', async (t) => {
  const d = tmp(t);
  const pg = fakePg({ pgvector: null });
  pg.end = async () => { throw Object.assign(new Error('end failed at scratch.example'), { code: 'ECONNRESET' }); };
  const o = quiet();
  assert.equal(await main([...SMALL, '--schema', 'pgfr_both', '--json', join(d, 'r.json')], { ...o, env: { PG_URI: goodUri() }, makeClient: () => pg }), 1);
  const report = JSON.parse(readFileSync(join(d, 'r.json'), 'utf8'));
  assert.match(report.error, /^the vector extension is not installed in this database; .*; could not close the connection from env PG_URI \(ECONNRESET\)$/);
  assert.match(o.out.join('\n'), /ERROR: the vector extension is not installed .*; could not close the connection from env PG_URI \(ECONNRESET\)/);
  assert.ok(!JSON.stringify(report).includes('scratch.example'));
});
test('pos 12 close: a failed close after a lost connection keeps both', async (t) => {
  const d = tmp(t);
  const pg = fakePg();
  const orig = pg.query;
  let n = 0;
  pg.query = (text, params) => {
    if (text.startsWith('INSERT INTO') && ++n === 1) {
      return new Promise((_, reject) => setImmediate(() => {
        const e = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        pg.emit('error', e);
        process.nextTick(() => reject(e));
      }));
    }
    return orig(text, params);
  };
  pg.end = async () => { throw Object.assign(new Error('not connected'), { code: 'EPIPE' }); };
  const o = quiet();
  assert.equal(await main([...SMALL, '--schema', 'pgfr_lost2', '--json', join(d, 'r.json')], { ...o, env: { PG_URI: goodUri() }, makeClient: () => pg }), 1);
  const report = JSON.parse(readFileSync(join(d, 'r.json'), 'utf8'));
  assert.equal(report.error, 'lost the connection from env PG_URI (ECONNRESET); could not close the connection from env PG_URI (EPIPE)');
});
