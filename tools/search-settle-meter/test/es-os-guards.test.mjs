// The elasticsearch and opensearch targets, offline (fake fetch, test/es-fake-fetch.mjs): the OpenSearch cluster
// default for refresh_interval, a create answered 200 without a confirmation, and guards that no other test covers
// (a timed-out search, screening of server values and error types, the blocked ports, an index already gone at
// teardown, the search timeout passed on by the CLI, and the clock of the search-idle check).
import test from 'node:test';
import assert from 'node:assert/strict';
import { measureSettle, renderText } from '../src/meter.mjs';
import { elasticsearchAdapter } from '../src/adapters/elasticsearch.mjs';
import { opensearchAdapter } from '../src/adapters/opensearch.mjs';
import { httpUriProblem, resolveUri } from '../src/connection.mjs';
import { main } from '../bin/search-settle-meter.mjs';
import { fakeSearchServer } from './es-fake-fetch.mjs';

const URI = 'http://search.example:9200';
const KEY = 'cluster.default.index.refresh_interval';
const FORGED = '1s\n  verdict: OK: forged \u001b[2J';
const NOT_PLAIN = 'not a plain value (the server answered something else; not printed)';
const run = (adapter, opts = {}) => measureSettle(adapter, { n: 1, dims: 4, pollMs: 1, giveUpMs: 2000, ...opts });
const reply = (status, json) => ({ status, text: async () => (typeof json === 'string' ? json : JSON.stringify(json)) });
const clusterCalls = (s) => s.calls.filter((c) => c.path === '/_cluster/settings');
const deletes = (s) => s.calls.filter((c) => c.method === 'DELETE');

