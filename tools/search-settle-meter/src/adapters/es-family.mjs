// Elasticsearch and OpenSearch adapters, over the REST API with Node's built-in fetch (no client library, so no new
// dependency). One shared implementation; src/adapters/elasticsearch.mjs and opensearch.mjs are thin entry points.
//
// What is measured: each write is an index request with NO refresh parameter (never refresh=true or wait_for), so a
// document becomes searchable only when the index refreshes on its own schedule. The index is created without a
// refresh_interval of its own, so the store's default applies, and setup reads the effective refresh_interval and
// search.idle.after back (include_defaults) into the report: the receipt says which refresh schedule was measured.
// Both engines document that while refresh_interval is NOT set explicitly, a shard that has seen no search for
// search.idle.after (default 30s) stops refreshing in the background until the next search arrives, which then waits
// for a refresh:
//   https://www.elastic.co/docs/reference/elasticsearch/index-settings/index-modules
//   https://docs.opensearch.org/latest/install-and-configure/configuring-opensearch/index-settings/
// The meter searches every --poll-ms, so a shard of this run is not search idle while probes run.
//
// probe() runs the engine's kNN search restricted to the probe id by a term filter (never a GET by id, which reads
// the document from the translog/primary and would not measure the search path). A hit means the document was in a
// refreshed segment the search could see.
//
// Scratch: a NEW, uniquely named index with one primary shard and no replica. The create is exclusive (the server
// answers resource_already_exists_exception when the name is taken), so the report names an index only once THIS
// run's create succeeded. A create that ended without a confirmed result (a lost reply, a timeout, a 5xx) names the
// index as not confirmed, for inspection only. Unlike the atlas and pgvector adapters, teardown REMOVES the scratch
// index, and only that one: a single DELETE of the exact name this run confirmed creating (the name is validated to
// hold no wildcard or comma). An unconfirmed name is never deleted. A delete that fails or is not acknowledged makes
// the teardown fail (the meter then reports ERROR, exit 1) and the report names the index as left in place. A delete
// answered 404 index_not_found_exception means the index was already gone (removed by something other than this
// run): the report says so (`gone`, never `removed` and never left in place) and the run is still ERROR, because
// something removed the measured index during the run.
//
// Connection: the URI (src/connection.mjs httpUriProblem) is http(s)://[user:password@]host[:port] only. A user and
// password are sent as a basic Authorization header and never put in a request URL. Redirects are refused
// (redirect: 'error'), so the header is never replayed to another origin. https needs a certificate Node trusts (its
// bundled roots, or a CA file named by NODE_EXTRA_CA_CERTS); there is no option to switch verification off.
// Every request carries an AbortSignal.timeout. An error is reported by HTTP status and the server's error.type
// token, or by the transport error's class and code, never by a message: either can quote the host or the user.
// The three server-supplied values that reach the receipt (version.number, refresh_interval, search.idle.after) are
// screened the same way (PLAIN_VALUE): anything else is replaced by a fixed label, so a wrong endpoint or a hostile
// proxy cannot put an escape sequence or a forged line into a printed or published receipt.
import { Buffer } from 'node:buffer';
import { MeterError, driverFailure } from '../errors.mjs';
import { httpUriProblem } from '../connection.mjs';

// Node's timers (and so AbortSignal.timeout) replace a delay above this with 1 ms.
const TIMER_MAX = 2147483647;
const ERROR_TYPE = /^[a-z_]{1,80}$/;
// A version number or a duration setting as the servers write them (9.0.0, 8.15.0-SNAPSHOT, 1s, 500ms, -1).
export const PLAIN_VALUE = /^[0-9A-Za-z._-]{1,40}$/;
const NOT_PLAIN = 'not a plain value (the server answered something else; not printed)';
const plain = (v) => (typeof v === 'string' && PLAIN_VALUE.test(v) ? v : null);
// Lower case, starting with a letter or digit, no wildcard, comma or other character with meaning in an index path.
export const INDEX_NAME = /^[a-z0-9][a-z0-9_]{0,99}$/;

// The client-side bound of one search request: above the longest the meter waits for a search (--give-up-ms plus its
// 10 s grace), so the request is cut only after the meter stopped waiting for it. The same sizing as the pgvector
// statement_timeout (src/adapters/pgvector.mjs statementTimeoutFor).
export const requestTimeoutFor = (giveUpMs) => Math.min(TIMER_MAX, Math.max(30_000, Math.ceil(giveUpMs) + 10_000) + 60_000);

