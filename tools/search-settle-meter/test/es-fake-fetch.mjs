// Shared by the elasticsearch / opensearch tests (not itself a test file): an in-process fake of the REST endpoints
// the adapter calls, behind a fetch-shaped function. No network. Every call is recorded (method, URL, headers, parsed
// body, init) so a test can assert the request shapes. Each URL is first handed to the real `Request` constructor,
// which throws on a URL carrying credentials, as Node's fetch does: a fake that accepted one would hide that bug.
//
// A request with a body but no `content-type: application/json` is answered 406, as the real servers do.
// A written document becomes searchable after `visibleAfterSearches` searches for it (0: the first search sees it),
// a stand-in for the store's refresh. `routes` overrides an answer: (call) => undefined (go on) | a response | throws.
export function fakeSearchServer({
  distribution = 'elasticsearch', version = '9.0.0', indices = [], visibleAfterSearches = 0, routes = () => undefined,
  defaults = { 'index.refresh_interval': '1s', 'index.search.idle.after': '30s' }, ownSettings = {},
  clusterSettings = { persistent: {}, transient: {}, defaults: { 'cluster.default.index.refresh_interval': '1s' } },
} = {}) {
  const calls = [];
  const state = { indices: new Set(indices), docs: new Map(), searchesFor: new Map() };
  const reply = (status, json) => ({ status, text: async () => (json === undefined ? '' : JSON.stringify(json)) });
  async function fetch(url, init = {}) {
    // Throws (TypeError) on `user:pass@` in the URL, like Node's fetch.
    new Request(url); // eslint-disable-line no-new
    const u = new URL(url);
    const call = { method: init.method ?? 'GET', url, path: u.pathname, query: u.search, headers: init.headers ?? {}, body: init.body === undefined ? undefined : JSON.parse(init.body), init };
    calls.push(call);
    // Like the real servers (Elasticsearch since 6.x, and OpenSearch): a body sent without a JSON content type (Node's
    // fetch labels a string body text/plain) is refused with 406 before anything else, so every test that sends a
    // body also proves the header.
    if (init.body !== undefined && !/^application\/json(;|$)/i.test(String(call.headers['content-type'] ?? ''))) {
      return reply(406, { error: 'Content-Type header is not supported', status: 406 });
    }
    const custom = await routes(call, state);
    if (custom !== undefined) return custom;
    const parts = u.pathname.split('/').filter(Boolean);
    if (call.method === 'GET' && parts.length === 0) {
      return reply(200, { name: 'node', version: { ...(distribution === 'opensearch' ? { distribution: 'opensearch' } : {}), number: version, lucene_version: '9.12.0' } });
    }
    if (call.method === 'PUT' && parts.length === 1) {
      if (state.indices.has(parts[0])) return reply(400, { error: { type: 'resource_already_exists_exception', reason: `index [${parts[0]}] already exists` }, status: 400 });
      state.indices.add(parts[0]);
      return reply(200, { acknowledged: true, shards_acknowledged: true, index: parts[0] });
    }
    if (call.method === 'GET' && parts[0] === '_cluster' && parts[1] === 'health') return reply(200, { status: 'green', timed_out: false });
    if (call.method === 'GET' && u.pathname === '/_cluster/settings') return reply(200, clusterSettings);
    if (call.method === 'GET' && parts[1] === '_settings') return reply(200, { [parts[0]]: { settings: { 'index.number_of_shards': '1', 'index.number_of_replicas': '0', ...ownSettings }, defaults } });
    if (call.method === 'PUT' && parts[1] === '_doc') {
      const id = Number(parts[2]);
      state.docs.set(id, call.body);
      return reply(201, { _index: parts[0], _id: parts[2], result: 'created', _shards: { total: 1, successful: 1, failed: 0 } });
    }
    if (call.method === 'POST' && parts[1] === '_search') {
      const filter = call.body?.knn?.filter ?? call.body?.query?.knn?.embedding?.filter;
      const id = filter?.term?.probe;
      const seen = (state.searchesFor.get(id) ?? 0) + 1;
      state.searchesFor.set(id, seen);
      const visible = state.docs.has(id) && seen > visibleAfterSearches;
      return reply(200, { timed_out: false, _shards: { total: 1, successful: 1, failed: 0 }, hits: { hits: visible ? [{ _id: String(id), _source: { probe: id } }] : [] } });
    }
    if (call.method === 'DELETE' && parts.length === 1) {
      if (!state.indices.has(parts[0])) return reply(404, { error: { type: 'index_not_found_exception' }, status: 404 });
      state.indices.delete(parts[0]);
      return reply(200, { acknowledged: true });
    }
    return reply(400, { error: { type: 'illegal_argument_exception' } });
  }
  return { fetch, calls, state, reply };
}
