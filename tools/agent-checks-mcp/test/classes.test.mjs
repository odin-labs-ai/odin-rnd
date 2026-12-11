// The input classes of the 9 December fix pass, table-driven, each row through the real entry point:
//   class 1 (argument parsing): the command lines of server.mjs and demo.mjs (child processes) and the arguments of
//     run_checks, list_checks and explain_check (a real MCP client over stdio). Rows: typo option, empty value,
//     option-shaped value, blank number, duplicate (a repeated option; the tool arguments have no list input and a
//     JSON object cannot repeat a key, so that row is N/A there), stray positional. Each row asserts the refusal and
//     that nothing happened: a refused server command line binds no embedder, a refused demo starts no app, a refused
//     run_checks sends no request to the app.
//   class 3 (error text): no tool result names a path into this folder, echoes the given id, tool name or host,
//     carries an app's response body, or carries the value of an environment proxy setting.
//   pre-review item 1: a run refuses to start while Node's environment proxy is switched on, with or without a proxy
//     variable, also when NODE_OPTIONS spells the option partly quoted (the proxy sees nothing).
//   review row items: appUrl must spell the loopback address literally (127.1 and the like are refused, nothing sent);
//     a cancel or an unanswered request stops all later dispatch, keeps the finished checks and leaves the others NOT
//     RUN, never FAIL; the demo's match needs exactly the expected FAILs and a PASS for every other check.
// Classes 2, 4 and 5 do not apply: this tool writes no file on request, makes no paid call and reads no connection
// setting. No database, no network beyond 127.0.0.1, no model calls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT, startFixtureEmbedder, startReference } from '../fixtures/reference-fixture.mjs';

const SERVER = join(ROOT, 'server.mjs');
const DEMO = join(ROOT, 'demo.mjs');

// Run a command line to its end (stdin closed, so a server that did start exits once it has bound its embedder).
// Resolves on 'close', not 'exit': 'exit' can come before the last stdout or stderr data.
function runCli(file, args, { timeoutMs = 180000 } = {}) {
  return new Promise(res => {
    const child = spawn(process.execPath, [file, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code, signal) => { clearTimeout(t); res({ code, signal, stdout, stderr }); });
  });
}

// --- class 1: the server's command line ---------------------------------------------------------------------------
const SERVER_ROWS = [
  ['typo option', ['--embeder-port', '7997']],
  ['typo option, single dash', ['-embedder-port', '7997']],
  ['empty value', ['--embedder-port', '']],
  ['empty value, = form', ['--embedder-port=']],
  ['option-shaped value', ['--embedder-port', '--verbose']],
  ['option-shaped value, = form', ['--embedder-port=-1']],
  ['blank number', ['--embedder-port', ' ']],
  ['number not in plain digits', ['--embedder-port', '1e3']],
  ['number out of range', ['--embedder-port', '70000']],
  ['duplicate option', ['--embedder-port', '7997', '--embedder-port', '7998']],
  ['stray positional', ['serve']],
];
for (const [row, args] of SERVER_ROWS) {
  test(`class 1, server.mjs, ${row}: exit 2 before any port is bound`, async () => {
    const r = await runCli(SERVER, args, { timeoutMs: 20000 });
    assert.equal(r.code, 2, `exit ${r.code}; stderr: ${r.stderr}`);
    assert.match(r.stderr, /usage: node server\.mjs/);
    assert.doesNotMatch(r.stderr, /fixture embedder|ready on stdio/, 'an embedder was bound or the server started');
    assert.equal(r.stdout, '');
  });
}

// --- class 1: the demo's command line -----------------------------------------------------------------------------
const DEMO_ROWS = [
  ['typo option', ['--tsak', 't01']],
  ['typo option, single dash', ['-task', 't01']],
  ['empty value', ['--task', '']],
  ['empty value, = form', ['--settle-ms=']],
  ['option-shaped value', ['--defect', '--suite']],
  ['option-shaped value, = form', ['--defect=-x']],
  ['blank number', ['--settle-ms', ' ']],
  ['number not in plain digits', ['--settle-ms', '1e3']],
  ['duplicate option', ['--task', 't01', '--task', 't07']],
  ['stray positional', ['extra']],
  ['a second "--" (only one leading "--" is ignored)', ['--', '--', '--task', 't07']],
  ['a typo after the leading "--"', ['--', '--bogus']],
];
for (const [row, args] of DEMO_ROWS) {
  test(`class 1, demo.mjs, ${row}: exit 2 before any process is started`, async () => {
    const r = await runCli(DEMO, args);
    assert.equal(r.code, 2, `exit ${r.code}; stderr: ${r.stderr.slice(-400)}`);
    assert.match(r.stderr, /usage: node demo\.mjs/);
    assert.doesNotMatch(r.stdout, /=== reference app/, 'the demo started an app');
  });
}

