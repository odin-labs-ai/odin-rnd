// Catalogue and vendoring tests: the catalogue lists exactly the checks the vendored task modules run, every
// known-red name is a defect of the reference fixture, the vendored files are byte-identical to their upstream source
// (vendor/MANIFEST.json), and error sanitising never passes held-out text through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CATALOGUE, findCheck, TASK_IDS } from '../catalogue.mjs';
import { parseRunArgs, sanitizeError, Misuse } from '../checks.mjs';
import { REF_SERVER, ROOT } from './reference-fixture.mjs';

test('catalogue check ids equal the vendored task modules\' check lists, in order, and are unique', async () => {
  const seen = new Set();
  for (const task of Object.values(TASK_IDS)) {
    const dir = join(ROOT, 'vendor', 'tasks', task);
    const hard = (await import(pathToFileURL(join(dir, 'accept.hard.mjs')).href)).makeHardTask({ contract: 'v2' }).checks;
    const probe = (await import(pathToFileURL(join(dir, 'probe.mjs')).href)).makeProbeTask().checks;
    assert.deepEqual(CATALOGUE[task].hard.map(c => c.id), hard, `${task} hard`);
    assert.deepEqual(CATALOGUE[task].probe.map(c => c.id), probe, `${task} probe`);
    for (const id of [...hard, ...probe]) { assert.ok(!seen.has(id), `duplicate id ${id}`); seen.add(id); assert.ok(findCheck(id)); }
  }
  assert.equal(seen.size, 19);
});

test('every known-red name is a DEFECTS key of the reference fixture; every entry has symptom, failure and pattern', () => {
  const src = readFileSync(REF_SERVER, 'utf8');
  const block = src.slice(src.indexOf('export const DEFECTS = {'), src.indexOf('\n};', src.indexOf('export const DEFECTS = {')));
  const defects = new Set([...block.matchAll(/^\s{2}([a-z]+):/gm)].map(m => m[1]));
  assert.ok(defects.size > 20);
  for (const suites of Object.values(CATALOGUE)) for (const list of Object.values(suites)) for (const c of list) {
    assert.ok(c.knownRed.length > 0, c.id);
    for (const d of c.knownRed) assert.ok(defects.has(d), `${c.id}: ${d} is not a reference defect`);
    for (const k of ['symptom', 'catches', 'passes']) assert.ok(typeof c[k] === 'string' && c[k].length >= 10, `${c.id}.${k}`);
  }
});

test('no symptom quotes an answer: no rank list, no ids, no held-out dates', () => {
  for (const suites of Object.values(CATALOGUE)) for (const list of Object.values(suites)) for (const c of list) {
    assert.doesNotMatch(c.symptom, /\bwant\b|\d, \d, \d|20[0-9]{2}-\d{2}|cv-|prb-/, c.id);
  }
});

test('vendored files are byte-identical to their upstream source (header stripped), per vendor/MANIFEST.json', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'vendor', 'MANIFEST.json'), 'utf8'));
  assert.ok(manifest.files.length >= 18);
  for (const f of manifest.files) {
    const text = readFileSync(join(ROOT, f.path), 'utf8');
    const body = text.split('\n').slice(f.headerLines).join('\n');
    assert.equal(createHash('sha256').update(body).digest('hex'), f.sha256, f.path);
  }
});

test('sanitizeError keeps method, first path segment and status; drops query, ids and response body', () => {
  const s = sanitizeError('GET /users/u-1-abcd1234/top-conversations?from=2033-05-01&n=5 -> 500 {"error":"boom cv-q"}');
  assert.match(s, /^GET \/users\/\.\.\. answered 500/);
  assert.doesNotMatch(s, /2033|cv-q|abcd1234|boom/);
  assert.match(sanitizeError('The operation was aborted due to timeout'), /timed out/);
  assert.match(sanitizeError('fetch failed'), /stopped answering/);
  assert.doesNotMatch(sanitizeError('expected [{"conversationId":"cv-q"}]'), /cv-q/);
});

test('parseRunArgs: defaults, aliases, and the local-only default', () => {
  const o = parseRunArgs({ appUrl: 'http://127.0.0.1:8080/', task: 't01', suite: 'hard' });
  assert.deepEqual(o, { appUrl: 'http://127.0.0.1:8080', task: 't01-agent-memory', suite: 'hard', settleMs: 27000, reqTimeoutMs: 30000 });
  assert.equal(parseRunArgs({ appUrl: 'http://localhost:1', task: 't06-tenant-notes', suite: 'probe' }).task, 't06-tenant-notes');
  assert.throws(() => parseRunArgs({ appUrl: 'http://staging.example', task: 't01', suite: 'probe' }), Misuse);
  assert.equal(parseRunArgs({ appUrl: 'http://staging.example', task: 't01', suite: 'probe', allowNonLocal: true }).appUrl, 'http://staging.example');
  assert.throws(() => parseRunArgs({ appUrl: 'http://127.0.0.1:1', task: 't01', suite: 'probe', reqTimeoutMs: 10 }), Misuse);
});

