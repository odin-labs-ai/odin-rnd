// Regression tests for the 9 December fixes to the vendored graders (review row fe21bb04). Each runs the grader in
// process against a fake app (ctx.req replaced), and each failed on the graders as they stood before the fix:
//   * read-your-writes is graded on the immediate read only (no later re-read that can fail it);
//   * a create answered without an id gets no DELETE;
//   * a recall for a deleted memory's text must return no deleted memory at all;
//   * the top-k checks require every create of the loaded owners to come back with a valid, distinct id;
//   * the fresh-write checks require distinct ids within each writer;
//   * sameSet compares element by element (ids that contain NUL do not collide);
//   * the named-folder search has closer notes in a second folder; the best unfiled note is written last;
//   * the top-conversations checks write messages at the exclusive `to`;
//   * the hard details carry no expected values; the probe details claim no restart;
//   * the standalone driver (port check, spawn, readiness by any 200) and its entry points are removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TASKS = join(ROOT, 'vendor', 'tasks');
const vendor = (...p) => import(pathToFileURL(join(TASKS, ...p)).href);
const contract = await vendor('_shared', 'contract.mjs');
const { embed, cosine } = await vendor('_shared', 'embedder.mjs');

const reply = (status, json) => ({ status, json, text: JSON.stringify(json ?? '').slice(0, 500) });
let seq = 0; // fresh create ids for the fakes that answer fixed bodies
const qsOf = path => Object.fromEntries(new URL('http://x' + path).searchParams);
// Runs write then read; app(method, path, query, body, headers, phase) with phase 'write' | 'read'.
async function runTask(task, data, app) {
  const ctx = contract.makeCtx({ base: 'http://fake.invalid', data, embedUrl: null, ns: 'ns0' });
  let phase = 'write';
  ctx.req = async (method, path, opts = {}) => app(method, path.split('?')[0], qsOf(path), opts.body, opts.headers || {}, phase);
  await task.write(ctx);
  phase = 'read';
  await task.read(ctx);
  return ctx;
}
const load = async (dir, mod, dataMod, make) => ({ task: make(await vendor(dir, mod)), data: (await vendor(dir, dataMod)).default });
const t01Hard = () => load('t01-agent-memory', 'accept.hard.mjs', 'data.heldout-hard.mjs', m => m.makeHardTask({ contract: 'v2' }));
const t01Probe = () => load('t01-agent-memory', 'probe.mjs', 'probe.data.mjs', m => m.makeProbeTask());
const t06Hard = () => load('t06-tenant-notes', 'accept.hard.mjs', 'data.heldout-hard.mjs', m => m.makeHardTask());
const t06Probe = () => load('t06-tenant-notes', 'probe.mjs', 'probe.data.mjs', m => m.makeProbeTask());
const t07Hard = () => load('t07-chat-history', 'accept.hard.mjs', 'data.heldout-hard.mjs', m => m.makeHardTask());
const t07Probe = () => load('t07-chat-history', 'probe.mjs', 'probe.data.mjs', m => m.makeProbeTask());

// A t01 app with exact search: a recall whose text is a memory's own text returns that memory; any other recall
// ranks the owner's memories by the fixture embedder. opts: idFor(agentId, n) -> the id to answer (undefined = no
// id), overwrite (a create replaces the owner's memory under the same id), deleteIgnored, recallHook.
function t01App(opts = {}) {
  const mem = new Map(); let n = 0; const vecs = new Map(); const deleted = new Set();
  const counts = { DELETE: 0 };
  const app = (method, path, q, body, headers, phase) => {
    if (method === 'POST' && path === '/memories') {
      n++;
      const id = opts.idFor ? opts.idFor(body.agentId, n) : `m${n}`;
      const key = id === undefined ? `anon${n}` : id;
      mem.set(key, { id: key, agentId: body.agentId, text: body.text });
      return reply(201, id === undefined ? {} : { id });
    }
    if (method === 'DELETE') { counts.DELETE++; const id = decodeURIComponent(path.split('/').pop()); deleted.add(id); if (!opts.deleteIgnored) mem.delete(id); return reply(204); }
    if (method === 'GET' && path === '/memories/recall') {
      if (opts.recallHook) { const r = opts.recallHook(q, phase, { mem, deleted }); if (r) return r; }
      const mine = [...mem.values()].filter(m => m.agentId === q.agentId);
      const own = mine.find(m => m.text === q.q);
      if (own) return reply(200, { results: [{ id: own.id, text: own.text }] });
      const qv = embed(q.q);
      const vec = m => { if (!vecs.has(m.text)) vecs.set(m.text, embed(m.text)); return vecs.get(m.text); };
      const ranked = mine.map(m => [m, cosine(qv, vec(m))]).sort((a, b) => b[1] - a[1]).slice(0, Number(q.k)).map(([m]) => ({ id: m.id, text: m.text }));
      return reply(200, { results: ranked });
    }
    return reply(404, {});
  };
  app.counts = counts;
  return app;
}

test('t01 hard read-your-writes is graded on the immediate read: a failing later read does not fail it', async () => {
  const { task, data } = await t01Hard();
  // Every immediate recall matches; in the read phase every recall of a read-your-writes writer answers 500.
  const app = t01App({ recallHook: (q, phase) => (phase === 'read' && q.agentId.startsWith(data.ryw.ownerPrefix) ? reply(500, {}) : null) });
  const ctx = await runTask(task, data, app);
  assert.equal(ctx.results.get('read-your-writes').pass, true, ctx.results.get('read-your-writes').detail);
});

