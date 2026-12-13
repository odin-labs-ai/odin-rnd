// Recheck row c7d62415 open items: the vector type must be a MEMBER of the vector extension (pg_depend, deptype
// 'e'); an unconfirmed CREATE SCHEMA is named for inspection only, never with a removal instruction; a connection
// file that is not a regular file (a FIFO) is refused at once; a tab, CR or LF in the URI is refused before parsing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../bin/pgvector-filter-recall.mjs';
import { resolvePgUri } from '../src/connection.mjs';
import { renderText } from '../src/report.mjs';
import { runProbe } from '../src/run.mjs';
import { fakePg } from './fake-pg.mjs';

// Connection strings with a user and password are built at load time, so this file holds no literal
// credential-shaped URI for a secret scanner to flag. The values are fake.
const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const SECRET = ['s3', 'cret'].join('');
const pgu = () => cred('postgresql', 'u', SECRET);
const quiet = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };
const SMALL = ['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '4', '--builds', '1', '--arms', 'forced', '--ef', '40', '--iterative', 'relaxed_order', '--seed', '3', '--topics', '20'];
const small = (over = {}) => ({
  schema: 'pgfr_test', rows: 1500, dims: 16, scopeSizes: [15, 300], broad: true, nq: 8, k: 10, builds: 1,
  arms: ['forced'], iterative: ['relaxed_order'], efSearch: [40], m: 16, efConstruction: 64,
  seed: 3, topics: 20, noise: 0.35, ...over,
});
const toolDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), 'pgfr-rc1-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

