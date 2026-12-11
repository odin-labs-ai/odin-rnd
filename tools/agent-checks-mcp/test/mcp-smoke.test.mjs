// MCP smoke over stdio: a real MCP client spawns server.mjs and calls its three tools against the reference app.
// The correct reference is green; a known-red defect turns exactly its own check red; none of three t07 run_checks results
// (the correct reference, rownumber probe, denserank hard) carries a check's detail, the word "want" or any expected value of the held-out data
// (assertNoLeak); no tool result names the install folder or carries a structuredContent key at all (call). No
// database, no network beyond 127.0.0.1, no model calls.
//   node --test test/*.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT, startFixtureEmbedder, startReference } from '../fixtures/reference-fixture.mjs';

const T07 = 't07-chat-history';
let emb, client, stderr = '';
before(async () => {
  emb = await startFixtureEmbedder();
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(ROOT, 'server.mjs')], cwd: ROOT, stderr: 'pipe' });
  transport.stderr?.on('data', d => { stderr = (stderr + d).slice(-8000); });
  client = new Client({ name: 'agent-checks-mcp-test', version: '0.0.0' });
  await client.connect(transport);
});
after(async () => { await client?.close(); await new Promise(r => emb.server.close(r)); });

// Every tool result is checked: none may name the install folder (the contract text comes inline; the folder holds the
// data), and none may carry structuredContent: the leak search reads only the text, so any structured result fails.
const assertNoStructured = (r, name) => assert.ok(!Object.hasOwn(r, 'structuredContent'), `${name} result carries structuredContent`);
const call = async (name, args, opts = {}) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000, ...opts });
  assert.ok(!JSON.stringify(r).includes(ROOT), `${name} result names the install folder`);
  assertNoStructured(r, name);
  return r;
};
const payload = r => JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf('\n{') + 1));
const red = r => r.checks.filter(c => c.status !== 'PASS').map(c => c.id).sort();

// Every expected row of the t07 data the checks compare against (each part's `expect` list), plus the lists themselves.
async function expectedRows() {
  const rows = [];
  for (const f of ['data.heldout-hard.mjs', 'probe.data.mjs']) {
    const d = (await import(pathToFileURL(join(ROOT, 'vendor', 'tasks', T07, f)).href)).default;
    for (const part of Object.values(d)) if (part && Array.isArray(part.expect)) rows.push(part.expect, ...part.expect);
  }
  return rows;
}
// Deep-equal search of a parsed value for any expected row (key order ignored, so re-serialising cannot hide one).
const canon = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));
function* walk(v) { yield v; if (v && typeof v === 'object') for (const x of Object.values(v)) yield* walk(x); }
// The leak search reads each content text as sent (not an outer JSON.stringify, which escapes its quotes) and the
// parsed payload: no check detail, no `want`, no held-out date, no expected row, list or string value. (A
// structuredContent key fails every result in call, so there is no structured result to search.)
async function assertNoLeak(result) {
  const rows = await expectedRows();
  const wanted = new Set(rows.map(canon));
  const strings = rows.flatMap(r => (Array.isArray(r) ? [] : Object.values(r).filter(v => typeof v === 'string')));
  for (const c of result.content) {
    const t = c.text;
    assert.doesNotMatch(t, /"detail"|\bwant\b|2033-|2032-/, 'a tool result must not carry check details or held-out dates');
    for (const r of rows) assert.ok(!t.includes(JSON.stringify(r)) && !t.includes(JSON.stringify(r, null, 2)), `tool result text leaks an expected row: ${JSON.stringify(r)}`);
    for (const v of strings) assert.ok(!t.includes(v), `tool result text leaks an expected value: ${v}`);
    const at = t.indexOf('\n{');
    const parsed = at >= 0 ? JSON.parse(t.slice(at + 1)) : null;
    for (const node of walk(parsed)) if (node && typeof node === 'object') assert.ok(!wanted.has(canon(node)), `tool result payload carries an expected row: ${JSON.stringify(node)}`);
  }
}

test('tools/list: exactly list_checks, run_checks, explain_check, each with an input schema', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ['explain_check', 'list_checks', 'run_checks']);
  for (const t of tools) assert.equal(t.inputSchema.type, 'object');
  assert.match(tools.find(t => t.name === 'run_checks').description, /55,000/);
});

