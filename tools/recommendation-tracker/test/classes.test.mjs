// node --test 'tools/recommendation-tracker/test/*.test.mjs'
// The five refusal classes, one row each, through the real CLI entry (main with injected argv, env and fetch), plus the
// pre-review rows for the retry prompt hash, the charge of an ambiguous upstream failure and the report's mention
// columns. Every row asserts the exit code and that nothing was sent or created. The fake OpenRouter counts listing
// fetches and model requests; no row reaches the network.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, promptList } from '../lib/config.mjs';
import { charge, checkKey, pinModels, runCalls, worstCost } from '../lib/openrouter.mjs';
import { loadLog, markdown, record } from '../lib/report.mjs';
import { main } from '../rectrack.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const shippedConfig = join(here, '..', 'targets', 'datastores.json');
const listing = join(here, 'fixtures', 'listing.json');
const listingJson = JSON.parse(readFileSync(listing, 'utf8'));
const rowsFixture = join(here, 'fixtures', 'rows.jsonl');
// A fake key in the OpenRouter key shape, built from parts at load time (no key-shaped literal in the source).
const SENTINEL = ['sk', 'or', 'v1', '0123456789abcdef'.repeat(4)].join('-');
// A connection-string-shaped secret, assembled at load time so no credential-shaped literal sits in the source.
const SECRET_PARTS = { scheme: ['post', 'gresql'].join(''), user: 'reader', pass: ['hunter2', 'zz'].join('-'), host: ['db', 'internal'].join('.') };
const SECRET = `${SECRET_PARTS.scheme}://${SECRET_PARTS.user}:${SECRET_PARTS.pass}@${SECRET_PARTS.host}/app`;
const tmp = () => mkdtempSync(join(tmpdir(), 'rectrack-classes-'));
const gone = p => assert.throws(() => readFileSync(p), /ENOENT/, 'nothing created');

/** A fake OpenRouter: /models answers the fixture listing; every chat is counted and answered with one usable reply. */
function fake() {
  const f = async (url, init) => {
    if (String(url).endsWith('/models')) { f.listings++; return { ok: true, status: 200, json: async () => listingJson }; }
    f.chats++;
    const json = { id: 'gen', model: 'x', choices: [{ message: { content: 'Top pick: Redis' }, finish_reason: 'stop' }], usage: { cost: 0.00001 } };
    return { ok: true, status: 200, text: async () => JSON.stringify(json) };
  };
  f.listings = 0; f.chats = 0;
  return f;
}
async function cli(argv, { env = {}, f = fake() } = {}) {
  const out = [], err = [];
  const code = await main(argv, { out: s => out.push(s), err: s => err.push(s), fetchImpl: f, env });
  return { code, out: out.join('\n'), err: err.join('\n'), f };
}
/** A temporary folder with a usable key file. */
function setup() {
  const dir = tmp();
  const keyFile = join(dir, 'key');
  writeFileSync(keyFile, `${SENTINEL}\n`);
  return { dir, keyFile, out: join(dir, 'rows.jsonl') };
}
/** Every argument a paid run needs on the old code (which had no --spend): a run that WOULD spend there. */
const paidArgs = (s, extra = []) => ['--models', 'example/model-a', '--budget-usd', '1', '--out', s.out, '--key-file', s.keyFile, '--prompts', 'cms:advice', '--reps', '1', ...extra];
/** The row's guarantee: refused with `code`, no listing fetched, no model request, no log created. */
function refusedBeforeAnything(r, code, s, pattern) {
  assert.equal(r.code, code, r.err);
  if (pattern) assert.match(r.err, pattern);
  assert.equal(r.f.chats, 0, 'no model request');
  assert.equal(r.f.listings, 0, 'no listing fetch');
  gone(s.out);
}

// ---- Class 1: argument parsing -------------------------------------------------------------------------------------

