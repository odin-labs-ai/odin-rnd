// node --test tools/recommendation-tracker/test/
// The CLI, in process, with a fetch that throws: any network access fails the test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../rectrack.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'rectrack.mjs');
const listing = join(here, 'fixtures', 'listing.json');
const noNetwork = async () => { throw new Error('network access in a test'); };

async function run(argv, env = {}) {
  const out = [], err = [];
  const code = await main(argv, { out: s => out.push(s), err: s => err.push(s), fetchImpl: noNetwork, env });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('selftest exits 0 on the shipped config', async () => {
  const r = await run(['selftest']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /self-test passed: 21\/21 checks, config datastores/);
});

test('plan (and run --dry-run) prints calls and the worst-case cost without a key or the network', async () => {
  const r = await run(['plan', '--models', 'example/model-a,example/model-b', '--reps', '2', '--max-tokens', '2000', '--budget-usd', '0.5', '--pricing-file', listing]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /40 prompts, 2 reps, max_tokens 2000/);
  assert.match(r.out, /total: 160 calls, worst case \$/);
  assert.match(r.out, /budget \$0\.5: (fits|below the worst case)/);
  assert.match(r.out, /dry run: no key read, no model called, nothing written/);
  const d = await run(['run', '--dry-run', '--models', 'example/model-a', '--pricing-file', listing, '--json']);
  assert.equal(d.code, 0, d.err);
  assert.equal(JSON.parse(d.out).calls, 120);
});

test('run refuses without --budget-usd, --out or a key file, before any network access', async () => {
  const base = ['run', '--models', 'example/model-a', '--pricing-file', listing];
  assert.equal((await run([...base, '--out', 'x.jsonl', '--key-file', 'k'])).code, 2);
  assert.equal((await run([...base, '--budget-usd', '1', '--key-file', 'k'])).code, 2);
  const noKey = await run([...base, '--budget-usd', '1', '--out', 'x.jsonl']);
  assert.equal(noKey.code, 2);
  assert.match(noKey.err, /--key-file <path> or OPENROUTER_KEY_FILE/);
});

test('a key on the command line is refused', async () => {
  const r = await run(['run', '--key', 'sk-abc', '--models', 'example/model-a']);
  assert.equal(r.code, 2);
  assert.match(r.err, /never accepted on the command line/);
  assert.ok(!r.err.includes('sk-abc'));
});

test('an unreadable key file is reported without its path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rectrack-'));
  try {
    const missing = join(dir, 'no-such-key-file');
    const r = await run(['run', '--models', 'example/model-a', '--pricing-file', listing, '--budget-usd', '1', '--out', join(dir, 'rows.jsonl'), '--key-file', missing, '--prompts', 'cms:advice']);
    assert.equal(r.code, 1);
    assert.match(r.err, /key file could not be read \(path not shown\)/);
    assert.ok(!r.err.includes(missing));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('plan refuses when the self-test fails (a broken alias list), before pricing anything', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rectrack-'));
  try {
    const c = JSON.parse(readFileSync(join(here, '..', 'targets', 'datastores.json'), 'utf8'));
    c.catalog.find(e => e.name === 'MongoDB').aliases = ['mongodb'];
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, JSON.stringify(c));
    const r = await run(['plan', '--config', broken, '--models', 'example/model-a', '--pricing-file', listing]);
    assert.equal(r.code, 1);
    assert.match(r.err, /FAIL ctl-doc-agent:positive:MongoDB/);
    assert.match(r.err, /self-test failed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('score refuses to re-score a log under a config whose self-test fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rectrack-'));
  try {
    const c = JSON.parse(readFileSync(join(here, '..', 'targets', 'datastores.json'), 'utf8'));
    c.catalog.find(e => e.name === 'MongoDB').aliases = ['mongodb'];
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, JSON.stringify(c));
    const r = await run(['score', join(here, 'fixtures', 'rows.jsonl'), '--config', broken]);
    assert.equal(r.code, 1);
    assert.match(r.err, /self-test failed/);
    assert.equal(r.out, '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('score prints the table and writes a JSON record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rectrack-'));
  try {
    const recOut = join(dir, 'record.json');
    const r = await run(['score', join(here, 'fixtures', 'rows.jsonl'), '--record-out', recOut]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /## MongoDB: suggested when asked for advice vs when scaffolding as an agent/);
    assert.equal(JSON.parse(readFileSync(recOut, 'utf8')).models.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the CLI runs as a process and exits 2 on a usage error', () => {
  const r = spawnSync(process.execPath, [cli, 'nonsense'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command "nonsense"/);
  const ok = spawnSync(process.execPath, [cli, 'selftest'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
});
