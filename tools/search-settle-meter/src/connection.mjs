// Connection resolution. A connection string is a secret: it comes from the environment or from a
// KEY=VALUE file read inside the program, NEVER from the command line (argv is visible to every local
// process and lands in shell history). describe() is the only form that reaches a log or a receipt.
// Nothing here opens a network connection: resolveUri reads at most the one connection file.
import { readFileSync } from 'node:fs';

export const TARGET_KEYS = {
  atlas: { key: 'ATLAS_URI', fileVar: 'ATLAS_CONNECTION_FILE' },
  pgvector: { key: 'PG_URI', fileVar: 'PG_CONNECTION_FILE' },
};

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

// True when any argument looks like a connection string. The CLI refuses to run in that case.
export function argvCarriesSecret(argv) {
  return argv.some((a) => /^(mongodb(\+srv)?|postgres(ql)?):\/\//i.test(a) || /(^|=)(mongodb(\+srv)?|postgres(ql)?):\/\//i.test(a));
}

const SCHEMES = { atlas: 'mongodb:// or mongodb+srv://', pgvector: 'postgresql:// or postgres://' };
const blank = (v) => typeof v === 'string' && v.trim() === '';

// Every refusal below is exit 2 in the CLI and uses a constant message that names the setting, never its value or
// the path it holds. A setting that was given but cannot be used is refused; it never falls back to another source,
// and a URI that names no host (pgvector: no host, port or database) is refused before any client exists.
export function resolveUri(target, { env = process.env, readFile = (p) => readFileSync(p, 'utf8'), connectionFile = null } = {}) {
  const spec = TARGET_KEYS[target];
  if (!spec) throw new Error(`unknown target (known: ${Object.keys(TARGET_KEYS).join(', ')})`);
  const fromFlag = connectionFile !== null && connectionFile !== undefined;
  if (fromFlag && (typeof connectionFile !== 'string' || blank(connectionFile))) throw new Error('--connection-file is empty; name a KEY=VALUE file or leave the option out');
  for (const k of [spec.key, spec.fileVar]) {
    if (blank(env[k])) throw new Error(`${k} is set but empty; unset it or give it a value`);
  }
  const file = fromFlag ? connectionFile : env[spec.fileVar];
  // Two sources would let an ambient URI silently point the meter at a different database than the file the
  // operator chose. Refuse before connecting; the message names the sources, never a value.
  if (env[spec.key] !== undefined && file !== undefined) {
    throw new Error(`two connection sources (env ${spec.key} and ${fromFlag ? '--connection-file' : `env ${spec.fileVar}`}); unset one`);
  }
  let uri;
  let source;
  if (env[spec.key] !== undefined) {
    uri = env[spec.key];
    source = `env ${spec.key}`;
  } else if (file !== undefined) {
    const from = fromFlag ? '--connection-file' : spec.fileVar;
    let text;
    // Constant message, no cause: a URI put into the file variable by mistake would otherwise reach stderr inside
    // the filesystem error (which names the path it tried to open).
    try { text = readFile(file); } catch { throw new Error(`could not read the file named by ${from}`); }
    let vals;
    try { vals = parseEnvFile(String(text)); } catch { throw new Error(`could not parse the file named by ${from}`); }
    if (!vals[spec.key]?.trim()) throw new Error(`the file named by ${from} has no ${spec.key}= line with a value`);
    uri = vals[spec.key];
    source = fromFlag ? '--connection-file' : `env ${spec.fileVar}`;
  } else {
    throw new Error(`no connection: set ${spec.key}, or ${spec.fileVar} (a KEY=VALUE file holding ${spec.key}=...), or pass --connection-file`);
  }
  // Constant messages: the value is never echoed, in case it is a password pasted into the wrong place. The pgvector
  // messages and rules are word for word those of tools/pgvector-filter-recall/src/connection.mjs, so one pg.env
  // is accepted by both tools or refused by both with the same text (test/cross-tool-pg.test.mjs).
  if (target === 'pgvector') {
    if (!schemeFits(target, uri)) throw new Error(`the PG_URI from ${source} is not a postgres:// or postgresql:// URI`);
    if (!namesExplicitPgTarget(uri)) throw new Error(`the PG_URI from ${source} must name a host, a port and a database (postgresql://user:password@host:port/db), each once`);
    return { uri, source };
  }
  if (!schemeFits(target, uri)) throw new Error(`refused: the ${target} connection string from ${source} does not start with ${SCHEMES[target]}`);
  if (!MONGO_HOSTS.exec(String(uri))?.[1]?.trim()) throw new Error(`refused: the ${target} connection string from ${source} names no host; write the host into the connection string`);
  return { uri, source };
}

// MongoDB: the driver's host list between `//` (or the `@`) and the next `/` or `?` must not be empty.
const MONGO_HOSTS = /^[^/]+:\/\/(?:[^:@]*(?::[^@]*)?@)?((?!:)[^/?@]*)/;

// The driver fills a host, port or database the URI leaves out from PGHOST / PGPORT / PGDATABASE (or its own
// defaults), so a truncated URI (`postgresql://`, `postgresql://host/db`) could write into another database or
// server. All three must be in the URI itself, read the way the pinned driver (pg-connection-string 2.14.1) reads
// them: the host is a host= query parameter, else the URI's host; the port a port= parameter, else the URI's
// port; the database the URI's path. The driver takes the LAST of repeated parameters, so a URI repeating
// host, port, dbname or database is refused rather than guessed. A URI that does not parse is refused too.
// (The same function as in tools/pgvector-filter-recall/src/connection.mjs; each tool stays installable on its own.)
function namesExplicitPgTarget(uri) {
  let u;
  try { u = new URL(uri); } catch { return false; }
  if (['host', 'port', 'dbname', 'database'].some((k) => u.searchParams.getAll(k).length > 1)) return false;
  const host = u.searchParams.get('host') || u.hostname;
  const port = u.searchParams.get('port') || u.port;
  return host !== '' && port !== '' && u.pathname.slice(1) !== '';
}

// The connection files this run could read, for the output guard (a report must never overwrite one of them).
export function connectionFiles({ env = process.env, connectionFile = null } = {}) {
  return [connectionFile, ...Object.values(TARGET_KEYS).map((s) => env[s.fileVar])].filter((f) => typeof f === 'string' && f.trim() !== '');
}

// True when a connection for `target` is configured at all (its URI variable or its file variable is set, even to
// an empty value), whether or not it resolves. The live tests skip an unconfigured target and FAIL a configured
// one that does not resolve.
export function isConfigured(target, env = process.env) {
  const spec = TARGET_KEYS[target];
  return Boolean(spec && (env[spec.key] !== undefined || env[spec.fileVar] !== undefined));
}

// Safe to print: the scheme and a kind label. No user, no password, no host, no path, no query string.
// The host is deliberately not reported: the driver decides which host it connects to (pg, for one, honours a
// `host=` query parameter over the host in the authority), so a host parsed here could name the wrong server.
// The scheme field is only ever a supported `scheme://` prefix; a setting without one (a password pasted by
// mistake, a typo) gets constant labels, so it never reaches a log or a receipt.
const SUPPORTED = /^(mongodb\+srv|mongodb|postgresql|postgres):\/\//i;
export function describe(uri) {
  const m = SUPPORTED.exec(String(uri));
  if (!m) return { scheme: 'unsupported', kind: 'unsupported' };
  const scheme = m[1].toLowerCase();
  let host = '';
  try {
    host = new URL('http://' + String(uri).slice(m[0].length)).host;
  } catch { /* no label from the host */ }
  const kind = scheme === 'mongodb+srv' || (scheme === 'mongodb' && /\.mongodb\.net(:\d+)?$/i.test(host)) ? 'atlas-cloud'
    : scheme === 'mongodb' ? 'mongodb (Atlas Local or self-managed)'
      : 'postgres';
  return { scheme, kind };
}

// True when `uri` starts with a scheme the given target's driver accepts.
export function schemeFits(target, uri) {
  const m = SUPPORTED.exec(String(uri));
  if (!m) return false;
  return target === 'atlas' ? m[1].toLowerCase().startsWith('mongodb') : m[1].toLowerCase().startsWith('postgres');
}
