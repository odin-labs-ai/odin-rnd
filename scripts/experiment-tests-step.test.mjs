// Extracts the literal shell script publish.yml's "experiment-tests" job actually runs, AND the equivalent local
// recipe documented in README.md, and runs each for real (as a subprocess) against controlled trees, so their
// exit-code behavior is proven, not assumed from reading the YAML/prose.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The exact `run:` block of the named step in publish.yml's experiment-tests job, as a plain string (no YAML
 * parsing: GitHub runs this text as a shell script verbatim, so this test must run that same text verbatim). */
function extractStep(stepName) {
  const yml = readFileSync('.github/workflows/publish.yml', 'utf8');
  const nameLine = `- name: ${stepName}`;
  const at = yml.indexOf(nameLine);
  assert.ok(at >= 0, `step "${stepName}" exists in publish.yml`);
  const runLineAt = yml.indexOf('\n        run: |\n', at);
  assert.ok(runLineAt >= 0, 'the step has a run: | block (8-space indented, same as other step properties)');
  const bodyStart = runLineAt + '\n        run: |\n'.length;
  // A YAML block scalar (run: |) ends at the first line that is not blank and not indented more than its own key
  // (10 spaces here) -- not at the next "- name:" specifically, which only finds the next step within the SAME
  // job and wrongly runs past this job's own end into "verify:"'s steps when this is a job's last step.
  const lines = yml.slice(bodyStart).split('\n');
  const out = [];
  for (const line of lines) {
    if (line.trim() === '') { out.push(''); continue; }
    if (!line.startsWith('          ')) break;
    out.push(line.slice(10));
  }
  return out.join('\n');
}

const STEP = extractStep('Every experiments/<slug>/analyse.test.mjs (the only place these run; scripts/*.test.mjs\'s job never reaches here)');

// find, sort and the mapfile read of the sorted list each have their own `||` guard and fail loudly on their
// own, not only through `-e`; a failed `mktemp` assignment is still caught by `-e` alone. Every STEP exec below
// runs with `-e` too, matching the hosted runner's own flags (the step has no `shell:` key, so GitHub actually
// runs it as `bash -e {0}`).
function withTempCwd(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'experiment-tests-step-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

// This file's own `node --test` run sets NODE_TEST_CONTEXT=child-v8 in its process.env; execFileSync inherits that
// by default, so the step script's own inner `node --test` call (run as a subprocess here) wrongly behaves as a
// reporting child of THIS outer run instead of a normal top-level invocation -- it never sets its own exit code
// on a failing test. Without stripping it, the cases below that depend on an inner test actually failing go red;
// none of the cases passes wrongly either way. The real CI job never has this variable (it is the only
// `node --test` in its own process tree), so this is purely an artifact of testing the step from inside a test
// runner, not a difference from production. Stripped for every exec below.
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_TEST_')));

test('the step script: a missing experiments/ directory fails (nonzero), not "0 files, nothing to run"', () => {
  withTempCwd(dir => {
    // No experiments/ directory at all: find itself must fail, and the script must surface that, not swallow it.
    // The script's own `::error::` line is a plain `echo` (no `>&2`) -- that's the standard form for a GitHub
    // Actions workflow-command annotation, which the runner's log parser reads from stdout. It lands in e.stdout,
    // not e.stderr (stderr here carries only find's own native message), so check stdout for it.
    assert.throws(
      () => execFileSync('bash', ['-e', '-c', STEP], { cwd: dir, env: CLEAN_ENV, stdio: 'pipe', encoding: 'utf8' }),
      e => e.status !== 0 && /could not list experiments/.test(e.stdout.toString()),
      'a missing experiments/ root must fail loudly',
    );
  });
});

test('the step script: an unreadable experiments/ directory fails (nonzero), the same as a missing one', () => {
  withTempCwd(dir => {
    const experiments = join(dir, 'experiments');
    mkdirSync(experiments);
    chmodSync(experiments, 0o000);
    try {
      assert.throws(
        () => execFileSync('bash', ['-e', '-c', STEP], { cwd: dir, env: CLEAN_ENV, stdio: 'pipe', encoding: 'utf8' }),
        e => e.status !== 0,
        'an unreadable experiments/ root must fail, not read as empty',
      );
    } finally {
      chmodSync(experiments, 0o700); // restore before rmSync cleans up
    }
  });
});

test('the step script: a failed sort (not find) also fails loudly, never masked as "nothing to run"', () => {
  withTempCwd(dir => {
    // find succeeds here (there is a real matching file) -- this test is about the NEXT command, sort. A fake
    // `sort` ahead of the real one on PATH forces that specific command to fail without touching find or the
    // discovered file at all.
    mkdirSync(join(dir, 'experiments', 'foo'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'foo', 'analyse.test.mjs'), '// never reached if sort fails first\n');
    const fakeBin = join(dir, 'fakebin');
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, 'sort'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(fakeBin, 'sort'), 0o755);
    const env = { ...CLEAN_ENV, PATH: `${fakeBin}:${CLEAN_ENV.PATH}` };
    assert.throws(
      () => execFileSync('bash', ['-e', '-c', STEP], { cwd: dir, env, stdio: 'pipe', encoding: 'utf8' }),
      e => e.status !== 0 && /sort failed/.test(e.stdout.toString()),
      'a failed sort must fail loudly too, not silently read as zero files',
    );
  });
});

