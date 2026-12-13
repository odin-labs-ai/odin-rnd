// Class rows (argument parsing, output writes, error text, connection resolution) run through the real CLI entry
// in a child process, plus the pre-review rows for write/teardown timeouts, the reported host and driver error text.
// No database and no network: every PostgreSQL URI below names a unix socket directory that does not exist inside
// the test's own temp directory, so a run that wrongly goes ahead fails at connect with ENOENT. No Atlas URI is
// ever connected to. Each row asserts the exit code and that no run started (no report header) and no file was
// created or changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe as describeUri } from '../src/connection.mjs';
import { measureSettle, renderText } from '../src/meter.mjs';
import { fakeClock, simulatedAdapter } from '../src/adapters/simulated.mjs';
import { atlasVectorAdapter } from '../src/adapters/atlas-vector.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'search-settle-meter.mjs');
// Credential-shaped URIs are assembled at load time; the values are fake sentinels the output must never carry.
const USER = 'settleuser';
const PASS = ['settle', 'pass', 'word'].join('');
const SOCK = 'nosuchsock';
const cred = (scheme) => scheme + '://' + [USER, PASS].join(':') + '@';
const pgUri = (dir) => cred('postgresql') + encodeURIComponent(join(dir, SOCK)) + ':5432/db';
const leaks = (s) => [USER, PASS, SOCK].filter((x) => s.includes(x));

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'settle-classes-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const run = (dir, args, env = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 30000 });
  return { ...r, out: `${r.stdout}\n${r.stderr}` };
};
// Exit 2, no run started, and the directory holds exactly the files the row made (unchanged where given).
function refused(r, dir, files = {}, label = '') {
  assert.equal(r.status, 2, `${label}: exit ${r.status}\n${r.out}`);
  assert.doesNotMatch(r.stdout, /search-settle-meter:|verdict:/, `${label}: a run started\n${r.out}`);
  assert.deepEqual(readdirSync(dir).sort(), Object.keys(files).sort(), `${label}: files created`);
  for (const [f, text] of Object.entries(files)) if (text !== null) assert.equal(readFileSync(join(dir, f), 'utf8'), text, `${label}: ${f} changed`);
  assert.deepEqual(leaks(r.out), [], `${label}: output carries a connection value`);
}

test('class 1, typo option: refused with exit 2 even after --help, before any file or database work', () => withDir((dir) => {
  for (const args of [['--help', '--tagret', 'pgvector'], ['--target', 'pgvector', '-dry-run'], ['--target', 'pgvector', 'run']]) {
    refused(run(dir, args, { PG_URI: pgUri(dir) }), dir, {}, args.join(' '));
  }
}));

test('class 1 + 5, empty value: an empty --connection-file never falls back to PG_URI (exit 2, nothing created)', () => withDir((dir) => {
  const r = run(dir, ['--target', 'pgvector', '--connection-file', '', '--json', 'r.json'], { PG_URI: pgUri(dir) });
  refused(r, dir, {}, 'empty --connection-file');
  for (const args of [['--target', ''], ['--target', 'simulated', '--json', ''], ['--target', 'simulated', '--json=']]) {
    refused(run(dir, args), dir, {}, JSON.stringify(args));
  }
}));

test('class 1, option-shaped value: --json --help and --json -x are refused, no file named like an option', () => withDir((dir) => {
  for (const args of [['--target', 'simulated', '--json', '--help'], ['--target', 'simulated', '--json', '-x'], ['--target', 'simulated', '--json=--n'], ['--target', 'pgvector', '--connection-file', '--json']]) {
    refused(run(dir, args, { PG_URI: pgUri(dir) }), dir, {}, args.join(' '));
  }
}));

test('class 1, blank number: a blank --expect-max-ms is refused, never read as 0 (a gate that always passes)', () => withDir((dir) => {
  for (const v of ['', ' ', 'NaN', '1e3', '0x10', '-1']) {
    refused(run(dir, ['--target', 'simulated', '--expect-max-ms', v, '--json', 'r.json']), dir, {}, `--expect-max-ms '${v}'`);
  }
  refused(run(dir, ['--target', 'simulated', '--n', '2.5']), dir, {}, '--n 2.5');
}));

test('class 1, duplicate value (no list option here; nearest equivalent: a repeated option) is refused', () => withDir((dir) => {
  refused(run(dir, ['--target', 'simulated', '--n', '5', '--n', '7', '--json', 'r.json']), dir, {}, 'repeated --n');
  refused(run(dir, ['--target', 'simulated', '--target', 'pgvector']), dir, {}, 'repeated --target');
}));

