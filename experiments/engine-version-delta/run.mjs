// EXP 030 harness, one job (one arm x one rep): installs the named bce-engine version into its own prefix,
// checks its npm dist.integrity against the frozen pin in preregistration.json, then runs all 3 bench recipes
// (module-layering, python-module-layering, configuration-allowlist) through that install's own dist/cli.js,
// exactly as scripts/run-experiments.mjs invokes the pinned engine. Parses each transcript with the vendored,
// read-only copy of scripts/transcript.mjs's parseDemo (vendor/parse-demo.mjs) -- this script never imports or
// edits scripts/transcript.mjs itself. Writes one JSON record with every recipe's parsed result and raw transcript.
//
//   node experiments/engine-version-delta/run.mjs --engine <version> --rep <n> --out <path>
//
// No arg is optional; this script makes no decision of its own (SAME/VERDICT-CHANGED/...) -- that is analyse.mjs's
// job, over the committed output of 6 of these jobs (2 arms x 3 reps).
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDemo } from './vendor/parse-demo.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RECIPES = ['module-layering', 'python-module-layering', 'configuration-allowlist'];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key?.startsWith('--')) throw new Error(`Usage: run.mjs --engine <version> --rep <n> --out <path>; unexpected arg '${key}'`);
    out[key.slice(2)] = argv[i + 1];
  }
  for (const required of ['engine', 'rep', 'out']) if (!out[required]) throw new Error(`Usage: run.mjs --engine <version> --rep <n> --out <path>; missing --${required}`);
  return out;
}

/** The frozen integrity pin for `version` from preregistration.json#/arms, or throws if it names neither arm. */
function pinnedIntegrity(version) {
  const prereg = JSON.parse(readFileSync(join(HERE, 'preregistration.json'), 'utf8'));
  const arm = prereg.arms.find(a => a.version === version);
  if (!arm) throw new Error(`EXP 030: '${version}' is not one of this record's frozen arms (${prereg.arms.map(a => a.version).join(', ')})`);
  return arm.integrity;
}

// On Windows, npm.cmd is a batch shim that Node's spawn cannot exec directly without a shell; ubuntu-latest's
// plain 'npm' executable needs no shell. This affects only a local smoke test, never the pinned CI runner.
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const NPM_OPTS = { encoding: 'utf8', shell: process.platform === 'win32' };

/** npm registry's own dist.integrity for bce-engine@<version>, checked BEFORE the engine is installed and run. */
function registryIntegrity(version) {
  return execFileSync(NPM, ['view', `bce-engine@${version}`, 'dist.integrity', '--registry', 'https://registry.npmjs.org'], NPM_OPTS).trim();
}

/** A fresh temp prefix for one engine install: under $RUNNER_TEMP on the CI runner (preregistration.json#/harness
 * says "a fresh temp prefix, $RUNNER_TEMP-rooted on the CI runner"), falling back to the OS temp dir for a local
 * smoke test, where RUNNER_TEMP is unset. */
function freshPrefix(version) {
  const root = process.env.RUNNER_TEMP || tmpdir();
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, `bce-${version}-`));
}

function installEngine(version, prefix) {
  mkdirSync(prefix, { recursive: true });
  const result = spawnSync(NPM, ['install', '--prefix', prefix, '--ignore-scripts', `bce-engine@${version}`, '--registry', 'https://registry.npmjs.org'], { ...NPM_OPTS, timeout: 300_000 });
  if (result.status !== 0) throw new Error(`EXP 030: npm install bce-engine@${version} failed (exit ${result.status}, signal ${result.signal}):\n${result.stdout}\n${result.stderr}`);
}

function runRecipe(cliPath, recipeId) {
  const started = performance.now();
  const result = spawnSync(process.execPath, [cliPath, 'demo', '--recipe', recipeId], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
  const transcript = (result.stdout || '') + (result.stderr || '');
  const parsed = parseDemo(transcript, recipeId, result.status);
  return { id: recipeId, ...parsed, durationMs: Math.round(performance.now() - started), transcript, transcriptSha256: createHash('sha256').update(transcript).digest('hex') };
}

function main(argv) {
  const { engine, rep, out } = parseArgs(argv);
  const expectedIntegrity = pinnedIntegrity(engine);
  const startedAt = new Date().toISOString();

  const actualIntegrity = registryIntegrity(engine);
  if (actualIntegrity !== expectedIntegrity) throw new Error(`EXP 030: bce-engine@${engine}'s registry dist.integrity (${actualIntegrity}) no longer matches the frozen pin (${expectedIntegrity}) -- refusing to run an unpinned engine`);

  const prefix = freshPrefix(engine);
  installEngine(engine, prefix);
  const pkg = JSON.parse(readFileSync(join(prefix, 'node_modules', 'bce-engine', 'package.json'), 'utf8'));
  if (pkg.version !== engine) throw new Error(`EXP 030: installed bce-engine version '${pkg.version}' does not match the requested arm '${engine}'`);
  const cliPath = join(prefix, 'node_modules', 'bce-engine', 'dist', 'cli.js');
  if (!existsSync(cliPath)) throw new Error(`EXP 030: ${cliPath} does not exist after install`);

  const recipes = RECIPES.map(id => runRecipe(cliPath, id));

  const record = {
    schemaVersion: 1,
    experiment: 'EXP 030',
    engine,
    rep: Number(rep),
    startedAt,
    completedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    package: { name: pkg.name, version: pkg.version, registryIntegrity: actualIntegrity, expectedIntegrity },
    recipes,
  };
  writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
  for (const r of recipes) console.log(`${engine} rep ${rep} ${r.id}: passed=${r.passed} clean=${r.cleanScore} drift=${r.driftScore} exit=${r.processExitCode}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main(process.argv.slice(2));
