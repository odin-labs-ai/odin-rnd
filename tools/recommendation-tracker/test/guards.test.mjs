// node --test 'tools/recommendation-tracker/test/*.test.mjs'
// Spend and evidence guards: listing prices, empty selectors, the retry log's session rule and queue, the plan's budget
// decision, score's record path, and the report's interval label. Every fetch is a fake: no network, no key, no spend.
import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { buildPlan, buildQueue, pinModels } from '../lib/openrouter.mjs';
import { loadLog, markdown, record } from '../lib/report.mjs';
import { main } from '../rectrack.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig(join(here, '..', 'targets', 'datastores.json'));
const listingJson = JSON.parse(readFileSync(join(here, 'fixtures', 'listing.json'), 'utf8'));
const rowsFixture = join(here, 'fixtures', 'rows.jsonl');
// A fake key in the OpenRouter key shape, built from parts at load time (no key-shaped literal in the source).
const SENTINEL = ['sk', 'or', 'v1', '0123456789abcdef'.repeat(4)].join('-');
const tmp = () => mkdtempSync(join(tmpdir(), 'rectrack-'));

/** A fake OpenRouter: /models answers `listing`; every chat request is counted, and answered by `chat(n)`. */
function fakeOpenRouter(chat, listing = listingJson) {
  const f = async (url, init) => {
    if (String(url).endsWith('/models')) { f.listings++; return { ok: true, status: 200, json: async () => listing }; }
    // The runner sends its body as a one-shot stream: read it as the transport would.
    f.chats.push(JSON.parse(await new Response(init.body).text()));
    const { status = 200, json } = chat(f.chats.length);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) };
  };
  f.chats = []; f.listings = 0;
  return f;
}
const okReply = (text, cost = 0) => ({ json: { id: 'gen', model: 'x', choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { cost } } });

