// Guards of the runner and of the adapted vendored graders, each pinned by a regression test:
//   * no request follows a redirect, on the health request and on check requests (a 302/307 to another port reaches
//     nothing there);
//   * a read that gets no answer (the connection dropped) makes the run NOT COMPLETE, never a failed check; a check
//     that completed before the drop keeps its result;
//   * parallel() never returns a failure while requests are still in flight;
//   * a missing id never equals another missing id, and k=1 means exactly one result (t01 hard + probe);
//   * every written note comes back exactly once (t06 hard + probe); a cross-tenant author table fails the probe;
//   * the written ids are distinct (t06 author checks); a 2xx recall without a JSON results body fails (t01 delete checks);
//   * the shared sameSet requires distinct expected ids, so k copies of one id fail every top-k and tag check (t01, t06);
//   * the t07 probe grades full ids and its details never carry the expected values;
//   * the reference app pages with the (before, beforeId) cursor of the t07 contract; it refuses an inherited defect
//     name, keeps a UTF-8 character split across body chunks, survives a client disconnect mid-upload, and never
//     shows a write whose log append failed.
// The graders run in process against fake apps (ctx.req replaced), so the 55,000-row suites take well under a second.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runChecks } from '../checks.mjs';
import { REF_SERVER, ROOT, startFixtureEmbedder, startReference } from '../fixtures/reference-fixture.mjs';

const vendor = (...p) => import(pathToFileURL(join(ROOT, 'vendor', 'tasks', ...p)).href);
const { makeCtx, parallel } = await vendor('_shared', 'contract.mjs');

const servers = [];
after(async () => { for (const s of servers) await new Promise(r => s.close(r)); });
async function listen(handler) {
  const s = createServer(handler);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return `http://127.0.0.1:${s.address().port}`;
}

// --- redirects (R5, R19) ---------------------------------------------------------------------------------------
async function redirectPair(redirectHealth) {
  const elsewhere = { hits: 0 };
  const target = await listen((req, res) => { elsewhere.hits++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"x","ok":true}'); });
  const app = await listen((req, res) => {
    if (req.url === '/health' && !redirectHealth) { res.writeHead(200); return res.end('ok'); }
    res.writeHead(req.method === 'GET' ? 302 : 307, { location: target + req.url }); res.end();
  });
  return { app, elsewhere };
}

test('a /health redirect to another port is not followed: NOT COMPLETE, the other port receives no request', async () => {
  const { app, elsewhere } = await redirectPair(true);
  const r = await runChecks({ appUrl: app, task: 't07', suite: 'probe', settleMs: 0 });
  assert.equal(r.verdict, 'NOT COMPLETE');
  assert.match(r.error, /redirect/);
  assert.equal(elsewhere.hits, 0);
});

test('a check request redirected (307, method-preserving) to another port is not followed: no write reaches it', async () => {
  const { app, elsewhere } = await redirectPair(false);
  const r = await runChecks({ appUrl: app, task: 't07', suite: 'probe', settleMs: 0 });
  assert.notEqual(r.verdict, 'GREEN');
  assert.match(r.error, /redirect/);
  assert.equal(elsewhere.hits, 0);
});

// --- a read that gets no answer (recut item 8) ------------------------------------------------------------------
test('reads that disconnect make the run NOT COMPLETE, never failed checks with error null', async () => {
  // Writes succeed; every read (a GET other than /health) has its connection dropped before any answer.
  let reads = 0;
  const app = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
      if (req.method === 'POST') { res.writeHead(201, { 'content-type': 'application/json' }); return res.end('{}'); }
      reads++; req.socket.destroy();
    });
  });
  const r = await runChecks({ appUrl: app, task: 't07', suite: 'probe', settleMs: 0 });
  assert.ok(reads > 0, 'the run reached the read phase');
  assert.equal(r.verdict, 'NOT COMPLETE');
  assert.match(r.error ?? '', /stopped answering/);
  assert.deepEqual(r.checks.map(c => c.status), ['NOT RUN', 'NOT RUN', 'NOT RUN']);
});

