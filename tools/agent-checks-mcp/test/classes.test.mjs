// The input classes of the 9 December fix pass, table-driven, each row through the real entry point:
//   class 1 (argument parsing): the command lines of server.mjs and demo.mjs (child processes) and the arguments of
//     run_checks, list_checks and explain_check (a real MCP client over stdio). Rows: typo option, empty value,
//     option-shaped value, blank number, duplicate (a repeated option; the tool arguments have no list input and a
//     JSON object cannot repeat a key, so that row is N/A there), stray positional. Each row asserts the refusal and
//     that nothing happened: a refused server command line binds no embedder, a refused demo starts no app, a refused
//     run_checks sends no request to the app.
//   class 3 (error text): no tool result names a path into this folder, echoes the given id or host, carries an app's
//     response body, or carries the value of an environment proxy setting.
//   pre-review item 1: a run refuses to start while Node's environment proxy is switched on (the proxy sees nothing).
// Classes 2, 4 and 5 do not apply: this tool writes no file on request, makes no paid call and reads no connection
// setting. No database, no network beyond 127.0.0.1, no model calls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT } from '../fixtures/reference-fixture.mjs';

const SERVER = join(ROOT, 'server.mjs');
const DEMO = join(ROOT, 'demo.mjs');

// Run a command line to its end (stdin closed, so a server that did start exits once it has bound its embedder).
function runCli(file, args, { timeoutMs = 180000 } = {}) {
  return new Promise(res => {
    const child = spawn(process.execPath, [file, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('exit', (code, signal) => { clearTimeout(t); res({ code, signal, stdout, stderr }); });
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
async function connect(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], cwd: ROOT, stderr: 'ignore', ...(env ? { env } : {}) });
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

test('class 3, run_checks: the app\'s response body never reaches the result', async () => {
  const r = await call('run_checks', run());
  assert.ok(!text(r).includes(BODY_MARKER), 'the app body reached the result');
  assert.match(text(r), /NOT COMPLETE|RED/);
});

// --- pre-review item 1: Node's environment proxy ------------------------------------------------------------------
test('item 1: envProxyApplies reads the switch (env var, flag, NODE_OPTIONS) and the four proxy variables', async () => {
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
    assert.equal(envProxyApplies({ NODE_USE_ENV_PROXY: '1', [k]: '' }, []), false, `${k} empty`);
  }
  assert.equal(envProxyApplies({ NODE_USE_ENV_PROXY: '1' }, []), false, 'switch without a proxy');
});

test('item 1: with NODE_USE_ENV_PROXY and HTTP_PROXY set, run_checks refuses; neither the proxy nor the app sees a request', async () => {
  let proxyHits = 0;
  const proxy = createServer((req, res) => { proxyHits++; res.writeHead(502); res.end(); });
  proxy.on('connect', (req, sock) => { proxyHits++; sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  try {
    // A proxy URL with credentials, assembled here: neither part may appear in the result.
    const user = `u${randomBytes(4).toString('hex')}`, pass = `p${randomBytes(8).toString('hex')}`;
    const proxyUrl = `http://${user}:${pass}@127.0.0.1:${proxy.address().port}`;
    const c = await connect({ PATH: process.env.PATH, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl });
    const before = hits;
    const r = await call('run_checks', run(), c);
    assert.equal(r.isError, true, text(r).slice(0, 300));
    assert.match(text(r), /environment proxy/);
    for (const s of [user, pass, proxyUrl, String(proxy.address().port)]) assert.ok(!text(r).includes(s), 'the result carries a proxy setting value');
    assert.equal(proxyHits, 0, 'the proxy received a request');
    assert.equal(hits, before, 'the app received a request');
  } finally { await new Promise(r => proxy.close(r)); }
});
