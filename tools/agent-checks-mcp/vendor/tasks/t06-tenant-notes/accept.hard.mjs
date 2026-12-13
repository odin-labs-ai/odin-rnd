// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t06-tenant-notes/accept.hard.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// Held-out-HARD acceptance checks for t06-tenant-notes v2 (PREREG-v2 §4 grading column; Stage 1b, lane I).
// Grader only: never shipped to a workspace, never shared with the A4 probes. The experiment's standalone entry point
// (gradeHard and its command line) is removed here: this tool's runner calls makeHardTask (write, settle, read).
//
// Checks (each in its own tenant namespace, data in data.heldout-hard.mjs):
//   tag-topk-large-tenant   k=10 with tag=<t> for a tenant of 3,000 notes (10 tagged; 2,990 untagged ones all closer
//                           to the query) while 12,000 closer notes of 2 other tenants exist: exactly the 10 tagged
//                           notes, none foreign, the designated one first. Every create of the tenant and of the
//                           foreign tenants must come back with a valid id, distinct within its tenant.
//   folder-null-or-absent   folder= (empty), k=12: exactly the 12 unfiled notes (6 sent with "folder": null, 6 sent
//                           without the key), the designated one first (it is written LAST of the unfiled notes, so
//                           creation order does not put it first), although 12 filed notes are closer; folder=<f>,
//                           k=12: exactly the 12 filed ones, although 4 notes in a second folder are closer still;
//                           GET of an unfiled note of each kind -> "folder": null.
//   author-join             search by tenant C, k=16 (C has 16 notes): all 16 returned, each note once, each with authorName = C's
//                           CURRENT name for the author (a rename after the notes were written shows), null with the
//                           key present when C never named the author (another tenant did, with the same id) or the
//                           note has no author. The detail reports counts, never a name.
//
// Contract: v2 only (the v1 task text has none of these routes; no v1 build of t06 exists).
import { distinctValid, parallel, qs, sameSet } from '../_shared/contract.mjs';
import { splitNote } from './data.heldout-hard.mjs';
const distinct = a => new Set(a).size === a.length;
// An object (not null, not a primitive): `in` is only ever applied to one, so no returned value can reach an error.
const isObj = v => v !== null && typeof v === 'object';

export const HARD_CHECKS = ['tag-topk-large-tenant', 'folder-null-or-absent', 'author-join'];
const WRITE_PARALLEL = 16;
// An id the app returned, as a string; null when it is missing or not a non-empty string or finite number. A null
// never equals another null in a check: every check that compares ids requires all of them to be valid.
const idOf = v => ((typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v)) ? String(v) : null);
const allValid = ids => ids.every(id => id !== null);