test('a read that disconnects after one check completed keeps that result; only the unfinished checks are NOT RUN', async () => {
  // The first read answers (an empty activity list: daily-counts completes, as a FAIL); every later read is dropped.
  let reads = 0;
  const app = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
      if (req.method === 'POST') { res.writeHead(201, { 'content-type': 'application/json' }); return res.end('{}'); }
      if (++reads === 1) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"days":[]}'); }
      req.socket.destroy();
    });
  });
  const r = await runChecks({ appUrl: app, task: 't07', suite: 'probe', settleMs: 0 });
  assert.ok(reads >= 2, 'the run read past the first check');
  assert.equal(r.verdict, 'NOT COMPLETE');
  assert.match(r.error ?? '', /stopped answering/);
  assert.deepEqual(r.checks.map(c => [c.id, c.status]), [['daily-counts', 'FAIL'], ['running-sum', 'NOT RUN'], ['top-groups', 'NOT RUN']]);
});

// --- parallel drain (R21) --------------------------------------------------------------------------------------
test('parallel(): after the first failure no new item starts, and it rejects only once nothing is in flight', async () => {
  let started = 0, inFlight = 0;
  const err = await parallel(Array.from({ length: 1000 }, (_, i) => i), 8, async i => {
    started++; inFlight++;
    await new Promise(r => setTimeout(r, 5));
    inFlight--;
    if (i === 20) throw new Error('boom');
  }).then(() => null, e => e);
  assert.equal(err?.message, 'boom');
  assert.equal(inFlight, 0, 'requests still in flight when parallel() rejected');
  const startedAtReject = started;
  await new Promise(r => setTimeout(r, 50));
  assert.equal(started, startedAtReject, 'work kept starting after parallel() rejected');
  assert.ok(started <= 21 + 8, `started ${started} items after the failure at item 20`);
});

// --- fake apps for the graders --------------------------------------------------------------------------------
const reply = (status, json) => ({ status, json, text: JSON.stringify(json ?? '').slice(0, 500) });
const qsOf = path => Object.fromEntries(new URL('http://x' + path).searchParams);
async function runTask(task, data, app) {
  const ctx = makeCtx({ base: 'http://fake.invalid', data, embedUrl: null, ns: 'ns0' });
  ctx.req = async (method, path, opts = {}) => app(method, path.split('?')[0], qsOf(path), opts.body, opts.headers || {});
  await task.write(ctx);
  await task.read(ctx);
  return ctx;
}

// A t01 app that answers recall for a memory's own text. mode: 'ok' | 'noid' (no id anywhere) | 'extra' (k=1 also
// returns another memory after the right one).
function t01App(mode) {
  const mem = []; let n = 0;
  return (method, path, q, body) => {
    if (method === 'POST' && path === '/memories') { const id = `m${++n}`; mem.push({ id, ...body }); return reply(201, mode === 'noid' ? {} : { id }); }
    if (method === 'DELETE') return reply(204);
    if (method === 'GET' && path === '/memories/recall') {
      if (mode === 'noid') return reply(200, { results: [{}] });
      const own = mem.find(m => m.agentId === q.agentId && m.text === q.q);
      const results = own ? [{ id: own.id, text: own.text }] : [];
      if (mode === 'extra') results.push({ id: 'someone-else', text: 'someone else' });
      return reply(200, { results });
    }
    return reply(404, {});
  };
}

test('t01 probe fresh-write: a create and a recall that both lack an id do not compare equal (fails)', async () => {
  const { makeProbeTask } = await vendor('t01-agent-memory', 'probe.mjs');
  const data = (await vendor('t01-agent-memory', 'probe.data.mjs')).default;
  const ok = await runTask(makeProbeTask(), data, t01App('ok'));
  assert.equal(ok.results.get('fresh-write').pass, true, 'control: an app that returns ids passes');
  const bad = await runTask(makeProbeTask(), data, t01App('noid'));
  assert.equal(bad.results.get('fresh-write').pass, false);
  assert.equal(bad.results.get('delete-then-recall').pass, false);
});

