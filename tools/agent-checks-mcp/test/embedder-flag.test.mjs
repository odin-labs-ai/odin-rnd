// The README's Claude Code line, `node server.mjs --embedder-port N`, driven as written. Every server owns its
// embedder: on port N it serves a reference app to GREEN on the t06 probe, and the app's embedding requests are counted
// at that URL (through a relay); two servers started together on the same N each bind their
// own (the second takes a free port), and closing the first leaves the second's EMBED_URL working; a port held by
// something else makes the server take a free port; and the process exits (freeing its port) when stdin closes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { freePort, ROOT, startReference } from '../fixtures/reference-fixture.mjs';

const SERVER = join(ROOT, 'server.mjs');
const clients = [];
after(async () => { for (const c of clients) await c.close().catch(() => {}); });

// Every wait below is on an event (stderr data, the end of the server's stderr, an answer), capped at a generous WAIT_MS
// so a loaded machine is slow, not red: no fixed sleep decides an assertion.
const WAIT_MS = 30000;
// The cap as a promise; unref'd, so a cap that is not reached never holds the process open.
const capped = value => new Promise(r => setTimeout(r, WAIT_MS, value).unref());
async function connect(port) {
  let stderr = '';
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER, '--embedder-port', String(port)], cwd: ROOT, stderr: 'pipe' });
  transport.stderr.on('data', d => { stderr += d; });
  // The server's stderr ends when the process has gone (the transport pipes the child's stderr into this stream).
  const gone = new Promise(r => transport.stderr.once('end', () => r(true)));
  // Resolves true once stderr matches re (stderr and stdout are separate pipes, so a line can arrive after a reply).
  const stderrMatches = re => new Promise(res => {
    if (re.test(stderr)) return res(true);
    const on = () => { if (re.test(stderr)) { clearTimeout(t); transport.stderr.off('data', on); res(true); } };
    const t = setTimeout(() => { transport.stderr.off('data', on); res(false); }, WAIT_MS);
    transport.stderr.on('data', on);
  });
  const client = new Client({ name: 'embedder-flag-test', version: '0.0.0' });
  await client.connect(transport);
  clients.push(client);
  return { client, stderr: () => stderr, stderrMatches, exited: () => Promise.race([gone, capped(false)]) };
}
const payload = r => JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf('\n{') + 1));
const embedUrl = async c => {
  const m = payload(await c.client.callTool({ name: 'list_checks', arguments: {} })).embedder.match(/^owned by this server process .*EMBED_URL=(http:\/\/127\.0\.0\.1:\d+)$/);
  assert.ok(m, 'list_checks reports this server\'s own EMBED_URL');
  return m[1];
};
const embedderAlive = async url => {
  const r = await fetch(url + '/embed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ texts: ['hello'] }), signal: AbortSignal.timeout(WAIT_MS) });
  return r.status === 200 && (await r.json()).vectors.length === 1;
};
// Run the t06 probe (tagged-search and unfiled-search rank by the embedder's vectors; about 2,400 writes, where the t01
// probe's 20,000 relayed writes ran past a fixed 120 s request timeout on a loaded laptop) against a reference app whose
// EMBED_URL is a relay that forwards each request to `url` and counts the embeddings `url` answered. Returns
// { verdict, embedded }: an app that ignored its EMBED_URL would leave embedded at 0.
const greenOn = async (c, url) => {
  let embedded = 0;
  const relay = createHttpServer(async (req, res) => {
    try {
      const chunks = []; for await (const d of req) chunks.push(d);
      const r = await fetch(url + req.url, { method: req.method, headers: { 'content-type': 'application/json' }, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined });
      const body = Buffer.from(await r.arrayBuffer());
      if (req.url === '/embed' && r.status === 200) embedded++;
      res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(body);
    } catch { res.writeHead(502); res.end(); }
  });
  await new Promise(r => relay.listen(0, '127.0.0.1', r));
  const ref = await startReference({ task: 't06-tenant-notes', embedUrl: `http://127.0.0.1:${relay.address().port}` });
  try {
    // A ceiling, not a pace: the run answers in seconds on an idle machine.
    const verdict = payload(await c.client.callTool({ name: 'run_checks', arguments: { appUrl: ref.url, task: 't06', suite: 'probe', settleMs: 0 } }, undefined, { timeout: 600000 })).verdict;
    return { verdict, embedded };
  } finally { await ref.stop(); await new Promise(r => relay.close(r)); }
};

test('--embedder-port N: list_checks reports this server\'s own EMBED_URL on N, and an app on it goes GREEN', async () => {
  const port = await freePort();
  const a = await connect(port);
  assert.equal(await embedUrl(a), `http://127.0.0.1:${port}`);
  const g = await greenOn(a, `http://127.0.0.1:${port}`);
  assert.equal(g.verdict, 'GREEN');
  assert.ok(g.embedded > 0, 'the app sent no embedding request to the reported EMBED_URL');
});

test('two servers started together on the same --embedder-port each own a working embedder; closing the first leaves the second working', async () => {
  const port = await freePort();
  const [a, b] = await Promise.all([connect(port), connect(port)]);
  const [ua, ub] = [await embedUrl(a), await embedUrl(b)];
  assert.notEqual(ua, ub, 'each server binds its own port');
  assert.ok([ua, ub].includes(`http://127.0.0.1:${port}`), 'one of them got the requested port');
  const moved = ua === `http://127.0.0.1:${port}` ? b : a;
  assert.ok(await moved.stderrMatches(/port \d+ is in use; this server's own fixture embedder took a free port instead/), 'the server that took a free port says so on stderr');
  assert.ok(await embedderAlive(ua)); assert.ok(await embedderAlive(ub));
  await a.client.close();
  assert.equal(await a.exited(), true, 'the first server did not exit');
  assert.ok(await embedderAlive(ub), 'the second server\'s EMBED_URL still answers after the first server exited');
  const g = await greenOn(b, ub);
  assert.equal(g.verdict, 'GREEN');
  assert.ok(g.embedded > 0, 'the app sent no embedding request to the second server\'s EMBED_URL');
});

test('--embedder-port on a port held by something else: the server binds its own embedder on a free port and reports it', async () => {
  const blocker = createServer(s => s.destroy());
  const port = await new Promise(res => blocker.listen(0, '127.0.0.1', () => res(blocker.address().port)));
  try {
    const c = await connect(port);
    assert.ok(await c.stderrMatches(/is in use; this server's own fixture embedder took a free port instead/), 'the server says on stderr that it took a free port');
    const url = await embedUrl(c);
    assert.notEqual(url, `http://127.0.0.1:${port}`);
    assert.ok(await embedderAlive(url));
  } finally { blocker.close(); }
});

test('closing stdin ends the process and frees the embedder port (no lingering listener)', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER, '--embedder-port', String(port)], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  const exited = new Promise(r => child.once('exit', code => r(code)));
  const ready = new Promise(r => { const on = () => { if (/ready on stdio/.test(err)) { child.stderr.off('data', on); r(true); } }; child.stderr.on('data', on); });
  assert.equal(await Promise.race([ready, exited.then(() => false), capped(false)]), true, 'the server never said it was ready');
  assert.match(err, /fixture embedder \(owned by this process\) on/);
  child.stdin.end();
  const code = await Promise.race([exited, capped('still running')]);
  if (code === 'still running') child.kill('SIGKILL');
  assert.equal(code, 0);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }));
});