test('t01 delete checks: a create answered without an id gets no DELETE (hard and probe)', async () => {
  for (const make of [t01Hard, t01Probe]) {
    const { task, data } = await make();
    const app = t01App({ idFor: () => undefined });
    const ctx = await runTask(task, data, app);
    assert.equal(app.counts.DELETE, 0, 'a DELETE was sent for a missing id');
    assert.equal(ctx.results.get(task.checks.at(-1)).pass, false);
  }
});

test('t01 delete checks: a recall that returns ANOTHER deleted memory fails (hard and probe)', async () => {
  for (const make of [t01Hard, t01Probe]) {
    const { task, data } = await make();
    // Deletes are recorded but ignored; a recall for a deleted memory's text returns a different deleted memory.
    const app = t01App({
      deleteIgnored: true,
      recallHook: (q, phase, { mem, deleted }) => {
        const own = [...mem.values()].find(m => m.agentId === q.agentId && m.text === q.q);
        if (!own || !deleted.has(own.id)) return null;
        const other = [...deleted].find(id => id !== own.id && mem.get(id)?.agentId === q.agentId);
        return reply(200, { results: other ? [{ id: other, text: mem.get(other).text }] : [] });
      },
    });
    const ctx = await runTask(task, data, app);
    const id = task.checks.at(-1);
    assert.equal(ctx.results.get(id).pass, false, `${id}: ${ctx.results.get(id).detail}`);
  }
});

test('t01 top-k checks: foreign creates answered without an id fail them (hard and probe); a correct app passes', async () => {
  const { task, data } = await t01Hard();
  const ok = await runTask(task, data, t01App());
  for (const c of ['filtered-topk-scale', 'filtered-topk-large-owner']) assert.equal(ok.results.get(c).pass, true, `control ${c}: ${ok.results.get(c).detail}`);
  const foreign = new Set(data.scale.foreign.map(f => `${f.owner}-ns0`));
  const bad = await runTask(task, data, t01App({ idFor: (agentId, n) => (foreign.has(agentId) ? undefined : `m${n}`) }));
  for (const c of ['filtered-topk-scale', 'filtered-topk-large-owner']) assert.equal(bad.results.get(c).pass, false, c);
  const p = await t01Probe();
  const pforeign = new Set(p.data.topk.foreign.map(f => `${f.owner}-ns0`));
  const pbad = await runTask(p.task, p.data, t01App({ idFor: (agentId, n) => (pforeign.has(agentId) ? undefined : `m${n}`) }));
  assert.equal(pbad.results.get('owner-topk').pass, false);
});

test('t01 hard large owner: filler creates that all answer one id fail filtered-topk-large-owner', async () => {
  const { task, data } = await t01Hard();
  const owner = `${data.large.owner}-ns0`;
  const nearTexts = new Set(data.large.near.map(m => m.text));
  // The near memories get their own ids; every filler create answers the same id (one record, overwritten).
  const inner = t01App();
  const wrapped = (method, path, q, body, headers, phase) => {
    if (method === 'POST' && body?.agentId === owner && !nearTexts.has(body.text)) return reply(201, { id: 'filler-same' });
    return inner(method, path, q, body, headers, phase);
  };
  const ctx = await runTask(task, data, wrapped);
  assert.equal(ctx.results.get('filtered-topk-large-owner').pass, false);
});

test('t01 fresh-write checks: one record per writer, overwritten under one id, fails (hard and probe)', async () => {
  for (const [make, check, prefix] of [[t01Hard, 'read-your-writes', d => d.ryw.ownerPrefix], [t01Probe, 'fresh-write', d => d.ryw.ownerPrefix]]) {
    const { task, data } = await make();
    const app = t01App({ idFor: (agentId, n) => (agentId.startsWith(prefix(data)) ? `same-${agentId}` : `m${n}`) });
    const ctx = await runTask(task, data, app);
    assert.equal(ctx.results.get(check).pass, false, `${check}: ${ctx.results.get(check).detail}`);
  }
});

test('t01 delete checks: create ids "." and ".." are invalid, so no DELETE is sent (hard and probe)', async () => {
  for (const make of [t01Hard, t01Probe]) {
    for (const dot of ['.', '..']) {
      const { task, data } = await make();
      const owner = `${data.del.owner}-ns0`;
      const app = t01App({ idFor: (agentId, n) => (agentId === owner ? dot : `m${n}`) });
      const ctx = await runTask(task, data, app);
      assert.equal(app.counts.DELETE, 0, `a DELETE was sent for id ${JSON.stringify(dot)}`);
      assert.equal(ctx.results.get(task.checks.at(-1)).pass, false);
    }
  }
});

test('t01 delete checks: a survivor answered under a deleted id fails (hard and probe)', async () => {
  for (const make of [t01Hard, t01Probe]) {
    const { task, data } = await make();
    const owner = `${data.del.owner}-ns0`;
    // Each (deleted, survivor) pair of creates shares one id; a deleted memory's text recalls nothing, a survivor's
    // text recalls the shared id.
    const del = []; let n = 0;
    const base = t01App();
    const app = (method, path, q, body, headers, phase) => {
      if (method === 'POST' && body?.agentId === owner) { const id = `pair${Math.floor(del.length / 2)}`; del.push({ id, text: body.text }); return reply(201, { id }); }
      if (method === 'DELETE') { n++; return reply(204); }
      if (method === 'GET' && path === '/memories/recall' && q.agentId === owner) {
        const i = del.findIndex(m => m.text === q.q);
        return reply(200, { results: i < 0 || i % 2 === 0 ? [] : [{ id: del[i].id, text: del[i].text }] });
      }
      return base(method, path, q, body, headers, phase);
    };
    const ctx = await runTask(task, data, app);
    assert.ok(n > 0);
    const id = task.checks.at(-1);
    assert.equal(ctx.results.get(id).pass, false, `${id}: ${ctx.results.get(id).detail}`);
  }
});