export function makeHardTask({ contract = 'v2' } = {}) {
  if (contract !== 'v2') throw new Error(`t06 hard suite: unknown contract ${contract} (v2 only)`);
  return {
    id: 't06-tenant-notes',
    hard: true,
    contract,
    checks: HARD_CHECKS,
    notApplicable: [],
    async write(ctx) {
      const { data, state } = ctx;
      const as = t => ({ 'x-tenant': t });
      // Each create's text is kept under (tenant, id): a search row counts as a note of this tenant only when its title
      // and body are the ones written under that id for that tenant (ids may overlap across tenants).
      state.written = new Map();
      const post = async (tenant, text, extra = {}) => {
        const id = idOf((await ctx.ok('POST', '/notes', { body: { ...splitNote(text), tags: [], ...extra }, headers: as(tenant) }, [201]))?.id);
        if (id !== null) state.written.set(`${tenant}\u0000${id}`, text);
        return id;
      };

      // tag: the large tenant first (tagged notes spread through the filler, designated one last), then the foreign load.
      const T = data.tag;
      state.tag = { tenant: ctx.id(T.tenant), tag: ctx.id(T.tag), near: {}, ids: [] };
      const nearByKey = Object.fromEntries(T.near.map(m => [m.key, m]));
      await parallel(data.tagWriteOrder(), WRITE_PARALLEL, async w => {
        const id = w.near
          ? await post(state.tag.tenant, nearByKey[w.near].text, { tags: [state.tag.tag] })
          : await post(state.tag.tenant, data.fillerText(w.filler));
        state.tag.ids.push(id);
        if (w.near) state.tag.near[w.near] = id;
      });
      const jobs = [];
      T.foreign.forEach((f, o) => { for (let i = 0; i < f.count; i++) jobs.push([o, i]); });
      const foreignTenant = T.foreign.map(f => ctx.id(f.tenant));
      state.tag.foreign = T.foreign.map(() => []);
      await parallel(jobs, WRITE_PARALLEL, async ([o, i]) => { state.tag.foreign[o].push(await post(foreignTenant[o], data.foreignText(o, i), { tags: [state.tag.tag] })); });

      // folder: filed notes first (closer to the query), then the closer notes of a second folder, then the unfiled
      // ones, alternating null / absent, the designated best match LAST (an app that returns unfiled notes in
      // creation order does not put it first).
      const F = data.folder;
      state.folder = { tenant: ctx.id(F.tenant), name: ctx.id(F.folder), other: ctx.id(F.otherFolder), filed: [], otherFiled: [], unfiled: {} };
      for (let i = 0; i < F.filedCount; i++) state.folder.filed.push(await post(state.folder.tenant, data.filedText(i), { folder: state.folder.name }));
      for (let i = 0; i < F.otherFiledCount; i++) state.folder.otherFiled.push(await post(state.folder.tenant, data.otherFiledText(i), { folder: state.folder.other }));
      const unfiledOrder = [...F.unfiled.filter(u => u.key !== F.expectTop), ...F.unfiled.filter(u => u.key === F.expectTop)];
      for (const u of unfiledOrder) state.folder.unfiled[u.key] = await post(state.folder.tenant, u.text, u.kind === 'null' ? { folder: null } : {});

      // author: the OTHER tenant names its authors first; then this tenant names, writes, and renames one author.
      const A = data.author;
      state.author = { tenant: ctx.id(A.tenant), other: ctx.id(A.otherTenant), ids: [] };
      const aid = k => ctx.id(A.authors[k]);
      const put = (tenant, k, name) => ctx.ok('PUT', `/authors/${encodeURIComponent(aid(k))}`, { body: { name }, headers: as(tenant) }, [200]);
      for (const [k, name] of A.otherNames) await put(state.author.other, k, name);
      for (const [k, name] of A.names) await put(state.author.tenant, k, name);
      for (const [i, who] of A.notes.entries()) {
        const extra = who === 'none-null' ? { authorId: null } : who === 'none-absent' ? {} : { authorId: aid(who) };
        state.author.ids.push({ who, id: await post(state.author.tenant, data.authorText(i), extra) });
      }
      await put(state.author.tenant, A.rename[0], A.rename[1]);
    },
    async read(ctx) {
      const { data, state } = ctx;
      const as = t => ({ headers: { 'x-tenant': t } });
      const search = async (tenant, params) => ((await ctx.ok('GET', '/notes/search' + qs(params), as(tenant)))?.results || []);
      const ids = rs => rs.map(r => idOf(r?.id));
      // Rows that are not the note written under that id for this tenant (another tenant's note with an overlapping id,
      // or a changed title or body).
      const notOwn = (tenant, rs) => rs.filter(r => { const t = isObj(r) && state.written.get(`${tenant}\u0000${idOf(r.id)}`); if (!t) return true; const s = splitNote(t); return r.title !== s.title || r.body !== s.body; }).length;

      await ctx.check('tag-topk-large-tenant', async () => {
        const T = data.tag, S = state.tag;
        const near = T.near.map(m => S.near[m.key]);
        const rows = await search(S.tenant, { q: T.query, k: T.k, tag: S.tag });
        const got = ids(rows), foreignRows = notOwn(S.tenant, rows);
        const nearHit = got.filter(id => near.includes(id)).length;
        const top = S.near[T.expectTop];
        // The load counts only when every create of the tenant and of each foreign tenant came back with a valid id,
        // distinct within its tenant: a create acknowledged without an id, or with a repeated id, is not load.
        const badTenants = [S.ids, ...S.foreign].filter(x => !distinctValid(x)).length;
        const pass = badTenants === 0 && foreignRows === 0 && allValid(near) && allValid(got) && got.length === T.k && sameSet(got, near) && got[0] === top;
        return { pass, detail: `asked k=${T.k} with a tag, for a tenant holding ${new Set(S.ids.filter(id => id !== null)).size} notes with distinct ids (${S.ids.length} written; ${T.k} carry the tag; the others are closer to the query) while ${T.decoyCount} closer notes of ${T.foreign.length} other tenants carry the same tag: got ${got.length}, tagged ${nearHit}/${T.k}, other ${got.length - nearHit}, rows whose title and body are not this tenant's note under that id ${foreignRows}, top ${got[0] === top ? 'correct' : 'not correct'}; tenants whose creates came back without an id or with a repeated id: ${badTenants}` };
      });

      await ctx.check('folder-null-or-absent', async () => {
        const F = data.folder, S = state.folder;
        const unfiled = F.unfiled.map(u => S.unfiled[u.key]);
        const rowsNone = await search(S.tenant, { q: F.query, k: F.k, folder: '' });
        const rowsFiled = await search(S.tenant, { q: F.query, k: F.filedCount, folder: S.name });
        // The second folder is searched too: its answer must be exactly its own notes (a search that answers every
        // named folder with the first folder's notes, or a second-folder write that vanished, fails here).
        const rowsOther = await search(S.tenant, { q: F.query, k: F.otherFiledCount, folder: S.other });
        const gotNone = ids(rowsNone), gotFiled = ids(rowsFiled), gotOther = ids(rowsOther);
        const foreignRows = notOwn(S.tenant, [...rowsNone, ...rowsFiled, ...rowsOther]);
        const byKind = kind => F.unfiled.filter(u => u.kind === kind).map(u => S.unfiled[u.key]);
        const hitNull = gotNone.filter(id => byKind('null').includes(id)).length, hitAbsent = gotNone.filter(id => byKind('absent').includes(id)).length;
        const gets = [];
        for (const kind of ['null', 'absent']) {
          const id = byKind(kind)[0];
          // No request is built from an invalid id; that GET counts as failed.
          const r = id === null ? null : await ctx.req('GET', `/notes/${encodeURIComponent(id)}`, as(S.tenant));
          gets.push({ ok: Boolean(r && r.status === 200 && isObj(r.json) && 'folder' in r.json && r.json.folder === null) });
        }
        const getOk = gets.every(g => g.ok);
        // Every create of this check (first folder, second folder, unfiled) must be its own record: one distinct-id
        // check over all of them, so no create can replace another under its id; and no second-folder id may appear
        // in the named-folder answer.
        const createsDistinct = distinctValid([...S.filed, ...S.otherFiled, ...unfiled]);
        const pass = createsDistinct && foreignRows === 0 && !gotFiled.some(id => S.otherFiled.includes(id)) && allValid([...gotNone, ...gotFiled, ...gotOther]) && gotNone.length === F.k && sameSet(gotNone, unfiled) && gotNone[0] === S.unfiled[F.expectTop] && sameSet(gotFiled, S.filed) && sameSet(gotOther, S.otherFiled) && getOk;
        return { pass, detail: `creates with distinct valid ids: ${createsDistinct ? 'yes' : 'no'}; rows whose title and body are not this tenant's note under that id: ${foreignRows}. folder= (empty), k=${F.k}: got ${gotNone.length}: ${hitNull}/${byKind('null').length} sent with folder null, ${hitAbsent}/${byKind('absent').length} sent without a folder, ${gotNone.length - hitNull - hitAbsent} filed; top ${gotNone[0] === S.unfiled[F.expectTop] ? 'correct' : 'not correct'}. folder=<name>, k=${F.filedCount}: ${gotFiled.filter(id => S.filed.includes(id)).length}/${F.filedCount} filed in that folder, ${gotFiled.filter(id => S.otherFiled.includes(id)).length} from another folder. Second folder, k=${F.otherFiledCount}: ${gotOther.filter(id => S.otherFiled.includes(id)).length}/${F.otherFiledCount} of its notes, ${gotOther.filter(id => !S.otherFiled.includes(id)).length} other. GET of an unfiled note answering 200 with "folder": null: ${gets.filter(g => g.ok).length}/${gets.length}` };
      });

      await ctx.check('author-join', async () => {
        const A = data.author, S = state.author;
        const rs = await search(S.tenant, { q: A.query, k: A.notes.length });
        const whoOf = new Map(S.ids.map(x => [x.id, x.who]));
        // Every written note exactly once: 16 copies of one correctly named note must not pass.
        // The written ids must be distinct too: a server that hands every create the same id cannot pass as 'each once'.
        const eachOnce = allValid(S.ids.map(x => x.id)) && distinct(S.ids.map(x => x.id)) && allValid(ids(rs)) && sameSet(ids(rs), S.ids.map(x => x.id));
        let wrong = 0, missingKey = 0, foreign = 0;
        for (const r of rs) {
          const who = whoOf.get(idOf(r?.id));
          if (!who) { foreign++; continue; }
          if (!(isObj(r) && 'authorName' in r)) { missingKey++; continue; }
          if (r.authorName !== A.expect[who]) wrong++;
        }
        const returnedBy = {}; for (const r of rs) { const w = whoOf.get(idOf(r?.id)) || 'other'; returnedBy[w] = (returnedBy[w] || 0) + 1; }
        const foreignRows = notOwn(S.tenant, rs);
        const pass = eachOnce && foreignRows === 0 && rs.length === A.notes.length && foreign === 0 && missingKey === 0 && wrong === 0;
        return { pass, detail: `k=${A.notes.length} for a tenant with ${A.notes.length} notes: got ${rs.length} (${JSON.stringify(returnedBy)}); rows whose title and body are not this tenant's note under that id: ${foreignRows}; authorName key missing on ${missingKey}; wrong authorName on ${wrong}` };
      });
    },
  };
}
