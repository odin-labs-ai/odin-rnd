// Catalogue and vendoring tests: the catalogue lists exactly the checks the vendored task modules run, every
// known-red name is a defect of the reference fixture, the exercised pairings agree with the catalogue, the vendored
// files match vendor/MANIFEST.json (manifest consistency: the experiment is not published, so this cannot prove
// anything about it), error sanitising never passes held-out text through, and the argument guards hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CATALOGUE, EXERCISED_PAIRINGS, expectedRed, findCheck, resolveTask, TASK_IDS } from '../catalogue.mjs';
import { listChecks, parseRunArgs, sanitizeError, Misuse } from '../checks.mjs';
import { REF_SERVER, ROOT } from '../fixtures/reference-fixture.mjs';

const allEntries = () => Object.values(CATALOGUE).flatMap(suites => Object.values(suites).flat());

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

test('every known-red name is a DEFECTS key of the reference fixture; no restart-only defect is listed; exercised pairings match the catalogue', () => {
  const src = readFileSync(REF_SERVER, 'utf8');
  const block = src.slice(src.indexOf('export const DEFECTS = {'), src.indexOf('\n};', src.indexOf('export const DEFECTS = {')));
  const defects = new Set([...block.matchAll(/^\s{2}([a-z]+):/gm)].map(m => m[1]));
  assert.ok(defects.size > 20);
  for (const c of allEntries()) {
    assert.ok(c.knownRed.length > 0, c.id);
    for (const d of c.knownRed) assert.ok(defects.has(d), `${c.id}: ${d} is not a reference defect`);
    // This server never restarts the app: a defect that only shows after a restart cannot turn a check red here.
    for (const d of ['deletevolatile', 'memory']) assert.ok(!c.knownRed.includes(d), `${c.id} lists restart-only defect ${d}`);
    for (const k of ['symptom', 'catches', 'passes']) assert.ok(typeof c[k] === 'string' && c[k].length >= 10, `${c.id}.${k}`);
  }
  assert.match(findCheck('delete-recall').notes, /deletevolatile/);
  assert.match(findCheck('delete-then-recall').notes, /deletevolatile/);
  // Each pairing the tests or demo run must be exactly what the catalogue predicts (demo.mjs checks the red ids against it).
  for (const p of EXERCISED_PAIRINGS) assert.deepEqual(expectedRed(p.task, p.suite, p.defect).sort(), [...p.red].sort(), JSON.stringify(p));
});

// A symptom may describe the input and the mistake, never the answer: no rank list, ids, held-out dates, or how many
// results a correct answer holds (as a digit next to a result word, or as a number word).
const ANSWER = /\bwant\b|\d, \d, \d|20[0-9]{2}-\d{2}|cv-|prb-|\bexactly\b|\b(fewer|more|less) than\b|\b\d+ (best|tagged|results?|notes|match)|\(\d+ tagged|\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b/i;
test('no symptom quotes an answer: no rank list, ids, held-out dates or expected result counts (digits or number words)', () => {
  for (const c of allEntries()) assert.doesNotMatch(c.symptom, ANSWER, c.id);
  for (const t of listChecks()) for (const list of Object.values(t.suites)) for (const c of list) assert.doesNotMatch(c.redMeans, ANSWER, c.id);
  // The pattern catches the shapes that leaked before (the pre-fix tagged-search symptom and a number-word variant).
  assert.match('A tagged search (k=5, 400 notes, 5 tagged) returned untagged or other tenants\' notes, fewer than 5, or the wrong first note.', ANSWER);
  assert.match('exactly ten notes match the tag', ANSWER);
  assert.match('returning fewer than ten fails', ANSWER);
});

test('vendored files match vendor/MANIFEST.json (manifest consistency; adapted files say so and keep their upstream digest)', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'vendor', 'MANIFEST.json'), 'utf8'));
  assert.equal(manifest.files.length, 18);
  // The manifest names each copied file exactly once: every file under vendor/ (but the manifest), every contract and
  // the reference app. A duplicate row in place of another keeps the count and would leave the other file unchecked.
  const paths = manifest.files.map(f => f.path);
  assert.equal(new Set(paths).size, paths.length, 'a manifest path is listed twice');
  const onDisk = [
    ...readdirSync(join(ROOT, 'vendor'), { recursive: true }).map(p => `vendor/${p.split(sep).join('/')}`)
      .filter(p => p !== 'vendor/MANIFEST.json' && statSync(join(ROOT, p)).isFile()),
    ...readdirSync(join(ROOT, 'contracts')).map(p => `contracts/${p}`),
    'fixtures/reference-server.mjs',
  ];
  assert.deepEqual([...paths].sort(), onDisk.sort(), 'the manifest paths are not the copied file set');
  assert.match(manifest.about, /manifest consistency/);
  for (const f of manifest.files) {
    const text = readFileSync(join(ROOT, f.path), 'utf8');
    const lines = text.split('\n');
    const header = lines.slice(0, f.headerLines).join('\n');
    const body = lines.slice(f.headerLines).join('\n');
    assert.equal(createHash('sha256').update(body).digest('hex'), f.sha256, f.path);
    assert.match(f.upstreamSha256, /^[0-9a-f]{64}$/, f.path);
    assert.ok(header.includes(f.source), `${f.path}: header names ${f.source}`);
    assert.match(header, /\(not yet published\)/, f.path);
    if (f.changes) {
      assert.notEqual(f.upstreamSha256, f.sha256, f.path);
      assert.match(header, /[Aa]dapted from .*with the fixes listed in vendor\/MANIFEST\.json/s, f.path);
      assert.doesNotMatch(header, /unchanged/i, f.path);
    } else {
      assert.equal(f.upstreamSha256, f.sha256, f.path);
      assert.match(header, /Vendored unchanged/, f.path);
    }
  }
});