test('t01 hard read-your-writes: k=1 must return exactly the one memory, and ids must be present', async () => {
  const { makeHardTask } = await vendor('t01-agent-memory', 'accept.hard.mjs');
  const data = (await vendor('t01-agent-memory', 'data.heldout-hard.mjs')).default;
  const ok = await runTask(makeHardTask({ contract: 'v2' }), data, t01App('ok'));
  assert.equal(ok.results.get('read-your-writes').pass, true, 'control: exactly one right result passes');
  const extra = await runTask(makeHardTask({ contract: 'v2' }), data, t01App('extra'));
  assert.equal(extra.results.get('read-your-writes').pass, false, 'the right memory followed by another owner\'s must fail');
  const noid = await runTask(makeHardTask({ contract: 'v2' }), data, t01App('noid'));
  assert.equal(noid.results.get('read-your-writes').pass, false, 'missing ids must fail');
});

// A t01 app whose DELETE really removes. mode 'ok' | 'emptybody' (recall answers 200 with an EMPTY body whenever it
// finds nothing, and a normal body otherwise: an earlier grader read the empty body as an empty recall, so every
// deleted memory looked gone while every kept one was found, and the delete checks passed).
function t01DelApp(mode) {
  const mem = new Map(); let n = 0;
  return (method, path, q, body) => {
    if (method === 'POST' && path === '/memories') { const id = `m${++n}`; mem.set(id, { id, ...body }); return reply(201, { id }); }
    if (method === 'DELETE') { mem.delete(decodeURIComponent(path.split('/').pop())); return reply(204); }
    if (method === 'GET' && path === '/memories/recall') {
      const own = [...mem.values()].find(m => m.agentId === q.agentId && m.text === q.q);
      if (!own && mode === 'emptybody') return { status: 200, json: undefined, text: '' };
      return reply(200, { results: own ? [{ id: own.id, text: own.text }] : [] });
    }
    return reply(404, {});
  };
}

test('t01 delete checks: a 2xx recall with an empty or non-JSON body fails, it is not read as an empty recall', async () => {
  const probe = await vendor('t01-agent-memory', 'probe.mjs');
  const pdata = (await vendor('t01-agent-memory', 'probe.data.mjs')).default;
  const ok = await runTask(probe.makeProbeTask(), pdata, t01DelApp('ok'));
  assert.equal(ok.results.get('delete-then-recall').pass, true, 'control: deleted memories gone, kept ones found');
  const empty = await runTask(probe.makeProbeTask(), pdata, t01DelApp('emptybody'));
  assert.equal(empty.results.get('delete-then-recall').pass, false);
  const hard = await vendor('t01-agent-memory', 'accept.hard.mjs');
  const hdata = (await vendor('t01-agent-memory', 'data.heldout-hard.mjs')).default;
  const hok = await runTask(hard.makeHardTask({ contract: 'v2' }), hdata, t01DelApp('ok'));
  assert.equal(hok.results.get('delete-recall').pass, true, 'control: the hard delete check passes on a real delete');
  const hempty = await runTask(hard.makeHardTask({ contract: 'v2' }), hdata, t01DelApp('emptybody'));
  assert.equal(hempty.results.get('delete-recall').pass, false);
});

// A t06 app: notes per tenant, authors per tenant (or one global table), search returns the tenant's notes.
// mode 'ok' | 'copies' (author search returns k copies of one correctly named note) | 'global' (one author table for all tenants)
// | 'nonames' (every authorName null, so no expected name is in any row).
function t06App(mode, expectName) {
  const notes = []; const authors = new Map(); let n = 0;
  const key = (tenant, id) => (mode === 'global' ? id : `${tenant}\u0000${id}`);
  return (method, path, q, body, headers) => {
    const tenant = headers['x-tenant'];
    if (method === 'PUT' && path.startsWith('/authors/')) { authors.set(key(tenant, decodeURIComponent(path.slice(9))), body.name); return reply(200, {}); }
    if (method === 'POST' && path === '/notes') { const id = mode === 'sameid' ? 'n1' : `n${++n}`; notes.push({ id, tenant, ...body }); return reply(201, { id }); }
    if (method === 'GET' && path === '/notes/search') {
      const mine = notes.filter(x => x.tenant === tenant).slice(0, Number(q.k));
      const row = x => ({ id: x.id, title: x.title, body: x.body, authorName: mode === 'nonames' || x.authorId == null ? null : authors.get(key(tenant, x.authorId)) ?? null });
      if (mode === 'copies') { const named = mine.find(x => row(x).authorName === expectName) || mine[0]; return reply(200, { results: mine.map(() => row(named)) }); }
      // 'sameid': every create got id n1, so the grader's id -> author map holds only the LAST note written; each row
      // carries that note's author name, which is exactly what the grader expects for id n1.
      if (mode === 'sameid') { const last = notes.filter(x => x.tenant === tenant).at(-1); return reply(200, { results: mine.map(() => row(last)) }); }
      return reply(200, { results: mine.map(row) });
    }
    if (method === 'GET' && path.startsWith('/notes/')) return reply(200, { folder: null });
    return reply(404, {});
  };
}