test('class 1, demo.mjs: the README command shape `pnpm demo -- --task t07` (one leading "--") still runs', async () => {
  const r = await runCli(DEMO, ['--', '--task', 't07']);
  assert.equal(r.code, 0, r.stderr.slice(-400));
  assert.match(r.stdout, /demo: as expected/);
});

// --- the tool arguments, through a real MCP client --------------------------------------------------------------
// An app that counts every request and answers the write requests with 500 and a marker body (class 3).
const BODY_MARKER = `app-body-${randomBytes(6).toString('hex')}`;
let hits = 0;
const app = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    hits++;
    if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
    res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: BODY_MARKER, path: ROOT }));
  });
});
let appUrl, client;
const clients = [];
async function connect(env, nodeArgs = []) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [...nodeArgs, SERVER], cwd: ROOT, stderr: 'ignore', ...(env ? { env } : {}) });
  const c = new Client({ name: 'classes-test', version: '0.0.0' });
  await c.connect(transport);
  clients.push(c);
  return c;
}
before(async () => {
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  appUrl = `http://127.0.0.1:${app.address().port}`;
  client = await connect();
});
after(async () => { for (const c of clients) await c.close().catch(() => {}); await new Promise(r => app.close(r)); });

const text = r => r.content.map(c => c.text).join('\n');
// Every result: no path into this folder (class 3).
async function call(name, args, c = client) {
  const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 60000 });
  assert.ok(!JSON.stringify(r).includes(ROOT), `${name} result names a path into this folder`);
  return r;
}

const run = extra => ({ appUrl, task: 't07', suite: 'probe', settleMs: 0, ...extra });
const NA = Symbol('not applicable');
const TOOL_ROWS = [
  // [row, tool, arguments (a function: appUrl is known only once the app listens), expected message]
  ['typo key', 'run_checks', () => run({ settleMS: 0 }), /unknown argument settleMS/],
  ['empty value: appUrl', 'run_checks', () => run({ appUrl: '' }), /appUrl must be/],
  ['empty value: task', 'run_checks', () => run({ task: '' }), /task must be/],
  ['empty value: suite', 'run_checks', () => run({ suite: '' }), /suite must be/],
  ['option-shaped or padded value: appUrl with a leading space', 'run_checks', () => run({ appUrl: ` ${appUrl}` }), /without spaces/],
  ['option-shaped or padded value: appUrl with a trailing newline', 'run_checks', () => run({ appUrl: `${appUrl}\n` }), /without spaces/],
  ['option-shaped or padded value: task', 'run_checks', () => run({ task: '--t07' }), /task must be/],
  ['blank number: settleMs ""', 'run_checks', () => run({ settleMs: '' }), /settleMs must be an integer/],
  ['blank number: settleMs " "', 'run_checks', () => run({ settleMs: ' ' }), /settleMs must be an integer/],
  ['number as a string: settleMs "0"', 'run_checks', () => run({ settleMs: '0' }), /settleMs must be an integer/],
  ['non-finite number: settleMs null (JSON for NaN and Infinity)', 'run_checks', () => run({ settleMs: null }), /settleMs must be an integer/],
  ['fraction: reqTimeoutMs 1500.5', 'run_checks', () => run({ reqTimeoutMs: 1500.5 }), /reqTimeoutMs must be an integer/],
  ['duplicate list value', 'run_checks', NA, 'no tool argument is a list, and a JSON object cannot repeat a key'],
  ['typo key', 'list_checks', () => ({ taks: 't01' }), /unknown argument taks/],
  ['empty value: task', 'list_checks', () => ({ task: '' }), /task must be/],
  ['padded value: task', 'list_checks', () => ({ task: ' t01' }), /task must be/],
  ['empty value: suite', 'list_checks', () => ({ suite: '' }), /suite must be/],
  ['typo key', 'explain_check', () => ({ ids: 'top-groups' }), /unknown argument ids/],
  ['empty value: id', 'explain_check', () => ({ id: '' }), /id must be a check id/],
  ['not a string: id', 'explain_check', () => ({ id: 5 }), /id must be a check id/],
];
for (const [row, tool, args, msg] of TOOL_ROWS) {
  if (args === NA) { test(`class 1, ${tool}, ${row}: N/A`, { skip: msg }, () => {}); continue; }
  test(`class 1, ${tool}, ${row}: refused, nothing sent to the app`, async () => {
    const before = hits;
    const r = await call(tool, args());
    assert.equal(r.isError, true, text(r).slice(0, 300));
    assert.match(text(r), msg);
    assert.equal(hits, before, `${hits - before} request(s) reached the app`);
  });
}

