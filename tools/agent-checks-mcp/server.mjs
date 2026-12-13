#!/usr/bin/env node
// agent-checks-mcp: an MCP server (stdio) that lets a coding agent run held-out silent-failure checks against ITS OWN
// running app. Three tools: list_checks, run_checks, explain_check. The agent sees pass/fail and plain-words
// symptoms; it never sees the expected answers (checks.mjs whitelists every result). Pilot tooling, indicative.
//
//   node server.mjs [--embedder-port N]
//
// The command line is checked before anything is bound (cli-args.mjs): an unknown option, an empty or option-shaped
// value, a port that is not a whole number in 1-65535, a repeated option or a stray argument exits 2.
//
// Every server process starts its OWN fixture embedder on 127.0.0.1, on a port it binds itself: port N when
// --embedder-port N is given and N is free, otherwise a free port the system picks. It never reuses an embedder
// another process holds, and it stops with this process. list_checks reports this server's EMBED_URL; the app under
// test must embed with it. Nothing but the MCP transport writes to stdout; logs go to stderr.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EMBEDDER_REQUIREMENT, EXERCISED_PAIRINGS, findCheck, FIXTURE_ORDER_CHECKS, SUITES, TASK_TITLES } from './catalogue.mjs';
import { checkArgObject, DEFAULT_REQ_TIMEOUT_MS, formatHuman, listChecks, Misuse, runChecks, SETTLE_MS, TASKS_DIR, VERSION } from './checks.mjs';
import { parseCli, UsageError } from './cli-args.mjs';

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
    description: 'Run one suite of held-out checks against your app, which must ALREADY be running on this machine (appUrl host 127.0.0.1 or [::1], the loopback address itself, written exactly so; no host name is accepted, localhost included and no redirect is followed; a run refuses to start while Node\'s environment proxy is switched on for this server), implement the task contract (list_checks {task} returns it), and embed with this server\'s fixture embedder (the EMBED_URL list_checks reports). Sequence: write, settle pause, read; the app is never restarted, so restart durability is not checked. Cancelling the request stops the run: no new request is sent and the ones in flight settle (a write that timed out may still be committed by the app). Returns per check PASS/FAIL and a plain-words symptom, never the expected answers. WARNING: the checks write test data and leave it behind (t01 hard writes about 55,000 memories): point it at a local scratch store. suite "probe" takes seconds to a minute; "hard" can take minutes (raise your client\'s MCP tool timeout). One run at a time.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['appUrl', 'task', 'suite'],
      properties: {
        appUrl: { type: 'string', description: 'base URL of the running app on this machine, e.g. http://127.0.0.1:8080 (host written exactly 127.0.0.1 or [::1]; no host name, not even localhost; no query or fragment; must answer GET /health with 200)' },
        task: { type: 'string', enum: TASK_ENUM, description: 'the task contract the app implements' },
        suite: { type: 'string', enum: ['probe', 'hard'], description: 'probe while iterating, hard before calling the work done' },
        settleMs: { type: 'integer', minimum: 0, maximum: 600000, description: `pause between the write and read phases, default ${SETTLE_MS} (the grading pause). 0 drops the pause, but the t01 delete checks still search in the read phase, after the remaining writes and the earlier read checks, not right after each delete is acknowledged; fresh-write and read-your-writes recall each memory right after its write whatever this value is` },
        reqTimeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: `per-request timeout, default ${DEFAULT_REQ_TIMEOUT_MS}` },
      },
    },
  },
  {
    name: 'explain_check',
    description: 'Explain one check: the silent failure it catches, the store patterns that pass it (MongoDB Atlas or PostgreSQL/pgvector shapes, or a generic SQL shape), the named reference defects it was written to catch, and which of those this tool\'s own tests or demo have run and seen turn it red.',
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
        checkArgObject(args, ['task', 'suite']);
        return json({
          requirement: `The app must already be running and implement the task contract. ${EMBEDDER_REQUIREMENT} The app is never restarted: restart durability is not checked.`,
          embedder: embedderUrl ? `owned by this server process (it stops when this server exits): EMBED_URL=${embedderUrl}` : 'this server has no embedder (it could not bind one; see its stderr). Start one with: pnpm embedder (in the agent-checks-mcp folder), then EMBED_URL=http://127.0.0.1:7997',
          suites: SUITES,
          titles: TASK_TITLES,
          tasks: listChecks(args).map(t => ({ ...t, contract: args.task !== undefined ? readFileSync(t.contract, 'utf8').replace(/^<!--[\s\S]*?-->\n*/, '') : 'call list_checks {task} for the contract text' })),
        });
      }
      if (name === 'explain_check') {
        checkArgObject(args, ['id']);
        if (typeof args.id !== 'string' || !args.id) throw new Misuse('id must be a check id (a non-empty string); list_checks gives the ids');
        const c = findCheck(args.id);
        // Constant text: the given id is not echoed (a caller can paste anything there, a path included).
        if (!c) throw new Misuse('no check with that id; list_checks gives the ids');
        return json({
          id: c.id, task: c.task, suite: c.suite,
          redMeans: c.symptom,
          silentFailure: c.catches,
          platformPatternsThatPass: c.passes,
          dependsOnFixtureEmbedderOrder: FIXTURE_ORDER_CHECKS.includes(c.id),
          knownRedReferenceDefects: c.knownRed,
          exercisedHere: EXERCISED_PAIRINGS.filter(p => p.task === c.task && p.suite === c.suite && p.red.includes(c.id)).map(p => p.defect),
          ...(c.notes ? { note: c.notes } : {}),
          about: 'knownRedReferenceDefects are named mistakes in a JSON-file reference app (a test fixture, not a measurement of any store), each the mistake this check was written to catch. Listed is not proven: exercisedHere names the ones this tool\'s own tests or demo run and see turn this check red (and only the checks that list it); the other pairings are not run by this tool.',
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
          // A cancelled request (notifications/cancelled) aborts extra.signal: runChecks then dispatches nothing new and
          // returns once the requests in flight have finished, so `busy` is released only after the app is left alone.
          const r = await runChecks(args, { progress, signal: extra.signal });
          return json(r, formatHuman(r));
        } finally { busy = false; }
      }
      // Constant text: the given name is not echoed (a caller can put anything there, a path included).
      return text('unknown tool; tools/list gives the tool names', true);
    } catch (e) {
      if (e instanceof Misuse) return text(e.message, true);
      // The error class only: a message or stack can carry a path into this folder or text from the app.
      log(`internal error in ${name}: ${e?.name || 'error'}`);
      return text(`internal error in ${name} (the server's stderr names the error class)`, true);
    }
  });
  return server;
}

