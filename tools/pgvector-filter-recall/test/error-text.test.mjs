// Mirror b365f04: full-1 (an error with an empty message gave a false gate PASS, exit 0) and full-2 (a database
// error's message, which can name the database, reached stdout and the JSON report).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../bin/pgvector-filter-recall.mjs';
import { gate } from '../src/metrics.mjs';
import { fakePg } from './fake-pg.mjs';

// Connection strings with a user and password are built at load time, so this file holds no literal
// credential-shaped URI for a secret scanner to flag. The values are fake.
const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const MARKER = ['pgfr', 'marker', 'dbname'].join('_');
const goodUri = () => cred('postgresql', 'u', 'p') + 'scratch.example:5432/' + MARKER;
const quiet = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };
const SMALL = ['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '4', '--builds', '1', '--arms', 'forced', '--ef', '40', '--iterative', 'relaxed_order', '--seed', '3', '--topics', '20'];
const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'pgfr-err-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

// a fake whose statement matching `when` rejects with `err`
function failing(when, err) {
  const pg = fakePg();
  const orig = pg.query;
  pg.query = (text, params) => (when(text) ? Promise.reject(err) : orig(text, params));
  return pg;
}

// full-1: an error with an empty message stops the run with exit 1, never gate: PASS.
for (const [label, when] of [
  ['at the first exact query, before any index-form cell', (s) => s.startsWith('SELECT id,') && s.includes('FROM pgfr_empty.items ')],
  ['at the HNSW build, after the exact scan', (s) => s.startsWith('CREATE INDEX items_b1_hnsw')],
]) {
  test(`full-1 empty message ${label}: exit 1 with a stated error, never gate: PASS`, async (t) => {
    const d = tmp(t);
    const o = quiet();
    const err = Object.assign(new Error(''), { code: 'P0001' });
    const code = await main([...SMALL, '--schema', 'pgfr_empty', '--fail-on-underfill', '--json', join(d, 'r.json')], { ...o, env: { PG_URI: goodUri() }, makeClient: () => failing(when, err) });
    const text = o.out.join('\n');
    assert.equal(code, 1, text);
    assert.doesNotMatch(text, /gate: PASS/);
    assert.match(text, /ERROR: the run stopped on an error with no message \(P0001\)/);
    assert.equal(JSON.parse(readFileSync(join(d, 'r.json'), 'utf8')).error, 'the run stopped on an error with no message (P0001)');
  });
}
test('full-1 gate: with either gate set, a run that measured no index-form cell fails the gate', () => {
  const exactOnly = [{ arm: 'exact', shape: 'broad', spread: { underFill: { max: 0 }, recall: { min: 1 } } }];
  for (const g of [{ failOnUnderfill: true }, { minRecall: 0 }]) {
    const f = gate(exactOnly, g);
    assert.equal(f.length, 1, JSON.stringify(g));
    assert.equal(f[0].why, 'no index-form cell was measured');
    assert.equal(gate([], g).length, 1);
  }
  assert.equal(gate(exactOnly, {}).length, 0, 'no gate set, nothing gated');
});

// full-2: a database error's message (here naming the marker database) never reaches stdout, stderr or the JSON;
// only its code does. The probe's own messages still print in full.
for (const [label, when, code] of [
  ['the extension read', (s) => s.startsWith('SELECT e.extversion'), '3D000'],
  ['CREATE SCHEMA (a server ERROR on a live connection)', (s) => s.startsWith('CREATE SCHEMA '), '42501'],
  ['a node socket error during the load', (s) => s.startsWith('INSERT INTO'), 'ECONNRESET'],
]) {
  test(`full-2 ${label}: the message naming the database is not printed, only (${code})`, async (t) => {
    const d = tmp(t);
    const o = quiet();
    const err = Object.assign(new Error(`database "${MARKER}" said no`), { code, ...(/^[0-9A-Z]{5}$/.test(code) ? { severity: 'ERROR' } : {}) });
    const exit = await main([...SMALL, '--schema', 'pgfr_leak', '--json', join(d, 'r.json')], { ...o, env: { PG_URI: goodUri() }, makeClient: () => failing(when, err) });
    assert.equal(exit, 1);
    const text = o.out.join('\n');
    const json = readFileSync(join(d, 'r.json'), 'utf8');
    for (const [where, s] of [['output', text], ['JSON', json]]) assert.ok(!s.includes(MARKER), `${where} carries the database name: ${s.slice(0, 300)}`);
    assert.match(text, new RegExp(`the run stopped on a database or driver error \\(${code}\\); its message is not printed`));
  });
}
test('full-2 the probe\'s own message prints in full (a ProbeError)', async () => {
  const o = quiet();
  assert.equal(await main([...SMALL, '--schema', 'pgfr_noext'], { ...o, env: { PG_URI: goodUri() }, makeClient: () => fakePg({ pgvector: null }) }), 1);
  assert.match(o.out.join('\n'), /ERROR: the vector extension is not installed in this database/);
});
