// node --test 'tools/recommendation-tracker/test/*.test.mjs'
// The runner, against a fake fetch: no network, no key, no spend.
import assert from 'node:assert/strict';
import fs, { closeSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, promptList } from '../lib/config.mjs';
import { buildPlan, pinModels, promptTokens, runCalls, worstCost } from '../lib/openrouter.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig(join(here, '..', 'targets', 'datastores.json'));
const listing = JSON.parse(readFileSync(join(here, 'fixtures', 'listing.json'), 'utf8')).data;
const pinned = pinModels(listing, ['example/model-a', 'example/model-b']);
// A fake key in the OpenRouter key shape (the only shape the runner accepts), built from parts at load time so the
// source holds no key-shaped literal. Redaction replaces the key by its exact value.
const FAKE_KEY = ['sk', 'or', 'v1', '0123456789abcdef'.repeat(4)].join('-');
const tmp = () => mkdtempSync(join(tmpdir(), 'rectrack-'));
const rowsOf = p => readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

/** A fake OpenRouter chat endpoint. `reply(body)` returns { status, json }. Records every request. */
function fakeFetch(reply) {
  const seen = [];
  const f = async (url, init) => {
    // The runner sends its body as a one-shot stream: read it as the transport would.
    const rawBody = await new Response(init.body).text();
    const body = JSON.parse(rawBody);
    seen.push({ url, headers: init.headers, body, rawBody });
    const { status = 200, json, raw } = reply(body, seen.length);
    return { ok: status >= 200 && status < 300, status, text: async () => (raw !== undefined ? raw : JSON.stringify(json)) };
  };
  f.seen = seen;
  return f;
}
const ok = (text, cost = 0.0001) => () => ({ json: { id: 'gen-1', model: 'x', choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, cost } } });

