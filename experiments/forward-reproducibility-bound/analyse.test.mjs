import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { analyse, analyseLab, checkPins, flipOneByte, sha256Hex, tamperCheck, verdictOf, windowDays } from './analyse.mjs';
// Namespace import for what amendment 02 added, so each test below fails on its own when an export is missing.
import * as A from './analyse.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

test('flipOneByte changes exactly one byte, by flipping an ASCII letter\'s case bit', () => {
  const before = Buffer.from('frozen Text 123');
  const after = flipOneByte(before);
  assert.equal(after.length, before.length);
  const diffs = [...before].filter((b, i) => b !== after[i]);
  assert.equal(diffs.length, 1, 'exactly one byte must differ');
  assert.equal(before[0] ^ after[0], 0x20, 'the differing byte must be a case flip');
  // The source buffer itself is never mutated.
  assert.equal(before.toString(), 'frozen Text 123');
});

test('flipOneByte refuses bytes with no ASCII letter, rather than silently flipping nothing', () => {
  assert.throws(() => flipOneByte(Buffer.from('12345 !@#$%')), /no ASCII letter/);
});

test('verdictOf is the same rule the labs\' own records use: equal hashes are SAME, any difference is DIFFERENT', () => {
  assert.equal(verdictOf('abc', 'abc'), 'SAME');
  assert.equal(verdictOf('abc', 'abd'), 'DIFFERENT');
});

test('tamperCheck passes on real bytes: unflipped reads SAME against the pin, flipped reads DIFFERENT', () => {
  const bytes = Buffer.from('the committed record, byte for byte');
  const pin = sha256Hex(bytes);
  const result = tamperCheck(bytes, pin);
  assert.equal(result.sameVerdict, 'SAME');
  assert.equal(result.tamperedVerdict, 'DIFFERENT');
  assert.equal(result.pass, true);
});

test('tamperCheck fails closed if the pin itself is wrong (the control must not report PASS on a bad pin)', () => {
  const bytes = Buffer.from('the committed record, byte for byte');
  const result = tamperCheck(bytes, 'not-the-real-hash');
  assert.equal(result.sameVerdict, 'DIFFERENT');
  assert.equal(result.pass, false);
});

test('windowDays enumerates every day, half-open (to excluded)', () => {
  assert.deepEqual(windowDays(Date.parse('2026-12-07T00:00:00Z'), Date.parse('2026-12-10T00:00:00Z')), ['2026-12-07', '2026-12-08', '2026-12-09']);
});

function run(ranAt, { verdict = 'SAME', breaches = 0, machineClass = 'ubuntu-latest' } = {}) {
  return { ranAt, machineClass, result: { verdict, breaches } };
}

test('a lab with every in-window day covered and every run SAME is SOUND', () => {
  const runs = ['2026-12-07', '2026-12-08', '2026-12-09'].map(d => run(`${d}T05:00:00Z`));
  const r = analyseLab(runs, { fromMs: Date.parse('2026-12-07T00:00:00Z'), toMs: Date.parse('2026-12-10T00:00:00Z'), minCoverage: 0.9 });
  assert.equal(r.coverage, 1);
  assert.deepEqual(r.missingDays, []);
  assert.equal(r.verdict, 'SOUND');
});

test('a lab under minCoverage with no broken run is GAPPED, not BROKEN', () => {
  const runs = [run('2026-12-07T05:00:00Z')]; // 1 of 3 days
  const r = analyseLab(runs, { fromMs: Date.parse('2026-12-07T00:00:00Z'), toMs: Date.parse('2026-12-10T00:00:00Z'), minCoverage: 0.9 });
  assert.equal(r.coverage, 0.333);
  assert.deepEqual(r.missingDays, ['2026-12-08', '2026-12-09']);
  assert.equal(r.verdict, 'GAPPED');
});

