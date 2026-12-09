// Rows for the third review round (pre-review). Each is red on the original version of the meter. No database and no
// network: the PostgreSQL driver is an in-process fake, and the CLI rows use connection strings that the drivers
// refuse before connecting, or the simulated target. Child processes run through spawnSync, which returns only after
// the child exited and its output streams closed. Credential-shaped values are assembled at load time and are fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUri } from '../src/connection.mjs';
import { claimOutput } from '../src/safe-write.mjs';
import { measureSettle, renderText } from '../src/meter.mjs';
import { fakeClock, simulatedAdapter } from '../src/adapters/simulated.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';
import { main } from '../bin/search-settle-meter.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'search-settle-meter.mjs');
const USER = ['round', 'user'].join('');
const PASS = ['round', 'pass', 'word'].join('');
const cred = (scheme) => scheme + '://' + [USER, PASS].join(':') + '@';
const leaks = (s) => [USER, PASS].filter((x) => s.includes(x));
const withDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'settle-fix2-'));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const quiet = () => { const out = []; return { out, log: (s) => out.push(s), err: (s) => out.push(s) }; };
const PG_REFUSAL = 'the PG_URI from env PG_URI must name a host, a port and a database (postgresql://user:password@host:port/db), each once';
const PG_PARAMS_REFUSAL = 'the PG_URI from env PG_URI carries a query parameter other than host, port or sslmode; remove it';
const refusesPg = (uri, message = PG_REFUSAL) => {
  let caught;
  try { resolveUri('pgvector', { env: { PG_URI: uri } }); } catch (e) { caught = e; }
  assert.ok(caught, `${uri} was accepted`);
  assert.equal(caught.message, message, uri);
  assert.deepEqual(leaks(caught.message), []);
};

// ---- R2-1 -------------------------------------------------------------------------------------------------------
test('R2-1: a repeated host, port, dbname or database parameter is refused, so the driver cannot read a different one', () => {
  for (const uri of [
    'postgresql:///db?host=x&host=',
    'postgresql:///db?host=&host=x&port=5432',
    cred('postgresql') + 'h:5432/db?host=x&host=',
    cred('postgresql') + 'h:5432/db?port=5432&port=5433',
  ]) refusesPg(uri);
  // dbname / database are outside the parameter allowlist (host, port, sslmode), so they are refused even once
  for (const uri of [cred('postgresql') + 'h:5432/db?dbname=a&dbname=b', cred('postgresql') + 'h:5432/db?database=a&database=b']) refusesPg(uri, PG_PARAMS_REFUSAL);
  assert.equal(resolveUri('pgvector', { env: { PG_URI: 'postgresql:///db?host=x&port=5432' } }).source, 'env PG_URI');
});

// ---- R2-3 -------------------------------------------------------------------------------------------------------
test('R2-3: a PostgreSQL URI without an explicit port is refused (PGPORT would pick it); host and database stay required', () => {
  for (const uri of [
    cred('postgresql') + 'localhost/db',
    cred('postgresql') + encodeURIComponent('/tmp/sock') + '/db',
    'postgresql:///db?host=%2Ftmp',
    cred('postgresql') + 'h:5432/',
    'postgresql://:5432/db',
  ]) refusesPg(uri);
  for (const uri of [cred('postgresql') + 'localhost:5432/db', cred('postgresql') + 'h/db?port=5433', 'postgresql:///db?host=%2Ftmp&port=5432']) {
    assert.equal(resolveUri('pgvector', { env: { PG_URI: uri } }).uri, uri);
  }
});

// ---- R2-2 -------------------------------------------------------------------------------------------------------
test('R2-2: --overwrite through a symlinked directory and `..` never truncates the connection file it resolves to', () => withDir(async (dir) => {
  mkdirSync(join(dir, 'real', 'sub'), { recursive: true });
  const conn = 'PG_URI=kept\n';
  writeFileSync(join(dir, 'real', 'conn.env'), conn);
  symlinkSync(join(dir, 'real', 'sub'), join(dir, 'link'));
  // By text, `link/../conn.env` is `<dir>/conn.env` (absent); the kernel follows `link` first: `real/conn.env`.
  const sneaky = `${dir}/link/../conn.env`;
  assert.throws(() => claimOutput(sneaky, { overwrite: true, protect: [join(dir, 'real', 'conn.env')] }), /names a connection file of this run/);
  assert.equal(readFileSync(join(dir, 'real', 'conn.env'), 'utf8'), conn);
  assert.equal(existsSync(join(dir, 'conn.env')), false);
  // an ordinary --overwrite still replaces an existing report
  writeFileSync(join(dir, 'old.json'), 'previous report, longer than the new one\n');
  const out = claimOutput(join(dir, 'old.json'), { overwrite: true, protect: [join(dir, 'real', 'conn.env')] });
  out.write('new\n');
  assert.equal(readFileSync(join(dir, 'old.json'), 'utf8'), 'new\n');
}));

// ---- R2-4 -------------------------------------------------------------------------------------------------------
test('R2-4: a fractional --give-up-ms on the simulated clock ends (no hang)', () => {
  const r = spawnSync(process.execPath, [BIN, '--target', 'simulated', '--sim-lag-ms', '100', '--give-up-ms', '0.1', '--n', '8'], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 15000 });
  assert.notEqual(r.status, null, `the run hung and was killed (${r.signal})`);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /verdict: INCOMPLETE: 8 of 8 probes never became searchable/);
});

