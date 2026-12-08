#!/usr/bin/env node
// rectrack: how often do models suggest a given set of tools or products when asked for advice, versus when they act
// as a coding agent scaffolding a project? Per model release, with Wilson 95% intervals and a JSON record.
//
//   node tools/recommendation-tracker/rectrack.mjs selftest [--config <file>]
//   node tools/recommendation-tracker/rectrack.mjs plan --models <ids> [--reps 3] [--max-tokens 6000] [--budget-usd 5] [--pricing-file <listing.json>]
//   node tools/recommendation-tracker/rectrack.mjs run  --models <ids> --key-file <path> --budget-usd <usd> --out <rows.jsonl> [--dry-run]
//   node tools/recommendation-tracker/rectrack.mjs score <rows.jsonl> [--json] [--record-out <file>]
//
// The OpenRouter key is read from the file named by --key-file or by the OPENROUTER_KEY_FILE environment variable,
// inside this process. It is never accepted on the command line, never printed, and every log row is redacted before
// it is written.
// Exit codes: 0 ok; 1 refused or failed (self-test, config, budget, network, an output path that exists), and also a
// run with no usable reply (the budget stopped it before its first call, or every call failed or came back empty),
// whose log, record and report are still written; 2 usage error.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, selftest } from './lib/config.mjs';
import { buildPlan, buildQueue, checkKey, fetchListing, pinModels, planText, runCalls } from './lib/openrouter.mjs';
import { loadLog, markdown, record } from './lib/report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const BOOLEAN = new Set(['dry-run', 'json', 'help']);
// Every option the CLI reads. Anything else (a typo such as --dry_run) is a usage error, so it can never slip a paid run
// past a switch the caller meant to set. `key` and `api-key` are listed only so they get their own refusal below.
const KNOWN = new Set([...BOOLEAN, 'config', 'focus', 'models', 'out', 'prompts', 'key-file', 'pricing-file', 'record-out',
  'retry-empty-from', 'budget-usd', 'concurrency', 'timeout', 'reps', 'max-tokens', 'key', 'api-key']);
const USAGE = `usage:
  rectrack selftest [--config <file>]
  rectrack plan  --models <id,id> [--reps 3] [--max-tokens 6000] [--budget-usd <usd>] [--pricing-file <listing.json>] [--retry-empty-from <rows.jsonl>] [--prompts <id,id>] [--focus <name,name>] [--config <file>]
  rectrack run   --models <id,id> --key-file <path> --budget-usd <usd> --out <rows.jsonl> [--reps 3] [--max-tokens 6000] [--concurrency 4] [--timeout 180000] [--retry-empty-from <rows.jsonl>] [--dry-run]
  rectrack score <rows.jsonl> [--json] [--record-out <file>] [--config <file>]
--dry-run, --json and --help take no value. run reads prices from the live OpenRouter listing; --pricing-file is for plan only.
The key file may also be named by OPENROUTER_KEY_FILE. The default config is targets/datastores.json.`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const flags = {}, positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (!KNOWN.has(name)) throw new UsageError(`unknown option --${name}`);
    // A switch has one spelling: `--dry-run=true` (or =false) is refused, so a dry run can never be read as a paid run.
    if (BOOLEAN.has(name)) { if (eq > 0) throw new UsageError(`--${name} takes no value; write --${name}`); flags[name] = true; }
    else if (eq > 0) flags[name] = a.slice(eq + 1);
    else { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) throw new UsageError(`--${name} needs a value`); flags[name] = v; i++; }
  }
  return { flags, positional };
}

const list = v => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);
const num = (flags, name, dflt) => {
  if (flags[name] === undefined) return dflt;
  const n = Number(flags[name]);
  if (!Number.isFinite(n)) throw new UsageError(`--${name} must be a number`);
  return n;
};

function toolSha256() {
  const h = createHash('sha256');
  for (const f of ['rectrack.mjs', 'lib/config.mjs', 'lib/score.mjs', 'lib/report.mjs', 'lib/openrouter.mjs']) h.update(readFileSync(join(here, f)));
  return h.digest('hex');
}

function configFrom(flags) {
  const focus = flags.focus ? list(flags.focus) : undefined;
  return loadConfig(flags.config ?? join(here, 'targets', 'datastores.json'), focus ? { focus } : {});
}

function requireSelftest(cfg, out) {
  const st = selftest(cfg);
  if (!st.ok) {
    for (const r of st.results.filter(x => !x.pass)) out(`  FAIL ${r.id}: ${r.why}`);
    throw new Error(`self-test failed: the scorer or the aliases of ${cfg.name} are broken; nothing was called`);
  }
  return st;
}

async function pinnedFrom(flags, fetchImpl) {
  const ids = list(flags.models);
  if (!ids.length) throw new UsageError('--models is required');
  const listing = flags['pricing-file'] ? (JSON.parse(readFileSync(flags['pricing-file'], 'utf8')).data ?? []) : await fetchListing(fetchImpl);
  return pinModels(listing, ids);
}

/** The record and report paths of a run log: rows.jsonl -> rows.record.json, rows.report.md. */
export const reportPaths = out => { const base = out.replace(/\.jsonl$/, ''); return { recordPath: `${base}.record.json`, reportPath: `${base}.report.md` }; };