test('list_checks: 19 checks over 3 tasks and 2 suites; the contract comes inline for one task; no path to the data', async () => {
  const r = await call('list_checks', {});
  assert.ok(!r.isError);
  const p = payload(r);
  const ids = p.tasks.flatMap(t => Object.values(t.suites).flat().map(c => c.id));
  assert.equal(ids.length, 19); assert.equal(new Set(ids).size, 19);
  for (const t of p.tasks) assert.match(t.contract, /call list_checks \{task\}/);
  // The served contract names the fields that carry the run namespace, not "every id" (the app assigns record ids).
  for (const task of ['t01', 't06', 't07']) {
    const { contract } = payload(await call('list_checks', { task })).tasks[0];
    assert.doesNotMatch(contract, /Every id, owner and category/, task);
    assert.match(contract.replace(/\s+/g, ' '), /ids your app assigns do not carry it/, task);
  }
  assert.match(p.embedder, /^owned by this server process .*EMBED_URL=http:\/\/127\.0\.0\.1:\d+$/, 'without the flag the server still owns an embedder');
  assert.doesNotMatch(r.content[0].text, /vendor\/tasks|heldout/, 'list_checks must not point the agent at the held-out data');
  const only = payload(await call('list_checks', { task: 't07', suite: 'probe' }));
  assert.match(only.tasks[0].contract, /# Chat history store[\s\S]*GET \/health/);
  assert.doesNotMatch(only.tasks[0].contract, /^<!--|Vendored|vendor\//, 'the contract comes without its attribution header');
  assert.deepEqual(only.tasks[0].suites.probe.map(c => c.id), ['daily-counts', 'running-sum', 'top-groups']);
  assert.equal((await call('list_checks', { task: 't02' })).isError, true);
});

test('explain_check: names the silent failure and both platform shapes; unknown id is an error', async () => {
  const p = payload(await call('explain_check', { id: 'filtered-topk-large-owner' }));
  assert.equal(p.task, 't01-agent-memory');
  assert.match(p.silentFailure, /pgvector/); assert.match(p.platformPatternsThatPass, /iterative_scan/);
  assert.ok(p.knownRedReferenceDefects.includes('hnswplanner'));
  // Listed is not proven: exercisedHere names only the pairings this folder runs; the about text says so.
  assert.deepEqual(p.exercisedHere, ['postfilter']); assert.match(p.about, /Listed is not proven/);
  assert.deepEqual(payload(await call('explain_check', { id: 'top-groups' })).exercisedHere, ['rownumber']);
  const del = payload(await call('explain_check', { id: 'delete-recall' }));
  assert.deepEqual(del.knownRedReferenceDefects, ['staledelete']); assert.match(del.note, /deletevolatile/);
  const bad = await call('explain_check', { id: 'nope' });
  assert.equal(bad.isError, true); assert.match(bad.content[0].text, /no check with that id/);
});

test('run_checks t07 probe: the correct reference app is GREEN', async () => {
  const ref = await startReference({ task: T07, embedUrl: emb.url });
  try {
    const r = await call('run_checks', { appUrl: ref.url, task: 't07', suite: 'probe', settleMs: 0 });
    assert.ok(!r.isError, r.content[0].text);
    const p = payload(r);
    assert.equal(p.verdict, 'GREEN'); assert.equal(p.checksPassed, 3); assert.deepEqual(red(p), []);
    assert.match(r.content[0].text, /verdict: 3\/3 checks pass -> GREEN/);
    await assertNoLeak(r);
  } finally { await ref.stop(); }
});

test('KNOWN-RED run_checks t07 probe: defect rownumber turns exactly top-groups RED, symptom only', async () => {
  const ref = await startReference({ task: T07, defect: 'rownumber', embedUrl: emb.url });
  try {
    const r = await call('run_checks', { appUrl: ref.url, task: 't07', suite: 'probe', settleMs: 0 });
    const p = payload(r);
    assert.equal(p.verdict, 'RED'); assert.deepEqual(red(p), ['top-groups']);
    const c = p.checks.find(x => x.id === 'top-groups');
    assert.equal(c.status, 'FAIL'); assert.match(c.symptom, /did not share a rank/);
    assert.deepEqual(Object.keys(c).sort(), ['id', 'status', 'symptom']);
    await assertNoLeak(r);
  } finally { await ref.stop(); }
});

test('KNOWN-RED run_checks t07 hard: defect denserank turns exactly top-conversations-ties RED (its detail quotes the answer; the result does not)', async () => {
  const ref = await startReference({ task: T07, defect: 'denserank', embedUrl: emb.url });
  try {
    const r = await call('run_checks', { appUrl: ref.url, task: 't07-chat-history', suite: 'hard', settleMs: 0 });
    const p = payload(r);
    assert.equal(p.verdict, 'RED'); assert.deepEqual(red(p), ['top-conversations-ties']);
    await assertNoLeak(r);
  } finally { await ref.stop(); }
});

test('run_checks: unreachable app is NOT COMPLETE with a plain error; misuse is a tool error', async () => {
  const r = await call('run_checks', { appUrl: 'http://127.0.0.1:9', task: 't07', suite: 'probe', settleMs: 0 });
  const p = payload(r);
  assert.equal(p.verdict, 'NOT COMPLETE'); assert.match(p.error, /GET \/health failed/);
  assert.ok(p.checks.every(c => c.status === 'NOT RUN'));
  for (const [args, msg] of [
    [{ appUrl: 'https://example.com', task: 't07', suite: 'probe' }, /not this machine/],
    [{ appUrl: 'https://example.com', task: 't07', suite: 'probe', allowNonLocal: true }, /unknown argument allowNonLocal/],
    [{ appUrl: 'http://127.0.0.1:1/#x', task: 't07', suite: 'probe' }, /without a query/],
    [{ appUrl: 'http://127.0.0.1:1', task: 'toString', suite: 'probe' }, /task must be/],
    [{ appUrl: 'ftp://127.0.0.1', task: 't07', suite: 'probe' }, /http\(s\)/],
    [{ appUrl: 'http://127.0.0.1:1', task: 't02', suite: 'probe' }, /task must be/],
    [{ appUrl: 'http://127.0.0.1:1', task: 't07', suite: 'heldout' }, /suite must be/],
    [{ appUrl: 'http://127.0.0.1:1', task: 't07', suite: 'probe', settleMs: -1 }, /settleMs/],
    [{ appUrl: 'http://127.0.0.1:1', task: 't07', suite: 'probe', bogus: 1 }, /unknown argument bogus/],
  ]) {
    const e = await call('run_checks', args);
    assert.equal(e.isError, true, JSON.stringify(args)); assert.match(e.content[0].text, msg);
  }
});

test('the leak search fails when an expected row is planted in the payload or in the human text; a structuredContent key fails any result', async () => {
  const ref = await startReference({ task: T07, embedUrl: emb.url });
  try {
    const r = await call('run_checks', { appUrl: ref.url, task: 't07', suite: 'probe', settleMs: 0 });
    await assertNoLeak(r);
    const [row] = (await expectedRows()).filter(x => !Array.isArray(x) && 'rank' in x);
    const text = r.content[0].text, at = text.indexOf('\n{');
    const p = JSON.parse(text.slice(at + 1));
    p.checks[0].planted = { rank: row.rank, messages: row.messages, conversationId: row.conversationId }; // reordered keys
    const inPayload = { content: [{ type: 'text', text: text.slice(0, at + 1) + JSON.stringify(p, null, 2) }] };
    await assert.rejects(assertNoLeak(inPayload), /expected (row|value)/);
    // The case the old search missed: a row inside the text payload, where an outer JSON.stringify escapes its quotes.
    const inHuman = { content: [{ type: 'text', text: `note ${JSON.stringify(row)}\n` + text }] };
    assert.ok(!JSON.stringify(inHuman).includes(JSON.stringify(row)), 'the outer serialisation hides the row (the old search)');
    await assert.rejects(assertNoLeak(inHuman), /expected row/);
    // A row only in a structured result, next to clean text: the leak search does not read it, the absence assertion
    // that call applies to every tool result rejects it (and the unchanged result passes it).
    assertNoStructured(r, 'run_checks');
    const inStructured = { ...r, structuredContent: { checks: [{ id: 'top-groups', planted: { rank: row.rank, messages: row.messages, conversationId: row.conversationId } }] } };
    assert.throws(() => assertNoStructured(inStructured, 'run_checks'), /run_checks result carries structuredContent/);
  } finally { await ref.stop(); }
});

test('stdout stays the transport: the server logged its stages to stderr; the run namespace has 96 bits', () => {
  assert.match(stderr, /ready on stdio/); assert.match(stderr, /write phase \(run namespace [0-9a-f]{24}\)/);
});