// Documented dimension limits (primary docs, read 2026-12-21):
// Elasticsearch dense_vector `dims`: "Can't exceed 4096."
//   https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/dense-vector
// OpenSearch knn_vector `dimension`: "Valid values are in the [1, 16,000] range", and the engine comparison table
// lists 16,000 for Lucene/HNSW:
//   https://docs.opensearch.org/latest/mappings/supported-field-types/knn-vector/
//   https://docs.opensearch.org/latest/mappings/supported-field-types/knn-methods-engines/
export const FLAVORS = {
  elasticsearch: {
    label: 'Elasticsearch',
    maxDims: 4096,
    limitText: 'the most Elasticsearch documents for dense_vector dims',
    // index_options is pinned to plain hnsw: the default varies by version and licence (int8_hnsw, bbq_hnsw,
    // bbq_disk, some with a dims floor), so a pinned type keeps the receipt comparable across the supported versions.
    // Lowest supported version: 8.4, the first whose _search takes the knn option with a filter (8.0 to 8.3 had only
    // the _knn_search endpoint); dims above 2048 need 8.11 (the 8.10 dense_vector page says "Can't exceed 2048", the
    // 8.11 page 4096). An older server refuses the create or the search, which stops the run with that HTTP error.
    // m and ef_construction are sent at their documented defaults (16, 100): up to at least 8.11 the docs mark both
    // Required whenever index_options is given ("all of its properties must be defined" on the 8.4 page).
    //   https://www.elastic.co/guide/en/elasticsearch/reference/8.4/knn-search.html
    //   https://www.elastic.co/guide/en/elasticsearch/reference/8.11/dense-vector.html
    vectorIndex: 'dense_vector, index true, similarity cosine, index_options hnsw (m 16, ef_construction 100); search: the knn search option, k 1, num_candidates 10, term filter on the probe id',
    createBody: (dims) => ({
      settings: { number_of_shards: 1, number_of_replicas: 0 },
      mappings: { properties: {
        probe: { type: 'integer' },
        embedding: { type: 'dense_vector', dims, index: true, similarity: 'cosine', index_options: { type: 'hnsw', m: 16, ef_construction: 100 } },
      } },
    }),
    searchBody: (id, vector) => ({
      size: 1,
      _source: ['probe'],
      knn: { field: 'embedding', query_vector: vector, k: 1, num_candidates: 10, filter: { term: { probe: id } } },
    }),
    // The root endpoint of OpenSearch carries version.distribution "opensearch"; Elasticsearch carries none. Both
    // carry version.number, so a 200 JSON answer from some other service is not taken for a search server.
    isServer: (v) => typeof v?.number === 'string' && v.distribution === undefined,
    wrongServer: 'refused: the server is not Elasticsearch (its root endpoint names another distribution, or no version number); use --target opensearch for OpenSearch. Nothing was created.',
  },
  opensearch: {
    label: 'OpenSearch',
    maxDims: 16000,
    limitText: 'the most OpenSearch documents for knn_vector dimension',
    // Engine: lucene (HNSW, cosinesimil). It is the engine Elasticsearch's dense_vector also builds on, it supports a
    // filter inside the knn query, and its graphs live in the Lucene segments that a refresh opens.
    vectorIndex: 'knn_vector, index.knn true, method hnsw, engine lucene, space_type cosinesimil; search: knn query, k 1, term filter on the probe id',
    createBody: (dims) => ({
      settings: { index: { knn: true, number_of_shards: 1, number_of_replicas: 0 } },
      mappings: { properties: {
        probe: { type: 'integer' },
        embedding: { type: 'knn_vector', dimension: dims, method: { name: 'hnsw', engine: 'lucene', space_type: 'cosinesimil' } },
      } },
    }),
    searchBody: (id, vector) => ({
      size: 1,
      _source: ['probe'],
      query: { knn: { embedding: { vector, k: 1, filter: { term: { probe: id } } } } },
    }),
    isServer: (v) => typeof v?.number === 'string' && v.distribution === 'opensearch',
    wrongServer: 'refused: the server is not OpenSearch (its root endpoint does not name the opensearch distribution and a version number); use --target elasticsearch for Elasticsearch. Nothing was created.',
  },
};

// null when `dims` is usable for `target`, else the refusal; the constructor and the CLI's --help path both use it.
export function dimsProblemFor(target, dims) {
  const f = FLAVORS[target];
  return Number.isInteger(dims) && dims >= 1 && dims <= f.maxDims ? null : `--dims for ${target} must be an integer from 1 to ${f.maxDims} (${f.limitText})`;
}

