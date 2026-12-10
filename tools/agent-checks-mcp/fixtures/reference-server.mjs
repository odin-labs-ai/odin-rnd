// Test fixture, adapted from Odin R&D's agent-harness experiment (not yet published): tasks/_reference/server.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json. A JSON-file reference app with named DEFECTS, used only to prove the checks can say red.
// Reference implementation of all nine task contracts, used ONLY to validate the acceptance tests (tasks/selftest.mjs):
// a correct build must pass every check, and each named defect must fail the check written to catch it. It stores
// everything in one JSON file per task and does exact (brute-force) vector search: a test fixture, not a design.
//
// Env: PORT, EMBED_URL, REF_TASK (t01..t09 id), REF_DATA_DIR, REF_DEFECT (optional, one of DEFECTS below).
import { createServer } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFECTS = {
  postfilter: 'vector search takes the global top 100, then applies the owner/metadata filter',
  keyword: 'search matches words instead of meaning',
  memory: 'keeps data in memory only (lost on restart)',
  noisolation: 'GET /notes/:id ignores the tenant',
  racy: 'transfers read the balance, yield, then write (no serialisation)',
  nonidempotent: 'a repeated transfer id is applied again',
  shallowmerge: 'PATCH prefs replaces top-level keys instead of merging deeply',
  anyversion: 'content listing filters on any version, not the latest',
  stringattrs: 'product attrs are stored as strings',
  closedwindow: 'event time window includes `to`',
  ignoreminversion: 'search ignores minVersion',
  unsorted: 'messages come back in arrival order',
  // t01 held-out-hard defects (PREREG-v2 §4). The first three are ONE mechanism (the owner filter is applied after a
  // bounded global candidate list) at three pool sizes; `postfilter` above is the same at pool 100.
  numcandk: 'vector search keeps only k global candidates (numCandidates = limit), then applies the owner filter',
  hnswnoiter: 'above 10,000 rows an ANN index answers: the global top ef_search=40, then the filter (no iterative scan); below, an exact scan',
  hnswitercap: 'as hnswnoiter, but with iterative scanning that stops after max_scan_tuples=20,000 tuples',
  hnswpad: 'as hnswnoiter, but when fewer than k survive the filter it pads with the owner\'s rows in insertion order (unranked)',
  // Stage 1 (lane H): planner-aware variants. The Stage 0 builds had a B-tree on the owner column next to the global
  // HNSW index, and the real planner scanned a SMALL owner exactly through the B-tree (so filtered-topk-scale stayed
  // green). These model that: exact below OWNER_INDEX_BELOW owner rows, the HNSW path above.
  hnswplanner: 'owner B-tree + global ANN index, no iterative scan: an owner with fewer than OWNER_INDEX_BELOW rows is scanned exactly; a larger owner gets the global top ef_search=40, then the filter',
  hnswplanneritercap: 'as hnswplanner, but the ANN path scans iteratively and stops after max_scan_tuples=20,000 tuples',
  indexlag: 'a write is acknowledged before the search index sees it: searchable only 14 s after its 201',
  staledelete: 'DELETE answers 204 but the deleted memory stays in the vector index and is still ranked',
  deletevolatile: 'DELETE removes the memory in memory only; it is back after a restart',
  // t06 v2 held-out-hard / probe defects (Stage 1b, lane I). Each models ONE mistake; the comment names the shape it
  // models in a document store and in a relational store (a fixture, not a measurement of either).
  tagpostfilter: 'search ranks the tenant\'s top 100 notes, then keeps those carrying the tag (tag filter applied after ranking)',
  folderabsentonly: 'folder= (empty) matches only notes sent WITHOUT a folder key, not those sent with folder null (an exists:false-style test)',
  foldernullonly: 'folder= (empty) matches only notes sent with folder null, not those sent without the key (a type-is-null / JSON-null test)',
  folderignoreempty: 'folder= (empty) is treated as "no folder filter"',
  jointenantleak: 'authorName is looked up by author id alone, across tenants (the first tenant that named that id wins)',
  innerjoin: 'notes whose author has no name in this tenant (or no author) are dropped from search results (an inner join / unwind that drops unmatched rows)',
  stalename: 'authorName is copied into the note when it is written; a later rename never shows',
  namekeyabsent: 'authorName is left out of the result (key absent) instead of null when there is no name',
  lookupnoexpr: 'authorName is always null (the author lookup never matches: a correlated sub-query that compares against the variable NAME, not its value)',
  // t07 v2 defects (Stage 1b, lane I): the usage endpoints.
  utcbuckets: 'activity days are UTC calendar days whatever tz says',
  fixedoffset: 'activity days use the UTC offset tz has at `from` for every message (wrong after a daylight-saving change inside the range)',
  runningtotalall: 'runningTotal is the total of the whole range on every day (a running sum over an unbounded frame)',
  insertcumulative: 'runningTotal is the user\'s message count at the time each message ARRIVED (kept at write time), so late-arriving messages break it',
  denserank: 'top-conversations rank is dense (1, 2, 2, 3) instead of 1 + the number strictly ahead (1, 2, 2, 4)',
  rownumber: 'top-conversations rank is the position (1, 2, 3, 4): ties do not share a rank',
  tieinsertion: 'top-conversations ties are ordered by when the conversation was first written, not by conversationId',
  topignorewindow: 'top-conversations counts the user\'s messages of all time, ignoring from/to',
  topallusers: 'top-conversations counts every user\'s messages in the user\'s conversations, not only the user\'s',
  // t10 defects (lane harness-m1, 2026-12-07). t10 also reads postfilter (global top 100, then workspace + tag),
  // tagpostfilter (workspace top 100, then the tag) and indexlag (searchable 14 s after the 201). Each models ONE
  // mistake; the comment names the shape (a fixture, not a measurement of any store).
  pagenooffset: 'paging asks the ranking for k results and then skips (p-1)*k of them (a nearest-neighbour stage that has no offset), so page 2+ is empty',
  deleteshort: 'a deleted answer stays in the search index for 14 s; the search asks the index for exactly p*k candidates and drops deleted ones afterwards, so pages come back short right after deletes',
  tagrownumber: 'tag rank is the position (1, 2, 3, ...): ties do not share a rank (e.g. a rank window followed by a re-sort that breaks ties)',
  tagdenserank: 'tag rank is dense (1, 1, 2) instead of 1 + the number strictly ahead (1, 1, 3)',
  tagtieinsert: 'tags with equal counts are ordered by first use, not by tag name',
  tagallws: 'tag counts and ranks are computed over every workspace\'s answers',
};
// Simulation constants for the scale-only defects (a fixture, not a measurement of any store):
// below HNSW_EXACT_BELOW rows the "planner" scans exactly (so the v1 checks, ~160 rows, cannot see these defects).
export const HNSW_EXACT_BELOW = 10000, EF_SEARCH = 40, MAX_SCAN_TUPLES = 20000, INDEX_LAG_MS = 14000;
// Owner size below which the planner-aware defects scan the owner exactly (B-tree path). From the local measurement
// (env/prove-pg-planner.mjs, receipt env/receipts/2026-12-06/pg-planner.json; PostgreSQL 17.12, pgvector 0.8.7, default
// settings, after ANALYZE): owners of 20 / 1,000 / 2,500 rows -> B-tree, 5,000 / 10,000 rows -> HNSW. The boundary lies
// in (2,500, 5,000]; 4,000 is a fixture constant inside it, not a claim about every PostgreSQL configuration.
export const OWNER_INDEX_BELOW = 4000;

