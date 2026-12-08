import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pct, suggestSettleMs, summarize, verdict } from '../src/stats.mjs';
import { argvCarriesSecret, describe, parseEnvFile, resolveUri } from '../src/connection.mjs';
import { measureSettle, renderText } from '../src/meter.mjs';
import { fakeClock, simulatedAdapter } from '../src/adapters/simulated.mjs';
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
