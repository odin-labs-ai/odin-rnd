import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { family } from '../experiments/broker-same-model/lib.mjs';
import { refusal } from './provider-terms.mjs';
import { catalogueDiff, diffRecord, displayNames, isoWeek, normaliseCatalogue, PAGE, PROBE, probe, readTerms, renderPage, summarise, weeks } from './broker-probe.mjs';

// No network: every broker answer below is a recorded shape (vp-grow-odin-r-d bundle-2 WO-04).
const reply = (status, body) => ({ status, text: async () => JSON.stringify(body) });
function fakeFetch({ swapOn = null, fail5xxOn = null } = {}) {
  let n = 0;
  return async (url, init) => {
    if (url.endsWith('/models')) {
      if (url.includes('openrouter')) return reply(200, { data: [{ id: 'anthropic/claude-haiku-4.5', pricing: { prompt: '0.000001', completion: '0.000005' } }, { id: 'openai/gpt-4o-mini', pricing: { prompt: '0.00000015', completion: '0.0000006' } }, { id: 'new/model', pricing: { prompt: '0', completion: '0' } }] });
      if (url.includes('eurouter')) return reply(200, { data: [{ id: 'claude-haiku-4.5', pricing: { prompt: '0.0000011', completion: '0.0000055', currency: 'EUR' } }] });
      return reply(200, { data: [{ id: 'anthropic/claude-haiku-4-5', input_price: 1e-6, output_price: 5e-6 }, { id: 'openai/gpt-4o-mini', input_price: 1.5e-7, output_price: 6e-7 }] });
    }
    n++;
    const body = JSON.parse(init.body);
    if (fail5xxOn === n) return reply(503, { error: { message: 'upstream' } });
    const served = swapOn === n ? 'anthropic/claude-3-haiku' : body.model.includes('haiku') ? 'claude-haiku-4-5-20251001' : 'gpt-4o-mini-2024-07-18';
    return reply(200, { model: served, choices: [{ message: { content: 'pong' } }], usage: { cost: 0.00004 } });
  };
}

test('the probe records every keyed broker, marks an unkeyed one, and finds a 5xx and a model swap', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'broker-probe-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(join(dataDir, 'catalogue'));
  writeFileSync(join(dataDir, 'catalogue', 'openrouter.json'), JSON.stringify({ models: { 'anthropic/claude-haiku-4.5': { in: 1, out: 5, currency: 'USD' }, 'openai/gpt-4o-mini': { in: 0.1, out: 0.6, currency: 'USD' }, 'gone/model': { in: 1, out: 1, currency: 'USD' } } }));
  const env = { BROKER_PROBE_OPENROUTER_KEY: 'k1', BROKER_PROBE_REQUESTY_KEY: 'k2' };
  const open = { benchmarking: 'allowed', nameUse: 'plain-text', founderReview: { required: false }, readBy: 'human', name: 'X' };
  const terms = { providers: { openrouter: open, requesty: open, eurouter: open } };
  const r = await probe({ week: '2026-W43', env, fetchImpl: fakeFetch({ swapOn: 3, fail5xxOn: 5 }), dataDir, terms, now: () => '2026-10-23T00:00:00Z' });
  assert.deepEqual(r.brokers.eurouter, { keyed: false });
  const haiku = r.brokers.openrouter.models['claude-haiku-4-5'];
  assert.equal(haiku.attempted, PROBE.callsPerModel);
  assert.equal(haiku.status5xx, 1);
  assert.equal(haiku.servedMismatch, 1);
  assert.equal(haiku.ok, PROBE.callsPerModel - 1);
  assert.deepEqual(r.brokers.openrouter.catalogue.diff.addedIds, ['new/model']);
  assert.deepEqual(r.brokers.openrouter.catalogue.diff.removedIds, ['gone/model']);
  assert.deepEqual(r.brokers.openrouter.catalogue.diff.repricedIds, ['openai/gpt-4o-mini']);
  assert.equal(r.brokers.requesty.catalogue.diff, null, 'a first snapshot has no diff');
  assert.equal(r.catalogueAgreement['claude-haiku-4-5'].agree, true);
  const snap = JSON.parse(readFileSync(join(dataDir, 'catalogue', 'requesty.json'), 'utf8'));
  assert.equal(snap.models['openai/gpt-4o-mini'].in, 0.15);
  assert.ok(!JSON.stringify(r).includes('k1') && !JSON.stringify(r).includes('k2'), 'no key value in the record');
});

