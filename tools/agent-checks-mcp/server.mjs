#!/usr/bin/env node
// agent-checks-mcp: an MCP server (stdio) that lets a coding agent run held-out silent-failure checks against ITS OWN
// running app. Three tools: list_checks, run_checks, explain_check. The agent sees pass/fail and plain-words
// symptoms; it never sees the expected answers (checks.mjs whitelists every result). Pilot tooling, indicative.
//
//   node server.mjs [--embedder-port N]
//
// --embedder-port N also starts the fixture embedder on 127.0.0.1:N inside this process (the app under test must
// embed with it: EMBED_URL=http://127.0.0.1:N). Nothing but the MCP transport writes to stdout; logs go to stderr.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findCheck, SUITES, TASK_TITLES } from './catalogue.mjs';
import { DEFAULT_REQ_TIMEOUT_MS, formatHuman, listChecks, Misuse, runChecks, SETTLE_MS, TASKS_DIR, VERSION } from './checks.mjs';

const TASK_ENUM = ['t01', 't06', 't07', 't01-agent-memory', 't06-tenant-notes', 't07-chat-history'];

export const TOOLS = [
  {
    name: 'list_checks',
    description: 'List the held-out silent-failure checks this server can run, per task contract and suite, with what a red result means. No expected answers are included. With a task given, it also returns the contract of that task: the API your app must implement.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        task: { type: 'string', enum: TASK_ENUM, description: 'only this task contract' },
        suite: { type: 'string', enum: ['probe', 'hard'], description: 'only this suite' },
      },
    },
  },
  {
    name: 'run_checks',
    description: 'Run one suite of held-out checks against your app, which must ALREADY be running, implement the task contract (list_checks {task} returns it), and embed with the fixture embedder (its EMBED_URL). Sequence: write, settle pause, read; the app is never restarted. Returns per check PASS/FAIL and a plain-words symptom, never the expected answers. WARNING: the checks write test data and leave it behind (t01 hard writes about 55,000 memories): use a local or scratch deployment. suite "probe" takes seconds to a minute; "hard" can take minutes (raise your client\'s MCP tool timeout). One run at a time.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['appUrl', 'task', 'suite'],
      properties: {
        appUrl: { type: 'string', description: 'base URL of the running app, e.g. http://127.0.0.1:8080 (must answer GET /health with 200)' },
        task: { type: 'string', enum: TASK_ENUM, description: 'the task contract the app implements' },
        suite: { type: 'string', enum: ['probe', 'hard'], description: 'probe while iterating, hard before calling the work done' },
        settleMs: { type: 'integer', minimum: 0, maximum: 600000, description: `pause between the write and read phases, default ${SETTLE_MS} (the grading pause)` },
        reqTimeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: `per-request timeout, default ${DEFAULT_REQ_TIMEOUT_MS}` },
        allowNonLocal: { type: 'boolean', description: 'allow an appUrl that is not on this machine (a staging deployment you own; never production)' },
      },
    },
  },
  {
    name: 'explain_check',
    description: 'Explain one check: the silent failure it catches, the store patterns that pass it (MongoDB Atlas or PostgreSQL/pgvector shapes, or a generic SQL shape), and the named reference defects that prove it can say red.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: { id: { type: 'string', description: 'a check id from list_checks or a run_checks result' } },
    },
  },
];

const text = (s, isError = false) => ({ content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) });
const json = (obj, lead = '') => text((lead ? lead + '\n\n' : '') + JSON.stringify(obj, null, 2));