test('t06 hard named folder: second-folder notes that replace first-folder notes under their ids fail', async () => {
  const { task, data } = await t06Hard();
  const other = `${data.folder.otherFolder}-ns0`, first = `${data.folder.folder}-ns0`;
  // A t06 app that drops the folder name, and that stores each second-folder create over a first-folder note, under
  // that note's id (a replacement): the named-folder answer is then the original id set.
  const notes = []; let n = 0, replaced = 0;
  const app = (method, path, q, body, headers) => {
    const tenant = headers['x-tenant'];
    if (method === 'PUT') return reply(200, {});
    if (method === 'POST' && path === '/notes') {
      const rec = { tenant, tags: body.tags || [], folder: body.folder ?? null, title: body.title, body: body.body, text: `${body.title} ${body.body}`, vec: null };
      if (body.folder === other) { const victim = notes.filter(x => x.tenant === tenant && x.folder === first)[replaced++]; Object.assign(victim, rec); return reply(201, { id: victim.id }); }
      const id = `n${++n}`; notes.push({ id, ...rec }); return reply(201, { id });
    }
    if (method === 'GET' && path === '/notes/search') {
      let mine = notes.filter(x => x.tenant === tenant);
      if (q.tag) mine = mine.filter(x => x.tags.includes(q.tag));
      if (q.folder !== undefined) mine = mine.filter(x => (q.folder === '' ? x.folder === null : x.folder !== null));
      const qv = embed(q.q);
      const ranked = mine.map(x => { x.vec ||= embed(x.text); return [x, cosine(qv, x.vec)]; }).sort((a, b) => b[1] - a[1]).map(([x]) => x);
      return reply(200, { results: ranked.slice(0, Number(q.k)).map(x => ({ id: x.id, title: x.title, body: x.body, authorName: null })) });
    }
    if (method === 'GET' && path.startsWith('/notes/')) return reply(200, { folder: null });
    return reply(404, {});
  };
  const ctx = await runTask(task, data, app);
  assert.equal(replaced, data.folder.otherFiledCount);
  assert.equal(ctx.results.get('folder-null-or-absent').pass, false, ctx.results.get('folder-null-or-absent').detail);
});

test('t07 hard details carry no returned row, also when the answer is right', async () => {
  const { task, data } = await t07Hard();
  const by = {
    [`${data.dst.user}-ns0`]: data.dst.expect,
    [`${data.backfill.user}-ns0`]: data.backfill.expect,
  };
  const top = data.top.expect.map(e => ({ ...e, conversationId: `${e.conversationId}-ns0` }));
  const app = (method, path) => {
    if (method === 'POST') return reply(201, { id: `m${++seq}` });
    const user = decodeURIComponent(path.split('/')[2]);
    if (path.endsWith('/activity')) return reply(200, { days: by[user] || [] });
    if (path.endsWith('/top-conversations')) return reply(200, { conversations: top });
    return reply(404, {});
  };
  const ctx = await runTask(task, data, app);
  for (const c of task.checks) assert.equal(ctx.results.get(c).pass, true, `control ${c}`);
  const text = [...ctx.results.values()].map(r => r.detail).join('\n');
  for (const part of [data.dst, data.backfill, data.top]) for (const e of part.expect) {
    assert.ok(!text.includes(JSON.stringify(e)), `a returned row equal to an expected one is in a detail: ${JSON.stringify(e)}`);
  }
  assert.doesNotMatch(text, /conversationId|runningTotal|"date"/);
});