test('a single DIFFERENT run makes the lab BROKEN even with full coverage -- BROKEN takes precedence over coverage', () => {
  const runs = ['2026-12-07', '2026-12-08', '2026-12-09'].map((d, i) => run(`${d}T05:00:00Z`, i === 1 ? { verdict: 'DIFFERENT' } : {}));
  const r = analyseLab(runs, { fromMs: Date.parse('2026-12-07T00:00:00Z'), toMs: Date.parse('2026-12-10T00:00:00Z'), minCoverage: 0.9 });
  assert.equal(r.coverage, 1, 'coverage is still full');
  assert.equal(r.verdict, 'BROKEN', 'BROKEN must not be masked by full coverage');
  assert.equal(r.brokenRuns.length, 1);
});

test('a breach also makes the lab BROKEN even when the verdict field still reads SAME', () => {
  const runs = [run('2026-12-07T05:00:00Z', { breaches: 1 })];
  const r = analyseLab(runs, { fromMs: Date.parse('2026-12-07T00:00:00Z'), toMs: Date.parse('2026-12-08T00:00:00Z'), minCoverage: 0.9 });
  assert.equal(r.verdict, 'BROKEN');
});

test('coverage boundary: exactly minCoverage is SOUND, one day under it is GAPPED', () => {
  // 10-day window, minCoverage 0.9: 9/10 days covered sits exactly on the boundary (SOUND); 8/10 falls under it (GAPPED).
  const days = Array.from({ length: 10 }, (_, i) => `2026-12-${String(7 + i).padStart(2, '0')}`);
  const fromMs = Date.parse(`${days[0]}T00:00:00Z`), toMs = fromMs + 10 * 86400000;
  const nineOfTen = analyseLab(days.slice(0, 9).map(d => run(`${d}T05:00:00Z`)), { fromMs, toMs, minCoverage: 0.9 });
  assert.equal(nineOfTen.coverage, 0.9);
  assert.equal(nineOfTen.verdict, 'SOUND');
  const eightOfTen = analyseLab(days.slice(0, 8).map(d => run(`${d}T05:00:00Z`)), { fromMs, toMs, minCoverage: 0.9 });
  assert.equal(eightOfTen.coverage, 0.8);
  assert.equal(eightOfTen.verdict, 'GAPPED');
});

test('a run outside the window (before from, or on/after to) is never counted toward coverage or brokenness', () => {
  const fromMs = Date.parse('2026-12-07T00:00:00Z'), toMs = Date.parse('2026-12-08T00:00:00Z');
  const runs = [run('2026-12-06T23:59:59Z', { verdict: 'DIFFERENT' }), run('2026-12-08T00:00:00Z', { verdict: 'DIFFERENT' })];
  const r = analyseLab(runs, { fromMs, toMs, minCoverage: 0.9 });
  assert.equal(r.coverage, 0);
  assert.equal(r.verdict, 'GAPPED', 'the out-of-window DIFFERENT runs must not leak in as BROKEN');
});

test('analyse() runs every pre-registered lab and keys perLab by lab name', () => {
  const prereg = { experiment: { id: 'EXP 028' }, window: { from: '2026-12-07T00:00:00Z', to: '2026-12-09T00:00:00Z' }, labs: ['rogue', 'review'], decision: { rule: { minCoverage: 0.9 } } };
  const labRunsByLab = { rogue: [run('2026-12-07T05:00:00Z')], review: [] };
  const result = analyse(labRunsByLab, prereg, { pass: true, sameVerdict: 'SAME', tamperedVerdict: 'DIFFERENT' });
  assert.deepEqual(Object.keys(result.perLab).sort(), ['review', 'rogue']);
  assert.equal(result.perLab.review.coverage, 0);
  assert.equal(result.tamperControl.pass, true);
});