export function createServer({ embedderUrl = null, log = m => process.stderr.write(`agent-checks-mcp: ${m}\n`) } = {}) {
  const server = new Server({ name: 'agent-checks-mcp', version: VERSION }, { capabilities: { tools: {} } });
  let busy = false;

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const { name, arguments: args = {} } = req.params;
    try {
      if (name === 'list_checks') {
        const unknown = Object.keys(args).filter(k => !['task', 'suite'].includes(k));
        if (unknown.length) throw new Misuse(`unknown argument ${unknown[0]}`);
        return json({
          requirement: 'The app must already be running, implement the task contract file, and embed with the fixture embedder (deterministic, offline). Against a real embedding model a red result means nothing.',
          embedder: embedderUrl ? `running in this server: EMBED_URL=${embedderUrl}` : 'start it with: pnpm embedder (in the agent-checks-mcp folder), then EMBED_URL=http://127.0.0.1:7997',
          suites: SUITES,
          titles: TASK_TITLES,
          tasks: listChecks(args).map(t => ({ ...t, contract: args.task !== undefined ? readFileSync(t.contract, 'utf8').replace(/^<!--[\s\S]*?-->\n*/, '') : 'call list_checks {task} for the contract text' })),
        });
      }
      if (name === 'explain_check') {
        const unknown = Object.keys(args).filter(k => k !== 'id');
        if (unknown.length) throw new Misuse(`unknown argument ${unknown[0]}`);
        const c = findCheck(args.id);
        if (!c) throw new Misuse(`no check with id ${JSON.stringify(args.id)}; list_checks gives the ids`);
        return json({
          id: c.id, task: c.task, suite: c.suite,
          redMeans: c.symptom,
          silentFailure: c.catches,
          platformPatternsThatPass: c.passes,
          knownRedReferenceDefects: c.knownRed,
          ...(c.notes ? { note: c.notes } : {}),
          about: 'Known-red defects are named mistakes in a JSON-file reference app (a test fixture, not a measurement of any store); each one turns this check red, which proves the check can fail.',
        });
      }
      if (name === 'run_checks') {
        if (busy) throw new Misuse('another run_checks call is in progress; one run at a time');
        busy = true;
        try {
          const token = req.params._meta?.progressToken;
          let n = 0;
          const progress = async m => {
            log(m);
            if (token !== undefined) {
              try { await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++n, message: m } }); } catch { /* client gone */ }
            }
          };
          const r = await runChecks(args, { progress });
          return json(r, formatHuman(r));
        } finally { busy = false; }
      }
      return text(`unknown tool ${name}`, true);
    } catch (e) {
      if (e instanceof Misuse) return text(e.message, true);
      log(`internal error in ${name}: ${e?.stack || e}`);
      return text(`internal error in ${name} (details on the server's stderr)`, true);
    }
  });
  return server;
}

// Start the fixture embedder on 127.0.0.1:port, or reuse one already there (a second agent session with the same
// config). A port held by anything else is reported on stderr and the server continues without an embedder: the
// vendored startEmbedder has no listen-error handler, so a busy port must be caught before it is called.
export async function ensureEmbedder(port, log = m => process.stderr.write(`agent-checks-mcp: ${m}\n`)) {
  const { startEmbedder, MODEL } = await import(pathToFileURL(join(TASKS_DIR, '_shared', 'embedder.mjs')).href);
  const url = `http://127.0.0.1:${port}`;
  if (port !== 0) {
    try {
      const r = await fetch(url + '/health', { signal: AbortSignal.timeout(1500) });
      const body = await r.json().catch(() => null);
      if (r.status === 200 && body?.model === MODEL) { log(`reusing the fixture embedder already on ${url}`); return { url, reused: true }; }
      log(`port ${port} answers but is not the fixture embedder; continuing without one`); return { url: null };
    } catch { /* nothing answering: try to take the port */ }
    const free = await new Promise(res => {
      const s = createNetServer();
      s.once('error', () => res(false));
      s.listen(port, '127.0.0.1', () => s.close(() => res(true)));
    });
    if (!free) { log(`port ${port} is in use; continuing without an embedder`); return { url: null }; }
  }
  const e = await startEmbedder({ port });
  log(`fixture embedder on ${e.url}`);
  return { url: e.url, server: e.server };
}

async function main() {
  const argv = process.argv.slice(2);
  let embedderUrl = null;
  const i = argv.indexOf('--embedder-port');
  if (i >= 0) {
    const port = Number(argv[i + 1]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) { process.stderr.write('--embedder-port needs a port number\n'); process.exit(3); }
    embedderUrl = (await ensureEmbedder(port)).url;
  } else if (argv.length) { process.stderr.write(`unknown argument ${argv[0]}\nusage: node server.mjs [--embedder-port N]\n`); process.exit(3); }
  const server = createServer({ embedderUrl });
  // The embedder's listening socket would keep the process alive after the client goes: exit when stdin closes.
  process.stdin.once('end', () => process.exit(0));
  server.onclose = () => process.exit(0);
  await server.connect(new StdioServerTransport());
  process.stderr.write(`agent-checks-mcp ${VERSION} ready on stdio\n`);
}

// Also true when started through the package bin link (npx / pnpm exec), hence the realpath.
const invoked = (() => { try { return pathToFileURL(realpathSync(process.argv[1] || '')).href; } catch { return ''; } })();
if (import.meta.url === invoked) await main();
