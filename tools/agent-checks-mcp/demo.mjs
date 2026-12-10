#!/usr/bin/env node
// Demo: see the MCP server work end to end without an app of your own. It starts the fixture embedder and the
// reference app (fixtures/, a JSON-file fixture, no database), connects a real MCP client to server.mjs over
// stdio, and calls run_checks: once against the correct reference, which must be GREEN, and once with a named defect,
// which must come back RED with exactly the checks of that suite that list it as known-red (catalogue.mjs) FAIL and
// every other check PASS: any other outcome (another check FAIL, a listed check PASS, any check NOT RUN) is reported
// as UNEXPECTED and exits 1.
//
//   node demo.mjs [--task t07] [--suite probe|hard] [--defect rownumber] [--settle-ms 0]
//
// Defect indexlag hides each write from search for 14 s (fixtures/reference-server.mjs, INDEX_LAG_MS): with the default
// pause of 0 the t01 delete check misses kept memories too and the demo reports a mismatch. Give it a longer pause:
//   node demo.mjs --task t01 --defect indexlag --settle-ms 20000
//
// The command line is checked before anything starts (cli-args.mjs): an unknown option, an empty or option-shaped
// value, a --settle-ms that is not a whole number in 0-600000, a repeated option, a stray argument, an unknown task or
// suite, or a defect no check of that suite lists exits 2. One leading "--" is ignored (pnpm passes it on).
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expectedRed, matchesExpectedRed, resolveTask } from './catalogue.mjs';
import { parseCli, UsageError } from './cli-args.mjs';
import { ROOT, startFixtureEmbedder, startReference } from './fixtures/reference-fixture.mjs';

const USAGE = 'usage: node demo.mjs [--task t01|t06|t07] [--suite probe|hard] [--defect name] [--settle-ms N]';
const DEFAULT_DEFECT = { 't01-agent-memory': 'postfilter', 't06-tenant-notes': 'folderabsentonly', 't07-chat-history': 'rownumber' };

function parseDemoArgs(argv) {
  const { values, int } = parseCli(argv, {
    task: { type: 'string' }, suite: { type: 'string' }, defect: { type: 'string' }, 'settle-ms': { type: 'string' },
  }, { leadingDashDash: true });
  const task = resolveTask(values.task ?? 't07');
  if (!task) throw new UsageError('--task must be t01, t06 or t07 (or a full task id)');
  const suite = values.suite ?? 'probe';
  if (!['probe', 'hard'].includes(suite)) throw new UsageError('--suite must be probe or hard');
  const settleMs = values['settle-ms'] === undefined ? 0 : int('settle-ms', 0, 600000);
  const defect = values.defect ?? DEFAULT_DEFECT[task];
  const want = expectedRed(task, suite, defect).sort();
  if (!want.length) throw new UsageError('--defect is not listed as known-red for any check of that task and suite');
  return { task, suite, settleMs, defect, want };
}

let opts;
try { opts = parseDemoArgs(process.argv.slice(2)); } catch (e) {
  if (!(e instanceof UsageError)) throw e;
  process.stderr.write(`demo: ${e.message}\n${USAGE}\n`); process.exit(2);
}
const { task, suite, settleMs, defect, want } = opts;

let worst = 0;
try {
  const emb = await startFixtureEmbedder();
  const client = new Client({ name: 'agent-checks-mcp-demo', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, 'server.mjs')], cwd: ROOT, stderr: 'ignore' }));
  try {
    for (const d of ['', defect]) {
      const ref = await startReference({ task, defect: d, embedUrl: emb.url });
      try {
        process.stdout.write(`\n=== reference app ${d ? `with defect "${d}"` : '(correct)'}: run_checks {task: ${task}, suite: ${suite}, settleMs: ${settleMs}}\n`);
        const r = await client.callTool({ name: 'run_checks', arguments: { appUrl: ref.url, task, suite, settleMs } }, undefined,
          { timeout: 600000, resetTimeoutOnProgress: true, onprogress: p => process.stderr.write(`  # ${p.message}\n`) });
        const t = r.content[0].text;
        if (r.isError) { process.stdout.write(`run_checks refused: ${t}\n`); worst = 1; break; }
        process.stdout.write(t.slice(0, t.indexOf('\n\n{')) + '\n');
        const p = JSON.parse(t.slice(t.indexOf('\n{') + 1));
        const notPass = p.checks.filter(c => c.status !== 'PASS').map(c => `${c.id} ${c.status}`).sort();
        const ok = d === '' ? p.verdict === 'GREEN' : matchesExpectedRed(p, want);
        if (d) process.stdout.write(`expected FAIL: ${want.join(', ')}; not PASS: ${notPass.join(', ') || 'none'} -> ${ok ? 'match' : 'MISMATCH'}\n`);
        if (!ok) worst = 1;
      } finally { await ref.stop(); }
    }
  } finally { await client.close(); await new Promise(r => emb.server.close(r)); }
} catch (e) {
  // The error class only: a message or stack can carry a path into this folder.
  process.stderr.write(`demo: failed (${e?.name || 'error'})\n`); process.exit(1);
}
process.stdout.write(worst ? `\ndemo: UNEXPECTED (the correct app should be GREEN and the defect should make exactly ${want.join(', ')} FAIL, every other check PASS)\n` : `\ndemo: as expected (correct app GREEN; defect ${defect} made exactly ${want.join(', ')} FAIL, every other check PASS)\n`);
process.exit(worst);