async function cli(argv, fetchImpl) {
  const out = [], err = [];
  const code = await main(argv, { out: s => out.push(s), err: s => err.push(s), fetchImpl, env: {} });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
function keyDir() {
  const dir = tmp();
  writeFileSync(join(dir, 'key'), `${SENTINEL}\n`);
  return { dir, keyFile: join(dir, 'key') };
}

test('a retry never builds the ordinary queue: --reps is not read when a retry log is given', () => {
  const pinned = pinModels(listingJson.data, ['example/model-a', 'example/model-b']);
  // Any comparison with this value throws, so the test fails if the ordinary rep loop runs at all.
  const reps = { valueOf() { throw new Error('reps was read in retry mode'); } };
  const built = buildQueue({ cfg, pinned, reps, retryEmptyFrom: readFileSync(rowsFixture, 'utf8') });
  assert.equal(built.queue.length, 2);
  assert.equal(built.prompts.length, 40);
});

test('F39: a price that is blank, false, a list or null is refused at pin time, never read as zero', () => {
  const entry = pricing => [{ id: 'x/m', pricing }];
  for (const bad of ['  ', '\t', false, [], null, {}, true]) {
    assert.throws(() => pinModels(entry({ prompt: bad, completion: bad }), ['x/m']), /prompt price/, `prompt ${JSON.stringify(bad)}`);
    assert.throws(() => pinModels(entry({ prompt: '0.000001', completion: bad }), ['x/m']), /completion price/, `completion ${JSON.stringify(bad)}`);
  }
  for (const bad of ['  ', false, []]) {
    assert.throws(() => pinModels(entry({ prompt: '0.000001', completion: '0.000002', request: bad }), ['x/m']), /request price/, `request ${JSON.stringify(bad)}`);
  }
  // Numbers and numeric strings, zero included, still pin.
  assert.deepEqual(pinModels(entry({ prompt: 0, completion: '0.000002', request: '0' }), ['x/m'])[0].pricing, { prompt: 0, completion: 0.000002, internal_reasoning: null, request: 0 });
});

test('F39: a run whose listing prices are whitespace is refused before any model request', async () => {
  const { dir, keyFile } = keyDir();
  try {
    const listing = { data: [{ id: 'example/model-a', pricing: { prompt: ' ', completion: ' ' } }] };
    const f = fakeOpenRouter(() => okReply('Top pick: Redis'), listing);
    const out = join(dir, 'rows.jsonl');
    const r = await cli(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', out, '--key-file', keyFile, '--prompts', 'cms:advice', '--reps', '1'], f);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /lists a prompt price that is not a number >= 0; the budget guard cannot bound it/);
    assert.ok(!r.err.includes('" "'), 'the listed value is not quoted');
    assert.equal(f.chats.length, 0);
    // The three empty outputs claimed before the refusal stay in place and are named; nothing is deleted.
    for (const p of [out, join(dir, 'rows.record.json'), join(dir, 'rows.report.md')]) {
      assert.equal(readFileSync(p, 'utf8'), '');
      assert.ok(r.err.includes(`claimed by this run (another file may have taken the name since; check before removing it): ${p}`), r.err);
    }
    assert.doesNotMatch(r.err, /remove it if unwanted/);
    // Rotation: while the listing fetch is pending, the claimed log is rotated away and another file takes its name;
    // then the listing fails. The replacement survives, and the diagnostic gives no advice to remove it.
    const out2 = join(dir, 'rot.jsonl');
    const rotating = async url => {
      if (String(url).endsWith('/models')) {
        renameSync(out2, join(dir, 'rot-rotated.jsonl'));
        writeFileSync(out2, 'another run\'s log\n');
        return { ok: false, status: 500, json: async () => ({}) };
      }
      throw new Error('no model request expected');
    };
    const rr = await cli(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', out2, '--key-file', keyFile, '--prompts', 'cms:advice', '--reps', '1'], rotating);
    assert.equal(rr.code, 1, rr.err);
    assert.equal(readFileSync(out2, 'utf8'), 'another run\'s log\n', 'the replacement survives');
    assert.ok(rr.err.includes(`claimed by this run (another file may have taken the name since; check before removing it): ${out2}`), rr.err);
    assert.doesNotMatch(rr.err, /remove it if unwanted/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F40: an explicitly empty --prompts or --retry-empty-from is a usage error before the listing is fetched or an output claimed', async () => {
  const { dir, keyFile } = keyDir();
  try {
    for (const selector of [['--prompts='], ['--prompts', ''], ['--prompts=,'], ['--retry-empty-from='], ['--retry-empty-from', '']]) {
      const f = fakeOpenRouter(() => okReply('Top pick: Redis', 0.00001));
      const out = join(dir, `rows-${f.listings}-${selector.join('').replace(/\W/g, '')}.jsonl`);
      const r = await cli(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--max-tokens', '100', '--out', out, '--key-file', keyFile, ...selector], f);
      assert.equal(r.code, 2, `${selector.join(' ')}: ${r.err}`);
      assert.match(r.err, /is empty/);
      assert.equal(f.listings, 0, 'the listing is not fetched');
      assert.equal(f.chats.length, 0, 'no model request');
      assert.throws(() => readFileSync(out), /ENOENT/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F41: score --record-out naming the input log is refused and the log is left intact', async () => {
  const dir = tmp();
  try {
    const log = join(dir, 'rows.jsonl');
    const original = readFileSync(rowsFixture, 'utf8');
    writeFileSync(log, original);
    const r = await cli(['score', log, '--record-out', log]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /--record-out names the log being scored/);
    assert.equal(readFileSync(log, 'utf8'), original);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F41: score --record-out reaching the input log through a symbolic or a hard link is refused', async () => {
  const dir = tmp();
  try {
    const log = join(dir, 'rows.jsonl');
    const original = readFileSync(rowsFixture, 'utf8');
    writeFileSync(log, original);
    const sym = join(dir, 'record-link.json'), hard = join(dir, 'record-hard.json');
    symlinkSync(log, sym);
    linkSync(log, hard);
    for (const target of [sym, hard]) {
      const r = await cli(['score', log, '--record-out', target]);
      assert.equal(r.code, 1, `${target}: ${r.err}`);
      assert.match(r.err, /--record-out names the log being scored/);
      assert.equal(readFileSync(log, 'utf8'), original);
    }
    // A new path beside the log is still fine.
    const fresh = join(dir, 'record.json');
    assert.equal((await cli(['score', log, '--record-out', fresh])).code, 0);
    assert.equal(JSON.parse(readFileSync(fresh, 'utf8')).models.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F42: a retry log that concatenates two sessions is refused before any cell is selected', () => {
  const pinned = pinModels(listingJson.data, ['example/model-a', 'example/model-b']);
  const one = readFileSync(rowsFixture, 'utf8');
  assert.throws(() => buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: one + one }), /holds 2 session rows/);
  // One session that lists the same failed cell twice is ambiguous too.
  const failed = one.split('\n').filter(Boolean).find(l => { const r = JSON.parse(l); return r.kind === 'call' && !r.ok; });
  assert.ok(failed, 'the fixture has a failed cell');
  assert.throws(() => buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: `${one}${failed}\n` }), /more than once/);
  // The fixture alone still gives its two cells.
  assert.equal(buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: one }).queue.length, 2);
});

test('F42: a paid retry from a concatenated two-session log sends nothing; its claimed outputs stay empty and are named', async () => {
  const { dir, keyFile } = keyDir();
  try {
    const twice = join(dir, 'twice.jsonl');
    const one = readFileSync(rowsFixture, 'utf8');
    writeFileSync(twice, one + one);
    const f = fakeOpenRouter(() => okReply('Top pick: Redis', 0.00001));
    const out = join(dir, 'retry.jsonl');
    const r = await cli(['run', '--spend', '--models', 'example/model-a,example/model-b', '--budget-usd', '1', '--out', out, '--key-file', keyFile, '--retry-empty-from', twice], f);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /holds 2 session rows/);
    assert.equal(f.chats.length, 0);
    // The outputs claimed before the refusal stay empty and are named, never deleted.
    assert.equal(readFileSync(out, 'utf8'), '');
    assert.ok(r.err.includes(`claimed by this run (another file may have taken the name since; check before removing it): ${out}`), r.err);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F44: the plan decides "fits" on the full-precision estimate: $0.0000004 against a $0.0000002 budget does not fit', () => {
  const pinned = pinModels([{ id: 'x/tiny', pricing: { prompt: '0', completion: '0', request: '0.0000004' } }], ['x/tiny']);
  const plan = buildPlan({ cfg, pinned, reps: 1, maxTokens: 100, budgetUsd: 0.0000002, only: new Set(['cms:advice']) });
  assert.equal(plan.calls, 1);
  assert.equal(plan.callsWithinBudget, 0);
  assert.equal(plan.fitsBudget, false, 'the runner refuses this call, so the plan must not say it fits');
  // At exactly the reservation it fits, and the two numbers agree.
  const atCost = buildPlan({ cfg, pinned, reps: 1, maxTokens: 100, budgetUsd: 0.0000004, only: new Set(['cms:advice']) });
  assert.equal(atCost.fitsBudget, true);
  assert.equal(atCost.callsWithinBudget, 1);
});

test('F2: the report labels its Wilson intervals as nominal, assuming independent replies', () => {
  const md = markdown(record(loadLog(rowsFixture, cfg), cfg));
  assert.match(md, /\(task prompts; nominal Wilson 95%\)/);
  assert.match(md, /Nominal intervals: they assume independent replies\./);
});
