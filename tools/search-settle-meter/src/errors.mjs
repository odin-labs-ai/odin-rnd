// Error text that may reach stderr, a report or a receipt. A driver's own message can quote the host, the user or a
// socket path taken from the connection string, so it is never passed on: only the error's class name and code
// (constant tokens the driver chooses, such as ECONNREFUSED or 42P06) are kept. Messages the meter writes itself are
// MeterErrors and pass through unchanged.
export class MeterError extends Error {}

const NAME = /^[A-Za-z]{1,60}$/;
const CODE = /^[A-Za-z0-9_]{1,40}$/;

export function driverFailure(adapter, step, e) {
  if (e instanceof MeterError) return e;
  const parts = [];
  if (typeof e?.name === 'string' && NAME.test(e.name) && e.name !== 'Error') parts.push(e.name);
  const code = e?.code;
  if ((typeof code === 'string' && CODE.test(code)) || Number.isSafeInteger(code)) parts.push(String(code));
  return new MeterError(`${adapter} ${step} failed${parts.length ? ` (${parts.join(' ')})` : ''}; the driver's message is not printed because it can quote the connection string`);
}
