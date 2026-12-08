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
  if (env[spec.key]) return { uri: env[spec.key], source: `env ${spec.key}` };
  const file = connectionFile || env[spec.fileVar];
  if (file) {
    const vals = parseEnvFile(readFile(file));
    if (!vals[spec.key]) throw new Error(`connection file has no ${spec.key}= line`);
    return { uri: vals[spec.key], source: connectionFile ? '--connection-file' : `env ${spec.fileVar}` };
  }
  throw new Error(`no connection: set ${spec.key}, or ${spec.fileVar} (a KEY=VALUE file holding ${spec.key}=...), or pass --connection-file`);
}

// Safe to print: scheme, host[:port] and a kind label. No user, no password, no path, no query string.
export function describe(uri) {
  const scheme = uri.split(':')[0];
  let host = 'unparsed';
  try {
    host = new URL(uri.replace(/^mongodb(\+srv)?:/, 'http:').replace(/^postgres(ql)?:/, 'http:')).host;
  } catch { /* keep 'unparsed' */ }
  const kind = /^mongodb\+srv:/.test(uri) || /\.mongodb\.net(:\d+)?$/i.test(host) ? 'atlas-cloud'
    : /^mongodb:/.test(uri) ? 'mongodb (Atlas Local or self-managed)'
      : 'postgres';
  return { scheme, host, kind };
}
