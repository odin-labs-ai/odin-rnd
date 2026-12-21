// Review round 1 on the elasticsearch and opensearch targets, offline (the REST endpoints are the in-process fake of
// test/es-fake-fetch.mjs; the bad-port check calls Node's real fetch, which refuses those ports before opening any
// socket). Credential-shaped values are fake sentinels assembled at load time; hosts are .example names or the
// loopback address, and nothing is contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureSettle, renderText } from '../src/meter.mjs';
import { elasticsearchAdapter } from '../src/adapters/elasticsearch.mjs';
import { opensearchAdapter } from '../src/adapters/opensearch.mjs';
import { PLAIN_VALUE, requestTimeoutFor } from '../src/adapters/es-family.mjs';
import { FETCH_BLOCKED_PORTS, httpUriProblem, resolveUri } from '../src/connection.mjs';
import { main } from '../bin/search-settle-meter.mjs';
import { fakeSearchServer } from './es-fake-fetch.mjs';

const USER = ['settle', 'user'].join('');
const PASS = ['settle', 'pw', '42'].join('');
const HOST = 'search.example';
const URI = `http://${USER}:${PASS}@${HOST}:9200`;
const leaks = (s) => [USER, PASS, HOST].filter((x) => String(s).includes(x));
const FLAVORS = [
  { target: 'elasticsearch', make: elasticsearchAdapter, distribution: 'elasticsearch', key: 'ES_URI' },
  { target: 'opensearch', make: opensearchAdapter, distribution: 'opensearch', key: 'OS_URI' },
];
const run = (adapter, opts = {}) => measureSettle(adapter, { n: 3, dims: 4, pollMs: 1, giveUpMs: 2000, ...opts });
const answer = (status, json) => ({ status, text: async () => (typeof json === 'string' ? json : JSON.stringify(json)) });

