import { MAX_BYTES, EXAMPLE } from './trace-parser.mjs';
import { serveTrace, CHUNK_BYTES } from './trace-worker.mjs';

const ROW_HEIGHT = 60; // Matches .trace-events [role=option] in trace-replay.css.
const SPARE_ROWS = 8;
const MIB = 1024 * 1024;

// A worker started from its own address does not get this page's connection
// policy, because a meta tag covers the page only. A worker started from a blob
// address inherits it, so the browser also refuses requests from the thread that
// holds the file. The blob holds one import line, never any trace content.
function startWorker() {
  const code = `import ${JSON.stringify(new URL('./trace-worker.mjs', import.meta.url).href)};`;
  const address = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  try { return { worker: new Worker(address, { type: 'module' }), address }; }
  catch (error) { URL.revokeObjectURL(address); throw error; }
}

/** Open a file in a worker, or in the page when no worker can start. */
export function openTrace(file, receive, start = startWorker) {
  let stop, send;
  const inPage = () => {
    const trace = serveTrace(message => receive(message));
    send = message => trace.handle(message);
    stop = () => trace.stop();
    // Start after openTrace has returned, as a worker would.
    Promise.resolve().then(() => send({ type: 'open', file }));
  };
  try {
    const { worker, address } = start();
    let ready = false;
    send = message => worker.postMessage(message);
    stop = () => { worker.terminate(); URL.revokeObjectURL(address); };
    worker.onmessage = ({ data }) => {
      if (data.type !== 'ready') { receive(data); return; }
      ready = true;
      URL.revokeObjectURL(address);
      send({ type: 'open', file });
    };
    worker.onerror = event => {
      event.preventDefault?.();
      stop();
      if (ready) receive({ type: 'failed', message: 'Reading stopped. This device may not have enough free memory for the file.' });
      else inPage();
    };
  } catch { inPage(); }
  return { send: message => send(message), stop: () => stop() };
}