// Two discovered files, not one: "aaa" sorts before "bbb" and passes, "bbb/deeper" is nested one level deeper
// than the usual experiments/<slug>/analyse.test.mjs and fails. This catches a script that only ran the FIRST
// file (e.g. `"${files[0]}"` instead of `"${files[@]}"`, which an early pass would then mask) and a `find` that
// gained a depth limit (e.g. `-maxdepth 2`, which would miss the nested one and silently find only "aaa").
test('the step script: two discovered files both run -- a nested file is not missed, and an earlier pass does not mask a later fail', () => {
  withTempCwd(dir => {
    mkdirSync(join(dir, 'experiments', 'aaa'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'aaa', 'analyse.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('aaa passes', () => assert.ok(true));",
      '',
    ].join('\n'));
    mkdirSync(join(dir, 'experiments', 'bbb', 'deeper'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'bbb', 'deeper', 'analyse.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('bbb deeper fails', () => assert.ok(false));",
      '',
    ].join('\n'));
    assert.throws(
      () => execFileSync('bash', ['-e', '-c', STEP], { cwd: dir, env: CLEAN_ENV, stdio: 'pipe', encoding: 'utf8' }),
      e => e.status !== 0 && /aaa passes/.test(e.stdout.toString()) && /bbb deeper fails/.test(e.stdout.toString()),
      'both discovered files must run, in full',
    );
  });
});

