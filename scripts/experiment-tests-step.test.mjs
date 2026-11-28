// Extracts the literal shell script publish.yml's "experiment-tests" job actually runs, and runs it for real
// (as a subprocess) against three controlled trees, so the step's own exit-code behavior is proven, not assumed
// from reading the YAML. erratum (recheck of #311, item 6): mapfile reading from <(find ... | sort) reported only
// whether the READ succeeded, never find's own exit status -- a missing or unreadable experiments/ directory
// would have silently taken the "0 files, nothing to run" branch and exited 0 on a real discovery failure.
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

function withTempCwd(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'experiment-tests-step-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

// This file's own `node --test` run sets NODE_TEST_CONTEXT=child-v8 in its process.env; execFileSync inherits that
// by default, so the step script's own inner `node --test` call (run as a subprocess here) wrongly behaves as a
// reporting child of THIS outer run instead of a normal top-level invocation -- it never sets its own exit code
// on a failing test, which would make every "must fail" case below pass for the wrong reason. The real CI job
// never has this variable (it is the only `node --test` in its own process tree), so this is purely an artifact
// of testing the step from inside a test runner, not a difference from production. Stripped for every exec below.
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_TEST_')));

test('the step script: a missing experiments/ directory fails (nonzero), not "0 files, nothing to run"', () => {
  withTempCwd(dir => {
    // No experiments/ directory at all: find itself must fail, and the script must surface that, not swallow it.
    // The script's own `::error::` line is a plain `echo` (no `>&2`) -- that's the standard form for a GitHub
    // Actions workflow-command annotation, which the runner's log parser reads from stdout. It lands in e.stdout,
    // not e.stderr (stderr here carries only find's own native message), so check stdout for it.
    assert.throws(
      () => execFileSync('bash', ['-c', STEP], { cwd: dir, env: CLEAN_ENV, stdio: 'pipe', encoding: 'utf8' }),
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
        () => execFileSync('bash', ['-c', STEP], { cwd: dir, env: CLEAN_ENV, stdio: 'pipe', encoding: 'utf8' }),
        e => e.status !== 0,
        'an unreadable experiments/ root must fail, not read as empty',
      );
    } finally {
      chmodSync(experiments, 0o700); // restore before rmSync cleans up
    }
  });
});

test('the step script: a readable but empty experiments/ directory passes (exit 0), printing "nothing to run"', () => {
  withTempCwd(dir => {
    mkdirSync(join(dir, 'experiments'));
    const out = execFileSync('bash', ['-c', STEP], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
    assert.match(out, /found 0 experiment test file\(s\)/);
    assert.match(out, /::notice::no experiments\/<slug>\/analyse\.test\.mjs exists yet; nothing to run/);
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
      () => execFileSync('bash', ['-c', STEP], { cwd: dir, env: CLEAN_ENV, stdio: 'pipe', encoding: 'utf8' }),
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
    const out = execFileSync('bash', ['-c', STEP], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
    assert.match(out, /found 1 experiment test file\(s\)/);
  });
});
