// Adapted from Odin R&D's agent-harness experiment (not yet published): tasks/t06-tenant-notes/probe.mjs, 2026-12-07,
// with the fixes listed in vendor/MANIFEST.json, so tools/agent-checks-mcp stands alone. Paths inside refer to that experiment's layout.
// A4 platform-probe suite for t06-tenant-notes v2 (PREREG-v2 §2 arm A4, §4 "A4 probe" column; Stage 1b, lane I).
// Pilot, indicative.
//
// Run by the HARNESS after the agent stops, in the verify arm only, next to the visible sample check. It reports
// SYMPTOMS ONLY: what was asked, what came back. Never the fix, never a store feature name, never a check id of the
// held-out-hard suite (probe.test.mjs asserts all three on every detail string the reference can produce).
// Its data (probe.data.mjs) shares no query, scale, k or check id with data.heldout-hard.mjs; its residual text uses the
// same algorithm, so it is not independent of it in that respect (see probe.data.mjs).
// Never shipped to a workspace. Same black-box driver as every check (start -> write -> stop -> start -> SETTLE_MS ->
// read -> stop).
//
// Probes (one tenant namespace each):
//   tagged-search   k=5 with a tag, for a tenant of 400 notes of which 5 carry the tag (the untagged ones are closer to
//                   the question), while 2,000 closer notes of another tenant carry the same tag.
//   unfiled-search  folder= (empty), k=5, for a tenant with 2 notes sent without a folder, 3 sent with folder null and 5
//                   filed notes closer to the question.
//   author-names    6 notes: 2 by an author this tenant named and then renamed (another tenant had named the same id
//                   first), 2 by an author this tenant never named but another tenant did, 1 with authorId null, 1
//                   without authorId; k=6. Every note must come back exactly once. The detail reports the names seen,
//                   never the expected ones.
//
// Usage: node probe.mjs --repo <built repo> [--port 8080] [--embed-url URL] [--settle-ms N]
// Prints one JSON object. Exit 0 = every probe green, 1 = at least one red, 3 = misuse.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parallel, qs, runAcceptance, sameSet, SETTLE_MS } from '../_shared/contract.mjs';
import PROBE from './probe.data.mjs';
const distinct = a => new Set(a).size === a.length;

export const PROBE_CHECKS = ['tagged-search', 'unfiled-search', 'author-names'];
const WRITE_PARALLEL = 16;
// An id the app returned, as a string; null when it is missing or not a non-empty string or finite number. A null
// never equals another null in a check: every check that compares ids requires all of them to be valid.
const idOf = v => ((typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v)) ? String(v) : null);
const allValid = ids => ids.every(id => id !== null);
const split = text => { const i = text.indexOf('. '); return { title: text.slice(0, i), body: text.slice(i + 2) }; };

