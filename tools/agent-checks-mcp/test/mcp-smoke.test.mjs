// MCP smoke over stdio: a real MCP client spawns server.mjs and calls its three tools against the reference app.
// The correct reference is green; a known-red defect turns exactly its own check red; and no tool result carries a
// check's detail, the word "want" or any expected value of the held-out data. No database, no network beyond
// 127.0.0.1, no model calls. About 10 s.
//   node --test test/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT, startFixtureEmbedder, startReference } from './reference-fixture.mjs';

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

// Every tool result is checked: none may name the install folder (the contract text comes inline; the folder holds the data).
const call = async (name, args, opts = {}) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000, ...opts });
  assert.ok(!JSON.stringify(r).includes(ROOT), `${name} result names the install folder`);
  return r;
};
const payload = r => JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf('\n{') + 1));
const red = r => r.checks.filter(c => c.status !== 'PASS').map(c => c.id).sort();

// Every expected value of the t07 data the checks compare against, as it would appear in JSON.
async function expectedValues() {
  const vals = [];
  for (const f of ['data.heldout-hard.mjs', 'probe.data.mjs']) {
    const d = (await import(pathToFileURL(join(ROOT, 'vendor', 'tasks', T07, f)).href)).default;
    for (const part of Object.values(d)) {
      if (part && Array.isArray(part.expect)) for (const e of part.expect) vals.push(JSON.stringify(e), ...Object.values(e).filter(v => typeof v === 'string'));
    }
  }
  return vals;
}
async function assertNoLeak(result) {
  const s = JSON.stringify(result);
  assert.doesNotMatch(s, /"detail"|\bwant\b|2033-/, 'a tool result must not carry check details or held-out dates');
  for (const v of await expectedValues()) assert.ok(!s.includes(v), `tool result leaks an expected value: ${v}`);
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
  const bad = await call('explain_check', { id: 'nope' });
  assert.equal(bad.isError, true); assert.match(bad.content[0].text, /no check with id/);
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

test('stdout stays the transport: the server logged its stages to stderr', () => {
  assert.match(stderr, /ready on stdio/); assert.match(stderr, /write phase \(run namespace [0-9a-f]{8}\)/);
});
