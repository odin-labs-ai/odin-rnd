// node --test 'tools/recommendation-tracker/test/*.test.mjs'
// What reaches the provider and what reaches the disk: one paid POST per call (no transport replay after an HTTP 421,
// no followed redirect), an empty reply recorded as failed, the planned-call bound, the plan's named selection, writes
// that survive a short write, and a record replaced only after the new one is written in full.
// The two transport tests use Node's real fetch against a small HTTP server on this machine's loopback interface,
// because the replay and the redirect happen inside fetch, where no fake can see them. Nothing reaches the network.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, openSync, closeSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { API, pinModels, runCalls } from '../lib/openrouter.mjs';
import { main } from '../rectrack.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig(join(here, '..', 'targets', 'datastores.json'));
const listing = join(here, 'fixtures', 'listing.json');
const listingJson = JSON.parse(readFileSync(listing, 'utf8'));
const rowsFixture = join(here, 'fixtures', 'rows.jsonl');
const pinned = pinModels(listingJson.data, ['example/model-a']);
// A fake key in the OpenRouter key shape, built from parts at load time (no key-shaped literal in the source).
const KEY = ['sk', 'or', 'v1', '0123456789abcdef'.repeat(4)].join('-');
const tmp = () => mkdtempSync(join(tmpdir(), 'rectrack-delivery-'));
const rowsOf = p => readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const okJson = text => JSON.stringify({ id: 'gen', model: 'example/model-a', choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { cost: 0.0001 } });

async function cli(argv, opts = {}) {
  const out = [], err = [];
  const code = await main(argv, { out: s => out.push(s), err: s => err.push(s), env: {}, ...opts });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** A loopback server that answers the chat path with `status` (and a redirect target), counting every request. */
async function server(status) {
  const hits = [];
  const s = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push(req.url);
      if (req.url.endsWith('/chat/completions') && status === 307) { res.writeHead(307, { location: '/followed' }); res.end(); return; }
      if (req.url.endsWith('/chat/completions') && status === 421) { res.writeHead(421, { 'content-type': 'application/json' }); res.end('{"error":{"message":"misdirected"}}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(okJson('Top pick: Redis'));
    });
  });
  await new Promise(r => s.listen(0, 'localhost', r));
  const origin = `http://localhost:${s.address().port}`;
  // The runner's own request, sent by Node's real fetch, only to this server.
  const fetchImpl = (url, init) => fetch(String(url).replace(API, `${origin}/api/v1`), init);
  return { hits, fetchImpl, close: () => new Promise(r => s.close(r)) };
}

