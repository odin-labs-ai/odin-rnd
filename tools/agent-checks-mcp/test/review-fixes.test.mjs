// Regression tests for the review fixes of 9 December 2026, one per finding:
//   * a cancelled run_checks request sends no request to the app after the cancel, lets the requests in flight finish,
//     and then frees the server for a new run (F14);
//   * `localhost` (any host name) is refused before any request; the loopback addresses are kept as given (F8, revised:
//     rewriting the name to 127.0.0.1 also changed the Host header a local proxy may route by);
//   * the reference launcher connects only to the port its child reports after it listens, never to a port picked
//     beforehand that another process may hold (F9);
//   * the embedder caveat names the checks whose expected order comes from the fixture vectors, and only those (F6);
//   * the contracts no longer say the checker stops and restarts the app or point at the experiment's accept.mjs (F12);
//   * the README bounds the loopback guarantee to the runner's own connection (F4); no pilot cloud figure in the
//     README or the catalogue.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as catalogue from '../catalogue.mjs';
import { listChecks, Misuse, parseRunArgs, runChecks } from '../checks.mjs';
import { ROOT, startFixtureEmbedder, startReference } from '../fixtures/reference-fixture.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const payload = r => JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf('\n{') + 1));

// --- F14: cancelling a run -------------------------------------------------------------------------------------
test('a cancelled run_checks sends nothing after the cancel, drains the requests in flight, then accepts a new run', async () => {
  // A t01 app that answers the first 40 requests and then holds every request until the test lets it go.
  const held = []; let hits = 0;
  const app = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits++;
      const answer = () => {
        if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
        res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: `m${hits}` }));
      };
      if (hits > 40) held.push(answer); else answer();
    });
  });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  cleanups.push(async () => { for (const a of held.splice(0)) a(); await new Promise(r => app.close(r)); });
  const appUrl = `http://127.0.0.1:${app.address().port}`;
  // A test-owned listener, bound for the whole test, that answers 503 to everything: a run against it ends at the
  // health request. No other process can take its port while the test holds it.
  const deadHits = [];
  const dead = createServer((req, res) => { deadHits.push(`${req.method} ${req.url}`); req.resume(); res.writeHead(503); res.end(); });
  await new Promise(r => dead.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise(r => dead.close(r)));
  const deadUrl = `http://127.0.0.1:${dead.address().port}`;

  const client = new Client({ name: 'review-fixes-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, 'server.mjs')], cwd: ROOT, stderr: 'ignore' }));
  cleanups.push(() => client.close());
  const tryRun = () => client.callTool({ name: 'run_checks', arguments: { appUrl: deadUrl, task: 't07', suite: 'probe', settleMs: 0 } }, undefined, { timeout: 30000 });

  const ac = new AbortController();
  const run = client.callTool({ name: 'run_checks', arguments: { appUrl, task: 't01', suite: 'probe', settleMs: 0 } }, undefined, { signal: ac.signal, timeout: 120000 })
    .then(() => 'resolved', () => 'rejected');
  // Wait until the write phase is blocked on held requests (the count stops moving), then cancel.
  for (let i = 0; i < 200 && held.length === 0; i++) await sleep(50);
  assert.ok(held.length > 0, 'the run reached the held requests');
  for (let last = -1; last !== hits;) { last = hits; await sleep(300); }
  // Counted immediately before the cancel: any request the server sends from here on is one too many.
  const atCancel = hits;
  ac.abort();
  assert.equal(await run, 'rejected');
  await sleep(500); // the server has seen notifications/cancelled

  // While requests are in flight the server is still busy: it drains them before it lets go of the run.
  assert.match((await tryRun()).content[0].text, /in progress/, 'the server released the run while requests were in flight');
  for (const a of held.splice(0)) a();

  let accepted = null;
  for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
    const r = await tryRun();
    if (!/in progress/.test(r.content[0].text)) { accepted = r; break; }
    await sleep(100);
  }
  assert.ok(accepted, 'the server never accepted a new run after the cancel');
  assert.equal(payload(accepted).verdict, 'NOT COMPLETE');
  assert.match(payload(accepted).error, /\/health answered 503/);
  assert.ok(deadHits.length > 0 && deadHits.every(h => h === 'GET /health'), `the 503 listener saw ${JSON.stringify(deadHits)}`);
  await sleep(300);
  assert.equal(hits, atCancel, `${hits - atCancel} request(s) reached the app after the cancel`);
});

