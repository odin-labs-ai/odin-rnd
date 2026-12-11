// node --test 'tools/recommendation-tracker/test/*.test.mjs'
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
const listingText = readFileSync(listing, 'utf8');

/**
 * A fake OpenRouter: /models answers with the fixture listing; /chat/completions answers with `chat(n)` (n counts from
 * 1), or fails the test when `chat` is not given. Records every chat request in `f.chats`.
 */
function fakeOpenRouter(chat = null) {
  const f = async (url, init) => {
    if (String(url).endsWith('/models')) return { ok: true, status: 200, json: async () => JSON.parse(listingText) };
    // Recorded before anything else, so a request is counted even when it is refused below.
    // The runner sends its body as a one-shot stream (see call() in lib/openrouter.mjs): read it as the transport would.
    f.chats.push(JSON.parse(await new Response(init.body).text()));
    if (!chat) throw new Error(`a model request was sent in a test that must send none: ${url}`);
    const { status = 200, json } = chat(f.chats.length);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) };
  };
  f.chats = [];
  return f;
}
const reply = text => () => ({ json: { id: 'gen', model: 'x', choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { cost: 0.00001 } } });

async function run(argv, env = {}, fetchImpl = noNetwork) {
  const out = [], err = [];
  const code = await main(argv, { out: s => out.push(s), err: s => err.push(s), fetchImpl, env });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** A temporary directory holding a fake key file. */
function keyDir() {
  const dir = mkdtempSync(join(tmpdir(), 'rectrack-'));
  const keyFile = join(dir, 'key');
  // A fake key in the OpenRouter key shape, built from parts at load time (no key-shaped literal in the source).
  writeFileSync(keyFile, `${['sk', 'or', 'v1', '0123456789abcdef'.repeat(4)].join('-')}\n`);
  return { dir, keyFile };
}

test('selftest exits 0 on the shipped config', async () => {
  const r = await run(['selftest']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /self-test passed: 24\/24 checks, config sha256 [0-9a-f]{12}$/);
});

test('plan prints calls and the estimated worst-case cost without a key or a model request', async () => {
  const r = await run(['plan', '--models', 'example/model-a,example/model-b', '--reps', '2', '--max-tokens', '2000', '--budget-usd', '0.5', '--pricing-file', listing]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /40 prompts, 2 reps, max_tokens 2000/);
  assert.match(r.out, /total: 160 calls, estimated worst case \$/);
  assert.match(r.out, /budget \$0\.5: (fits|below the estimated worst case)/);
  assert.match(r.out, /dry run: no key read, no model called, nothing written/);
  // Without --pricing-file, plan reads the live listing (here the fake /models) and sends no model request.
  const f = fakeOpenRouter();
  const d = await run(['plan', '--models', 'example/model-a', '--json'], {}, f);
  assert.equal(d.code, 0, d.err);
  assert.equal(JSON.parse(d.out).calls, 120);
  assert.equal(f.chats.length, 0);
});

test('run without --spend sends nothing, even with every other run argument; --spend takes no value and the old --dry-run is unknown', async () => {
  const { dir, keyFile } = keyDir();
  try {
    for (const extra of [[], ['--dry-run'], ['--spend=true'], ['--spend=']]) {
      const f = fakeOpenRouter(reply('Top pick: Redis'));
      const out = join(dir, `rows-${extra.join('').replace(/\W/g, '') || 'none'}.jsonl`);
      const r = await run(['run', ...extra, '--models', 'example/model-a', '--budget-usd', '1', '--out', out, '--key-file', keyFile, '--prompts', 'cms:advice'], {}, f);
      assert.equal(r.code, 2, `${extra.join(' ')}: ${r.err}`);
      assert.match(r.err, extra.length ? /unknown option \(not echoed\)|--spend takes no value/ : /run sends paid requests only with --spend/);
      assert.equal(f.chats.length, 0);
      assert.throws(() => readFileSync(out), /ENOENT/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unknown option (a typo of a switch) is a usage error before any request: --dry_run=true does not run', async () => {
  const { dir, keyFile } = keyDir();
  try {
    for (const typo of ['--dry_run=true', '--dryrun', '--budget=1', '--spnd']) {
      const f = fakeOpenRouter(reply('Top pick: Redis'));
      const out = join(dir, `rows-${typo.replace(/\W/g, '')}.jsonl`);
      const r = await run(['run', '--spend', typo, '--models', 'example/model-a', '--budget-usd', '1', '--out', out, '--key-file', keyFile, '--prompts', 'cms:advice'], {}, f);
      assert.equal(r.code, 2, `${typo}: ${r.err}`);
      assert.match(r.err, /unknown option/);
      assert.equal(f.chats.length, 0);
      assert.throws(() => readFileSync(out), /ENOENT/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('run refuses a local pricing file: a paid run prices its reservations from the live listing only', async () => {
  const { dir, keyFile } = keyDir();
  try {
    const f = fakeOpenRouter(reply('Top pick: Redis'));
    const out = join(dir, 'rows.jsonl');
    const r = await run(['run', '--spend', '--models', 'example/model-a', '--pricing-file', listing, '--budget-usd', '1', '--out', out, '--key-file', keyFile, '--prompts', 'cms:advice'], {}, f);
    assert.equal(r.code, 2);
    assert.match(r.err, /--pricing-file is accepted by plan/);
    assert.equal(f.chats.length, 0);
    assert.throws(() => readFileSync(out), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('run refuses without --budget-usd, --out or a key file, before any network access', async () => {
  const base = ['run', '--spend', '--models', 'example/model-a'];
  assert.equal((await run([...base, '--out', 'x.jsonl', '--key-file', 'k'])).code, 2);
  assert.equal((await run([...base, '--budget-usd', '1', '--key-file', 'k'])).code, 2);
  const noKey = await run([...base, '--budget-usd', '1', '--out', 'x.jsonl']);
  assert.equal(noKey.code, 2);
  assert.match(noKey.err, /--key-file <path> or OPENROUTER_KEY_FILE/);
});

test('a run writes its log, record and report and exits 0 when at least one reply is usable', async () => {
  const { dir, keyFile } = keyDir();
  try {
    const f = fakeOpenRouter(reply('Top pick: Redis'));
    const out = join(dir, 'rows.jsonl');
    const r = await run(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', out, '--key-file', keyFile, '--prompts', 'cms:advice,cms:agent', '--reps', '1'], {}, f);
    assert.equal(r.code, 0, r.err);
    assert.equal(f.chats.length, 2);
    assert.match(readFileSync(join(dir, 'rows.report.md'), 'utf8'), /# Recommendation tracker/);
    assert.equal(JSON.parse(readFileSync(join(dir, 'rows.record.json'), 'utf8')).log.spentUsd, 0.00002);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('two log names that derive the same record and report (trial, trial.jsonl) cannot overwrite the first run\'s reports', async () => {
  const { dir, keyFile } = keyDir();
  try {
    const args = out => ['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', out, '--key-file', keyFile, '--prompts', 'cms:advice', '--reps', '1'];
    const f1 = fakeOpenRouter(reply('Top pick: Redis'));
    assert.equal((await run(args(join(dir, 'trial')), {}, f1)).code, 0);
    const recordPath = join(dir, 'trial.record.json'), reportPath = join(dir, 'trial.report.md');
    const before = [readFileSync(recordPath, 'utf8'), readFileSync(reportPath, 'utf8')];
    const f2 = fakeOpenRouter(reply('Top pick: MongoDB'));
    const r = await run(args(join(dir, 'trial.jsonl')), {}, f2);
    assert.equal(r.code, 1);
    assert.match(r.err, /already exists/);
    assert.equal(f2.chats.length, 0, 'the second run is refused before any model request');
    assert.deepEqual([readFileSync(recordPath, 'utf8'), readFileSync(reportPath, 'utf8')], before);
    // The second run's log was claimed before its record path was refused: it stays (empty) and is named.
    assert.equal(readFileSync(join(dir, 'trial.jsonl'), 'utf8'), '');
    assert.ok(r.err.includes(`claimed by this run (another file may have taken the name since; check before removing it): ${join(dir, 'trial.jsonl')}`), r.err);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a retry plan shows exactly the calls the paid retry sends, at their original reps, whatever --reps says', async () => {
  const { dir, keyFile } = keyDir();
  try {
    const prior = join(here, 'fixtures', 'rows.jsonl');
    const models = 'example/model-a,example/model-b';
    const plan = await run(['plan', '--models', models, '--reps', '1', '--pricing-file', listing, '--retry-empty-from', prior, '--json']);
    assert.equal(plan.code, 0, plan.err);
    const planned = JSON.parse(plan.out);
    // The fixture log has two failed or empty cells: model-b user-profiles:agent rep 2 and model-b cms:advice rep 1.
    assert.equal(planned.calls, 2);
    const f = fakeOpenRouter(reply('Top pick: Redis'));
    const out = join(dir, 'retry.jsonl');
    const r = await run(['run', '--spend', '--models', models, '--reps', '1', '--budget-usd', '1', '--out', out, '--key-file', keyFile, '--retry-empty-from', prior], {}, f);
    assert.equal(r.code, 0, r.err);
    assert.equal(f.chats.length, planned.calls);
    const calls = readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.kind === 'call');
    assert.deepEqual(calls.map(c => `${c.model} ${c.promptId} r${c.rep}`).sort(), ['example/model-b cms:advice r1', 'example/model-b user-profiles:agent r2']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a run with no usable reply exits 1 and keeps its log, record and report', async () => {
  const { dir, keyFile } = keyDir();
  try {
    // The budget stops the run before its first call.
    const f = fakeOpenRouter(reply('Top pick: Redis'));
    const out = join(dir, 'tiny.jsonl');
    const r = await run(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '0.0000001', '--out', out, '--key-file', keyFile, '--prompts', 'cms:advice'], {}, f);
    assert.equal(r.code, 1);
    assert.match(r.err, /no usable reply \(the budget stopped the run before its first call\)/);
    assert.equal(f.chats.length, 0);
    assert.deepEqual(readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).kind), ['session', 'budget-stop', 'end']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'tiny.record.json'), 'utf8')).models[0].calls, 0);
    assert.match(readFileSync(join(dir, 'tiny.report.md'), 'utf8'), /stopped by budget/);
    // Every model request fails (a non-retryable upstream error).
    const g = fakeOpenRouter(() => ({ status: 400, json: { error: { message: 'bad request' } } }));
    const out2 = join(dir, 'failed.jsonl');
    const r2 = await run(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', out2, '--key-file', keyFile, '--prompts', 'cms:advice,cms:agent', '--reps', '1'], {}, g);
    assert.equal(r2.code, 1);
    assert.match(r2.err, /no usable reply \(every call failed or came back empty\)/);
    assert.equal(g.chats.length, 2);
    assert.equal(JSON.parse(readFileSync(join(dir, 'failed.record.json'), 'utf8')).models[0].failed, 2);
    // Every reply comes back empty.
    const h = fakeOpenRouter(reply('   '));
    const r3 = await run(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', join(dir, 'empty.jsonl'), '--key-file', keyFile, '--prompts', 'cms:advice', '--reps', '1'], {}, h);
    assert.equal(r3.code, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a key on the command line is refused', async () => {
  const r = await run(['run', '--key', 'cli-sentinel-abc', '--models', 'example/model-a']);
  assert.equal(r.code, 2);
  assert.match(r.err, /never accepted on the command line/);
  assert.ok(!r.err.includes('cli-sentinel-abc'));
});

test('an unreadable key file is refused (exit 2) without its path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rectrack-'));
  try {
    const missing = join(dir, 'no-such-key-file');
    const r = await run(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', join(dir, 'rows.jsonl'), '--key-file', missing, '--prompts', 'cms:advice']);
    assert.equal(r.code, 2);
    assert.match(r.err, /could not read the file named by --key-file \(path not shown\)/);
    assert.ok(!r.err.includes(missing));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('plan refuses when the self-test fails (a broken alias list), before pricing anything', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rectrack-'));
  try {
    const c = JSON.parse(readFileSync(join(here, '..', 'targets', 'datastores.json'), 'utf8'));
    c.catalog.find(e => e.name === 'MongoDB').aliases = ['mongodb'];
    // A credential pasted into the config's name by mistake: it must never reach stderr.
    const SENTINEL = ['sk', 'or', 'v1', 'c'.repeat(64)].join('-');
    c.name = SENTINEL;
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, JSON.stringify(c));
    const r = await run(['plan', '--config', broken, '--models', 'example/model-a', '--pricing-file', listing]);
    assert.equal(r.code, 1);
    assert.match(r.err, /^self-test failed \(\d+ of \d+ checks\): the scorer or the aliases of the config are broken; nothing was called/);
    assert.ok(!(r.err + r.out).includes(SENTINEL.slice(0, 16)), 'the config name is not printed');
    assert.ok(!r.err.includes('ctl-doc-agent') && !r.err.includes('MongoDB'), 'no config id or product name is printed');
    // The diagnostic command still names the failing check (on stdout, when asked for), and not the config's name.
    const st = await run(['selftest', '--config', broken]);
    assert.equal(st.code, 1);
    assert.match(st.out, /FAIL ctl-doc-agent:positive:MongoDB/);
    assert.ok(!(st.out + st.err).includes(SENTINEL.slice(0, 16)), 'selftest prints no config name');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the config name never reaches stdout or stderr: plan, run, score and selftest, passing or failing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rectrack-'));
  const cleanups = [dir];
  try {
    // A credential pasted into the config's name by mistake.
    const SENTINEL = ['sk', 'or', 'v1', 'd'.repeat(64)].join('-');
    const c = JSON.parse(readFileSync(join(here, '..', 'targets', 'datastores.json'), 'utf8'));
    c.name = SENTINEL;
    const cfgPath = join(dir, 'named.json');
    writeFileSync(cfgPath, JSON.stringify(c));
    const kd = keyDir(), { keyFile } = kd;
    cleanups.push(kd.dir);
    const f = fakeOpenRouter(reply('Top pick: Redis'));
    const runs = {
      selftest: await run(['selftest', '--config', cfgPath]),
      plan: await run(['plan', '--config', cfgPath, '--models', 'example/model-a', '--pricing-file', listing]),
      planJson: await run(['plan', '--config', cfgPath, '--models', 'example/model-a', '--pricing-file', listing, '--json']),
      run: await run(['run', '--spend', '--config', cfgPath, '--models', 'example/model-a', '--budget-usd', '1', '--out', join(dir, 'rows.jsonl'), '--key-file', keyFile, '--prompts', 'cms:advice', '--reps', '1'], {}, f),
      score: await run(['score', join(here, 'fixtures', 'rows.jsonl'), '--config', cfgPath]),
      scoreJson: await run(['score', join(here, 'fixtures', 'rows.jsonl'), '--config', cfgPath, '--json']),
    };
    for (const [name, r] of Object.entries(runs)) {
      assert.equal(r.code, 0, `${name}: ${r.err}`);
      assert.ok(!(r.out + r.err).includes(SENTINEL.slice(0, 16)), `${name}: the config name reached the output`);
    }
    // Nor the files the run wrote.
    for (const file of ['rows.jsonl', 'rows.record.json', 'rows.report.md']) {
      assert.ok(!readFileSync(join(dir, file), 'utf8').includes(SENTINEL.slice(0, 16)), `${file} holds the config name`);
    }
    // A failing self-test: plan, run, score and selftest all stay silent about the name.
    c.catalog.find(e => e.name === 'MongoDB').aliases = ['mongodb'];
    writeFileSync(cfgPath, JSON.stringify(c));
    for (const argv of [['selftest', '--config', cfgPath], ['plan', '--config', cfgPath, '--models', 'example/model-a', '--pricing-file', listing],
      ['run', '--spend', '--config', cfgPath, '--models', 'example/model-a', '--budget-usd', '1', '--out', join(dir, 'b.jsonl'), '--key-file', keyFile],
      ['score', join(here, 'fixtures', 'rows.jsonl'), '--config', cfgPath]]) {
      const r = await run(argv, {}, fakeOpenRouter());
      assert.equal(r.code, 1, `${argv[0]}: ${r.err}`);
      assert.ok(!(r.out + r.err).includes(SENTINEL.slice(0, 16)), `${argv[0]} (failing self-test): the config name reached the output`);
    }
  } finally { for (const d of cleanups) rmSync(d, { recursive: true, force: true }); }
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
  assert.match(r.stderr, /unknown command; the commands are selftest, plan, run and score/);
  const ok = spawnSync(process.execPath, [cli, 'selftest'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
});

test('an unknown command is never echoed, and an inherited property name is not a command', async () => {
  // A key pasted into the command position by mistake.
  const pasted = ['sk', 'or', 'v1', 'e'.repeat(64)].join('-');
  for (const cmd of [pasted, 'constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const r = await run([cmd]);
    assert.equal(r.code, 2, `${cmd}: ${r.err}`);
    assert.match(r.err, /^unknown command; the commands are selftest, plan, run and score/);
    assert.ok(!r.err.includes(pasted.slice(0, 16)), 'the pasted text is not printed');
  }
  // The same key pasted as an option (with one or two dashes, with or without a value) is not echoed either.
  for (const arg of [`--${pasted}`, `-${pasted}`, `--${pasted}=x`, `--x${pasted.slice(0, 20)}`]) {
    const r = await run(['plan', arg, '--models', 'example/model-a', '--pricing-file', listing]);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /^unknown option \(not echoed\); the options are listed below/);
    assert.ok(!r.err.includes(pasted.slice(0, 16)), `${arg.slice(0, 12)}…: the option text is not printed`);
  }
});
