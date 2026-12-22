import { EXAMPLE } from './trace-parser.mjs';
import { serveTrace, CHUNK_BYTES } from './trace-worker.mjs';

const ROW_HEIGHT = 60; // Matches .trace-events [role=option] in trace-replay.css.
const SPARE_ROWS = 8;
// 32-bit floats hold every whole number up to here. Rows drawn further down, in screen
// pixels, would lose slices of their text, so a pinned box holds them.
const MAX_EXACT_POSITION = 2 ** 24;
// Chromium ends an element at about 33.5 million screen pixels, and Firefox lets go of the
// pinned box at about 8.9 million page pixels.
const MAX_SCREEN_HEIGHT = 32_000_000, MAX_PINNED_HEIGHT = 8_800_000;
const MIB = 1024 * 1024;

/** Whether the rows need a pinned box, at `density` screen pixels per page pixel. */
export const listPinned = (total, density) => total * ROW_HEIGHT * density > MAX_EXACT_POSITION;

export function listHeight(total, density) {
  const full = total * ROW_HEIGHT;
  return listPinned(total, density) ? Math.min(full, MAX_PINNED_HEIGHT, Math.floor(MAX_SCREEN_HEIGHT / density)) : full;
}

/** How far the rows move for each pixel scrolled: 1 unless the list is shorter than its rows. */
export function listRatio(total, density, viewHeight) {
  const full = total * ROW_HEIGHT, height = listHeight(total, density);
  return height < full ? (full - viewHeight) / (height - viewHeight) : 1;
}

// Only a worker started from a blob address inherits the connection policy in this page's
// meta tag. The blob holds one import line, never any trace content.
function startWorker() {
  const code = `import ${JSON.stringify(new URL('./trace-worker.mjs', import.meta.url).href)};`;
  const address = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  try { return { worker: new Worker(address, { type: 'module' }), address }; }
  catch (error) { URL.revokeObjectURL(address); throw error; }
}

/** Open a file in a worker, or in the page when no worker starts within `patience` ms or takes the file. */
export function openTrace(file, receive, start = startWorker, patience = 10_000) {
  let stop, send;
  const inPage = () => {
    const trace = serveTrace(receive);
    send = trace.handle; stop = trace.stop;
    // Start after openTrace has returned, as a worker would.
    Promise.resolve().then(() => send({ type: 'open', file }));
  };
  try {
    const { worker, address } = start();
    let opened = false, stopped = false, timer = 0;
    // The viewer finishes its own step before it hears that a message could not be sent.
    send = message => { try { worker.postMessage(message); } catch { Promise.resolve().then(() => fail()); } };
    stop = () => { stopped = true; clearTimeout(timer); worker.terminate(); URL.revokeObjectURL(address); };
    const fail = event => {
      event?.preventDefault?.();
      if (stopped) return;
      stop();
      if (opened) receive({ type: 'failed', message: 'Reading stopped. This device may not have enough free memory for the file.' });
      else inPage();
    };
    worker.onmessage = ({ data }) => {
      if (stopped) return;
      if (data.type === 'not-received') { opened = false; fail(); return; }
      if (data.type !== 'ready') { receive(data); return; }
      clearTimeout(timer);
      URL.revokeObjectURL(address);
      try { worker.postMessage({ type: 'open', file }); opened = true; } catch { fail(); }
    };
    worker.onerror = worker.onmessageerror = fail;
    timer = setTimeout(fail, patience);
  } catch { inPage(); }
  return { send: message => send(message), stop: () => stop() };
}

