#!/usr/bin/env node
// rectrack: how often do models suggest a given set of tools or products when asked for advice, versus when they act
// as a coding agent scaffolding a project? Per model release, with Wilson 95% intervals and a JSON record.
//
//   node tools/recommendation-tracker/rectrack.mjs selftest [--config <file>]
//   node tools/recommendation-tracker/rectrack.mjs plan --models <ids> [--reps 3] [--max-tokens 6000] [--budget-usd 5] [--pricing-file <listing.json>]
//   node tools/recommendation-tracker/rectrack.mjs run  --models <ids> --key-file <path> --budget-usd <cap> --out <rows.jsonl> [--dry-run]
//   node tools/recommendation-tracker/rectrack.mjs score <rows.jsonl> [--json] [--record-out <file>]
//
// The OpenRouter key is read from the file named by --key-file or by the OPENROUTER_KEY_FILE environment variable,
// inside this process. It is never accepted on the command line, never printed and never written to the log.
// Exit codes: 0 ok, 1 refused or failed (self-test, config, budget, network), 2 usage error.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, selftest } from './lib/config.mjs';
import { buildPlan, fetchListing, pinModels, planText, runCalls } from './lib/openrouter.mjs';
import { loadLog, markdown, record } from './lib/report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const BOOLEAN = new Set(['dry-run', 'json', 'help']);
const USAGE = `usage:
  rectrack selftest [--config <file>]
  rectrack plan  --models <id,id> [--reps 3] [--max-tokens 6000] [--budget-usd <cap>] [--pricing-file <listing.json>] [--prompts <id,id>] [--focus <name,name>] [--config <file>]
  rectrack run   --models <id,id> --key-file <path> --budget-usd <cap> --out <rows.jsonl> [--reps 3] [--max-tokens 6000] [--concurrency 4] [--timeout 180000] [--retry-empty-from <rows.jsonl>] [--dry-run]
  rectrack score <rows.jsonl> [--json] [--record-out <file>] [--config <file>]
The key file may also be named by OPENROUTER_KEY_FILE. The default config is targets/datastores.json.`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const flags = {}, positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (eq > 0) flags[name] = a.slice(eq + 1);
    else if (BOOLEAN.has(name)) flags[name] = true;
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
      const cfg = configFrom(flags);
      requireSelftest(cfg, err);
      const reps = num(flags, 'reps', 3), maxTokens = num(flags, 'max-tokens', 6000), budgetUsd = num(flags, 'budget-usd', null);
      if (!(reps >= 1 && Number.isInteger(reps))) throw new UsageError('--reps must be a whole number >= 1');
      if (!(maxTokens >= 1)) throw new UsageError('--max-tokens must be >= 1');
      const only = flags.prompts ? new Set(list(flags.prompts)) : null;
      const dry = cmd === 'plan' || flags['dry-run'] === true;
      if (!dry) {
        // Check every required input before any network access.
        if (!(budgetUsd > 0)) throw new UsageError('run needs --budget-usd <positive cap>');
        if (!flags.out) throw new UsageError('run needs --out <rows.jsonl>');
        if (!(flags['key-file'] ?? env.OPENROUTER_KEY_FILE)) throw new UsageError('run needs --key-file <path> or OPENROUTER_KEY_FILE');
      }
      const pinned = await pinnedFrom(flags, fetchImpl);
      const plan = buildPlan({ cfg, pinned, reps, maxTokens, budgetUsd, only });
      if (dry) { out(flags.json ? JSON.stringify(plan, null, 2) : planText(plan)); return 0; }

      const keyFile = flags['key-file'] ?? env.OPENROUTER_KEY_FILE;
      let key;
      try { key = readFileSync(keyFile, 'utf8').trim(); } catch { throw new Error('the key file could not be read (path not shown)'); }
      if (!key) throw new Error('the key file is empty (path not shown)');
      out(planText(plan).replace('dry run: no key read, no model called, nothing written', 'running: key read from file (not shown)'));
      const res = await runCalls({ cfg, pinned, key, out: flags.out, reps, maxTokens, budgetUsd, only, fetchImpl,
        concurrency: num(flags, 'concurrency', 4), timeoutMs: num(flags, 'timeout', 180000), retryEmptyFrom: flags['retry-empty-from'] ?? null, toolSha256: toolSha256(), log: out });
      const rec = record(loadLog(flags.out, cfg), cfg);
      const base = flags.out.replace(/\.jsonl$/, '');
      writeFileSync(`${base}.record.json`, `${JSON.stringify(rec, null, 2)}\n`);
      writeFileSync(`${base}.report.md`, `${markdown(rec)}\n`);
      out(`end: ${res.calls} calls, $${res.spentUsd.toFixed(4)}${res.stoppedByBudget ? ' (stopped by budget)' : ''}; wrote ${base}.record.json and ${base}.report.md`);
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
