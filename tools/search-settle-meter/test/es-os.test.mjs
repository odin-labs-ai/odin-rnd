// The elasticsearch and opensearch targets, offline: the REST endpoints are an in-process fake behind an injected
// fetch (test/es-fake-fetch.mjs), so no server, no container and no network. Credential-shaped values are assembled at
// load time and are fake sentinels the output must never carry; hosts are .example names that are never contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureSettle, renderText } from '../src/meter.mjs';
import { elasticsearchAdapter, dimsProblem as esDims, MAX_DIMS as ES_MAX } from '../src/adapters/elasticsearch.mjs';
import { opensearchAdapter, dimsProblem as osDims, MAX_DIMS as OS_MAX } from '../src/adapters/opensearch.mjs';
import { argvCarriesSecret, describe as describeUri, httpUriProblem, resolveUri } from '../src/connection.mjs';
import { main, parseArgs } from '../bin/search-settle-meter.mjs';
import { fakeSearchServer } from './es-fake-fetch.mjs';

const USER = ['settle', 'user'].join('');
const PASS = ['settle', 'pw', '42'].join('');
const HOST = 'search.example';
const uriWith = (scheme, auth = true, tail = ':9200') => `${scheme}://${auth ? `${[USER, PASS].join(':')}@` : ''}${HOST}${tail}`;
const URI = uriWith('http');
const leaks = (s) => [USER, PASS, HOST].filter((x) => String(s).includes(x));
const FLAVORS = [
  { target: 'elasticsearch', make: elasticsearchAdapter, distribution: 'elasticsearch' },
  { target: 'opensearch', make: opensearchAdapter, distribution: 'opensearch' },
];
// what the receipt says when nobody set an interval: Elasticsearch from the index, OpenSearch from the cluster setting
const DEFAULT_REFRESH = {
  elasticsearch: ['effective settings, read back from the index', '1s (default)'],
  opensearch: ['read back from the index and the cluster', '1s (cluster.default.index.refresh_interval, the built-in default or the configuration of the node that answered; the index sets none)'],
};
const refreshLine = (target) => `index refresh (${DEFAULT_REFRESH[target][0]}): refresh_interval ${DEFAULT_REFRESH[target][1]}, search.idle.after 30s (default); writes carry no refresh parameter`;
const run = (adapter, opts = {}) => measureSettle(adapter, { n: 3, dims: 4, pollMs: 1, giveUpMs: 2000, ...opts });

