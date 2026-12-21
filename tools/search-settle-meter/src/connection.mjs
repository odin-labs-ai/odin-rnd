// Connection resolution. A connection string is a secret: it comes from the environment or from a
// KEY=VALUE file read inside the program, NEVER from the command line (argv is visible to every local
// process and lands in shell history). describe() is the only form that reaches a log or a receipt.
// Nothing here opens a network connection: resolveUri reads at most the one connection file.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

// Reads a connection file through ONE descriptor: opened non-blocking (a named pipe with no writer would otherwise
// wait forever), refused unless it is a regular file, and read from that same descriptor. Returns the text and the
// file's device + inode, so the report guard can protect the file that was actually read, even if its pathname is
// replaced afterwards.
export function readConnectionFile(p) {
  const fd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { notRegular: true });
    return { text: readFileSync(fd, 'utf8'), dev: st.dev, ino: st.ino };
  } finally { closeSync(fd); }
}

export const TARGET_KEYS = {
  atlas: { key: 'ATLAS_URI', fileVar: 'ATLAS_CONNECTION_FILE' },
  pgvector: { key: 'PG_URI', fileVar: 'PG_CONNECTION_FILE' },
  elasticsearch: { key: 'ES_URI', fileVar: 'ES_CONNECTION_FILE' },
  opensearch: { key: 'OS_URI', fileVar: 'OS_CONNECTION_FILE' },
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
// The scheme is matched ANYWHERE in an argument (`--connection-filepostgresql://…` included), the same rule as
// tools/pgvector-filter-recall. http:// and https:// are refused too (the elasticsearch and opensearch targets carry
// basic-auth credentials inside such a URI); no option of this tool takes a URL, so nothing legitimate is lost.
export const argvCarriesSecret = (argv) => argv.some((a) => /(postgres(ql)?|mongodb(\+srv)?|https?):\/\//i.test(a));

const SCHEMES = { atlas: 'mongodb:// or mongodb+srv://', pgvector: 'postgresql:// or postgres://' };
const HTTP_TARGETS = ['elasticsearch', 'opensearch'];
const blank = (v) => typeof v === 'string' && v.trim() === '';

// Every refusal below is exit 2 in the CLI and uses a constant message that names the setting, never its value or
// the path it holds. A setting that was given but cannot be used is refused; it never falls back to another source,
// and a URI that names no host (pgvector: no host, port or database) is refused before any client exists.
// Returns { uri, source, fileId }: fileId is the { dev, ino } of the connection file that was read (null for a URI
// variable, or when an injected readFile returns plain text).
export function resolveUri(target, { env = process.env, readFile = readConnectionFile, connectionFile = null } = {}) {
  const spec = TARGET_KEYS[target];
  if (!spec) throw new Error(`unknown target (known: ${Object.keys(TARGET_KEYS).join(', ')})`);
  const fromFlag = connectionFile !== null && connectionFile !== undefined;
  if (fromFlag && (typeof connectionFile !== 'string' || blank(connectionFile))) throw new Error('--connection-file is empty; name a KEY=VALUE file or leave the option out');
  for (const k of [spec.key, spec.fileVar]) {
    if (blank(env[k])) throw new Error(`${k} is set but empty; unset it or give it a value`);
  }
  // Two connection FILES (the flag and the target's file variable) are two sources too: refused before either is
  // read, so the meter never silently picks one of two stores.
  if (fromFlag && env[spec.fileVar] !== undefined) {
    throw new Error(`two connection sources (--connection-file and env ${spec.fileVar}); unset one`);
  }
  const file = fromFlag ? connectionFile : env[spec.fileVar];
  // Two sources would let an ambient URI silently point the meter at a different database than the file the
  // operator chose. Refuse before connecting; the message names the sources, never a value.
  if (env[spec.key] !== undefined && file !== undefined) {
    throw new Error(`two connection sources (env ${spec.key} and ${fromFlag ? '--connection-file' : `env ${spec.fileVar}`}); unset one`);
  }
  let uri;
  let source;
  let fileId = null;
  if (env[spec.key] !== undefined) {
    uri = env[spec.key];
    source = `env ${spec.key}`;
  } else if (file !== undefined) {
    const from = fromFlag ? '--connection-file' : spec.fileVar;
    let text;
    // Constant message, no cause: a URI put into the file variable by mistake would otherwise reach stderr inside
    // the filesystem error (which names the path it tried to open).
    try {
      const got = readFile(file);
      if (typeof got === 'string') text = got;
      else { text = got.text; fileId = { dev: got.dev, ino: got.ino }; }
    } catch (e) {
      if (e?.notRegular) throw new Error(`refused: the file named by ${from} is not a regular file`);
      throw new Error(`could not read the file named by ${from}`);
    }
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
    const problem = pgTargetProblem(uri);
    if (problem === 'control') throw new Error(`the PG_URI from ${source} contains a tab, carriage return or line feed; remove it`);
    if (problem === 'params') throw new Error(`the PG_URI from ${source} carries a query parameter other than host, port or sslmode; remove it`);
    if (problem === 'target') throw new Error(`the PG_URI from ${source} must name a host, a port and a database (postgresql://user:password@host:port/db), each once`);
    return { uri, source, fileId };
  }
  if (HTTP_TARGETS.includes(target)) {
    if (!schemeFits(target, uri)) throw new Error(`the ${spec.key} from ${source} is not an http:// or https:// URI`);
    const problem = httpUriProblem(uri);
    if (problem === 'control') throw new Error(`the ${spec.key} from ${source} contains a space or a control character; remove it`);
    if (problem === 'shape') throw new Error(`the ${spec.key} from ${source} must be http(s)://[user:password@]host[:port] with no path, query or fragment; percent-encode a '/', '?', '#' or '@' in the password`);
    if (problem === 'port') throw new Error(`the ${spec.key} from ${source} names port 0 or a port that Node's fetch refuses to connect to (the fetch standard's bad-port list, for example 6000); serve the store on another port`);
    if (problem === 'userinfo') throw new Error(`the ${spec.key} from ${source} has a user or password that does not decode (a malformed %-escape, or a ':' in the user name)`);
    return { uri, source, fileId };
  }
  if (!schemeFits(target, uri)) throw new Error(`refused: the ${target} connection string from ${source} does not start with ${SCHEMES[target]}`);
  if (!MONGO_HOSTS.exec(String(uri))?.[1]?.trim()) throw new Error(`refused: the ${target} connection string from ${source} names no host; write the host into the connection string`);
  return { uri, source, fileId };
}

// MongoDB: the driver's host list between `//` (or the `@`) and the next `/` or `?` must not be empty.
const MONGO_HOSTS = /^[^/]+:\/\/(?:[^:@]*(?::[^@]*)?@)?((?!:)[^/?@]*)/;

// The driver fills a host, port or database the URI leaves out from PGHOST / PGPORT / PGDATABASE (or its own
// defaults), so a truncated URI (`postgresql://`, `postgresql://host/db`) could write into another database or
// server. All three must be in the URI itself, read the way the pinned driver (pg-connection-string 2.14.1) reads
// them: the host is a host= query parameter, else the URI's host; the port a port= parameter, else the URI's
// port; the database the URI's path. Each of host and port appears ONCE across the authority and the query (a
// host= parameter would silently win over the authority's host), the port is a decimal 1-65535, and no query
// parameter appears twice (the driver takes the last). A URI that does not parse is refused too.
// The only query parameters passed on to the driver are host, port and sslmode. Any other (options=,
// statement_timeout=, sslrootcert=, application_name=, dbname= ...) is refused: node-postgres lets
// connection-string settings override the client's own, so a parameter could switch off the session timeouts.
// (The same function and messages as tools/pgvector-filter-recall/src/connection.mjs; each tool stays installable
// on its own, and test/cross-tool-pg.test.mjs feeds both the same URIs.)
const PG_PARAMS = ['host', 'port', 'sslmode'];
// null when the URI names one host, one port (1-65535) and a database, else 'control', 'params' or 'target'.
function pgTargetProblem(uri) {
  // A tab, CR or LF anywhere is refused before parsing: URL parsing strips them, but the driver re-encodes the
  // ORIGINAL string (when it holds a space or a malformed `%`), keeping them inside a key, so `por<TAB>t=` would be
  // `port` here and not for the driver, which would then take PGPORT.
  if (/[\t\r\n]/.test(uri)) return 'control';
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

// Elasticsearch / OpenSearch: the URI names the server's root and nothing else, http(s)://[user:password@]host[:port]
// with at most a trailing `/`. The raw string is checked, because URL parsing drops an empty query or fragment
// (`http://h/?` has search ''), and a path or query would be silently ignored or re-targeted by the adapter (which
// always builds its own paths from the origin). A user name and password, if present, are percent-decoded and sent as
// an HTTP basic Authorization header; they never appear in a request URL (Node's fetch refuses a URL with
// credentials). A port Node's fetch never connects to is refused here too, so it is exit 2 before any report file
// is claimed rather than a setup failure: port 0, and the fetch standard's "bad port" list, which Node's fetch
// (undici) enforces by failing the request with a TypeError whose only reason is "bad port"
// (https://fetch.spec.whatwg.org/#bad-port). null when usable, else 'control', 'shape', 'port' or 'userinfo'.
export const FETCH_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111,
  113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);
export function httpUriProblem(uri) {
  const s = String(uri);
  if (/[\x00-\x20\x7f]/.test(s)) return 'control';
  if (!/^https?:\/\/[^/?#]+\/?$/i.test(s)) return 'shape';
  let u;
  try { u = new URL(s); } catch { return 'shape'; }
  if (u.hostname === '' || u.pathname !== '/' || u.search !== '' || u.hash !== '') return 'shape';
  // u.port is the parsed port ('' for the scheme's default), so `:06000` is 6000 here as it is for fetch.
  if (u.port !== '' && (Number(u.port) === 0 || FETCH_BLOCKED_PORTS.has(Number(u.port)))) return 'port';
  try {
    if (decodeURIComponent(u.username).includes(':')) return 'userinfo';
    decodeURIComponent(u.password);
  } catch { return 'userinfo'; }
  return null;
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
const SUPPORTED = /^(mongodb\+srv|mongodb|postgresql|postgres|https|http):\/\//i;
// For http(s) the URI cannot tell Elasticsearch from OpenSearch, so the kind is the target the caller names; without
// an http target an http(s) URI gets the constant labels too.
export function describe(uri, target = null) {
  const m = SUPPORTED.exec(String(uri));
  if (!m) return { scheme: 'unsupported', kind: 'unsupported' };
  const scheme = m[1].toLowerCase();
  if (scheme.startsWith('http') && !HTTP_TARGETS.includes(target)) return { scheme: 'unsupported', kind: 'unsupported' };
  let host = '';
  try {
    host = new URL('http://' + String(uri).slice(m[0].length)).host;
  } catch { /* no label from the host */ }
  const kind = scheme === 'mongodb+srv' || (scheme === 'mongodb' && /\.mongodb\.net(:\d+)?$/i.test(host)) ? 'atlas-cloud'
    : scheme === 'mongodb' ? 'mongodb (Atlas Local or self-managed)'
      : scheme.startsWith('postgres') ? 'postgres'
        : target;
  return { scheme, kind };
}

// True when `uri` starts with a scheme the given target's driver accepts.
const SCHEME_PREFIX = { atlas: 'mongodb', pgvector: 'postgres', elasticsearch: 'http', opensearch: 'http' };
export function schemeFits(target, uri) {
  const m = SUPPORTED.exec(String(uri));
  if (!m || !SCHEME_PREFIX[target]) return false;
  return m[1].toLowerCase().startsWith(SCHEME_PREFIX[target]);
}
