// Writes a synthetic Claude Code session file of a chosen size, for tests and
// measurements of the trace replay page. Every word is generated here; no real
// session is read. The same arguments always write the same bytes.
//   node scripts/trace-synthetic.mjs <MiB> <output file> [dense]
import { closeSync, openSync, writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const CANARY = 'synthetic-canary-7f3a';
// The arrow makes a browser store the text at two bytes a character, as real sessions often do.
const WORDS = '→ read write check test build parse value result window search file line event the a of and to in'.split(' ');

// Small deterministic generator (mulberry32).
function random(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Yields JSON lines totalling at most `bytes`. One tool result, 20 lines before the end, is flagged as failed. */
export function* syntheticLines(bytes, { dense = false } = {}) {
  const next = random(20261222);
  const words = count => Array.from({ length: count }, () => WORDS[Math.floor(next() * WORDS.length)]).join(' ');
  // `dense` keeps every record short, which gives the most events per byte.
  const size = dense ? () => 2 : () => next() < 0.1 ? 4000 : 40 + Math.floor(next() * 400);
  const stamp = i => new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
  const row = (i, type, content) => JSON.stringify({ type, timestamp: stamp(i), message: { content } }) + '\n';
  const line = (i, failed = false) => {
    const turn = Math.floor(i / 3), id = 'call-' + turn;
    if (failed) return row(i, 'user', [{ type: 'tool_result', tool_use_id: id, content: 'Planted failure ' + CANARY, is_error: true }]);
    if (i % 3 === 0) return row(i, 'assistant', [{ type: 'text', text: words(size()) }]);
    if (i % 3 === 1) return row(i, 'assistant', [{ type: 'tool_use', id, name: 'Read', input: { path: '/example/' + turn } }]);
    return row(i, 'user', [{ type: 'tool_result', tool_use_id: id, content: words(size()) }]);
  };
  const tail = 64 * 1024;
  let used = 0, i = 0;
  for (; ; i++) {
    const text = line(i);
    const length = Buffer.byteLength(text);
    if (used + length > bytes - tail) break;
    used += length;
    yield text;
  }
  // Finish the turn, so the failed result has the tool call it belongs to.
  for (; i % 3 !== 2; i++) yield line(i);
  yield line(i, true);
  for (let end = i + 20; ++i <= end;) yield row(i, 'assistant', [{ type: 'text', text: 'After the planted failure.' }]);
}

export function writeSynthetic(path, mebibytes, options) {
  const out = openSync(path, 'w');
  let batch = '', lines = 0, failureLine = 0;
  try {
    for (const text of syntheticLines(mebibytes * 1024 * 1024, options)) {
      lines++; batch += text;
      if (text.includes(CANARY)) failureLine = lines;
      if (batch.length > 1024 * 1024) { writeSync(out, batch); batch = ''; }
    }
    writeSync(out, batch);
  } finally { closeSync(out); }
  return { lines, failureLine };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [size, path, shape] = process.argv.slice(2);
  if (!(Number(size) > 0) || !path) { console.error('Usage: node scripts/trace-synthetic.mjs <MiB> <output file> [dense]'); process.exit(1); }
  console.log(JSON.stringify({ path, ...writeSynthetic(path, Number(size), { dense: shape === 'dense' }) }));
}