// --- class 3: error and result text -----------------------------------------------------------------------------
test('class 3, explain_check: an unknown id is not echoed (here: a path into this folder)', async () => {
  const r = await call('explain_check', { id: join(ROOT, 'vendor') });
  assert.equal(r.isError, true);
  assert.match(text(r), /no check with that id/);
});

test('class 3, run_checks: a non-local host is refused without echoing it', async () => {
  const host = `h${randomBytes(6).toString('hex')}.example`;
  const r = await call('run_checks', run({ appUrl: `http://${host}:8080` }));
  assert.equal(r.isError, true);
  assert.match(text(r), /not this machine/);
  assert.ok(!text(r).includes(host), 'the host is echoed');
});

test('class 3, an unknown tool name is not echoed (here: a path into this folder)', async () => {
  const r = await call(join(ROOT, 'vendor'), {});
  assert.equal(r.isError, true);
  assert.match(text(r), /unknown tool/);
});

// Spellings the URL parser turns into a loopback address: only the literal 127.0.0.1 or [::1] is accepted.
const HOST_SPELLINGS = [
  ['127.1', p => `http://127.1:${p}`],
  ['hex 0x7f.1', p => `http://0x7f.1:${p}`],
  ['one number 2130706433', p => `http://2130706433:${p}`],
  ['octal 0177.0.0.1', p => `http://0177.0.0.1:${p}`],
  ['padded 127.000.000.001', p => `http://127.000.000.001:${p}`],
  ['trailing dot', p => `http://127.0.0.1.:${p}`],
  ['percent-encoded digit', p => `http://127.0.0.%31:${p}`],
  ['no slashes after the scheme', p => `http:127.0.0.1:${p}`],
  ['one slash after the scheme', p => `http:/127.0.0.1:${p}`],
  ['long IPv6 form', p => `http://[0:0:0:0:0:0:0:1]:${p}`],
];
for (const [row, url] of HOST_SPELLINGS) {
  test(`review row, run_checks, appUrl host ${row}: refused, nothing sent to the app`, async () => {
    const before = hits;
    const r = await call('run_checks', run({ appUrl: url(new URL(appUrl).port) }));
    assert.equal(r.isError, true, text(r).slice(0, 300));
    assert.match(text(r), /not this machine/);
    assert.equal(hits, before, `${hits - before} request(s) reached the app`);
  });
}

test('review row, run_checks: the literal loopback spellings are still accepted and kept as written', async () => {
  const { parseRunArgs } = await import('../checks.mjs');
  for (const u of ['http://127.0.0.1:8080', 'HTTP://127.0.0.1:8080/api/', 'http://[::1]:8080', 'https://127.0.0.1']) {
    const host = parseRunArgs({ appUrl: u, task: 't07', suite: 'probe' }).appUrl.split('/')[2].replace(/:\d+$/, '');
    assert.ok(['127.0.0.1', '[::1]'].includes(host), u);
  }
});

test('class 3, run_checks: the app\'s response body never reaches the result', async () => {
  const r = await call('run_checks', run());
  assert.ok(!text(r).includes(BODY_MARKER), 'the app body reached the result');
  assert.match(text(r), /NOT COMPLETE|RED/);
});

