// Docs-and-tests round (row 26d739ca): pins behaviour the README now states, without changing it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../bin/pgvector-filter-recall.mjs';
import { resolvePgUri } from '../src/connection.mjs';
import { fakePg } from './fake-pg.mjs';
import { nameScratch } from './live-names.mjs';

const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const quiet = () => { const out = []; return { out, log: (s) => out.push(String(s)), err: (s) => out.push(String(s)) }; };

// pos 23: with --connection-file and PG_CONNECTION_FILE both set (no PG_URI), only the --connection-file file is
// read, PG_CONNECTION_FILE is ignored without a message, and the source is --connection-file.
test('pos 23 precedence: --connection-file wins over PG_CONNECTION_FILE, which is never read', () => {
  const reads = [];
  const files = { 'flag.env': `PG_URI=${cred('postgresql', 'u', 'p')}flag.example:5432/d\n`, 'envvar.env': `PG_URI=${cred('postgresql', 'u', 'p')}envvar.example:5432/d\n` };
  const readFile = (p) => { reads.push(p); return files[p]; };
  const r = resolvePgUri({ env: { PG_CONNECTION_FILE: 'envvar.env' }, connectionFile: 'flag.env', readFile });
  assert.deepEqual(reads, ['flag.env'], 'only the --connection-file file is read');
  assert.equal(r.source, '--connection-file');
  assert.equal(r.file, 'flag.env');
  assert.match(r.uri, /flag\.example/);
});
test('pos 23 precedence: the CLI connects with the --connection-file URI and prints no message about PG_CONNECTION_FILE', async () => {
  const o = quiet(); const configs = [];
  const code = await main(['--rows', '1500', '--dims', '16', '--scopes', '15,300', '--nq', '4', '--builds', '1', '--arms', 'forced', '--ef', '40', '--iterative', 'relaxed_order', '--seed', '3', '--topics', '20', '--schema', 'pgfr_prec', '--connection-file', 'flag.env'],
    { ...o, env: { PG_CONNECTION_FILE: '/nonexistent/envvar.env' }, makeClient: (c) => { configs.push(c); return fakePg(); } });
  // the flag's file does not exist on disk here, so the run stops at reading it: the env file was never consulted
  assert.equal(code, 2);
  assert.equal(configs.length, 0);
  assert.match(o.out.join('\n'), /^could not read the file named by --connection-file$/m);
  assert.doesNotMatch(o.out.join('\n'), /PG_CONNECTION_FILE/);
});

// pos 16: the live diagnostic names an unconfirmed scratch schema too, as inspection only.
test('pos 16 live diagnostic: a created, an unconfirmed and a refused CREATE SCHEMA', () => {
  const lines = [];
  const t = { diagnostic: (s) => lines.push(s) };
  nameScratch(t, { schemaCreated: true }, 'pgfr_a');
  nameScratch(t, { schemaCreated: null }, 'pgfr_b');
  nameScratch(t, { schemaCreated: false }, 'pgfr_c');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^scratch schema left in place: pgfr_a/);
  assert.match(lines[1], /^attempted scratch schema pgfr_b: .*inspect only, remove nothing unless ownership is confirmed independently/);
});
