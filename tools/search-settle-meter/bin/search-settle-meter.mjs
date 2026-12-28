#!/usr/bin/env node
// search-settle-meter: how long after a write is a document returned by the store's SEARCH path?
//
//   ATLAS_CONNECTION_FILE=./conn.env node bin/search-settle-meter.mjs --target atlas [--n 50] [--poll-ms 25]
//   PG_CONNECTION_FILE=./pg.env node bin/search-settle-meter.mjs --target pgvector
//   ES_CONNECTION_FILE=./es.env node bin/search-settle-meter.mjs --target elasticsearch
//   OS_CONNECTION_FILE=./os.env node bin/search-settle-meter.mjs --target opensearch
//   node bin/search-settle-meter.mjs --target simulated --sim-lag-ms 400
//
// Options (each at most once; unknown options, positional arguments, empty values and values that look like an
// option are refused with exit 2 before any file or database work):
//   --target atlas|pgvector|elasticsearch|opensearch|simulated   which adapter (required)
//   --n N                 probes, a positive integer (default 50)
//   --poll-ms MS          search poll interval, 1 to 2147483647 (default 25); elasticsearch / opensearch: must stay
//                         below half of the index's search.idle.after (default 30s) while refresh_interval is at its
//                         default, checked after the index is created and before any probe (exit 1)
//   --give-up-ms MS       per-probe timeout, 0 to 2147483647 (default 120000)
//   --dims D              vector dimensions, a positive integer (default 64; pgvector: at most 2000, the HNSW limit;
//                         atlas: at most 8192, the documented numDimensions limit; elasticsearch: at most 4096, the
//                         documented indexed dense_vector dims limit from 8.11, and 1024 before 8.8, 2048 before 8.11,
//                         checked against the server version before the create (exit 1); opensearch: at most 16000,
//                         the documented knn_vector limit)
//   --seed S              vector seed, a non-negative integer (default 1)
//   --expect-max-ms MS    gate: exit 3 when p95 lag exceeds MS
//   --connection-file F   KEY=VALUE file with ATLAS_URI=, PG_URI=, ES_URI= or OS_URI= (else the env vars, see README;
//                         set exactly one source: a URI variable together with a connection file is refused, exit 2)
//   --json FILE           also write the full report (every sample) as JSON. The file is created before the run
//                         starts and must not exist yet; it is never a connection file of the run
//   --overwrite           let --json replace an existing file (never a connection file of the run)
//   --sim-lag-ms MS       simulated target only: lag of every write
//   --help, -h            pointer to the README; exit 0 only when every other value given passes the checks,
//                         including those of an explicitly given --target
//
// Exit: 0 OK · 1 incomplete/error (including a setup or a write that did not finish in time, a search that failed
// after its give-up time, and a teardown that failed or did not finish; for elasticsearch / opensearch that includes
// a scratch index this run created that could not be removed, a delete whose outcome is unknown (the report says to
// check whether the index still exists), a search answered 200 without a readable search response, --dims above
// the server version's cap, a --poll-ms at or above half of search.idle.after, and a gap between searches that
// reaches it) · 2 usage (including --dims above the target's limit), output file (an existing one without --overwrite, a connection file, a non-regular file) or
// connection configuration (a connection string on argv, two connection sources, no connection, an empty, unusable
// or non-regular connection setting, a scheme the target does not support, a URI that names no host, for pgvector
// a URI without exactly one host, port and database or with a query parameter other than host/port/sslmode, for
// elasticsearch / opensearch a URI that is not http(s)://[user:password@]host[:port] (a path, a query or a fragment
// is refused) or that names port 0 or a port Node's fetch refuses to connect to, or a string the driver rejects
// when its client is constructed) · 3 over --expect-max-ms
import { parseArgs as parseArgv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { argvCarriesSecret, connectionFiles, describe, resolveUri } from '../src/connection.mjs';
import { measureSettle, renderText } from '../src/meter.mjs';
import { claimOutput } from '../src/safe-write.mjs';
import { atlasVectorAdapter, dimsProblem as atlasDimsProblem } from '../src/adapters/atlas-vector.mjs';
import { pgvectorAdapter, dimsProblem as pgDimsProblem, statementTimeoutFor } from '../src/adapters/pgvector.mjs';
import { fakeClock, simulatedAdapter } from '../src/adapters/simulated.mjs';
import { elasticsearchAdapter, dimsProblem as esDimsProblem } from '../src/adapters/elasticsearch.mjs';
import { opensearchAdapter, dimsProblem as osDimsProblem } from '../src/adapters/opensearch.mjs';
import { requestTimeoutFor } from '../src/adapters/es-family.mjs';

const STR = ['target', 'connection-file', 'json'];
// name -> rule. Strict digits only: Number('') and Number(' ') are 0, so a blank value never becomes a number.
// The two values that become Node timers are capped at the timer maximum: above 2147483647 ms Node replaces the
// delay with 1 ms.
const TIMER_MAX = 2147483647;
const DIMS_CHECK = { atlas: atlasDimsProblem, pgvector: pgDimsProblem, elasticsearch: esDimsProblem, opensearch: osDimsProblem }; // the adapters' own limits
const TARGETS = ['atlas', 'pgvector', 'elasticsearch', 'opensearch', 'simulated'];
const TARGET_ERROR = '--target must be atlas, pgvector, elasticsearch, opensearch or simulated';
const NUM = {
  n: { integer: true, min: 1, desc: 'a positive integer' },
  'poll-ms': { min: 1, max: TIMER_MAX, desc: `a number from 1 to ${TIMER_MAX}` },
  'give-up-ms': { min: 0, max: TIMER_MAX, desc: `a number from 0 to ${TIMER_MAX}` },
  dims: { integer: true, min: 1, desc: 'a positive integer' },
  seed: { integer: true, min: 0, desc: 'a non-negative integer' },
  'expect-max-ms': { min: 0, desc: 'a non-negative number' },
  'sim-lag-ms': { min: 0, desc: 'a non-negative number' },
};
const OPTIONS = {
  ...Object.fromEntries([...STR, ...Object.keys(NUM)].map((k) => [k, { type: 'string' }])),
  overwrite: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};
const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const looksLikeOption = (v) => v.startsWith('--') || /^-[A-Za-z]/.test(v);

export function parseArgs(argv) {
  if (argvCarriesSecret(argv)) return { error: 'refused: a connection string was passed on the command line. Put it in ATLAS_URI / PG_URI / ES_URI / OS_URI or a KEY=VALUE file (--connection-file); argv is visible to every local process.' };
  let parsed;
  try {
    parsed = parseArgv({ args: argv, options: OPTIONS, strict: true, allowPositionals: false, tokens: true });
  } catch (e) {
    if (e?.code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL') return { error: 'unexpected argument: this tool takes options only (see --help)' };
    // Constant: the token is never printed (a connection string pasted onto an option name would otherwise be echoed).
    if (e?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') return { error: 'unknown option (see --help)' };
    // e.g. `--json --help`: the value slot holds an option. Node's hint (`--json=-XYZ`) is not offered, because a
    // value that looks like an option is refused below as well.
    if (e?.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      const name = /'(--?[a-z-]+)/.exec(e.message)?.[1] ?? 'an option';
      return { error: /does not take an argument/.test(e.message) ? `${name} takes no value` : `${name} needs a value (a following option is never taken as one)` };
    }
    return { error: 'could not parse the command line (see --help)' };
  }
  const seen = new Set();
  for (const t of parsed.tokens) {
    if (t.kind !== 'option') continue;
    if (seen.has(t.name)) return { error: `--${t.name} given more than once` };
    seen.add(t.name);
  }
  const v = parsed.values;
  const o = {};
  for (const k of [...STR, ...Object.keys(NUM)]) {
    if (v[k] === undefined) continue;
    const raw = v[k];
    if (raw.trim() === '') return { error: `--${k} needs a non-empty value` };
    if (looksLikeOption(raw)) return { error: `--${k} needs a value, not an option` };
    if (NUM[k]) {
      const rule = NUM[k];
      const n = Number(raw);
      if (!(rule.integer ? /^\d+$/ : /^\d+(\.\d+)?$/).test(raw) || !Number.isFinite(n) || (rule.integer && !Number.isSafeInteger(n)) || n < rule.min || (rule.max !== undefined && n > rule.max)) {
        return { error: `--${k} must be ${rule.desc}, written in digits` };
      }
      o[camel(k)] = n;
    } else o[camel(k)] = raw;
  }
  if (v.overwrite) o.overwrite = true;
  // --help is honoured only after every supplied value passed every check that applies to it, including the checks
  // of an explicitly supplied --target: `--help --n=invalid` and `--help --target atlas --dims 8193` are exit 2.
  if (o.target !== undefined && !TARGETS.includes(o.target)) return { error: TARGET_ERROR };
  if (!v.help && o.target === undefined) return { error: TARGET_ERROR };
  if (o.target !== undefined) {
    if (o.simLagMs !== undefined && o.target !== 'simulated') return { error: '--sim-lag-ms applies to --target simulated only' };
    if (o.connectionFile !== undefined && o.target === 'simulated') return { error: '--connection-file does not apply to --target simulated' };
    const dimsProblem = o.dims === undefined ? null : DIMS_CHECK[o.target]?.(o.dims);
    if (dimsProblem) return { error: dimsProblem };
  }
  if (o.overwrite && o.json === undefined) return { error: '--overwrite applies to --json only' };
  if (v.help) return { help: true };
  return { opts: o };
}

// fetchImpl: the elasticsearch / opensearch adapters' fetch (Node's built-in by default; the unit tests inject a fake).
export async function main(argv, { env = process.env, log = console.log, err = console.error, fetchImpl = globalThis.fetch } = {}) {
  const p = parseArgs(argv);
  if (p.help) { log('see the header of bin/search-settle-meter.mjs or README.md'); return 0; }
  if (p.error) { err(p.error); return 2; }
  const o = p.opts;
  const dims = o.dims ?? 64;
  let r = null;
  if (o.target !== 'simulated') {
    // Reads at most the connection file; no network. Every refusal is a constant message and exit 2.
    try { r = resolveUri(o.target, { env, connectionFile: o.connectionFile ?? null }); } catch (e) { err(e.message); return 2; }
  }
  // Build the adapter (no I/O; it refuses a value it cannot run, such as --dims above pgvector's HNSW limit) BEFORE
  // the report file is claimed, so such a refusal is exit 2 and leaves an existing report untouched.
  let adapter; let target; let clock = {};
  try {
    if (o.target === 'simulated') {
      const fc = fakeClock();
      clock = { now: fc.now, sleep: fc.sleep };
      adapter = simulatedAdapter({ lagMs: () => o.simLagMs ?? 0, now: fc.now });
      target = { kind: 'simulated' };
    } else {
      target = { ...describe(r.uri, o.target), source: r.source };
      const giveUpMs = o.giveUpMs ?? 120000;
      const build = {
        atlas: () => atlasVectorAdapter({ uri: r.uri, dims }),
        pgvector: () => pgvectorAdapter({ uri: r.uri, dims, statementTimeoutMs: statementTimeoutFor(giveUpMs) }),
        elasticsearch: () => elasticsearchAdapter({ uri: r.uri, dims, fetchImpl, searchTimeoutMs: requestTimeoutFor(giveUpMs) }),
        opensearch: () => opensearchAdapter({ uri: r.uri, dims, fetchImpl, searchTimeoutMs: requestTimeoutFor(giveUpMs) }),
      }[o.target];
      adapter = build();
    }
  } catch (e) { err(e.message); return 2; }
  // Construct the driver client too (it parses the connection string; no connection is opened): a string the
  // driver rejects, such as a non-numeric port, is exit 2 here, before an existing report could be replaced.
  try { await adapter.init?.(); } catch (e) { err(e.message); return 2; }
  // Claim the report file BEFORE any database work: a refusal here leaves the store untouched.
  let out = null;
  if (o.json !== undefined) {
    try {
      out = claimOutput(o.json, { overwrite: o.overwrite, protect: connectionFiles({ env, connectionFile: o.connectionFile ?? null }), protectIds: r?.fileId ? [r.fileId] : [] });
    } catch (e) { err(e.message); return 2; }
  }
  try {
    const report = await measureSettle(adapter, {
      n: o.n ?? 50, pollMs: o.pollMs ?? 25, giveUpMs: o.giveUpMs ?? 120000, dims, seed: o.seed ?? 1,
      expectMaxMs: o.expectMaxMs ?? null, ...clock,
    });
    report.target = target;
    report.at = new Date().toISOString();
    report.label = 'one host, one load level: indicative, re-measure on the host that serves your users';
    log(renderText(report));
    if (out) { out.write(JSON.stringify(report, null, 1) + '\n'); log(`  report: ${o.json}`); }
    return report.exitCode;
  } finally {
    out?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
  // A driver socket left open by a stalled server (a teardown that did not finish) would keep the process alive
  // after the report was printed. The timer is unref'd: a clean run exits at once, a stuck one 2 s later.
  setTimeout(() => process.exit(code), 2000).unref();
}
