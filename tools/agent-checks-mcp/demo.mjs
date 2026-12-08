#!/usr/bin/env node
// Demo: see the MCP server work end to end without an app of your own. It starts the fixture embedder and the
// reference app (test/fixtures, a JSON-file fixture, no database), connects a real MCP client to server.mjs over
// stdio, and calls run_checks: once against the correct reference, once with a named defect that should turn its
// check red.
//
//   node demo.mjs [--task t07] [--suite probe|hard] [--defect rownumber] [--settle-ms 0]
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveTask } from './catalogue.mjs';
import { ROOT, startFixtureEmbedder, startReference } from './test/reference-fixture.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const task = resolveTask(opt('task', 't07'));
const suite = opt('suite', 'probe');
const defect = opt('defect', { 't01-agent-memory': 'postfilter', 't06-tenant-notes': 'folderabsentonly', 't07-chat-history': 'rownumber' }[task]);
const settleMs = Number(opt('settle-ms', '0'));
if (!task || !['probe', 'hard'].includes(suite) || !Number.isInteger(settleMs)) {
  process.stderr.write('usage: node demo.mjs [--task t01|t06|t07] [--suite probe|hard] [--defect name] [--settle-ms N]\n'); process.exit(3);
}

const emb = await startFixtureEmbedder();
const client = new Client({ name: 'agent-checks-mcp-demo', version: '0.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, 'server.mjs')], cwd: ROOT, stderr: 'ignore' }));
let worst = 0;
try {
  for (const d of ['', defect]) {
    const ref = await startReference({ task, defect: d, embedUrl: emb.url });
    try {
      process.stdout.write(`\n=== reference app ${d ? `with defect "${d}"` : '(correct)'}: run_checks {task: ${task}, suite: ${suite}, settleMs: ${settleMs}}\n`);
      const r = await client.callTool({ name: 'run_checks', arguments: { appUrl: ref.url, task, suite, settleMs } }, undefined,
        { timeout: 600000, resetTimeoutOnProgress: true, onprogress: p => process.stderr.write(`  # ${p.message}\n`) });
      const t = r.content[0].text;
      process.stdout.write(t.slice(0, t.indexOf('\n\n{')) + '\n');
      const verdict = JSON.parse(t.slice(t.indexOf('\n{') + 1)).verdict;
      if ((d === '' && verdict !== 'GREEN') || (d && verdict !== 'RED')) worst = 1;
    } finally { await ref.stop(); }
  }
} finally { await client.close(); await new Promise(r => emb.server.close(r)); }
process.stdout.write(worst ? '\ndemo: UNEXPECTED (the correct app should be GREEN and the defect RED)\n' : '\ndemo: as expected (correct app GREEN, defect RED)\n');
process.exit(worst);