// --- F8 (revised): localhost is refused, no request sent ---------------------------------------------------------
test('appUrl localhost is refused and no request is sent; the loopback addresses stay as given', async () => {
  let hits = 0;
  const app = createServer((req, res) => { hits++; res.writeHead(200); res.end('ok'); });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise(r => app.close(r)));
  const { port } = app.address();
  for (const appUrl of [`http://localhost:${port}`, `http://LOCALHOST:${port}/api/`]) {
    await assert.rejects(runChecks({ appUrl, task: 't07', suite: 'probe', settleMs: 0 }), e => e instanceof Misuse && /127\.0\.0\.1 or \[::1\]/.test(e.message), appUrl);
  }
  assert.equal(hits, 0, 'a request reached the app');
  assert.equal(parseRunArgs({ appUrl: 'http://[::1]:8080', task: 't01', suite: 'probe' }).appUrl, 'http://[::1]:8080');
  assert.equal(parseRunArgs({ appUrl: 'http://127.0.0.1:8080/api/', task: 't01', suite: 'probe' }).appUrl, 'http://127.0.0.1:8080/api');
});

// --- F9: the launcher reads the port its child reports -----------------------------------------------------------
test('startReference connects to the port its child reports, not to a pre-chosen port another process holds', async () => {
  // Another local service holds a port and answers 200 to everything.
  let decoyHits = 0;
  const decoy = createServer((req, res) => { decoyHits++; res.writeHead(200); res.end('ok'); });
  await new Promise(r => decoy.listen(0, '127.0.0.1', r));
  const decoyPort = decoy.address().port;
  // Make any "pick a free port first" step pick the decoy's port (the race the old launcher lost).
  const net = createRequire(import.meta.url)('node:net');
  const orig = net.createServer;
  net.createServer = () => ({ once() {}, listen(_p, _h, cb) { cb(); }, address: () => ({ port: decoyPort }), close(cb) { cb(); } });
  syncBuiltinESMExports();
  const emb = await startFixtureEmbedder();
  let ref;
  try {
    ref = await startReference({ task: 't07-chat-history', embedUrl: emb.url });
  } finally {
    net.createServer = orig; syncBuiltinESMExports();
  }
  try {
    assert.notEqual(new URL(ref.url).port, String(decoyPort), 'startReference handed out the decoy\'s port');
    assert.equal(decoyHits, 0, 'startReference sent a request to another process');
    assert.equal((await fetch(ref.url + '/health')).status, 200);
  } finally {
    await ref.stop(); await new Promise(r => emb.server.close(r)); await new Promise(r => decoy.close(r));
  }
});

