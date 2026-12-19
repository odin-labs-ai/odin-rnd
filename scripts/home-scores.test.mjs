// The home hero's scores (scripts/home-scores.mjs): written from the committed records exactly as before, and refused,
// every reason named, when a record lost a field the hero prints (review be20adea item 13).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fillHomeScores, homeScoreProblems } from './home-scores.mjs';

const report = JSON.parse(readFileSync('site/data/experiments.json', 'utf8'));
const witnesses = ['test-witness', 'migration-witness', 'ci-witness'].map(p => JSON.parse(readFileSync(`site/data/witnesses/${p}.json`, 'utf8')));
const HERO = '<p><!--BLUEPRINT_SCORES--> <!--BLUEPRINT_DATE--></p><p><!--WITNESS_SCORE--> <!--WITNESS_DATE--></p>';

test('the committed records fill the four hero markers, in the form the home page has always shown', () => {
  assert.deepEqual(homeScoreProblems(report, witnesses), []);
  const run = report.runs.find(r => r.id === 'module-layering');
  const witness = witnesses.find(r => r.project === 'test-witness');
  const detected = witness.metrics.find(m => m.id === 'defects-detected');
  assert.equal(fillHomeScores(HERO, report, witnesses),
    `<p>GREEN ${run.cleanScore} <span>/</span> RED ${run.driftScore} <time datetime="${report.completedAt}">${report.completedAt.slice(0, 10)}</time></p>`
    + `<p>${detected.numerator} of ${detected.denominator} defects caught <time datetime="${witness.completedAt}">${witness.completedAt.slice(0, 10)}</time></p>`);
  const home = readFileSync('site/index.html', 'utf8');
  assert.doesNotMatch(fillHomeScores(home, report, witnesses), /undefined|NaN|<!--(BLUEPRINT|WITNESS)_(SCORES|SCORE|DATE)-->/);
});

test('a record missing or garbling a field the hero prints stops the build with that field named', () => {
  const edits = [
    [r => { delete r.report.runs.find(x => x.id === 'module-layering').cleanScore; }, /module-layering cleanScore is undefined/],
    [r => { r.report.runs.find(x => x.id === 'module-layering').driftScore = '60'; }, /module-layering driftScore is "60"/],
    [r => { r.report.runs.find(x => x.id === 'module-layering').driftScore = 101; }, /module-layering driftScore is 101/],
    [r => { r.report.runs = r.report.runs.filter(x => x.id !== 'module-layering'); }, /no module-layering run/],
    [r => { delete r.report.completedAt; }, /experiments completedAt is undefined/],
    [r => { r.report.completedAt = '2026-02-30T00:00:00Z'; }, /experiments completedAt is "2026-02-30T00:00:00Z"/],
    [r => { delete r.witnesses[0].metrics.find(m => m.id === 'defects-detected').numerator; }, /defects-detected numerator is undefined/],
    [r => { r.witnesses[0].metrics.find(m => m.id === 'defects-detected').denominator = null; }, /defects-detected denominator is null/],
    [r => { const m = r.witnesses[0].metrics.find(x => x.id === 'defects-detected'); m.numerator = m.denominator + 1; }, /defects-detected numerator is \d+, not a whole number from zero to the denominator/],
    [r => { r.witnesses[0].metrics = r.witnesses[0].metrics.filter(m => m.id !== 'defects-detected'); }, /no defects-detected metric/],
    [r => { delete r.witnesses[0].completedAt; }, /test-witness completedAt is undefined/],
    [r => { r.witnesses = r.witnesses.slice(1); }, /no test-witness report/],
  ];
  for (const [edit, pattern] of edits) {
    const r = { report: structuredClone(report), witnesses: structuredClone(witnesses) };
    assert.equal(r.witnesses[0].project, 'test-witness');
    edit(r);
    assert.throws(() => fillHomeScores(HERO, r.report, r.witnesses), pattern, String(pattern));
  }
});

test('an impossible month is named as a bad date beside the other problems, not thrown as a RangeError', () => {
  const r = { report: structuredClone(report), witnesses: structuredClone(witnesses) };
  r.report.completedAt = '2026-13-01T00:00:00Z';
  r.report.runs.find(x => x.id === 'module-layering').driftScore = 101;
  let problems;
  assert.doesNotThrow(() => { problems = homeScoreProblems(r.report, r.witnesses); });
  assert.deepEqual(problems, [
    'module-layering driftScore is 101, not a whole score from 0 to 100',
    'experiments completedAt is "2026-13-01T00:00:00Z", not an ISO date and time',
  ]);
});

test('a hero marker missing or doubled stops the build', () => {
  assert.throws(() => fillHomeScores(HERO.replace('<!--WITNESS_DATE-->', ''), report, witnesses), /<!--WITNESS_DATE--> 0 times/);
  assert.throws(() => fillHomeScores(HERO + '<!--BLUEPRINT_SCORES-->', report, witnesses), /<!--BLUEPRINT_SCORES--> 2 times/);
});
