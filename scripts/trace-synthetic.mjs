// Writes a synthetic Claude Code session file of a chosen size, the same bytes every time,
// for tests of the trace replay page. No real session is read.
import { closeSync, openSync, writeSync } from 'node:fs';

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

/** Yields at most `bytes` (64 KiB or more) of JSON lines. One tool result, 20 lines before the end, is flagged as failed. */
export function* syntheticLines(bytes) {
  const next = random(20261222);
  const words = count => Array.from({ length: count }, () => WORDS[Math.floor(next() * WORDS.length)]).join(' ');
  const size = () => next() < 0.1 ? 4000 : 40 + Math.floor(next() * 400);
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

export function writeSynthetic(path, mebibytes) {
  const out = openSync(path, 'w');
  let batch = '', lines = 0, failureLine = 0;
  const write = () => {
    // One call may write only part of its bytes.
    const bytes = Buffer.from(batch);
    for (let done = 0; done < bytes.length;) {
      const written = writeSync(out, bytes, done);
      if (!written) throw new Error('The synthetic file could not be written: no bytes were taken.');
      done += written;
    }
    batch = '';
  };
  try {
    for (const text of syntheticLines(mebibytes * 1024 * 1024)) {
      lines++; batch += text;
      if (text.includes(CANARY)) failureLine = lines;
      if (batch.length > 1024 * 1024) write();
    }
    write();
  } finally { closeSync(out); }
  return { lines, failureLine };
}