export function mountTraceViewer(document, open = openTrace) {
const byId = id => document.getElementById(id);
let trace = null, summary = null, loadVersion = 0;
// The page keeps only the rows in view and the selected event; the rest stays in the worker.
let view = 0, total = 0, selected = 0, searching = false, afterFilter = null;
let rows = new Map(), selectedRow = null;
const drawn = new Map();
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const announce = message => { byId('trace-status').textContent = message; };
const list = byId('trace-events'), sizer = el('div');
sizer.setAttribute('role', 'none');
list.append(sizer);

function windowRange() {
  const first = Math.floor(list.scrollTop / ROW_HEIGHT);
  return [Math.max(0, first - SPARE_ROWS), Math.min(total, first + Math.ceil(list.clientHeight / ROW_HEIGHT) + SPARE_ROWS)];
}

function clearRows() {
  rows = new Map(); selectedRow = null;
  drawn.clear(); sizer.replaceChildren();
  list.removeAttribute('aria-activedescendant');
}

function rowNode(row) {
  const node = el('div');
  node.id = 'trace-row-' + row.index;
  node.setAttribute('role', 'option');
  node.setAttribute('aria-setsize', String(total));
  node.setAttribute('aria-posinset', String(row.index + 1));
  node.style.top = row.index * ROW_HEIGHT + 'px';
  node.append(el('span', `${row.index + 1}. ${row.kind}${row.failed ? ' — failure' : ''}`), el('span', ` ${row.tool ? row.tool + ' · ' : ''}line ${row.line}`, 'trace-meta'));
  node.addEventListener('click', () => select(row.index));
  return node;
}

// Rows that stay in view keep their node, so a screen reader keeps its place. The
// selected row is always present, because the list names it as its active option.
function drawRows() {
  const wanted = new Map(rows);
  if (selectedRow?.index === selected) wanted.set(selected, selectedRow);
  for (const [index, node] of drawn) if (!wanted.has(index)) { node.remove(); drawn.delete(index); }
  [...wanted.keys()].sort((a, b) => a - b).forEach((index, position) => {
    if (!drawn.has(index)) drawn.set(index, rowNode(wanted.get(index)));
    const node = drawn.get(index);
    node.setAttribute('aria-selected', String(index === selected));
    if (sizer.children[position] !== node) sizer.insertBefore(node, sizer.children[position] ?? null);
  });
  if (drawn.has(selected)) list.setAttribute('aria-activedescendant', 'trace-row-' + selected);
  else list.removeAttribute('aria-activedescendant');
}

function requestRows() {
  if (!trace || searching || !total) return;
  const [start, end] = windowRange();
  trace.send({ type: 'rows', view, start, end });
}

function renderPosition() {
  const buttons = [['trace-previous', !total || selected === 0], ['trace-next', !total || selected === total - 1]];
  for (const [id, disabled] of buttons) {
    // A focused button that becomes disabled would drop keyboard focus.
    if (disabled && document.activeElement === byId(id)) byId('trace-position').focus();
    byId(id).disabled = disabled;
  }
  byId('trace-position').textContent = total ? `Event ${selected + 1} of ${total} matching events` : 'No matching events';
}

function select(index) {
  if (!trace || searching || index < 0 || index >= total) return;
  selected = index;
  const top = index * ROW_HEIGHT;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (top + ROW_HEIGHT > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW_HEIGHT - list.clientHeight;
  renderPosition(); drawRows(); requestRows();
  trace.send({ type: 'event', view, index });
}

function renderDetail(event) {
  const detail = byId('trace-detail');
  detail.replaceChildren();
  if (!event) { detail.append(el('p', 'No event selected.')); return; }
  detail.append(el('h3', `${event.kind}${event.tool ? ': ' + event.tool : ''}${event.failed ? ' — explicit failure' : ''}`));
  detail.append(el('p', `${event.format} · source line ${event.line}${event.block ? ", block " + event.block : ""} · ${event.timestamp || 'no timestamp'}${event.timestamp && !event.validTimestamp ? ' (invalid timestamp)' : ''}`, 'trace-meta'));
  if (event.callId) detail.append(el('p', 'Call ID: ' + event.callId, 'trace-meta'));
  if (event.kind === 'tool result' && event.callId && event.callEventId === undefined) detail.append(el('p', 'No unambiguous matching tool call in this file.', 'trace-warning'));
  detail.append(el('pre', event.text || '[Empty content]'));
}

function filter(id = 0, after = null) {
  if (!trace) return;
  searching = true; afterFilter = after;
  byId('trace-window').textContent = 'Searching the whole file…';
  trace.send({ type: 'filter', view: ++view, query: byId('trace-search').value, kind: byId('trace-kind').value, select: id });
}

function filtered(message) {
  if (message.view !== view) return;
  searching = false; total = message.total;
  clearRows();
  sizer.style.height = total * ROW_HEIGHT + 'px';
  list.scrollTop = 0;
  selected = message.selected;
  byId('trace-window').textContent = total ? 'Scroll the list, or focus it and use the arrow, Page Up, Page Down, Home and End keys. Search and stepping cover the whole file.' : '';
  if (total) select(selected);
  else { renderPosition(); renderDetail(null); }
  afterFilter?.();
}

function showProgress(read, size) {
  byId('trace-progress').hidden = false;
  byId('trace-progress-bar').value = Math.floor(read / size * 100);
  byId('trace-progress-text').textContent = `${(read / MIB).toFixed(0)} of ${(size / MIB).toFixed(0)} MiB read`;
}

function clear(message = 'Cleared. No trace loaded.') {
  loadVersion++;
  trace?.stop();
  trace = null; summary = null; view = 0; total = 0; selected = 0; searching = false; afterFilter = null;
  clearRows();
  byId('trace-file').value = '';
  byId('trace-search').value = ''; byId('trace-kind').value = '';
  byId('trace-summary').textContent = '';
  byId('trace-diagnostics').replaceChildren();
  byId('trace-detail').replaceChildren();
  byId('trace-position').textContent = '';
  byId('trace-previous').disabled = true;
  byId('trace-next').disabled = true;
  byId('trace-window').textContent = '';
  if (document.activeElement === byId('trace-cancel')) byId('trace-file').focus();
  byId('trace-progress').hidden = true;
  byId('trace-workbench').hidden = true;
  announce(message);
}

function loaded(parsed, name) {
  summary = parsed;
  byId('trace-workbench').hidden = false;
  byId('trace-summary').textContent = `${name}: ${parsed.records} nonblank records, ${parsed.events} displayed events, ${parsed.malformed} malformed, ${parsed.unsupported} unsupported. Formats: ${parsed.formats.join(', ') || 'none'}. Explicit Claude tool failures: ${parsed.failures}.`;
  const diagnostics = byId('trace-diagnostics');
  diagnostics.replaceChildren();
  for (const d of parsed.diagnostics) diagnostics.append(el('li', `Line ${d.line}: ${d.reason}`));
  if (parsed.diagnosticCount > parsed.diagnostics.length) diagnostics.append(el('li', `${parsed.diagnosticCount - parsed.diagnostics.length} more diagnostics; all are included in the counts above.`));
  const cancelHadFocus = document.activeElement === byId('trace-cancel');
  byId('trace-progress').hidden = true;
  if (cancelHadFocus) byId('trace-position').focus();
  filter();
  announce(parsed.events ? 'Trace loaded locally. Select an event to inspect it.' : 'No supported events found. Check the format and diagnostics.');
}

function load(file, name) {
  clear();
  if (file.size > MAX_BYTES) { clear('File exceeds the 64 MiB limit.'); return; }
  const version = loadVersion;
  announce('Reading file locally…');
  if (file.size > CHUNK_BYTES) showProgress(0, file.size);
  trace = open(file, message => {
    if (version !== loadVersion) return;
    if (message.type === 'progress') { if (file.size > CHUNK_BYTES) showProgress(message.read, file.size); }
    else if (message.type === 'loaded') loaded(message, name);
    else if (message.type === 'filtered') filtered(message);
    else if (message.type === 'failed') clear(message.message || 'Could not read this file.');
    else if (message.view !== view || searching) return;
    else if (message.type === 'rows') { rows = new Map(message.rows.map(row => [row.index, row])); drawRows(); }
    else if (message.type === 'event' && message.row.index === selected) { selectedRow = message.row; drawRows(); renderDetail(message.event); }
  });
}

byId('trace-file').addEventListener('change', event => {
  const file = event.target.files?.[0];
  if (file) load(file, file.name); else clear();
});
byId('trace-example').addEventListener('click', () => load(new Blob([EXAMPLE]), 'Synthetic example'));
byId('trace-clear').addEventListener('click', () => clear());
byId('trace-cancel').addEventListener('click', () => clear('Reading cancelled. No trace loaded.'));
byId('trace-search').addEventListener('input', () => filter());
byId('trace-kind').addEventListener('change', () => filter());
byId('trace-previous').addEventListener('click', () => select(selected - 1));
byId('trace-next').addEventListener('click', () => select(selected + 1));
list.addEventListener('scroll', requestRows);
list.addEventListener('keydown', event => {
  if (event.altKey || event.ctrlKey || event.metaKey || !total) return;
  const page = Math.max(1, Math.floor(list.clientHeight / ROW_HEIGHT) - 1);
  const target = { ArrowUp: selected - 1, ArrowDown: selected + 1, PageUp: selected - page, PageDown: selected + page, Home: 0, End: total - 1 }[event.key];
  if (target === undefined) return;
  event.preventDefault();
  select(Math.min(total - 1, Math.max(0, target)));
});
// The list already speaks its own active option; do not read the position out twice.
list.addEventListener('focus', () => byId('trace-position').setAttribute('aria-live', 'off'));
list.addEventListener('blur', () => byId('trace-position').setAttribute('aria-live', 'polite'));
byId('trace-failure').addEventListener('click', () => {
  const failed = summary?.firstFailure;
  if (!failed) { announce('No explicit Claude tool failure found. Codex outcomes are not classified; no flag does not establish success.'); return; }
  byId('trace-search').value = ''; byId('trace-kind').value = '';
  filter(failed.id, () => {
    byId('trace-position').focus();
    announce(`First explicit Claude failure: source line ${failed.line}. Other failures may lack an explicit flag.`);
  });
});
}

if (typeof document !== 'undefined') mountTraceViewer(document);