test('a catalogue change of more than fifty models in each list is recorded with every id, none cut', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'broker-probe-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const id = (p, i) => `${p}/m${String(i).padStart(3, '0')}`;
  const n = 73; // more than the fifty a record once kept per list
  const before = {}, served = [];
  for (let i = 0; i < n; i++) {
    before[id('gone', i)] = { in: 1, out: 1, currency: 'USD' };
    before[id('kept', i)] = { in: 1, out: 1, currency: 'USD' };
    served.push({ id: id('kept', i), pricing: { prompt: '0.000002', completion: '0.000002' } }, { id: id('new', i), pricing: { prompt: '0', completion: '0' } });
  }
  mkdirSync(join(dataDir, 'catalogue'));
  writeFileSync(join(dataDir, 'catalogue', 'openrouter.json'), JSON.stringify({ models: before }));
  const inner = fakeFetch();
  const fetchImpl = async (url, init) => (url.endsWith('/models') ? reply(200, { data: served }) : inner(url, init));
  const open = { benchmarking: 'allowed', nameUse: 'plain-text', founderReview: { required: false }, readBy: 'human', name: 'X' };
  const r = await probe({ week: '2026-W43', env: { BROKER_PROBE_OPENROUTER_KEY: 'k1' }, fetchImpl, dataDir, terms: { providers: { openrouter: open } } });
  const d = r.brokers.openrouter.catalogue.diff;
  const expected = catalogueDiff(before, normaliseCatalogue({ data: served }));
  assert.deepEqual([d.added, d.removed, d.repriced], [n, n, n]);
  assert.deepEqual(d.addedIds, expected.added);
  assert.deepEqual(d.removedIds, expected.removed);
  assert.deepEqual(d.repricedIds, expected.repriced.map(x => x.id));
  for (const k of ['added', 'removed', 'repriced']) assert.equal(d[`${k}Ids`].length, d[k], `${k}Ids holds every id its count counts`);
  assert.equal(diffRecord(null), null, 'no earlier snapshot, no diff');
});

test('every committed week lists every id its catalogue counts: no list is cut', () => {
  const recorded = weeks();
  assert.ok(recorded.length > 0);
  for (const r of recorded) for (const [b, e] of Object.entries(r.brokers)) {
    const d = e.catalogue?.diff;
    if (!d) continue;
    for (const k of ['added', 'removed', 'repriced']) {
      const ids = d[`${k}Ids`];
      assert.ok(Array.isArray(ids), `${r.week} ${b}: ${k}Ids is a list`);
      assert.equal(ids.length, d[k], `${r.week} ${b}: ${k} counts ${d[k]} but ${k}Ids holds ${ids.length}`);
      assert.equal(new Set(ids).size, ids.length, `${r.week} ${b}: ${k}Ids has no repeat`);
    }
  }
});

test('catalogue normalisation handles both catalogue shapes and keeps the currency', () => {
  const eu = normaliseCatalogue({ data: [{ id: 'x', pricing: { prompt: '0.000002', completion: '0.00001', currency: 'EUR' } }] });
  assert.deepEqual(eu.x, { in: 2, out: 10, currency: 'EUR' });
  const rq = normaliseCatalogue({ data: [{ id: 'y', input_price: 2e-6, output_price: 1e-5, pricing: [{ prompt_tokens_threshold: 0, input_price: 2e-6 }] }] });
  assert.deepEqual(rq.y, { in: 2, out: 10, currency: 'USD' });
  assert.equal(catalogueDiff(null, rq), null);
});

test('summaries never invent a cost', () => {
  const s = summarise([{ ok: true, latencyMs: 10, costUsd: null, servedMatches: true }, { ok: false, status: 429 }]);
  assert.equal(s.costReported, 0);
  assert.equal(s.otherErrors, 1);
  assert.equal(s.status5xx, 0);
});

test('summarise() counts each failed call under its observed class', () => {
  const s = summarise([
    { ok: true, status: 200, latencyMs: 10, servedMatches: true },
    { ok: false, status: 401 }, { ok: false, status: 401 }, { ok: false, status: 402 },
    { ok: false, status: 200 }, { ok: false, status: null, error: 'TimeoutError' }, { ok: false, status: 503 },
  ]);
  assert.deepEqual({ ...s.errorClasses }, { '200-no-message': 1, '401': 2, '402': 1, '503': 1, TimeoutError: 1 });
  assert.equal(Object.values(s.errorClasses).reduce((a, b) => a + b, 0), s.attempted - s.ok);
  assert.deepEqual({ ...summarise([{ ok: true, status: 200, latencyMs: 5 }]).errorClasses }, {});
  const odd = summarise([{ ok: false, status: null, error: 'constructor' }, { ok: false, status: null, error: '__proto__' }, { ok: false, status: null, error: '__proto__' }]).errorClasses;
  assert.deepEqual(Object.entries(odd), [['__proto__', 2], ['constructor', 1]]);
  assert.deepEqual(JSON.parse(JSON.stringify(odd)), JSON.parse('{"__proto__":2,"constructor":1}'));
});

