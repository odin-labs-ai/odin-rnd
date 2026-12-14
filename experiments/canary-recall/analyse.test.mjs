import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLASSES, checkPins, classify, markdownTable, measureRecall, noSecret, selfValidate, sha256Hex } from './analyse.mjs';
import { PATTERNS } from '../../scripts/leak-gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

test('CLASSES is exactly the leak gate\'s own PATTERNS classes, in its order', () => {
  assert.deepEqual(CLASSES, PATTERNS.map(([kind]) => kind));
});

test('noSecret() carries no term or canary: it can never produce a hash-based hit', () => {
  const s = noSecret();
  assert.equal(s.kinds.size, 0);
  assert.equal(s.heads.size, 0);
});

test('checkPins hashes the live bytes for all three pinned files, never echoing a sidecar', () => {
  const preregText = '{"a":1}';
  const canariesBytes = Buffer.from('{"b":2}');
  const analyseBytes = Buffer.from('export const x = 1;\n');
  const ok = { preregText, pinnedPreregHash: sha256Hex(preregText), analyseBytes, pinnedAnalyseHash: sha256Hex(analyseBytes), canariesBytes, pinnedCanariesHash: sha256Hex(canariesBytes), preregCanariesHash: sha256Hex(canariesBytes) };
  assert.deepEqual(checkPins(ok), []);
  assert.equal(checkPins({ ...ok, preregText: '{"a":2}' }).length, 1);
  assert.equal(checkPins({ ...ok, canariesBytes: Buffer.from('{"b":3}') }).length, 2, 'a canary edit breaks both its own sidecar pin and the preregistration cross-reference');
});

test('selfValidate passes on the real committed canaries.json', () => {
  const doc = JSON.parse(readFileSync(join(HERE, 'canaries.json'), 'utf8'));
  assert.deepEqual(selfValidate(doc), []);
});

test('selfValidate catches a value that no longer matches its own class\'s pattern', () => {
  const doc = { classes: { 'home-path': [{ id: 'home-path-001', class: 'home-path', value: 'not a path at all', line: 'not a path at all' }] } };
  const problems = selfValidate(doc);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not match its own class/);
});

test('selfValidate catches a value that matches a DIFFERENT class\'s pattern (an ambiguous canary)', () => {
  const doc = { classes: { 'home-path': [{ id: 'x', class: 'home-path', value: '/Users/example and also 127.0.0.1', line: '/Users/example and also 127.0.0.1' }] } };
  const problems = selfValidate(doc);
  assert.ok(problems.some(p => /also matches loopback/.test(p)));
});

test('selfValidate catches a multi-line `line` (breaks the line-indexed recall mapping)', () => {
  const doc = { classes: { 'home-path': [{ id: 'x', class: 'home-path', value: '/Users/example', line: '/Users/example\nsecond line' }] } };
  assert.ok(selfValidate(doc).some(p => /not single-line/.test(p)));
});

test('classify: SOUND needs full recall AND zero false positives; either shortfall is GAPPED', () => {
  assert.equal(classify(1, 0), 'SOUND');
  assert.equal(classify(0.99, 0), 'GAPPED');
  assert.equal(classify(1, 1), 'GAPPED');
  assert.equal(classify(0, 5), 'GAPPED');
});

test('markdownTable lists every class exactly once, in CLASSES order', () => {
  const perClass = {};
  for (const cls of CLASSES) perClass[cls] = { caught: 1, planted: 1, recall: 1, falsePositives: 0, verdict: 'SOUND' };
  const table = markdownTable({ perClass });
  const rows = table.split('\n').slice(2); // drop header + separator
  assert.equal(rows.length, CLASSES.length);
  CLASSES.forEach((cls, i) => assert.match(rows[i], new RegExp(`^\\| ${cls} \\|`)));
});

test('measureRecall: a canary that is actually planted is caught; one that is not, is not -- and never leaks into another class\'s count', () => {
  const doc = { classes: { loopback: [{ id: 'loopback-001', class: 'loopback', value: '127.0.0.1', line: 'fictional-canary-001: 127.0.0.1' }, { id: 'loopback-002', class: 'loopback', value: 'localhost:9999', line: 'fictional-canary-002: nothing to see here' }] } };
  const result = measureRecall(doc);
  assert.equal(result.loopback.planted, 2);
  assert.equal(result.loopback.caught, 1, 'only the first line actually carries a loopback pattern');
  assert.equal(result.loopback.recall, 0.5);
  assert.deepEqual(result.loopback.crossClassHits, []);
});

test('measureRecall leaves no temporary directory behind', () => {
  // A crude but real check: snapshot the OS temp dir's exp-027- entries before and after.
  const before = listExpTempDirs();
  measureRecall({ classes: { jwt: [{ id: 'jwt-001', class: 'jwt', value: 'x', line: 'x' }] } });
  const after = listExpTempDirs();
  assert.deepEqual(after, before);
});

function listExpTempDirs() {
  try { return readdirSync(tmpdir()).filter(n => n.startsWith('exp-027-')).sort(); } catch { return []; }
}

// A full `node analyse.mjs --check` run (measureFalsePositives scanning this whole ~300MB tracked tree, including
// two large tarballs) takes several minutes -- far more than this shared, no-install `experiment-tests` CI job's
// 7-minute budget for EVERY experiment's test file combined. That real, full run is exercised instead by its own
// dedicated workflow (.github/workflows/exp-027-canary-recall.yml), which runs as its own PR check with its own
// timeout, not nested inside this fast unit-test file. This file deliberately stops at the pure-function level.
