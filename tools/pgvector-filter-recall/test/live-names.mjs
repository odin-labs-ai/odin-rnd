// Test-only helper for live.test.mjs (kept apart so an offline test can check it without loading the live tests).
// Names the probe's scratch schema in a test diagnostic: confirmed created (remove it when done), or a CREATE SCHEMA
// without a confirmed result (schemaCreated null: inspection only, it may belong to another session).
export function nameScratch(t, r, schema) {
  if (r?.schemaCreated) t.diagnostic(`scratch schema left in place: ${schema} (README section Cleanup)`);
  else if (r?.schemaCreated === null) t.diagnostic(`attempted scratch schema ${schema}: CREATE SCHEMA ended without a confirmed result; inspect only, remove nothing unless ownership is confirmed independently (README section Cleanup)`);
}
