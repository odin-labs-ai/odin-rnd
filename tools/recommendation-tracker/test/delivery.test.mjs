// node --test 'tools/recommendation-tracker/test/*.test.mjs'
// What reaches the provider and what reaches the disk: one paid POST per call (no transport replay after an HTTP 421,
// no followed redirect), an empty reply recorded as failed, the planned-call bound, the plan's named selection, writes
// that survive a short write, and a record replaced only after the new one is written in full.
// The two transport tests use Node's real fetch against a small HTTP server on this machine's loopback interface,
// because the replay and the redirect happen inside fetch, where no fake can see them. Nothing reaches the network.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs, { chmodSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { API, buildQueue, pinModels, runCalls, sha256, worstCost } from '../lib/openrouter.mjs';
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

test('a run whose every write is short writes the same log rows, record and report as a run with normal writes', async () => {
  const fetchImpl = async url => (String(url).endsWith('/models')
    ? { ok: true, status: 200, json: async () => listingJson }
    : { ok: true, status: 200, text: async () => okJson('Top pick: Redis') });
  const openOrig = fs.openSync, writeOrig = fs.writeSync, closeOrig = fs.closeSync;
  /**
   * Short writes forced at the filesystem boundary, not through the tool's own writeImpl option: fs.writeSync itself
   * writes at most half of what it is asked for, on every descriptor opened under the run's folder, whichever writer
   * calls it. A writer that does not loop over short writes therefore leaves a truncated file. `shortened` records
   * each output that received a short write, so the test can prove all three did.
   */
  const forceShortWrites = dir => {
    const paths = new Map(), shortened = new Set();
    fs.openSync = (p, ...rest) => { const fd = openOrig(p, ...rest); if (String(p).startsWith(dir)) paths.set(fd, String(p)); else paths.delete(fd); return fd; };
    fs.closeSync = fd => { paths.delete(fd); return closeOrig(fd); };
    fs.writeSync = (fd, data, ...rest) => {
      const p = paths.get(fd);
      if (!p) return writeOrig(fd, data, ...rest);
      const buf = typeof data === 'string' ? Buffer.from(data, typeof rest[1] === 'string' ? rest[1] : 'utf8') : data;
      const off = typeof data === 'string' ? 0 : (rest[0] ?? 0);
      const len = typeof data === 'string' ? buf.length : (rest[1] ?? buf.length - off);
      const n = len > 1 ? Math.floor(len / 2) : len;
      if (n < len) shortened.add(p);
      return writeOrig(fd, buf, off, n);
    };
    syncBuiltinESMExports();
    return shortened;
  };
  const restore = () => { fs.openSync = openOrig; fs.writeSync = writeOrig; fs.closeSync = closeOrig; syncBuiltinESMExports(); };
  /** One deterministic run in its own folder; returns its three outputs, minus the fields that carry a time. */
  const runOnce = async short => {
    const dir = tmp();
    try {
      writeFileSync(join(dir, 'key'), `${KEY}\n`);
      const out = join(dir, 'rows.jsonl');
      const shortened = short ? forceShortWrites(dir) : null;
      let r;
      try {
        r = await cli(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', out, '--key-file', join(dir, 'key'), '--prompts', 'cms:advice,cms:agent', '--reps', '1'], { fetchImpl });
      } finally { if (short) restore(); }
      assert.equal(r.code, 0, r.err);
      if (short) assert.deepEqual([...shortened].sort(), [out, join(dir, 'rows.record.json'), join(dir, 'rows.report.md')].sort(), 'each of the three outputs received a short write');
      const rows = rowsOf(out).map(({ at, ms, ...rest }) => rest);
      const rec = JSON.parse(readFileSync(join(dir, 'rows.record.json'), 'utf8'));
      delete rec.generatedAt; delete rec.log.sha256; delete rec.log.startedAt;
      return { rows, rec, report: readFileSync(join(dir, 'rows.report.md'), 'utf8') };
    } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
  };
  const normal = await runOnce(false), short = await runOnce(true);
  assert.deepEqual(short.rows, normal.rows);
  assert.deepEqual(short.rec, normal.rec);
  // The whole report, byte for byte: a report written by one short write would hold only its first half.
  assert.equal(short.report, normal.report);
  assert.ok(normal.report.length > 1000);
});

test('score --record-out --overwrite: a failing write leaves the old record byte-identical and the temporary file in place, named', async () => {
  const dir = tmp();
  try {
    const rec = join(dir, 'record.json');
    writeFileSync(rec, 'the earlier record\n');
    let n = 0;
    // The first write lands a few bytes, the second fails, as a full disk would.
    const failing = (f, buf, off, len) => { if (++n === 1) return writeSync(f, buf, off, Math.min(5, len)); throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
    const r = await cli(['score', rowsFixture, '--record-out', rec, '--overwrite'], { writeImpl: failing });
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /--record-out could not be written \(ENOSPC\); the existing file is unchanged; incomplete temporary file, created by this run: /);
    assert.equal(readFileSync(rec, 'utf8'), 'the earlier record\n');
    // The temporary file is never deleted: it stays, incomplete, and the message names it.
    const left = readdirSync(dir).filter(f => f !== 'record.json');
    assert.equal(left.length, 1);
    assert.match(left[0], /^\.record\.json\.[0-9a-f]{12}\.tmp$/);
    assert.ok(r.err.includes(join(dir, left[0])), r.err);
    assert.equal(readFileSync(join(dir, left[0]), 'utf8').length, 5);
    // Without a failure the record is replaced by a rename; nothing is left to clean up.
    const ok = await cli(['score', rowsFixture, '--record-out', rec, '--overwrite']);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(readFileSync(rec, 'utf8')).models.length, 2);
    assert.deepEqual(readdirSync(dir).sort(), [left[0], 'record.json'].sort());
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

const cmsAdvice = () => buildQueue({ cfg, pinned, reps: 1, only: new Set(['cms:advice']) }).queue[0].p.text;

test('a 4xx whose body is not OpenRouter\'s error payload (truncated, not JSON, or another error shape) is charged its reservation, not zero', async () => {
  const w = worstCost(pinned[0], cmsAdvice(), 100);
  // Truncated, not JSON, empty, no error, and parsed error shapes other than OpenRouter's documented payload (an error
  // object with a string message): an array, a string, null, an object without a message, a non-string message.
  for (const raw of ['{"error":{"message":"rate lim', '<html>bad gateway</html>', '', '{"usage":null}',
    '{"error":[]}', '{"error":"rate limited"}', '{"error":{}}', '{"error":{"message":42}}', '{"error":{"code":429}}', '{"error":["rate limited"]}']) {
    const dir = tmp();
    try {
      const out = join(dir, 'rows.jsonl');
      const fetchImpl = async () => ({ ok: false, status: 429, text: async () => raw });
      const res = await runCalls({ cfg, pinned, key: KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
      const call = rowsOf(out).find(r => r.kind === 'call');
      assert.equal(call.refused, false, JSON.stringify(raw));
      assert.equal(call.costSource, 'worst case (no valid usage.cost)', JSON.stringify(raw));
      assert.ok(Math.abs(res.spentUsd - w) < 1e-6, `${JSON.stringify(raw)}: ${res.spentUsd} vs ${w}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  // A readable JSON error is still a confirmed refusal, charged zero.
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = async () => ({ ok: false, status: 429, text: async () => '{"error":{"message":"rate limited"}}' });
    const res = await runCalls({ cfg, pinned, key: KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
    assert.equal(res.spentUsd, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a 4xx that carries the error payload AND generated content keeps its reservation, so the budget admits no further call', async () => {
  const only = new Set(['cms:advice', 'cms:agent']);
  const texts = buildQueue({ cfg, pinned, reps: 1, only }).queue.map(x => x.p.text);
  const w1 = worstCost(pinned[0], texts[0], 100), w2 = worstCost(pinned[0], texts[1], 100);
  // A budget that covers the first reservation and, only if the first call is charged zero, the second.
  const budgetUsd = w1 + w2 / 2 + Math.max(0, w2 - w1);
  const contradictory = JSON.stringify({ error: { message: 'stopped' }, choices: [{ message: { content: 'Top pick: Red' }, finish_reason: 'error' }] });
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    let sent = 0;
    const fetchImpl = async () => { sent++; return { ok: false, status: 400, text: async () => contradictory }; };
    const res = await runCalls({ cfg, pinned, key: KEY, out, reps: 1, maxTokens: 100, budgetUsd, fetchImpl, only });
    const call = rowsOf(out).find(r => r.kind === 'call');
    assert.equal(call.refused, false);
    assert.equal(call.costSource, 'worst case (no valid usage.cost)');
    assert.ok(Math.abs(res.spentUsd - w1) < 1e-6, `${res.spentUsd} vs ${w1}`);
    assert.equal(sent, 1, 'the second call is not admitted: the first still holds its reservation');
    assert.equal(res.stoppedByBudget, true);
    // An empty `choices` list is no generated content: still a confirmed refusal, charged zero.
    const out2 = join(dir, 'rows2.jsonl');
    const empty = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: { message: 'stopped' }, choices: [] }) });
    assert.equal((await runCalls({ cfg, pinned, key: KEY, out: out2, reps: 1, maxTokens: 100, budgetUsd, fetchImpl: empty, only })).spentUsd, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a retry selects only cells whose model the retry log\'s own session row pinned: zero paid requests otherwise', async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'key'), `${KEY}\n`);
    const hash = sha256(cmsAdvice());
    const failed = JSON.stringify({ kind: 'call', model: 'example/model-a', promptId: 'cms:advice', form: 'advice', control: null, rep: 1, ok: false, status: 503, costUsd: 0, promptSha256: hash });
    for (const [name, session] of [['empty', { kind: 'session', models: [] }], ['other', { kind: 'session', models: [{ id: 'example/model-b' }] }],
      ['missing', { kind: 'session' }], ['blank-id', { kind: 'session', models: [{}] }], ['no-session', null]]) {
      const log = join(dir, `${name}.jsonl`);
      writeFileSync(log, `${[session && JSON.stringify(session), failed].filter(Boolean).join('\n')}\n`);
      // The plan: no cell selected.
      assert.equal(buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: readFileSync(log, 'utf8') }).queue.length, 0, name);
      // The paid retry: refused before any model request.
      let chats = 0;
      const fetchImpl = async url => {
        if (String(url).endsWith('/models')) return { ok: true, status: 200, json: async () => listingJson };
        chats++; return { ok: true, status: 200, text: async () => okJson('Top pick: Redis') };
      };
      const r = await cli(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', join(dir, `${name}.out.jsonl`), '--key-file', join(dir, 'key'), '--retry-empty-from', log], { fetchImpl });
      assert.equal(r.code, 1, `${name}: ${r.err}`);
      assert.match(r.err, /nothing to ask/);
      assert.equal(chats, 0, `${name}: no paid request`);
    }
    // The same failed row under a session that pinned its model is retried.
    const good = join(dir, 'good.jsonl');
    writeFileSync(good, `${JSON.stringify({ kind: 'session', models: [{ id: 'example/model-a' }] })}\n${failed}\n`);
    assert.equal(buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: readFileSync(good, 'utf8') }).queue.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an HTTP 200 whose message content is not a string is a failed call, kept for the manual retry', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const body = JSON.stringify({ id: 'gen', model: 'example/model-a', choices: [{ message: { content: { type: 'text', text: 'Top pick: Redis' } } }], usage: { cost: 0.0001 } });
    const fetchImpl = async () => ({ ok: true, status: 200, text: async () => body });
    const res = await runCalls({ cfg, pinned, key: KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
    const call = rowsOf(out).find(r => r.kind === 'call');
    assert.equal(call.ok, false);
    assert.match(call.error, /content is not text/);
    assert.equal(res.usable, 0);
    // The cell is selected by a manual retry from this log.
    const retry = buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: readFileSync(out, 'utf8') });
    assert.equal(retry.queue.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a retry log is held to the same 100000-call ceiling as an ordinary run', () => {
  const text = cmsAdvice(), hash = sha256(text);
  const lines = [JSON.stringify({ kind: 'session', models: [{ id: 'example/model-a' }] })];
  for (let rep = 1; rep <= 100001; rep++) lines.push(`{"kind":"call","model":"example/model-a","promptId":"cms:advice","rep":${rep},"ok":false,"costUsd":0,"promptSha256":"${hash}"}`);
  assert.throws(() => buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: `${lines.join('\n')}\n` }), /selects more than 100000 calls/);
  // At the ceiling it is accepted.
  assert.equal(buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: `${lines.slice(0, 100001).join('\n')}\n` }).queue.length, 100000);
});

test('the run\'s record and report come from the rows it wrote, even when another log takes --out\'s name during the run', async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'key'), `${KEY}\n`);
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = async url => {
      if (String(url).endsWith('/models')) return { ok: true, status: 200, json: async () => listingJson };
      // Mid-run the log is rotated away and another valid run log (two models, 33 calls) takes its name.
      renameSync(out, join(dir, 'rotated.jsonl'));
      writeFileSync(out, readFileSync(rowsFixture));
      return { ok: true, status: 200, text: async () => okJson('Top pick: Redis') };
    };
    const r = await cli(['run', '--spend', '--models', 'example/model-a', '--budget-usd', '1', '--out', out, '--key-file', join(dir, 'key'), '--prompts', 'cms:advice', '--reps', '1'], { fetchImpl });
    assert.equal(r.code, 0, r.err);
    const rec = JSON.parse(readFileSync(join(dir, 'rows.record.json'), 'utf8'));
    assert.deepEqual(rec.models.map(m => [m.model, m.calls]), [['example/model-a', 1]], 'this run\'s one call, not the other log\'s');
    assert.equal(rec.log.spentUsd, 0.0001);
    // The record's log hash is the hash of the bytes this run wrote (now in the rotated file).
    assert.equal(rec.log.sha256, sha256(readFileSync(join(dir, 'rotated.jsonl'))));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('score --record-out (no --overwrite): the target itself is created and written; a failing write leaves it, named as incomplete', async () => {
  const dir = tmp();
  const original = fs.openSync;
  try {
    const rec = join(dir, 'record.json');
    const opened = [];
    fs.openSync = (p, ...rest) => { opened.push(String(p)); return original(p, ...rest); };
    syncBuiltinESMExports();
    let n = 0;
    const failing = (f, buf, off, len) => { if (++n === 1) return writeSync(f, buf, off, Math.min(5, len)); throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
    const r = await cli(['score', rowsFixture, '--record-out', rec], { writeImpl: failing });
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /--record-out could not be written \(ENOSPC\); incomplete, created by this run: /);
    assert.ok(r.err.includes(rec), r.err);
    // The target was opened directly (no temporary file), and it is never deleted: it stays, incomplete.
    assert.deepEqual(opened.filter(p => p.startsWith(dir)), [rec]);
    assert.deepEqual(readdirSync(dir), ['record.json']);
    assert.equal(readFileSync(rec, 'utf8').length, 5);
    // A second score to the same path is refused (no-clobber) and leaves the file as it was.
    const clash = await cli(['score', rowsFixture, '--record-out', rec]);
    assert.equal(clash.code, 1);
    assert.match(clash.err, /--record-out already exists/);
    assert.equal(readFileSync(rec, 'utf8').length, 5);
    // A new path is written in full.
    const fresh = join(dir, 'fresh.json');
    assert.equal((await cli(['score', rowsFixture, '--record-out', fresh])).code, 0);
    assert.equal(JSON.parse(readFileSync(fresh, 'utf8')).models.length, 2);
    assert.deepEqual(readdirSync(dir).sort(), ['fresh.json', 'record.json']);
  } finally {
    fs.openSync = original; syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the tool never deletes a file: no unlink or rm call anywhere in lib/ or rectrack.mjs', () => {
  const sources = [join(here, '..', 'rectrack.mjs'), ...readdirSync(join(here, '..', 'lib')).filter(f => f.endsWith('.mjs')).map(f => join(here, '..', 'lib', f))];
  const hits = [];
  for (const file of sources) {
    for (const [i, line] of readFileSync(file, 'utf8').split('\n').entries()) if (/unlink|rmSync|\brm\(/.test(line)) hits.push(`${file.split('/').slice(-2).join('/')}:${i + 1}`);
  }
  assert.deepEqual(hits, []);
  assert.ok(sources.length >= 6, 'every source file is scanned');
});

test('score --record-out --overwrite keeps a private record private: a 0600 record stays 0600', async () => {
  const dir = tmp();
  try {
    const rec = join(dir, 'record.json');
    writeFileSync(rec, 'the earlier record\n');
    chmodSync(rec, 0o600);
    const r = await cli(['score', rowsFixture, '--record-out', rec, '--overwrite']);
    assert.equal(r.code, 0, r.err);
    assert.equal(statSync(rec).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(rec, 'utf8')).models.length, 2);
    // A new record is created private (0600) too.
    const fresh = join(dir, 'fresh.json');
    assert.equal((await cli(['score', rowsFixture, '--record-out', fresh])).code, 0);
    assert.equal(statSync(fresh).mode & 0o777, 0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('score --record-out --overwrite never deletes a file that was already at its temporary name', async () => {
  const dir = tmp();
  const original = fs.openSync;
  try {
    const rec = join(dir, 'record.json');
    writeFileSync(rec, 'the earlier record\n');
    let squatter = null;
    // Another file takes the random temporary name just before the exclusive create, so that create fails (EEXIST).
    fs.openSync = (p, flags, ...rest) => {
      if (String(p).endsWith('.tmp') && flags === 'wx') { squatter = p; writeFileSync(p, 'not ours\n'); }
      return original(p, flags, ...rest);
    };
    syncBuiltinESMExports();
    const r = await cli(['score', rowsFixture, '--record-out', rec, '--overwrite']);
    assert.equal(r.code, 1, r.err);
    assert.ok(squatter, 'the temporary name was taken');
    assert.equal(readFileSync(squatter, 'utf8'), 'not ours\n', 'the file at the temporary name is left in place');
    assert.equal(readFileSync(rec, 'utf8'), 'the earlier record\n');
    // The refusal names the failed write; the file at the temporary name is not this run's, so it is not named.
    assert.match(r.err, /--record-out could not be written \(EEXIST\); the existing file is unchanged$/m);
    assert.ok(!r.err.includes(squatter));
  } finally {
    fs.openSync = original; syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('score --record-out: an error on close (EIO, as NFS or a quota report it) fails the record, and the close is not retried', async () => {
  const dir = tmp();
  const openOrig = fs.openSync, closeOrig = fs.closeSync;
  try {
    // Every descriptor opened under the test folder is tracked, and EVERY close attempt on it is counted, the first
    // and any retry alike. The first attempt really closes it and then reports EIO, as a filesystem that flushes at
    // close would; a retry is counted and answered with EBADF (the descriptor is gone) without touching any other
    // file. A descriptor number reused by a later open of another file stops being tracked.
    let tracked = [];
    fs.openSync = (p, ...rest) => {
      const fd = openOrig(p, ...rest);
      for (const t of tracked) if (t.fd === fd && t.closed) t.reused = true;
      if (String(p).startsWith(dir)) tracked.push({ fd, attempts: 0, closed: false, reused: false });
      return fd;
    };
    fs.closeSync = fd => {
      const t = tracked.findLast(x => x.fd === fd && !x.reused);
      if (!t) return closeOrig(fd);
      t.attempts++;
      if (t.closed) throw Object.assign(new Error('bad file descriptor'), { code: 'EBADF' });
      t.closed = true;
      closeOrig(fd);
      throw Object.assign(new Error('i/o error'), { code: 'EIO' });
    };
    syncBuiltinESMExports();
    const rec = join(dir, 'record.json');
    const r = await cli(['score', rowsFixture, '--record-out', rec]);
    assert.equal(r.code, 1, `a close error must fail the record: ${r.err}`);
    assert.match(r.err, /--record-out could not be written \(EIO\); incomplete, created by this run: /);
    assert.deepEqual(tracked.map(t => t.attempts), [1], 'one descriptor (the record), closed exactly once: the failed close is not retried');
    // With --overwrite the same close error fails the record and leaves the old one unchanged.
    writeFileSync(rec, 'the earlier record\n');
    tracked = [];
    const o = await cli(['score', rowsFixture, '--record-out', rec, '--overwrite']);
    assert.equal(o.code, 1, o.err);
    assert.match(o.err, /--record-out could not be written \(EIO\); the existing file is unchanged/);
    assert.deepEqual(tracked.map(t => t.attempts), [1], 'one descriptor (the temporary file), closed exactly once');
    fs.openSync = openOrig; fs.closeSync = closeOrig; syncBuiltinESMExports();
    assert.equal(readFileSync(rec, 'utf8'), 'the earlier record\n');
  } finally {
    fs.openSync = openOrig; fs.closeSync = closeOrig; syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an HTTP 200 with finish_reason "error" is a failed call even when it carries partial text', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const body = JSON.stringify({ id: 'gen', model: 'example/model-a', choices: [{ message: { content: 'Top pick: Red' }, finish_reason: 'error' }], usage: { cost: 0.0001 } });
    const fetchImpl = async () => ({ ok: true, status: 200, text: async () => body });
    const res = await runCalls({ cfg, pinned, key: KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
    const call = rowsOf(out).find(r => r.kind === 'call');
    assert.equal(call.ok, false);
    assert.match(call.error, /partial reply \(finish_reason error\)/);
    assert.equal(call.text, 'Top pick: Red', 'the partial text is kept in the row');
    assert.equal(call.costUsd, 0.0001);
    assert.equal(res.usable, 0);
    assert.equal(buildQueue({ cfg, pinned, reps: 1, retryEmptyFrom: readFileSync(out, 'utf8') }).queue.length, 1, 'a manual retry selects it');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