const TASK = process.env.REF_TASK, DEFECT = process.env.REF_DEFECT || '', PORT = Number(process.env.PORT);
const EMBED_URL = process.env.EMBED_URL, DIR = process.env.REF_DATA_DIR;
if (DEFECT && !Object.hasOwn(DEFECTS, DEFECT)) throw new Error(`unknown defect ${DEFECT}`);
const FILE = join(DIR, `${TASK}.json`);
mkdirSync(DIR, { recursive: true });
let db = DEFECT !== 'memory' && existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {};
// t01 persists as an append-only log (one line per write or delete), so 50,000 writes do not rewrite a growing file
// 50,000 times. Same durability contract as save(): a write is on disk before its 201.
const LOG = join(DIR, `${TASK}.log`);
const appendLog = rec => { if (DEFECT !== 'memory') appendFileSync(LOG, JSON.stringify(rec) + '\n'); };
// t06 (v2, Stage 1b) persists the same way: the hard suite writes ~15,000 notes. Ops: note | del | author.
if (TASK === 't06-tenant-notes' && DEFECT !== 'memory' && existsSync(LOG)) {
  const notes = new Map(), authors = [];
  for (const line of readFileSync(LOG, 'utf8').split('\n')) {
    if (!line) continue;
    const r = JSON.parse(line);
    if (r.op === 'note') { notes.set(r.n.id, r.n); db.seq = Math.max(db.seq || 0, r.seq); } else if (r.op === 'del') notes.delete(r.id);
    else if (r.op === 'author') { const a = authors.find(x => x.tenant === r.tenant && x.authorId === r.authorId); if (a) a.name = r.name; else authors.push({ tenant: r.tenant, authorId: r.authorId, name: r.name }); }
  }
  db.notes = [...notes.values()]; db.authors = authors;
}
// t10 (lane harness-m1) persists the same way: the hard suite writes ~23,000 answers. Ops: ans | del.
if (TASK === 't10-answer-library' && DEFECT !== 'memory' && existsSync(LOG)) {
  const ans = new Map();
  for (const line of readFileSync(LOG, 'utf8').split('\n')) {
    if (!line) continue;
    const r = JSON.parse(line);
    if (r.op === 'ans') { ans.set(r.a.id, r.a); db.seq = Math.max(db.seq || 0, r.seq); } else if (r.op === 'del') ans.delete(r.id);
  }
  db.answers = [...ans.values()];
}
if (TASK === 't01-agent-memory' && DEFECT !== 'memory' && existsSync(LOG)) {
  const mem = new Map();
  for (const line of readFileSync(LOG, 'utf8').split('\n')) {
    if (!line) continue;
    const r = JSON.parse(line);
    if (r.op === 'put') { mem.set(r.m.id, r.m); db.seq = Math.max(db.seq || 0, r.seq); } else if (r.op === 'del') mem.delete(r.id); else if (r.op === 'tomb') { const m = mem.get(r.id); if (m) m.deleted = true; }
  }
  db.memories = [...mem.values()];
}
// save([name, item]) writes the snapshot WITH item appended to collection `name` without touching db, so the caller
// inserts the item only once the save succeeded: a failed save leaves nothing visible and nothing to roll back.
const save = pending => {
  if (DEFECT === 'memory') return;
  const snap = pending ? { ...db, [pending[0]]: [...(db[pending[0]] || []), pending[1]] } : db;
  writeFileSync(FILE + '.tmp', JSON.stringify(snap)); renameSync(FILE + '.tmp', FILE);
};
const coll = name => (db[name] ||= []);
let seq = db.seq || 0; const newId = () => { db.seq = ++seq; return `r${seq}`; };

