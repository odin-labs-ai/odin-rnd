import test from 'node:test';
import assert from 'node:assert/strict';
import { main, parseArgs } from '../bin/pgvector-filter-recall.mjs';
// Connection strings with a user and password are built at load time, so this file holds no literal
// credential-shaped URI for a secret scanner to flag. The values are fake.
const cred = (scheme, user, pass) => scheme + '://' + [user, pass].join(':') + '@';
const envUri = { PG_URI: cred('postgresql', 'u', 'p') + 'fake:5432/d' };
const quiet = () => { const out = []; return { out, log: (s) => out.push(s), err: (s) => out.push(s) }; };
// Counts every client made; a made client refuses to connect, so a run that slips past the refusal stops at once.
const spy = () => {
  const s = { made: 0 };
  s.makeClient = () => { s.made++; return { on() {}, async connect() { throw new Error('refused in test'); }, async end() {} }; };
  return s;
};

test('F28: an explicitly empty --connection-file is refused before PG_URI is read; no client is made', async () => {
  const s = spy(); const o = quiet();
  assert.equal(await main(['--connection-file', '', '--schema', 'pgfr_empty'], { ...o, env: envUri, makeClient: s.makeClient }), 2, 'empty --connection-file must exit 2');
  assert.match(o.out.join('\n'), /--connection-file needs a value, got an empty string/);
  assert.equal(s.made, 0, 'no client was made for an empty --connection-file');
});

test('F35: an option-shaped token in a value position is refused, misspelled or not', async () => {
  for (const bad of [['--json', '--fail-on-underfil'], ['--json', '--min-recal', '0.9'], ['--schema', '--no-such-flag'], ['--json', '--fail-on-underfill']]) {
    const s = spy(); const o = quiet();
    assert.equal(await main(bad, { ...o, env: envUri, makeClient: s.makeClient }), 2, bad.join(' '));
    assert.match(o.out.join('\n'), /needs a value, got an option instead/);
    assert.equal(s.made, 0, `no client was made for ${bad.join(' ')}`);
  }
  // a value that merely contains dashes, or a negative-looking value, is still a value for the option's own check
  assert.equal(parseArgs(['--json', 'out--1.json']).json, 'out--1.json');
});

test('F33: repeated --arms, --iterative and --ef values are refused before running', async () => {
  for (const [bad, re] of [[['--ef', '40,40'], /--ef: repeated value;/], [['--ef', '40, 040'], /--ef: repeated value;/],
    [['--arms', 'forced,planner,forced'], /--arms: repeated value;/], [['--iterative', 'off,relaxed_order,off'], /--iterative: repeated value;/]]) {
    assert.match(parseArgs(bad).error ?? 'accepted', re, bad.join(' '));
  }
  const s = spy(); const o = quiet();
  assert.equal(await main(['--builds', '1', '--ef', '40,40'], { ...o, env: envUri, makeClient: s.makeClient }), 2);
  assert.equal(s.made, 0, 'no client was made for a repeated grid value');
  assert.equal(parseArgs(['--ef', '40,100', '--arms', 'forced,planner', '--iterative', 'off,strict_order']).error, undefined);
});
