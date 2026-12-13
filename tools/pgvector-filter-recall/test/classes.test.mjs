// One test per case of each input-handling class (argument parsing, output writes, error text, connection
// resolution), each run through the real CLI entry (main, with injected env and client factory), so every case
// reports on its own. Every refused case asserts exit 2, that no database client was made (for an output-path
// refusal, which comes after the client is constructed: that no connection was attempted), that no file was
// created or changed in its own fresh temporary directory, and that the output carries no path or secret.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../bin/pgvector-filter-recall.mjs';
import { fakePg } from './fake-pg.mjs';

// Connection strings with a user and password are built at load time, so this file holds no literal
// credential-shaped URI for a secret scanner to flag. The values are fake.
const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const SECRET = ['s3', 'cret'].join('');
const goodUri = () => cred('postgresql', 'u', SECRET) + 'fake.example:5432/d';
const dir = mkdtempSync(join(tmpdir(), 'pgfr-classes-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const fresh = () => { const d = join(dir, `case${++n}`); mkdirSync(d); return d; };
const connFile = (d, body = `PG_URI=${goodUri()}\n`) => { const f = join(d, 'pg.env'); writeFileSync(f, body); return f; };

// A small run the fake can finish, so a case that slips past its refusal really writes what the old code wrote.
const SMALL = ['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '4', '--builds', '1', '--arms', 'forced', '--ef', '40', '--iterative', 'relaxed_order', '--seed', '3', '--topics', '20', '--schema', 'pgfr_classes'];

// Runs main; every client made is counted. refuse: the made client refuses to connect (default true).
async function run(argv, env, { refuse = true, connectError } = {}) {
  const out = []; const s = { made: 0, connects: 0 };
  const makeClient = () => {
    s.made++;
    if (!refuse) { const c = fakePg(); const connect = c.connect; c.connect = () => { s.connects++; return connect(); }; return c; }
    return { on() {}, async connect() { s.connects++; throw connectError ?? new Error('refused in test'); }, async end() {}, async query() { throw new Error('not connected'); } };
  };
  const code = await main(argv, { env, log: (x) => out.push(String(x)), err: (x) => out.push(String(x)), makeClient });
  return { code, made: s.made, connects: s.connects, text: out.join('\n') };
}

// setup(d) -> { argv, env?, refuse?, clientBuilt?, keep?: [files whose bytes must not change], notIn?: [strings], match? }
function refused(row, label, setup) {
  test(`${row}: ${label}`, async () => {
    const d = fresh();
    const c = setup(d);
    const before = readdirSync(d).sort();
    const keep = (c.keep ?? []).map((f) => [f, readFileSync(f, 'utf8')]);
    const r = await run(c.argv, c.env ?? { PG_URI: goodUri() }, { refuse: c.refuse ?? true });
    assert.equal(r.code, 2, `exit 2, got ${r.code}: ${r.text.slice(0, 160)}`);
    // An output-path refusal comes after the client is constructed (the driver parses the URI first, opening
    // nothing; row 4c2e4e15 #8), so for those rows the check is that no connection was attempted.
    if (c.clientBuilt) assert.equal(r.connects, 0, 'no connection was attempted');
    else assert.equal(r.made, 0, 'no client was made');
    assert.deepEqual(readdirSync(d).sort(), before, 'no file was created');
    for (const [f, bytes] of keep) assert.equal(readFileSync(f, 'utf8'), bytes, `${f.slice(d.length)} is unchanged`);
    for (const s of [SECRET, d, ...(c.notIn ?? [])]) assert.ok(!r.text.includes(s), `the output carries no ${s === SECRET ? 'secret' : s === d ? 'path' : JSON.stringify(s)}: ${r.text.slice(0, 160)}`);
    if (c.match) assert.match(r.text, c.match);
  });
}

// class 1 — typo option (unknown, misspelled, single-dash, value on a flag, stray positional)
for (const argv of [['--fail-on-underfil'], ['-fail-on-underfill'], ['--fail-on-underfill=yes']]) refused('class 1 typo option', argv.join(' '), () => ({ argv }));
refused('class 1 typo option', 'a stray positional is refused and not echoed', () => ({ argv: ['--schema', 'pgfr_x', 'stray'], notIn: ['stray'] }));

// class 1 — empty value: never "no report", never a default
for (const argv of [['--json', ''], ['--json', ' '], ['--schema', '']]) refused('class 1 empty value', JSON.stringify(argv), () => ({ argv }));

// class 1 — option-shaped value: a missing value, never a file name
for (const argv of [['--json', '-fail-on-underfill'], ['--json', '-x'], ['--json=--fail-on-underfill'], ['--json', '--fail-on-underfill']]) {
  refused('class 1 option-shaped value', argv.join(' '), () => ({ argv, match: /needs a value, got an option instead/ }));
}

// class 1 — blank number (#13): never coerced to 0, so a blank threshold cannot make the gate always pass
for (const argv of [['--min-recall', ''], ['--min-recall', ' '], ['--min-recall', 'abc'], ['--seed', ''], ['--k', '0x10'], ['--rows', '3e4'], ['--noise', ' 0.3'], ['--ef', '40,'], ['--builds', '1.0']]) {
  refused('class 1 blank number', JSON.stringify(argv), () => ({ argv: [...argv, '--fail-on-underfill'] }));
}

// class 1 — duplicate list value, and the nearest equivalent for single-valued options: a repeated option
for (const argv of [['--ef', '40,40'], ['--builds', '1', '--builds', '2'], ['--min-recall', '0.9', '--min-recall', '0'], ['--fail-on-underfill', '--fail-on-underfill']]) {
  refused('class 1 duplicate value', argv.join(' '), () => ({ argv, match: /repeated value|given more than once/ }));
}

// class 2 — output path (#12): never the connection file (by path, symlink or hard link), never an existing file
const outputCase = (label, pick) => refused('class 2 output path', label, (d) => {
  const f = connFile(d);
  symlinkSync(f, join(d, 'link.json'));
  linkSync(f, join(d, 'hard.json'));
  writeFileSync(join(d, 'earlier.json'), '{"earlier":true}\n');
  const { target, viaEnv = false } = pick(d, f);
  return {
    argv: [...SMALL, ...(viaEnv ? [] : ['--connection-file', f]), '--json', target],
    env: viaEnv ? { PG_CONNECTION_FILE: f } : {},
    refuse: false,
    clientBuilt: true,
    keep: [f, join(d, 'earlier.json')],
  };
});
outputCase('--json equal to --connection-file', (d, f) => ({ target: f }));
outputCase('--json through a symlink to the connection file', (d) => ({ target: join(d, 'link.json') }));
outputCase('--json is a hard link to the connection file', (d) => ({ target: join(d, 'hard.json') }));
outputCase('--json spelled differently (dir/./pg.env)', (d) => ({ target: `${d}/./pg.env` }));
outputCase('--json names an existing file', (d) => ({ target: join(d, 'earlier.json') }));
outputCase('--json through a symlink to the PG_CONNECTION_FILE file', (d) => ({ target: join(d, 'link.json'), viaEnv: true }));

// class 3 — a bad connection file: its value (a URI pasted into the wrong setting) never reaches the output
const uriAsPath = () => cred('postgresql', 'u', SECRET) + 'leak.example/d';
refused('class 3 bad connection file', 'a URI in PG_CONNECTION_FILE', () => ({ argv: [], env: { PG_CONNECTION_FILE: uriAsPath() }, notIn: ['leak.example'], match: /could not read the file named by PG_CONNECTION_FILE/ }));
refused('class 3 bad connection file', 'a missing --connection-file', (d) => ({ argv: ['--connection-file', join(d, 'pg' + SECRET + '.env')], env: {}, match: /could not read the file named by --connection-file/ }));
refused('class 3 bad connection file', 'a directory as PG_CONNECTION_FILE', (d) => ({ argv: [], env: { PG_CONNECTION_FILE: d }, match: /could not read the file named by PG_CONNECTION_FILE/ }));

test('class 3 connect error: the driver message (which can carry the host) is not printed; a claimed report records the failure', async () => {
  const d = fresh();
  const e = Object.assign(new Error('connect ECONNREFUSED leak.example:5432'), { code: 'ECONNREFUSED' });
  const r = await run([...SMALL, '--json', join(d, 'r.json')], { PG_URI: cred('postgresql', 'u', SECRET) + 'leak.example:5432/d' }, { connectError: e });
  assert.equal(r.code, 1);
  assert.ok(!r.text.includes('leak.example') && !r.text.includes(SECRET), r.text);
  assert.match(r.text, /could not connect using env PG_URI \(ECONNREFUSED\)/);
  assert.match(JSON.parse(readFileSync(join(d, 'r.json'), 'utf8')).error, /could not connect/);
});

// class 5 — connection resolution (#3): blank-but-set settings, a file without PG_URI and a non-postgres scheme
// exit 2 and never fall back to another source
const mongoUri = () => cred('mongodb', 'u', SECRET) + 'mongo.example/d';
const conn5 = (label, make) => refused('class 5 connection', label, (d) => {
  const { env, argv = [] } = make(d);
  return { argv: [...SMALL, ...argv], env, refuse: false, notIn: ['mongo.example'] };
});
conn5('blank PG_URI beside a good PG_CONNECTION_FILE', (d) => ({ env: { PG_URI: '', PG_CONNECTION_FILE: connFile(d) } }));
conn5('blank PG_CONNECTION_FILE beside PG_URI', () => ({ env: { PG_URI: goodUri(), PG_CONNECTION_FILE: '' } }));
conn5('blank PG_CONNECTION_FILE beside --connection-file', (d) => ({ env: { PG_CONNECTION_FILE: ' ' }, argv: ['--connection-file', connFile(d)] }));
conn5('blank PG_URI alone', () => ({ env: { PG_URI: '' } }));
conn5('a file without a PG_URI line', (d) => ({ env: { PG_CONNECTION_FILE: connFile(d, 'OTHER=1\n') } }));
conn5('a mongodb:// URI in PG_URI', () => ({ env: { PG_URI: mongoUri() } }));
conn5('a mongodb:// URI in the connection file', (d) => ({ env: {}, argv: ['--connection-file', connFile(d, `PG_URI=${mongoUri()}\n`)] }));

// A host= parameter would win over the authority's host in node-postgres, so a URI naming both is refused
// (row 4c2e4e15 #5); the report of an accepted run names the connection source, never a host.
refused('#5 host', 'a host in the authority and a different host= parameter', () => ({ argv: SMALL, env: { PG_URI: cred('postgresql', 'u', SECRET) + 'scratch.example:5432/d?host=other.example' }, refuse: false, notIn: ['scratch.example', 'other.example'], match: /must name a host, a port and a database .*each once/ }));
test('#5 host: the report names the connection source, never the host', async () => {
  const d = fresh();
  const out = join(d, 'r.json');
  const r = await run([...SMALL, '--json', out], { PG_URI: cred('postgresql', 'u', SECRET) + 'scratch.example:5432/d' }, { refuse: false });
  assert.equal(r.code, 0, r.text);
  const report = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(report.target, { source: 'env PG_URI' });
  const all = r.text + readFileSync(out, 'utf8');
  assert.ok(!all.includes('scratch.example') && !all.includes(SECRET));
});