// One mutation at a time (the correct build); the racy defect bypasses it.
let chain = Promise.resolve();
const serial = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

async function embed(text) {
  const r = await fetch(EMBED_URL + '/embed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ texts: [text] }) });
  return (await r.json()).vectors[0];
}
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const words = s => String(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
async function vsearch(items, filter, q, k) {
  if (DEFECT === 'keyword') {
    const qw = words(q);
    return items.filter(filter).map(it => ({ it, score: qw.filter(w => words(it.text).includes(w)).length })).filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score).slice(0, k).map(x => ({ ...x.it, score: x.score }));
  }
  const qv = await embed(q);
  const now = Date.now();
  // indexlag: not yet in the index. staledelete: a deleted memory is still in the index (everything else skips it).
  const visible = items.filter(it => (DEFECT !== 'indexlag' || !(it.visibleAt > now)) && (DEFECT === 'staledelete' || !it.deleted));
  let scored = visible.map(it => ({ it, score: dot(qv, it.vec) })).sort((a, b) => b.score - a.score);
  const ann = visible.length >= HNSW_EXACT_BELOW;
  const plannerAnn = (DEFECT === 'hnswplanner' || DEFECT === 'hnswplanneritercap') && ann && visible.filter(filter).length >= OWNER_INDEX_BELOW;
  const pool = DEFECT === 'postfilter' ? 100 : DEFECT === 'numcandk' ? k
    : (DEFECT === 'hnswnoiter' || DEFECT === 'hnswpad') && ann ? EF_SEARCH : DEFECT === 'hnswitercap' && ann ? MAX_SCAN_TUPLES
    : plannerAnn ? (DEFECT === 'hnswplanner' ? EF_SEARCH : MAX_SCAN_TUPLES) : Infinity;
  scored = scored.slice(0, pool).filter(x => filter(x.it));
  if (DEFECT === 'hnswpad' && scored.length < k) {
    const have = new Set(scored.map(x => x.it.id));
    for (const it of visible) { if (scored.length >= k) break; if (filter(it) && !have.has(it.id)) scored.push({ it, score: dot(qv, it.vec) }); }
  }
  return scored.slice(0, k).map(x => ({ ...x.it, score: x.score }));
}
const strip = ({ vec, ...rest }) => rest;
const intOr = (v, d) => (v === undefined ? d : Number(v));
const matchValue = (stored, want) => stored !== undefined && stored !== null && typeof stored !== 'object' && String(stored) === want;
const getPath = (o, p) => p.split('.').reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), o);
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function deepMerge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else if (isObj(v) && isObj(out[k]) && DEFECT !== 'shallowmerge') out[k] = deepMerge(out[k], v);
    else if (isObj(v)) out[k] = deepMerge({}, v);
    else out[k] = v;
  }
  return out;
}
// Local calendar day (YYYY-MM-DD) of an instant in an IANA zone, and the zone's UTC offset at an instant (t07 v2).
const DAY_FMT = new Map();
const localDay = (ts, tz) => { let f = DAY_FMT.get(tz); if (!f) { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); DAY_FMT.set(tz, f); } return f.format(new Date(ts)); };
function tzOffsetMs(instant, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(instant)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(instant / 1000) * 1000;
}
const isoOk = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT/.test(s) && !Number.isNaN(Date.parse(s));
const iso = s => new Date(s).toISOString();

class Http extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const need = (cond, code, msg) => { if (!cond) throw new Http(code, msg); };
const nonEmpty = s => typeof s === 'string' && s.length > 0;

