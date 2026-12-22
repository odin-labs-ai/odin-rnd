// Bounded, read-only adapters for JSONL session records. Never execute tool content.
// Measured limits: docs/agent-trace-replay-measurements.json says how they were chosen.
export const MAX_BYTES = 64 * 1024 * 1024;
export const MAX_LINES = 250000;
export const MAX_LINE_CHARS = 8 * 1024 * 1024;
export const MAX_EVENTS = 250000;
export const MAX_EVENT_CHARS = 128 * 1024;
export const MAX_TOTAL_CHARS = 64 * 1024 * 1024;
export const MAX_DEPTH = 64;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' ? value : '';
const display = value => {
  if (typeof value === 'string') return value;
  // Walk iteratively before serialization: compact JSON avoids indentation
  // amplification, and the explicit depth bound avoids recursive stack failure.
  const pending = [[value, 0]];
  while (pending.length) {
    const [item, depth] = pending.pop();
    if (item !== null && typeof item === 'object') {
      if (depth > MAX_DEPTH) throw new Error('Structured tool content exceeds the 64-level nesting limit.');
      for (const child of Object.values(item)) pending.push([child, depth + 1]);
    }
  }
  return JSON.stringify(value ?? null);
};
const text = blocks => typeof blocks === 'string' ? blocks : Array.isArray(blocks)
  ? blocks.filter(object).filter(b => ['text', 'input_text', 'output_text'].includes(b.type)).map(b => string(b.text)).join('\n') : '';
// Claude tool_result's documented is_error flag only; Codex outcomes remain unknown.
const failure = p => p.is_error === true;

/** Preserve file order and original line numbers, including missing/bad timestamps.
 * One Claude message may emit multiple events. Unsupported lines remain counted.
 * Codex event_msg and response_item may mirror a message: retain both as recorded.
 */
export function parseTrace(source) {
  if (typeof source !== 'string') throw new Error('Choose a UTF-8 JSONL text file.');
  if (new TextEncoder().encode(source).length > MAX_BYTES) throw new Error('File exceeds the 64 MiB limit.');
  const reader = createTraceReader();
  reader.push(source.replace(/^\uFEFF/, ''));
  return reader.finish();
}

/** The same parser, fed decoded text in pieces of any size. A piece may end in
 * the middle of a line; finish() reads the last line and links the tool results.
 */
