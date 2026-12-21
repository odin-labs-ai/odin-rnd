// The elasticsearch and opensearch targets, offline (fake fetch, test/es-fake-fetch.mjs): an unreadable search
// answer, the search-idle window, the effective refresh settings, the dims cap by server version and a delete whose
// outcome is unknown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { measureSettle, renderText } from '../src/meter.mjs';
import { elasticsearchAdapter } from '../src/adapters/elasticsearch.mjs';
import { opensearchAdapter } from '../src/adapters/opensearch.mjs';
import { main } from '../bin/search-settle-meter.mjs';
import { fakeSearchServer } from './es-fake-fetch.mjs';

const USER = ['settle', 'user'].join('');
const PASS = ['settle', 'pw', '42'].join('');
const HOST = 'search.example';
const URI = `http://${USER}:${PASS}@${HOST}:9200`;
const leaks = (s) => [USER, PASS, HOST].filter((x) => String(s).includes(x));
const run = (adapter, opts = {}) => measureSettle(adapter, { n: 2, dims: 4, pollMs: 1, giveUpMs: 2000, ...opts });
const reply = (status, text) => ({ status, text: async () => text });
const count = (s, re) => s.calls.filter((c) => re.test(c.path)).length;

for (const [target, make, key] of [['elasticsearch', elasticsearchAdapter, 'ES_URI'], ['opensearch', opensearchAdapter, 'OS_URI']]) {
  const fake = (o = {}) => fakeSearchServer({ distribution: target, ...o });
  const mk = (s, index, o = {}) => make({ uri: URI, dims: 4, index, fetchImpl: s.fetch, ...o });

  test(`${target}: an HTTP 200 search answer that is not a search response stops the run (ERROR), never a miss`, async () => {
    for (const body of ['not json', '', '{}', '{"timed_out":false,"_shards":{"failed":0}}', '{"timed_out":false,"_shards":{"failed":0},"hits":{"hits":"x"}}']) {
      const s = fake({ routes: (c) => (c.path.endsWith('/_search') ? reply(200, body) : undefined) });
      const r = await run(mk(s, 'settle_meter_shape'), { giveUpMs: 50 });
      assert.equal(r.verdict, 'ERROR', body);
      assert.match(r.reason, new RegExp(`${target} search answered HTTP 200 without a readable search response`));
      assert.deepEqual(r.timeouts, []);
      assert.equal(count(s, /\/_search$/), 1, 'searched on after an unreadable answer');
      assert.deepEqual(r.scratch, { index: 'settle_meter_shape', removed: true });
    }
  });

  test(`${target}: a --poll-ms at or above the effective search.idle.after is refused before any probe (adapter and CLI)`, async () => {
    for (const [idle, pollMs] of [['30s', 30000], ['10s', 15000], ['500ms', 500], ['1m', 60000]]) {
      const s = fake({ defaults: { 'index.refresh_interval': '1s', 'index.search.idle.after': idle } });
      const r = await run(mk(s, 'settle_meter_idle'), { pollMs });
      assert.match(r.reason, new RegExp(`^refused: --poll-ms ${pollMs} is at or above the index's search\\.idle\\.after`), idle);
      assert.equal(count(s, /\/(_doc\/|_search$)/), 0, 'a probe was written or searched');
      assert.deepEqual(r.scratch, { index: 'settle_meter_idle', removed: true });
    }
    // below it runs; an interval set on the index turns search idle off, so the window does not apply
    assert.equal((await run(mk(fake(), 'settle_meter_below'), { pollMs: 29999 })).exitCode, 0);
    assert.equal((await run(mk(fake({ ownSettings: { 'index.refresh_interval': '1s' } }), 'settle_meter_own'), { pollMs: 30000 })).exitCode, 0);
    // an idle setting that is missing or not a duration is refused
    for (const defaults of [{ 'index.refresh_interval': '1s' }, { 'index.refresh_interval': '1s', 'index.search.idle.after': '30' }]) {
      const s = fake({ defaults });
      assert.match((await run(mk(s, 'settle_meter_noidle'))).reason, /^refused: the index's search\.idle\.after could not be read as a duration/);
      assert.equal(count(s, /\/_doc\//), 0);
    }
    const s = fake();
    const out = [];
    const code = await main(['--target', target, '--n', '1', '--poll-ms', '30000'], { env: { [key]: URI }, log: (m) => out.push(m), err: (m) => out.push(m), fetchImpl: s.fetch });
    assert.equal(code, 1);
    assert.match(out.join('\n'), /verdict: ERROR: refused: --poll-ms 30000 is at or above the index's search\.idle\.after \(30000 ms\)/);
    assert.equal(count(s, /\/_doc\//), 0);
    assert.deepEqual(leaks(out.join('\n')), []);
  });

  test(`${target}: a gap between two searches that reaches search.idle.after stops the run`, async () => {
    let clock = 0;
    const s = fake({ visibleAfterSearches: 1, routes: (c) => { if (c.path.endsWith('/_search')) clock += 31000; } });
    const r = await run(mk(s, 'settle_meter_gap', { now: () => clock }), { n: 1 });
    assert.equal(r.verdict, 'ERROR');
    assert.match(r.reason, /31000 ms passed since the previous search of this run.*at or above search\.idle\.after \(30000 ms\)/);
    assert.equal(count(s, /\/_search$/), 1);
  });

  test(`${target}: the receipt reports the effective refresh settings and labels one not set by this tool`, async () => {
    const r = await run(mk(fake({ ownSettings: { 'index.refresh_interval': '5s' } }), 'settle_meter_tpl'), { n: 1 });
    assert.equal(r.details.refreshInterval, '5s (set on the index, not by this tool: an index template or another client)');
    assert.equal(r.details.searchIdleAfter, '30s (default)');
    assert.match(renderText(r), /index refresh \(effective settings, read back from the index\): refresh_interval 5s \(set on the index, not by this tool/);
  });

  test(`${target}: a delete whose outcome is unknown says so and keeps the run ERROR`, async () => {
    const abortable = (c) => new Promise((_, rej) => c.init.signal.addEventListener('abort', () => rej(c.init.signal.reason)));
    for (const [why, answer, opts] of [
      ['not acknowledged', () => reply(200, '{"acknowledged":false}')],
      ['5xx', () => reply(503, '{"error":{"type":"process_cluster_event_timeout_exception"}}')],
      ['408', () => reply(408, '{}')],
      ['transport', () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`read ECONNRESET ${HOST}`), { code: 'ECONNRESET' }) }); }],
      ['client timeout', abortable, { teardownTimeoutMs: 20 }],
    ]) {
      const r = await run(mk(fake({ routes: (c) => (c.method === 'DELETE' ? answer(c) : undefined) }), 'settle_meter_unk', opts));
      assert.equal(r.exitCode, 1, why);
      assert.deepEqual(r.scratch, { index: 'settle_meter_unk', deletion: 'not confirmed' }, why);
      assert.match(r.teardownError, /^delete outcome not confirmed: check whether index settle_meter_unk still exists/);
      const text = renderText(r);
      assert.match(text, /scratch delete outcome not confirmed: check whether index settle_meter_unk still exists/);
      assert.doesNotMatch(text, /left in place|connection may still be open/, why);
      assert.deepEqual(leaks(text + JSON.stringify(r)), []);
    }
    // the meter's own teardown deadline fires first: still unknown, never "left in place"
    const h = await run(mk(fake({ routes: (c) => (c.method === 'DELETE' ? abortable(c) : undefined) }), 'settle_meter_late', { teardownTimeoutMs: 5000 }), { teardownTimeoutMs: 20 });
    assert.deepEqual(h.scratch, { index: 'settle_meter_late', deletion: 'not confirmed' });
    // a definite refusal deleted nothing: left in place
    const n = await run(mk(fake({ routes: (c) => (c.method === 'DELETE' ? reply(403, '{"error":{"type":"security_exception"}}') : undefined) }), 'settle_meter_kept'));
    assert.deepEqual(n.scratch, { index: 'settle_meter_kept' });
    assert.match(renderText(n), /scratch left in place \(remove it when done\): index settle_meter_kept/);
  });
}

test('elasticsearch: --dims is checked against the server version before the create (1024 before 8.8, 2048 before 8.11)', async () => {
  const es = (s, dims) => run(elasticsearchAdapter({ uri: URI, dims, index: 'settle_meter_dims', fetchImpl: s.fetch }), { n: 1, dims });
  for (const [version, dims, ok] of [
    ['8.7.1', 1024, true], ['8.7.1', 1025, false], ['8.4.0', 2048, false],
    ['8.8.0', 2048, true], ['8.10.4', 2049, false], ['8.11.0', 4096, true], ['9.0.0', 4096, true],
  ]) {
    const s = fakeSearchServer({ version });
    const r = await es(s, dims);
    if (ok) { assert.equal(r.exitCode, 0, `${version} ${dims}: ${r.reason}`); continue; }
    assert.match(r.reason, /^refused: Elasticsearch \d+\.\d+ indexes dense_vector with at most (1024|2048) dims .*Nothing was created\.$/);
    assert.deepEqual(s.calls.map((c) => c.method), ['GET'], `${version} ${dims}`);
    assert.equal(r.scratch, undefined);
  }
  // a version number that does not parse: above 1024 is refused, up to 1024 runs
  const odd = () => fakeSearchServer({ routes: (c) => (c.path === '/' ? reply(200, '{"version":{"number":"main"}}') : undefined) });
  assert.match((await es(odd(), 1025)).reason, /^refused: --dims 1025 is above 1024 and the server's version number could not be read/);
  assert.equal((await es(odd(), 1024)).exitCode, 0);
  // OpenSearch has no version-dependent cap here
  const os = fakeSearchServer({ distribution: 'opensearch', version: '2.11.0' });
  assert.equal((await run(opensearchAdapter({ uri: URI, dims: 4096, index: 'settle_meter_os', fetchImpl: os.fetch }), { n: 1, dims: 4096 })).exitCode, 0);
});