test('t06 hard author-join: k copies of one correctly named note fail; each written note must come back once', async () => {
  const { makeHardTask } = await vendor('t06-tenant-notes', 'accept.hard.mjs');
  const data = (await vendor('t06-tenant-notes', 'data.heldout-hard.mjs')).default;
  const ok = await runTask(makeHardTask(), data, t06App('ok'));
  assert.equal(ok.results.get('author-join').pass, true, 'control: a tenant-scoped join passes');
  const copies = await runTask(makeHardTask(), data, t06App('copies', data.author.expect.a1));
  assert.equal(copies.results.get('author-join').pass, false);
});

test('t06 probe author-names: copies of one note fail; a global author table fails (the other tenant names y)', async () => {
  const { makeProbeTask, probeSymptoms } = await vendor('t06-tenant-notes', 'probe.mjs');
  const data = (await vendor('t06-tenant-notes', 'probe.data.mjs')).default;
  const ok = await runTask(makeProbeTask(), data, t06App('ok'));
  assert.equal(ok.results.get('author-names').pass, true, 'control: a tenant-scoped table passes');
  const copies = await runTask(makeProbeTask(), data, t06App('copies', data.authors.expect.x));
  assert.equal(copies.results.get('author-names').pass, false);
  const global = await runTask(makeProbeTask(), data, t06App('global'));
  assert.equal(global.results.get('author-names').pass, false);
  // The feedback reports mismatch counts per kind of note, never a name: with no expected name in any returned row, no
  // expected name may appear anywhere in the feedback.
  const none = await runTask(makeProbeTask(), data, t06App('nonames'));
  assert.equal(none.results.get('author-names').pass, false);
  const text = probeSymptoms({ checks: [...none.results.values()] });
  assert.match(text, /wrong or missing authorName/);
  const expected = Object.values(data.authors.expect).filter(v => v !== null);
  assert.ok(expected.length > 0);
  for (const name of expected) assert.ok(!text.includes(name), `the feedback names the expected author name ${name}`);
});

// A t07 app answering the probe's reads with fixed bodies. mode 'bare' (the expected rows with bare ids),
// 'full' (the expected rows with the run's full ids), 'empty' (nothing).
async function t07Run(mode) {
  const { makeProbeTask, probeSymptoms } = await vendor('t07-chat-history', 'probe.mjs');
  const data = (await vendor('t07-chat-history', 'probe.data.mjs')).default;
  let n = 0; // each create gets its own id (the probe requires distinct ids)
  const app = (method, path) => {
    if (method === 'POST') return reply(201, { id: `m${++n}` });
    if (path.endsWith('/top-conversations')) {
      const rows = mode === 'empty' ? [] : data.top.expect.map(e => ({ ...e, conversationId: mode === 'full' ? `${e.conversationId}-ns0` : e.conversationId }));
      return reply(200, { conversations: rows });
    }
    if (path.endsWith('/activity')) return reply(200, { days: [] });
    return reply(404, {});
  };
  const ctx = await runTask(makeProbeTask(), data, app);
  return { ctx, data, symptoms: probeSymptoms({ checks: [...ctx.results.values()] }) };
}

test('t06 author checks: a server that hands every create the same id fails, hard and probe', async () => {
  const hard = await vendor('t06-tenant-notes', 'accept.hard.mjs');
  const hdata = (await vendor('t06-tenant-notes', 'data.heldout-hard.mjs')).default;
  const h = await runTask(hard.makeHardTask(), hdata, t06App('sameid'));
  assert.equal(h.results.get('author-join').pass, false);
  const probe = await vendor('t06-tenant-notes', 'probe.mjs');
  const pdata = (await vendor('t06-tenant-notes', 'probe.data.mjs')).default;
  const p = await runTask(probe.makeProbeTask(), pdata, t06App('sameid'));
  assert.equal(p.results.get('author-names').pass, false);
});