test('class 2, output path = the connection file (direct, symlink, hard link, env file var) or an existing file: refused, nothing changed', () => withDir((dir) => {
  const conn = `PG_URI=${pgUri(dir)}\n`;
  writeFileSync(join(dir, 'conn.env'), conn);
  symlinkSync(join(dir, 'conn.env'), join(dir, 'link.json'));
  linkSync(join(dir, 'conn.env'), join(dir, 'hard.json'));
  writeFileSync(join(dir, 'old.json'), '{"kept":true}\n');
  const files = { 'conn.env': conn, 'link.json': conn, 'hard.json': conn, 'old.json': '{"kept":true}\n' };
  const viaFlag = ['--target', 'pgvector', '--connection-file', 'conn.env'];
  for (const [args, env] of [
    [[...viaFlag, '--json', 'conn.env'], {}],
    [[...viaFlag, '--json', 'conn.env', '--overwrite'], {}],
    [[...viaFlag, '--json', 'link.json'], {}],
    [[...viaFlag, '--json', 'link.json', '--overwrite'], {}],
    [[...viaFlag, '--json', 'hard.json', '--overwrite'], {}],
    [['--target', 'pgvector', '--json', './conn.env', '--overwrite'], { PG_CONNECTION_FILE: 'conn.env' }],
    [['--target', 'simulated', '--json', 'conn.env', '--overwrite'], { PG_CONNECTION_FILE: 'conn.env' }],
  ]) {
    const r = run(dir, args, env);
    refused(r, dir, files, args.join(' '));
    assert.match(r.stderr, /names a connection file of this run/, args.join(' '));
  }
  // an existing report is never replaced without --overwrite (it was truncated before)
  const r = run(dir, ['--target', 'simulated', '--n', '2', '--json', 'old.json']);
  refused(r, dir, files, 'existing old.json');
  assert.match(r.stderr, /already exists; choose a new file or pass --overwrite/);
  // with --overwrite it is replaced, and a new file is created exclusively
  assert.equal(run(dir, ['--target', 'simulated', '--n', '2', '--json', 'old.json', '--overwrite']).status, 0);
  assert.equal(JSON.parse(readFileSync(join(dir, 'old.json'), 'utf8')).latenciesMs.length, 2);
  assert.equal(run(dir, ['--target', 'simulated', '--n', '2', '--json', 'new.json']).status, 0);
  assert.equal(readFileSync(join(dir, 'conn.env'), 'utf8'), conn);
}));

test('class 3, bad connection file: a URI the driver cannot reach never reaches stdout or stderr (host, user, password)', () => withDir((dir) => {
  writeFileSync(join(dir, 'conn.env'), `PG_URI=${pgUri(dir)}\n`);
  const r = run(dir, ['--target', 'pgvector', '--connection-file', 'conn.env', '--n', '1']);
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(leaks(r.out), [], r.out);
  assert.match(r.stdout, /verdict: ERROR: pgvector setup failed \(ENOENT\)/);
}));