test('checkPins actually hashes the live bytes, never just echoes the sidecar', () => {
  const preregText = '{"a":1}';
  const pinnedPreregHash = sha256Hex(preregText);
  const analyseBytes = Buffer.from('export const x = 1;\n');
  const pinnedAnalyseHash = sha256Hex(analyseBytes);
  assert.deepEqual(checkPins({ preregText, pinnedPreregHash, analyseBytes, pinnedAnalyseHash }), []);
  const edited = checkPins({ preregText: '{"a":2}', pinnedPreregHash, analyseBytes, pinnedAnalyseHash });
  assert.equal(edited.length, 1);
  assert.match(edited[0], /preregistration\.json .* no longer matches its own pin/);
});

test('--check exits 0 on the real committed record (the literal CI gate this record relies on)', () => {
  const out = execFileSync('node', [join(HERE, 'analyse.mjs'), '--check'], { encoding: 'utf8' });
  assert.match(out, /pins and tamper control pass|results\.json recomputes exactly/);
});

test('--tamper-check exits 0 and reports PASS on the real committed record', () => {
  const out = execFileSync('node', [join(HERE, 'analyse.mjs'), '--tamper-check'], { encoding: 'utf8' });
  assert.match(out, /PASS/);
});

// The live lab records change every day, and a DIFFERENT run is evidence this record exists to catch: it must be
// able to land. So this checks only that the snapshot reports every lab and that its exit code agrees with what it
// prints (1 exactly when a lab is BROKEN or the tamper control fails), never which verdict today's data gives.
test('--window-snapshot reports every lab, and exits 1 exactly when it prints a BROKEN lab or a failed tamper control', () => {
  const r = spawnSync('node', [join(HERE, 'analyse.mjs'), '--window-snapshot'], { encoding: 'utf8' });
  for (const lab of ['rogue', 'review', 'red-build', 'measured-blind']) assert.match(r.stdout, new RegExp(`EXP 028 ${lab}: coverage \\d+/30 .*verdict (SOUND|GAPPED|BROKEN)`));
  const failed = /verdict BROKEN/.test(r.stdout) || /tamper control: FAIL/.test(r.stdout);
  assert.equal(r.status, failed ? 1 : 0, r.stderr);
});

// ---- Amendment 02: failed reads are failures, never zero runs; one timestamp convention; the rebound pin. ----

const WINDOW = { fromMs: Date.parse('2026-12-07T00:00:00Z'), toMs: Date.parse('2027-01-06T00:00:00Z'), minCoverage: 0.9 };