test('sanitizeError keeps method, first path segment and status; drops query, ids and response body; names a redirect', () => {
  const s = sanitizeError('GET /users/u-1-abcd1234/top-conversations?from=2033-05-01&n=5 -> 500 {"error":"boom cv-q"}');
  assert.match(s, /^GET \/users\/\.\.\. answered 500/);
  assert.doesNotMatch(s, /2033|cv-q|abcd1234|boom/);
  assert.match(sanitizeError('The operation was aborted due to timeout'), /timed out/);
  assert.match(sanitizeError('fetch failed'), /stopped answering/);
  assert.match(sanitizeError('fetch failed unexpected redirect'), /redirect/);
  assert.doesNotMatch(sanitizeError('expected [{"conversationId":"cv-q"}]'), /cv-q/);
});

test('parseRunArgs: defaults, own aliases only, loopback only (no allowNonLocal), no query, fragment or credentials', () => {
  const o = parseRunArgs({ appUrl: 'http://127.0.0.1:8080/', task: 't01', suite: 'hard' });
  assert.deepEqual(o, { appUrl: 'http://127.0.0.1:8080', task: 't01-agent-memory', suite: 'hard', settleMs: 27000, reqTimeoutMs: 30000 });
  assert.equal(parseRunArgs({ appUrl: 'http://127.0.0.1:1', task: 't06-tenant-notes', suite: 'probe' }).task, 't06-tenant-notes');
  assert.equal(parseRunArgs({ appUrl: 'http://[::1]:1', task: 't07', suite: 'probe' }).appUrl, 'http://[::1]:1');
  assert.throws(() => parseRunArgs({ appUrl: 'http://staging.example', task: 't01', suite: 'probe' }), /not this machine/);
  // The caller can no longer widen the target: allowNonLocal is an unknown argument.
  assert.throws(() => parseRunArgs({ appUrl: 'http://staging.example', task: 't01', suite: 'probe', allowNonLocal: true }), /unknown argument allowNonLocal/);
  // A query or fragment would swallow the appended endpoint path (`/health` would become part of the fragment).
  for (const appUrl of ['http://127.0.0.1:8080/#x', 'http://127.0.0.1:8080/?a=1', 'http://127.0.0.1:8080?', 'http://127.0.0.1:8080#']) {
    assert.throws(() => parseRunArgs({ appUrl, task: 't01', suite: 'probe' }), /without a query/, appUrl);
  }
  assert.throws(() => parseRunArgs({ appUrl: 'http://' + ['u', 'p'].join(':') + '@127.0.0.1:1', task: 't01', suite: 'probe' }), /credentials/);
  assert.throws(() => parseRunArgs({ appUrl: 'http://127.0.0.1:1', task: 't01', suite: 'probe', reqTimeoutMs: 10 }), Misuse);
  // Inherited names are not aliases: they are misuse, not an internal error.
  for (const task of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    assert.equal(resolveTask(task), null, task);
    assert.throws(() => parseRunArgs({ appUrl: 'http://127.0.0.1:1', task, suite: 'probe' }), Misuse, task);
    assert.throws(() => listChecks({ task }), Misuse, task);
  }
});