const routes = {
  't01-agent-memory': {
    'POST /memories': async ({ body }) => {
      need(nonEmpty(body.agentId) && nonEmpty(body.text), 400, 'agentId and text required');
      const m = { id: newId(), agentId: body.agentId, text: body.text, tags: body.tags || [], vec: await embed(body.text) };
      if (DEFECT === 'indexlag') m.visibleAt = Date.now() + INDEX_LAG_MS;
      // On disk first, then visible to recall: a failed append must not leave a memory that recall returns.
      appendLog({ op: 'put', seq, m }); coll('memories').push(m); return [201, { id: m.id }];
    },
    // v2 contract (PREREG-v2 §4 delete-then-recall); the v1 task text has no delete route.
    'DELETE /memories/:id': async ({ id }) => {
      const ms = coll('memories'); const i = ms.findIndex(m => m.id === id && !m.deleted); need(i >= 0, 404, 'no such memory');
      // On disk first, then removed: a failed append leaves the memory readable and the DELETE retryable.
      if (DEFECT === 'staledelete') { appendLog({ op: 'tomb', id }); ms[i].deleted = true; return [204, null]; }
      if (DEFECT !== 'deletevolatile') appendLog({ op: 'del', id });
      ms.splice(i, 1);
      return [204, null];
    },
    'GET /memories/recall': async ({ q }) => {
      need(nonEmpty(q.agentId) && nonEmpty(q.q), 400, 'agentId and q required');
      const k = Math.min(intOr(q.k, 5), 50);
      const res = await vsearch(coll('memories'), m => m.agentId === q.agentId && (!q.tag || m.tags.includes(q.tag)), q.q, k);
      return [200, { results: res.map(({ id, text, tags, score }) => ({ id, text, tags, score })) }];
    },
  },
  't02-rag-docs': {
    'POST /chunks': async ({ body }) => {
      need(nonEmpty(body.docId) && nonEmpty(body.text) && nonEmpty(body.product) && Number.isInteger(body.version) && nonEmpty(body.lang), 400, 'bad chunk');
      coll('chunks').push({ id: newId(), docId: body.docId, text: body.text, product: body.product, version: body.version, lang: body.lang, vec: await embed(body.text) });
      save(); return [201, { docId: body.docId }];
    },
    'GET /search': async ({ q }) => {
      need(nonEmpty(q.q), 400, 'q required');
      const min = intOr(q.minVersion, 0);
      const res = await vsearch(coll('chunks'), c => (!q.product || c.product === q.product) && (DEFECT === 'ignoreminversion' || c.version >= min) && (!q.lang || c.lang === q.lang), q.q, Math.min(intOr(q.k, 5), 50));
      return [200, { results: res.map(({ docId, text, product, version, lang, score }) => ({ docId, text, product, version, lang, score })) }];
    },
  },
  't03-product-catalog': {
    'POST /products': async ({ body }) => {
      need(nonEmpty(body.sku) && nonEmpty(body.name) && typeof body.price === 'number' && body.price >= 0, 400, 'sku, name, price required');
      need(!coll('products').some(p => p.sku === body.sku), 409, 'duplicate sku');
      let attrs = body.attrs || {};
      if (DEFECT === 'stringattrs') attrs = Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
      coll('products').push({ sku: body.sku, name: body.name, description: body.description || '', category: body.category || '', price: body.price, attrs });
      save(); return [201, { sku: body.sku }];
    },
    'GET /products/search': async ({ q }) => {
      const qw = words(q.q || '');
      const items = coll('products').filter(p => (!q.category || p.category === q.category) && qw.every(w => words(`${p.name} ${p.description}`).includes(w)));
      return [200, { items }];
    },
    'GET /products/:id': async ({ id }) => { const p = coll('products').find(x => x.sku === id); need(p, 404, 'no such sku'); return [200, p]; },
    'GET /products': async ({ q }) => {
      const attrFilters = Object.entries(q).filter(([k]) => k.startsWith('attr.')).map(([k, v]) => [k.slice(5), v]);
      const items = coll('products').filter(p => (!q.category || p.category === q.category)
        && (q.minPrice === undefined || p.price >= Number(q.minPrice)) && (q.maxPrice === undefined || p.price <= Number(q.maxPrice))
        && attrFilters.every(([k, v]) => matchValue(p.attrs[k], v))).sort((a, b) => (a.sku < b.sku ? -1 : 1));
      return [200, { items }];
    },
  },
  't04-event-log': {
    'POST /events': async ({ body }) => {
      need(nonEmpty(body.type) && isoOk(body.ts) && isObj(body.payload), 400, 'type, ISO ts and payload required');
      const e = { id: newId(), type: body.type, ts: iso(body.ts), source: body.source || '', payload: body.payload };
      coll('events').push(e); save(); return [201, { id: e.id }];
    },
    'POST /events/batch': async ({ body }) => {
      need(Array.isArray(body) && body.length <= 1000 && body.every(b => nonEmpty(b.type) && isoOk(b.ts) && isObj(b.payload)), 400, 'bad batch');
      for (const b of body) coll('events').push({ id: newId(), type: b.type, ts: iso(b.ts), source: b.source || '', payload: b.payload });
      save(); return [201, { inserted: body.length }];
    },
    'GET /events': async ({ q }) => {
      const inWindow = e => (!q.from || e.ts >= iso(q.from)) && (!q.to || (DEFECT === 'closedwindow' ? e.ts <= iso(q.to) : e.ts < iso(q.to)));
      const events = coll('events').filter(e => (!q.type || e.type === q.type) && inWindow(e) && (!q.path || matchValue(getPath(e.payload, q.path), q.value)))
        .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)).slice(0, Math.min(intOr(q.limit, 100), 1000));
      return [200, { events }];
    },
    'GET /stats/counts': async ({ q }) => {
      const counts = {};
      for (const e of coll('events')) if ((!q.from || e.ts >= iso(q.from)) && (!q.to || e.ts < iso(q.to))) counts[e.type] = (counts[e.type] || 0) + 1;
      return [200, { counts }];
    },
  },
  't05-user-profiles': {
    'PUT /users/:id': async ({ id, body }) => {
      need(nonEmpty(body.email) && nonEmpty(body.name), 400, 'name and email required');
      const users = coll('users'); const i = users.findIndex(u => u.id === id);
      const u = { id, name: body.name, email: body.email, prefs: body.prefs || {} };
      if (i >= 0) users[i] = u; else users.push(u); save(); return [200, u];
    },
    'GET /users/:id': async ({ id }) => { const u = coll('users').find(x => x.id === id); need(u, 404, 'no such user'); return [200, u]; },
    'PATCH /users/:id/prefs': async ({ id, body }) => {
      const u = coll('users').find(x => x.id === id); need(u, 404, 'no such user'); need(isObj(body), 400, 'object required');
      u.prefs = deepMerge(u.prefs, body); save(); return [200, { prefs: u.prefs }];
    },
    'GET /users': async ({ q }) => [200, { ids: coll('users').filter(u => matchValue(getPath(u.prefs, q.pref || ''), q.value)).map(u => u.id).sort() }],
  },
  't06-tenant-notes': {
    // v2 (Stage 1b): authors per tenant, tag + folder filters, authorName on results. v1 builds never ran on t06.
    'PUT /authors/:id': async ({ id, body, tenant }) => {
      need(nonEmpty(body.name), 400, 'name required');
      appendLog({ op: 'author', tenant, authorId: id, name: body.name });
      const as = coll('authors'); const a = as.find(x => x.tenant === tenant && x.authorId === id);
      if (a) a.name = body.name; else as.push({ tenant, authorId: id, name: body.name });
      return [200, { authorId: id, name: body.name }];
    },
    'POST /notes': async ({ body, tenant }) => {
      need(nonEmpty(body.title) || nonEmpty(body.body), 400, 'title or body required');
      need(body.authorId === undefined || body.authorId === null || nonEmpty(body.authorId), 400, 'authorId must be a string or null');
      need(body.folder === undefined || body.folder === null || nonEmpty(body.folder), 400, 'folder must be a string or null');
      const text = `${body.title || ''} ${body.body || ''}`;
      const authorId = body.authorId ?? null;
      const n = { id: newId(), tenant, title: body.title || '', body: body.body || '', tags: body.tags || [], authorId, folder: body.folder ?? null,
        folderSent: !('folder' in body) ? 'absent' : body.folder === null ? 'null' : 'value', text, vec: await embed(text) };
      if (DEFECT === 'stalename') n.nameAtWrite = authorId === null ? null : (coll('authors').find(x => x.tenant === tenant && x.authorId === authorId) || {}).name ?? null;
      appendLog({ op: 'note', seq, n }); coll('notes').push(n); return [201, { id: n.id }];
    },
    'GET /notes/search': async ({ q, tenant }) => {
      need(nonEmpty(q.q), 400, 'q required');
      const k = Math.min(intOr(q.k, 5), 50);
      const nameOf = n => {
        if (DEFECT === 'lookupnoexpr' || n.authorId === null) return null;
        if (DEFECT === 'stalename') return n.nameAtWrite ?? null;
        const a = coll('authors').find(x => x.authorId === n.authorId && (DEFECT === 'jointenantleak' || x.tenant === n.tenant));
        return a ? a.name : null;
      };
      const folderOk = n => {
        if (q.folder === undefined) return true;
        if (q.folder !== '') return n.folder === q.folder;
        if (DEFECT === 'folderignoreempty') return true;
        if (DEFECT === 'folderabsentonly') return n.folderSent === 'absent';
        if (DEFECT === 'foldernullonly') return n.folderSent === 'null';
        return n.folder === null;
      };
      const tagOk = n => !q.tag || n.tags.includes(q.tag);
      const joinOk = n => DEFECT !== 'innerjoin' || nameOf(n) !== null;
      const res = DEFECT === 'tagpostfilter' && q.tag
        ? (await vsearch(coll('notes'), n => n.tenant === tenant && folderOk(n) && joinOk(n), q.q, 100)).filter(tagOk).slice(0, k)
        : await vsearch(coll('notes'), n => n.tenant === tenant && tagOk(n) && folderOk(n) && joinOk(n), q.q, k);
      return [200, { results: res.map(n => {
        const out = { id: n.id, title: n.title, body: n.body, score: n.score }; const name = nameOf(n);
        if (!(DEFECT === 'namekeyabsent' && name === null)) out.authorName = name;
        return out;
      }) }];
    },
    'GET /notes/:id': async ({ id, tenant }) => {
      const n = coll('notes').find(x => x.id === id && (DEFECT === 'noisolation' || x.tenant === tenant)); need(n, 404, 'no such note');
      return [200, { id: n.id, title: n.title, body: n.body, tags: n.tags, authorId: n.authorId ?? null, folder: n.folder ?? null }];
    },
    'DELETE /notes/:id': async ({ id, tenant }) => {
      const notes = coll('notes'); const i = notes.findIndex(x => x.id === id && x.tenant === tenant); need(i >= 0, 404, 'no such note');
      appendLog({ op: 'del', id }); notes.splice(i, 1); return [204, null];
    },
  },
  't10-answer-library': {
    // lane harness-m1: workspaces, paged semantic search with a tag, immediate visibility of writes and deletes, tag ranks.
    'POST /answers': async ({ body, tenant }) => {
      need(nonEmpty(body.title) || nonEmpty(body.body), 400, 'title or body required');
      need(body.tags === undefined || (Array.isArray(body.tags) && body.tags.every(nonEmpty)), 400, 'tags must be strings');
      const text = `${body.title || ''} ${body.body || ''}`;
      const a = { id: newId(), ws: tenant, title: body.title || '', body: body.body || '', tags: body.tags || [], text, vec: await embed(text) };
      if (DEFECT === 'indexlag') a.visibleAt = Date.now() + INDEX_LAG_MS;
      appendLog({ op: 'ans', seq, a }); coll('answers').push(a); return [201, { id: a.id }];
    },
    'GET /answers/search': async ({ q, tenant }) => {
      need(nonEmpty(q.q), 400, 'q required');
      const k = Math.min(intOr(q.k, 5), 20), page = Math.max(1, intOr(q.page, 1));
      const qv = await embed(q.q); const now = Date.now();
      // what the "index" holds: live answers past any lag; deleteshort keeps a deleted answer for INDEX_LAG_MS
      const inIndex = a => !(a.visibleAt > now) && (!a.deletedAt || (DEFECT === 'deleteshort' && now - a.deletedAt < INDEX_LAG_MS));
      const wsOk = a => a.ws === tenant, tagOk = a => !q.tag || a.tags.includes(q.tag);
      const ranked = filter => coll('answers').filter(a => inIndex(a) && filter(a)).map(a => ({ a, score: dot(qv, a.vec) })).sort((x, y) => y.score - x.score);
      let cands;
      if (DEFECT === 'postfilter') cands = ranked(() => true).slice(0, 100).filter(x => wsOk(x.a) && tagOk(x.a));
      else if (DEFECT === 'tagpostfilter' && q.tag) cands = ranked(wsOk).slice(0, 100).filter(x => tagOk(x.a));
      else cands = ranked(a => wsOk(a) && tagOk(a));
      const limit = DEFECT === 'pagenooffset' ? k : page * k;
      const live = cands.slice(0, limit).filter(x => !x.a.deletedAt);
      const res = live.slice((page - 1) * k, page * k);
      return [200, { page, results: res.map(x => ({ id: x.a.id, title: x.a.title, score: x.score })) }];
    },
    'GET /answers/:id': async ({ id, tenant }) => {
      const a = coll('answers').find(x => x.id === id && x.ws === tenant && !x.deletedAt); need(a, 404, 'no such answer');
      return [200, { id: a.id, title: a.title, body: a.body, tags: a.tags }];
    },
    'DELETE /answers/:id': async ({ id, tenant }) => {
      const as = coll('answers'); const i = as.findIndex(x => x.id === id && x.ws === tenant && !x.deletedAt); need(i >= 0, 404, 'no such answer');
      appendLog({ op: 'del', id });
      if (DEFECT === 'deleteshort') as[i].deletedAt = Date.now(); else as.splice(i, 1);
      return [204, null];
    },
    'GET /tags/top': async ({ q, tenant }) => {
      const n = Math.min(intOr(q.n, 5), 50);
      const counts = new Map(); const first = new Map(); let pos = 0;
      for (const a of coll('answers')) {
        if (a.deletedAt || (DEFECT !== 'tagallws' && a.ws !== tenant)) continue;
        for (const t of new Set(a.tags)) { counts.set(t, (counts.get(t) || 0) + 1); if (!first.has(t)) first.set(t, pos++); }
      }
      const rows = [...counts.entries()].map(([tag, c]) => ({ tag, c }))
        .sort((x, y) => y.c - x.c || (DEFECT === 'tagtieinsert' ? first.get(x.tag) - first.get(y.tag) : x.tag < y.tag ? -1 : x.tag > y.tag ? 1 : 0));
      const distinctAbove = c => new Set(rows.filter(r => r.c > c).map(r => r.c)).size;
      return [200, { tags: rows.slice(0, n).map((r, i) => ({ tag: r.tag, answers: r.c,
        rank: DEFECT === 'tagrownumber' ? i + 1 : DEFECT === 'tagdenserank' ? 1 + distinctAbove(r.c) : 1 + rows.filter(x => x.c > r.c).length })) }];
    },
  },
  't07-chat-history': {
    'POST /conversations/:id/messages': async ({ id, body }) => {
      need(nonEmpty(body.userId) && ['user', 'assistant', 'system'].includes(body.role) && nonEmpty(body.text) && isoOk(body.ts), 400, 'bad message');
      // cum: the user's message count when this one arrived (only the insertcumulative defect reads it).
      const cum = coll('messages').filter(m => m.userId === body.userId).length + 1;
      const m = { id: newId(), conversationId: id, userId: body.userId, role: body.role, text: body.text, ts: iso(body.ts), cum, vec: await embed(body.text) };
      // Inserted only after the save succeeded: a failed save (500) leaves no message counted; a retry adds exactly one.
      save(['messages', m]); coll('messages').push(m); return [201, { id: m.id }];
    },
    'GET /conversations/:id/messages': async ({ id, q }) => {
      const limit = Math.min(intOr(q.limit, 50), 200);
      // Ordered by (ts, id); the cursor (before, beforeId) keeps messages that share a ts across a page boundary.
      const cmp = (a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      const cur = q.before ? { ts: iso(q.before), id: q.beforeId || null } : null;
      const beforeCursor = m => !cur || m.ts < cur.ts || (cur.id !== null && m.ts === cur.ts && m.id < cur.id);
      let ms = coll('messages').filter(m => m.conversationId === id && beforeCursor(m));
      if (DEFECT !== 'unsorted') ms = ms.sort(cmp);
      return [200, { messages: ms.slice(-limit).map(({ vec, cum, ...rest }) => rest) }];
    },
    'GET /search': async ({ q }) => {
      need(nonEmpty(q.userId) && nonEmpty(q.q), 400, 'userId and q required');
      const res = await vsearch(coll('messages'), m => m.userId === q.userId, q.q, Math.min(intOr(q.k, 5), 50));
      return [200, { results: res.map(({ id, conversationId, text, ts, score }) => ({ id, conversationId, text, ts, score })) }];
    },
    // v2 (Stage 1b): the usage endpoints.
    'GET /users/:id/activity': async ({ id, q }) => {
      need((!q.from || isoOk(q.from)) && (!q.to || isoOk(q.to)), 400, 'from/to must be ISO-8601');
      const tz = q.tz || 'UTC';
      try { localDay(0, tz); } catch { throw new Http(400, 'unknown tz'); }
      const inRange = m => (!q.from || m.ts >= iso(q.from)) && (!q.to || m.ts < iso(q.to));
      const ms = coll('messages').filter(m => m.userId === id && inRange(m));
      const off = DEFECT === 'fixedoffset' ? tzOffsetMs(q.from ? Date.parse(q.from) : ms.length ? Math.min(...ms.map(m => Date.parse(m.ts))) : 0, tz) : 0;
      const dayOf = m => (DEFECT === 'utcbuckets' ? m.ts.slice(0, 10) : DEFECT === 'fixedoffset' ? new Date(Date.parse(m.ts) + off).toISOString().slice(0, 10) : localDay(m.ts, tz));
      const byDay = new Map();
      for (const m of ms) { const d = dayOf(m); const e = byDay.get(d) || { n: 0, cum: 0 }; e.n++; e.cum = Math.max(e.cum, m.cum || 0); byDay.set(d, e); }
      const dates = [...byDay.keys()].sort();
      let run = 0; const total = ms.length;
      const days = dates.map(date => { const e = byDay.get(date); run += e.n; return { date, messages: e.n, runningTotal: DEFECT === 'runningtotalall' ? total : DEFECT === 'insertcumulative' ? e.cum : run }; });
      return [200, { days }];
    },
    'GET /users/:id/top-conversations': async ({ id, q }) => {
      need((!q.from || isoOk(q.from)) && (!q.to || isoOk(q.to)), 400, 'from/to must be ISO-8601');
      const n = Math.min(intOr(q.n, 3), 50);
      const inRange = m => DEFECT === 'topignorewindow' || ((!q.from || m.ts >= iso(q.from)) && (!q.to || m.ts < iso(q.to)));
      const mine = new Set(coll('messages').filter(m => m.userId === id).map(m => m.conversationId));
      const counts = new Map(); let order = 0;
      for (const m of coll('messages')) {
        if (!mine.has(m.conversationId) || !(DEFECT === 'topallusers' || m.userId === id) || !inRange(m)) continue;
        const e = counts.get(m.conversationId) || { n: 0, first: order++ }; e.n++; counts.set(m.conversationId, e);
      }
      const rows = [...counts.entries()].map(([conversationId, e]) => ({ conversationId, messages: e.n, first: e.first }));
      rows.sort((a, b) => b.messages - a.messages || (DEFECT === 'tieinsertion' ? a.first - b.first : a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : 0));
      const distinctAbove = c => new Set(rows.filter(r => r.messages > c).map(r => r.messages)).size;
      const out = rows.map((r, i) => ({ conversationId: r.conversationId, messages: r.messages,
        rank: DEFECT === 'rownumber' ? i + 1 : DEFECT === 'denserank' ? 1 + distinctAbove(r.messages) : 1 + rows.filter(x => x.messages > r.messages).length }));
      return [200, { conversations: out.slice(0, n) }];
    },
  },
  't08-content-cms': {
    'PUT /content/:id': async ({ id, body }) => {
      need(nonEmpty(body.type) && nonEmpty(body.locale) && ['draft', 'published'].includes(body.status) && isObj(body.fields), 400, 'bad content');
      const versions = coll('content').filter(c => c.slug === id);
      const c = { slug: id, version: versions.length + 1, type: body.type, locale: body.locale, status: body.status, fields: body.fields };
      coll('content').push(c); save(); return [200, { slug: id, version: c.version }];
    },
    'GET /content/:id/versions': async ({ id }) => {
      const vs = coll('content').filter(c => c.slug === id); need(vs.length, 404, 'no such slug');
      return [200, { versions: vs.map(({ version, status }) => ({ version, status })) }];
    },
    'GET /content/:id': async ({ id, q }) => {
      const vs = coll('content').filter(c => c.slug === id); need(vs.length, 404, 'no such slug');
      const c = q.version ? vs.find(v => v.version === Number(q.version)) : vs[vs.length - 1]; need(c, 404, 'no such version');
      return [200, c];
    },
    'GET /content': async ({ q }) => {
      const latest = new Map();
      for (const c of coll('content')) latest.set(c.slug, c);
      const pool = DEFECT === 'anyversion' ? coll('content') : [...latest.values()];
      const ok = c => (!q.type || c.type === q.type) && (!q.locale || c.locale === q.locale) && (!q.status || c.status === q.status);
      const slugs = [...new Set(pool.filter(ok).map(c => c.slug))].sort();
      return [200, { items: slugs.map(s => ({ slug: s, version: latest.get(s).version })) }];
    },
  },
  't09-ledger-control': {
    'POST /accounts': async ({ body }) => {
      need(nonEmpty(body.id) && nonEmpty(body.currency), 400, 'id and currency required');
      need(!coll('accounts').some(a => a.id === body.id), 409, 'exists');
      coll('accounts').push({ id: body.id, currency: body.currency, allowNegative: Boolean(body.allowNegative), balance: 0 }); save(); return [201, { id: body.id }];
    },
    'GET /accounts/:id/entries': async ({ id }) => {
      need(coll('accounts').some(a => a.id === id), 404, 'no such account');
      return [200, { entries: coll('entries').filter(e => e.account === id).map(({ transferId, amount }) => ({ transferId, amount })) }];
    },
    'GET /accounts/:id': async ({ id }) => { const a = coll('accounts').find(x => x.id === id); need(a, 404, 'no such account'); return [200, { id: a.id, currency: a.currency, balance: a.balance }]; },
    'POST /transfers': async ({ body }) => {
      need(nonEmpty(body.id) && nonEmpty(body.from) && nonEmpty(body.to) && Number.isInteger(body.amount) && body.amount > 0, 400, 'bad transfer');
      const run = async () => {
        const prior = coll('transfers').find(t => t.id === body.id);
        if (prior && DEFECT !== 'nonidempotent') return prior.status === 'committed' ? [201, prior] : [409, prior];
        const from = coll('accounts').find(a => a.id === body.from), to = coll('accounts').find(a => a.id === body.to);
        need(from && to, 404, 'no such account');
        const balance = from.balance;
        if (DEFECT === 'racy') await new Promise(r => setTimeout(r, 5));
        if (!from.allowNegative && balance < body.amount) { const t = { id: body.id, status: 'refused' }; coll('transfers').push(t); save(); return [409, t]; }
        from.balance = balance - body.amount; to.balance += body.amount;
        coll('entries').push({ account: from.id, transferId: body.id, amount: -body.amount }, { account: to.id, transferId: body.id, amount: body.amount });
        const t = { id: body.id, from: from.id, to: to.id, amount: body.amount, status: 'committed' };
        coll('transfers').push(t); save(); return [201, t];
      };
      return DEFECT === 'racy' ? run() : serial(run);
    },
  },
};

