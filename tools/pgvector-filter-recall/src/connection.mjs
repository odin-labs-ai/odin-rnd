// PG_URI from the environment, or a KEY=VALUE file (PG_CONNECTION_FILE or --connection-file) read inside the
// program. Never from argv: argv is visible to every local process and lands in shell history.
// (search-settle-meter carries the same rules for two targets; each tool stays installable on its own.)
//
// Every refusal here is a constant message that names the setting, never its value, the file's path or the
// file's content: a URI pasted into the wrong setting must not reach stderr.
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

// A connection string on argv, the probe's own scheme or another database's (one pasted into the wrong place).
export const argvCarriesSecret = (argv) => argv.some((a) => /(^|=)(postgres(ql)?|mongodb(\+srv)?):\/\//i.test(a));

// The only schemes the probe hands to the driver. node-postgres would accept others (it reads a mongodb:// URI's
// host as a PostgreSQL host), so anything else is refused before a client exists.
export const PG_SCHEME = /^postgres(ql)?:\/\//i;

// Exactly one source: PG_URI in the environment, OR a connection file (--connection-file, else
// PG_CONNECTION_FILE). PG_URI together with a connection file is refused before anything is read or connected,
// so an inherited PG_URI can never silently win over the file the operator named (or the other way round).
// A setting that is present but blank (an unset shell variable) is refused, never skipped: skipping it would
// fall through to whatever other setting the environment happens to carry.
// Returns { uri, source, file }: file is the connection file's path (null for PG_URI), so the caller can keep
// its output away from it; it is never printed.
export function resolvePgUri({ env = process.env, connectionFile = null, readFile = (p) => readFileSync(p, 'utf8') } = {}) {
  const isSet = (k) => env[k] !== undefined;
  for (const k of ['PG_URI', 'PG_CONNECTION_FILE']) {
    if (isSet(k) && String(env[k]).trim() === '') throw new Error(`${k} is set but empty; unset it or give it a value`);
  }
  if (connectionFile !== null && String(connectionFile).trim() === '') throw new Error('--connection-file needs a value, got an empty string');
  const fileSetting = connectionFile !== null ? '--connection-file' : isSet('PG_CONNECTION_FILE') ? 'PG_CONNECTION_FILE' : null;
  if (isSet('PG_URI') && fileSetting) throw new Error(`two connection sources; unset one (env PG_URI and ${connectionFile !== null ? '--connection-file' : 'env PG_CONNECTION_FILE'})`);
  let uri; let source; let file = null;
  if (isSet('PG_URI')) {
    uri = env.PG_URI; source = 'env PG_URI';
  } else if (fileSetting) {
    file = connectionFile !== null ? connectionFile : env.PG_CONNECTION_FILE;
    source = connectionFile !== null ? '--connection-file' : 'env PG_CONNECTION_FILE';
    let text;
    try { text = readFile(file); } catch { throw new Error(`could not read the file named by ${fileSetting}`); }
    uri = parseEnvFile(String(text)).PG_URI;
    if (!uri) throw new Error(`the file named by ${fileSetting} has no PG_URI= line with a value`);
  } else {
    throw new Error('no connection: set PG_URI, or PG_CONNECTION_FILE (a KEY=VALUE file holding PG_URI=...), or pass --connection-file');
  }
  if (!PG_SCHEME.test(uri)) throw new Error(`the PG_URI from ${source} is not a postgres:// or postgresql:// URI`);
  const problem = pgTargetProblem(uri);
  if (problem === 'params') throw new Error(`the PG_URI from ${source} carries a query parameter other than host, port or sslmode; remove it`);
  if (problem === 'target') throw new Error(`the PG_URI from ${source} must name a host, a port and a database (postgresql://user:password@host:port/db), each once`);
  return { uri, source, file };
}

// The driver fills a host, port or database the URI leaves out from PGHOST / PGPORT / PGDATABASE (or its own
// defaults), so a truncated URI (`postgresql://`, `postgresql://host/db`) could write into another database or
// server. All three must be in the URI itself, read the way the pinned driver (pg-connection-string 2.14.1) reads
// them: the host is a host= query parameter, else the URI's host; the port a port= parameter, else the URI's
// port; the database the URI's path. Each of host and port appears ONCE across the authority and the query (a
// host= parameter would silently win over the authority's host), the port is a decimal 1-65535, and no query
// parameter appears twice (the driver takes the last). A URI that does not parse is refused too.
// The only query parameters passed on to the driver are host, port and sslmode, spelled literally (a
// percent-encoded name is refused). Any other (options=,
// statement_timeout=, sslrootcert=, application_name=, dbname= ...) is refused: node-postgres lets
// connection-string settings override the client's own, so a parameter could switch off the session timeouts.
// (The same function and messages as tools/search-settle-meter/src/connection.mjs; each tool stays installable
// on its own, and that tool's test/cross-tool-pg.test.mjs feeds both the same URIs.)
const PG_PARAMS = ['host', 'port', 'sslmode'];
// null when the URI names one host, one port (1-65535) and a database, else 'params' or 'target'.
function pgTargetProblem(uri) {
  let u;
  try { u = new URL(uri); } catch { return 'target'; }
  // The RAW keys, as written: the driver re-encodes a URI holding a space or a malformed `%` before parsing it, so
  // an encoded key (`p%6Frt`) would be `port` here but not for the driver, which would then take PGPORT.
  const keys = u.search.length > 1 ? u.search.slice(1).split('&').map((p) => p.split('=')[0]) : [];
  if (keys.some((k) => !PG_PARAMS.includes(k))) return 'params';
  if (keys.length !== new Set(keys).size) return 'target';
  const hostParam = u.searchParams.get('host');
  const portParam = u.searchParams.get('port');
  if ((hostParam !== null && u.hostname !== '') || (portParam !== null && u.port !== '')) return 'target';
  const host = hostParam ?? u.hostname;
  const port = portParam ?? u.port;
  if (host === '' || u.pathname.slice(1) === '') return 'target';
  if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return 'target';
  return null;
}