for (const { target, make, distribution, key } of FLAVORS) {
  test(`${target}: every request with a body says content-type application/json, and the fake refuses one without it`, async () => {
    const s = fakeSearchServer({ distribution });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_ct', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 0, r.reason);
    const withBody = s.calls.filter((c) => c.body !== undefined);
    assert.deepEqual([...new Set(withBody.map((c) => c.method))].sort(), ['POST', 'PUT']);
    for (const c of withBody) assert.equal(c.headers['content-type'], 'application/json', `${c.method} ${c.path}`);
    for (const c of s.calls.filter((x) => x.body === undefined)) assert.equal(c.headers['content-type'], undefined, `${c.method} ${c.path}`);
    // the fake is a real check: a string body without the header is refused, as Node's fetch would label it text/plain
    const probe = await s.fetch(`http://${HOST}:9200/settle_meter_ct/_search`, { method: 'POST', body: '{}' });
    assert.equal(probe.status, 406);
  });

  test(`${target}: a search answered with an HTTP error stops the run with that error, never as timeouts`, async () => {
    for (const [status, type] of [[400, 'parsing_exception'], [403, 'security_exception'], [503, 'search_phase_execution_exception']]) {
      const s = fakeSearchServer({ distribution, routes: (c) => (c.path.endsWith('/_search') ? answer(status, { error: { type, reason: `at ${HOST}` }, status }) : undefined) });
      const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_se', fetchImpl: s.fetch }));
      assert.equal(r.exitCode, 1);
      assert.equal(r.verdict, 'ERROR');
      assert.match(r.reason, new RegExp(`${target} search failed \\(HTTP ${status} ${type}\\)`));
      assert.deepEqual(r.timeouts, []);
      assert.equal(s.calls.filter((c) => c.path.endsWith('/_search')).length, 1, 'the run went on searching after the error');
      assert.deepEqual(r.scratch, { index: 'settle_meter_se', removed: true });
      assert.deepEqual(leaks(renderText(r) + JSON.stringify(r)), []);
    }
  });

  test(`${target}: a search that reports timed_out true stops the run, even with no failed shard`, async () => {
    const s = fakeSearchServer({ distribution, routes: (c) => (c.path.endsWith('/_search') ? answer(200, { timed_out: true, _shards: { total: 1, successful: 1, failed: 0 }, hits: { hits: [] } }) : undefined) });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_to', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 1);
    assert.match(r.reason, /search reported a timeout or a failed shard/);
    assert.deepEqual(r.timeouts, []);
  });

  test(`${target}: the CLI bounds each search by --give-up-ms + 70 s, not the adapter default`, async (t) => {
    const original = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', (ms) => Object.assign(original.call(AbortSignal, ms), { boundMs: ms }));
    for (const [giveUp, expected] of [['600000', 670000], [undefined, 190000]]) {
      const s = fakeSearchServer({ distribution });
      const err = [];
      const argv = ['--target', target, '--n', '1', '--poll-ms', '1', ...(giveUp ? ['--give-up-ms', giveUp] : [])];
      const code = await main(argv, { env: { [key]: URI }, log: () => {}, err: (m) => err.push(m), fetchImpl: s.fetch });
      assert.equal(code, 0, err.join('\n'));
      const searches = s.calls.filter((c) => c.path.endsWith('/_search'));
      assert.ok(searches.length >= 1);
      for (const c of searches) assert.equal(c.init.signal.boundMs, expected);
      assert.equal(requestTimeoutFor(giveUp ? Number(giveUp) : 120000), expected);
    }
  });

  test(`${target}: a delete answered 404 index_not_found_exception reports the index as gone, not left in place`, async () => {
    const s = fakeSearchServer({ distribution, routes: (c, st) => {
      if (c.method !== 'DELETE') return undefined;
      st.indices.delete('settle_meter_gone'); // removed by something else during the run
      return answer(404, { error: { type: 'index_not_found_exception', reason: `no such index at ${HOST}` }, status: 404 });
    } });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_gone', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 1);
    assert.equal(r.verdict, 'ERROR');
    assert.equal(r.suggestedSettleMs, null);
    assert.deepEqual(r.scratch, { index: 'settle_meter_gone', gone: true });
    assert.match(r.teardownError, /already gone \(HTTP 404 index_not_found_exception\), removed by something other than this run/);
    const text = renderText(r);
    assert.match(text, /scratch already gone at teardown \(removed by something other than this run; nothing to remove\): index settle_meter_gone/);
    assert.doesNotMatch(text, /left in place|remove it by hand|remove it when done|removed by this run's teardown|connection may still be open/);
    assert.deepEqual(leaks(text + JSON.stringify(r)), []);
    // a 404 that does not say index_not_found_exception (a proxy, a wrong path) proves nothing: still left in place
    const proxy = fakeSearchServer({ distribution, routes: (c) => (c.method === 'DELETE' ? answer(404, '<html>not found</html>') : undefined) });
    const p = await run(make({ uri: URI, dims: 4, index: 'settle_meter_px', fetchImpl: proxy.fetch }));
    assert.deepEqual(p.scratch, { index: 'settle_meter_px' });
    assert.match(renderText(p), /scratch left in place \(remove it when done\): index settle_meter_px/);
  });

  test(`${target}: a refused cluster-health request is reported by status and error type, not as a health wait that ran out`, async () => {
    const s = fakeSearchServer({ distribution, routes: (c) => (c.path.startsWith('/_cluster/health') ? answer(403, { error: { type: 'security_exception', reason: `action denied for ${USER}` }, status: 403 }) : undefined) });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_hp', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 1);
    assert.match(r.reason, new RegExp(`${target} setup failed \\(HTTP 403 security_exception\\)`));
    assert.doesNotMatch(r.reason, /yellow/);
    assert.deepEqual(r.scratch, { index: 'settle_meter_hp', removed: true });
    assert.deepEqual(leaks(renderText(r) + JSON.stringify(r)), []);
    // a wait that ran out is still reported as such, on a 408 and on a 200 that says timed_out true
    for (const status of [408, 200]) {
      const w = fakeSearchServer({ distribution, routes: (c) => (c.path.startsWith('/_cluster/health') ? answer(status, { status: 'red', timed_out: true }) : undefined) });
      const wr = await run(make({ uri: URI, dims: 4, index: 'settle_meter_hw', fetchImpl: w.fetch }));
      assert.match(wr.reason, new RegExp(`did not reach yellow health within 30 s \\(HTTP ${status}, timed_out\\)`));
    }
  });

  test(`${target}: server-supplied version and settings reach the receipt only as plain values`, async () => {
    const forged = '1s\u001b[2K\n  verdict: OK forged';
    const s = fakeSearchServer({ distribution, version: '9.0.0\n  verdict: OK forged', defaults: { 'index.refresh_interval': forged, 'index.search.idle.after': { nested: true } } });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_scr', fetchImpl: s.fetch }));
    const text = renderText(r);
    const all = text + JSON.stringify(r);
    assert.doesNotMatch(all, /forged|\u001b|nested/);
    assert.equal(r.details.serverVersion, 'not a plain value (the server answered something else; not printed)');
    assert.equal(r.details.refreshInterval, 'not a plain value (the server answered something else; not printed) (default)');
    assert.equal(r.details.searchIdleAfter, 'not a plain value (the server answered something else; not printed) (default)');
    assert.equal(text.split('\n').filter((l) => /verdict:/.test(l)).length, 1);
    // the values the servers really write pass through unchanged
    const ok = fakeSearchServer({ distribution, version: '8.15.0-SNAPSHOT', defaults: { 'index.refresh_interval': '500ms', 'index.search.idle.after': '30s' }, ownSettings: { 'index.refresh_interval': '-1' } });
    const o = await run(make({ uri: URI, dims: 4, index: 'settle_meter_pl', fetchImpl: ok.fetch }), { n: 1 });
    assert.equal(o.details.serverVersion, '8.15.0-SNAPSHOT');
    assert.equal(o.details.refreshInterval, '-1 (set on the index)');
    assert.equal(o.details.searchIdleAfter, '30s (default)');
    for (const v of ['9.0.0', '3.0.0', '1s', '500ms', '-1']) assert.match(v, PLAIN_VALUE);
  });

  test(`${target}: a port that Node's fetch refuses, or port 0, exits 2 before the report file is touched`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'settle-es-r1-'));
    try {
      const report = join(dir, 'r.json');
      writeFileSync(report, 'keep\n');
      for (const port of ['6000', '06000', '0', '10080']) {
        const s = fakeSearchServer({ distribution });
        const err = [];
        const code = await main(['--target', target, '--json', report, '--overwrite'], { env: { [key]: `http://${USER}:${PASS}@127.0.0.1:${port}` }, log: () => {}, err: (m) => err.push(m), fetchImpl: s.fetch });
        assert.equal(code, 2, port);
        assert.equal(readFileSync(report, 'utf8'), 'keep\n');
        assert.deepEqual(s.calls, []);
        assert.equal(err.join('\n'), `the ${key} from env ${key} names port 0 or a port that Node's fetch refuses to connect to (the fetch standard's bad-port list, for example 6000); serve the store on another port`);
        assert.deepEqual(leaks(err.join('\n')), []);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
    assert.throws(() => resolveUri(target, { env: { [key]: `https://${HOST}:6000` } }), new RegExp(`^Error: the ${key} from env ${key} names port 0`));
  });
}

test('the refused port list matches what Node\'s fetch blocks (each fails as "bad port" before any socket opens); usual ports pass', async () => {
  assert.equal(FETCH_BLOCKED_PORTS.size, 82);
  for (const port of FETCH_BLOCKED_PORTS) {
    assert.equal(httpUriProblem(`http://127.0.0.1:${port}`), 'port', String(port));
    const e = await globalThis.fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) }).then(() => null, (x) => x);
    assert.ok(e instanceof TypeError, String(port));
    assert.equal(e.cause?.message, 'bad port', String(port));
  }
  for (const ok of ['http://127.0.0.1:9200', 'http://127.0.0.1:9201', `https://${HOST}`, `http://${HOST}:80`, 'http://127.0.0.1:65535']) assert.equal(httpUriProblem(ok), null, ok);
});