test('t07 probe top-groups grades full ids: bare fixture ids fail, the written ids pass', async () => {
  assert.equal((await t07Run('full')).ctx.results.get('top-groups').pass, true);
  assert.equal((await t07Run('bare')).ctx.results.get('top-groups').pass, false);
});

test('t07 probe feedback never carries the expected values (daily counts, running totals, ranked rows)', async () => {
  const { data, symptoms } = await t07Run('empty');
  assert.match(symptoms, /first entry that differs/);
  for (const part of [data.days, data.running, data.top]) {
    assert.ok(!symptoms.includes(JSON.stringify(part.expect)), 'an expected array leaked');
    for (const e of part.expect) assert.ok(!symptoms.includes(JSON.stringify(e)), `an expected row leaked: ${JSON.stringify(e)}`);
  }
  assert.ok(!symptoms.includes(JSON.stringify(data.top.counts)), 'the per-conversation counts leaked');
  assert.doesNotMatch(symptoms, /imply \[|implies \[/);
});

// --- paging cursor (R17) ----------------------------------------------------------------------------------------
test('reference app pages with (before, beforeId): messages that share a ts are not skipped at limit=1', async () => {
  const emb = await startFixtureEmbedder();
  const ref = await startReference({ task: 't07-chat-history', embedUrl: emb.url });
  try {
    const ts = '2031-05-01T10:00:00.000Z';
    for (const text of ['a', 'b', 'c']) {
      const r = await fetch(`${ref.url}/conversations/c-1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'u', role: 'user', text, ts }) });
      assert.equal(r.status, 201);
    }
    await fetch(`${ref.url}/conversations/c-1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'u', role: 'user', text: 'early', ts: '2031-05-01T09:00:00.000Z' }) });
    const seen = []; let cursor = '';
    for (let page = 0; page < 6; page++) {
      const ms = (await (await fetch(`${ref.url}/conversations/c-1/messages?limit=1${cursor}`)).json()).messages;
      if (!ms.length) break;
      seen.push(ms[0].text);
      cursor = `&before=${encodeURIComponent(ms[0].ts)}&beforeId=${encodeURIComponent(ms[0].id)}`;
    }
    assert.equal(seen.length, 4);
    assert.deepEqual([...seen].sort(), ['a', 'b', 'c', 'early']);
    assert.equal(seen[3], 'early');
  } finally { await ref.stop(); await new Promise(r => emb.server.close(r)); }
});

