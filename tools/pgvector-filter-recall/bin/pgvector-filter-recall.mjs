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
//   --m M / --ef-construction E   HNSW build parameters [16 / 64]
//   --seed S --topics T --noise X  fixture shape [1 / 50 / 0.35]
//   --schema NAME          scratch schema to CREATE (refused if it exists) [pgfr_<time>_<random>]
//   --include-postfilter   also run the KNOWN-RED 'top-k first, filter after' form (proves the probe sees under-fill)
//   --connection-file F    KEY=VALUE file with PG_URI= (else PG_CONNECTION_FILE env; or PG_URI env alone)
//                          PG_URI together with a connection file is refused (exit 2): two connection sources
//   --json FILE            full report (every cell, every build) as JSON
//   --fail-on-underfill    gate: exit 4 when any index-form cell under-fills in any build
//   --min-recall X         gate: exit 4 when any index-form cell's minimum recall across builds is below X
//   With either gate set, a forced cell whose plans did not ALL use the build's HNSW index (marked no-hnsw-plan
//   in the report) also fails with exit 4: its recall came from another plan.
//
// Exit: 0 OK · 1 error · 2 usage (including a connection string on argv, or two connection sources) · 4 gate failed
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { argvCarriesSecret, describe, resolvePgUri } from '../src/connection.mjs';
import { ARMS, ITERATIVE, assertIdent, assertInt, scratchSchemaName } from '../src/sql.mjs';
import { gate } from '../src/metrics.mjs';
import { renderText } from '../src/report.mjs';
import { runProbe } from '../src/run.mjs';

const FLAGS = ['--no-broad', '--include-postfilter', '--fail-on-underfill'];
const VALUED = ['--rows', '--dims', '--scopes', '--nq', '--k', '--builds', '--arms', '--iterative', '--ef', '--m', '--ef-construction', '--seed', '--topics', '--noise', '--schema', '--connection-file', '--json', '--min-recall'];
const ints = (s) => s.split(',').map((x) => Number(x.trim()));

export function parseArgs(argv, { now = Date.now(), rand = Math.random } = {}) {
  if (argvCarriesSecret(argv)) return { error: 'refused: a connection string was passed on the command line. Put it in PG_URI or a KEY=VALUE file (--connection-file).' };
  const raw = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (FLAGS.includes(a)) { raw[a] = true; continue; }
    if (!VALUED.includes(a)) return { error: `unknown option ${a}` };
    if (argv[i + 1] === undefined) return { error: `${a} needs a value` };
    // a recognised option in a value position is a missing value, never a value: `--json --fail-on-underfill`
    // must not swallow the gate flag as a filename
    if ([...FLAGS, ...VALUED, '--help', '-h'].includes(argv[i + 1])) return { error: `${a} needs a value, got the option ${argv[i + 1]}` };
    raw[a] = argv[++i];
  }
  try {
    const cfg = {
      rows: assertInt('--rows', Number(raw['--rows'] ?? 30000), 10, 5_000_000),
      dims: assertInt('--dims', Number(raw['--dims'] ?? 64), 2, 2000),
      scopeSizes: ints(raw['--scopes'] ?? '20,500,5000').map((n) => assertInt('--scopes entry', n, 1, 5_000_000)),
      broad: !raw['--no-broad'],
      nq: assertInt('--nq', Number(raw['--nq'] ?? 50), 1, 10000),
      k: assertInt('--k', Number(raw['--k'] ?? 10), 1, 1000),
      builds: assertInt('--builds', Number(raw['--builds'] ?? 3), 1, 50),
      arms: (raw['--arms'] ?? ARMS.join(',')).split(','),
      iterative: (raw['--iterative'] ?? ITERATIVE.join(',')).split(','),
      efSearch: ints(raw['--ef'] ?? '40,100,200').map((n) => assertInt('--ef entry', n, 1, 1000)),
      m: assertInt('--m', Number(raw['--m'] ?? 16), 2, 100),
      efConstruction: assertInt('--ef-construction', Number(raw['--ef-construction'] ?? 64), 4, 1000),
      seed: assertInt('--seed', Number(raw['--seed'] ?? 1), 0, 2 ** 31),
      topics: assertInt('--topics', Number(raw['--topics'] ?? 50), 1, 100000),
      noise: Number(raw['--noise'] ?? 0.35),
      schema: assertIdent(raw['--schema'] ?? scratchSchemaName(now, rand)),
      includePostfilter: Boolean(raw['--include-postfilter']),
    };
    for (const a of cfg.arms) if (!ARMS.includes(a)) throw new Error(`--arms: unknown arm ${a}`);
    for (const it of cfg.iterative) if (!ITERATIVE.includes(it)) throw new Error(`--iterative: unknown mode ${it}`);
    if (!(cfg.noise > 0 && cfg.noise < 10)) throw new Error('--noise must be in (0, 10)');
    if (cfg.scopeSizes.reduce((a, b) => a + b, 0) > cfg.rows) throw new Error('--scopes add up to more than --rows');
    const minRecall = raw['--min-recall'] === undefined ? null : Number(raw['--min-recall']);
    if (minRecall !== null && !(minRecall >= 0 && minRecall <= 1)) throw new Error('--min-recall must be in [0, 1]');
    return { cfg, gate: { failOnUnderfill: Boolean(raw['--fail-on-underfill']), minRecall }, connectionFile: raw['--connection-file'] ?? null, json: raw['--json'] ?? null };
  } catch (e) { return { error: e.message }; }
}

export async function main(argv, { env = process.env, log = console.log, err = console.error, makeClient } = {}) {
  const p = parseArgs(argv);
  if (p.help) { log('see the header of bin/pgvector-filter-recall.mjs or README.md'); return 0; }
  if (p.error) { err(p.error); return 2; }
  let r;
  try { r = resolvePgUri({ env, connectionFile: p.connectionFile }); } catch (e) { err(e.message); return 2; }
  const client = makeClient ? makeClient(r.uri) : new (await import('pg')).default.Client({ connectionString: r.uri });
  try { await client.connect(); } catch (e) { err(`could not connect to ${describe(r.uri).host}: ${e.message}`); return 1; }
  let report;
  try { report = await runProbe(client, p.cfg, { log: (s) => err(s) }); } finally { await client.end().catch(() => {}); }
  report.target = { ...describe(r.uri), source: r.source };
  report.gateFailures = report.error ? [] : gate(report.rows, p.gate);
  log(renderText(report));
  if (p.json) { writeFileSync(p.json, JSON.stringify(report) + '\n'); log(`\n  report: ${p.json}`); }
  if (report.error) return 1;
  if (report.gateFailures.length) return 4;
  if (p.gate.failOnUnderfill || p.gate.minRecall !== null) log('\n  gate: PASS');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