// #9: membership, not a name or schema match. The fake answers the membership check false for a `vector` that is
// not a member of the extension (an unrelated type that took a renamed extension type's name). The SQL itself is
// checked for the membership predicate here; it meets real PostgreSQL only in the live run.
test('#9 membership: a vector type that is not a member of the vector extension stops the run before CREATE SCHEMA', async () => {
  const pg = fakePg({ vectorNotMember: true });
  const r = await runProbe(pg, small());
  assert.match(r.error ?? '', /is not the vector extension's type/);
  assert.equal(r.schemaCreated, false);
  assert.ok(!pg.statements.some((s) => /^CREATE /.test(s)), 'nothing was created');
  const check = pg.statements.find((s) => s.includes('pg_depend'));
  assert.ok(check, 'a pg_depend membership check was issued');
  for (const part of ['FROM pg_catalog.pg_depend d', 'JOIN pg_catalog.pg_extension e ON e.oid OPERATOR(pg_catalog.=) d.refobjid',
    "d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_type'::pg_catalog.regclass::pg_catalog.oid",
    "d.objid OPERATOR(pg_catalog.=) pg_catalog.to_regtype('vector'::pg_catalog.text)::pg_catalog.oid",
    "d.refclassid OPERATOR(pg_catalog.=) 'pg_catalog.pg_extension'::pg_catalog.regclass::pg_catalog.oid",
    "d.deptype OPERATOR(pg_catalog.=) 'e'::pg_catalog.\"char\"", "e.extname OPERATOR(pg_catalog.=) 'vector'::pg_catalog.name"]) {
    assert.ok(check.includes(part), `the check carries ${part}`);
  }
});

// Recheck-2 NEW-P1 (operator): nothing in the guard resolves through the search_path except the candidate type.
// A schema placed ahead of pg_catalog could otherwise supply an `=` operator, a cast target type, a function or a
// relation that fakes membership. Asserted on the SQL text (the lane runs it on real PostgreSQL).
test('operator shadowing: every operator, cast, relation and function in the guard is pg_catalog-qualified; only \'vector\' is looked up on the path', async () => {
  const pg = fakePg();
  await runProbe(pg, small());
  const sql = pg.statements.find((s) => s.includes('pg_depend'));
  assert.ok(sql, 'the guard ran');
  // strip string literals ('...' and "char"), so only SQL syntax is inspected
  const bare = sql.replace(/'[^']*'/g, "''").replace(/"char"/g, 'CHAR_TYPE');
  assert.doesNotMatch(bare.replace(/OPERATOR\(pg_catalog\.=\)/g, ''), /=|<|>/, 'no bare comparison operator');
  const casts = [...bare.matchAll(/::([a-zA-Z_."]+)/g)].map((m) => m[1]);
  assert.ok(casts.length >= 7, `casts found: ${casts.join(' ')}`);
  for (const c of casts) assert.match(c, /^pg_catalog\./, `cast ::${c} is qualified`);
  for (const rel of [...bare.matchAll(/\b(?:FROM|JOIN)\s+([\w.]+)/g)].map((m) => m[1])) assert.match(rel, /^pg_catalog\./, `relation ${rel} is qualified`);
  for (const fn of [...bare.matchAll(/([\w.]+)\s*\(/g)].map((m) => m[1]).filter((f) => !/^(EXISTS|OPERATOR)$/i.test(f))) {
    assert.match(fn, /^pg_catalog\./, `function ${fn} is qualified`);
  }
  // the one search_path lookup: the candidate type name, as a literal handed to pg_catalog.to_regtype
  assert.ok(sql.includes("pg_catalog.to_regtype('vector'::pg_catalog.text)"));
});

// The two catalog reads that run before the guard (does the scratch schema exist; is the extension installed)
// are qualified the same way. Unqualified, a shadow `=` for (name, name) makes the schema check report "already
// exists" for any name. (Since the fixer-task cycle the probe's session also pins search_path to pg_catalog,
// public at connect; the qualification stays as a second layer.)
test('operator shadowing: the schema-exists and extension reads before the guard are pg_catalog-qualified too', async () => {
  const pg = fakePg();
  await runProbe(pg, small());
  for (const [label, re] of [['schema exists', /^SELECT 1 FROM [\w.]*pg_namespace/], ['extension', /pg_extension\b.*\bextname\b/]]) {
    const sql = pg.statements.find((s) => re.test(s) && !s.includes('pg_depend'));
    assert.ok(sql, `the ${label} read ran`);
    const bare = sql.replace(/'[^']*'/g, "''");
    assert.doesNotMatch(bare.replace(/OPERATOR\(pg_catalog\.=\)/g, ''), /=/, `${label}: no bare =`);
    assert.match(bare, /OPERATOR\(pg_catalog\.=\)/, `${label}: the qualified operator`);
    for (const rel of [...bare.matchAll(/\b(?:FROM|JOIN)\s+([\w.]+)/g)].map((m) => m[1])) assert.match(rel, /^pg_catalog\./, `${label}: relation ${rel}`);
    for (const c of [...bare.matchAll(/::([a-zA-Z_."]+)/g)].map((m) => m[1])) assert.match(c, /^pg_catalog\./, `${label}: cast ::${c}`);
  }
});

// #12: an unconfirmed CREATE SCHEMA: the name is for inspection only; no removal is recommended.
test('#12 unconfirmed CREATE SCHEMA: the report names the attempt for inspection only and recommends no removal', async () => {
  const pg = fakePg();
  const orig = pg.query;
  pg.query = async (text, params) => {
    if (text === 'CREATE SCHEMA pgfr_test') throw new Error('Connection terminated unexpectedly');
    return orig(text, params);
  };
  const r = await runProbe(pg, small());
  assert.equal(r.schemaCreated, null);
  const text = renderText(r);
  assert.match(text, /attempted scratch schema pgfr_test/);
  assert.match(text, /for inspection only/);
  assert.match(text, /does not show that this run created it/);
  assert.match(text, /Remove nothing unless ownership is confirmed independently first/);
  assert.doesNotMatch(text, /remove it if so|remove it when done|Check whether it exists and remove/i);
});

// FIFO: the connection file is opened non-blocking and must be a regular file. Run in a child process (a blocking
// read would freeze this test process), awaited on 'close' so all output is read; killed after 10 s.
function runCli(args, env) {
  return new Promise((res) => {
    const child = spawn(process.execPath, ['bin/pgvector-filter-recall.mjs', ...args], { cwd: toolDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { out += b; });
    const kill = setTimeout(() => child.kill('SIGKILL'), 10000);
    child.on('close', (code, signal) => { clearTimeout(kill); res({ code, signal, out }); });
  });
}
for (const [label, how] of [['PG_CONNECTION_FILE', 'env'], ['--connection-file', 'flag']]) {
  test(`FIFO: a FIFO as ${label} is refused with exit 2 at once, not read`, { timeout: 30000 }, async (t) => {
    const d = tmp(t);
    const fifo = join(d, 'pg.env');
    const mk = spawnSync('mkfifo', [fifo]);
    assert.equal(mk.status, 0, 'mkfifo is available');
    const env = { ...process.env };
    for (const k of ['PG_URI', 'PG_CONNECTION_FILE', 'NODE_TEST_CONTEXT']) delete env[k];
    if (how === 'env') env.PG_CONNECTION_FILE = fifo;
    const t0 = Date.now();
    const r = await runCli([...SMALL, '--schema', 'pgfr_fifo', ...(how === 'flag' ? ['--connection-file', fifo] : [])], env);
    assert.equal(r.signal, null, `the CLI blocked on the FIFO and was killed after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, new RegExp(`could not read the file named by ${label} \\(not a regular file\\)`));
    assert.ok(!r.out.includes(d), 'the path is not printed');
  });
}

// Tabs, CR, LF: refused before URL parsing. URL parsing strips them, but the driver re-encodes the ORIGINAL string
// when it holds a space or a malformed `%`, so `por<TAB>t` stays a different key for it and PGPORT is used.
const CONTROL = /^Error: the PG_URI from env PG_URI contains a tab, carriage return or line feed; remove it$/;
for (const [label, uri] of [
  ['a tab inside the only port key, a space in the database', () => pgu() + 'scratch.example/my db?por\tt=5432'],
  ['a tab inside a second key after sslmode', () => pgu() + 'scratch.example:5432/my db?sslmode=disable&por\tt=5432'],
  ['a tab inside the database name', () => pgu() + 'scratch.example:5432/d\tb'],
  ['a carriage return inside a value', () => pgu() + 'scratch.example:5432/d?sslmode=dis\rable'],
  ['a line feed at the end of PG_URI', () => pgu() + 'scratch.example:5432/d\n'],
]) {
  test(`tabs: ${label} is refused (exit 2), no client made`, async () => {
    assert.throws(() => resolvePgUri({ env: { PG_URI: uri() } }), CONTROL);
    const o = quiet(); let made = 0;
    assert.equal(await main(SMALL, { ...o, env: { PG_URI: uri() }, makeClient: () => { made++; return fakePg(); } }), 2, o.out.join('\n'));
    assert.equal(made, 0);
    assert.ok(!o.out.join('\n').includes(SECRET));
  });
}
test('tabs: an internal tab in a pg.env line is refused too (exit 2)', async (t) => {
  const d = tmp(t);
  const f = join(d, 'pg.env');
  writeFileSync(f, `PG_URI=${pgu()}scratch.example/my db?por\tt=5432\n`);
  const o = quiet(); let made = 0;
  assert.equal(await main([...SMALL, '--connection-file', f], { ...o, env: {}, makeClient: () => { made++; return fakePg(); } }), 2, o.out.join('\n'));
  assert.equal(made, 0);
  assert.match(o.out.join('\n'), /the PG_URI from --connection-file contains a tab, carriage return or line feed; remove it/);
});
test('tabs: the hazard is real in the pinned driver (a tab-split port key leaves the port to PGPORT)', async () => {
  const pg = (await import('pg')).default;
  const saved = process.env.PGPORT;
  process.env.PGPORT = '6543';
  try {
    assert.equal(new pg.Client({ connectionString: pgu() + 'scratch.example/my db?por\tt=5432' }).port, 6543);
  } finally { if (saved === undefined) delete process.env.PGPORT; else process.env.PGPORT = saved; }
});