test('class 5, empty-but-set or unusable connection settings: exit 2, constant message, never a fallback', () => withDir((dir) => {
  writeFileSync(join(dir, 'conn.env'), `PG_URI=${pgUri(dir)}\n`);
  writeFileSync(join(dir, 'noline.env'), '# no URI here\nPG_URI=\n');
  writeFileSync(join(dir, 'wrong.env'), `PG_URI=${cred('mongodb')}${SOCK}/x\n`);
  const files = { 'conn.env': null, 'noline.env': null, 'wrong.env': null };
  for (const [env, args, msg] of [
    [{ PG_URI: '', PG_CONNECTION_FILE: 'conn.env' }, [], /PG_URI is set but empty/],
    [{ PG_URI: pgUri(dir), PG_CONNECTION_FILE: '' }, [], /PG_CONNECTION_FILE is set but empty/],
    [{ PG_URI: '  ' }, ['--connection-file', 'conn.env'], /PG_URI is set but empty/],
    [{ ATLAS_URI: '' }, [], /ATLAS_URI is set but empty/],
    [{ ATLAS_CONNECTION_FILE: ' ' }, [], /ATLAS_CONNECTION_FILE is set but empty/],
    [{ PG_CONNECTION_FILE: pgUri(dir) }, [], /^could not read the file named by PG_CONNECTION_FILE$/],
    [{}, ['--connection-file', 'noline.env'], /^the file named by --connection-file has no PG_URI= line with a value$/],
    [{}, ['--connection-file', 'wrong.env'], /^the PG_URI from --connection-file is not a postgres:\/\/ or postgresql:\/\/ URI$/],
    [{ PG_URI: cred('mongodb') + SOCK }, [], /^the PG_URI from env PG_URI is not a postgres:\/\/ or postgresql:\/\/ URI$/],
    [{ ATLAS_URI: pgUri(dir) }, [], /does not start with mongodb:\/\/ or mongodb\+srv:\/\//],
  ]) {
    const target = Object.keys(env).some((k) => k.startsWith('ATLAS')) ? 'atlas' : 'pgvector';
    const r = run(dir, ['--target', target, ...args, '--json', 'r.json'], env);
    refused(r, dir, files, JSON.stringify(Object.keys(env)) + args.join(' '));
    assert.match(r.stderr.trim(), msg, JSON.stringify(env));
  }
}));

// ---- pre-review rows -----------------------------------------------------------------------------------------
test('#5: the report never names a host the driver may not use (pg honours host= over the authority)', () => {
  const uri = cred('postgresql') + 'scratch.example/test?host=other.example';
  const d = describeUri(uri);
  assert.equal(d.host, undefined);
  assert.deepEqual(d, { scheme: 'postgresql', kind: 'postgres' });
  const text = renderText({ adapter: 'pgvector', target: d, n: 0, pollMs: 25, giveUpMs: 1, dims: 4, summaryMs: null, timeouts: [], verdict: 'OK', reason: 'x' });
  assert.doesNotMatch(text, /scratch\.example|other\.example/);
});

test('#15: a write the store never acknowledges stops the run (ERROR, exit 1) instead of hanging', async () => {
  const c = fakeClock();
  const sim = simulatedAdapter({ now: c.now });
  const stalls = { ...sim, async write(id, v) { if (id === 1) return new Promise(() => {}); return sim.write(id, v); } };
  let timer;
  const r = await Promise.race([
    measureSettle(stalls, { n: 3, pollMs: 25, writeTimeoutMs: 40, ...c }),
    new Promise((res) => { timer = setTimeout(() => res('HUNG'), 3000); }),
  ]).finally(() => clearTimeout(timer));
  assert.notEqual(r, 'HUNG', 'the run hung on a write that never finished');
  assert.equal(r.verdict, 'ERROR');
  assert.equal(r.exitCode, 1);
  assert.match(r.error, /write 1 was not acknowledged within 40 ms/);
  assert.equal(r.suggestedSettleMs, null);
});

test('#16: a teardown that fails or never finishes makes the verdict ERROR, suggests no settle, prints a constant reason', async () => {
  const secret = pgUri('scratch');
  for (const teardown of [async () => { throw new Error(`could not close ${secret}`); }, () => new Promise(() => {})]) {
    const c = fakeClock();
    const a = { ...simulatedAdapter({ now: c.now }), teardown };
    const r = await measureSettle(a, { n: 3, pollMs: 25, teardownTimeoutMs: 40, ...c });
    assert.equal(r.latenciesMs.length, 3);
    assert.equal(r.verdict, 'ERROR');
    assert.equal(r.exitCode, 1);
    assert.equal(r.suggestedSettleMs, null);
    const text = renderText(r);
    assert.match(text, /teardown: (teardown failed|teardown did not finish within 40 ms)/);
    assert.doesNotMatch(text, /suggested settle: \d/);
    assert.deepEqual(leaks(text + JSON.stringify(r)), []);
  }
});

test('class 3: a driver error that quotes the host or user is reported by class and code only', async () => {
  const quoting = (code) => Object.assign(new Error(`connect ${code} ${SOCK}.example:27017 for ${USER}`), { code });
  const mongo = async () => ({ MongoClient: class { async connect() { throw quoting('ECONNREFUSED'); } async close() {} } });
  const a = await measureSettle(atlasVectorAdapter({ uri: cred('mongodb') + SOCK, dims: 4, dbName: 'settle_meter_e', loadDriver: mongo }), { n: 1 });
  assert.match(a.error, /^atlas setup failed \(ECONNREFUSED\)/);
  const pg = async () => ({ Client: class { on() {} async connect() { throw quoting('28P01'); } async end() {} } });
  const p = await measureSettle(pgvectorAdapter({ uri: pgUri('scratch'), dims: 4, schema: 'settle_meter_e', loadDriver: pg }), { n: 1 });
  assert.match(p.error, /^pgvector setup failed \(28P01\)/);
  for (const r of [a, p]) {
    assert.equal(r.exitCode, 1);
    assert.deepEqual(leaks(renderText(r) + JSON.stringify(r)), []);
  }
});
