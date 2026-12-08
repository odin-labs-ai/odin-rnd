// node --test tools/recommendation-tracker/test/
// The runner, against a fake fetch: no network, no key, no spend.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { buildPlan, pinModels, promptTokens, runCalls, worstCost } from '../lib/openrouter.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig(join(here, '..', 'targets', 'datastores.json'));
const listing = JSON.parse(readFileSync(join(here, 'fixtures', 'listing.json'), 'utf8')).data;
const pinned = pinModels(listing, ['example/model-a', 'example/model-b']);
const FAKE_KEY = 'sk-fake-test-key-0123456789';
const tmp = () => mkdtempSync(join(tmpdir(), 'rectrack-'));
const rowsOf = p => readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

/** A fake OpenRouter chat endpoint. `reply(body)` returns { status, json }. Records every request. */
function fakeFetch(reply) {
  const seen = [];
  const f = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, headers: init.headers, body });
    const { status = 200, json } = reply(body, seen.length);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) };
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
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice', 'cms:agent']), concurrency: 2 });
    assert.deepEqual(res, { calls: 2, spentUsd: 0.0002, stoppedByBudget: false });
    const rows = rowsOf(out);
    assert.deepEqual(rows.map(r => r.kind), ['session', 'call', 'call', 'end']);
    assert.equal(rows[0].configSha256, cfg.sha256);
    assert.ok(!readFileSync(out, 'utf8').includes(FAKE_KEY), 'the key must never reach the log');
    assert.equal(fetchImpl.seen[0].headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(fetchImpl.seen[0].body.max_tokens, 100);
    assert.deepEqual(fetchImpl.seen[0].body.usage, { include: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the budget guard stops before a call whose worst case would pass the cap, and logs the stop', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const one = worstCost(pinned[0], 'x'.repeat(400), 1000);
    // Every call costs about its worst case; a cap of 2.5 worst cases admits two calls and refuses the third.
    const fetchImpl = fakeFetch(ok('Top pick: Redis', one));
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 1000, budgetUsd: one * 2.5, fetchImpl, concurrency: 1 });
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
    assert.equal(call.costSource, 'worst case (no usage.cost)');
    assert.ok(call.costUsd > 0);
    assert.equal(res.spentUsd, +call.costUsd.toFixed(6));
  } finally { rmSync(dir, { recursive: true, force: true }); }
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

test('retryable statuses are retried up to three attempts', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = fakeFetch((_, n) => (n < 3 ? { status: 503, json: { error: { message: 'busy' } } } : ok('Top pick: Redis')()));
    await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']), sleep: async () => {} });
    const call = rowsOf(out).find(r => r.kind === 'call');
    assert.equal(call.attempts, 3);
    assert.equal(call.ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a model with a missing, non-numeric or negative price is refused at pin time, never priced at zero', () => {
  const entry = pricing => [{ id: 'x/router', pricing }];
  assert.throws(() => pinModels(entry({ prompt: '-1', completion: '-1' }), ['x/router']), /prompt price "-1"; the budget guard cannot bound it/);
  assert.throws(() => pinModels(entry({ completion: '0.000001' }), ['x/router']), /lists no prompt price/);
  assert.throws(() => pinModels(entry({ prompt: '0.000001', completion: 'n/a' }), ['x/router']), /completion price "n\/a"/);
  assert.throws(() => pinModels(entry({ prompt: '0', completion: '0', request: '-1' }), ['x/router']), /request price "-1"/);
  assert.equal(pinModels(entry({ prompt: '0', completion: '0' }), ['x/router'])[0].pricing.prompt, 0, 'a listed zero (free model) is allowed');
});

test('every attempt is charged: three timeouts cost three worst cases, not one', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    const fetchImpl = async () => { throw new Error('socket hang up'); };
    const res = await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: 1, fetchImpl, only: new Set(['cms:advice']), sleep: async () => {} });
    const call = rowsOf(out).find(r => r.kind === 'call');
    const p = { text: cfg.forms.advice.template.replace('{{TASK}}', cfg.tasks.find(t => t.id === 'cms').task) };
    const w = worstCost(pinned[0], p.text, 100);
    assert.equal(call.attempts, 3);
    assert.ok(Math.abs(call.costUsd - 3 * w) < 1e-9, `${call.costUsd} vs ${3 * w}`);
    assert.ok(Math.abs(res.spentUsd - 3 * w) < 1e-6);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a retry that would pass the budget is not sent', async () => {
  const dir = tmp();
  try {
    const out = join(dir, 'rows.jsonl');
    let n = 0;
    const fetchImpl = async () => { n++; throw new Error('socket hang up'); };
    const w = worstCost(pinned[0], 'x'.repeat(400), 100);
    await runCalls({ cfg, pinned: [pinned[0]], key: FAKE_KEY, out, reps: 1, maxTokens: 100, budgetUsd: w * 1.5, fetchImpl, only: new Set(['cms:advice']), sleep: async () => {} });
    const call = rowsOf(out).find(r => r.kind === 'call');
    assert.equal(n, 1);
    assert.equal(call.retryStoppedByBudget, true);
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
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a run without a positive budget is refused before any request', async () => {
  const fetchImpl = fakeFetch(ok('x'));
  await assert.rejects(runCalls({ cfg, pinned, key: FAKE_KEY, out: join(tmpdir(), 'never.jsonl'), reps: 1, maxTokens: 10, budgetUsd: 0, fetchImpl }), /budget-usd must be a positive number/);
  assert.equal(fetchImpl.seen.length, 0);
});
