// Both PostgreSQL tools tell the user to create the same pg.env. This file feeds this tool's resolver and
// pgvector-filter-recall's (imported read-only from its own folder) the same PostgreSQL URIs, as PG_URI and as the
// PG_URI= line of a connection file, and expects the same verdict per row: accepted by both, or refused by both
// with the same message. No file, database or network is touched (the file read is injected).
import test from 'node:test';
import assert from 'node:assert/strict';
import { argvCarriesSecret as meterArgv, resolveUri } from '../src/connection.mjs';
import { argvCarriesSecret as recallArgv, resolvePgUri } from '../../pgvector-filter-recall/src/connection.mjs';

const USER = ['cross', 'user'].join('');
const PASS = ['cross', 'pass', 'word'].join('');
const cred = (scheme) => scheme + '://' + [USER, PASS].join(':') + '@';
const pg = cred('postgresql');

const ROWS = [
  ['valid', pg + 'localhost:5432/db', true],
  ['valid, postgres scheme', cred('postgres') + 'h:5432/db', true],
  ['valid, port as a parameter', pg + 'h/db?port=5433', true],
  ['valid, host as a parameter', 'postgresql:///db?host=%2Ftmp&port=5432', true],
  ['valid, socket directory as the host', pg + encodeURIComponent('/tmp/sock') + ':5432/db', true],
  ['valid, IPv6 host', pg + '[::1]:5432/db', true],
  ['valid, sslmode parameter', pg + 'h:5432/db?sslmode=verify-full', true],
  ['bare scheme', 'postgresql://', false],
  ['no host', 'postgresql:///db', false],
  ['no host after the credentials', pg + '/db', false],
  ['no host, host= param with credentials', pg + '/db?host=h&port=5432', false],
  ['no database', pg + 'h:5432', false],
  ['no database, trailing slash', pg + 'h:5432/', false],
  ['no port', pg + 'localhost/db', false],
  ['no port, socket host', pg + encodeURIComponent('/tmp/sock') + '/db', false],
  ['no port, host= param', 'postgresql:///db?host=%2Ftmp', false],
  ['empty host= param only', 'postgresql://:5432/db?host=', false],
  ['duplicate host', 'postgresql:///db?host=x&host=&port=5432', false],
  ['duplicate host over an authority host', pg + 'h:5432/db?host=x&host=y', false],
  ['duplicate port', pg + 'h:5432/db?port=5432&port=5433', false],
  ['duplicate dbname', pg + 'h:5432/db?dbname=a&dbname=b', false],
  ['duplicate database', pg + 'h:5432/db?database=a&database=b', false],
  ['port that does not parse', pg + 'h:bad/db', false],
  // one value per field across the authority AND the query: a single query override is refused
  ['host in the authority and the same host= param', pg + 'h:5432/db?host=h', false],
  ['host in the authority and a different host= param', pg + 'h:5432/db?host=other', false],
  ['port in the authority and a port= param', pg + 'h:5432/db?port=5433', false],
  ['port in the authority and the same port= param', pg + 'h:5432/db?port=5432', false],
  // the selected port must be a whole decimal 1-65535, in the query as in the authority
  ['port= param that is not a number', pg + 'h/db?port=abc', false],
  ['port= param with a sign', pg + 'h/db?port=+5432', false],
  ['port= param 0', pg + 'h/db?port=0', false],
  ['port= param 65536', pg + 'h/db?port=65536', false],
  ['port= param with a fraction', pg + 'h/db?port=5432.0', false],
  ['authority port 0', pg + 'h:0/db', false],
  ['valid, port= param 65535', pg + 'h/db?port=65535', true],
  // only host, port and sslmode pass on to the driver
  ['options= param', pg + 'h:5432/db?options=-c%20statement_timeout%3D0', false],
  ['statement_timeout= param', pg + 'h:5432/db?statement_timeout=0', false],
  ['sslrootcert= param', pg + 'h:5432/db?sslrootcert=x', false],
  ['a single dbname= param', pg + 'h:5432/db?dbname=other', false],
  // parameter names are checked as written: the driver re-encodes a URI with a space or a malformed `%` escape,
  // so an encoded name would be `port` / `host` to a decoding check but not to the driver (which then takes PGPORT)
  ['encoded port key next to a space in the path', pg + 'scratch.example/my db?p%6Frt=5432', false],
  ['encoded port key next to a malformed escape', pg + 'scratch.example/d%zz?p%6Frt=5432', false],
  ['encoded host key', 'postgresql:///d?%68%6Fst=h&port=5432', false],
  ['empty key', pg + 'h:5432/d?&sslmode=disable', false],
  // a tab or CR anywhere is refused before parsing: URL parsing strips them, but the driver re-encodes the original
  // string and keeps them inside a key (every control character here is internal, so the pg.env form keeps it too)
  ['tab inside the only port key, space in the database (the reported case)', pg + 'h/my db?por\tt=5432', false],
  ['tab inside a second key', pg + 'h:5432/my db?sslmode=disable&por\tt=5432', false],
  ['tab in the database', pg + 'h:5432/d\tb', false],
  ['carriage return in a value', pg + 'h:5432/d?sslmode=dis\rable', false],
  ['mongodb scheme', cred('mongodb') + 'h:27017/db', false],
  ['http scheme', 'http://h:5432/db', false],
  ['no scheme (a password pasted by mistake)', PASS, false],
];

