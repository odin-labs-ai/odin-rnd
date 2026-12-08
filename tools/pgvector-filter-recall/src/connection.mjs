// PG_URI from the environment, or a KEY=VALUE file (PG_CONNECTION_FILE or --connection-file) read inside the
// program. Never from argv: argv is visible to every local process and lands in shell history.
// (search-settle-meter carries the same rules for two targets; each tool stays installable on its own.)
import { readFileSync } from 'node:fs';

export function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, i).trim()] = v;
  }
  return out;
}

export const argvCarriesSecret = (argv) => argv.some((a) => /(^|=)postgres(ql)?:\/\//i.test(a));

// Exactly one source: PG_URI in the environment, OR a connection file (--connection-file, else
// PG_CONNECTION_FILE). PG_URI together with a connection file is refused before anything connects, so an
// inherited PG_URI can never silently win over the file the operator named (or the other way round).
export function resolvePgUri({ env = process.env, connectionFile = null, readFile = (p) => readFileSync(p, 'utf8') } = {}) {
  const file = connectionFile || env.PG_CONNECTION_FILE;
  if (env.PG_URI && file) throw new Error(`two connection sources; unset one (env PG_URI and ${connectionFile ? '--connection-file' : 'env PG_CONNECTION_FILE'})`);
  if (env.PG_URI) return { uri: env.PG_URI, source: 'env PG_URI' };
  if (file) {
    const v = parseEnvFile(readFile(file)).PG_URI;
    if (!v) throw new Error('connection file has no PG_URI= line');
    return { uri: v, source: connectionFile ? '--connection-file' : 'env PG_CONNECTION_FILE' };
  }
  throw new Error('no connection: set PG_URI, or PG_CONNECTION_FILE (a KEY=VALUE file holding PG_URI=...), or pass --connection-file');
}

export function describe(uri) {
  try { const u = new URL(uri); return { scheme: u.protocol.replace(':', ''), host: u.host }; } catch { return { scheme: 'postgres', host: 'unparsed' }; }
}
