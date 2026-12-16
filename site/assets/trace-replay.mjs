import { parseTrace, matchingEvents, MAX_BYTES, EXAMPLE } from './trace-parser.mjs';

export function mountTraceViewer(document) {
const byId = id => document.getElementById(id);
let trace = null, visible = [], selected = 0, loadVersion = 0;
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const announce = message => { byId('trace-status').textContent = message; };

function renderSelection() {
  const event = visible[selected];
  byId('trace-previous').disabled = !event || selected === 0;
  byId('trace-next').disabled = !event || selected === visible.length - 1;
  byId('trace-position').textContent = event ? `Event ${selected + 1} of ${visible.length} matching events` : 'No matching events';
  const detail = byId('trace-detail');
  detail.replaceChildren();
  if (!event) { detail.append(el('p', 'No event selected.')); return; }
  detail.append(el('h3', `${event.kind}${event.tool ? ': ' + event.tool : ''}${event.failed ? ' — explicit failure' : ''}`));
  detail.append(el('p', `${event.format} · source line ${event.line}${event.block ? ", block " + event.block : ""} · ${event.timestamp || 'no timestamp'}${event.timestamp && !event.validTimestamp ? ' (invalid timestamp)' : ''}`, 'trace-meta'));
  if (event.callId) detail.append(el('p', 'Call ID: ' + event.callId, 'trace-meta'));
  if (event.kind === 'tool result' && event.callId && event.callEventId === undefined) detail.append(el('p', 'No unambiguous matching tool call in this file.', 'trace-warning'));
  detail.append(el('pre', event.text || '[Empty content]'));
  // A bounded window keeps large traces usable without thousands of DOM nodes.
  const start = Math.floor(selected / 40) * 40;
  const list = byId('trace-events');
  list.replaceChildren();
  byId('trace-window').textContent = `Showing matching events ${start + 1}–${Math.min(start + 40, visible.length)}. Use Previous/Next to step through the complete filtered trace.`;
  visible.slice(start, start + 40).forEach((e, offset) => {
    const button = el('button', `${start + offset + 1}. ${e.kind}${e.tool ? ': ' + e.tool : ''}${e.failed ? ' — failure' : ''} · line ${e.line}`);
    button.type = 'button';
    if (start + offset === selected) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => { selected = start + offset; renderSelection(); byId('trace-position').focus(); });
    const li = el('li'); li.append(button); list.append(li);
  });
}

function filter() {
  visible = matchingEvents(trace?.events ?? [], byId('trace-search').value, byId('trace-kind').value);
  selected = 0;
  byId('trace-events').replaceChildren();
  byId('trace-window').textContent = '';
  renderSelection();
}

function clear(message = 'Cleared. No trace loaded.') {
  loadVersion++;
  trace = null; visible = []; selected = 0;
  byId('trace-file').value = '';
  byId('trace-search').value = ''; byId('trace-kind').value = '';
  byId('trace-summary').textContent = '';
  byId('trace-diagnostics').replaceChildren();
  byId('trace-detail').replaceChildren();
  byId('trace-position').textContent = '';
  byId('trace-previous').disabled = true;
  byId('trace-next').disabled = true;
  byId('trace-events').replaceChildren(); byId('trace-window').textContent = '';
  byId('trace-workbench').hidden = true;
  announce(message);
}

function load(source, label) {
  const parsed = parseTrace(source);
  trace = parsed;
  byId('trace-workbench').hidden = false;
  byId('trace-summary').textContent = `${label}: ${parsed.records} nonblank records, ${parsed.events.length} displayed events, ${parsed.malformed} malformed, ${parsed.unsupported} unsupported. Formats: ${parsed.formats.join(', ') || 'none'}. Explicit Claude tool failures: ${parsed.events.filter(e => e.failed).length}.`;
  const diagnostics = byId('trace-diagnostics');
  diagnostics.replaceChildren();
  for (const d of parsed.diagnostics.slice(0, 40)) diagnostics.append(el('li', `Line ${d.line}: ${d.reason}`));
  if (parsed.diagnostics.length > 40) diagnostics.append(el('li', `${parsed.diagnostics.length - 40} more diagnostics; all are included in the counts above.`));
  filter();
  announce(parsed.events.length ? 'Trace loaded locally. Select an event to inspect it.' : 'No supported events found. Check the format and diagnostics.');
}

byId('trace-file').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  clear();
  if (!file) return;
  const version = loadVersion;
  try {
    if (file.size > MAX_BYTES) throw new Error('File exceeds the 2 MiB limit.');
    announce('Reading file locally…');
    const bytes = await file.arrayBuffer();
    if (version !== loadVersion) return;
    let source;
    try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error('File is not valid UTF-8. Choose a UTF-8 JSONL file.'); }
    load(source, file.name);
  } catch (error) {
    if (version === loadVersion) clear(error.message || 'Could not read this file.');
  }
});
byId('trace-example').addEventListener('click', () => { clear(); load(EXAMPLE, 'Synthetic example'); });
byId('trace-clear').addEventListener('click', () => clear());
byId('trace-search').addEventListener('input', filter);
byId('trace-kind').addEventListener('change', filter);
byId('trace-previous').addEventListener('click', () => { if (selected > 0) { selected--; renderSelection(); } });
byId('trace-next').addEventListener('click', () => { if (selected + 1 < visible.length) { selected++; renderSelection(); } });
byId('trace-failure').addEventListener('click', () => {
  const failed = trace?.events.find(e => e.failed);
  if (!failed) { announce('No explicit Claude tool failure found. Codex outcomes are not classified; no flag does not establish success.'); return; }
  byId('trace-search').value = ''; byId('trace-kind').value = ''; filter();
  selected = visible.findIndex(e => e.id === failed.id); renderSelection();
  byId('trace-position').focus();
  announce(`First explicit Claude failure: source line ${failed.line}. Other failures may lack an explicit flag.`);
});
}

if (typeof document !== 'undefined') mountTraceViewer(document);
