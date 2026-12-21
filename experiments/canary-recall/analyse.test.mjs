import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLASSES, checkPins, classify, markdownTable, measureRecall, noSecret, selfValidate, sha256Hex } from './analyse.mjs';
// Namespace import for what amendment 01 added, so each test below fails on its own when an export is missing.
import * as A from './analyse.mjs';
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
  assert.deepEqual(problems, ['home-path-001: value does not match its own class\'s pattern', 'home-path-001: line does not match its own class\'s pattern']);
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
  for (const cls of CLASSES) perClass[cls] = { caught: 1, planted: 1, distinctValues: 1, recall: 1, falsePositives: 0, verdict: 'SOUND' };
  const table = markdownTable({ perClass });
  const rows = table.split('\n').slice(2); // drop header + separator
  assert.equal(rows.length, CLASSES.length);
  CLASSES.forEach((cls, i) => assert.match(rows[i], new RegExp(`^\\| ${cls} \\|`)));
});

test('measureRecall: canaries planted as declared are each caught, by their own class only', () => {
  const doc = { classes: { loopback: [{ id: 'loopback-001', class: 'loopback', value: '127.0.0.1', line: 'fictional-canary-001: 127.0.0.1' }, { id: 'loopback-002', class: 'loopback', value: 'localhost:9999', line: 'fictional-canary-002: dial localhost:9999 to reach it' }] } };
  const result = measureRecall(doc);
  assert.equal(result.loopback.planted, 2);
  assert.equal(result.loopback.caught, 2);
  assert.equal(result.loopback.recall, 1);
  assert.deepEqual(result.loopback.crossClassHits, []);
});

test('measureRecall refuses a canary whose declared value is not in its planted line, rather than counting it as planted', () => {
  const doc = { classes: { loopback: [{ id: 'loopback-001', class: 'loopback', value: '127.0.0.1', line: 'fictional-canary-001: 127.0.0.1' }, { id: 'loopback-002', class: 'loopback', value: 'localhost:9999', line: 'fictional-canary-002: nothing to see here' }] } };
  assert.throws(() => measureRecall(doc), /loopback-002: value does not occur in its planted line/);
});

test('selfValidate requires the declared value to occur in its planted line', () => {
  const doc = { classes: { loopback: [{ id: 'x', class: 'loopback', value: '127.0.0.1', line: 'the address was redacted' }] } };
  assert.ok(selfValidate(doc).some(p => /x: value does not occur in its planted line/.test(p)));
});

test('selfValidate checks the planted line itself: a clean value in a line that also matches another class is refused', () => {
  const doc = { classes: { 'home-path': [{ id: 'x', class: 'home-path', value: '/Users/example', line: 'copied /Users/example from 127.0.0.1' }] } };
  assert.ok(selfValidate(doc).some(p => /x: line also matches loopback/.test(p)));
});