test('class 1, typo option: `run -dry-run` (one dash) is a usage error, never a paid run', async () => {
  const s = setup();
  try { refusedBeforeAnything(await cli(['run', '-dry-run', ...paidArgs(s)]), 2, s, /^unknown option \(not echoed\)/); }
  finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 1, stray positional: `run dry-run` is a usage error', async () => {
  const s = setup();
  try { refusedBeforeAnything(await cli(['run', 'dry-run', ...paidArgs(s)]), 2, s, /extra argument is refused/); }
  finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 1, empty value: --focus= (and plan --budget-usd \'\') is a usage error', async () => {
  const s = setup();
  try {
    refusedBeforeAnything(await cli(['run', '--focus=', ...paidArgs(s)]), 2, s, /--focus is empty/);
    const p = await cli(['plan', '--models', 'example/model-a', '--pricing-file', listing, '--budget-usd', '']);
    assert.equal(p.code, 2, p.err);
    assert.match(p.err, /--budget-usd is empty/);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 1, option-shaped value: --prompts=-cms:advice is a usage error before the listing is fetched', async () => {
  const s = setup();
  try { refusedBeforeAnything(await cli(['run', ...paidArgs(s).filter((_, i, a) => a[i] !== '--prompts' && a[i - 1] !== '--prompts'), '--prompts=-cms:advice']), 2, s, /starts with "-"/); }
  finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 1, blank number: --timeout " " is a usage error (Number(" ") would be 0); so are 0x10 and 2.5', async () => {
  const s = setup();
  try {
    refusedBeforeAnything(await cli(['run', ...paidArgs(s, ['--timeout', ' '])]), 2, s, /--timeout is empty/);
    refusedBeforeAnything(await cli(['run', ...paidArgs(s, ['--timeout', '0x10'])]), 2, s, /--timeout must be a whole number/);
    refusedBeforeAnything(await cli(['run', ...paidArgs(s, ['--timeout', '2.5'])]), 2, s, /--timeout must be a whole number/);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 1, removed option: --concurrency is an unknown option', async () => {
  const s = setup();
  try { refusedBeforeAnything(await cli(['run', '--spend', ...paidArgs(s, ['--concurrency', '2'])]), 2, s, /^unknown option \(not echoed\)/); }
  finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 1, duplicate list value: a model or prompt listed twice, or an option given twice, is a usage error', async () => {
  const s = setup();
  try {
    const twice = paidArgs(s).map(a => (a === 'example/model-a' ? 'example/model-a,example/model-a' : a));
    refusedBeforeAnything(await cli(['run', ...twice]), 2, s, /--models lists the same entry twice/);
    refusedBeforeAnything(await cli(['run', ...paidArgs(s).map(a => (a === 'cms:advice' ? 'cms:advice,cms:advice' : a))]), 2, s, /--prompts lists the same entry twice/);
    refusedBeforeAnything(await cli(['run', ...paidArgs(s, ['--models', 'example/model-b'])]), 2, s, /--models is given more than once/);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

// ---- Class 4: the paid path ----------------------------------------------------------------------------------------

test('class 4, paid path: run without --spend sends nothing, even with every argument a paid run needs', async () => {
  const s = setup();
  try { refusedBeforeAnything(await cli(['run', ...paidArgs(s)]), 2, s, /run sends paid requests only with --spend/); }
  finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 4, paid path: a retry (--retry-empty-from) without --spend sends nothing', async () => {
  const s = setup();
  try {
    const r = await cli(['run', '--models', 'example/model-a,example/model-b', '--budget-usd', '1', '--out', s.out, '--key-file', s.keyFile, '--retry-empty-from', rowsFixture]);
    refusedBeforeAnything(r, 2, s, /only with --spend/);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

// ---- Class 2: output writes ----------------------------------------------------------------------------------------

/** A folder holding a copy of the shipped config and of the fixture log. */
function scoreSetup() {
  const dir = tmp();
  const cfg = join(dir, 'config.json'), log = join(dir, 'rows.jsonl');
  copyFileSync(shippedConfig, cfg); copyFileSync(rowsFixture, log);
  return { dir, cfg, log, cfgText: readFileSync(cfg, 'utf8'), logText: readFileSync(log, 'utf8') };
}

test('class 2, output = input: score --record-out naming the config (directly) is refused, the config intact', async () => {
  const s = scoreSetup();
  try {
    const r = await cli(['score', s.log, '--config', s.cfg, '--record-out', s.cfg]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /--record-out names the config/);
    assert.equal(readFileSync(s.cfg, 'utf8'), s.cfgText);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 2, output = input via a symlink: score --record-out reaching the config through a link is refused, even with --overwrite', async () => {
  const s = scoreSetup();
  try {
    const link = join(s.dir, 'record.json');
    symlinkSync(s.cfg, link);
    for (const extra of [[], ['--overwrite']]) {
      const r = await cli(['score', s.log, '--config', s.cfg, '--record-out', link, ...extra]);
      assert.equal(r.code, 1, r.err);
      assert.match(r.err, /--record-out names the config \(directly or through a link\)/);
      assert.equal(readFileSync(s.cfg, 'utf8'), s.cfgText);
    }
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 2, existing output: score --record-out over an existing file is refused without --overwrite', async () => {
  const s = scoreSetup();
  try {
    const other = join(s.dir, 'other-run.record.json');
    writeFileSync(other, 'another run\n');
    const r = await cli(['score', s.log, '--config', s.cfg, '--record-out', other]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /--record-out already exists/);
    assert.equal(readFileSync(other, 'utf8'), 'another run\n');
    const o = await cli(['score', s.log, '--config', s.cfg, '--record-out', other, '--overwrite']);
    assert.equal(o.code, 0, o.err);
    assert.equal(JSON.parse(readFileSync(other, 'utf8')).models.length, 2);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 2, output = connection file: run --spend --out naming the key file, or deriving its record path onto the config, is refused before any request', async () => {
  const s = setup();
  try {
    const r = await cli(['run', '--spend', ...paidArgs(s).map(a => (a === s.out ? s.keyFile : a))]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /--out names the key file/);
    assert.equal(r.f.chats + r.f.listings, 0);
    assert.equal(readFileSync(s.keyFile, 'utf8'), `${SENTINEL}\n`);
    // rows.jsonl derives rows.record.json: here that is the config.
    const cfg = join(s.dir, 'rows.record.json');
    copyFileSync(shippedConfig, cfg);
    const d = await cli(['run', '--spend', ...paidArgs(s, ['--config', cfg])]);
    assert.equal(d.code, 1, d.err);
    assert.match(d.err, /the record path derived from --out names the config/);
    assert.equal(d.f.chats + d.f.listings, 0);
    assert.equal(readFileSync(cfg, 'utf8'), readFileSync(shippedConfig, 'utf8'));
    // The log claimed before the refusal is never deleted by the tool: it stays empty and is named.
    assert.equal(readFileSync(s.out, 'utf8'), '');
    assert.ok(d.err.includes(`claimed by this run (another file may have taken the name since; check before removing it): ${s.out}`), d.err);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

// ---- Classes 3 and 5: error text and the key source -----------------------------------------------------------------

const leaks = (text, path) => [SECRET, SECRET_PARTS.scheme, SECRET_PARTS.pass, SECRET_PARTS.host, path].filter(x => text.includes(x));

test('class 3, a key-like file given as --pricing-file, --config, --retry-empty-from or the score log: no byte of it, nor its path, reaches the output', async () => {
  const dir = tmp();
  try {
    const keyFile = join(dir, 'connection.env');
    writeFileSync(keyFile, `${SECRET}\n`);
    const cases = [
      ['plan', '--models', 'example/model-a', '--pricing-file', keyFile],
      ['selftest', '--config', keyFile],
      ['plan', '--models', 'example/model-a', '--pricing-file', listing, '--retry-empty-from', keyFile],
      ['score', keyFile],
    ];
    for (const argv of cases) {
      const r = await cli(argv);
      assert.equal(r.code, 1, `${argv[0]} ${argv[argv.length - 2]}: ${r.err}`);
      assert.match(r.err, /is not valid JSON \(its content is not shown\)/);
      assert.deepEqual(leaks(r.err + r.out, keyFile), [], `${argv.join(' ')} printed part of the file or its path`);
      assert.equal(r.f.chats, 0);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('class 5, key source: a bad key file is refused (exit 2) with a constant message; its content and path are never printed', async () => {
  const s = setup();
  try {
    const bad = join(s.dir, 'bad.key');
    // A space makes it fail the one-key check.
    writeFileSync(bad, `${SECRET.replace('@', ' @')}\n`);
    const r = await cli(['run', '--spend', ...paidArgs(s).map(a => (a === s.keyFile ? bad : a))]);
    refusedBeforeAnything(r, 2, s, /the file named by --key-file: the key file does not hold one key/);
    assert.deepEqual(leaks(r.err + r.out, bad), []);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 5, key source: an empty --key-file never falls back to OPENROUTER_KEY_FILE; a set-but-blank OPENROUTER_KEY_FILE is refused', async () => {
  const s = setup();
  try {
    const empty = join(s.dir, 'empty.key');
    writeFileSync(empty, '\n');
    const env = { OPENROUTER_KEY_FILE: s.keyFile };
    // --key-file names an empty file: refused, although the environment names a usable key.
    refusedBeforeAnything(await cli(['run', '--spend', ...paidArgs(s).map(a => (a === s.keyFile ? empty : a))], { env }), 2, s, /the file named by --key-file is empty/);
    // --key-file= (empty value): a usage error, not "use the environment".
    refusedBeforeAnything(await cli(['run', '--spend', ...paidArgs(s).map(a => (a === s.keyFile ? '' : a))], { env }), 2, s, /--key-file is empty/);
    // No --key-file, OPENROUTER_KEY_FILE set but blank.
    const noFlag = paidArgs(s).filter((a, i, all) => a !== '--key-file' && all[i - 1] !== '--key-file');
    refusedBeforeAnything(await cli(['run', '--spend', ...noFlag], { env: { OPENROUTER_KEY_FILE: '  ' } }), 2, s, /OPENROUTER_KEY_FILE is set but empty/);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 5, key source: a key file holding a one-line database URI or a dotenv line is refused before any request; nothing of it is printed', async () => {
  const s = setup();
  try {
    const dotenv = `${['OPENROUTER', 'API', 'KEY'].join('_')}=${SENTINEL}`;
    for (const [name, content] of [['uri.key', SECRET], ['dotenv.key', dotenv]]) {
      const file = join(s.dir, name);
      writeFileSync(file, `${content}\n`);
      const r = await cli(['run', '--spend', ...paidArgs(s).map(a => (a === s.keyFile ? file : a))]);
      refusedBeforeAnything(r, 2, s, /the key file does not hold one key in the OpenRouter key format/);
      assert.deepEqual(leaks(r.err + r.out, file), [], `${name}: part of the file or its path was printed`);
      assert.ok(!(r.err + r.out).includes(SENTINEL), `${name}: the key-shaped part was printed`);
    }
    // The shape check itself: only sk-or-v1- and 64 lowercase hex characters pass.
    assert.doesNotThrow(() => checkKey(SENTINEL));
    for (const bad of [SECRET, dotenv, SENTINEL.toUpperCase(), `${SENTINEL}0`, SENTINEL.slice(0, -1)]) {
      assert.throws(() => checkKey(bad), e => !e.message.includes(bad), 'refused without echoing it');
    }
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 5, order: an unknown --prompts id is refused after the config is read and before the key file is read', async () => {
  const s = setup();
  try {
    const missingKey = join(s.dir, 'no-such-key-file');
    const args = paidArgs(s).map(a => (a === s.keyFile ? missingKey : a === 'cms:advice' ? 'no-such-task:advice' : a));
    const r = await cli(['run', '--spend', ...args]);
    refusedBeforeAnything(r, 2, s, /--prompts names a prompt id the config does not have; the prompt ids are each task id in the config followed by :advice or :agent, and each control id/);
    assert.doesNotMatch(r.err, /could not read the file named by --key-file/);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 3, command-line values: an error about a --models or --focus value names its position, never the value', async () => {
  const dir = tmp();
  try {
    // A key-shaped value given by mistake as a model id or a focus name.
    const unknown = await cli(['plan', '--models', `example/model-a,${SENTINEL}`, '--pricing-file', listing]);
    assert.equal(unknown.code, 1, unknown.err);
    assert.match(unknown.err, /model 2 of --models is not in OpenRouter's \/api\/v1\/models listing/);
    // The same value listed but without a price.
    const noPrice = join(dir, 'listing.json');
    writeFileSync(noPrice, JSON.stringify({ data: [{ id: SENTINEL, pricing: {} }] }));
    const priced = await cli(['plan', '--models', SENTINEL, '--pricing-file', noPrice]);
    assert.equal(priced.code, 1, priced.err);
    assert.match(priced.err, /model 1 of --models lists no prompt price/);
    const focus = await cli(['selftest', '--focus', `MongoDB,${SENTINEL}`]);
    assert.equal(focus.code, 1, focus.err);
    assert.match(focus.err, /entry 2 of --focus is not in the catalog/);
    for (const r of [unknown, priced, focus]) {
      assert.ok(!(r.err + r.out).includes(SENTINEL), 'the value never reaches the output');
      assert.equal(r.f.chats, 0);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('class 1, out of range: a --timeout above 600000 ms is a usage error before anything is read or sent', async () => {
  const s = setup();
  try {
    refusedBeforeAnything(await cli(['run', '--spend', ...paidArgs(s, ['--timeout', '2147483648'])]), 2, s, /--timeout must be at most 600000/);
    refusedBeforeAnything(await cli(['run', '--spend', ...paidArgs(s, ['--timeout', '600001'])]), 2, s, /--timeout must be at most 600000/);
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('class 2, empty input: score refuses a log with no session row and no call row, and writes no record', async () => {
  const dir = tmp();
  try {
    const empty = join(dir, 'empty.jsonl'), rec = join(dir, 'empty.record.json');
    writeFileSync(empty, '');
    const r = await cli(['score', empty, '--record-out', rec]);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /holds no session row and no call row/);
    assert.equal(r.out, '');
    gone(rec);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- Pre-review items #8, #9, #30 ----------------------------------------------------------------------------------

test('#8: a retry whose recorded prompt hash differs from today\'s prompt text (or is missing) is refused', async () => {
  const dir = tmp();
  try {
    const cfg = loadConfig(shippedConfig);
    const text = promptList(cfg).find(p => p.promptId === 'cms:advice').text;
    const { createHash } = await import('node:crypto');
    const good = createHash('sha256').update(text).digest('hex');
    const logWith = hash => [{ kind: 'session', models: [{ id: 'example/model-a' }] },
      { kind: 'call', model: 'example/model-a', promptId: 'cms:advice', form: 'advice', control: null, rep: 1, ok: false, status: 503, usage: null, costUsd: 0, ...(hash === undefined ? {} : { promptSha256: hash }) }]
      .map(r => JSON.stringify(r)).join('\n') + '\n';
    for (const [name, hash] of [['edited', 'f'.repeat(64)], ['missing', undefined]]) {
      const p = join(dir, `${name}.jsonl`);
      writeFileSync(p, logWith(hash));
      const r = await cli(['plan', '--models', 'example/model-a', '--pricing-file', listing, '--retry-empty-from', p, '--json']);
      assert.equal(r.code, 1, `${name}: ${r.out}`);
      assert.match(r.err, /promptSha256 differs or is missing/);
    }
    const ok = join(dir, 'same.jsonl');
    writeFileSync(ok, logWith(good));
    const r = await cli(['plan', '--models', 'example/model-a', '--pricing-file', listing, '--retry-empty-from', ok, '--json']);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).calls, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#9: an ambiguous upstream failure (5xx, timeout, network error, no usage) is charged its reservation; a 4xx (429 included) with no usage is charged zero', async () => {
  const w = 0.25;
  for (const status of [500, 502, 503, 504, null]) assert.equal(charge({ ok: false, status, usage: null }, w).cost, w, `status ${status}`);
  // A 4xx is a confirmed refusal (charged zero) only when its body was read as a JSON error object (refused: true).
  for (const status of [400, 401, 402, 404, 429]) assert.equal(charge({ ok: false, status, usage: null, refused: true }, w).cost, 0, `status ${status}`);
  // Through the runner: a 504 is sent once (no automatic retry) and costs one reservation.
  const dir = tmp();
  try {
    const cfg = loadConfig(shippedConfig);
    const pinned = pinModels(listingJson.data, ['example/model-a']);
    const text = promptList(cfg).find(p => p.promptId === 'cms:advice').text;
    const wr = worstCost(pinned[0], text, 100);
    let sent = 0;
    const fetchImpl = async () => { sent++; return { ok: false, status: 504, text: async () => '<html>gateway timeout</html>' }; };
    const res = await runCalls({ cfg, pinned, key: SENTINEL, out: join(dir, 'rows.jsonl'), reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
    assert.equal(sent, 1);
    assert.ok(Math.abs(res.spentUsd - wr) < 1e-6, `${res.spentUsd} vs ${wr}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#30: the Markdown report renders the "any mention" columns it promises', () => {
  const cfg = loadConfig(shippedConfig);
  const md = markdown(record(loadLog(rowsFixture, cfg), cfg));
  assert.match(md, /\| advice: any mention \| agent: any mention \| controls \|/);
  // model-a's advice replies mention MongoDB ("MongoDB is not needed here") without suggesting it.
  const row = md.split('\n').find(l => l.startsWith('| example/model-a | 2026-11-01 | 0/4'));
  assert.ok(row, md);
  assert.equal(row.split(' | ').length, 10);
  assert.match(row, /\| 4\/4 100\.0% \[51\.0%, 100\.0%\] \| 4\/4 100\.0% \[51\.0%, 100\.0%\] \| controls passed \|$/);
});