test('the step script: a readable but empty experiments/ directory passes (exit 0), printing "nothing to run"', () => {
  withTempCwd(dir => {
    mkdirSync(join(dir, 'experiments'));
    // A failing file that does NOT match the 'analyse.test.mjs' name: zero MATCHING files must still take the
    // early `exit 0`, never fall through to a bare `node --test "${files[@]}"` with an empty array -- which,
    // with no positional arguments, falls back to Node's own recursive discovery and could pick this one up.
    mkdirSync(join(dir, 'experiments', 'sub'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'sub', 'other.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('other fails', () => assert.ok(false));",
      '',
    ].join('\n'));
    const out = execFileSync('bash', ['-e', '-c', STEP], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
    assert.match(out, /found 0 experiment test file\(s\)/);
    assert.match(out, /::notice::no experiments\/<slug>\/analyse\.test\.mjs found; nothing to run/);
  });
});

test('the step script: a matched analyse.test.mjs that actually fails returns nonzero, never masked as "nothing to run"', () => {
  withTempCwd(dir => {
    mkdirSync(join(dir, 'experiments', 'foo'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'foo', 'analyse.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('deliberately fails', () => assert.ok(false));",
      '',
    ].join('\n'));
    assert.throws(
      () => execFileSync('bash', ['-e', '-c', STEP], { cwd: dir, env: CLEAN_ENV, stdio: 'pipe', encoding: 'utf8' }),
      e => e.status !== 0,
      'a real test failure inside the discovered file must propagate as the step\'s own nonzero exit',
    );
  });
});

test('the step script: a matched analyse.test.mjs that passes returns 0', () => {
  withTempCwd(dir => {
    mkdirSync(join(dir, 'experiments', 'foo'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'foo', 'analyse.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('passes', () => assert.ok(true));",
      '',
    ].join('\n'));
    // A failing file right beside it that does NOT match the exact name 'analyse.test.mjs': find's own `-name`
    // match must stay exact, never widen to something like `*.test.mjs`, which would also pick this one up.
    writeFileSync(join(dir, 'experiments', 'foo', 'other.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('other fails', () => assert.ok(false));",
      '',
    ].join('\n'));
    const out = execFileSync('bash', ['-e', '-c', STEP], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
    assert.match(out, /found 1 experiment test file\(s\)/);
  });
});

/** README.md's own documented local recipe: a different piece of text than the yml step above, tested in its own
 * right rather than assumed covered by the yml step's tests just because the two recipes do the same thing. */
function extractReadmeRecipe() {
  const md = readFileSync('README.md', 'utf8');
  const marker = "`(set -f; IFS=$'\\n'; files=$(find experiments";
  const at = md.indexOf(marker);
  assert.ok(at >= 0, "README.md documents the local analyse.test.mjs recipe, starting with (set -f; IFS=$'\\n'; files=$(find experiments");
  const start = at + 1; // skip the opening backtick
  const end = md.indexOf('`', start);
  assert.ok(end > start, 'the recipe span has a closing backtick');
  return md.slice(start, end);
}

const README_RECIPE = extractReadmeRecipe();

test('the README recipe: a missing experiments/ directory fails (nonzero) with its own message, not "none yet"', () => {
  withTempCwd(dir => {
    assert.throws(
      // The recipe's own echo is `>&2`, unlike the yml step's plain echo -- check stderr specifically, not just
      // "stdout doesn't say none yet" (which a message on the wrong stream, or no message at all, would also pass).
      () => execFileSync('bash', ['-c', README_RECIPE], { cwd: dir, env: CLEAN_ENV, stdio: 'pipe', encoding: 'utf8' }),
      e => e.status !== 0 && /could not list experiments/.test(e.stderr.toString()) && !/none yet/.test(e.stdout.toString()),
      'a missing experiments/ root must fail loudly, with its own message on stderr, never print "none yet" and exit 0',
    );
  });
});

test('the README recipe: a readable but empty experiments/ directory passes (exit 0), printing "none yet"', () => {
  withTempCwd(dir => {
    mkdirSync(join(dir, 'experiments'));
    mkdirSync(join(dir, 'experiments', 'sub'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'sub', 'other.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('other fails', () => assert.ok(false));",
      '',
    ].join('\n'));
    const out = execFileSync('bash', ['-c', README_RECIPE], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
    assert.match(out, /none yet/);
  });
});

test('the README recipe: a matched analyse.test.mjs that actually fails returns nonzero, never masked as "none yet"', () => {
  withTempCwd(dir => {
    mkdirSync(join(dir, 'experiments', 'foo'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'foo', 'analyse.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('deliberately fails', () => assert.ok(false));",
      '',
    ].join('\n'));
    assert.throws(
      () => execFileSync('bash', ['-c', README_RECIPE], { cwd: dir, env: CLEAN_ENV, stdio: 'pipe', encoding: 'utf8' }),
      e => e.status !== 0 && !/none yet/.test(e.stdout.toString()),
      'a real test failure inside the discovered file must propagate as the recipe\'s own nonzero exit, not "none yet"',
    );
  });
});

test('the README recipe: a matched analyse.test.mjs that passes returns 0', () => {
  withTempCwd(dir => {
    mkdirSync(join(dir, 'experiments', 'foo'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'foo', 'analyse.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('passes', () => assert.ok(true));",
      '',
    ].join('\n'));
    writeFileSync(join(dir, 'experiments', 'foo', 'other.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('other fails', () => assert.ok(false));",
      '',
    ].join('\n'));
    const out = execFileSync('bash', ['-c', README_RECIPE], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
    assert.doesNotMatch(out, /none yet/);
  });
});

// A slug directory name containing a space, and one containing a shell glob character: an unquoted $files
// (word-split by IFS, then glob-expanded) would otherwise misread either as something other than the one file
// it names.
test('the README recipe: a slug directory name with a space in it still runs as one file', () => {
  withTempCwd(dir => {
    mkdirSync(join(dir, 'experiments', 'my slug'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'my slug', 'analyse.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('passes', () => assert.ok(true));",
      '',
    ].join('\n'));
    const out = execFileSync('bash', ['-c', README_RECIPE], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
    assert.doesNotMatch(out, /none yet/);
  });
});

test('the README recipe: a slug directory name with a shell glob character in it still runs as one file', { skip: process.platform === 'win32' ? '`*` is not a legal character in a Windows path -- nothing to test with there' : false }, () => {
  withTempCwd(dir => {
    mkdirSync(join(dir, 'experiments', 'a*b'), { recursive: true });
    writeFileSync(join(dir, 'experiments', 'a*b', 'analyse.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('passes', () => assert.ok(true));",
      '',
    ].join('\n'));
    const out = execFileSync('bash', ['-c', README_RECIPE], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
    assert.doesNotMatch(out, /none yet/);
  });
});
