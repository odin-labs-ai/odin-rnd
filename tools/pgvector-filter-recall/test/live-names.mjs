// Test-only helpers for live.test.mjs (kept apart so an offline test can check them without loading the live tests).

// Names the probe's scratch schema in a test diagnostic: confirmed created (remove it when done), or a CREATE SCHEMA
// without a confirmed result (schemaCreated null: inspection only, it may belong to another session).
export function nameScratch(t, r, schema) {
  if (r?.schemaCreated) t.diagnostic(`scratch schema left in place: ${schema} (README section Cleanup)`);
  else if (r?.schemaCreated === null) t.diagnostic(`attempted scratch schema ${schema}: CREATE SCHEMA ended without a confirmed result; inspect only, remove nothing unless ownership is confirmed independently (README section Cleanup)`);
}

// The live shadow test never replays a prior setting. It reads the role's per-database search_path in THIS database
// (null when none is set) before any CREATE or ALTER and refuses when one exists, a leftover pgfrshadow_ path from
// an overlapping run included. Its cleanup is RESET only, and the readback must be null.
export const ROLE_PATH = "SELECT pg_catalog.substr(c, 13) AS v FROM pg_catalog.pg_db_role_setting s CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) AS c WHERE s.setrole OPERATOR(pg_catalog.=) (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) CURRENT_USER) AND s.setdatabase OPERATOR(pg_catalog.=) (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname OPERATOR(pg_catalog.=) pg_catalog.current_database()) AND pg_catalog.starts_with(c, 'search_path='::pg_catalog.text)";
export const ROLE_PATH_REFUSED = 'this role already has a per-database search_path in this database; run the live test on a throwaway database';
export function refuseExistingRolePath(prior) { if (prior !== null) throw new Error(ROLE_PATH_REFUSED); }
export const resetFailedDiagnostic = ({ db, shadow }) => `the role's per-database search_path was NOT reset: database ${db}, shadow schema ${shadow} still first on it. Reset it by hand: ALTER ROLE CURRENT_USER IN DATABASE ${db} RESET search_path`;