test('the probe records the observed class of each failed call, from the response the broker actually gave', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'broker-probe-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const inner = fakeFetch();
  let n = 0;
  const shapes = [
    () => reply(401, { error: { message: 'no auth' } }),
    () => ({ status: 200, text: async () => '<html>not json</html>' }),
    () => reply(200, { model: 'gpt-4o-mini-2024-07-18', usage: {} }),
    () => { throw new TypeError('fetch failed'); },
  ];
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/models')) return inner(url, init);
    const shape = shapes[n++ % (shapes.length + 1)];
    return shape ? shape() : inner(url, init);
  };
  const open = { benchmarking: 'allowed', nameUse: 'plain-text', founderReview: { required: false }, readBy: 'human', name: 'X' };
  const r = await probe({ week: '2026-W43', env: { BROKER_PROBE_OPENROUTER_KEY: 'k1' }, fetchImpl, dataDir, terms: { providers: { openrouter: open } } });
  const all = Object.values(r.brokers.openrouter.models);
  const sum = {};
  for (const m of all) for (const [k, v] of Object.entries(m.errorClasses)) sum[k] = (sum[k] || 0) + v;
  const calls = all.reduce((a, m) => a + m.attempted, 0);
  const per = Math.floor(calls / 5);
  assert.deepEqual(Object.keys(sum).sort(), ['200-no-message', '401', 'TypeError']);
  assert.equal(sum['401'], per);
  assert.equal(sum.TypeError, per);
  assert.equal(sum['200-no-message'], 2 * per, 'both a non-JSON 200 and a 200 without a message land in 200-no-message');
  assert.equal(all.reduce((a, m) => a + m.ok, 0), calls - 4 * per, 'the 200 with a message is never counted as a failure');
});

test('a broker is named only when the terms record allows it; otherwise it gets a letter', () => {
  const brokers = ['openrouter', 'eurouter', 'requesty'];
  assert.deepEqual(displayNames(brokers, null), { openrouter: 'Broker A', eurouter: 'Broker B', requesty: 'Broker C' });
  const terms = readTerms();
  const names = displayNames(brokers, terms);
  for (const b of brokers) {
    const allowed = terms.providers[b].founderReview.required === false && terms.providers[b].benchmarking === 'allowed';
    assert.equal(names[b] === terms.providers[b].name, allowed, `${b} is named only when its terms allow it`);
  }
});

test('a broker whose terms are under review is not probed at all, even with a key', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'broker-probe-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let calls = 0;
  const counting = async (url, init) => { calls++; return fakeFetch()(url, init); };
  const held = { benchmarking: 'allowed', nameUse: 'plain-text', founderReview: { required: true, reason: 'r' }, readBy: 'human' };
  const r = await probe({ week: '2026-W43', env: { BROKER_PROBE_REQUESTY_KEY: 'k' }, fetchImpl: counting, dataDir, terms: { providers: { requesty: held } } });
  assert.equal(calls, 0);
  assert.equal(r.brokers.requesty.keyed, true);
  assert.match(r.brokers.requesty.held, /review/);
  assert.match(r.brokers.openrouter.held, /no terms record/);
});

test('the two functions the probe consumes behave as it relies on: a swap is a different family, no terms record is a refusal', () => {
  assert.equal(family('claude-haiku-4-5-20251001'), 'claude-haiku-4-5');
  assert.equal(family('anthropic/claude-haiku-4.5'), 'claude-haiku-4-5');
  assert.equal(family('gpt-4o-mini-2024-07-18'), 'gpt-4o-mini');
  assert.notEqual(family('anthropic/claude-3-haiku'), 'claude-haiku-4-5');
  assert.notEqual(family('openai/gpt-4o'), 'gpt-4o-mini');
  assert.ok(refusal(undefined), 'no terms record is never a leave to probe');
  assert.ok(refusal({ benchmarking: 'allowed', nameUse: 'plain-text', founderReview: { required: true }, readBy: 'human' }));
});

test('ISO weeks', () => {
  assert.equal(isoWeek(new Date('2026-10-23T12:00:00Z')), '2026-W43');
  assert.equal(isoWeek(new Date('2027-01-01T12:00:00Z')), '2026-W53');
});

test('the committed probe page is exactly what the committed data renders', () => {
  assert.equal(readFileSync(PAGE, 'utf8'), renderPage(weeks(), readTerms()), 'run: node scripts/broker-probe.mjs page --write');
  assert.match(readFileSync('site/sitemap.xml', 'utf8'), /<loc>https:\/\/odin-labs-ai\.github\.io\/odin-rnd\/probe\/<\/loc>/);
});

test('the workflow never runs on a pull request and keeps the broker keys out of the write job', () => {
  const wf = readFileSync('.github/workflows/broker-probe.yml', 'utf8');
  // Every non-comment line of the whole file, so a trigger cannot hide anywhere, whatever the key order.
  const code = wf.split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  assert.ok(!/pull_request/.test(code), 'no pull_request or pull_request_target anywhere in the workflow');
  assert.ok(!/\b(push|workflow_run|issue_comment|pull_request_review)\s*:/.test(code), 'no other event trigger');
  const on = /^on:\n((?:[ \t]+.*\n)+)/m.exec(code)?.[1] ?? '';
  assert.match(on, /schedule:/);
  assert.match(on, /workflow_dispatch:/);
  const publish = wf.slice(wf.indexOf('\n  publish:'));
  assert.ok(!/BROKER_PROBE_/.test(publish), 'the publish job holds no broker key');
  assert.ok(!/git push origin main|--base main --head main/.test(wf), 'nothing is pushed to main');
});