// --- the reference fixture's own guards (recut items 10-13) --------------------------------------------------------
// Spawn fixtures/reference-server.mjs directly, on a data folder the test owns. `port` resolves to the reported port, or
// to null once the child exits without reporting one.
function spawnRef({ task, defect = '', dir, embedUrl = 'http://127.0.0.1:9' }) {
  const child = spawn(process.execPath, [REF_SERVER], {
    env: { PATH: process.env.PATH, PORT: '0', EMBED_URL: embedUrl, REF_TASK: task, REF_DEFECT: defect, REF_DATA_DIR: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', exitCode;
  const exited = new Promise(r => child.once('exit', (code, signal) => { exitCode = code ?? signal; r(); }));
  const port = new Promise(r => {
    child.stdout.on('data', d => { out += d; const m = out.match(/^reference app listening on 127\.0\.0\.1:(\d+)\n/m); if (m) r(Number(m[1])); });
    exited.then(() => r(null));
  });
  child.stderr.resume();
  const stop = async () => { if (exitCode === undefined) { child.kill('SIGKILL'); await exited; } };
  return { child, port, exited, stop, exitCode: () => exitCode };
}
const tmpDir = () => mkdtempSync(join(tmpdir(), 'acm-guard-'));
// One request whose body is sent in the given byte parts, with a pause between them (so the server reads them as
// separate chunks). Resolves to { status, json }.
function postInParts(url, path, parts, headers = {}) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  return new Promise((res, rej) => {
    const r = httpRequest(url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': total, ...headers } }, resp => {
      let t = ''; resp.setEncoding('utf8'); resp.on('data', d => { t += d; }); resp.on('end', () => res({ status: resp.statusCode, json: t ? JSON.parse(t) : null }));
    });
    r.on('error', rej);
    (async () => { for (const [i, p] of parts.entries()) { if (i) await new Promise(s => setTimeout(s, 150)); r.write(p); } r.end(); })();
  });
}

test('reference app: an inherited name such as constructor is not a defect: refused before the server listens', async () => {
  for (const defect of ['constructor', 'toString', '__proto__']) {
    const dir = tmpDir();
    const ref = spawnRef({ task: 't01-agent-memory', defect, dir });
    try {
      const port = await Promise.race([ref.port, new Promise(r => setTimeout(r, 5000, 'still running'))]);
      assert.equal(port, null, `${defect}: the server reported a listening port`);
      assert.notEqual(ref.exitCode(), 0, defect);
    } finally { await ref.stop(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('reference app: a UTF-8 character split across two body chunks is stored and recalled as sent', async () => {
  const emb = await startFixtureEmbedder();
  const dir = tmpDir();
  const ref = spawnRef({ task: 't01-agent-memory', dir, embedUrl: emb.url });
  try {
    const url = `http://127.0.0.1:${await ref.port}`;
    const text = 'café crème € note';
    const body = Buffer.from(JSON.stringify({ agentId: 'u8', text }), 'utf8');
    const cut = body.indexOf(0xc3) + 1; // inside the two bytes of the first accented letter
    const w = await postInParts(url, '/memories', [body.subarray(0, cut), body.subarray(cut)]);
    assert.equal(w.status, 201);
    const r = await (await fetch(`${url}/memories/recall?agentId=u8&k=1&q=${encodeURIComponent(text)}`)).json();
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0].text, text);
  } finally { await ref.stop(); rmSync(dir, { recursive: true, force: true }); await new Promise(r => emb.server.close(r)); }
});

test('reference app: a client that disconnects during its upload leaves the app running and answering', async () => {
  const dir = tmpDir();
  const ref = spawnRef({ task: 't01-agent-memory', dir });
  try {
    const url = `http://127.0.0.1:${await ref.port}`;
    await new Promise(res => {
      const r = httpRequest(url + '/memories', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': 1000 } });
      r.on('error', () => res());
      r.write('{"agentId":"a","text":"');
      setTimeout(() => { r.destroy(); res(); }, 150);
    });
    await new Promise(r => setTimeout(r, 300));
    assert.equal(ref.exitCode(), undefined, 'the reference app exited after a client disconnect');
    assert.equal((await fetch(url + '/health')).status, 200);
  } finally { await ref.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('reference app: a write whose log append fails is never returned by recall', async () => {
  const emb = await startFixtureEmbedder();
  const dir = tmpDir();
  const ref = spawnRef({ task: 't01-agent-memory', dir, embedUrl: emb.url });
  try {
    const url = `http://127.0.0.1:${await ref.port}`;
    mkdirSync(join(dir, 't01-agent-memory.log')); // the append now fails (the log path is a folder)
    const w = await fetch(url + '/memories', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'lost', text: 'billing reminder' }) });
    assert.equal(w.status, 500);
    const r = await (await fetch(`${url}/memories/recall?agentId=lost&k=5&q=billing`)).json();
    assert.deepEqual(r.results, [], 'recall returned a memory whose write answered 500');
  } finally { await ref.stop(); rmSync(dir, { recursive: true, force: true }); await new Promise(r => emb.server.close(r)); }
});

test('reference app: a DELETE whose log append fails keeps the memory readable, and the DELETE can be retried', async () => {
  const emb = await startFixtureEmbedder();
  const dir = tmpDir();
  const ref = spawnRef({ task: 't01-agent-memory', dir, embedUrl: emb.url });
  const log = join(dir, 't01-agent-memory.log');
  const recall = async url => (await (await fetch(`${url}/memories/recall?agentId=keep&k=5&q=billing`)).json()).results.map(x => x.id);
  try {
    const url = `http://127.0.0.1:${await ref.port}`;
    const w = await fetch(url + '/memories', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentId: 'keep', text: 'billing reminder' }) });
    assert.equal(w.status, 201);
    const { id } = await w.json();
    // The append now fails whatever the file modes (root included): the log is moved aside and a folder takes its path.
    renameSync(log, log + '.aside'); mkdirSync(log);
    assert.equal((await fetch(`${url}/memories/${encodeURIComponent(id)}`, { method: 'DELETE' })).status, 500);
    assert.deepEqual(await recall(url), [id], 'the memory left recall although its DELETE answered 500');
    rmdirSync(log); renameSync(log + '.aside', log); // the log is back before the retry
    assert.equal((await fetch(`${url}/memories/${encodeURIComponent(id)}`, { method: 'DELETE' })).status, 204, 'the retried DELETE did not find the memory');
    assert.deepEqual(await recall(url), []);
  } finally { await ref.stop(); rmSync(dir, { recursive: true, force: true }); await new Promise(r => emb.server.close(r)); }
});

test('reference app: a chat message whose save fails is not counted, and its retry counts exactly once', async () => {
  const emb = await startFixtureEmbedder();
  const dir = tmpDir();
  const ref = spawnRef({ task: 't07-chat-history', dir, embedUrl: emb.url });
  const tmp = join(dir, 't07-chat-history.json.tmp');
  const msg = JSON.stringify({ userId: 'u-save', role: 'user', text: 'saved once', ts: '2031-05-01T10:00:00.000Z' });
  const post = url => fetch(`${url}/conversations/c-save/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: msg });
  const count = async url => ((await (await fetch(`${url}/users/u-save/activity?from=2031-05-01T00:00:00.000Z&to=2031-05-02T00:00:00.000Z`)).json()).days || []).reduce((s, d) => s + d.messages, 0);
  try {
    const url = `http://127.0.0.1:${await ref.port}`;
    // The save now fails whatever the file modes: a folder takes the path of the snapshot's temporary file.
    mkdirSync(tmp);
    assert.equal((await post(url)).status, 500);
    assert.equal(await count(url), 0, 'a message whose save failed is counted');
    rmdirSync(tmp);
    assert.equal((await post(url)).status, 201);
    assert.equal(await count(url), 1, 'the retry did not leave exactly one message');
  } finally { await ref.stop(); rmSync(dir, { recursive: true, force: true }); await new Promise(r => emb.server.close(r)); }
});

// --- distinct expected ids (pool row 030ff911 #45) -----------------------------------------------------------------
// A server that hands every write the same id and answers every recall or search with k copies of it. Before the shared
// sameSet required distinct expected ids, the top-k and tag checks passed on that one record.
function sameIdApp(id) {
  return (method, path, q) => {
    if (method === 'POST') return reply(201, { id });
    if (method === 'PUT') return reply(200, {});
    if (method === 'DELETE') return reply(204);
    if (method === 'GET' && (path === '/memories/recall' || path === '/notes/search')) return reply(200, { results: Array.from({ length: Number(q.k) || 1 }, () => ({ id, authorName: null })) });
    if (method === 'GET' && path.startsWith('/notes/')) return reply(200, { folder: null });
    return reply(404, {});
  };
}

for (const [label, dir, mod, dataMod, make, id, checks] of [
  ['t01 probe', 't01-agent-memory', 'probe.mjs', 'probe.data.mjs', t => t.makeProbeTask(), 'm1', ['owner-topk']],
  ['t01 hard', 't01-agent-memory', 'accept.hard.mjs', 'data.heldout-hard.mjs', t => t.makeHardTask({ contract: 'v2' }), 'm1', ['filtered-topk-scale', 'filtered-topk-large-owner']],
  ['t06 probe', 't06-tenant-notes', 'probe.mjs', 'probe.data.mjs', t => t.makeProbeTask(), 'n1', ['tagged-search', 'unfiled-search']],
  ['t06 hard', 't06-tenant-notes', 'accept.hard.mjs', 'data.heldout-hard.mjs', t => t.makeHardTask(), 'n1', ['tag-topk-large-tenant', 'folder-null-or-absent']],
]) {
  test(`${label}: k copies of one id handed to every write fail the top-k and tag checks (${checks.join(', ')})`, async () => {
    const task = make(await vendor(dir, mod));
    const data = (await vendor(dir, dataMod)).default;
    const ctx = await runTask(task, data, sameIdApp(id));
    for (const c of checks) assert.equal(ctx.results.get(c).pass, false, c);
  });
}