// --- recut item 8: the launcher takes a port only from a complete, newline-ended report line ---------------------
test('startReference does not take a port from a report line cut partway through its digits', async () => {
  // A listener whose port the fake child reports in two stdout chunks, cut after the first digit.
  const target = createServer((req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise(r => target.listen(0, '127.0.0.1', r));
  const port = String(target.address().port);
  const cp = createRequire(import.meta.url)('node:child_process');
  const orig = cp.spawn;
  cp.spawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { setImmediate(() => child.emit('exit', null, 'SIGTERM')); return true; };
    child.stdout.write(`reference app listening on 127.0.0.1:${port.slice(0, 1)}`);
    setTimeout(() => child.stdout.write(`${port.slice(1)}\n`), 100);
    return child;
  };
  syncBuiltinESMExports();
  let ref;
  try { ref = await startReference({ task: 't07-chat-history', embedUrl: 'http://127.0.0.1:9' }); } finally { cp.spawn = orig; syncBuiltinESMExports(); }
  try {
    assert.equal(new URL(ref.url).port, port, 'the launcher took the digits that had arrived so far');
  } finally { await ref.stop(); await new Promise(r => target.close(r)); }
});

// --- F13 / pre-review item 19: stop() on a child that already died by a signal -----------------------------------
test('startReference stop() returns when the reference child has already exited by a signal', async () => {
  // Capture the child the launcher spawns (the same patch-the-builtin pattern as the F9 test).
  const cp = createRequire(import.meta.url)('node:child_process');
  const orig = cp.spawn;
  let child;
  cp.spawn = (...a) => (child = orig.apply(cp, a));
  syncBuiltinESMExports();
  const emb = await startFixtureEmbedder();
  let ref;
  try { ref = await startReference({ task: 't07-chat-history', embedUrl: emb.url }); } finally { cp.spawn = orig; syncBuiltinESMExports(); }
  try {
    const gone = new Promise(r => child.once('exit', r));
    child.kill('SIGKILL');
    await gone;
    assert.equal(child.exitCode, null, 'a child killed by a signal keeps exitCode null');
    assert.equal(child.signalCode, 'SIGKILL');
    const outcome = await Promise.race([ref.stop().then(() => 'stopped'), sleep(8000).then(() => 'hung')]);
    assert.equal(outcome, 'stopped', 'stop() waited on an exit event that had already fired');
  } finally { await new Promise(r => emb.server.close(r)); }
});

// --- F6: the embedder caveat is limited to the fixture-ordered checks ------------------------------------------
test('the fixture-embedder caveat names exactly the checks whose expected order comes from the fixture vectors', () => {
  const order = catalogue.FIXTURE_ORDER_CHECKS;
  assert.ok(Array.isArray(order), 'catalogue.mjs exports FIXTURE_ORDER_CHECKS');
  assert.deepEqual([...order].sort(), ['filtered-topk-large-owner', 'filtered-topk-scale', 'folder-null-or-absent', 'owner-topk', 'tag-topk-large-tenant', 'tagged-search', 'unfiled-search']);
  const all = listChecks().flatMap(t => Object.values(t.suites).flat().map(c => ({ ...c, task: t.task })));
  assert.equal(all.length, 19);
  for (const c of all) assert.equal(c.dependsOnFixtureEmbedderOrder, order.includes(c.id), c.id);
  // t07 counts, totals and ranks are graded without any embedding: never under the caveat.
  for (const c of all.filter(x => x.task === 't07-chat-history')) assert.equal(c.dependsOnFixtureEmbedderOrder, false, c.id);
  const req = catalogue.EMBEDDER_REQUIREMENT;
  assert.equal(typeof req, 'string');
  for (const id of order) assert.ok(req.includes(id), `requirement names ${id}`);
  assert.doesNotMatch(req, /Against a real embedding model,? a red result means nothing\./);
  const server = readFileSync(join(ROOT, 'server.mjs'), 'utf8');
  assert.doesNotMatch(server, /means nothing/, 'server.mjs keeps an unqualified "means nothing" caveat');
  assert.doesNotMatch(readFileSync(join(ROOT, 'README.md'), 'utf8'), /Against a real embedding model, a red result means nothing\./);
});

// --- pre-review items 17 and 18: the settleMs 0 and real-embedder claims say what the suites do ------------------
test('settleMs 0 is not claimed to search right after a delete; the memory checks count only on a unique nearest match', async () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8').replace(/\s+/g, ' ');
  const server = readFileSync(join(ROOT, 'server.mjs'), 'utf8');
  assert.doesNotMatch(readme, /no grace at all/);
  assert.match(readme, /not right after each DELETE answer/);
  assert.match(server, /not right after each delete is acknowledged/);
  for (const id of ['delete-recall', 'delete-then-recall']) {
    const e = catalogue.findCheck(id);
    assert.match(e.notes, /not right after each DELETE answer/, id);
  }
  assert.match(catalogue.EMBEDDER_REQUIREMENT, /unique nearest match/);
  assert.match(readme, /unique nearest match/);
  assert.doesNotMatch(readme, /twelve do not depend on that order, so a red result on them still counts/);
});

// --- F12: the contracts describe this tool, and restart durability is named as not checked -----------------------
test('the contracts no longer claim a stop/restart or point at accept.mjs; they say restart durability is not checked', () => {
  for (const f of ['t01-agent-memory', 't06-tenant-notes', 't07-chat-history']) {
    const t = readFileSync(join(ROOT, 'contracts', `${f}.md`), 'utf8');
    assert.doesNotMatch(t, /stops the service|starts and stops the service|accept\.mjs|start\.sh/, f);
    assert.match(t, /Restart durability is not checked/, f);
    assert.match(t, /run_checks/, f);
    assert.match(t, /list_checks/, f);
  }
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /accept\.mjs/);
  assert.match(readme, /Restart durability is not checked\./);
});

// --- F4 / catalogue: no promise beyond the runner's own connection; no pilot cloud figure or study-cost line -----
test('README and catalogue: the loopback guarantee covers the runner\'s connection only; no pilot cloud figure', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /cannot be sent on to another host/);
  assert.match(readme, /scratch store/);
  const text = [readme, JSON.stringify(catalogue.CATALOGUE)].join('\n');
  assert.doesNotMatch(text, /pilot measurement on an Atlas|Atlas compute|paid with|provided by MongoDB|had no say/);
});