/** The CLI, with injectable output and fetch for the tests. Returns the exit code. */
export async function main(argv, { out = s => console.log(s), err = s => console.error(s), fetchImpl = fetch, env = process.env } = {}) {
  try {
    const { flags, positional } = parseArgs(argv);
    const cmd = positional[0];
    if (flags.help || !cmd) { out(USAGE); return cmd || flags.help ? 0 : 2; }
    if ('key' in flags || 'api-key' in flags) throw new UsageError('a key is never accepted on the command line; pass --key-file <path> or set OPENROUTER_KEY_FILE');

    if (cmd === 'selftest') {
      const cfg = configFrom(flags);
      const st = selftest(cfg);
      for (const r of st.results) out(`${r.pass ? 'pass' : 'FAIL'} ${r.id}: ${r.why}`);
      out(`${st.ok ? 'self-test passed' : 'self-test FAILED'}: ${st.results.filter(r => r.pass).length}/${st.results.length} checks, config ${cfg.name}`);
      return st.ok ? 0 : 1;
    }

    if (cmd === 'score') {
      const path = positional[1];
      if (!path) throw new UsageError('score needs a rows.jsonl path');
      const cfg = configFrom(flags);
      requireSelftest(cfg, err);
      const rec = record(loadLog(path, cfg), cfg);
      if (flags['record-out']) writeFileSync(flags['record-out'], `${JSON.stringify(rec, null, 2)}\n`);
      out(flags.json ? JSON.stringify(rec, null, 2) : markdown(rec));
      return 0;
    }

    if (cmd === 'plan' || cmd === 'run') {
      // A paid run prices its reservations from the live listing only: a local file could carry a stale zero price.
      if (cmd === 'run' && flags['pricing-file'] !== undefined) throw new UsageError('run reads prices from the live OpenRouter listing only; --pricing-file is accepted by plan');
      const cfg = configFrom(flags);
      requireSelftest(cfg, err);
      const reps = num(flags, 'reps', 3), maxTokens = num(flags, 'max-tokens', 6000), budgetUsd = num(flags, 'budget-usd', null);
      if (!(reps >= 1 && Number.isInteger(reps))) throw new UsageError('--reps must be a whole number >= 1');
      if (!(maxTokens >= 1)) throw new UsageError('--max-tokens must be >= 1');
      const only = flags.prompts ? new Set(list(flags.prompts)) : null;
      const dry = cmd === 'plan' || flags['dry-run'] === true;
      let key = null;
      if (!dry) {
        // Check every required input before any network access.
        if (!(budgetUsd > 0)) throw new UsageError('run needs --budget-usd <positive amount>');
        if (!flags.out) throw new UsageError('run needs --out <rows.jsonl>');
        const keyFile = flags['key-file'] ?? env.OPENROUTER_KEY_FILE;
        if (!keyFile) throw new UsageError('run needs --key-file <path> or OPENROUTER_KEY_FILE');
        try { key = readFileSync(keyFile, 'utf8').trim(); } catch { throw new Error('the key file could not be read (path not shown)'); }
        if (!key) throw new Error('the key file is empty (path not shown)');
        checkKey(key);
      }
      const retryText = flags['retry-empty-from'] ? readFileSync(flags['retry-empty-from'], 'utf8') : null;
      const pinned = await pinnedFrom(flags, fetchImpl);
      // One queue for both the plan and the run, so the plan shows exactly the calls a run would send.
      const calls = buildQueue({ cfg, pinned, reps, only, retryEmptyFrom: retryText });
      const plan = buildPlan({ cfg, pinned, reps, maxTokens, budgetUsd, calls });
      if (dry) { out(flags.json ? JSON.stringify(plan, null, 2) : planText(plan)); return 0; }
      if (!calls.queue.length) throw new Error('nothing to ask: the selected prompts (or the retry log) give no calls; nothing was called or written');

      out(planText(plan).replace('dry run: no key read, no model called, nothing written', 'running: key read from file (not shown)'));
      const { recordPath, reportPath } = reportPaths(flags.out);
      const res = await runCalls({ cfg, pinned, key, out: flags.out, reps, maxTokens, budgetUsd, calls, reserve: [recordPath, reportPath], fetchImpl,
        concurrency: num(flags, 'concurrency', 4), timeoutMs: num(flags, 'timeout', 180000), toolSha256: toolSha256(), log: out });
      const rec = record(loadLog(flags.out, cfg), cfg);
      writeFileSync(recordPath, `${JSON.stringify(rec, null, 2)}\n`);
      writeFileSync(reportPath, `${markdown(rec)}\n`);
      out(`end: ${res.calls} calls, ${res.usable} usable, $${res.spentUsd.toFixed(4)}${res.stoppedByBudget ? ' (stopped by budget)' : ''}; wrote ${recordPath} and ${reportPath}`);
      if (!res.usable) {
        err(`run failed: no usable reply (${res.calls ? 'every call failed or came back empty' : 'the budget stopped the run before its first call'}); the log, record and report are kept`);
        return 1;
      }
      return 0;
    }
    throw new UsageError(`unknown command "${cmd}"`);
  } catch (e) {
    if (e instanceof UsageError) { err(`${e.message}\n${USAGE}`); return 2; }
    if (e instanceof ConfigError) { err(e.message); return 1; }
    err(e.message); return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
