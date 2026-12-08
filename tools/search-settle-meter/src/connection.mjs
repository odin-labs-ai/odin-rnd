// Connection resolution. A connection string is a secret: it comes from the environment or from a
// KEY=VALUE file read inside the program, NEVER from the command line (argv is visible to every local
// process and lands in shell history). describe() is the only form that reaches a log or a receipt.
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

export function resolveUri(target, { env = process.env, readFile = (p) => readFileSync(p, 'utf8'), connectionFile = null } = {}) {
  const spec = TARGET_KEYS[target];
  if (!spec) throw new Error(`unknown target '${target}' (known: ${Object.keys(TARGET_KEYS).join(', ')})`);
  const file = connectionFile || env[spec.fileVar];
  // Two sources would let an ambient URI silently point the meter at a different database than the file the
  // operator chose. Refuse before connecting; the message names the sources, never a value.
  if (env[spec.key] && file) {
    throw new Error(`two connection sources (env ${spec.key} and ${connectionFile ? '--connection-file' : `env ${spec.fileVar}`}); unset one`);
  }
  if (env[spec.key]) return { uri: env[spec.key], source: `env ${spec.key}` };
  if (file) {
    const vals = parseEnvFile(readFile(file));
    if (!vals[spec.key]) throw new Error(`connection file has no ${spec.key}= line`);
    return { uri: vals[spec.key], source: connectionFile ? '--connection-file' : `env ${spec.fileVar}` };
  }
  throw new Error(`no connection: set ${spec.key}, or ${spec.fileVar} (a KEY=VALUE file holding ${spec.key}=...), or pass --connection-file`);
}

// True when a connection for `target` is configured at all (its URI variable or its file variable is set),
// whether or not it resolves. The live tests skip an unconfigured target and FAIL a configured one that does not
// resolve.
export function isConfigured(target, env = process.env) {
  const spec = TARGET_KEYS[target];
  return Boolean(spec && (env[spec.key] || env[spec.fileVar]));
}

// Safe to print: scheme, host[:port] and a kind label. No user, no password, no path, no query string.
// The scheme field is only ever a supported `scheme://` prefix; a setting without one (a password pasted by
// mistake, a typo) gets constant labels for scheme, host and kind, so it never reaches a log or a receipt. For a
// supported prefix, host is what URL parsing finds after it (user and password are dropped).
const SUPPORTED = /^(mongodb\+srv|mongodb|postgresql|postgres):\/\//i;
export function describe(uri) {
  const m = SUPPORTED.exec(String(uri));
  if (!m) return { scheme: 'unsupported', host: 'unparsed', kind: 'unsupported' };
  const scheme = m[1].toLowerCase();
  let host = 'unparsed';
  try {
    host = new URL('http://' + String(uri).slice(m[0].length)).host;
  } catch { /* keep 'unparsed' */ }
  const kind = scheme === 'mongodb+srv' || (scheme === 'mongodb' && /\.mongodb\.net(:\d+)?$/i.test(host)) ? 'atlas-cloud'
    : scheme === 'mongodb' ? 'mongodb (Atlas Local or self-managed)'
      : 'postgres';
  return { scheme, host, kind };
}

// True when `uri` starts with a scheme the given target's driver accepts.
export function schemeFits(target, uri) {
  const m = SUPPORTED.exec(String(uri));
  if (!m) return false;
  return target === 'atlas' ? m[1].toLowerCase().startsWith('mongodb') : m[1].toLowerCase().startsWith('postgres');
}