test('pinning refuses a model the listing does not carry', () => {
  assert.throws(() => pinModels(listing, ['example/missing']), /not in OpenRouter's \/api\/v1\/models listing/);
});

test('the plan counts every call and prices the worst case per model', () => {
  const plan = buildPlan({ cfg, pinned, reps: 3, maxTokens: 6000, budgetUsd: 5 });
  assert.equal(plan.prompts, 40);
  assert.equal(plan.calls, 2 * 40 * 3);
  // model-b's reasoning price (0.00001) is above its completion price, so the worst case uses it.
  const b = plan.models.find(m => m.id === 'example/model-b');
  const p = { text: 'x'.repeat(100) };
  assert.equal(worstCost(pinned[1], p.text, 6000), 0.000002 * promptTokens(p.text) + 0.00001 * 6000);
  assert.ok(b.worstUsd > plan.models[0].worstUsd);
  assert.equal(plan.totalWorstUsd > 5, true);
  assert.equal(plan.fitsBudget, false);
  assert.ok(plan.callsWithinBudget > 0 && plan.callsWithinBudget < plan.calls);
});

test('a run writes session, call and end rows; the key is only in the authorization header', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = fakeFetch(ok('Top pick: PostgreSQL\nAlternatives: MongoDB'));
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice', 'cms:agent']) });
    assert.deepEqual({ ...res, logText: undefined }, { calls: 2, usable: 2, spentUsd: 0.0002, stoppedByBudget: false, logText: undefined });
    assert.equal(res.logText, readFileSync(out, 'utf8'), 'the lines the run returns are the bytes it wrote');
    const rows = rowsOf(out);
    assert.deepEqual(rows.map(r => r.kind), ['session', 'call', 'call', 'end']);
    assert.equal(rows[0].configSha256, cfg.sha256);
    assert.ok(!readFileSync(out, 'utf8').includes(FAKE_KEY), 'the key must never reach the log');
    assert.equal(fetchImpl.seen[0].body.max_tokens, 100);
    assert.deepEqual(fetchImpl.seen[0].body.usage, { include: true });
    // Every request: the key is in the authorization header and nowhere else. Not in the URL, not in any other header
    // (names or values), and not anywhere in the body (the prompt, the model, every field, as raw text). The key's
    // first 20 characters are checked too, so a partial or re-encoded copy is caught.
    assert.equal(fetchImpl.seen.length, 2);
    for (const [i, req] of fetchImpl.seen.entries()) {
      const where = `request ${i + 1}`;
      assert.equal(req.headers.authorization, `Bearer ${FAKE_KEY}`, where);
      for (const part of [FAKE_KEY, FAKE_KEY.slice(0, 20), FAKE_KEY.slice(-20)]) {
        assert.ok(!String(req.url).includes(part), `${where}: the key is in the URL`);
        assert.ok(!req.rawBody.includes(part), `${where}: the key is in the body`);
        for (const [name, value] of Object.entries(req.headers)) {
          if (name.toLowerCase() === 'authorization') continue;
          assert.ok(!name.includes(part) && !String(value).includes(part), `${where}: the key is in the ${name} header`);
        }
      }
      // The prompt sent is exactly the prompt the config gives, with nothing appended.
      assert.equal(req.body.messages.length, 1, where);
      assert.equal(req.body.messages[0].content, promptList(cfg).find(p => p.promptId === (i === 0 ? 'cms:advice' : 'cms:agent')).text, where);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the budget guard stops before a call whose reservation would pass the budget, and logs the stop', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const one = worstCost(pinned[0], 'x'.repeat(400), 1000);
    // Every call costs about its worst case; a budget of 2.5 worst cases admits two calls and refuses the third.
    const fetchImpl = fakeFetch(ok('Top pick: Redis', one));
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 1000, budgetUsd: one * 2.5, fetchImpl });
    assert.equal(res.stoppedByBudget, true);
    assert.equal(res.calls, 2);
    assert.equal(fetchImpl.seen.length, 2);
    const stop = rowsOf(out).find(r => r.kind === 'budget-stop');
    assert.ok(stop && stop.remaining > 0);
    assert.ok(res.spentUsd <= one * 2.5);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a response without usage.cost is charged its worst case, never zero', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = fakeFetch(() => ({ json: { choices: [{ message: { content: 'Top pick: Redis' } }], usage: { prompt_tokens: 5, completion_tokens: 5 } } }));
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
    const call = rowsOf(out).find(r => r.kind === 'call');
    assert.equal(call.costSource, 'worst case (no valid usage.cost)');
    assert.ok(call.costUsd > 0);
    assert.equal(res.spentUsd, +call.costUsd.toFixed(6));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const cmsAdviceText = () => cfg.forms.advice.template.replace('{{TASK}}', cfg.tasks.find(t => t.id === 'cms').task);

test('a usage.cost of null, "", a negative number, a string or NaN-like value is charged the reservation, never zero or a credit', async () => {
  const w = worstCost(pinned[0], cmsAdviceText(), 100);
  for (const cost of [null, '', -0.5, '0.0001', 'NaN']) {
    const dir = tmp();
    try {
      const out = join(dir, 'rows.jsonl');
      const fetchImpl = fakeFetch(() => ({ json: { choices: [{ message: { content: 'Top pick: Redis' } }], usage: { cost } } }));
      const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
      const call = rowsOf(out).find(r => r.kind === 'call');
      assert.equal(call.costSource, 'worst case (no valid usage.cost)', `cost ${JSON.stringify(cost)}`);
      assert.ok(Math.abs(call.costUsd - w) < 1e-8, `cost ${JSON.stringify(cost)}: charged ${call.costUsd}, reservation ${w}`);
      assert.ok(res.spentUsd > 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a usage.cost of exactly 0 (a free model) is charged zero', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl: fakeFetch(ok('Top pick: Redis', 0)), only: new Set(['cms:advice']) });
    assert.equal(res.spentUsd, 0);
    assert.equal(rowsOf(out).find(r => r.kind === 'call').costSource, 'usage.cost');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an HTTP 200 whose body cannot be read is charged the reservation, not zero, and is not labelled refused upstream', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = fakeFetch(() => ({ status: 200, raw: '{"choices":[{"message":{"content":"Top pick: Re' }));
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
    const call = rowsOf(out).find(r => r.kind === 'call');
    assert.equal(call.ok, false);
    assert.equal(call.costSource, 'worst case (no valid usage.cost)');
    assert.ok(Math.abs(call.costUsd - worstCost(pinned[0], cmsAdviceText(), 100)) < 1e-8);
    assert.ok(res.spentUsd > 0);
    assert.equal(res.usable, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an HTTP 4xx with no usage is charged zero (refused upstream)', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl: fakeFetch(() => ({ status: 400, json: { error: { message: 'bad request' } } })), only: new Set(['cms:advice']) });
    assert.equal(res.spentUsd, 0);
    assert.equal(rowsOf(out).find(r => r.kind === 'call').costSource, 'none (refused upstream)');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the key is redacted from every field of a row, nested ones included', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    // An error response that echoes the key inside its usage object, and a successful reply that echoes it in the text.
    const fetchImpl = fakeFetch((_, n) => (n === 1
      ? { status: 400, json: { error: { message: 'no' }, usage: { cost: 0, debug: { echo: `Bearer ${FAKE_KEY}` }, list: [FAKE_KEY] } } }
      : { json: { id: FAKE_KEY, model: 'x', provider: { name: FAKE_KEY }, choices: [{ message: { content: `Top pick: Redis ${FAKE_KEY}`, reasoning: FAKE_KEY } }], usage: { cost: 0.0001, nested: { k: FAKE_KEY } } } }));
    await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice', 'cms:agent']) });
    const text = readFileSync(out, 'utf8');
    assert.equal(fetchImpl.seen.length, 2);
    assert.ok(!text.includes(FAKE_KEY), 'the key must not appear anywhere in the log');
    const calls = rowsOf(out).filter(r => r.kind === 'call');
    assert.equal(calls[0].usage.debug.echo, 'Bearer [redacted]');
    assert.equal(calls[1].usage.nested.k, '[redacted]');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('two runs racing for one new log: exactly one claims it, the other sends nothing', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const f1 = fakeFetch(ok('Top pick: Redis')), f2 = fakeFetch(ok('Top pick: Redis'));
    const args = f => ({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl: f, only: new Set(['cms:advice']) });
    const [a, b] = await Promise.allSettled([runCalls(args(f1)), runCalls(args(f2))]);
    assert.deepEqual([a.status, b.status].sort(), ['fulfilled', 'rejected']);
    const lost = a.status === 'rejected' ? a : b;
    assert.match(lost.reason.message, /already exists/);
    assert.equal(f1.seen.length + f2.seen.length, 1, 'only the run that claimed the log sends a request');
    assert.equal(rowsOf(out).filter(r => r.kind === 'session').length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the log claim is an exclusive create: a file that appears between any existence check and the open is refused', async () => {
  // Two processes can both pass an existence check before either creates the log. This test makes that happen
  // deterministically: the open call itself first creates the file (as the other process would), then opens. An
  // exclusive create ('wx') refuses; a check-then-open implementation would open the other process's file and run.
  const dir = tmp();
  const original = fs.openSync;
  try {
    const out = join(dir, 'rows.jsonl');
    fs.openSync = (p, ...rest) => {
      if (p === out) writeFileSync(out, '{"kind":"session","from":"the other process"}\n');
      return original(p, ...rest);
    };
    syncBuiltinESMExports();
    const f = fakeFetch(ok('Top pick: Redis'));
    await assert.rejects(runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl: f, only: new Set(['cms:advice']) }), /already exists/);
    assert.equal(f.seen.length, 0, 'no request');
    assert.equal(readFileSync(out, 'utf8'), '{"kind":"session","from":"the other process"}\n', 'the other process\'s log is untouched');
  } finally {
    fs.openSync = original;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a reserved output path that exists refuses the run before any request; the empty log it claimed is left and named', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl'), recordPath = join(dir, 'rows.record.json');
    writeFileSync(recordPath, 'earlier record\n');
    const fetchImpl = fakeFetch(ok('x'));
    await assert.rejects(runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 10, budgetUsd: 1, fetchImpl, reserve: [recordPath, join(dir, 'rows.report.md')] }),
      e => /already exists/.test(e.message) && JSON.stringify(e.createdFiles) === JSON.stringify([out]));
    assert.equal(fetchImpl.seen.length, 0);
    assert.equal(readFileSync(recordPath, 'utf8'), 'earlier record\n');
    assert.equal(readFileSync(out, 'utf8'), '', 'nothing was written to the log, and it is never deleted');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the prompt reservation counts UTF-8 bytes plus framing, so token-dense text is not under-reserved', () => {
  // Four-byte characters: the old estimate (half the UTF-16 length + 16) gave 2 * n / 2 + 16 tokens for n emoji.
  const dense = '\u{1F600}'.repeat(100);
  assert.equal(promptTokens(dense), 400 + 64);
  assert.ok(promptTokens('x'.repeat(100)) >= 100);
});

test('an upstream error that echoes the key is redacted in the log', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = fakeFetch(() => ({ status: 401, json: { error: { message: `bad key ${FAKE_KEY}` } } }));
    await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
    const text = readFileSync(out, 'utf8');
    assert.ok(!text.includes(FAKE_KEY));
    assert.match(text, /bad key \[redacted\]/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a key echoed across the 300-character cut leaves no part of it in the log', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = fakeFetch(() => ({ status: 401, json: { error: { message: 'x'.repeat(290) + FAKE_KEY } } }));
    await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
    const text = readFileSync(out, 'utf8');
    assert.ok(!text.includes(FAKE_KEY.slice(0, 8)), 'no prefix of the key survives the cut');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no automatic retry: a failed call (a 503) is sent once and recorded as failed for a manual re-run', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = fakeFetch(() => ({ status: 503, json: { error: { message: 'busy' } } }));
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice', 'cms:agent']) });
    assert.equal(fetchImpl.seen.length, 2, 'one request per cell, none retried');
    const calls = rowsOf(out).filter(r => r.kind === 'call');
    assert.deepEqual(calls.map(c => [c.promptId, c.ok, c.status]), [['cms:advice', false, 503], ['cms:agent', false, 503]]);
    assert.equal(res.usable, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('calls are sent one at a time, in queue order: no second request is in flight while one is outstanding', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    let inFlight = 0, maxInFlight = 0;
    const order = [];
    const fetchImpl = async (url, init) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(JSON.parse(await new Response(init.body).text()).messages[0].content);
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
      return { ok: true, status: 200, text: async () => JSON.stringify(ok('Top pick: Redis')().json) };
    };
    const only = new Set(['cms:advice', 'cms:agent', 'chat-backend:advice', 'chat-backend:agent']);
    await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only });
    assert.equal(maxInFlight, 1);
    const queueOrder = promptList(cfg).filter(p => only.has(p.promptId)).map(p => p.text);
    assert.deepEqual(order, queueOrder);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a claim rollback or release never deletes anything: created files stay and are named, a replacement stays', async () => {
  const { claimFiles } = await import('../lib/safe-write.mjs');
  const dir = tmp();
  const original = fs.openSync;
  try {
    const log = join(dir, 'rows.jsonl'), record = join(dir, 'rows.record.json'), report = join(dir, 'rows.report.md');
    const targets = [{ path: log, label: '--out' }, { path: record, label: 'the record path' }, { path: report, label: 'the report path' }];
    // Rollback: the log is claimed, then rotated and replaced before the record claim fails (the record exists).
    writeFileSync(record, 'an earlier record\n');
    fs.openSync = (p, ...rest) => {
      if (p === record) { fs.renameSync(log, join(dir, 'rotated-1.jsonl')); writeFileSync(log, 'the replacement log\n'); }
      return original(p, ...rest);
    };
    syncBuiltinESMExports();
    assert.throws(() => claimFiles(targets), e => /already exists/.test(e.message) && JSON.stringify(e.createdFiles) === JSON.stringify([log]));
    fs.openSync = original; syncBuiltinESMExports();
    assert.equal(readFileSync(log, 'utf8'), 'the replacement log\n', 'the replacement at the claimed path is left in place');
    assert.equal(readFileSync(record, 'utf8'), 'an earlier record\n');
    // Rollback without a rotation: the claimed log itself is left (empty), not deleted.
    rmSync(log); rmSync(join(dir, 'rotated-1.jsonl'));
    assert.throws(() => claimFiles(targets), /already exists/);
    assert.equal(readFileSync(log, 'utf8'), '', 'the empty log this claim created is left in place');
    // Release: all three claimed; release() closes them, deletes nothing and returns the three paths.
    rmSync(log); rmSync(record);
    const claim = claimFiles(targets);
    fs.renameSync(log, join(dir, 'rotated-2.jsonl'));
    writeFileSync(log, 'another replacement\n');
    assert.deepEqual(claim.release(), [log, record, report]);
    assert.equal(readFileSync(log, 'utf8'), 'another replacement\n');
    assert.equal(readFileSync(record, 'utf8'), '', 'a claimed file is never deleted');
    assert.equal(readFileSync(report, 'utf8'), '');
  } finally {
    fs.openSync = original; syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the next request starts only after the previous body is read and its call row is written', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    let releaseFirst, firstBodyRead = false, requests = 0;
    const seenAtSecond = [];
    const fetchImpl = async () => {
      requests++;
      if (requests === 1) {
        // Headers arrive at once; the body stays open until the test releases it.
        return { ok: true, status: 200, text: () => new Promise(r => { releaseFirst = () => { firstBodyRead = true; r(JSON.stringify(ok('Top pick: Redis')().json)); }; }) };
      }
      // The second request: the first body must have been read and its call row written by now.
      seenAtSecond.push({ firstBodyRead, callRows: rowsOf(out).filter(r => r.kind === 'call').length });
      return { ok: true, status: 200, text: async () => JSON.stringify(ok('Top pick: Redis')().json) };
    };
    const run = runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice', 'cms:agent']) });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(requests, 1, 'no second request while the first body is still open');
    releaseFirst();
    await run;
    assert.equal(requests, 2);
    assert.deepEqual(seenAtSecond, [{ firstBodyRead: true, callRows: 1 }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a row that cannot be written ends the run before the next call is sent', async () => {
  const dir = tmp();
  try {
    const fd = openSync(join(dir, 'rows.jsonl'), 'wx');
    let sent = 0;
    // The first request closes the log descriptor, so writing its call row fails.
    const fetchImpl = async () => {
      sent++;
      if (sent === 1) closeSync(fd);
      return { ok: true, status: 200, text: async () => JSON.stringify(ok('Top pick: Redis')().json) };
    };
    await assert.rejects(runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, fd, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice', 'cms:agent']) }));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(sent, 1, 'no request after the failed write');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the serial budget guard: a call is sent only when recorded spend plus its reservation fits, ambiguous failures charged in full', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const only = new Set(['cms:advice', 'cms:agent', 'chat-backend:advice', 'chat-backend:agent']);
    const ws = promptList(cfg).filter(p => only.has(p.promptId)).map(p => worstCost(pinned[0], p.text, 100));
    // Every call is a 504 (charged its reservation). The budget admits the first two reservations, not the third.
    const budgetUsd = ws[0] + ws[1] + ws[2] / 2;
    const fetchImpl = fakeFetch(() => ({ status: 504, json: { error: { message: 'gateway timeout' } } }));
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd, fetchImpl, only });
    assert.equal(fetchImpl.seen.length, 2);
    assert.equal(res.stoppedByBudget, true);
    assert.ok(Math.abs(res.spentUsd - (ws[0] + ws[1])) < 1e-6);
    assert.ok(res.spentUsd <= budgetUsd);
    const stop = rowsOf(out).find(r => r.kind === 'budget-stop');
    assert.equal(stop.remaining, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a model with a missing, non-numeric or negative price is refused at pin time, never priced at zero', () => {
  const entry = pricing => [{ id: 'x/router', pricing }];
  // The listed value is never quoted in the message (it is text from a response body).
  assert.throws(() => pinModels(entry({ prompt: '-1', completion: '-1' }), ['x/router']), e => /prompt price that is not a number >= 0; the budget guard cannot bound it/.test(e.message) && !e.message.includes('-1'));
  assert.throws(() => pinModels(entry({ completion: '0.000001' }), ['x/router']), /lists no prompt price/);
  assert.throws(() => pinModels(entry({ prompt: '0.000001', completion: 'n/a' }), ['x/router']), e => /completion price that is not a number/.test(e.message) && !e.message.includes('n/a'));
  assert.throws(() => pinModels(entry({ prompt: '0', completion: '0', request: '-1' }), ['x/router']), /request price that is not a number/);
  assert.equal(pinModels(entry({ prompt: '0', completion: '0' }), ['x/router'])[0].pricing.prompt, 0, 'a listed zero (free model) is allowed');
});

test('a network error is charged its reservation once: the call is sent once and not retried', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    let n = 0;
    const fetchImpl = async () => { n++; throw new Error('socket hang up'); };
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) });
    const call = rowsOf(out).find(r => r.kind === 'call');
    const w = worstCost(pinned[0], cmsAdviceText(), 100);
    assert.equal(n, 1);
    assert.equal(call.ok, false);
    assert.ok(Math.abs(call.costUsd - w) < 1e-9, `${call.costUsd} vs ${w}`);
    assert.ok(Math.abs(res.spentUsd - w) < 1e-6);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an existing --out log is refused, so two sessions never share one log', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    writeFileSync(out, '{"kind":"session"}\n');
    const fetchImpl = fakeFetch(ok('x'));
    await assert.rejects(runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 10, budgetUsd: 1, fetchImpl }), /already exists/);
    assert.equal(fetchImpl.seen.length, 0);
    // A dangling link at --out passes an existence check, but not the exclusive create that claims the log.
    const link = join(dir, 'link.jsonl');
    symlinkSync(join(dir, 'missing-target.jsonl'), link);
    await assert.rejects(runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out: link, reps: 1, maxTokens: 10, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']) }), /already exists/);
    assert.equal(fetchImpl.seen.length, 0);
    assert.throws(() => readFileSync(join(dir, 'missing-target.jsonl')), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a run without a positive budget is refused before any request', async () => {
  const fetchImpl = fakeFetch(ok('x'));
  await assert.rejects(runCalls({ cfg, pinned, key: FAKE_KEY, out: join(tmpdir(), 'never.jsonl'), reps: 1, maxTokens: 10, budgetUsd: 0, fetchImpl }), /budget-usd must be a positive number/);
  assert.equal(fetchImpl.seen.length, 0);
});