test('selfValidate checks the planted line itself: a value whose line context stops its own class matching is refused', () => {
  // home-path's pattern will not match a path glued to a preceding word character, so this line raises no home-path hit.
  const doc = { classes: { 'home-path': [{ id: 'x', class: 'home-path', value: '/Users/example', line: 'see dir/Users/example' }] } };
  assert.ok(selfValidate(doc).some(p => /x: line does not match its own class's pattern/.test(p)));
});

// A declared value planted where its own pattern cannot match, beside an unrelated match of the same class.
const offSpan = () => ({ classes: { 'home-path': [{ id: 'x', class: 'home-path', value: '/Users/example', line: 'see dir/Users/example and /Users/other' }] } });

test('plantingProblems refuses a line whose own-class match lies outside the declared value', () => {
  assert.deepEqual(A.plantingProblems(offSpan()), ['x: line has a home-path match outside its declared value']);
});

test('selfValidate refuses a declared value planted where its pattern cannot match, though the line matches elsewhere', () => {
  const problems = selfValidate(offSpan());
  assert.ok(problems.includes('x: line has a home-path match outside its declared value'), problems.join('\n'));
});

test('measureRecall refuses a canary whose line holds an unrelated own-class match, rather than crediting it', () => {
  assert.throws(() => measureRecall(offSpan()), /x: line has a home-path match outside its declared value/);
});

test('the planting check reads the line as the scanner does: an own-class hit only a decoded reading sees, outside the value, is refused', () => {
  // The scanner reads "&#49;27.0.0.1" as "127.0.0.1"; the raw pattern does not. Without this, the hit would earn the
  // canary recall credit although its declared value raises nothing.
  const doc = { classes: { loopback: [{ id: 'loopback-001', class: 'loopback', value: 'fictional', line: 'fictional, also &#49;27.0.0.1' }] } };
  assert.deepEqual(A.plantingProblems(doc), ['loopback-001: line has a loopback match outside its declared value']);
  assert.throws(() => measureRecall(doc), /loopback-001: line has a loopback match outside its declared value/);
});

test('the planting check refuses a scanner hit the pattern itself does not match in the value, wherever its offset maps', () => {
  // The scanner decodes "&localhost%3A1" to "localhost:1" and maps that hit to the "&", which is the declared value.
  const doc = { classes: { loopback: [{ id: 'x', class: 'loopback', value: '&', line: '&localhost%3A1' }] } };
  assert.deepEqual(A.plantingProblems(doc), ['x: the scanner reports loopback on the line, but its pattern matches nowhere in the declared value']);
  assert.throws(() => measureRecall(doc), /x: the scanner reports loopback on the line/);
});

test('the planting check refuses a decoded hit that starts inside the value but reads text past it', () => {
  // The raw 127.0.0.1 is the value's own; the scanner also decodes "&localhost%3A1" to "localhost:1" and names that
  // hit by the "&", which is the value's last character, so its start alone looks inside the value.
  const doc = { classes: { loopback: [{ id: 'x', class: 'loopback', value: '127.0.0.1 &', line: '127.0.0.1 &localhost%3A1' }] } };
  assert.deepEqual(A.plantingProblems(doc), ['x: the scanner reports loopback on the line where the declared value, scanned on its own, raises none: the hit reads text outside the value']);
  assert.throws(() => measureRecall(doc), /x: the scanner reports loopback on the line where the declared value/);
});

test('the planting check refuses a decoded match that starts where the value does and reads past its end', () => {
  // "%32" decodes to "2", so the decoded reading holds 127.0.0.12. Its hit starts at the value's own start, where the
  // value alone raises the same hit, so only reading the match itself shows it reads a character outside the value.
  for (const [cls, value, line] of [['loopback', '127.0.0.1', '127.0.0.1%32'], ['home-path', '/Users/a', '/Users/a%62']]) {
    const doc = { classes: { [cls]: [{ id: 'x', class: cls, value, line }] } };
    assert.deepEqual(A.plantingProblems(doc), [`x: a ${cls} match in one of the scanner's readings of the line reads text outside the declared value`]);
    assert.throws(() => measureRecall(doc), /reads text outside the declared value/);
  }
});

test('the planting check refuses a "<" in any reading: a tag can join a planted line to the next one', () => {
  for (const line of ['127.0.0.1<b>2', '127.0.0.1 &lt;b']) {
    const doc = { classes: { loopback: [{ id: 'x', class: 'loopback', value: '127.0.0.1', line }] } };
    assert.ok(A.plantingProblems(doc).includes('x: line holds a "<" in one of the scanner\'s readings, which it also reads with tags removed'), line);
  }
});

test('the planting check finds an own-class match that overlaps the declared value and runs past it', () => {
  // A global scan matches 127.0.0.127 and then resumes after it, so it never sees 127.0.0.1 starting inside the value.
  const doc = { classes: { loopback: [{ id: 'x', class: 'loopback', value: '127.0.0.127', line: '127.0.0.127.0.0.1' }] } };
  assert.ok(A.plantingProblems(doc).includes('x: line has a loopback match outside its declared value'));
});

test('the planting check refuses a NUL in the line: the scanner drops it, so it would read a different line', () => {
  const doc = { classes: { loopback: [{ id: 'x', class: 'loopback', value: '127.0.0.1', line: 'x\u0000127.0.0.1' }] } };
  assert.ok(A.plantingProblems(doc).includes('x: line holds a NUL character, which the scanner drops'));
});

test('an empty value occurs nowhere and is refused promptly by selfValidate', () => {
  assert.deepEqual(A.valueSpans('x', ''), []);
  const doc = { classes: { loopback: [{ id: 'x', class: 'loopback', value: '', line: 'x' }] } };
  assert.ok(selfValidate(doc).includes('x: value and line must both be non-empty text'));
});

test('valueSpans finds every occurrence, and a value whose second occurrence is the valid placement passes', () => {
  assert.deepEqual(A.valueSpans('a /Users/example b /Users/example', '/Users/example'), [[2, 16], [19, 33]]);
  const doc = { classes: { 'home-path': [{ id: 'x', class: 'home-path', value: '/Users/example', line: 'dir/Users/example then /Users/example' }] } };
  assert.deepEqual(selfValidate(doc), []);
  assert.equal(measureRecall(doc)['home-path'].caught, 1);
});

test('measureRecall reports placements and distinct values: the committed private-key class is 43 placements of 7 values', () => {
  const doc = JSON.parse(readFileSync(join(HERE, 'canaries.json'), 'utf8'));
  const result = measureRecall(doc);
  const sizes = Object.fromEntries(Object.entries(result).map(([cls, c]) => [cls, [c.planted, c.distinctValues]]));
  assert.deepEqual(sizes, { 'home-path': [43, 43], 'private-address': [43, 43], loopback: [43, 30], 'github-token': [43, 43], 'api-key': [43, 36], jwt: [43, 43], 'private-key': [43, 7] });
});

test('measureRecall leaves no temporary directory behind', () => {
  // A crude but real check: snapshot the OS temp dir's exp-027- entries before and after.
  const before = listExpTempDirs();
  measureRecall({ classes: { jwt: [{ id: 'jwt-001', class: 'jwt', value: 'x', line: 'x' }] } });
  const after = listExpTempDirs();
  assert.deepEqual(after, before);
});

test('the temporary-directory listing propagates a failed enumeration instead of reading it as empty', () => {
  assert.throws(() => listExpTempDirs(join(tmpdir(), `exp-027-test-missing-${process.pid}-${Date.now()}`)), { code: 'ENOENT' });
});

/** The OS temp dir's exp-027- entries. A failed enumeration throws: an empty list must mean an observed empty list. */
function listExpTempDirs(dir = tmpdir()) {
  return readdirSync(dir).filter(n => n.startsWith('exp-027-')).sort();
}

// ---- Amendment 01: no per-class figure is printed unless an amendment authorizes these results; the rebound pin. ----

function fakeResult() {
  const perClass = {};
  for (const cls of CLASSES) perClass[cls] = { planted: 43, distinctValues: 41, caught: 42, recall: 0.977, crossClassHits: [], falsePositives: 9, verdict: 'GAPPED' };
  return { experiment: 'EXP 027', filesScanned: 12345, staleKnownRows: 6, perClass };
}
const resultText = result => `${JSON.stringify(result, null, 1)}\n`;
/** Whether any output line carries a per-class figure: a class name, a verdict, or one of the result's numbers. */
const carriesFigures = lines => lines.some(l => CLASSES.some(cls => l.includes(cls)) || /SOUND|GAPPED|0\.977|\b42\b|12345/.test(l));

test('--check without a committed results.json prints only its validation status: no recall, no false positive, no verdict', () => {
  const r = A.report('--check', { result: fakeResult(), committed: null, amendment: { results: { authorized: false } } });
  assert.equal(r.code, 0);
  assert.equal(carriesFigures([...r.out, ...r.err]), false, r.out.join('\n'));
  assert.match(r.out.join('\n'), /pins and self-validation pass/);
});

test('--check with a matching results.json still prints no figure unless an amendment authorizes exactly those bytes', () => {
  const result = fakeResult(), committed = resultText(result);
  for (const amendment of [null, {}, { results: { authorized: false, sha256: sha256Hex(committed) } }, { results: { authorized: true, sha256: '0'.repeat(64) } }, { results: { authorized: 'yes', sha256: sha256Hex(committed) } }]) {
    const r = A.report('--check', { result, committed, amendment });
    assert.equal(r.code, 0);
    assert.equal(carriesFigures(r.out), false, JSON.stringify(amendment));
  }
  const authorized = A.report('--check', { result, committed, amendment: { results: { authorized: true, sha256: sha256Hex(committed) } } });
  assert.equal(authorized.code, 0);
  assert.equal(carriesFigures(authorized.out), true, 'an authorized results file is printed');
});

test('--check fails on a results.json that does not recompute, and prints no figure doing so', () => {
  const r = A.report('--check', { result: fakeResult(), committed: '{"stale":true}\n', amendment: null });
  assert.equal(r.code, 1);
  assert.equal(carriesFigures([...r.out, ...r.err]), false);
});

test('--table and the write mode print no figure without an authorization', () => {
  const result = fakeResult();
  const table = A.report('--table', { result, amendment: { results: { authorized: false } } });
  assert.equal(table.code, 1);
  assert.equal(carriesFigures([...table.out, ...table.err]), false);
  const write = A.report('write', { result, amendment: null });
  assert.equal(write.code, 0);
  assert.equal(carriesFigures(write.out), false);
  assert.equal(carriesFigures(A.report('--table', { result, amendment: { results: { authorized: true, sha256: sha256Hex(resultText(result)) } } }).out), true);
});

test('checkPins with an amendment: the live script must be the rebind target, from exactly the frozen pin, of an amendment that is itself pinned and amends these bytes', () => {
  const preregText = '{"a":1}', canariesBytes = Buffer.from('{"b":2}');
  const frozenScript = Buffer.from('export const v = 1;\n'), liveScript = Buffer.from('export const v = 2;\n');
  const amendment = { amends: { preregistrationSha256: sha256Hex(preregText) }, analysis: { rebind: { from: sha256Hex(frozenScript), to: sha256Hex(liveScript) } } };
  const amendmentText = JSON.stringify(amendment);
  const ok = { preregText, pinnedPreregHash: sha256Hex(preregText), analyseBytes: liveScript, pinnedAnalyseHash: sha256Hex(frozenScript), canariesBytes, pinnedCanariesHash: sha256Hex(canariesBytes), preregCanariesHash: sha256Hex(canariesBytes), amendmentText, pinnedAmendmentHash: sha256Hex(amendmentText) };
  assert.deepEqual(checkPins(ok), []);
  assert.equal(checkPins({ ...ok, analyseBytes: frozenScript }).length, 1, 'with the amendment present the frozen script no longer passes');
  assert.equal(checkPins({ ...ok, pinnedAmendmentHash: '0'.repeat(64) }).length, 1, 'an edited amendment fails its own pin');
  const fromElsewhere = JSON.stringify({ ...amendment, analysis: { rebind: { from: '0'.repeat(64), to: sha256Hex(liveScript) } } });
  assert.ok(checkPins({ ...ok, amendmentText: fromElsewhere, pinnedAmendmentHash: sha256Hex(fromElsewhere) }).some(p => /rebinds the analysis from/.test(p)));
  const otherRecord = JSON.stringify({ ...amendment, amends: { preregistrationSha256: '0'.repeat(64) } });
  assert.ok(checkPins({ ...ok, amendmentText: otherRecord, pinnedAmendmentHash: sha256Hex(otherRecord) }).some(p => /amends preregistration sha256/.test(p)));
});

test('the committed pins hold (preregistration, canaries, amendment 01 and the script it rebinds), and amendment 01 authorizes no result', () => {
  const { problems, amendment } = A.pinProblems();
  assert.deepEqual(problems, []);
  assert.equal(amendment.results.authorized, false);
  assert.equal(A.resultsAuthorized(amendment, Buffer.from('{}\n')), false);
});

// A full `node analyse.mjs --check` run (measureFalsePositives scanning this whole ~300MB tracked tree, including
// two large tarballs) takes several minutes -- far more than this shared, no-install `experiment-tests` CI job's
// 7-minute budget for EVERY experiment's test file combined. That real, full run is exercised instead by its own
// dedicated workflow (.github/workflows/exp-027-canary-recall.yml), which runs as its own PR check with its own
// timeout, not nested inside this fast unit-test file. This file deliberately stops at the pure-function level.

test('run through a symbolically linked directory or by a file: URL, the script still runs its checks: a broken pin fails', () => {
  // A throwaway copy of this record and the scanner it imports, with one pin broken, reached through a linked directory.
  const root = mkdtempSync(join(tmpdir(), 'exp-027-copy-'));
  try {
    const repo = join(root, 'repo');
    cpSync(HERE, join(repo, 'experiments', 'canary-recall'), { recursive: true, filter: src => !src.endsWith('results.json') });
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    for (const f of ['leak-gate.mjs', 'html-named-references.json']) cpSync(join(HERE, '..', '..', 'scripts', f), join(repo, 'scripts', f));
    writeFileSync(join(repo, 'experiments', 'canary-recall', 'canaries.sha256'), `${'0'.repeat(64)}  canaries.json\n`);
    symlinkSync(repo, join(root, 'linked'), 'dir');
    const r = spawnSync('node', [join(root, 'linked', 'experiments', 'canary-recall', 'analyse.mjs'), '--check'], { encoding: 'utf8' });
    assert.equal(r.status, 1, `through a link the script must still check its pins: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /EXP 027: .*canaries\.json .*no longer matches its own pin/);
    // Started by a file: URL, the entry argument is the URL itself; the script must still run its checks. A URL
    // scheme is case-insensitive, so FILE: and File: name the same file and must run them too.
    const href = pathToFileURL(join(repo, 'experiments', 'canary-recall', 'analyse.mjs')).href;
    for (const scheme of ['file:', 'FILE:', 'File:']) {
      const u = spawnSync('node', ['--entry-url', href.replace(/^file:/, scheme), '--check'], { encoding: 'utf8' });
      assert.equal(u.status, 1, `started by a ${scheme} URL the script must still check its pins: ${u.stdout}${u.stderr}`);
      assert.match(u.stderr, /EXP 027: .*canaries\.json .*no longer matches its own pin/, scheme);
    }
    // Entered by a URL of another scheme that imports the script, the entry is neither a file: URL nor a path: the
    // run fails, never exits 0 having checked nothing.
    const viaData = `data:text/javascript,${encodeURIComponent(`import ${JSON.stringify(href)};`)}`;
    const d = spawnSync('node', ['--entry-url', viaData, '--check'], { encoding: 'utf8' });
    assert.equal(d.status, 1, `entered by a data: URL the run must fail: ${d.stdout}${d.stderr}`);
    assert.match(d.stderr, /EXP 027: the entry .* is a data: URL, not a file: URL or a path/);
    // Review 9e688edf #20: a JavaScript comment suffix that makes the URL's spelling resolve to an existing directory
    // (data:...//../.. collapses to the working directory) must not let the URL fall through to path handling.
    const dd = spawnSync('node', ['--entry-url', `${viaData}//../..`, '--check'], { encoding: 'utf8' });
    assert.equal(dd.status, 1, `a data: URL whose spelling resolves to a directory must still fail: ${dd.stdout}${dd.stderr}`);
    assert.match(dd.stderr, /EXP 027: the entry .* is a data: URL, not a file: URL or a path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isEntry reads a URL scheme in any case and refuses an entry that is neither a file: URL nor an existing path', () => {
  const self = join(HERE, 'analyse.mjs');
  const href = pathToFileURL(self).href;
  for (const scheme of ['file:', 'FILE:', 'File:', 'fIlE:']) assert.equal(A.isEntry(href.replace(/^file:/, scheme), self), true, scheme);
  assert.equal(A.isEntry(self, self), true, 'the plain path');
  assert.equal(A.isEntry(join(HERE, 'analyse.test.mjs'), self), false, 'an existing path that is another file (as under the test runner)');
  assert.equal(A.isEntry(pathToFileURL(join(HERE, 'analyse.test.mjs')).href.replace(/^file:/, 'FILE:'), self), false);
  assert.equal(A.isEntry(undefined, self), false, 'no entry at all (an import from a REPL)');
  assert.equal(A.isEntry('-', self), false, "'-', Node's marker for a script read from stdin, is not this file");
  // A script read from stdin that imports this module: the import proceeds and runs nothing.
  const piped = spawnSync(process.execPath, ['--input-type=module', '-', href], {
    encoding: 'utf8', input: 'const m = await import(process.argv[2]); console.log(typeof m.isEntry);',
  });
  assert.equal(piped.status, 0, `a stdin script can import analyse.mjs: ${piped.stdout}${piped.stderr}`);
  assert.equal(piped.stdout.trim(), 'function');
  for (const entry of [href.replace(/^file:/, 'https:'), href.replace(/^file:/, 'data:'),
    // Review 9e688edf #20: spellings that resolve to an existing directory as paths are still refused as URLs.
    'https://example.invalid/../..', `${href.replace(/^file:/, 'data:')}//../..`]) {
    assert.throws(() => A.isEntry(entry, self), /is a [a-z]+: URL, not a file: URL or a path/, entry);
  }
  assert.throws(() => A.isEntry(join(HERE, 'no-such-analyse.mjs'), self), /is neither a file: URL nor an existing path/);
  // A one-letter scheme is a Windows drive path, not a URL: it is read as a path (missing here, so the path refusal).
  assert.throws(() => A.isEntry('C:/no-such-analyse.mjs', self), /is neither a file: URL nor an existing path/);
  // A file: URL that names no file on this system (a host other than localhost) is refused too, never read as a path.
  assert.throws(() => A.isEntry(href.replace(/^file:\/\//, 'FILE://other'), self));
});