// Origin and Authorization header from a URI that passed httpUriProblem. The credentials leave the URL here.
function splitUri(target, uri) {
  if (httpUriProblem(uri) !== null) throw new Error(`refused: the ${target} connection string is not http(s)://[user:password@]host[:port]`);
  const u = new URL(String(uri));
  const user = decodeURIComponent(u.username);
  const pass = decodeURIComponent(u.password);
  const headers = { accept: 'application/json' };
  if (user !== '' || pass !== '') headers.authorization = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
  return { base: `${u.protocol}//${u.host}`, headers };
}

// A non-2xx answer: the status and the server's error.type (a constant token such as security_exception), never its
// reason text, which can quote names from the request.
function httpFailure(target, step, status, json) {
  const type = json?.error?.type;
  const shown = typeof type === 'string' && ERROR_TYPE.test(type) ? ` ${type}` : '';
  return new MeterError(`${target} ${step} failed (HTTP ${status}${shown}); the server's message is not printed`);
}
// A fetch that threw: class and code of the error and of its cause (undici puts ECONNREFUSED etc. on cause).
function transportFailure(target, step, e) {
  return driverFailure(target, step, { name: e?.name, code: e?.cause?.code ?? e?.code });
}

export function esFamilyAdapter(target, {
  uri, dims, index = `settle_meter_${Date.now().toString(36)}_${Math.floor(Math.random() * 36 ** 4).toString(36)}`,
  fetchImpl = globalThis.fetch, setupStepTimeoutMs = 30_000, writeTimeoutMs = 30_000,
  searchTimeoutMs = requestTimeoutFor(120_000), teardownTimeoutMs = 8_000,
} = {}) {
  const f = FLAVORS[target];
  if (!f) throw new Error('unknown target (known: elasticsearch, opensearch)');
  if (!INDEX_NAME.test(index)) throw new Error('scratch index name must be lower-case [a-z0-9_], starting with a letter or digit');
  if (dimsProblemFor(target, dims)) throw new Error(dimsProblemFor(target, dims));
  if (typeof fetchImpl !== 'function') throw new Error('this Node has no built-in fetch; the elasticsearch and opensearch targets need Node 22');
  let conn = null;
  let created = null; // null | { index, creation: 'not confirmed' } | { index } | { index, removed: true } | { index, gone: true }

  async function call(step, method, path, body, timeoutMs) {
    const headers = body === undefined ? conn.headers : { ...conn.headers, 'content-type': 'application/json' };
    let res;
    let text;
    try {
      res = await fetchImpl(conn.base + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.timeout(Math.min(TIMER_MAX, Math.max(1, timeoutMs))),
      });
      text = await res.text();
    } catch (e) { throw transportFailure(target, step, e); }
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, json };
  }

  // Parses the URI into an origin and a header; no I/O. The CLI calls it before claiming the report file.
  function init() {
    if (!conn) conn = splitUri(target, uri);
  }

  // Screened before the suffix is added: a value that is not plain is reported by a fixed label, never printed.
  function setting(entry, key) {
    const own = entry?.settings?.[key];
    if (own !== undefined) return `${plain(own) ?? NOT_PLAIN} (set on the index)`;
    const dflt = entry?.defaults?.[key];
    return dflt !== undefined ? `${plain(dflt) ?? NOT_PLAIN} (default)` : 'not reported by the server';
  }

  return {
    name: target,
    teardownAlways: true, // a setup that failed after the create still removes the index this run created
    get createdScratch() { return created; },
    init,
    async setup() {
      init();
      const root = await call('setup', 'GET', '/', undefined, setupStepTimeoutMs);
      if (root.status !== 200) throw httpFailure(target, 'setup', root.status, root.json);
      const version = root.json?.version;
      if (!f.isServer(version)) throw new MeterError(f.wrongServer);
      // Named before the create is sent: a create the server carried out but whose reply was lost still leaves the
      // name in the report, as not confirmed (inspection only, never deleted).
      created = { index, creation: 'not confirmed' };
      const t0 = Date.now();
      const c = await call('setup', 'PUT', `/${index}`, f.createBody(dims), setupStepTimeoutMs);
      if (c.status === 200) {
        created = { index };
      } else {
        // A definite refusal (4xx other than 408) created nothing; anything else (5xx, 408) leaves the outcome unknown.
        if (c.status >= 400 && c.status < 500 && c.status !== 408) created = null;
        if (c.json?.error?.type === 'resource_already_exists_exception') {
          throw new MeterError(`index ${index} already exists (another client or run created it); the meter only writes into a new scratch index`);
        }
        throw httpFailure(target, 'setup', c.status, c.json);
      }
      const health = await call('setup', 'GET', `/_cluster/health/${index}?wait_for_status=yellow&timeout=30s`, undefined, setupStepTimeoutMs + 5_000);
      // The server answers a wait that ran out with timed_out: true (HTTP 408). Any other non-200 answer (a 403
      // security_exception for a user without the cluster monitor privilege, a 5xx) was not a wait at all, and is
      // reported like every other step: status and error.type. A 200 that does not say timed_out: false is not
      // taken as healthy either.
      const waitedOut = (health.status === 200 || health.status === 408) && health.json?.timed_out === true;
      if (health.status !== 200 && !waitedOut) throw httpFailure(target, 'setup', health.status, health.json);
      if (health.json?.timed_out !== false) {
        throw new MeterError(`the scratch index ${index} did not reach yellow health within 30 s (HTTP ${health.status}${waitedOut ? ', timed_out' : ', the answer does not say timed_out false'})`);
      }
      const indexReadyMs = Date.now() - t0;
      const s = await call('setup', 'GET', `/${index}/_settings?include_defaults=true&flat_settings=true`, undefined, setupStepTimeoutMs);
      if (s.status !== 200) throw httpFailure(target, 'setup', s.status, s.json);
      const entry = s.json?.[index];
      return {
        indexReadyMs,
        details: {
          distribution: f.label,
          serverVersion: plain(version.number) ?? NOT_PLAIN,
          scratchIndex: index,
          shards: 1,
          replicas: 0,
          vectorIndex: f.vectorIndex,
          refreshInterval: setting(entry, 'index.refresh_interval'),
          searchIdleAfter: setting(entry, 'index.search.idle.after'),
          writeRefresh: 'none: writes carry no refresh parameter, so the index refreshes on its own schedule',
        },
      };
    },
    async write(id, vector) {
      if (!Number.isSafeInteger(id) || id < 0) throw new MeterError('probe id must be a non-negative integer');
      // op_type=create: an id that exists is refused rather than overwritten. No refresh parameter (see the header).
      const r = await call('write', 'PUT', `/${index}/_doc/${id}?op_type=create`, { probe: id, embedding: vector }, writeTimeoutMs);
      if (r.status !== 201) throw httpFailure(target, 'write', r.status, r.json);
      if (r.json?.result !== 'created' || (r.json?._shards?.failed ?? 0) !== 0) {
        throw new MeterError(`${target} write: the server did not confirm the document as created on every shard copy; the meter times lag from that confirmation`);
      }
    },
    async probe(id, vector) {
      const r = await call('search', 'POST', `/${index}/_search`, f.searchBody(id, vector), searchTimeoutMs);
      if (r.status !== 200) throw httpFailure(target, 'search', r.status, r.json);
      // A search that skipped a shard or timed out cannot tell "not yet refreshed" from "not searched".
      if (r.json?.timed_out === true || (r.json?._shards?.failed ?? 0) !== 0) {
        throw new MeterError(`${target} search reported a timeout or a failed shard, so a miss would not mean the write was not yet searchable`);
      }
      const hits = r.json?.hits?.hits;
      return Array.isArray(hits) && hits.length === 1 && hits[0]?._source?.probe === id;
    },
    async teardown() {
      // Only an index whose create THIS run confirmed, by its exact name; an unconfirmed one is never deleted.
      if (!created || created.creation !== undefined || created.removed || created.gone) return;
      let r;
      try {
        r = await call('teardown', 'DELETE', `/${index}`, undefined, teardownTimeoutMs);
      } catch (e) {
        // `call` already reduced a transport error to a MeterError naming its class and code only.
        const why = String(e?.message ?? '').replace(/; the driver's message.*$/, '');
        throw new MeterError(`could not remove the scratch index ${index} (${why}); remove it by hand`);
      }
      if (r.status === 404 && r.json?.error?.type === 'index_not_found_exception') {
        // The server says the index does not exist: not left in place, and not removed by this run either. If the
        // name has since been taken again, that index is not this run's, so the receipt never points at it.
        created = { index, gone: true };
        throw new MeterError(`could not remove the scratch index ${index}: it was already gone (HTTP 404 index_not_found_exception), removed by something other than this run during the run, so the samples may not describe one index; nothing of this run is left to remove`);
      }
      if (r.status !== 200 || r.json?.acknowledged !== true) {
        const type = r.json?.error?.type;
        const shown = typeof type === 'string' && ERROR_TYPE.test(type) ? ` ${type}` : '';
        throw new MeterError(`could not remove the scratch index ${index} (HTTP ${r.status}${shown}${r.status === 200 ? ', not acknowledged' : ''}); remove it by hand`);
      }
      created = { index, removed: true };
    },
  };
}