const verdict = (fn) => { try { fn(); return { ok: true }; } catch (e) { return { ok: false, message: e.message }; } };

for (const [label, uri, ok] of ROWS) {
  test(`cross-tool pg.env: ${label} -> ${ok ? 'accepted' : 'refused'} by both, with the same message`, () => {
    for (const [how, env, readFile] of [
      ['PG_URI', { PG_URI: uri }, undefined],
      ['pg.env', { PG_CONNECTION_FILE: 'pg.env' }, () => `PG_URI=${uri}\n`],
    ]) {
      const meter = verdict(() => resolveUri('pgvector', { env, readFile }));
      const recall = verdict(() => resolvePgUri({ env, readFile }));
      assert.deepEqual(meter, recall, `${how}: search-settle-meter and pgvector-filter-recall disagree`);
      assert.equal(meter.ok, ok, `${how}: ${meter.message ?? 'accepted'}`);
      if (!ok) for (const s of [USER, PASS]) assert.ok(!meter.message.includes(s), `${how}: the message echoes the value`);
    }
  });
}

// A line feed can only arrive through PG_URI (a pg.env line ends at it), so this row has no file form.
test('cross-tool PG_URI: a tab, CR or line feed is refused by both with the same control-character message', () => {
  for (const uri of [pg + 'h:5432/d\nb', pg + 'h/my db?por\nt=5432', pg + 'h/my db?por\tt=5432', pg + 'h:5432/d?sslmode=dis\rable']) {
    const env = { PG_URI: uri };
    const meter = verdict(() => resolveUri('pgvector', { env }));
    const recall = verdict(() => resolvePgUri({ env }));
    assert.deepEqual(meter, recall, JSON.stringify(uri));
    assert.deepEqual(meter, { ok: false, message: 'the PG_URI from env PG_URI contains a tab, carriage return or line feed; remove it' });
  }
});

test('cross-tool pg.env: a file without a PG_URI= line is refused by both with the same message', () => {
  for (const text of ['# nothing here\n', 'PG_URI=\n', 'ATLAS_URI=mongodb://h\n']) {
    const env = { PG_CONNECTION_FILE: 'pg.env' };
    const meter = verdict(() => resolveUri('pgvector', { env, readFile: () => text }));
    const recall = verdict(() => resolvePgUri({ env, readFile: () => text }));
    assert.equal(meter.ok, false);
    assert.deepEqual(meter, recall, JSON.stringify(text));
  }
});

test('cross-tool argv: both tools refuse a postgres or mongodb connection string on the command line', () => {
  for (const argv of [['--x', pg + 'h:5432/db'], ['--uri=' + cred('mongodb') + 'h'], [cred('mongodb+srv') + 'c0.example/']]) {
    assert.equal(meterArgv(argv), true, argv.join(' '));
    assert.equal(recallArgv(argv), true, argv.join(' '));
  }
  assert.equal(meterArgv(['--connection-file', 'pg.env']), recallArgv(['--connection-file', 'pg.env']));
});