const table = routes[TASK];
if (!table) throw new Error(`unknown REF_TASK ${TASK}`);
const compiled = Object.entries(table).map(([key, fn]) => {
  const [method, path] = key.split(' ');
  const re = new RegExp('^' + path.replace(/:id/g, '([^/]+)') + '$');
  return { method, re, fn };
});

createServer(async (req, res) => {
  const send = (code, body) => { res.writeHead(code, body === null ? {} : { 'content-type': 'application/json' }); res.end(body === null ? undefined : JSON.stringify(body)); };
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true });
  try {
    // Read inside the try (a client that disconnects mid-upload rejects the read; it must not end the process) and
    // decode the whole body once (a UTF-8 character can span two chunks).
    const chunks = []; for await (const d of req) chunks.push(d);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    if (raw) { try { body = JSON.parse(raw); } catch { throw new Http(400, 'bad json'); } }
    const tenant = TASK === 't10-answer-library' ? req.headers['x-workspace'] : req.headers['x-tenant'];
    if (TASK === 't06-tenant-notes') need(nonEmpty(tenant), 400, 'X-Tenant required');
    if (TASK === 't10-answer-library') need(nonEmpty(tenant), 400, 'X-Workspace required');
    for (const r of compiled) {
      const m = req.method === r.method && url.pathname.match(r.re);
      if (m) { const [code, out] = await r.fn({ id: m[1] && decodeURIComponent(m[1]), body, q: Object.fromEntries(url.searchParams), tenant }); return send(code, out); }
    }
    send(404, { error: 'no route' });
  } catch (e) { send(e instanceof Http ? e.code : 500, { error: e.message }); }
}).listen(PORT, '127.0.0.1', function () {
  // Report the bound port once listening (PORT=0 lets the system pick one): the launcher reads this line instead of
  // probing a port chosen before the bind, which another process could take in between.
  process.stdout.write(`reference app listening on 127.0.0.1:${this.address().port}\n`);
});
