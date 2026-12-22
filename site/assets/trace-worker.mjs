import { createTraceReader, eventMatcher, MAX_BYTES } from './trace-parser.mjs';

// Holds one opened trace and answers the page's questions about it, normally in a
// worker, so a long file cannot freeze the page. It makes no requests.
export const CHUNK_BYTES = 1024 * 1024;
const SLICE_MS = 20;
const pause = () => new Promise(resolve => setTimeout(resolve, 0));

export function serveTrace(post) {
  let events = [], matches = null, view = 0, latest = 0, stopped = false;
  const at = index => matches ? events[matches[index]] : events[index];
  const label = (event, index) => ({ index, kind: event.kind, line: event.line, failed: event.failed === true,
    tool: event.tool && event.tool.length > 80 ? event.tool.slice(0, 80) + '…' : event.tool });

  async function open(file) {
    if (file.size > MAX_BYTES) throw new Error('File exceeds the 64 MiB limit.');
    const reader = createTraceReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const decode = (bytes, options) => {
      try { return decoder.decode(bytes, options); }
      catch { throw new Error('File is not valid UTF-8. Choose a UTF-8 JSONL file.'); }
    };
    for (let offset = 0; offset < file.size && !stopped; offset += CHUNK_BYTES) {
      const part = file.slice(offset, offset + CHUNK_BYTES);
      if (stopped) return;
      const bytes = await part.arrayBuffer();
      if (stopped) return;
      reader.push(decode(bytes, { stream: true }));
      post({ type: 'progress', read: Math.min(offset + CHUNK_BYTES, file.size) });
    }
    if (stopped) return;
    // Without this last call a file cut off inside a character would be accepted.
    reader.push(decode());
    const { diagnostics, ...trace } = reader.finish();
    events = trace.events;
    const first = events.find(e => e.failed);
    post({ type: 'loaded', ...trace, events: events.length, failures: events.filter(e => e.failed).length,
      firstFailure: first && { id: first.id, line: first.line },
      diagnostics: diagnostics.slice(0, 40), diagnosticCount: diagnostics.length });
  }

  // A newer search replaces an older one that is still running.
  async function filter({ view: asked, query, kind, select }) {
    latest = asked;
    let found = null;
    if (query || kind) {
      const matcher = eventMatcher(query, kind);
      found = [];
      let started = performance.now();
      for (const event of events) {
        if (matcher(event)) found.push(event.id);
        if (performance.now() - started > SLICE_MS) {
          await pause();
          if (stopped || latest !== asked) return;
          started = performance.now();
        }
      }
    }
    matches = found; view = asked;
    post({ type: 'filtered', view, total: found ? found.length : events.length, selected: found ? Math.max(0, found.indexOf(select)) : select });
  }

  return {
    async handle(message) {
      try {
        if (message.type === 'open') await open(message.file);
        else if (message.type === 'filter') await filter(message);
        else if (message.view !== view) return;
        else if (message.type === 'rows') {
          const rows = [];
          for (let i = message.start; i < message.end && at(i); i++) rows.push(label(at(i), i));
          post({ type: 'rows', view, rows });
        } else if (message.type === 'event') {
          post({ type: 'event', view, row: label(at(message.index), message.index), event: at(message.index) });
        }
      } catch (error) {
        if (!stopped) post({ type: 'failed', message: error.message });
      }
    },
    stop() { stopped = true; events = []; matches = null; },
  };
}

/** Answer the page's messages in a worker, whose global object is `scope`. */
export function startWorkerSide(scope) {
  const trace = serveTrace(message => scope.postMessage(message));
  scope.addEventListener('message', event => trace.handle(event.data));
  // Only the message with the file can fail to arrive; the page then reads the file itself.
  scope.addEventListener('messageerror', () => scope.postMessage({ type: 'not-received' }));
  scope.postMessage({ type: 'ready' });
}

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) startWorkerSide(globalThis);