export function createTraceReader() {
  const events = [], diagnostics = [], formats = new Set();
  let records = 0, unsupported = 0, malformed = 0, normalizedChars = 0;
  let lineCount = 0, partial = [], partialChars = 0;
  const add = (line, format, row, kind, body, extra = {}) => {
    if (events.length >= MAX_EVENTS) throw new Error('Trace exceeds the 250,000-event limit.');
    const rawTimestamp = string(row.timestamp);
    const chars = body.length + string(extra.tool).length + string(extra.callId).length + rawTimestamp.length;
    if (chars > MAX_EVENT_CHARS) throw new Error('Normalized event exceeds the 128 Ki-character limit.');
    normalizedChars += chars;
    if (normalizedChars > MAX_TOTAL_CHARS) throw new Error('Normalized trace exceeds the 64 Mi-character limit.');
    formats.add(format);
    events.push({ id: events.length, line, format, kind, timestamp: rawTimestamp,
      validTimestamp: rawTimestamp !== '' && Number.isFinite(Date.parse(rawTimestamp)), text: body, ...extra });
  };
  const readLine = source => {
    const line = ++lineCount;
    if (line > MAX_LINES) throw new Error('File exceeds the 250,000-line limit.');
    if (!source.trim()) return;
    records++;
    let row;
    try { row = JSON.parse(source); } catch { malformed++; diagnostics.push({ line, reason: 'Invalid JSON' }); return; }
    if (!object(row)) { malformed++; diagnostics.push({ line, reason: 'Expected a JSON object' }); return; }
    const before = events.length;
    if (['user', 'assistant'].includes(row.type) && object(row.message)) {
      const content = row.message.content;
      if (typeof content === 'string' && content) add(line, 'Claude Code', row, row.type, content);
      if (Array.isArray(content)) for (const [blockIndex, block] of content.entries()) {
        if (!object(block)) continue;
        if (['text', 'input_text', 'output_text'].includes(block.type) && typeof block.text === 'string' && block.text) {
          add(line, 'Claude Code', row, row.type, block.text, { block: blockIndex + 1 });
        } else if (block.type === 'tool_use' && typeof block.name === 'string') {
          add(line, 'Claude Code', row, 'tool call', display(block.input), { tool: block.name, callId: string(block.id), block: blockIndex + 1 });
        } else if (block.type === 'tool_result') {
          const parts = Array.isArray(block.content) ? block.content : null;
          const value = typeof block.content === 'string' ? block.content : parts
            ? parts.map(part => object(part) && part.type === 'text' ? string(part.text) : '[Non-text result omitted]').join('\n') : '[No text result]';
          add(line, 'Claude Code', row, 'tool result', value, { callId: string(block.tool_use_id), failed: failure(block), block: blockIndex + 1 });
        }
      }
    } else if (row.type === 'result' && typeof row.result === 'string') {
      add(line, 'Claude Code', row, 'result', row.result);
    } else if (row.type === 'system' && typeof row.subtype === 'string') {
      add(line, 'Claude Code', row, 'system', row.subtype + (typeof row.content === 'string' ? '\n' + row.content : ''));
    } else if (object(row.payload)) {
      const p = row.payload;
      if (row.type === 'session_meta') {
        add(line, 'Codex', row, 'session', 'Session ' + (string(p.id) || '(no id)') + (p.cwd ? '\nWorking directory: ' + string(p.cwd) : ''));
      } else if (row.type === 'response_item') {
        if (p.type === 'message' && ['user', 'assistant', 'developer', 'system'].includes(p.role) && text(p.content)) {
          add(line, 'Codex', row, p.role, text(p.content));
        } else if (p.type === 'function_call' && typeof p.name === 'string') {
          add(line, 'Codex', row, 'tool call', display(p.arguments), { tool: p.name, callId: string(p.call_id) });
        } else if (p.type === 'function_call_output') {
          add(line, 'Codex', row, 'tool result', display(p.output), { callId: string(p.call_id) });
        }
      } else if (row.type === 'event_msg' && ['user_message', 'agent_message'].includes(p.type) && typeof p.message === 'string') {
        add(line, 'Codex', row, p.type === 'user_message' ? 'user' : 'assistant', p.message);
      }
    }
    if (before === events.length) { unsupported++; diagnostics.push({ line, reason: 'Unsupported record or content' }); }
  };
  const keep = piece => {
    partialChars += piece.length;
    if (partialChars > MAX_LINE_CHARS) throw new Error('One line exceeds the 8 Mi-character limit.');
    if (piece) partial.push(piece);
  };
  const push = source => {
    let start = 0;
    for (let end = source.indexOf('\n'); end !== -1; end = source.indexOf('\n', start)) {
      keep(source.slice(start, end));
      // A carriage return before the newline is JSON whitespace, so it needs no removal.
      const line = partial.join('');
      partial = []; partialChars = 0;
      readLine(line);
      start = end + 1;
    }
    keep(source.slice(start));
  };
  const finish = () => {
    if (partialChars) readLine(partial.join(''));
    partial = [];
    linkResults();
    return { events, diagnostics, records, malformed, unsupported, formats: [...formats] };
  };
  function linkResults() {
    // Correlate only within the same format, and only unambiguous ids. Reused ids
    // never guess a tool; result-before-call still works because linking is a second pass.
    const calls = new Map();
    for (const e of events) if (e.kind === 'tool call' && e.callId) {
      const key = e.format + ':' + e.callId;
      calls.set(key, calls.has(key) ? null : e);
    }
    for (const e of events) if (e.kind === 'tool result' && e.callId) {
      const call = calls.get(e.format + ':' + e.callId);
      if (call) {
        const chars = e.text.length + e.timestamp.length + e.callId.length + call.tool.length;
        if (chars > MAX_EVENT_CHARS) throw new Error('Normalized event exceeds the 128 Ki-character limit.');
        normalizedChars += call.tool.length;
        if (normalizedChars > MAX_TOTAL_CHARS) throw new Error('Normalized trace exceeds the 64 Mi-character limit.');
        e.tool = call.tool; e.callEventId = call.id;
      }
    }
  }
  return { push, finish };
}

/** A test for one event, so a long trace can be searched a slice at a time. */
export function eventMatcher(query = '', kind = '') {
  const needle = query.toLocaleLowerCase();
  return e => (!kind || e.kind === kind) && (!needle || [e.text, e.tool, e.callId, e.timestamp, e.format].filter(Boolean).join('\n').toLocaleLowerCase().includes(needle));
}
export function matchingEvents(events, query = '', kind = '') {
  return events.filter(eventMatcher(query, kind));
}

// Authored synthetic fixtures, not a recording of an Odin or customer session.
export const EXAMPLE = [
  { timestamp: '2026-12-14T09:00:00Z', type: 'session_meta', payload: { id: 'synthetic-example', cwd: '/example' } },
  { timestamp: '2026-12-14T09:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'Check the example tests and explain the result.' } },
  { timestamp: '2026-12-14T09:00:02Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'demo-1', arguments: '{"command":"example-test"}' } },
  { timestamp: '2026-12-14T09:00:03Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'demo-1', output: 'Example test: expected 3, received 2.' } },
  { timestamp: '2026-12-14T09:00:04Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The example test failed. No fix or successful rerun is recorded.' }] } },
  { timestamp: '2026-12-14T09:01:00Z', type: 'assistant', message: { content: [{ type: 'tool_use', id: 'demo-2', name: 'Read', input: { file_path: '/example/test.txt' } }] } },
  { timestamp: '2026-12-14T09:01:01Z', type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'demo-2', content: 'Synthetic Claude tool error. Tool contents are displayed, never run.', is_error: true }] } },
].map(row => JSON.stringify(row)).join('\n');