// Start this process's own fixture embedder on 127.0.0.1: on `port` when it is free, else (EADDRINUSE on the real bind)
// on a free port the system picks. Never reuses an embedder of another process: that one stops when its owner exits.
// Returns { url, server } or { url: null } when no port could be bound.
export async function ensureEmbedder(port = 0, log = m => process.stderr.write(`agent-checks-mcp: ${m}\n`)) {
  const { startEmbedder } = await import(pathToFileURL(join(TASKS_DIR, '_shared', 'embedder.mjs')).href);
  for (const p of port === 0 ? [0] : [port, 0]) {
    try {
      const e = await startEmbedder({ port: p });
      if (p !== port) log(`port ${port} is in use; this server's own fixture embedder took a free port instead`);
      log(`fixture embedder (owned by this process) on ${e.url}`);
      return { url: e.url, server: e.server };
    } catch (err) {
      if (err?.code !== 'EADDRINUSE') { log(`could not start the fixture embedder: ${err?.code || err?.name || 'error'}`); return { url: null }; }
    }
  }
  log('could not bind a port for the fixture embedder; continuing without one');
  return { url: null };
}

export const SERVER_USAGE = 'usage: node server.mjs [--embedder-port N]   (N a whole number 1-65535)';

// The command line, checked before any port is bound: unknown options and typos, an empty or option-shaped value, a
// port that is not a plain whole number in range, a repeated option or a stray positional exit 2 with a usage line.
export function parseServerArgs(argv) {
  const { values, int } = parseCli(argv, { 'embedder-port': { type: 'string' } });
  return { port: values['embedder-port'] === undefined ? 0 : int('embedder-port', 1, 65535) };
}

async function main() {
  let port;
  try { ({ port } = parseServerArgs(process.argv.slice(2))); } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    process.stderr.write(`agent-checks-mcp: ${e.message}\n${SERVER_USAGE}\n`); process.exit(2);
  }
  const embedderUrl = (await ensureEmbedder(port)).url;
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