/** A throwaway repository root with one lab's record.json holding `text` verbatim. */
function withLabRecord(text, fn) {
  const root = mkdtempSync(join(tmpdir(), 'exp-028-test-'));
  try {
    if (text !== undefined) {
      mkdirSync(join(root, 'site', 'data', 'labs', 'rogue'), { recursive: true });
      writeFileSync(join(root, 'site', 'data', 'labs', 'rogue', 'record.json'), text);
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('readLabRuns: a well-formed record gives its runs; an empty runs[] is a genuine gap, not a failure', () => {
  const ok = withLabRecord(JSON.stringify({ runs: [run('2026-12-07T05:00:00Z')] }), root => A.readLabRuns('rogue', root));
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.runs.length, 1);
  const empty = withLabRecord(JSON.stringify({ runs: [] }), root => A.readLabRuns('rogue', root));
  assert.deepEqual(empty, { runs: [], problems: [] });
});

test('readLabRuns: every failed read names a problem and is never read as zero runs (and never throws, JSON null included)', () => {
  const truncated = JSON.stringify({ runs: [run('2026-12-08T05:00:00Z', { verdict: 'DIFFERENT' })] }).slice(0, -3);
  const cases = {
    missing: undefined,
    'invalid or truncated JSON (it held a DIFFERENT run)': truncated,
    'JSON null': 'null',
    'a JSON array, not an object': '[]',
    'runs missing': '{}',
    'runs not an array': JSON.stringify({ runs: { 0: run('2026-12-08T05:00:00Z') } }),
    'a run that is null': JSON.stringify({ runs: [run('2026-12-07T05:00:00Z'), null] }),
    'a run with no ranAt': JSON.stringify({ runs: [{ result: { verdict: 'DIFFERENT', breaches: 0 } }] }),
  };
  for (const [name, text] of Object.entries(cases)) {
    let got;
    assert.doesNotThrow(() => { got = withLabRecord(text, root => A.readLabRuns('rogue', root)); }, name);
    assert.ok(Array.isArray(got?.problems) && got.problems.length > 0, `${name}: must report a problem, got ${JSON.stringify(got)}`);
    assert.match(got.problems[0], /site\/data\/labs\/rogue\/record\.json/, `${name}: the problem names the record`);
  }
});

test('runDay: a UTC ranAt counts toward the day its first 10 characters name; any other form throws', () => {
  assert.equal(A.runDay('2026-12-07T00:00:00Z'), '2026-12-07');
  assert.equal(A.runDay('2026-12-07T23:59:59.999Z'), '2026-12-07');
  for (const bad of ['2026-12-07T00:15:00+01:00', '2026-12-06T23:30:00-01:00', '2026-12-07T05:00:00', '2026-12-07', '2026-02-30T05:00:00Z', 'yesterday', '', null, undefined, 20261207]) {
    assert.throws(() => A.runDay(bad), /not a UTC time/, `${JSON.stringify(bad)} must throw`);
  }
});

test('window boundaries in UTC: 23:59:59.999Z the day before is out, 00:00:00Z on the first day is in, the last day is in, `to` is out', () => {
  const runs = [
    run('2026-12-06T23:59:59.999Z', { verdict: 'DIFFERENT' }),
    run('2026-12-07T00:00:00Z'),
    run('2027-01-05T23:59:59Z'),
    run('2027-01-06T00:00:00Z', { verdict: 'DIFFERENT' }),
  ];
  const r = analyseLab(runs, WINDOW);
  assert.equal(r.coveredDays, 2);
  assert.equal(r.forwardVerdict, 'HOLDS', 'neither out-of-window DIFFERENT run leaks in');
  assert.ok(!r.missingDays.includes('2026-12-07') && !r.missingDays.includes('2027-01-05'));
});

test('a run time with an offset is never silently dropped or moved: a DIFFERENT run at 00:15+01:00 on the first day throws', () => {
  // Under the frozen day rule this run names 2026-12-07, though its instant (2026-12-06T23:15Z) precedes the window.
  assert.throws(() => analyseLab([run('2026-12-07T00:15:00+01:00', { verdict: 'DIFFERENT' })], WINDOW), /not a UTC time/);
  // And the converse: an in-window instant (2027-01-05T22:30Z) whose written day (2027-01-06) is outside the window.
  assert.throws(() => analyseLab([run('2027-01-06T00:30:00+02:00', { verdict: 'DIFFERENT' })], WINDOW), /not a UTC time/);
  // readLabRuns refuses the same record outright, so no mode ever analyses it.
  const read = withLabRecord(JSON.stringify({ runs: [run('2026-12-07T00:15:00+01:00', { verdict: 'DIFFERENT' })] }), root => A.readLabRuns('rogue', root));
  assert.deepEqual(read.runs, []);
  assert.match(read.problems[0], /runs\[0\]: ranAt "2026-12-07T00:15:00\+01:00" is not a UTC time/);
});

test('checkPins with an amendment: the live script must be the rebind target, from exactly the frozen pin, of an amendment that is itself pinned and amends these bytes', () => {
  const preregText = '{"a":1}';
  const frozenScript = Buffer.from('export const v = 1;\n'), liveScript = Buffer.from('export const v = 2;\n');
  const amendment = { amends: { preregistrationSha256: sha256Hex(preregText) }, analysis: { rebind: { from: sha256Hex(frozenScript), to: sha256Hex(liveScript) } } };
  const amendmentText = JSON.stringify(amendment);
  const ok = { preregText, pinnedPreregHash: sha256Hex(preregText), analyseBytes: liveScript, pinnedAnalyseHash: sha256Hex(frozenScript), amendmentText, pinnedAmendmentHash: sha256Hex(amendmentText) };
  assert.deepEqual(checkPins(ok), []);
  assert.equal(checkPins({ ...ok, analyseBytes: frozenScript }).length, 1, 'with the amendment present the frozen script no longer passes');
  assert.equal(checkPins({ ...ok, analyseBytes: Buffer.from('export const v = 3;\n') }).length, 1, 'any third script fails');
  assert.equal(checkPins({ ...ok, pinnedAmendmentHash: '0'.repeat(64) }).length, 1, 'an edited amendment fails its own pin');
  const fromElsewhere = JSON.stringify({ ...amendment, analysis: { rebind: { from: '0'.repeat(64), to: sha256Hex(liveScript) } } });
  assert.ok(checkPins({ ...ok, amendmentText: fromElsewhere, pinnedAmendmentHash: sha256Hex(fromElsewhere) }).some(p => /rebinds the analysis from/.test(p)));
  const otherRecord = JSON.stringify({ ...amendment, amends: { preregistrationSha256: '0'.repeat(64) } });
  assert.ok(checkPins({ ...ok, amendmentText: otherRecord, pinnedAmendmentHash: sha256Hex(otherRecord) }).some(p => /amends preregistration sha256/.test(p)));
  assert.ok(checkPins({ ...ok, amendmentText: 'not json', pinnedAmendmentHash: sha256Hex('not json') }).some(p => /not valid JSON/.test(p)));
});

test('the committed pins hold: preregistration, amendment 02 and the script it rebinds', () => {
  assert.deepEqual(A.pinProblems(), []);
});

/** A copy of this record's directory inside a throwaway repository root, with the four labs' records as given. */
function copiedRecord(records, fn) {
  const root = mkdtempSync(join(tmpdir(), 'exp-028-copy-'));
  try {
    const dir = join(root, 'experiments', 'forward-reproducibility-bound');
    cpSync(HERE, dir, { recursive: true, filter: src => !src.endsWith('results.json') });
    for (const [lab, text] of Object.entries(records)) {
      mkdirSync(join(root, 'site', 'data', 'labs', lab), { recursive: true });
      writeFileSync(join(root, 'site', 'data', 'labs', lab, 'record.json'), text);
    }
    return fn(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('every mode that reads lab records fails on one truncated record, and the write mode writes nothing', () => {
  const good = JSON.stringify({ runs: [run('2026-12-07T05:00:00Z')] });
  const truncated = JSON.stringify({ runs: [run('2026-12-08T05:00:00Z', { verdict: 'DIFFERENT' })] }).slice(0, -3);
  copiedRecord({ rogue: good, review: good, 'red-build': good, 'measured-blind': truncated }, dir => {
    for (const mode of [['--window-snapshot'], ['--check'], []]) {
      const r = spawnSync('node', [join(dir, 'analyse.mjs'), ...mode], { encoding: 'utf8' });
      assert.equal(r.status, 1, `${mode.join(' ') || 'write mode'} must fail: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /measured-blind\/record\.json: not valid JSON/);
      assert.doesNotMatch(r.stdout, /verdict (SOUND|GAPPED|HOLDS)/, 'no verdict is printed from a failed read');
    }
    assert.ok(!existsSync(join(dir, 'results.json')), 'the write mode wrote no results.json');
    // The tamper control reads no lab record, so it still runs.
    assert.equal(spawnSync('node', [join(dir, 'analyse.mjs'), '--tamper-check'], { encoding: 'utf8' }).status, 0);
  });
  // The same copy with all four records well formed passes, so the failure above is the record, not the copy.
  copiedRecord({ rogue: good, review: good, 'red-build': good, 'measured-blind': good }, dir => {
    const r = spawnSync('node', [join(dir, 'analyse.mjs'), '--window-snapshot'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /EXP 028 measured-blind: coverage 1\/30/);
  });
});

test('run through a symbolically linked directory or by a file: URL, the script still runs its checks: a truncated record fails', () => {
  const good = JSON.stringify({ runs: [run('2026-12-07T05:00:00Z')] });
  const truncated = JSON.stringify({ runs: [run('2026-12-08T05:00:00Z', { verdict: 'DIFFERENT' })] }).slice(0, -3);
  copiedRecord({ rogue: good, review: good, 'red-build': good, 'measured-blind': truncated }, dir => {
    const root = dirname(dirname(dir));
    const links = mkdtempSync(join(tmpdir(), 'exp-028-link-'));
    try {
      const linked = join(links, 'repo');
      symlinkSync(root, linked, 'dir');
      const script = join(linked, 'experiments', 'forward-reproducibility-bound', 'analyse.mjs');
      const r = spawnSync('node', [script, '--window-snapshot'], { encoding: 'utf8' });
      assert.equal(r.status, 1, `through a link the script must still fail on the truncated record: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /measured-blind\/record\.json: not valid JSON/);
      const t = spawnSync('node', [script, '--tamper-check'], { encoding: 'utf8' });
      assert.equal(t.status, 0, t.stderr);
      assert.match(t.stdout, /EXP 028/, 'the tamper control ran and reported');
      // Started by a file: URL, the entry argument is the URL itself; the script must still run its checks. A URL
      // scheme is case-insensitive, so FILE: and File: name the same file and must run them too.
      const href = pathToFileURL(join(dir, 'analyse.mjs')).href;
      for (const scheme of ['file:', 'FILE:', 'File:']) {
        const u = spawnSync('node', ['--entry-url', href.replace(/^file:/, scheme), '--window-snapshot'], { encoding: 'utf8' });
        assert.equal(u.status, 1, `started by a ${scheme} URL the script must still fail on the truncated record: ${u.stdout}${u.stderr}`);
        assert.match(u.stderr, /measured-blind\/record\.json: not valid JSON/, scheme);
      }
      // Entered by a URL of another scheme that imports the script, the entry is neither a file: URL nor a path: the
      // run fails, never exits 0 having checked nothing.
      const viaData = `data:text/javascript,${encodeURIComponent(`import ${JSON.stringify(href)};`)}`;
      const d = spawnSync('node', ['--entry-url', viaData, '--window-snapshot'], { encoding: 'utf8' });
      assert.equal(d.status, 1, `entered by a data: URL the run must fail: ${d.stdout}${d.stderr}`);
      assert.match(d.stderr, /EXP 028: the entry .* is a data: URL, not a file: URL or a path/);
      // Review 9e688edf #20: a JavaScript comment suffix that makes the URL's spelling resolve to an existing directory
      // (data:...//../.. collapses to the working directory) must not let the URL fall through to path handling.
      const dd = spawnSync('node', ['--entry-url', `${viaData}//../..`, '--window-snapshot'], { encoding: 'utf8' });
      assert.equal(dd.status, 1, `a data: URL whose spelling resolves to a directory must still fail: ${dd.stdout}${dd.stderr}`);
      assert.match(dd.stderr, /EXP 028: the entry .* is a data: URL, not a file: URL or a path/);
    } finally {
      rmSync(links, { recursive: true, force: true });
    }
  });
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

test('the committed records all read whole: every published ranAt is UTC, so amendment 02 changes no count', () => {
  for (const lab of ['rogue', 'review', 'red-build', 'measured-blind']) {
    const { runs, problems } = A.readLabRuns(lab);
    assert.deepEqual(problems, [], lab);
    assert.ok(runs.length > 0, lab);
    assert.equal(readFileSync(join(HERE, '..', '..', 'site', 'data', 'labs', lab, 'record.json'), 'utf8').includes('"runs"'), true);
  }
});