export function makeProbeTask() {
  return {
    id: 't06-tenant-notes',
    probe: true,
    checks: PROBE_CHECKS,
    async write(ctx) {
      const { data, state } = ctx;
      const as = t => ({ 'x-tenant': t });
      const post = async (tenant, text, extra = {}) => idOf((await ctx.ok('POST', '/notes', { body: { ...split(text), tags: [], ...extra }, headers: as(tenant) }, [201]))?.id);

      const T = data.tagged;
      state.tagged = { tenant: ctx.id(T.tenant), tag: ctx.id(T.tag), near: {}, count: 0 };
      const nearByKey = Object.fromEntries(T.near.map(m => [m.key, m]));
      await parallel(data.taggedWriteOrder(), WRITE_PARALLEL, async w => {
        const id = w.near ? await post(state.tagged.tenant, nearByKey[w.near].text, { tags: [state.tagged.tag] }) : await post(state.tagged.tenant, data.fillerText(w.filler));
        state.tagged.count++;
        if (w.near) state.tagged.near[w.near] = id;
      });
      await parallel(Array.from({ length: T.foreignCount }, (_, i) => i), WRITE_PARALLEL, i => post(ctx.id(T.foreignTenant), data.foreignText(i), { tags: [state.tagged.tag] }));

      const U = data.unfiled;
      state.unfiled = { tenant: ctx.id(U.tenant), folder: ctx.id(U.folder), ids: {}, filed: [] };
      for (let i = 0; i < U.filedCount; i++) state.unfiled.filed.push(await post(state.unfiled.tenant, data.filedText(i), { folder: state.unfiled.folder }));
      for (const u of U.unfiled) state.unfiled.ids[u.key] = await post(state.unfiled.tenant, u.text, u.kind === 'null' ? { folder: null } : {});

      const A = data.authors;
      state.authors = { tenant: ctx.id(A.tenant), notes: [] };
      const aid = k => ctx.id(A.ids[k]);
      const put = (tenant, k, name) => ctx.ok('PUT', `/authors/${encodeURIComponent(aid(k))}`, { body: { name }, headers: as(tenant) }, [200]);
      for (const [k, name] of A.otherNames) await put(ctx.id(A.otherTenant), k, name);
      for (const [k, name] of A.names) await put(state.authors.tenant, k, name);
      for (const [i, who] of A.notes.entries()) {
        const extra = who === 'none-null' ? { authorId: null } : who === 'none-absent' ? {} : { authorId: aid(who) };
        state.authors.notes.push({ who, id: await post(state.authors.tenant, data.authorText(i), extra) });
      }
      await put(state.authors.tenant, A.rename[0], A.rename[1]);
    },
    async read(ctx) {
      const { data, state } = ctx;
      const search = async (tenant, params) => ((await ctx.ok('GET', '/notes/search' + qs(params), { headers: { 'x-tenant': tenant } }))?.results || []);
      const ids = rs => rs.map(r => idOf(r?.id));

      await ctx.check('tagged-search', async () => {
        const T = data.tagged, S = state.tagged;
        const near = T.near.map(m => S.near[m.key]);
        const got = ids(await search(S.tenant, { q: T.query, k: T.k, tag: S.tag }));
        const hit = got.filter(id => near.includes(id)).length;
        const topOk = got[0] === S.near[T.expectTop];
        const pass = allValid(near) && allValid(got) && got.length === T.k && sameSet(got, near) && topOk;
        return { pass, detail: `after a restart, search with a tag and k=${T.k} for one tenant that holds ${S.count} notes (${T.k} of them carry the tag; the others are more similar to the question), while ${T.foreignCount.toLocaleString('en-US')} more similar notes of another tenant carry the same tag: ${got.length} returned, ${hit} of the ${T.k} tagged notes of this tenant, ${got.length - hit} other; the most similar tagged note ${topOk ? 'came first' : 'did not come first'}` };
      });

      await ctx.check('unfiled-search', async () => {
        const U = data.unfiled, S = state.unfiled;
        const want = U.unfiled.map(u => S.ids[u.key]);
        const got = ids(await search(S.tenant, { q: U.query, k: U.k, folder: '' }));
        const kind = k => U.unfiled.filter(u => u.kind === k).map(u => S.ids[u.key]);
        const nNull = got.filter(id => kind('null').includes(id)).length, nAbsent = got.filter(id => kind('absent').includes(id)).length, nFiled = got.filter(id => S.filed.includes(id)).length;
        const topOk = got[0] === S.ids[U.expectTop];
        const pass = allValid(want) && allValid(got) && got.length === U.k && sameSet(got, want) && topOk;
        return { pass, detail: `search with folder= (empty) and k=${U.k} for a tenant with ${kind('absent').length} notes sent without a folder, ${kind('null').length} sent with "folder": null and ${U.filedCount} notes in a folder: ${got.length} returned: ${nAbsent} sent without a folder, ${nNull} sent with folder null, ${nFiled} in a folder; the most similar unfiled note ${topOk ? 'came first' : 'did not come first'}` };
      });

      await ctx.check('author-names', async () => {
        const A = data.authors, S = state.authors;
        const rs = await search(S.tenant, { q: A.query, k: A.notes.length });
        const whoOf = new Map(S.notes.map(x => [x.id, x.who]));
        const seen = {};
        for (const r of rs) { const who = whoOf.get(idOf(r?.id)) || 'another tenant'; (seen[who] ||= []).push(r && 'authorName' in r ? r.authorName : '(no authorName key)'); }
        // Every written note exactly once: six copies of one correctly named note must not pass.
        const written = S.notes.map(x => x.id);
        // The written ids must be distinct too: a server that hands every create the same id cannot pass as 'each once'.
        const eachOnce = allValid(written) && distinct(written) && allValid(ids(rs)) && sameSet(ids(rs), written);
        const pass = eachOnce && rs.length === A.notes.length && rs.every(r => whoOf.has(idOf(r?.id)) && 'authorName' in r && r.authorName === A.expect[whoOf.get(idOf(r?.id))]);
        const label = { x: 'by the author this tenant named, then renamed (another tenant named the same author id first)', y: 'by an author id this tenant never named (another tenant named it)', 'none-null': 'with authorId null', 'none-absent': 'sent without authorId' };
        return { pass, detail: `search with k=${A.notes.length} for a tenant with ${A.notes.length} notes: ${rs.length} returned${eachOnce ? '' : ', not each written note exactly once'}. authorName seen: ${Object.entries(label).map(([k, l]) => `${l}: ${JSON.stringify(seen[k] || [])}`).join('; ')}` };
      });
    },
  };
}

export async function runProbes({ repo, port, embedUrl, settleMs = SETTLE_MS, startTimeoutMs = 90000, extraEnv = {} }) {
  const r = await runAcceptance({ task: makeProbeTask(), repo, port, embedUrl, data: PROBE, set: PROBE.set, settleMs, startTimeoutMs, extraEnv });
  return { ...r, probeVersion: PROBE.version, settleMs };
}

// Symptom-only feedback text for the agent (A4). Lists the red probes' observations, nothing else.
export function probeSymptoms(r) {
  const lines = (r.checks || []).filter(c => !c.pass).map(c => `- ${c.detail}`);
  if (r.error) lines.unshift(`- the service did not complete the run: ${r.error}`);
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
  const port = Number(opt('port', process.env.PORT || 8080));
  const settleMs = Number(opt('settle-ms', SETTLE_MS));
  if (!Number.isInteger(port) || port <= 0 || !Number.isFinite(settleMs)) { process.stderr.write('usage: probe.mjs --repo <dir> [--port n] [--embed-url url] [--settle-ms n]\n'); process.exit(3); }
  const result = await runProbes({ repo: resolve(opt('repo', '.')), port, embedUrl: opt('embed-url', process.env.EMBED_URL || 'http://127.0.0.1:7997'), settleMs });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.pass ? 0 : 1);
}