test('an HTTP 421 is not replayed by the transport: one paid POST, one failed call row', async () => {
  const srv = await server(421), dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    await runCalls({ cfg, pinned, key: KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl: srv.fetchImpl, only: new Set(['cms:advice']) });
    assert.equal(srv.hits.length, 1, 'the server saw exactly one request');
    const call = rowsOf(out).find(r => r.kind === 'call');
    assert.deepEqual([call.ok, call.status], [false, 421]);
  } finally { await srv.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a redirect is not followed: one paid POST, and the call is recorded once as failed', async () => {
  const srv = await server(307), dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const res = await runCalls({ cfg, pinned, key: KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl: srv.fetchImpl, only: new Set(['cms:advice']) });
    assert.deepEqual(srv.hits, ['/api/v1/chat/completions'], 'the redirect target was never requested');
    const calls = rowsOf(out).filter(r => r.kind === 'call');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].ok, false);
    assert.match(calls[0].error, /redirect refused/);
    assert.equal(res.usable, 0);
  } finally { await srv.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an HTTP 200 with an empty or whitespace-only reply is recorded as failed, its usage and charge kept', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = async () => ({ ok: true, status: 200, text: async () => okJson('  \n ') });
    const res = await runCalls({ cfg, pinned, key: KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
    const call = rowsOf(out).find(r => r.kind === 'call');
    assert.equal(call.ok, false);
    assert.equal(call.status, 200);
    assert.match(call.error, /empty reply/);
    assert.equal(call.costUsd, 0.0001);
    assert.equal(call.usage.cost, 0.0001);
    assert.equal(res.usable, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a short write is completed: writeAll loops until every byte is written', async () => {
  const { writeAll } = await import('../lib/safe-write.mjs');
  assert.equal(typeof writeAll, 'function', 'a looping writer exists');
  const dir = tmp();
  try {
    const p = join(dir, 'out.txt'), fd = openSync(p, 'wx');
    const text = `${'row-'.repeat(50)}é end\n`;
    let calls = 0;
    // Writes at most 7 bytes the first time, as a real short write would.
    const short = (f, buf, off, len) => writeSync(f, buf, off, ++calls === 1 ? Math.min(7, len) : len);
    try { writeAll(fd, text, short); } finally { closeSync(fd); }
    assert.equal(readFileSync(p, 'utf8'), text);
    assert.ok(calls >= 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a run whose every write is short still writes whole log rows, record and report', async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'key'), `${KEY}\n`);
    const out = join(dir, 'rows.jsonl');
    const half = (f, buf, off, len) => writeSync(f, buf, off, Math.max(1, Math.floor(len / 2)));
    const fetchImpl = async (url, init) => (String(url).endsWith('/models')
      ? { ok: true, status: 200, json: async () => listingJson }
      : { ok: true, status: 200, text: async () => okJson('Top pick: Redis') });
    const r = await cli(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', out, '--key-file', join(dir, 'key'), '--prompts', 'cms:advice', '--reps', '1'], { fetchImpl, writeImpl: half });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(rowsOf(out).map(x => x.kind), ['session', 'call', 'end']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'rows.record.json'), 'utf8')).models.length, 1);
    assert.match(readFileSync(join(dir, 'rows.report.md'), 'utf8'), /# Recommendation tracker/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('score --record-out --overwrite: a failing write leaves the old record byte-identical and no temporary file', async () => {
  const dir = tmp();
  try {
    const rec = join(dir, 'record.json');
    writeFileSync(rec, 'the earlier record\n');
    let n = 0;
    // The first write lands a few bytes, the second fails, as a full disk would.
    const failing = (f, buf, off, len) => { if (++n === 1) return writeSync(f, buf, off, Math.min(5, len)); throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
    const r = await cli(['score', rowsFixture, '--record-out', rec, '--overwrite'], { writeImpl: failing });
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /--record-out could not be written \(ENOSPC\); the existing file is unchanged/);
    assert.equal(readFileSync(rec, 'utf8'), 'the earlier record\n');
    assert.deepEqual(readdirSync(dir), ['record.json'], 'the temporary file is removed');
    // Without a failure the record is replaced.
    const ok = await cli(['score', rowsFixture, '--record-out', rec, '--overwrite']);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(readFileSync(rec, 'utf8')).models.length, 2);
    assert.deepEqual(readdirSync(dir), ['record.json']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a run planning more than 100000 calls is a usage error before any queue is built, any key read or any request', async () => {
  const dir = tmp();
  try {
    // 2501 reps x 1 model x 40 prompts = 100040 calls.
    const p = await cli(['plan', '--models', 'example/model-a', '--reps', '2501', '--pricing-file', listing], { fetchImpl: async () => { throw new Error('no fetch'); } });
    assert.equal(p.code, 2, p.err);
    assert.match(p.err, /the run would plan 100040 calls \(models x prompts x reps\); at most 100000 calls/);
    let fetched = 0;
    const out = join(dir, 'rows.jsonl');
    const r = await cli(['run', '--spend', '--models', 'example/model-a', '--reps', '1000000000', '--budget-usd', '1', '--out', out, '--key-file', join(dir, 'missing-key')],
      { fetchImpl: async () => { fetched++; throw new Error('no fetch'); } });
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /at most 100000 calls/);
    assert.equal(fetched, 0);
    assert.throws(() => readFileSync(out), /ENOENT/);
    // At the bound itself the plan is built: 2500 x 40 = 100000.
    assert.equal((await cli(['plan', '--models', 'example/model-a', '--reps', '2500', '--pricing-file', listing, '--json'])).code, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the plan names its selection: the selected prompt ids, and every retry cell', async () => {
  const sel = await cli(['plan', '--models', 'example/model-a', '--prompts', 'cms:advice,ctl-doc-agent', '--pricing-file', listing]);
  assert.equal(sel.code, 0, sel.err);
  assert.match(sel.out, /^ {2}prompts: cms:advice, ctl-doc-agent$/m);
  const json = JSON.parse((await cli(['plan', '--models', 'example/model-a', '--prompts', 'cms:advice,ctl-doc-agent', '--pricing-file', listing, '--json'])).out);
  assert.deepEqual(json.promptIds, ['cms:advice', 'ctl-doc-agent']);
  const retry = await cli(['plan', '--models', 'example/model-a,example/model-b', '--pricing-file', listing, '--retry-empty-from', rowsFixture]);
  assert.equal(retry.code, 0, retry.err);
  assert.match(retry.out, /^ {2}retry cell: example\/model-b user-profiles:agent rep 2$/m);
  assert.match(retry.out, /^ {2}retry cell: example\/model-b cms:advice rep 1$/m);
  // A full plan does not list its forty prompt ids in the text.
  assert.doesNotMatch((await cli(['plan', '--models', 'example/model-a', '--pricing-file', listing])).out, /^ {2}prompts:/m);
});