for (const { target, make, distribution } of FLAVORS) {
  test(`${target}: the create body pins the vector mapping and sets no refresh_interval`, async () => {
    const s = fakeSearchServer({ distribution });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_map', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 0, r.reason);
    const create = s.calls.find((c) => c.method === 'PUT' && c.path === '/settle_meter_map');
    assert.ok(create, 'no index create');
    assert.doesNotMatch(JSON.stringify(create.body), /refresh/, 'the create body names a refresh setting');
    const props = create.body.mappings.properties;
    assert.deepEqual(props.probe, { type: 'integer' });
    if (target === 'elasticsearch') {
      assert.deepEqual(create.body.settings, { number_of_shards: 1, number_of_replicas: 0 });
      assert.deepEqual(props.embedding, { type: 'dense_vector', dims: 4, index: true, similarity: 'cosine', index_options: { type: 'hnsw', m: 16, ef_construction: 100 } });
    } else {
      assert.deepEqual(create.body.settings, { index: { knn: true, number_of_shards: 1, number_of_replicas: 0 } });
      assert.deepEqual(props.embedding, { type: 'knn_vector', dimension: 4, method: { name: 'hnsw', engine: 'lucene', space_type: 'cosinesimil' } });
    }
  });

  test(`${target}: writes carry no refresh parameter, are exclusive creates, and the receipt names the refresh schedule`, async () => {
    const s = fakeSearchServer({ distribution, visibleAfterSearches: 2 });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_w', fetchImpl: s.fetch }), { n: 4 });
    assert.equal(r.exitCode, 0, r.reason);
    const writes = s.calls.filter((c) => c.path.includes('/_doc/'));
    assert.equal(writes.length, 4);
    for (const w of writes) {
      assert.equal(w.method, 'PUT');
      assert.equal(w.query, '?op_type=create');
      assert.doesNotMatch(w.url, /refresh/i, 'a write asked for a refresh');
      assert.doesNotMatch(JSON.stringify(w.body), /refresh/i);
    }
    // no call of the whole run asks for a refresh (no _refresh endpoint, no refresh= parameter anywhere)
    assert.deepEqual(s.calls.filter((c) => /refresh/i.test(c.url)), []);
    assert.equal(r.visibleOnFirstProbe, 0, 'the fake held each document back for two searches');
    assert.equal(r.details.refreshInterval, DEFAULT_REFRESH[target][1]);
    assert.equal(r.details.searchIdleAfter, '30s (default)');
    assert.match(r.details.writeRefresh, /no refresh parameter/);
    assert.ok(renderText(r).includes(refreshLine(target)), renderText(r));
    // an interval set on the index is reported as such, not as the default
    const own = fakeSearchServer({ distribution, ownSettings: { 'index.refresh_interval': '5s' } });
    const o = await run(make({ uri: URI, dims: 4, index: 'settle_meter_own', fetchImpl: own.fetch }), { n: 1 });
    assert.equal(o.details.refreshInterval, '5s (set on the index, not by this tool: an index template or another client)');
  });

  test(`${target}: a probe is a kNN _search filtered on the probe id, never a GET by id`, async () => {
    const s = fakeSearchServer({ distribution });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_q', fetchImpl: s.fetch }), { n: 2 });
    assert.equal(r.exitCode, 0, r.reason);
    assert.deepEqual(s.calls.filter((c) => c.method === 'GET' && c.path.includes('/_doc')), []);
    const searches = s.calls.filter((c) => c.path === '/settle_meter_q/_search');
    assert.equal(searches.length, 2);
    searches.forEach((c, i) => {
      assert.equal(c.method, 'POST');
      assert.equal(c.body.size, 1);
      if (target === 'elasticsearch') {
        assert.equal(c.body.query, undefined);
        const { query_vector: qv, ...rest } = c.body.knn;
        assert.equal(qv.length, 4);
        assert.deepEqual(rest, { field: 'embedding', k: 1, num_candidates: 10, filter: { term: { probe: i } } });
      } else {
        assert.equal(c.body.knn, undefined);
        const { vector, ...rest } = c.body.query.knn.embedding;
        assert.equal(vector.length, 4);
        assert.deepEqual(rest, { k: 1, filter: { term: { probe: i } } });
      }
    });
    // a hit counts only when the returned document's own probe field is the id searched for
    const wrong = fakeSearchServer({ distribution, routes: (c, st) => (c.path.endsWith('/_search') ? { status: 200, text: async () => JSON.stringify({ timed_out: false, _shards: { failed: 0 }, hits: { hits: [{ _source: { probe: 999 } }] } }) } : undefined) });
    const w = await run(make({ uri: URI, dims: 4, index: 'settle_meter_wrong', fetchImpl: wrong.fetch }), { n: 1, giveUpMs: 5 });
    assert.equal(w.exitCode, 1);
    assert.deepEqual(w.timeouts, [0]);
  });

  test(`${target}: teardown deletes exactly the index this run created and nothing else`, async () => {
    const s = fakeSearchServer({ distribution, indices: ['other_index', 'settle_meter_older'] });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_mine', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 0, r.reason);
    const deletes = s.calls.filter((c) => c.method === 'DELETE');
    assert.deepEqual(deletes.map((c) => c.url), [`http://${HOST}:9200/settle_meter_mine`]);
    assert.deepEqual([...s.state.indices].sort(), ['other_index', 'settle_meter_older']);
    assert.deepEqual(r.scratch, { index: 'settle_meter_mine', removed: true });
    assert.match(renderText(r), /scratch removed by this run's teardown: index settle_meter_mine/);
    assert.doesNotMatch(renderText(r), /remove it when done/);
  });

  test(`${target}: an index name that already exists is refused, never claimed and never deleted`, async () => {
    const s = fakeSearchServer({ distribution, indices: ['settle_meter_taken'] });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_taken', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 1);
    assert.match(r.reason, /index settle_meter_taken already exists/);
    assert.equal(r.scratch, undefined);
    assert.deepEqual(s.calls.filter((c) => c.method === 'DELETE'), []);
    assert.ok(s.state.indices.has('settle_meter_taken'));
  });

  test(`${target}: a create whose reply is lost names the index as not confirmed and never deletes it`, async () => {
    for (const lost of [
      () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }); },
      () => ({ status: 503, text: async () => '{"error":{"type":"unavailable"}}' }),
    ]) {
      const s = fakeSearchServer({ distribution, routes: (c) => (c.method === 'PUT' && c.path === '/settle_meter_lost' ? lost() : undefined) });
      const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_lost', fetchImpl: s.fetch }));
      assert.equal(r.exitCode, 1);
      assert.deepEqual(r.scratch, { index: 'settle_meter_lost', creation: 'not confirmed' });
      assert.deepEqual(s.calls.filter((c) => c.method === 'DELETE'), []);
      assert.match(renderText(r), /scratch NOT confirmed \(inspect it, do not remove it on the strength of this report\): index settle_meter_lost/);
    }
    // a definite refusal (4xx) created nothing: no name at all
    const s = fakeSearchServer({ distribution, routes: (c) => (c.method === 'PUT' && c.path === '/settle_meter_bad' ? { status: 400, text: async () => '{"error":{"type":"mapper_parsing_exception"}}' } : undefined) });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_bad', fetchImpl: s.fetch }));
    assert.equal(r.scratch, undefined);
    assert.match(r.reason, /\(HTTP 400 mapper_parsing_exception\)/);
  });

  test(`${target}: a teardown the server refused is exit 1 with no suggested settle, and the index is named as left in place`, async () => {
    for (const fail of [
      () => ({ status: 403, text: async () => '{"error":{"type":"security_exception","reason":"' + HOST + '"}}' }),
      () => ({ status: 429, text: async () => '{"error":{"type":"es_rejected_execution_exception"}}' }),
    ]) {
      const s = fakeSearchServer({ distribution, routes: (c) => (c.method === 'DELETE' ? fail() : undefined) });
      const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_stuck', fetchImpl: s.fetch }));
      assert.equal(r.exitCode, 1);
      assert.equal(r.verdict, 'ERROR');
      assert.equal(r.suggestedSettleMs, null);
      assert.match(r.teardownError, /could not remove the scratch index settle_meter_stuck .*remove it by hand/);
      assert.deepEqual(r.scratch, { index: 'settle_meter_stuck' });
      const text = renderText(r);
      assert.match(text, /scratch left in place \(remove it when done\): index settle_meter_stuck/);
      assert.doesNotMatch(text, /connection may still be open/, 'a REST delete leaves no connection open');
      assert.deepEqual(leaks(text + JSON.stringify(r)), []);
    }
  });

  test(`${target}: a setup that fails after the create still removes this run's index`, async () => {
    const s = fakeSearchServer({ distribution, routes: (c) => (c.path.startsWith('/_cluster/health') ? { status: 408, text: async () => '{"timed_out":true}' } : undefined) });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_h', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 1);
    assert.match(r.reason, /did not reach yellow health/);
    assert.deepEqual(s.calls.filter((c) => c.method === 'DELETE').map((c) => c.path), ['/settle_meter_h']);
    assert.deepEqual(r.scratch, { index: 'settle_meter_h', removed: true });
  });

  test(`${target}: --dims above the documented limit is refused by the adapter and by the CLI (exit 2, report untouched)`, async () => {
    const max = target === 'elasticsearch' ? ES_MAX : OS_MAX;
    assert.equal(max, target === 'elasticsearch' ? 4096 : 16000);
    const problem = target === 'elasticsearch' ? esDims : osDims;
    assert.equal(problem(max), null);
    assert.match(problem(max + 1), new RegExp(`--dims for ${target} must be an integer from 1 to ${max}`));
    assert.throws(() => make({ uri: URI, dims: max + 1, fetchImpl: fakeSearchServer().fetch }), /--dims for/);
    assert.match(parseArgs(['--help', '--target', target, '--dims', String(max + 1)]).error, /--dims for/);
    const dir = mkdtempSync(join(tmpdir(), 'settle-es-'));
    try {
      const report = join(dir, 'r.json');
      writeFileSync(report, 'keep\n');
      const s = fakeSearchServer({ distribution });
      const err = [];
      const code = await main(['--target', target, '--dims', String(max + 1), '--json', report, '--overwrite'], { env: { [target === 'elasticsearch' ? 'ES_URI' : 'OS_URI']: URI }, log: () => {}, err: (m) => err.push(m), fetchImpl: s.fetch });
      assert.equal(code, 2);
      assert.equal(readFileSync(report, 'utf8'), 'keep\n');
      assert.deepEqual(s.calls, [], 'a request was sent');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${target}: credentials leave the URL and travel as a basic Authorization header; a redirect is refused; every call has a deadline`, async () => {
    const s = fakeSearchServer({ distribution });
    const enc = `http://${encodeURIComponent(USER)}:${encodeURIComponent(`${PASS}/?#@`)}@${HOST}:9200/`;
    const r = await run(make({ uri: enc, dims: 4, index: 'settle_meter_auth', fetchImpl: s.fetch }), { n: 1 });
    assert.equal(r.exitCode, 0, r.reason);
    for (const c of s.calls) {
      assert.ok(c.url.startsWith(`http://${HOST}:9200/`), c.url);
      assert.deepEqual(leaks(c.url).filter((x) => x !== HOST), [], 'credentials in a request URL');
      assert.equal(c.headers.authorization, `Basic ${Buffer.from(`${USER}:${PASS}/?#@`).toString('base64')}`);
      assert.equal(c.init.redirect, 'error');
      assert.ok(c.init.signal instanceof AbortSignal);
    }
    // the guard is real: Node's Request refuses a URL with credentials, so the fake would have caught one
    assert.throws(() => new Request(`${URI}/`), TypeError);
    // no credentials: no header
    const anon = fakeSearchServer({ distribution });
    await run(make({ uri: `http://${HOST}:9200`, dims: 4, index: 'settle_meter_anon', fetchImpl: anon.fetch }), { n: 1 });
    assert.ok(anon.calls.every((c) => c.headers.authorization === undefined));
  });

  test(`${target}: a server of the other distribution is refused before anything is created`, async () => {
    const s = fakeSearchServer({ distribution: distribution === 'opensearch' ? 'elasticsearch' : 'opensearch' });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_x', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 1);
    assert.match(r.reason, new RegExp(`the server is not ${target === 'elasticsearch' ? 'Elasticsearch' : 'OpenSearch'}.*Nothing was created`));
    assert.deepEqual(s.calls.map((c) => c.method), ['GET']);
    assert.equal(r.scratch, undefined);
  });

  test(`${target}: a 200 JSON root answer without a version number (not a search server) is refused before the create`, async () => {
    const s = fakeSearchServer({ distribution, routes: (c) => (c.path === '/' ? { status: 200, text: async () => JSON.stringify({ status: 'ok', version: distribution === 'opensearch' ? { distribution: 'opensearch' } : {} }) } : undefined) });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_nov', fetchImpl: s.fetch }));
    assert.equal(r.exitCode, 1);
    assert.match(r.reason, /Nothing was created/);
    assert.deepEqual(s.calls.map((c) => c.method), ['GET']);
    const other = fakeSearchServer({ distribution, routes: (c) => (c.path === '/' ? { status: 200, text: async () => '{"service":"something else"}' } : undefined) });
    const o = await run(make({ uri: URI, dims: 4, index: 'settle_meter_nov2', fetchImpl: other.fetch }));
    assert.match(o.reason, /Nothing was created/);
    assert.deepEqual(other.calls.map((c) => c.method), ['GET']);
  });

  test(`${target}: an HTTP error is reported by status and error type only; a search with a failed shard stops the run`, async () => {
    const s = fakeSearchServer({ distribution, routes: (c) => (c.path === '/' ? { status: 401, text: async () => JSON.stringify({ error: { type: 'security_exception', reason: `missing authentication for user [${USER}] at ${HOST}` } }) } : undefined) });
    const r = await run(make({ uri: URI, dims: 4, index: 'settle_meter_401', fetchImpl: s.fetch }));
    assert.match(r.reason, new RegExp(`${target} setup failed \\(HTTP 401 security_exception\\)`));
    assert.deepEqual(leaks(renderText(r) + JSON.stringify(r)), []);
    const shard = fakeSearchServer({ distribution, routes: (c) => (c.path.endsWith('/_search') ? { status: 200, text: async () => '{"timed_out":false,"_shards":{"failed":1},"hits":{"hits":[]}}' } : undefined) });
    const f = await run(make({ uri: URI, dims: 4, index: 'settle_meter_shard', fetchImpl: shard.fetch }));
    assert.equal(f.exitCode, 1);
    assert.match(f.reason, /search reported a timeout or a failed or skipped shard/);
    assert.deepEqual(f.scratch, { index: 'settle_meter_shard', removed: true });
    // a shard the search skipped was not searched: that answer stops the run too, never a miss
    const skip = fakeSearchServer({ distribution, routes: (c) => (c.path.endsWith('/_search') ? { status: 200, text: async () => '{"timed_out":false,"_shards":{"skipped":1,"failed":0},"hits":{"hits":[]}}' } : undefined) });
    const k = await run(make({ uri: URI, dims: 4, index: 'settle_meter_skip', fetchImpl: skip.fetch }));
    assert.deepEqual([k.exitCode, k.timeouts], [1, []]);
    assert.match(k.reason, /search reported a timeout or a failed or skipped shard/);
    // a write the server did not confirm as created stops the run before its timer starts
    const nack = fakeSearchServer({ distribution, routes: (c) => (c.path.includes('/_doc/') ? { status: 201, text: async () => '{"result":"created","_shards":{"failed":1}}' } : undefined) });
    const n = await run(make({ uri: URI, dims: 4, index: 'settle_meter_nack', fetchImpl: nack.fetch }));
    assert.equal(n.exitCode, 1);
    assert.match(n.reason, /did not confirm the document as created/);
  });

  test(`${target}: the CLI runs end to end from a connection file and a failed teardown exits 1`, async () => {
    const key = target === 'elasticsearch' ? 'ES_URI' : 'OS_URI';
    const dir = mkdtempSync(join(tmpdir(), 'settle-es-'));
    try {
      const file = join(dir, 'conn.env');
      writeFileSync(file, `${key}=${URI}\n`);
      const out = [];
      const err = [];
      const io = { log: (m) => out.push(m), err: (m) => err.push(m) };
      const ok = fakeSearchServer({ distribution });
      assert.equal(await main(['--target', target, '--n', '3', '--poll-ms', '1', '--connection-file', file], { env: {}, ...io, fetchImpl: ok.fetch }), 0, err.join('\n'));
      const text = out.join('\n');
      assert.match(text, new RegExp(`search-settle-meter: ${target} \\(${target}\\)`));
      assert.ok(text.includes(refreshLine(target)), text);
      assert.match(text, /scratch removed by this run's teardown: index settle_meter_/);
      assert.deepEqual(leaks(text + err.join('\n')), []);
      const bad = fakeSearchServer({ distribution, routes: (c) => (c.method === 'DELETE' ? { status: 500, text: async () => '{}' } : undefined) });
      out.length = 0;
      assert.equal(await main(['--target', target, '--n', '2', '--poll-ms', '1', '--connection-file', file], { env: {}, ...io, fetchImpl: bad.fetch }), 1);
      assert.match(out.join('\n'), /verdict: ERROR: the run's teardown did not complete \(delete outcome not confirmed: check whether index settle_meter_\w+ still exists/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('argv: an http:// or https:// URI anywhere on the command line is refused (exit 2) and never echoed', async () => {
  for (const a of [URI, uriWith('https'), `--connection-file${URI}`, `--json=${uriWith('HTTPS')}`]) {
    assert.equal(argvCarriesSecret([a]), true, a);
    const err = [];
    const s = fakeSearchServer();
    const code = await main(['--target', 'elasticsearch', a], { env: {}, log: () => {}, err: (m) => err.push(m), fetchImpl: s.fetch });
    assert.equal(code, 2);
    assert.match(err.join('\n'), /refused: a connection string was passed on the command line/);
    assert.deepEqual(leaks(err.join('\n')), []);
    assert.deepEqual(s.calls, []);
  }
  assert.equal(argvCarriesSecret(['--target', 'opensearch', '--connection-file', 'os.env']), false);
});

test('URI refusals: a path, a query, a fragment, no host, a space or control character, a bad escape or the wrong scheme exit 2 with fixed text', () => {
  const bad = {
    shape: [`${URI}/idx`, `${URI}/_search`, `${URI}?x=1`, `${URI}/?`, `${URI}?`, `${URI}#`, `${URI}/#frag`, 'http://', 'http:///', `http://${USER}:${PASS}@`, `http://${HOST}:notaport`, `http://${USER}:p/w@${HOST}`],
    control: [`${URI}\t`, ` ${URI}`, `http://${HOST} :9200`, `${URI}\n`],
    userinfo: [`http://${USER}:%zz@${HOST}`, `http://u%3Ax:${PASS}@${HOST}`],
  };
  for (const [problem, uris] of Object.entries(bad)) for (const u of uris) assert.equal(httpUriProblem(u), problem, JSON.stringify(u));
  for (const ok of [URI, `${URI}/`, uriWith('https'), `http://${HOST}`, 'http://127.0.0.1:9200', `http://${USER}:${encodeURIComponent('p/?#@')}@${HOST}:9200`]) assert.equal(httpUriProblem(ok), null, ok);
  for (const [target, key] of [['elasticsearch', 'ES_URI'], ['opensearch', 'OS_URI']]) {
    const texts = [];
    for (const u of [...Object.values(bad).flat(), `postgresql://${USER}:${PASS}@${HOST}:5432/db`, `mongodb://${HOST}`, PASS]) {
      let msg = null;
      try { resolveUri(target, { env: { [key]: u } }); } catch (e) { msg = e.message; }
      assert.ok(msg, `accepted ${JSON.stringify(u)}`);
      assert.deepEqual(leaks(msg), [], msg);
      texts.push(msg);
    }
    assert.ok(texts.every((t) => t.startsWith(`the ${key} from env ${key} `)), texts.join('\n'));
    assert.deepEqual(resolveUri(target, { env: { [key]: URI } }), { uri: URI, source: `env ${key}`, fileId: null });
    // two sources, and a file without the key, follow the existing rules
    assert.throws(() => resolveUri(target, { env: { [key]: URI }, connectionFile: 'x.env', readFile: () => '' }), /two connection sources/);
    assert.throws(() => resolveUri(target, { env: {}, connectionFile: 'x.env', readFile: () => 'PG_URI=x\n' }), new RegExp(`has no ${key}= line`));
  }
});

test('describe(): an http(s) URI names its scheme and the target as kind, never the user, password or host', () => {
  for (const scheme of ['http', 'https']) {
    for (const sep of ['#', '?', '/']) {
      const u = `${scheme}://${USER}:${PASS}${sep}tail@${HOST}:9200`;
      for (const target of ['elasticsearch', 'opensearch']) {
        const d = describeUri(u, target);
        assert.deepEqual(d, { scheme, kind: target });
        assert.deepEqual(leaks(JSON.stringify(d)), []);
      }
    }
  }
  // without an http target (or with another target) an http(s) URI keeps the constant labels
  assert.deepEqual(describeUri(URI), { scheme: 'unsupported', kind: 'unsupported' });
  assert.deepEqual(describeUri(URI, 'pgvector'), { scheme: 'unsupported', kind: 'unsupported' });
  // the existing schemes keep their kinds
  assert.equal(describeUri(`postgresql://${HOST}:5432/db`).kind, 'postgres');
  assert.equal(describeUri(`mongodb://${HOST}`).kind, 'mongodb (Atlas Local or self-managed)');
});

test('CLI: the new targets are listed in the target error, and --sim-lag-ms is refused for them', () => {
  assert.equal(parseArgs(['--target', 'solr']).error, '--target must be atlas, pgvector, elasticsearch, opensearch or simulated');
  assert.equal(parseArgs(['--target', 'opensearch', '--sim-lag-ms', '1']).error, '--sim-lag-ms applies to --target simulated only');
  assert.deepEqual(parseArgs(['--target', 'elasticsearch', '--dims', '4096']).opts, { target: 'elasticsearch', dims: 4096 });
});