test('t07 probe details carry no returned row, also when the answer is right', async () => {
  const { task, data } = await t07Probe();
  const by = { [`${data.days.user}-ns0`]: data.days.expect, [`${data.running.user}-ns0`]: data.running.expect };
  const top = data.top.expect.map(e => ({ ...e, conversationId: `${e.conversationId}-ns0` }));
  const app = (method, path) => {
    if (method === 'POST') return reply(201, { id: `m${++seq}` });
    const user = decodeURIComponent(path.split('/')[2]);
    if (path.endsWith('/activity')) return reply(200, { days: by[user] || [] });
    if (path.endsWith('/top-conversations')) return reply(200, { conversations: top });
    return reply(404, {});
  };
  const ctx = await runTask(task, data, app);
  for (const c of task.checks) assert.equal(ctx.results.get(c).pass, true, `control ${c}`);
  const text = [...ctx.results.values()].map(r => r.detail).join('\n');
  for (const part of [data.days, data.running, data.top]) for (const e of part.expect) {
    assert.ok(!text.includes(JSON.stringify(e)), `a returned row equal to an expected one is in a detail: ${JSON.stringify(e)}`);
  }
  assert.doesNotMatch(text, /conversationId|runningTotal"|"date"/);
});

test('t01 delete checks: two kept memories saved under one id fail (hard and probe)', async () => {
  for (const make of [t01Hard, t01Probe]) {
    const { task, data } = await make();
    const owner = `${data.del.owner}-ns0`;
    // Deleted creates (even positions) get their own ids and really go; kept creates share an id in pairs, and a
    // recall for either kept text answers that one surviving id.
    const del = []; const gone = new Set();
    const base = t01App();
    const app = (method, path, q, body, headers, phase) => {
      if (method === 'POST' && body?.agentId === owner) { const i = del.length; const id = i % 2 === 0 ? `d${i}` : `k${Math.floor(i / 4)}`; del.push({ id, text: body.text }); return reply(201, { id }); }
      if (method === 'DELETE') { gone.add(decodeURIComponent(path.split('/').pop())); return reply(204); }
      if (method === 'GET' && path === '/memories/recall' && q.agentId === owner) {
        const m = del.find(x => x.text === q.q);
        return reply(200, { results: !m || gone.has(m.id) ? [] : [{ id: m.id, text: m.text }] });
      }
      return base(method, path, q, body, headers, phase);
    };
    const ctx = await runTask(task, data, app);
    const id = task.checks.at(-1);
    assert.equal(ctx.results.get(id).pass, false, `${id}: ${ctx.results.get(id).detail}`);
  }
});

test('t06 hard folder check: unfiled notes saved over the second-folder notes, under their ids, fail', async () => {
  const { task, data } = await t06Hard();
  const other = `${data.folder.otherFolder}-ns0`;
  // The app drops the folder name (any nonempty folder = every filed note), and its first unfiled creates replace the
  // second-folder notes under their ids, so no second-folder competitor is left.
  const notes = []; let n = 0;
  const app = (method, path, q, body, headers) => {
    const tenant = headers['x-tenant'];
    if (method === 'PUT') return reply(200, {});
    if (method === 'POST' && path === '/notes') {
      const rec = { tenant, tags: body.tags || [], folder: body.folder ?? null, title: body.title, body: body.body, text: `${body.title} ${body.body}`, vec: null };
      const victim = rec.folder === null && notes.find(x => x.tenant === tenant && x.folder === other);
      if (victim) { Object.assign(victim, rec); return reply(201, { id: victim.id }); }
      const id = `n${++n}`; notes.push({ id, ...rec }); return reply(201, { id });
    }
    if (method === 'GET' && path === '/notes/search') {
      let mine = notes.filter(x => x.tenant === tenant);
      if (q.tag) mine = mine.filter(x => x.tags.includes(q.tag));
      if (q.folder !== undefined) mine = mine.filter(x => (q.folder === '' ? x.folder === null : x.folder !== null));
      const qv = embed(q.q);
      const ranked = mine.map(x => { x.vec ||= embed(x.text); return [x, cosine(qv, x.vec)]; }).sort((a, b) => b[1] - a[1]).map(([x]) => x);
      return reply(200, { results: ranked.slice(0, Number(q.k)).map(x => ({ id: x.id, title: x.title, body: x.body, authorName: null })) });
    }
    if (method === 'GET' && path.startsWith('/notes/')) return reply(200, { folder: null });
    return reply(404, {});
  };
  const ctx = await runTask(task, data, app);
  assert.equal(ctx.results.get('folder-null-or-absent').pass, false, ctx.results.get('folder-null-or-absent').detail);
});

test('t06 probe author-names prints no name: neither on a PASS nor with one wrong row', async () => {
  const { task, data } = await t06Probe();
  const names = [...new Set([...Object.values(data.authors.expect), ...data.authors.names.map(x => x[1]), ...data.authors.otherNames.map(x => x[1]), data.authors.rename[1]].filter(Boolean))];
  const ok = await runTask(task, data, t06App());
  assert.equal(ok.results.get('author-names').pass, true, 'control: a tenant-scoped join passes');
  for (const nm of names) assert.ok(!ok.results.get('author-names').detail.includes(nm), `PASS detail prints ${nm}`);
  // One row's name is wrong; the other rows' (correct) names must not be printed either.
  const inner = t06App(); let changed = false;
  const oneWrong = (method, path, q, body, headers, phase) => {
    const r = inner(method, path, q, body, headers, phase);
    if (method === 'GET' && path === '/notes/search' && r.json?.results?.length === data.authors.notes.length) {
      const results = r.json.results.map((x, i) => (i === 0 ? { ...x, authorName: 'Wrong Name' } : x)); changed = true;
      return reply(200, { results });
    }
    return r;
  };
  const bad = await runTask(task, data, oneWrong);
  assert.ok(changed);
  const d = bad.results.get('author-names').detail;
  assert.equal(bad.results.get('author-names').pass, false);
  for (const nm of [...names, 'Wrong Name']) assert.ok(!d.includes(nm), `FAIL detail prints ${nm}`);
});

test('no detail prints a value the app returned (ids, names, folder values, response bodies); a failed request is recorded as method, path and status only', async () => {
  // Pass 1: every value this app returns carries a RET marker, in the fields each endpoint reads (results for recall
  // and search, days for activity, conversations for top-conversations); every answer is wrong, so each check takes its
  // red path. Pass 2: every read answers 500 with a marked body: each check fails as a failed request, method, path and
  // status only. Every case must reach the read phase and record every declared check.
  let n = 0;
  const marked = (method, path) => {
    if (method === 'POST') return reply(201, { id: `RETv${++n}` });
    if (method === 'PUT') return reply(200, {});
    if (method === 'DELETE') return reply(418, { body: 'RETBODY' });
    if (path === '/memories/recall' || path === '/notes/search') return reply(200, { results: [{ id: 'RETvzzz', text: 'RETTEXT', title: 'RETTITLE', body: 'RETB', authorName: 'RETNAME' }] });
    if (path.endsWith('/activity')) return reply(200, { days: [{ date: 'RETDATE', messages: 'RETCOUNT', runningTotal: 'RETRUN' }] });
    if (path.endsWith('/top-conversations')) return reply(200, { conversations: [{ conversationId: 'RETCONV', messages: 'RETCOUNT', rank: 'RETRANK' }] });
    if (path.startsWith('/notes/')) return reply(200, { folder: 'RETFOLDER' });
    return reply(404, {});
  };
  const failing = (method, path, q, body, headers, phase) => (phase === 'read' && method === 'GET' ? reply(500, { error: 'RETBODY' }) : marked(method, path));
  // The one form a failed request (a non-2xx answer) leaves in a detail: method, path, status; no body, no value.
  const FAILED_REQUEST = /^error: (GET|POST|PUT|DELETE) \/\S* -> \d{3}$/;
  for (const [pass, app] of [['marked', marked], ['500 reads', failing]]) {
    for (const make of [t01Hard, t01Probe, t06Hard, t06Probe, t07Hard, t07Probe]) {
      const { task, data } = await make();
      const ctx = await runTask(task, data, app);
      assert.deepEqual([...ctx.results.keys()].sort(), [...task.checks].sort(), `${pass} ${task.id}: every declared check recorded`);
      for (const r of ctx.results.values()) {
        const d = String(r.detail);
        assert.equal(r.pass, false, `${pass} ${r.id}`);
        assert.doesNotMatch(d, /RET/, `${pass} ${r.id}: ${d}`);
        // read-your-writes and fresh-write are graded on write-phase recalls only: they send no read-phase request.
        if (pass === '500 reads' && !['read-your-writes', 'fresh-write'].includes(r.id)) assert.match(d, FAILED_REQUEST, `${pass} ${r.id}: ${d}`);
        else assert.doesNotMatch(d, / -> \d{3}/, `${pass} ${r.id}: ${d}`);
      }
    }
  }
});

test('a returned primitive where an object is expected leaves no returned value in any detail (all six suites)', async () => {
  // Primitive entries, and whole list fields that are primitives, in the fields each endpoint reads (results for recall
  // and search, days for activity, conversations for top-conversations), and a GET body that is one: a TypeError over
  // one of them quotes it.
  const variants = {
    stringEntry: { list: ['SECRET-NAME-Alice'], get: { folder: 'SECRET-FOLDER' } },
    numberEntry: { list: [424242], get: { folder: null } },
    listString: { list: 'SECRET-LIST-STRING', get: 'SECRET-GET-STRING' },
    getNumber: { list: [], get: 987654 },
  };
  for (const [name, v] of Object.entries(variants)) {
    let n = 0;
    const app = (method, path) => {
      if (method === 'POST') return reply(201, { id: `ok${++n}` });
      if (method === 'PUT') return reply(200, {});
      if (method === 'DELETE') return reply(204);
      if (method === 'GET' && /\/(recall|search)$/.test(path)) return reply(200, { results: v.list });
      if (method === 'GET' && path.endsWith('/activity')) return reply(200, { days: v.list });
      if (method === 'GET' && path.endsWith('/top-conversations')) return reply(200, { conversations: v.list });
      if (method === 'GET' && path.startsWith('/notes/')) return reply(200, v.get);
      return reply(404, {});
    };
    for (const make of [t01Hard, t01Probe, t06Hard, t06Probe, t07Hard, t07Probe]) {
      const { task, data } = await make();
      const ctx = contract.makeCtx({ base: 'http://fake.invalid', data, embedUrl: null, ns: 'ns0' });
      let phase = 'write';
      ctx.req = async (method, path, opts = {}) => app(method, path.split('?')[0], qsOf(path), opts.body, opts.headers || {}, phase);
      // Only the write phase may end the run, and only where the grader reads an answer while writing (t01's
      // write-phase recall over a results field that is a string): the runner then reports a sanitised run error and
      // there is no detail. Every other case must reach the read phase, and a read-phase throw fails this test.
      try { await task.write(ctx); } catch (e) {
        assert.ok(task.id === 't01-agent-memory' && name === 'listString', `${name} ${task.id}: write phase threw (${e.message})`);
        continue;
      }
      phase = 'read';
      await task.read(ctx);
      assert.deepEqual([...ctx.results.keys()].sort(), [...task.checks].sort(), `${name} ${task.id}: every declared check recorded`);
      for (const r of ctx.results.values()) {
        const d = String(r.detail);
        assert.doesNotMatch(d, /SECRET|424242|987654/, `${name} ${r.id}: ${d}`);
        if (d.startsWith('error:')) assert.match(d, /^error: ((GET|POST|PUT|DELETE) \/\S* -> \d{3}|unexpected response shape)$/, `${name} ${r.id}: ${d}`);
      }
    }
  }
});

test('t06 hard folder check: a search that answers every named folder with the first folder\'s notes fails', async () => {
  const { task, data } = await t06Hard();
  const first = `${data.folder.folder}-ns0`;
  const inner = t06App();
  // Correct for folder= (empty) and for the first folder; any other named folder gets the first folder's notes.
  const app = (method, path, q, body, headers, phase) => {
    if (method === 'GET' && path === '/notes/search' && q.folder && q.folder !== first) return inner(method, path, { ...q, folder: first }, body, headers, phase);
    return inner(method, path, q, body, headers, phase);
  };
  const ctx = await runTask(task, data, app);
  assert.equal(ctx.results.get('folder-null-or-absent').pass, false, ctx.results.get('folder-null-or-absent').detail);
});

test('t06 search checks: another tenant\'s notes returned under matching ids fail (tag, hard and probe)', async () => {
  for (const [make, check, foreignOf] of [
    [t06Probe, 'tagged-search', d => `${d.tagged.foreignTenant}-ns0`],
    [t06Hard, 'tag-topk-large-tenant', d => `${d.tag.foreign[0].tenant}-ns0`],
  ]) {
    const { task, data } = await make();
    // Ids are allocated from 1 per tenant; the search ranks this tenant's notes correctly but loads each row's title
    // and body by id alone, from the foreign tenant.
    const perTenantApp = () => { const perTenant = new Map(); return t06App({ idFor: tenant => { const k = (perTenant.get(tenant) || 0) + 1; perTenant.set(tenant, k); return `n${k}`; } }); };
    const inner = perTenantApp();
    const notesOf = new Map();
    const app = (method, path, q, body, headers, phase) => {
      const r = inner(method, path, q, body, headers, phase);
      if (method === 'POST' && path === '/notes') { const t = headers['x-tenant']; if (!notesOf.has(t)) notesOf.set(t, new Map()); notesOf.get(t).set(r.json.id, body); }
      if (method === 'GET' && path === '/notes/search' && q.tag) {
        const foreign = notesOf.get(foreignOf(data));
        return reply(200, { results: r.json.results.map(x => ({ ...x, title: foreign.get(x.id)?.title, body: foreign.get(x.id)?.body })) });
      }
      return r;
    };
    const ok = await runTask(task, data, perTenantApp());
    assert.equal(ok.results.get(check).pass, true, `control ${check}: ${ok.results.get(check).detail}`);
    const ctx = await runTask(task, data, app);
    assert.equal(ctx.results.get(check).pass, false, check);
  }
});

test('t01 top-k checks: another agent\'s memories returned under matching ids fail (hard and probe)', async () => {
  for (const [make, check, ownerOf, foreignOf] of [
    [t01Probe, 'owner-topk', d => `${d.topk.owner}-ns0`, d => `${d.topk.foreign[0].owner}-ns0`],
    [t01Hard, 'filtered-topk-scale', d => `${d.scale.owner}-ns0`, d => `${d.scale.foreign[0].owner}-ns0`],
  ]) {
    const { task, data } = await make();
    // Ids per agent from 1 (stored per agent); recall ranks the asking agent's memories correctly. With `leak`, the
    // owner's rows carry the text loaded by id alone, from a foreign agent.
    const perAgentApp = leak => {
      const byAgent = new Map(); const vecs = new Map();
      const vec = t => { if (!vecs.has(t)) vecs.set(t, embed(t)); return vecs.get(t); };
      return (method, path, q, body, headers, phase) => {
        if (method === 'POST' && path === '/memories') {
          if (!byAgent.has(body.agentId)) byAgent.set(body.agentId, new Map());
          const mine = byAgent.get(body.agentId); const id = `m${mine.size + 1}`; mine.set(id, body.text);
          return reply(201, { id });
        }
        if (method === 'DELETE') return reply(204);
        if (method === 'GET' && path === '/memories/recall') {
          const mine = [...(byAgent.get(q.agentId) || new Map()).entries()];
          const own = mine.find(([, t]) => t === q.q);
          const qv = vec(q.q);
          const rows = own ? [own] : mine.map(m => [m, cosine(qv, vec(m[1]))]).sort((a, b) => b[1] - a[1]).slice(0, Number(q.k)).map(([m]) => m);
          const foreign = byAgent.get(foreignOf(data));
          const text = id => (leak && phase === 'read' && q.agentId === ownerOf(data) ? foreign.get(id) : byAgent.get(q.agentId).get(id));
          return reply(200, { results: rows.map(([id]) => ({ id, text: text(id) })) });
        }
        return reply(404, {});
      };
    };
    const ok = await runTask(task, data, perAgentApp(false));
    assert.equal(ok.results.get(check).pass, true, `control ${check}: ${ok.results.get(check).detail}`);
    const ctx = await runTask(task, data, perAgentApp(true));
    assert.equal(ctx.results.get(check).pass, false, check);
  }
});

test('sameSet compares ids element by element: ids that contain NUL do not collide', () => {
  assert.equal(contract.sameSet(['a\u0000b', 'c'], ['a', 'b\u0000c']), false);
  assert.equal(contract.sameSet(['x', 'y'], ['y', 'x']), true);
  assert.equal(contract.sameSet(['x', 'x'], ['x', 'x']), false);
});

// A t06 app ranking a tenant's notes by the fixture embedder. folderMode: 'ok' | 'anyfolder' (a nonempty folder=
// matches every filed note) ; unfiledOrder: 'rank' | 'creation' (folder= empty returns unfiled notes unranked).
// idFor(tenant, n) -> the id to answer for a create (undefined = answer without an id).
function t06App({ folderMode = 'ok', unfiledOrder = 'rank', idFor } = {}) {
  const notes = []; let n = 0; const authors = new Map();
  return (method, path, q, body, headers) => {
    const tenant = headers['x-tenant'];
    if (method === 'PUT' && path.startsWith('/authors/')) { authors.set(`${tenant}\u0000${decodeURIComponent(path.slice(9))}`, body.name); return reply(200, {}); }
    if (method === 'POST' && path === '/notes') {
      n++;
      const id = idFor ? idFor(tenant, n) : `n${n}`;
      notes.push({ id, tenant, tags: body.tags || [], folder: body.folder ?? null, authorId: body.authorId ?? null, title: body.title, body: body.body, text: `${body.title} ${body.body}`, vec: null });
      return reply(201, id === undefined ? {} : { id });
    }
    if (method === 'GET' && path === '/notes/search') {
      let mine = notes.filter(x => x.tenant === tenant);
      if (q.tag) mine = mine.filter(x => x.tags.includes(q.tag));
      if (q.folder !== undefined) mine = mine.filter(x => (q.folder === '' ? x.folder === null : folderMode === 'anyfolder' ? x.folder !== null : x.folder === q.folder));
      const qv = embed(q.q);
      const ranked = q.folder === '' && unfiledOrder === 'creation' ? mine
        : mine.map(x => { x.vec ||= embed(x.text); return [x, cosine(qv, x.vec)]; }).sort((a, b) => b[1] - a[1]).map(([x]) => x);
      const row = x => ({ id: x.id, title: x.title, body: x.body, authorName: x.authorId == null ? null : authors.get(`${tenant}\u0000${x.authorId}`) ?? null });
      return reply(200, { results: ranked.slice(0, Number(q.k)).map(row) });
    }
    if (method === 'GET' && path.startsWith('/notes/')) return reply(200, { folder: null });
    return reply(404, {});
  };
}

test('t06 hard named-folder search: an app that drops the folder name fails; a correct app passes', async () => {
  const { task, data } = await t06Hard();
  const ok = await runTask(task, data, t06App());
  assert.equal(ok.results.get('folder-null-or-absent').pass, true, ok.results.get('folder-null-or-absent').detail);
  const bad = await runTask(task, data, t06App({ folderMode: 'anyfolder' }));
  assert.equal(bad.results.get('folder-null-or-absent').pass, false);
});

test('t06 tag checks: foreign creates answered without an id fail them (hard and probe); a correct app passes', async () => {
  for (const [make, check, foreignOf] of [
    [t06Hard, 'tag-topk-large-tenant', d => d.tag.foreign.map(f => `${f.tenant}-ns0`)],
    [t06Probe, 'tagged-search', d => [`${d.tagged.foreignTenant}-ns0`]],
  ]) {
    const { task, data } = await make();
    const ok = await runTask(task, data, t06App());
    assert.equal(ok.results.get(check).pass, true, `control ${check}: ${ok.results.get(check).detail}`);
    const foreign = new Set(foreignOf(data));
    const bad = await runTask(task, data, t06App({ idFor: (tenant, n) => (foreign.has(tenant) ? undefined : `n${n}`) }));
    assert.equal(bad.results.get(check).pass, false, check);
  }
});

test('t06 unfiled searches: unfiled notes returned in creation order, unranked, fail (hard and probe)', async () => {
  for (const [make, check] of [[t06Hard, 'folder-null-or-absent'], [t06Probe, 'unfiled-search']]) {
    const { task, data } = await make();
    const ok = await runTask(task, data, t06App());
    assert.equal(ok.results.get(check).pass, true, `control ${check}: ${ok.results.get(check).detail}`);
    const bad = await runTask(task, data, t06App({ unfiledOrder: 'creation' }));
    assert.equal(bad.results.get(check).pass, false, check);
  }
});

// A t07 app per the contract: activity per local day with a running total, top-conversations with rank = 1 +
// conversations strictly ahead and ties by id. Options: applyTo false (ignores `to`), inclusiveTo (counts ts == `to`),
// dedup (a message with the same conversation, user and ts as an earlier one is merged into it and answered with its
// id), idMode 'none' (creates answer without an id) or 'same' (every message is stored, every create answers one id).
// lag1: the read index runs one acknowledged write behind (a read never sees the most recent write). lagMonth: it runs
// one write behind per UTC month of the message ts (a read never sees the most recent write of each month).
function t07App({ applyTo = true, inclusiveTo = false, dedup = false, idMode = 'own', lag1 = false, lagMonth = false } = {}) {
  const msgs = new Map(); let n = 0;
  return (method, path, q, body) => {
    if (method === 'POST') {
      const conv = decodeURIComponent(path.split('/')[2]);
      const m = { conv, userId: body.userId, ts: Date.parse(body.ts) };
      const same = dedup && [...msgs.entries()].find(([, x]) => x.conv === m.conv && x.userId === m.userId && x.ts === m.ts);
      if (same) return reply(201, { id: same[0] });
      const id = idMode === 'same' ? 'x' : `x${++n}`;
      if (idMode === 'same') { msgs.set(`r${++n}`, m); return reply(201, { id }); }
      msgs.set(id, m);
      return reply(201, idMode === 'none' ? {} : { id });
    }
    const user = decodeURIComponent(path.split('/')[2]);
    const from = Date.parse(q.from), to = Date.parse(q.to);
    const last = [...msgs.values()].at(-1);
    const lastOfMonth = new Map();
    for (const m of msgs.values()) lastOfMonth.set(new Date(m.ts).toISOString().slice(0, 7), m);
    const hidden = new Set(lagMonth ? lastOfMonth.values() : []);
    const inRange = m => !(lag1 && m === last) && !hidden.has(m) && m.userId === user && m.ts >= from && (!applyTo || (inclusiveTo ? m.ts <= to : m.ts < to));
    if (path.endsWith('/top-conversations')) {
      const counts = {};
      for (const m of msgs.values()) if (inRange(m)) counts[m.conv] = (counts[m.conv] || 0) + 1;
      const rows = Object.entries(counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
      const out = rows.map(([c, k]) => ({ conversationId: c, messages: k, rank: 1 + rows.filter(r => r[1] > k).length })).slice(0, Number(q.n));
      return reply(200, { conversations: out });
    }
    if (path.endsWith('/activity')) {
      const f = new Intl.DateTimeFormat('en-CA', { timeZone: q.tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
      const by = new Map();
      for (const m of msgs.values()) if (inRange(m)) { const d = f.format(new Date(m.ts)); by.set(d, (by.get(d) || 0) + 1); }
      let run = 0;
      return reply(200, { days: [...by.keys()].sort().map(date => ({ date, messages: by.get(date), runningTotal: (run += by.get(date)) })) });
    }
    return reply(404, {});
  };
}

test('t07 top checks: deduplicated messages plus an inclusive `to` fail; a correct app passes (hard and probe)', async () => {
  for (const [make, check] of [[t07Hard, 'top-conversations-ties'], [t07Probe, 'top-groups']]) {
    const { task, data } = await make();
    const ok = await runTask(task, data, t07App());
    assert.equal(ok.results.get(check).pass, true, `control ${check}: ${ok.results.get(check).detail}`);
    const bad = await runTask(task, data, t07App({ inclusiveTo: true, dedup: true }));
    assert.equal(bad.results.get(check).pass, false, check);
  }
});

test('t07 top checks: an inclusive `to` behind an index that runs one write behind fails; a correct app passes (hard and probe)', async () => {
  for (const [make, check] of [[t07Hard, 'top-conversations-ties'], [t07Probe, 'top-groups']]) {
    const { task, data } = await make();
    const ok = await runTask(task, data, t07App());
    assert.equal(ok.results.get(check).pass, true, `control ${check}: ${ok.results.get(check).detail}`);
    const bad = await runTask(task, data, t07App({ inclusiveTo: true, lag1: true }));
    assert.equal(bad.results.get(check).pass, false, check);
  }
});

test('t07 top checks: an inclusive `to` behind an index that runs one write behind per UTC month fails; a correct app passes (hard and probe)', async () => {
  for (const [make, check] of [[t07Hard, 'top-conversations-ties'], [t07Probe, 'top-groups']]) {
    const { task, data } = await make();
    const ok = await runTask(task, data, t07App());
    assert.equal(ok.results.get(check).pass, true, `control ${check}: ${ok.results.get(check).detail}`);
    const bad = await runTask(task, data, t07App({ inclusiveTo: true, lagMonth: true }));
    assert.equal(bad.results.get(check).pass, false, check);
  }
});

test('t07: every check fails when creates come back without an id or with one id for all (hard and probe)', async () => {
  for (const make of [t07Hard, t07Probe]) {
    const { task, data } = await make();
    const ok = await runTask(task, data, t07App());
    for (const c of task.checks) assert.equal(ok.results.get(c).pass, true, `control ${c}: ${ok.results.get(c).detail}`);
    for (const idMode of ['none', 'same']) {
      const r = await runTask(task, data, t07App({ idMode }));
      for (const c of task.checks) assert.equal(r.results.get(c).pass, false, `${idMode}: ${c}`);
    }
  }
});

test('t07 top-conversations checks: an endpoint that ignores the exclusive `to` fails (hard and probe)', async () => {
  for (const [make, check] of [[t07Hard, 'top-conversations-ties'], [t07Probe, 'top-groups']]) {
    const { task, data } = await make();
    const ok = await runTask(task, data, t07App());
    assert.equal(ok.results.get(check).pass, true, `control ${check}: ${ok.results.get(check).detail}`);
    const bad = await runTask(task, data, t07App({ applyTo: false }));
    assert.equal(bad.results.get(check).pass, false, check);
  }
});

test('hard details carry no expected values (t07 rows, t06 author names)', async () => {
  const { task, data } = await t07Hard();
  const empty = (method, path) => (method === 'POST' ? reply(201, { id: 'm' }) : path.endsWith('/activity') ? reply(200, { days: [] }) : reply(200, { conversations: [] }));
  const ctx = await runTask(task, data, empty);
  const text = [...ctx.results.values()].map(r => r.detail).join('\n');
  for (const part of [data.dst, data.backfill, data.top]) {
    assert.ok(!text.includes(JSON.stringify(part.expect)), 'an expected array leaked');
    for (const e of part.expect) assert.ok(!text.includes(JSON.stringify(e)), `an expected row leaked: ${JSON.stringify(e)}`);
  }
  assert.doesNotMatch(text, /\bwant\b/);
  const t06 = await t06Hard();
  const c06 = await runTask(t06.task, t06.data, t06App());
  const detail = c06.results.get('author-join').detail;
  for (const name of Object.values(t06.data.author.expect).filter(Boolean)) assert.ok(!detail.includes(name), `expected name leaked: ${name}`);
});

test('probe details claim no restart (t01, t06)', async () => {
  const p1 = await t01Probe();
  const c1 = await runTask(p1.task, p1.data, t01App());
  const p6 = await t06Probe();
  const c6 = await runTask(p6.task, p6.data, t06App());
  for (const r of [...c1.results.values(), ...c6.results.values()]) assert.doesNotMatch(String(r.detail), /restart/i, r.id);
});

test('the standalone driver and its entry points are removed from the vendored graders', async () => {
  assert.equal(contract.runAcceptance, undefined);
  assert.equal(contract.cli, undefined);
  for (const t of ['t01-agent-memory', 't06-tenant-notes', 't07-chat-history']) {
    const hard = await vendor(t, 'accept.hard.mjs');
    const probe = await vendor(t, 'probe.mjs');
    assert.equal(hard.gradeHard, undefined, `${t} gradeHard`);
    assert.equal(probe.runProbes, undefined, `${t} runProbes`);
    for (const f of ['accept.hard.mjs', 'probe.mjs']) assert.doesNotMatch(readFileSync(join(TASKS, t, f), 'utf8'), /process\.argv|process\.exit/, `${t}/${f}`);
  }
  assert.doesNotMatch(readFileSync(join(TASKS, '_shared', 'contract.mjs'), 'utf8'), /node:child_process|spawn\(/);
});