// --- pre-review item 1: Node's environment proxy ------------------------------------------------------------------
test('item 1: envProxyApplies reads the switch (env var, flag, NODE_OPTIONS); the switch alone refuses, a proxy variable alone does not', async () => {
  const { envProxyApplies } = await import('../checks.mjs');
  assert.equal(typeof envProxyApplies, 'function', 'checks.mjs exports envProxyApplies');
  const proxy = 'http://127.0.0.1:9';
  for (const k of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) {
    assert.equal(envProxyApplies({ NODE_USE_ENV_PROXY: '1', [k]: proxy }, []), true, k);
    assert.equal(envProxyApplies({ [k]: proxy }, ['--use-env-proxy']), true, `${k} + flag`);
    assert.equal(envProxyApplies({ NODE_OPTIONS: '--max-old-space-size=4096 --use-env-proxy', [k]: proxy }, []), true, `${k} + NODE_OPTIONS`);
    // Node 22 also takes the flag quoted in NODE_OPTIONS, or with a value: any form counts.
    assert.equal(envProxyApplies({ NODE_OPTIONS: '"--use-env-proxy"', [k]: proxy }, []), true, `${k} + quoted NODE_OPTIONS`);
    assert.equal(envProxyApplies({ NODE_OPTIONS: '--max-old-space-size=4096 \'--use-env-proxy\'', [k]: proxy }, []), true, `${k} + single-quoted NODE_OPTIONS`);
    assert.equal(envProxyApplies({ NODE_OPTIONS: '--use-env-proxy=1', [k]: proxy }, []), true, `${k} + NODE_OPTIONS =value`);
    assert.equal(envProxyApplies({ [k]: proxy }, ['--use-env-proxy=1']), true, `${k} + flag =value`);
    // Node treats `_` in an option name as `-`: the underscore spellings switch it on too.
    assert.equal(envProxyApplies({ [k]: proxy }, ['--use_env_proxy']), true, `${k} + flag with underscores`);
    assert.equal(envProxyApplies({ NODE_OPTIONS: '--use_env_proxy', [k]: proxy }, []), true, `${k} + NODE_OPTIONS with underscores`);
    assert.equal(envProxyApplies({ NODE_OPTIONS: '--use-env_proxy', [k]: proxy }, []), true, `${k} + NODE_OPTIONS mixed`);
    assert.equal(envProxyApplies({ [k]: proxy }, []), false, `${k} without the switch`);
    assert.equal(envProxyApplies({ NODE_USE_ENV_PROXY: '1', [k]: '' }, []), true, `${k} empty, switch on`);
  }
  // The switch alone refuses: no proxy variable needs to be set.
  assert.equal(envProxyApplies({ NODE_USE_ENV_PROXY: '1' }, []), true, 'switch without a proxy');
  // Present with any value counts, the empty string and 0 included; only an absent variable does not.
  assert.equal(envProxyApplies({ NODE_USE_ENV_PROXY: '' }, []), true, 'NODE_USE_ENV_PROXY present but empty');
  assert.equal(envProxyApplies({ NODE_USE_ENV_PROXY: '', HTTP_PROXY: 'http://127.0.0.1:9' }, []), true, 'empty switch with a proxy');
  assert.equal(envProxyApplies({ NODE_USE_ENV_PROXY: '0' }, []), true, 'NODE_USE_ENV_PROXY=0');
  assert.equal(envProxyApplies({}, ['--use-env-proxy']), true, 'flag without a proxy');
  assert.equal(envProxyApplies({ NODE_OPTIONS: '--use-env-proxy' }, []), true, 'NODE_OPTIONS without a proxy');
  assert.equal(envProxyApplies({ NODE_OPTIONS: '--max-old-space-size=4096' }, []), false, 'no switch');
});

test('review row: envProxyApplies reads a partly quoted option name the way Node does', async () => {
  const { envProxyApplies } = await import('../checks.mjs');
  const proxy = 'http://127.0.0.1:9';
  // Node 22 drops the quotes when it parses NODE_OPTIONS: each of these switches the proxy on (measured on 22.22).
  for (const o of ['--use-"env"-proxy', '--use_"env"_proxy', '"--use"-env-proxy', '--max-old-space-size=4096 --use-"env-pr"oxy']) {
    assert.equal(envProxyApplies({ NODE_OPTIONS: o, HTTP_PROXY: proxy }, []), true, o);
  }
  // Node refuses single quotes inside an option name; the guard still errs towards refusing.
  assert.equal(envProxyApplies({ NODE_OPTIONS: '--use-\'env\'-proxy', HTTP_PROXY: proxy }, []), true, 'single quotes');
  assert.equal(envProxyApplies({ HTTP_PROXY: proxy }, ['--use-"env"-proxy']), true, 'execArgv partly quoted');
});