export function mountTraceViewer(document, open = openTrace) {
const byId = id => document.getElementById(id);
let trace = null, firstFailure = null, loadVersion = 0;
// The page keeps only the rows in view and the selected event.
let view = 0, total = 0, selected = 0, searching = false, afterFilter = null;
let rows = new Map(), selectedRow = null;
// `rowTop` is how far the view is down the full-height rows; `scrolled` is the scroll position
// that shows it. They differ only when ratio is above 1.
let rowTop = 0, scrolled = 0, ratio = 1, height = 0, pinned = false;
const drawn = new Map();
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const announce = message => { byId('trace-status').textContent = message; };
// The sizer gives the list its scroll range; the box inside it holds the drawn rows.
const list = byId('trace-events'), sizer = el('li'), box = el('div');
list.setAttribute('role', 'listbox');
list.setAttribute('tabindex', '0');
sizer.setAttribute('role', 'none');
box.setAttribute('role', 'none');
sizer.append(box);
list.append(sizer);

const clampTop = value => Math.max(0, Math.min(value, total * ROW_HEIGHT - list.clientHeight));
function scrollToRowTop(value) {
  rowTop = clampTop(value);
  list.scrollTop = rowTop / ratio;
  scrolled = list.scrollTop; // The browser may round it.
  if (ratio === 1) rowTop = scrolled;
}

// Page zoom and a move to another screen change the density, so this runs before each use.
function fitList() {
  const density = document.defaultView?.devicePixelRatio || 1, before = [height, ratio];
  height = listHeight(total, density);
  sizer.style.height = height + 'px';
  ratio = listRatio(total, density, list.clientHeight);
  pinned = listPinned(total, density);
  box.className = pinned ? 'trace-pinned' : '';
  box.style.height = pinned ? list.clientHeight + 'px' : '';
  if (height === before[0] && ratio === before[1]) return;
  scrollToRowTop(rowTop);
}

function placeRows() {
  for (const [index, node] of drawn) node.style.top = index * ROW_HEIGHT - (pinned ? rowTop : 0) + 'px';
}

function scrolledOrResized() {
  if (!total) return;
  fitList();
  if (list.scrollTop !== scrolled) {
    scrolled = list.scrollTop;
    rowTop = ratio === 1 ? scrolled : clampTop(scrolled * ratio);
  }
  placeRows(); requestRows();
}

function clearRows() {
  rows = new Map(); selectedRow = null;
  drawn.clear(); box.replaceChildren();
  list.removeAttribute('aria-activedescendant');
}

function rowNode(row) {
  const node = el('div');
  node.id = 'trace-row-' + row.index;
  node.setAttribute('role', 'option');
  node.setAttribute('aria-setsize', String(total));
  node.setAttribute('aria-posinset', String(row.index + 1));
  node.append(el('span', `${row.index + 1}. ${row.kind}${row.failed ? ' — failure' : ''}`), el('span', ` line ${row.line}${row.tool ? ' · ' + row.tool : ''}`, 'trace-meta'));
  node.addEventListener('click', () => select(row.index));
  return node;
}

// Rows in view keep their node, so a screen reader keeps its place; so does the selected row.
function drawRows() {
  const wanted = new Map(rows);
  if (selectedRow?.index === selected) wanted.set(selected, selectedRow);
  for (const [index, node] of drawn) if (!wanted.has(index)) { node.remove(); drawn.delete(index); }
  [...wanted.keys()].sort((a, b) => a - b).forEach((index, position) => {
    if (!drawn.has(index)) drawn.set(index, rowNode(wanted.get(index)));
    const node = drawn.get(index);
    node.setAttribute('aria-selected', String(index === selected));
    if (box.children[position] !== node) box.insertBefore(node, box.children[position] ?? null);
  });
  placeRows();
  if (drawn.has(selected)) list.setAttribute('aria-activedescendant', 'trace-row-' + selected);
  else list.removeAttribute('aria-activedescendant');
}

function requestRows() {
  if (!trace || searching || !total) return;
  const first = Math.floor(rowTop / ROW_HEIGHT), end = first + Math.ceil(list.clientHeight / ROW_HEIGHT) + SPARE_ROWS;
  trace.send({ type: 'rows', view, start: Math.max(0, first - SPARE_ROWS), end });
}

function renderPosition() {
  const buttons = [['trace-previous', searching || !total || selected === 0], ['trace-next', searching || !total || selected === total - 1]];
  for (const [id, disabled] of buttons) {
    // A focused button that becomes disabled would drop keyboard focus.
    if (disabled && document.activeElement === byId(id)) byId('trace-position').focus();
    byId(id).disabled = disabled;
  }
  list.setAttribute('aria-disabled', String(searching));
  if (!searching) byId('trace-position').textContent = total ? `Event ${selected + 1} of ${total} matching events` : 'No matching events';
}

function select(index) {
  if (!trace || searching || index < 0 || index >= total) return;
  selected = index;
  fitList();
  const top = index * ROW_HEIGHT;
  if (top < rowTop) scrollToRowTop(top);
  else if (top + ROW_HEIGHT > rowTop + list.clientHeight) scrollToRowTop(top + ROW_HEIGHT - list.clientHeight);
  // The style sheet hides the previous event until renderDetail shows this one.
  byId('trace-detail').setAttribute('aria-busy', 'true');
  renderPosition(); drawRows(); requestRows();
  trace.send({ type: 'event', view, index });
}

function renderDetail(event) {
  const detail = byId('trace-detail');
  detail.replaceChildren();
  detail.setAttribute('aria-busy', 'false');
  if (!event) { detail.append(el('p', 'No event selected.')); return; }
  detail.append(el('h3', `${event.kind}${event.tool ? ': ' + event.tool : ''}${event.failed ? ' — explicit failure' : ''}`));
  detail.append(el('p', `${event.format} · source line ${event.line}${event.block ? ", block " + event.block : ""} · ${event.timestamp || 'no timestamp'}${event.timestamp && !event.validTimestamp ? ' (invalid timestamp)' : ''}`, 'trace-meta'));
  if (event.callId) detail.append(el('p', 'Call ID: ' + event.callId, 'trace-meta'));
  if (event.kind === 'tool result' && event.callId && event.callEventId === undefined) detail.append(el('p', 'No unambiguous matching tool call in this file.', 'trace-warning'));
  detail.append(el('pre', event.text || '[Empty content]'));
}

function filter(id = 0, after = () => announce('Search finished.')) {
  if (!trace) return;
  searching = true; afterFilter = after;
  renderPosition();
  announce('Searching the whole file. You can move between events when the search ends.');
  trace.send({ type: 'filter', view: ++view, query: byId('trace-search').value, kind: byId('trace-kind').value, select: id });
}

function filtered(message) {
  if (message.view !== view) return;
  searching = false; total = message.total;
  clearRows();
  fitList();
  scrollToRowTop(0);
  selected = message.selected;
  byId('trace-window').textContent = total ? 'Scroll the list, or focus it and use the arrow, Page Up, Page Down, Home and End keys. Search and stepping cover the whole file.' : '';
  if (total) select(selected);
  else { renderPosition(); renderDetail(null); }
  afterFilter();
}

function showProgress(read, size) {
  if (size <= CHUNK_BYTES) return;
  byId('trace-progress').hidden = false;
  byId('trace-progress-bar').value = Math.floor(read / size * 100);
  // Every read but the last ends on a whole MiB, so rounding up never shows a part as all.
  const mib = bytes => (Math.ceil(bytes / MIB * 10) / 10).toFixed(1);
  byId('trace-progress-text').textContent = `${mib(read)} of ${mib(size)} MiB read`;
}

function clear(message = 'Cleared. No trace loaded.') {
  loadVersion++;
  trace?.stop();
  trace = null; firstFailure = null; view = 0; total = 0; selected = 0; searching = false; afterFilter = null;
  clearRows();
  byId('trace-file').value = '';
  byId('trace-search').value = ''; byId('trace-kind').value = '';
  byId('trace-summary').textContent = '';
  byId('trace-diagnostics').replaceChildren();
  byId('trace-detail').replaceChildren();
  renderPosition();
  byId('trace-position').textContent = '';
  byId('trace-window').textContent = '';
  if (document.activeElement === byId('trace-cancel')) byId('trace-file').focus();
  byId('trace-progress').hidden = true;
  byId('trace-workbench').hidden = true;
  announce(message);
}

function loaded(parsed, name) {
  firstFailure = parsed.firstFailure;
  byId('trace-workbench').hidden = false;
  byId('trace-summary').textContent = `${name}: ${parsed.records} nonblank records, ${parsed.events} displayed events, ${parsed.malformed} malformed, ${parsed.unsupported} unsupported. Formats: ${parsed.formats.join(', ') || 'none'}. Explicit Claude tool failures: ${parsed.failures}.`;
  const diagnostics = byId('trace-diagnostics');
  diagnostics.replaceChildren();
  for (const d of parsed.diagnostics) diagnostics.append(el('li', `Line ${d.line}: ${d.reason}`));
  if (parsed.diagnosticCount > parsed.diagnostics.length) diagnostics.append(el('li', `${parsed.diagnosticCount - parsed.diagnostics.length} more diagnostics; all are included in the counts above.`));
  if (document.activeElement === byId('trace-cancel')) byId('trace-position').focus();
  byId('trace-progress').hidden = true;
  filter(0, () => announce(parsed.events ? 'Trace loaded locally. Select an event to inspect it.' : 'No supported events found. Check the format and diagnostics.'));
}

function load(file, name) {
  clear();
  const version = loadVersion;
  announce('Reading file locally…');
  showProgress(0, file.size);
  trace = open(file, message => {
    if (version !== loadVersion) return;
    if (message.type === 'progress') showProgress(message.read, file.size);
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
list.addEventListener('scroll', scrolledOrResized);
document.defaultView?.addEventListener('resize', scrolledOrResized);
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
  const failed = firstFailure;
  if (!failed) {
    const tell = () => announce('No explicit Claude tool failure found. Codex outcomes are not classified; no flag does not establish success.');
    if (searching) afterFilter = tell; else tell();
    return;
  }
  byId('trace-search').value = ''; byId('trace-kind').value = '';
  filter(failed.id, () => {
    byId('trace-position').focus();
    announce(`First explicit Claude failure: source line ${failed.line}. Other failures may lack an explicit flag.`);
  });
});
}

if (typeof document !== 'undefined') mountTraceViewer(document);
