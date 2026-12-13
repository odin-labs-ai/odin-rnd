// Shared by the pg fakes (not itself a test file): the answers a correctly configured meter session gives to the
// statements setup runs before its DDL. `SHOW <setting>`, the qualified extension read (version and schema) and the
// qualified server-version read. Returns { rows } for those statements, else null (the fake goes on).
export const SESSION_SHOWN = { lock_timeout: '30s', statement_timeout: '190s', search_path: 'pg_catalog,public' }; // as PostgreSQL echoes the startup value (no space)

export function sessionAnswer(sql, { show = {}, ext = '0.8.0', nspname = 'public', server = '17' } = {}) {
  const m = /^SHOW (\w+)$/.exec(sql);
  if (m) return { rows: [{ [m[1]]: { ...SESSION_SHOWN, ...show }[m[1]] }] };
  if (sql.startsWith('SELECT e.extversion')) return { rows: ext ? [{ extversion: ext, nspname }] : [] };
  if (sql.startsWith('SELECT pg_catalog.current_setting')) return { rows: [{ v: server }] };
  return null;
}
