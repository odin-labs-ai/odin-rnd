import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyse, analyseLab, checkPins, flipOneByte, sha256Hex, tamperCheck, verdictOf, windowDays } from './analyse.mjs';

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