// ---- R2-7 -------------------------------------------------------------------------------------------------------
// pgvector: every query parameter that could make the pg client constructor fail (sslcert= and the like) is now
// refused earlier by the parameter allowlist, so its row drives the adapter's init() with a constructor that throws.
test('R2-7: a pgvector client constructor that throws makes init() fail with class and code only', async () => {
  const loadDriver = async () => ({ Client: class { constructor() { throw Object.assign(new Error(`cannot open ${USER}`), { code: 'ENOENT' }); } } });
  const a = pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_r7', loadDriver });
  assert.equal(typeof a.init, 'function', 'the adapter has no init() the CLI can call before claiming the report');
  await assert.rejects(a.init(), (e) => /^pgvector connection-string parse failed \(ENOENT\)/.test(e.message) && !e.message.includes(USER));
});

for (const target of ['atlas']) test(`R2-7: a ${target} connection string the driver rejects at construction exits 2 before an existing report is replaced`, () => withDir(async (dir) => {
  const previous = '{"previous":"report"}\n';
  {
    const env = { ATLAS_URI: 'mongodb://localhost:bad/' };
    writeFileSync(join(dir, 'previous.json'), previous);
    const r = spawnSync(process.execPath, [BIN, '--target', target, '--n', '1', '--json', 'previous.json', '--overwrite'], { cwd: dir, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 2, `${target}: exit ${r.status}\n${r.stdout}${r.stderr}`);
    assert.match(r.stderr, new RegExp(`^${target} connection-string parse failed`));
    assert.equal(readFileSync(join(dir, 'previous.json'), 'utf8'), previous, `${target}: the existing report changed`);
    assert.doesNotMatch(r.stdout, /verdict:/);
    assert.deepEqual(leaks(r.stdout + r.stderr), []);
    assert.doesNotMatch(r.stdout + r.stderr, /localhost:bad|cert\.pem/);
  }
}));

// ---- R2-9 -------------------------------------------------------------------------------------------------------
function fakePg({ regtype, queries = [] }) {
  class Client extends EventEmitter {
    async connect() {}
    async end() {}
    async query(q, params) {
      const sql = typeof q === 'string' ? q : q.text;
      queries.push(sql);
      if (sql.startsWith('SELECT extversion')) return { rows: [{ extversion: '0.8.0' }] };
      if (sql.startsWith('SELECT to_regtype')) return { rows: [{ resolved: regtype ? 16385 : null, owned: regtype === 'vector' }] };
      if (sql.startsWith('SELECT current_setting')) return { rows: [{ pg: '17', vector: '0.8.0' }] };
      if (sql.startsWith('SELECT probe')) return { rows: [{ probe: params[0] }] };
      return { rows: [] };
    }
  }
  return async () => ({ Client });
}

test('R2-9: the vector type must resolve on search_path; otherwise setup stops (exit 1) before any scratch exists', async () => {
  const queries = [];
  const r = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_r9', loadDriver: fakePg({ regtype: null, queries }) }), { n: 1 });
  assert.match(r.error ?? '', /does not resolve on this connection's search_path/);
  assert.equal(r.exitCode, 1);
  assert.equal(r.scratch, undefined);
  assert.ok(!queries.some((q) => /^CREATE/.test(q)), queries.join(' | '));
  const ok = await measureSettle(pgvectorAdapter({ uri: 'postgresql://h:5432/d', dims: 4, schema: 'settle_meter_r9b', loadDriver: fakePg({ regtype: 'vector' }) }), { n: 1 });
  assert.equal(ok.verdict, 'OK', ok.reason);
});

// ---- R2-10 ------------------------------------------------------------------------------------------------------
test('R2-10: --give-up-ms or --poll-ms above the Node timer maximum is refused (exit 2) before the report is opened', () => withDir(async (dir) => {
  for (const args of [['--give-up-ms', '2147483648'], ['--poll-ms', '2147483648'], ['--give-up-ms', '9999999999999']]) {
    const q = quiet();
    const f = join(dir, 'r.json');
    assert.equal(await main(['--target', 'simulated', '--n', '1', ...args, '--json', f], { ...q, env: {} }), 2, args.join(' '));
    assert.match(q.out.join('\n'), /at most|from \d+ to 2147483647/);
    assert.deepEqual(readdirSync(dir), [], args.join(' '));
  }
  const q = quiet();
  assert.equal(await main(['--target', 'simulated', '--n', '1', '--give-up-ms', '2147483647', '--poll-ms', '2147483647'], { ...q, env: {} }), 0, q.out.join('\n'));
}));

// ---- R2-12 / R2-13 ----------------------------------------------------------------------------------------------
test('R2-12: after an early stop, the first-search count is out of the first searches actually issued, not --n', async () => {
  const c = fakeClock();
  const sim = simulatedAdapter({ now: c.now });
  const stops = { ...sim, async write(id, v) { if (id === 2) throw new Error('write refused'); return sim.write(id, v); } };
  const r = await measureSettle(stops, { n: 10, pollMs: 25, ...c });
  assert.equal(r.verdict, 'ERROR');
  assert.equal(r.firstSearches, 2);
  const text = renderText(r);
  assert.match(text, /: 2 of 2$/m);
  assert.doesNotMatch(text, /of 10/);
});

test('R2-13: the first-search count is labelled as returned within the give-up window', async () => {
  const c = fakeClock();
  const r = await measureSettle(simulatedAdapter({ now: c.now }), { n: 3, pollMs: 25, ...c });
  assert.match(renderText(r), /^ {2}returned by the first search after the write, within the give-up window: 3 of 3$/m);
});
