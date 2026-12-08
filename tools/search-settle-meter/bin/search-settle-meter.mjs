#!/usr/bin/env node
// search-settle-meter: how long after a write is a document returned by the store's SEARCH path?
//
//   ATLAS_CONNECTION_FILE=./conn.env node bin/search-settle-meter.mjs --target atlas [--n 50] [--poll-ms 25]
//   PG_CONNECTION_FILE=./pg.env node bin/search-settle-meter.mjs --target pgvector
//   node bin/search-settle-meter.mjs --target simulated --sim-lag-ms 400
//
// Options:
//   --target atlas|pgvector|simulated   which adapter (required)
//   --n N                 probes (default 50)
//   --poll-ms MS          search poll interval (default 25)
//   --give-up-ms MS       per-probe timeout (default 120000)
//   --dims D              vector dimensions (default 64)
//   --seed S              vector seed (default 1)
//   --expect-max-ms MS    gate: exit 3 when p95 lag exceeds MS
//   --connection-file F   KEY=VALUE file with ATLAS_URI= or PG_URI= (else the env vars, see README; set exactly
//                         one source: a URI variable together with a connection file is refused, exit 2)
//   --json FILE           also write the full report (every sample) as JSON
//   --sim-lag-ms MS       simulated target only: lag of every write
//
// Exit: 0 OK · 1 incomplete/error · 2 usage or connection configuration (a connection string on argv, two
// connection sources, no connection, or a scheme the target does not support) · 3 over --expect-max-ms
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { argvCarriesSecret, describe, resolveUri, schemeFits } from '../src/connection.mjs';
import { measureSettle, renderText } from '../src/meter.mjs';
import { atlasVectorAdapter } from '../src/adapters/atlas-vector.mjs';
import { pgvectorAdapter } from '../src/adapters/pgvector.mjs';
import { fakeClock, simulatedAdapter } from '../src/adapters/simulated.mjs';

const NUM = ['--n', '--poll-ms', '--give-up-ms', '--dims', '--seed', '--expect-max-ms', '--sim-lag-ms'];
const STR = ['--target', '--connection-file', '--json'];

export function parseArgs(argv) {
  if (argvCarriesSecret(argv)) return { error: 'refused: a connection string was passed on the command line. Put it in ATLAS_URI / PG_URI or a KEY=VALUE file (--connection-file); argv is visible to every local process.' };
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (!NUM.includes(a) && !STR.includes(a)) return { error: `unknown option ${a}` };
    const v = argv[++i];
    if (v === undefined) return { error: `${a} needs a value` };
    const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (NUM.includes(a)) {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return { error: `${a} must be a non-negative number` };
      o[key] = n;
    } else o[key] = v;
  }
  if (!['atlas', 'pgvector', 'simulated'].includes(o.target)) return { error: '--target must be atlas, pgvector or simulated' };
  if (o.n !== undefined && (!Number.isInteger(o.n) || o.n < 1)) return { error: '--n must be a positive integer' };
  if (o.pollMs !== undefined && o.pollMs < 1) return { error: '--poll-ms must be >= 1' };
  return { opts: o };
}

export async function main(argv, { env = process.env, log = console.log, err = console.error } = {}) {
  const p = parseArgs(argv);
  if (p.help) { log('see the header of bin/search-settle-meter.mjs or README.md'); return 0; }
  if (p.error) { err(p.error); return 2; }
  const o = p.opts;
  const dims = o.dims ?? 64;
  let adapter; let target; let clock = {};
  if (o.target === 'simulated') {
    const fc = fakeClock();
    clock = { now: fc.now, sleep: fc.sleep };
    adapter = simulatedAdapter({ lagMs: () => o.simLagMs ?? 0, now: fc.now });
    target = { kind: 'simulated', host: 'in-memory' };
  } else {
    let r;
    try { r = resolveUri(o.target, { env, connectionFile: o.connectionFile }); } catch (e) { err(e.message); return 2; }
    // Constant message: the value is never echoed, in case it is a password pasted into the wrong place.
    if (!schemeFits(o.target, r.uri)) { err(`refused: the ${o.target} connection string does not start with ${o.target === 'atlas' ? 'mongodb:// or mongodb+srv://' : 'postgresql:// or postgres://'}`); return 2; }
    target = { ...describe(r.uri), source: r.source };
    adapter = o.target === 'atlas' ? atlasVectorAdapter({ uri: r.uri, dims }) : pgvectorAdapter({ uri: r.uri, dims });
  }
  const report = await measureSettle(adapter, {
    n: o.n ?? 50, pollMs: o.pollMs ?? 25, giveUpMs: o.giveUpMs ?? 120000, dims, seed: o.seed ?? 1,
    expectMaxMs: o.expectMaxMs ?? null, ...clock,
  });
  report.target = target;
  report.at = new Date().toISOString();
  report.label = 'one host, one load level: indicative, re-measure on the host that serves your users';
  log(renderText(report));
  if (o.json) { writeFileSync(o.json, JSON.stringify(report, null, 1) + '\n'); log(`  report: ${o.json}`); }
  return report.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
