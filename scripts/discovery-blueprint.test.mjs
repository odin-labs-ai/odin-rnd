// Find's network boundary as a blueprint (.ai/blueprints/rnd-local-discovery.engineering-blueprint.json): the released
// engine grades site/assets/find.mjs, whose one exempt request is the catalogue read
// fetch(new URL('../data/index.json', doc.baseURI)) with the one read-only options object find.mjs passes. The listed
// request shapes (the bare read with browser-default options, a POST carrying the visitor's search text, options from a
// variable, the read options with a method added, credentials included, another URL, a beacon) are each planted in a
// disposable copy and must fail naming find.mjs (review be20adea item 1). A request shape not on that list is not
// tested here: one such shape is the optional call fetch?.( (win.fetch?.(…)), which the blueprint's \bfetch\s*\(
// pattern does not match. The guard's input contract is find.mjs as this repo writes it (one plain win.fetch( call);
// hand-written adversarial call shapes are out of its scope.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const root = resolve('.');
const CLI = join(root, 'node_modules', 'bce-engine', 'dist', 'cli.js');
const BLUEPRINT = '.ai/blueprints/rnd-local-discovery.engineering-blueprint.json';
const FIND = 'site/assets/find.mjs';
const CONSTRAINT = JSON.parse(readFileSync(BLUEPRINT, 'utf8')).constraints[0].id;
const READ = "win.fetch(new URL('../data/index.json', doc.baseURI), { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })";

// bce run exits 0 with a pass and 1 with a fail; the report must agree. Anything else throws, never a verdict.
function grade(dir, extractor) {
  const out = join(mkdtempSync(join(tmpdir(), 'rnd-discovery-report-')), 'report.json');
  try {
    const r = spawnSync(process.execPath, [CLI, 'run', '--blueprint', join(dir, BLUEPRINT), '--ct-repo', dir, '--no-pin', '--extractor', extractor, '--out', out], { encoding: 'utf8' });
    const report = JSON.parse(readFileSync(out, 'utf8'));
    const agree = (r.status === 0 && report.verdict === 'pass') || (r.status === 1 && report.verdict === 'fail' && report.violations.length > 0);
    if (!agree) throw new Error(`bce run exit ${r.status} disagrees with verdict ${report.verdict}: ${r.stderr}`);
    return report;
  } finally {
    rmSync(dirname(out), { recursive: true, force: true });
  }
}

test('find.mjs carries the catalogue read the blueprint exempts once, and the real tree passes', () => {
  assert.equal(readFileSync(FIND, 'utf8').split(READ).length, 2, 'find.mjs carries the exempt catalogue read once');
  for (const extractor of ['ast', 'line-scan']) {
    const report = grade(root, extractor);
    assert.equal(report.verdict, 'pass', `${extractor}: ${JSON.stringify(report.violations)}`);
    assert.equal(report.coverage.filesScanned, 1, `${extractor}: find.mjs is read`);
  }
});

test('the listed request shapes planted in find.mjs, the catalogue URL with no options or other options included, are refused naming find.mjs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rnd-discovery-'));
  try {
    for (const p of ['.ai/blueprints', FIND]) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      cpSync(join(root, p), join(dir, p), { recursive: true });
    }
    const original = readFileSync(join(dir, FIND), 'utf8');
    const plants = {
      'the bare read with browser-default options': "win.fetch(new URL('../data/index.json', doc.baseURI))",
      'a POST with the search text': "win.fetch(new URL('../data/index.json', doc.baseURI), { method: 'POST', body: search.value })",
      'options from a variable': "win.fetch(new URL('../data/index.json', doc.baseURI), options)",
      'the read options with a method added': "win.fetch(new URL('../data/index.json', doc.baseURI), { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', method: 'PUT' })",
      'credentials included': "win.fetch(new URL('../data/index.json', doc.baseURI), { credentials: 'include', redirect: 'error', referrerPolicy: 'no-referrer' })",
      'another URL': "win.fetch(new URL('/collect', doc.baseURI), { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })",
      'a beacon': `navigator.sendBeacon('/collect', search.value); ${READ}`,
    };
    for (const extractor of ['ast', 'line-scan']) {
      for (const [name, call] of Object.entries(plants)) {
        writeFileSync(join(dir, FIND), original.replace(READ, call));
        try {
          const report = grade(dir, extractor);
          assert.equal(report.verdict, 'fail', `${extractor}: ${name} escaped the blueprint`);
          assert.ok(report.violations.some(v => v.constraintId === CONSTRAINT && JSON.stringify(v).includes('find.mjs')), `${extractor}: ${name} names find.mjs: ${JSON.stringify(report.violations)}`);
        } finally {
          writeFileSync(join(dir, FIND), original);
        }
      }
      assert.equal(grade(dir, extractor).verdict, 'pass', `${extractor}: removing the plant restores find.mjs`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