// Start a server with `env` (a child process: Node reads NODE_OPTIONS itself at startup), then call run_checks: it
// must refuse, and neither the proxy nor the app may see a request.
async function proxyRefusal(env, nodeArgs = []) {
  let proxyHits = 0;
  const proxy = createServer((req, res) => { proxyHits++; res.writeHead(502); res.end(); });
  proxy.on('connect', (req, sock) => { proxyHits++; sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  try {
    // A proxy URL with credentials, assembled here: neither part may appear in the result.
    const user = `u${randomBytes(4).toString('hex')}`, pass = `p${randomBytes(8).toString('hex')}`;
    const proxyUrl = `http://${user}:${pass}@127.0.0.1:${proxy.address().port}`;
    const c = await connect({ PATH: process.env.PATH, ...env(proxyUrl) }, nodeArgs);
    const before = hits;
    const r = await call('run_checks', run(), c);
    assert.equal(r.isError, true, text(r).slice(0, 300));
    assert.match(text(r), /environment proxy/);
    for (const s of [user, pass, proxyUrl, String(proxy.address().port)]) assert.ok(!text(r).includes(s), 'the result carries a proxy setting value');
    assert.equal(proxyHits, 0, 'the proxy received a request');
    assert.equal(hits, before, 'the app received a request');
  } finally { await new Promise(r => proxy.close(r)); }
}

test('item 1: with NODE_USE_ENV_PROXY and HTTP_PROXY set, run_checks refuses; neither the proxy nor the app sees a request', async () => {
  await proxyRefusal(p => ({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: p, HTTPS_PROXY: p }));
});

test('review row: a server started with NODE_OPTIONS=--use-"env"-proxy and HTTP_PROXY refuses; the proxy sees nothing', async () => {
  await proxyRefusal(p => ({ NODE_OPTIONS: '--use-"env"-proxy', HTTP_PROXY: p, HTTPS_PROXY: p }));
});

test('review row: a server started with NODE_USE_ENV_PROXY and no proxy variable refuses', async () => {
  await proxyRefusal(() => ({ NODE_USE_ENV_PROXY: '1' }));
});

// A Node config file can switch use-env-proxy on with nothing on the command line but the config-file option and
// nothing in the environment: a server started that way refuses before any request (the file is not read).
test('review row: a server started with a Node config file (it turns on use-env-proxy) refuses; neither listener sees a request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-checks-cfg-'));
  const cfg = join(dir, 'node.config.json');
  writeFileSync(cfg, JSON.stringify({ nodeOptions: { 'use-env-proxy': true } }));
  try {
    await proxyRefusal(p => ({ HTTP_PROXY: p, HTTPS_PROXY: p }), [`--experimental-config-file=${cfg}`]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review row: envProxyApplies refuses every Node config-file option spelling (command line and NODE_OPTIONS)', async () => {
  const { envProxyApplies } = await import('../checks.mjs');
  for (const a of ['--experimental-config-file=x.json', '--experimental-config-file', '--experimental_config_file=x.json', '--experimental-default-config-file', '--experimental_default_config_file']) {
    assert.equal(envProxyApplies({}, [a]), true, a);
    assert.equal(envProxyApplies({ NODE_OPTIONS: a }, []), true, `NODE_OPTIONS ${a}`);
  }
  assert.equal(envProxyApplies({}, ['--max-old-space-size=4096', '--openssl-config=x.cnf']), false, 'unrelated options');
});

// --- review row: a cancel or an unanswered request stops the run -------------------------------------------------
test('review row: a cancel in the read phase keeps the finished checks and leaves the others NOT RUN, never FAIL', async () => {
  const { runChecks } = await import('../checks.mjs');
  const emb = await startFixtureEmbedder();
  const ref = await startReference({ task: 't07-chat-history', embedUrl: emb.url });
  const realFetch = globalThis.fetch;
  const ac = new AbortController();
  let reading = false, reads = 0;
  // The second read request (running-sum) is dispatched, then the run is cancelled while it is in flight: running-sum
  // had not finished when the cancel came, so it is NOT RUN even though its answer arrives afterwards.
  globalThis.fetch = (...a) => { if (reading && ++reads === 2) ac.abort(); return realFetch(...a); };
  try {
    const r = await runChecks({ appUrl: ref.url, task: 't07', suite: 'probe', settleMs: 0 },
      { signal: ac.signal, env: {}, execArgv: [], progress: m => { if (m === 'read phase') reading = true; } });
    const status = Object.fromEntries(r.checks.map(c => [c.id, c.status]));
    assert.equal(r.verdict, 'NOT COMPLETE');
    assert.match(r.error, /cancelled/);
    assert.deepEqual(status, { 'daily-counts': 'PASS', 'running-sum': 'NOT RUN', 'top-groups': 'NOT RUN' });
  } finally { globalThis.fetch = realFetch; await ref.stop(); await new Promise(r => emb.server.close(r)); }
});

test('recheck-1: a cancel while the final read is in flight leaves that check NOT RUN, never FAIL', async () => {
  const { runChecks } = await import('../checks.mjs');
  const emb = await startFixtureEmbedder();
  // Defect rownumber: an answered top-groups read would grade FAIL. No request follows the final read.
  const ref = await startReference({ task: 't07-chat-history', defect: 'rownumber', embedUrl: emb.url });
  const realFetch = globalThis.fetch;
  const ac = new AbortController();
  let reading = false, reads = 0;
  globalThis.fetch = (...a) => { if (reading && ++reads === 3) ac.abort(); return realFetch(...a); };
  try {
    const r = await runChecks({ appUrl: ref.url, task: 't07', suite: 'probe', settleMs: 0 },
      { signal: ac.signal, env: {}, execArgv: [], progress: m => { if (m === 'read phase') reading = true; } });
    assert.equal(reads, 3, 'the final read was dispatched');
    const status = Object.fromEntries(r.checks.map(c => [c.id, c.status]));
    assert.equal(r.verdict, 'NOT COMPLETE');
    assert.match(r.error, /cancelled/);
    assert.deepEqual(status, { 'daily-counts': 'PASS', 'running-sum': 'PASS', 'top-groups': 'NOT RUN' });
    assert.ok(r.checks.every(c => c.status !== 'FAIL' && (c.status === 'NOT RUN' || c.symptom === null)), 'no app-defect symptom');
  } finally { globalThis.fetch = realFetch; await ref.stop(); await new Promise(r => emb.server.close(r)); }
});

test('review row: after the first unanswered read no new request is dispatched; every check is NOT RUN', async () => {
  const { runChecks } = await import('../checks.mjs');
  let gets = 0, afterDrop = 0;
  const stub = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
      if (req.method === 'POST') { res.writeHead(201, { 'content-type': 'application/json' }); return res.end('{}'); }
      if (++gets === 1) return req.socket.destroy();
      afterDrop++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
    });
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  try {
    const r = await runChecks({ appUrl: `http://127.0.0.1:${stub.address().port}`, task: 't07', suite: 'probe', settleMs: 0 }, { env: {}, execArgv: [] });
    assert.equal(afterDrop, 0, `${afterDrop} request(s) dispatched after the unanswered one`);
    assert.equal(r.verdict, 'NOT COMPLETE');
    assert.match(r.error, /stopped answering/);
    assert.ok(r.checks.every(c => c.status === 'NOT RUN'), JSON.stringify(r.checks.map(c => c.status)));
  } finally { await new Promise(r => stub.close(r)); }
});