test('opensearch: an index that sets no refresh_interval is reported with the cluster setting that applies: transient, then persistent, then defaults', async () => {
  for (const [clusterSettings, value, from, effective] of [
    [{ transient: { [KEY]: '7s' }, persistent: { [KEY]: '10s' }, defaults: {} }, '7s', 'transient cluster setting', true],
    [{ transient: {}, persistent: { [KEY]: '10s' }, defaults: {} }, '10s', 'persistent cluster setting', true],
    [{ transient: {}, persistent: {}, defaults: { [KEY]: '3s' } }, '3s', 'the built-in default or the configuration of the node that answered', false],
  ]) {
    const s = fakeSearchServer({ distribution: 'opensearch', clusterSettings });
    const r = await run(opensearchAdapter({ uri: URI, dims: 4, index: 'settle_meter_cl', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 0, r.reason);
    assert.equal(r.details.refreshInterval, `${value} (${KEY}, ${from}; the index sets none)`);
    assert.ok(renderText(r).includes(`index refresh (${effective ? 'effective settings, ' : ''}read back from the index and the cluster): refresh_interval ${value} (`), renderText(r));
    assert.deepEqual(clusterCalls(s).map((c) => [c.method, c.query]), [['GET', '?include_defaults=true&flat_settings=true']]);
  }
});

test('opensearch: a cluster default that cannot be read is reported as not checked, nothing is called effective, and the run goes on', async () => {
  for (const [answer, why] of [
    [() => reply(403, { error: { type: 'security_exception' } }), 'HTTP 403'],
    [() => { throw new TypeError('fetch failed'); }, 'the request failed'],
    [() => reply(200, 'not json'), 'the answer has no transient settings'],
    [() => reply(200, { transient: {}, defaults: { [KEY]: '1s' } }), 'the answer has no persistent settings'],
    [() => reply(200, { transient: {}, persistent: {} }), 'the answer has no defaults settings'],
    [() => reply(200, { transient: {}, persistent: {}, defaults: {} }), 'the server does not report it'],
    [() => reply(200, { transient: { [KEY]: FORGED }, persistent: {}, defaults: {} }), NOT_PLAIN],
  ]) {
    const s = fakeSearchServer({ distribution: 'opensearch', routes: (c) => (c.path === '/_cluster/settings' ? answer() : undefined) });
    const r = await run(opensearchAdapter({ uri: URI, dims: 4, index: 'settle_meter_nc', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 0, r.reason);
    assert.equal(r.details.refreshInterval, `1s (default); the cluster default (${KEY}) was not checked: ${why}, so another interval may apply`);
    assert.match(renderText(r), /index refresh \(read back from the index only\): refresh_interval 1s \(default\); the cluster default/);
    assert.doesNotMatch(renderText(r) + JSON.stringify(r), /effective|forged/);
  }
});

test('the cluster setting is not read when the index sets refresh_interval, nor on elasticsearch; it does not switch the search-idle check off', async () => {
  const own = fakeSearchServer({ distribution: 'opensearch', ownSettings: { 'index.refresh_interval': '5s' }, clusterSettings: { transient: { [KEY]: '9s' }, persistent: {}, defaults: {} } });
  const o = await run(opensearchAdapter({ uri: URI, dims: 4, index: 'settle_meter_own', fetchImpl: own.fetch }));
  assert.match(o.details.refreshInterval, /^5s \(set on the index/);
  assert.match(renderText(o), /index refresh \(effective settings, read back from the index\): refresh_interval 5s/);
  assert.equal(clusterCalls(own).length, 0);
  const es = fakeSearchServer();
  const e = await run(elasticsearchAdapter({ uri: URI, dims: 4, index: 'settle_meter_es', fetchImpl: es.fetch }));
  assert.match(renderText(e), /index refresh \(effective settings, read back from the index\): refresh_interval 1s \(default\), /);
  assert.equal(clusterCalls(es).length, 0);
  const idle = fakeSearchServer({ distribution: 'opensearch', clusterSettings: { transient: { [KEY]: '9s' }, persistent: {}, defaults: {} } });
  const i = await run(opensearchAdapter({ uri: URI, dims: 4, index: 'settle_meter_id', fetchImpl: idle.fetch }), { pollMs: 15000 });
  assert.match(i.reason, /^refused: --poll-ms 15000 is at or above half/);
});

test('every port Node\'s fetch refuses, and port 0, is refused in the URI; ordinary ports are not', async () => {
  // Written out here, not imported, so that a port dropped from the list in src/connection.mjs is noticed.
  const ports = `1 7 9 11 13 15 17 19 20 21 22 23 25 37 42 43 53 69 77 79 87 95 101 102 103 104 109 110 111 113 115 117 119
    123 135 137 139 143 161 179 389 427 465 512 513 514 515 526 530 531 532 540 548 554 556 563 587 601 636 989 990 993 995
    1719 1720 1723 2049 3659 4045 4190 5060 5061 6000 6566 6665 6666 6667 6668 6669 6679 6697 10080`.split(/\s+/);
  for (const p of ports) {
    assert.equal(httpUriProblem(`http://search.example:${p}`), 'port', p);
    // Node's own fetch agrees; it refuses these before it opens any connection
    await assert.rejects(fetch(`http://127.0.0.1:${p}/`), (e) => e.cause?.message === 'bad port', p);
  }
  assert.equal(httpUriProblem('http://search.example:0'), 'port');
  for (const p of [80, 443, 8080, 9200, 9201]) assert.equal(httpUriProblem(`https://search.example:${p}`), null, String(p));
  assert.throws(() => resolveUri('elasticsearch', { env: { ES_URI: 'http://search.example:6000' } }), /names port 0 or a port that Node's fetch refuses/);
});

for (const [target, make, key] of [['elasticsearch', elasticsearchAdapter, 'ES_URI'], ['opensearch', opensearchAdapter, 'OS_URI']]) {
  const fake = (o = {}) => fakeSearchServer({ distribution: target, ...o });
  const mk = (s, index, o = {}) => make({ uri: URI, dims: 4, index, fetchImpl: s.fetch, ...o });

  test(`${target}: a create answered 200 without acknowledged true and this index's name is not confirmed, and the index is never deleted`, async () => {
    const index = 'settle_meter_ack';
    for (const body of [{ acknowledged: false, index }, { index }, { acknowledged: 'true', index }, { acknowledged: true }, { acknowledged: true, index: 'other_index' }, {}, '', 'not json']) {
      const s = fake({ routes: (c) => (c.method === 'PUT' && c.path === `/${index}` ? reply(200, body) : undefined) });
      const r = await run(mk(s, index));
      assert.equal(r.verdict, 'ERROR', JSON.stringify(body));
      assert.match(r.reason, /create was answered HTTP 200 without acknowledged true and the name settle_meter_ack, so its outcome is unknown/);
      assert.deepEqual(r.scratch, { index, creation: 'not confirmed' });
      assert.deepEqual(deletes(s), []);
      assert.equal(s.calls.at(-1).method, 'PUT', 'the run went on after an unconfirmed create');
    }
  });

  test(`${target}: a search that reports timed_out true stops the run, with or without a hit, and is never counted`, async () => {
    for (const hits of [[], [{ _source: { probe: 0 } }]]) {
      const s = fake({ routes: (c) => (c.path.endsWith('/_search') ? reply(200, { timed_out: true, _shards: { failed: 0 }, hits: { hits } }) : undefined) });
      const r = await run(mk(s, 'settle_meter_to'), { giveUpMs: 50 });
      assert.deepEqual([r.verdict, r.latenciesMs, r.timeouts], ['ERROR', [], []]);
      assert.match(r.reason, /search reported a timeout or a failed or skipped shard/);
    }
  });

  test(`${target}: a server value that is not plain is replaced by a fixed label in the receipt`, async () => {
    const s = fake({
      version: `9.0.0-${'x'.repeat(60)}`,
      ownSettings: { 'index.refresh_interval': FORGED, 'index.search.idle.after': FORGED },
    });
    const r = await run(mk(s, 'settle_meter_plain'));
    assert.equal(r.exitCode, 0, r.reason);
    assert.equal(r.details.serverVersion, NOT_PLAIN);
    assert.ok(r.details.refreshInterval.startsWith(`${NOT_PLAIN} (set on the index`), r.details.refreshInterval);
    assert.ok(r.details.searchIdleAfter.startsWith(`${NOT_PLAIN} (set on the index`), r.details.searchIdleAfter);
    assert.doesNotMatch(renderText(r) + JSON.stringify(r), /forged|xxxx/);
  });

  test(`${target}: an error.type that is not a plain token is left out of the setup and the teardown error`, async () => {
    const bad = { error: { type: 'x_exception\n  verdict: OK: forged' } };
    const setup = await run(mk(fake({ routes: (c) => (c.path === '/' ? reply(500, bad) : undefined) }), 'settle_meter_et'));
    assert.equal(setup.reason, `${target} setup failed (HTTP 500); the server's message is not printed`);
    const down = await run(mk(fake({ routes: (c) => (c.method === 'DELETE' ? reply(403, bad) : undefined) }), 'settle_meter_et'));
    assert.equal(down.teardownError, 'could not remove the scratch index settle_meter_et (HTTP 403); remove it by hand');
  });

  test(`${target}: an index already gone at teardown is reported as gone, not as left in place, removed or unknown, and the run is ERROR`, async () => {
    const s = fake({ routes: (c, st) => { if (c.method === 'DELETE') st.indices.clear(); } });
    const r = await run(mk(s, 'settle_meter_gone'));
    assert.deepEqual(r.scratch, { index: 'settle_meter_gone', gone: true });
    assert.equal(deletes(s).length, 1);
    assert.deepEqual([r.verdict, r.exitCode, r.suggestedSettleMs], ['ERROR', 1, null]);
    assert.match(r.teardownError, /it was already gone \(HTTP 404 index_not_found_exception\)/);
    const text = renderText(r);
    assert.match(text, /scratch already gone at teardown \(removed by something other than this run; nothing to remove\): index settle_meter_gone/);
    assert.doesNotMatch(text, /left in place|by hand|not confirmed|removed by this run/);
  });

  test(`${target}: the CLI passes a search timeout sized from --give-up-ms on to the search requests`, async (t) => {
    let last = null;
    const real = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', (ms) => { last = ms; return real(ms); });
    const seen = [];
    const s = fake({ routes: (c) => { if (c.path.endsWith('/_search')) seen.push(last); } });
    const out = [];
    const code = await main(['--target', target, '--n', '1', '--give-up-ms', '200000'], { env: { [key]: URI }, log: (m) => out.push(m), err: (m) => out.push(m), fetchImpl: s.fetch });
    assert.equal(code, 0, out.join('\n'));
    assert.deepEqual(seen, [270000]); // give-up 200000 + the meter's 10000 grace + 60000
  });

  test(`${target}: the search-idle gap runs from the previous search, and from its sending, not its answer`, async () => {
    // Each search follows the last by 10 s, inside the 15 s limit, while the whole run takes longer than the limit.
    let clock = 0;
    const steady = fake({ routes: (c) => { if (c.path.includes('/_doc/')) clock += 10000; } });
    const ok = await run(mk(steady, 'settle_meter_upd', { now: () => clock }), { n: 3 });
    assert.equal(ok.exitCode, 0, ok.reason);
    // Two searches of one probe that each take 8 s: the second is answered 16 s after the first was SENT (8 s after
    // the first was answered), so it stops the run.
    clock = 0;
    const slow = fake({ visibleAfterSearches: 1, routes: (c) => { if (c.path.endsWith('/_search')) clock += 8000; } });
    const r = await run(mk(slow, 'settle_meter_sent', { now: () => clock }));
    assert.deepEqual([r.verdict, r.latenciesMs], ['ERROR', []]);
    assert.match(r.reason, /16000 ms from sending the previous search .* this search answering/);
  });
}
