// The README's Claude Code line, `node server.mjs --embedder-port N`, driven as written: the in-process embedder
// serves a reference app to GREEN; a second server on the same port reuses it; a port held by something else does not
// stop the server; and the process exits (freeing the port) when its client closes stdin.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { freePort, ROOT, startReference } from './reference-fixture.mjs';

const SERVER = join(ROOT, 'server.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clients = [];
after(async () => { for (const c of clients) await c.close().catch(() => {}); });

async function connect(port) {
  let stderr = '';
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER, '--embedder-port', String(port)], cwd: ROOT, stderr: 'pipe' });
  transport.stderr?.on('data', d => { stderr += d; });
  const client = new Client({ name: 'embedder-flag-test', version: '0.0.0' });
  await client.connect(transport);
  clients.push(client);
  return { client, stderr: () => stderr };
}
const payload = r => JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf('\n{') + 1));

test('--embedder-port: list_checks reports it, an app on that EMBED_URL goes GREEN, a second server reuses the port', async () => {
  const port = await freePort();
  const a = await connect(port);
  const lc = payload(await a.client.callTool({ name: 'list_checks', arguments: {} }));
  assert.equal(lc.embedder, `running in this server: EMBED_URL=http://127.0.0.1:${port}`);
  const ref = await startReference({ task: 't07-chat-history', embedUrl: `http://127.0.0.1:${port}` });
  try {
    const r = payload(await a.client.callTool({ name: 'run_checks', arguments: { appUrl: ref.url, task: 't07', suite: 'probe', settleMs: 0 } }));
    assert.equal(r.verdict, 'GREEN');
  } finally { await ref.stop(); }
  const b = await connect(port);
  assert.match(b.stderr(), /reusing the fixture embedder already on/);
  assert.equal(payload(await b.client.callTool({ name: 'list_checks', arguments: {} })).embedder, `running in this server: EMBED_URL=http://127.0.0.1:${port}`);
});

test('--embedder-port on a port held by something else: the server still starts, without an embedder', async () => {
  const blocker = createServer(s => s.destroy());
  const port = await new Promise(res => blocker.listen(0, '127.0.0.1', () => res(blocker.address().port)));
  try {
    const c = await connect(port);
    assert.match(c.stderr(), /continuing without/);
    assert.match(payload(await c.client.callTool({ name: 'list_checks', arguments: {} })).embedder, /^start it with: pnpm embedder/);
  } finally { blocker.close(); }
});

test('closing stdin ends the process and frees the embedder port (no lingering listener)', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER, '--embedder-port', String(port)], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  for (let i = 0; i < 100 && !/ready on stdio/.test(err); i++) await sleep(50);
  assert.match(err, /fixture embedder on/);
  const exited = new Promise(r => child.once('exit', code => r(code)));
  child.stdin.end();
  const code = await Promise.race([exited, sleep(1500).then(() => 'still running')]);
  if (code === 'still running') child.kill('SIGKILL');
  assert.equal(code, 0);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }));
});
