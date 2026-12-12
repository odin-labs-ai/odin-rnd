// A store simulated in memory: each write becomes searchable `lagMs(id)` after it was acknowledged, on the
// injected clock. Used by the unit tests and by `--target simulated` to show what the report looks like
// without a database. Never a measurement of anything real.
export function simulatedAdapter({ lagMs = () => 0, now }) {
  const visibleAt = new Map();
  return {
    name: 'simulated',
    async setup() { return { indexReadyMs: 0, details: { note: 'simulated store, not a measurement' } }; },
    async write(id) { visibleAt.set(id, now() + lagMs(id)); },
    async probe(id) { return visibleAt.has(id) && now() >= visibleAt.get(id); },
    async teardown() { visibleAt.clear(); },
  };
}

// A deterministic fake clock: sleep() advances time instead of waiting.
export function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}