test('review row: the demo match needs exactly the expected FAILs and a PASS for every other check', async () => {
  const catalogue = await import('../catalogue.mjs');
  assert.equal(typeof catalogue.matchesExpectedRed, 'function', 'catalogue.mjs exports matchesExpectedRed (the demo uses it)');
  const res = (verdict, ...st) => ({ verdict, checks: st.map(([id, status]) => ({ id, status })) });
  const want = ['top-groups'];
  assert.equal(catalogue.matchesExpectedRed(res('RED', ['daily-counts', 'PASS'], ['top-groups', 'FAIL']), want), true);
  // A missing result (NOT RUN, no run error) is not the expected FAIL.
  assert.equal(catalogue.matchesExpectedRed(res('RED', ['daily-counts', 'PASS'], ['top-groups', 'NOT RUN']), want), false, 'expected check NOT RUN');
  assert.equal(catalogue.matchesExpectedRed(res('RED', ['daily-counts', 'NOT RUN'], ['top-groups', 'FAIL']), want), false, 'other check NOT RUN');
  assert.equal(catalogue.matchesExpectedRed(res('RED', ['daily-counts', 'FAIL'], ['top-groups', 'FAIL']), want), false, 'other check FAIL');
  assert.equal(catalogue.matchesExpectedRed(res('RED', ['daily-counts', 'PASS']), want), false, 'expected check absent');
  assert.equal(catalogue.matchesExpectedRed(res('NOT COMPLETE', ['daily-counts', 'PASS'], ['top-groups', 'FAIL']), want), false, 'not RED');
});
