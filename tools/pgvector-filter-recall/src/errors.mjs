// The probe's own messages are ProbeErrors: written here, constant or built from validated values, safe to print.
// Any other error (from the driver or the database) can quote the database name, the host or the user, so only
// its code reaches the report: a SQLSTATE (5 characters) or a node error code.
export class ProbeError extends Error {
  constructor(message) { super(message); this.name = 'ProbeError'; }
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
const NODE_CODE = /^[A-Z][A-Z0-9_]{1,39}$/;

export function errorText(e) {
  if (e instanceof ProbeError && e.message) return e.message;
  const code = typeof e?.code === 'string' && (SQLSTATE.test(e.code) || NODE_CODE.test(e.code)) ? e.code : 'no code';
  if (!e?.message) return `the run stopped on an error with no message (${code})`;
  return `the run stopped on a database or driver error (${code}); its message is not printed because it can name the database, host or user`;
}
