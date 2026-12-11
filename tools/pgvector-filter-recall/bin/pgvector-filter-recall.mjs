#!/usr/bin/env node
// pgvector-filter-recall: does a filtered HNSW query return what an exact scan returns?
//
//   PG_CONNECTION_FILE=./conn.env node bin/pgvector-filter-recall.mjs [options]
//
// Options (defaults in brackets):
//   --rows N               table rows [30000]
//   --dims D               vector dimensions [64]
//   --scopes a,b,c         named scope sizes; the rest of the rows are 'filler' [20,500,5000]
//   --no-broad             skip the unfiltered 'broad' shape
//   --nq N                 queries per shape [50]
//   --k K                  top-k [10]
//   --builds B             HNSW builds of the same rows; report the spread across them [3]
//   --arms list            forced,planner [forced,planner]
//   --iterative list       off,relaxed_order,strict_order [all three]
//   --ef list              hnsw.ef_search values [40,100,200]
//   --m M / --ef-construction E   HNSW build parameters [16 / 64]; E must be at least 2 x M (pgvector's rule)
//   --seed S --topics T --noise X  fixture shape [1 / 50 / 0.35]
//   --schema NAME          scratch schema to CREATE (refused if it exists) [pgfr_<time>_<random>]
//   --include-postfilter   also run the KNOWN-RED 'top-k first, filter after' form (proves the probe sees under-fill)
//   --connection-file F    KEY=VALUE file with PG_URI= (else PG_CONNECTION_FILE env; or PG_URI env alone)
//                          PG_URI together with a connection file is refused (exit 2): two connection sources
//   --json FILE            full report (every cell, every build) as JSON; a NEW file, created after the client is
//                          constructed (nothing opened yet) and before connecting.
//                          An existing file, or the connection file (also through a symlink or hard link), is refused (exit 2)
//   --fail-on-underfill    gate: exit 4 when any index-form cell under-fills in any build
//   --min-recall X         gate: exit 4 when any index-form cell's minimum recall across builds is below X
//   With either gate set, a forced cell whose plans did not ALL use the build's HNSW index (marked no-hnsw-plan
//   in the report) also fails with exit 4: its recall came from another plan.
//
// Arguments: node's util.parseArgs in strict mode, so an unknown option, a positional argument, a missing value
// or an option-shaped value (`--json --fail-on-underfill`, `--json -x`) exits 2 before any file or database work.
// Every value must be non-empty, numbers are plain decimals (blank, whitespace, hex or exponent forms are refused,
// never read as 0), an option given twice is refused, and a value repeated in --arms, --iterative or --ef is refused.
//
// Exit: 0 OK · 1 error · 2 usage (including a connection string on argv, two connection sources, a blank or
// unusable connection setting, or a refused --json target) · 4 gate failed
import { parseArgs as parseArgv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { argvCarriesSecret, resolvePgUri } from '../src/connection.mjs';
import { claimOutput } from '../src/safe-write.mjs';
import { ARMS, ITERATIVE, assertIdent, assertInt, scratchSchemaName, SESSION, SESSION_OPTIONS } from '../src/sql.mjs';
import { gate } from '../src/metrics.mjs';
import { renderText } from '../src/report.mjs';
import { runProbe } from '../src/run.mjs';

const STRINGS = ['rows', 'dims', 'scopes', 'nq', 'k', 'builds', 'arms', 'iterative', 'ef', 'm', 'ef-construction', 'seed', 'topics', 'noise', 'schema', 'connection-file', 'json', 'min-recall'];
const BOOLEANS = ['no-broad', 'include-postfilter', 'fail-on-underfill'];
const OPTIONS = {
  ...Object.fromEntries(STRINGS.map((n) => [n, { type: 'string' }])),
  ...Object.fromEntries(BOOLEANS.map((n) => [n, { type: 'boolean' }])),
  help: { type: 'boolean', short: 'h' },
};

// Shared validators. A value is never blank and never option-shaped; a number is a plain decimal, never Number('') = 0.
// Every message names the option and the rule, never the value given: a value can be a credential pasted into
// the wrong option, and these messages reach the terminal.
const INT = /^[0-9]+$/;
const DECIMAL = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;
function intValue(name, s, lo, hi) {
  if (!INT.test(s)) throw new Error(`${name} must be a whole number in [${lo}, ${hi}]`);
  return assertInt(name, Number(s), lo, hi);
}
function decimalValue(name, s) {
  if (!DECIMAL.test(s)) throw new Error(`${name} must be a plain decimal number`);
  return Number(s);
}
function schemaValue(s) {
  try { return assertIdent(s); } catch { throw new Error('--schema must be a lower-case SQL identifier: a-z, 0-9 and _, not starting with a digit, at most 63 characters'); }
}
const listOf = (s) => s.split(',').map((x) => x.trim());
const intList = (name, s, lo, hi) => listOf(s).map((x) => intValue(`${name} entry`, x, lo, hi));
function noRepeats(flag, list) {
  if (list.some((v, i) => list.indexOf(v) !== i)) throw new Error(`${flag}: repeated value; list each value once`);
}

// util.parseArgs messages echo arguments (a positional could be anything) and suggest `--opt=-VALUE`, which this
// CLI refuses; so its errors are mapped to our own text by code.
function usageFromParseError(e, argv) {
  const m = /Option '(--[a-z-]+)/.exec(e.message ?? '');
  if (e.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && m) {
    if (/argument missing/.test(e.message)) return `${m[1]} needs a value`;
    if (/does not take an argument/.test(e.message)) return `${m[1]} takes no value`;
    const next = argv[argv.indexOf(m[1]) + 1];
    if (typeof next === 'string' && next.startsWith('-')) return `${m[1]} needs a value, got an option instead`;
    return `${m[1]} has an invalid value`;
  }
  if (e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    // the token is never printed: a connection string glued to an option name would land in it
    return 'unknown option (see --help)';
  }
  if (e.code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL') return 'unexpected argument: this command takes options only (see --help)';
  return 'invalid arguments (see --help)';
}

export function parseArgs(argv, { now = Date.now(), rand = Math.random } = {}) {
  if (argvCarriesSecret(argv)) return { error: 'refused: a connection string was passed on the command line. Put it in PG_URI or a KEY=VALUE file (--connection-file).' };
  let parsed;
  try { parsed = parseArgv({ args: argv, options: OPTIONS, strict: true, allowPositionals: false, tokens: true }); } catch (e) { return { error: usageFromParseError(e, argv) }; }
  const { values, tokens } = parsed;
  if (values.help) return { help: true };
  const seen = new Set();
  for (const t of tokens) {
    if (t.kind !== 'option') continue;
    if (seen.has(t.name)) return { error: `--${t.name} given more than once; give it once` };
    seen.add(t.name);
  }
  for (const n of STRINGS) {
    const v = values[n];
    if (v === undefined) continue;
    // an empty value is an unset shell variable, never "use the default" or 0
    if (v.trim() === '') return { error: `--${n} needs a value, got an empty string` };
    // an option-shaped value is a missing value, spelled right or not (`--json=--fail-on-underfil`, `--json=-x`)
    if (v.startsWith('-')) return { error: `--${n} needs a value, got an option instead` };
  }
  const raw = (n, d) => values[n] ?? d;
  try {
    const cfg = {
      rows: intValue('--rows', raw('rows', '30000'), 10, 5_000_000),
      dims: intValue('--dims', raw('dims', '64'), 2, 2000),
      scopeSizes: intList('--scopes', raw('scopes', '20,500,5000'), 1, 5_000_000),
      broad: !values['no-broad'],
      nq: intValue('--nq', raw('nq', '50'), 1, 10000),
      k: intValue('--k', raw('k', '10'), 1, 1000),
      builds: intValue('--builds', raw('builds', '3'), 1, 50),
      arms: listOf(raw('arms', ARMS.join(','))),
      iterative: listOf(raw('iterative', ITERATIVE.join(','))),
      efSearch: intList('--ef', raw('ef', '40,100,200'), 1, 1000),
      m: intValue('--m', raw('m', '16'), 2, 100),
      efConstruction: intValue('--ef-construction', raw('ef-construction', '64'), 4, 1000),
      seed: intValue('--seed', raw('seed', '1'), 0, 2 ** 31),
      topics: intValue('--topics', raw('topics', '50'), 1, 100000),
      noise: decimalValue('--noise', raw('noise', '0.35')),
      schema: schemaValue(raw('schema', scratchSchemaName(now, rand))),
      includePostfilter: Boolean(values['include-postfilter']),
    };
    for (const a of cfg.arms) if (!ARMS.includes(a)) throw new Error(`--arms: unknown arm; use ${ARMS.join(', ')}`);
    for (const it of cfg.iterative) if (!ITERATIVE.includes(it)) throw new Error(`--iterative: unknown mode; use ${ITERATIVE.join(', ')}`);
    // a repeated grid value would record the same cell twice and count the second as another build
    for (const [flag, list] of [['--arms', cfg.arms], ['--iterative', cfg.iterative], ['--ef', cfg.efSearch]]) noRepeats(flag, list);
    // pgvector refuses an HNSW index whose ef_construction is below twice m; refused here, before any database work
    if (cfg.efConstruction < 2 * cfg.m) throw new Error('--ef-construction must be at least twice --m (pgvector refuses a smaller one)');
    if (!(cfg.noise > 0 && cfg.noise < 10)) throw new Error('--noise must be in (0, 10)');
    if (cfg.scopeSizes.reduce((a, b) => a + b, 0) > cfg.rows) throw new Error('--scopes add up to more than --rows');
    const minRecall = values['min-recall'] === undefined ? null : decimalValue('--min-recall', values['min-recall']);
    if (minRecall !== null && !(minRecall >= 0 && minRecall <= 1)) throw new Error('--min-recall must be in [0, 1]');
    return { cfg, gate: { failOnUnderfill: Boolean(values['fail-on-underfill']), minRecall }, connectionFile: values['connection-file'] ?? null, json: values.json ?? null };
  } catch (e) { return { error: e.message }; }
}

// A driver error code is safe to show (ECONNREFUSED, 28P01); the driver's message can carry the host or user.
const safeCode = (e) => (/^[A-Z0-9_]{2,40}$/.test(e?.code ?? '') ? ` (${e.code})` : '');
export const CONNECT_TIMEOUT_MS = 10_000;
// The close at the end of a run waits at most this long before the socket is destroyed and the close is reported
// as failed (could not close the connection ... (CLOSE_TIMEOUT)).
export const CLOSE_TIMEOUT_MS = 10_000;
// Every statement of the run is bounded. lock_timeout: a statement waiting on another session's lock (a CREATE
// SCHEMA behind an open transaction) fails after 30 s. statement_timeout: the server cancels any statement after
// 1 h (an HNSW build is the longest; the defaults take about 80 s in all). query_timeout: the driver gives up a
// minute later if the server stops answering. lock_timeout and statement_timeout travel as startup parameters, so
// they are the session defaults and the probe's own RESET ALL (between cells and at the end) keeps them.
export const SESSION_TIMEOUTS = { lock_timeout: SESSION.lock_timeout, statement_timeout: SESSION.statement_timeout, query_timeout: 3_660_000 };
// The one client configuration (the CLI and the live test). resolvePgUri admits only host, port and sslmode as
// query parameters, so the connection string cannot override these settings (node-postgres lets its settings
// win). `options` carries search_path = pg_catalog, public as a startup parameter (src/sql.mjs SESSION).
export const clientConfig = (uri) => ({ connectionString: uri, connectionTimeoutMillis: CONNECT_TIMEOUT_MS, ...SESSION_TIMEOUTS, options: SESSION_OPTIONS });

export async function main(argv, { env = process.env, log = console.log, err = console.error, makeClient, closeTimeoutMs = CLOSE_TIMEOUT_MS } = {}) {
  const p = parseArgs(argv);
  if (p.help) { log('see the header of bin/pgvector-filter-recall.mjs or README.md'); return 0; }
  if (p.error) { err(p.error); return 2; }
  let r;
  try { r = resolvePgUri({ env, connectionFile: p.connectionFile }); } catch (e) { err(e.message); return 2; }
  // the report names its connection source only: the host a URI shows is not always the one the driver uses
  // (a host= query parameter wins), so the probe does not claim one
  const target = { source: r.source };
  // Construct the client first: the driver parses the URI here and opens nothing, so a URI it refuses costs no
  // report file name (exit 1, nothing written). A server that accepts TCP and stalls during startup fails the
  // connect after CONNECT_TIMEOUT_MS instead of hanging the command.
  let client;
  try {
    const config = clientConfig(r.uri);
    client = makeClient ? makeClient(config) : new (await import('pg')).default.Client(config);
  } catch (e) { err(`could not set up a client from ${r.source}${safeCode(e)}`); return 1; }
  // A connection that dies mid-run makes the driver emit 'error' on the client; unhandled, that ends Node before
  // the report is written. Recorded here with the code only (the driver's message can carry the host).
  let lost = null;
  client.on('error', (e) => { lost ??= `lost the connection from ${r.source}${safeCode(e)}`; });
  // claim the report file before any database work: a refused target costs nothing and touches nothing
  let out = null;
  if (p.json) {
    try { out = claimOutput(p.json, { setting: '--json', inputs: r.file ? [{ path: r.file, role: 'the connection file' }] : [] }); } catch (e) { err(e.message); return 2; }
  }
  const fail = (msg) => {
    err(msg);
    if (out) out.write(JSON.stringify({ tool: 'pgvector-filter-recall', at: new Date().toISOString(), target, error: msg }) + '\n');
    return 1;
  };
  try { await client.connect(); } catch (e) { return fail(`could not connect using ${r.source}${safeCode(e)}`); }
  let report;
  let closeError = null;
  try { report = await runProbe(client, p.cfg, { log: (s) => err(s) }); } finally {
    // The close is bounded: a peer that stops answering during shutdown cannot keep the report from being written.
    // After closeTimeoutMs the socket is destroyed and the close counts as failed.
    let timer;
    try {
      await Promise.race([client.end(), new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('close timed out'), { code: 'CLOSE_TIMEOUT' })), closeTimeoutMs); })]);
    } catch (e) {
      closeError = `could not close the connection from ${r.source}${safeCode(e)}`;
      if (e?.code === 'CLOSE_TIMEOUT') client.connection?.stream?.destroy?.();
    } finally { clearTimeout(timer); }
  }
  // the driver rejects the pending query with the same error it emits, so the run's own error text is replaced.
  // A close that fails is an error too (exit 1), kept next to any earlier error: the measured cells stay in the
  // report, but the session's end was not confirmed, so the gate does not pass.
  if (lost) report.error = lost;
  if (closeError) report.error = report.error ? `${report.error}; ${closeError}` : closeError;
  report.target = target;
  report.gateFailures = report.error ? [] : gate(report.rows, p.gate);
  log(renderText(report));
  if (out) { out.write(JSON.stringify(report) + '\n'); log(`\n  report: ${p.json}`); }
  if (report.error) return 1;
  if (report.gateFailures.length) return 4;
  if (p.gate.failOnUnderfill || p.gate.minRecall !== null) log('\n  gate: PASS');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
