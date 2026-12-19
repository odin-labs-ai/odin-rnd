#!/usr/bin/env node
// rectrack: how often do models suggest a given set of tools or products when asked for advice, versus when they act
// as a coding agent scaffolding a project? Per model release, with nominal Wilson 95% intervals (they assume independent
// replies) and a JSON record.
//
//   node tools/recommendation-tracker/rectrack.mjs selftest [--config <file>]
//   node tools/recommendation-tracker/rectrack.mjs plan --models <ids> [--reps 3] [--max-tokens 6000] [--budget-usd 5] [--pricing-file <listing.json>]
//   node tools/recommendation-tracker/rectrack.mjs run --spend --models <ids> --key-file <path> --budget-usd <usd> --out <rows.jsonl>
//   node tools/recommendation-tracker/rectrack.mjs score <rows.jsonl> [--json] [--record-out <file> [--overwrite]]
//
// Paid requests are sent only by `run` with `--spend`. `run` without `--spend` is a usage error that reads, fetches and
// sends nothing; `plan` (same options) shows the calls and their worst-case cost for free.
// Arguments are parsed strictly (node's util.parseArgs): an unknown option, a typo such as `-dry-run`, a stray
// positional argument, an option given twice, an option the subcommand does not take, an empty or option-shaped value,
// a blank or non-numeric number and a repeated list entry are usage errors (exit 2) before any file or network access.
// The OpenRouter key is read from the file named by --key-file or, only when --key-file is absent, by the
// OPENROUTER_KEY_FILE environment variable, inside this process. It is never accepted on the command line, never
// printed, and every log row is redacted before it is written. No message shows a key, the key file's path, or text
// from a JSON file or response body.
// Exit codes: 0 ok; 1 refused or failed (self-test, config, budget, network, an output path that exists or names an
// input), and also a run with no usable reply (the budget stopped it before its first call, or every call failed or
// came back empty), whose log, record and report are still written; 2 usage error, or a key setting that is empty or
// unusable.
import { createHash } from 'node:crypto';
import { closeSync, readFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig, parseJson, promptList, selftest } from './lib/config.mjs';
import { buildPlan, buildQueue, checkKey, fetchListing, MAX_CALLS, pinModels, plannedCalls, planText, runCalls } from './lib/openrouter.mjs';
import { loadLog, logFromText, markdown, record } from './lib/report.mjs';
import { claimFiles, OutputError, publishFile, sameFile, writeAll } from './lib/safe-write.mjs';

export { sameFile };
const here = dirname(fileURLToPath(import.meta.url));

const S = { type: 'string' }, B = { type: 'boolean' };
/** Every option the CLI reads. Anything else is a usage error (strict parsing). */
const OPTIONS = {
  config: S, focus: S, models: S, prompts: S, reps: S, 'max-tokens': S, 'budget-usd': S, 'pricing-file': S, 'retry-empty-from': S,
  'key-file': S, out: S, timeout: S, 'record-out': S, json: B, spend: B, overwrite: B, help: B,
};
/** The options each subcommand takes; any other given option is a usage error, never silently ignored. */
const PLAN_OPTS = ['config', 'focus', 'models', 'prompts', 'reps', 'max-tokens', 'budget-usd', 'retry-empty-from'];
const ALLOWED = {
  selftest: ['config', 'focus'],
  score: ['config', 'focus', 'json', 'record-out', 'overwrite'],
  plan: [...PLAN_OPTS, 'pricing-file', 'json'],
  run: [...PLAN_OPTS, 'spend', 'key-file', 'out', 'timeout'],
};

const USAGE = `usage:
  rectrack selftest [--config <file>] [--focus <name,name>]
  rectrack plan  --models <id,id> [--reps 3] [--max-tokens 6000] [--budget-usd <usd>] [--pricing-file <listing.json>] [--retry-empty-from <rows.jsonl>] [--prompts <id,id>] [--focus <name,name>] [--config <file>] [--json]
  rectrack run   --spend --models <id,id> --key-file <path> --budget-usd <usd> --out <rows.jsonl> [--reps 3] [--max-tokens 6000] [--timeout 180000 (ms, at most 600000)] [--retry-empty-from <rows.jsonl>] [--prompts <id,id>] [--focus <name,name>] [--config <file>]
  rectrack score <rows.jsonl> [--json] [--record-out <file> [--overwrite]] [--focus <name,name>] [--config <file>]
run sends paid requests only with --spend; without it nothing is read, fetched or sent (use plan to see the calls and their cost).
--spend, --json, --overwrite and --help take no value. run reads prices from the live OpenRouter listing; --pricing-file is for plan only.
The key file may also be named by OPENROUTER_KEY_FILE (used only when --key-file is absent). The default config is targets/datastores.json.`;

class UsageError extends Error {}
/** A key setting that is empty or unusable (exit 2, no usage text). */
class KeySourceError extends Error {}

/**
 * A parseArgs error as a constant message. An unknown option is never echoed (a key pasted as an option must not
 * reach the terminal); an option is named only when it is one this tool defines.
 */
function argError(e) {
  if (e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') return 'unknown option (not echoed); the options are listed below';
  const quoted = (/'(-[^']*)'/.exec(String(e.message))?.[1] ?? '').split(/[\s,]/)[0];
  const name = Object.hasOwn(OPTIONS, quoted.replace(/^--/, '')) && quoted.startsWith('--') ? quoted : 'an option';
  if (e.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
    return /does not take an argument/.test(e.message) ? `${name} takes no value; write ${name} alone` : `${name} needs a value, and a value cannot start with "-"`;
  }
  return 'the arguments could not be parsed';
}

/** A string option's value: not empty or blank, and not shaped like an option. */
function checkValue(name, v) {
  if (!String(v).trim()) throw new UsageError(`--${name} is empty; give it a value or leave the option out`);
  if (String(v).startsWith('-')) throw new UsageError(`--${name} has a value that starts with "-", which reads as an option; no value of this tool starts with "-"`);
}

/** Strict parsing: returns { values, positionals }; every refusal is a UsageError. */
export function parseCli(argv) {
  // A key is never an option: refused with its own message (and never echoed) before parsing.
  for (const a of argv) { if (a === '--') break; if (/^--(key|api-key)(=|$)/.test(a)) throw new UsageError('a key is never accepted on the command line; pass --key-file <path> or set OPENROUTER_KEY_FILE'); }
  let parsed;
  try { parsed = parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: true, tokens: true }); } catch (e) { throw new UsageError(argError(e)); }
  const { values, positionals, tokens } = parsed;
  const seen = new Set();
  for (const t of tokens) {
    if (t.kind !== 'option') continue;
    if (seen.has(t.name)) throw new UsageError(`--${t.name} is given more than once; give it once`);
    seen.add(t.name);
  }
  for (const [name, v] of Object.entries(values)) if (OPTIONS[name].type === 'string') checkValue(name, v);
  return { values, positionals };
}

/** A comma-separated list option: every entry non-empty, none option-shaped, none repeated. */
function list(values, name) {
  if (values[name] === undefined) return null;
  const xs = String(values[name]).split(',').map(s => s.trim());
  if (xs.some(x => !x)) throw new UsageError(`--${name} is empty or has an empty entry`);
  if (xs.some(x => x.startsWith('-'))) throw new UsageError(`--${name} has an entry that starts with "-"`);
  if (new Set(xs).size !== xs.length) throw new UsageError(`--${name} lists the same entry twice; each entry once`);
  return xs;
}

// Digits only, with an optional fraction and exponent: blank, whitespace, signs, hex and words are refused (Number('')
// is 0, Number(' ') is 0, Number('0x10') is 16, so Number() alone is never the check).
const DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** The longest --timeout accepted, in ms (10 minutes); a larger value is a usage error. */
const MAX_TIMEOUT_MS = 600000;
function number(values, name, dflt, { integer, max = Infinity }) {
  const v = values[name];
  if (v === undefined) return dflt;
  const n = DECIMAL.test(v) ? Number(v) : NaN;
  if (integer && !(Number.isSafeInteger(n) && n >= 1)) throw new UsageError(`--${name} must be a whole number >= 1`);
  if (n > max) throw new UsageError(`--${name} must be at most ${max}`);
  if (!integer && !(Number.isFinite(n) && n > 0)) throw new UsageError(`--${name} must be a positive number`);
  return n;
}

function toolSha256() {
  const h = createHash('sha256');
  for (const f of ['rectrack.mjs', 'lib/config.mjs', 'lib/score.mjs', 'lib/report.mjs', 'lib/openrouter.mjs', 'lib/safe-write.mjs']) h.update(readFileSync(join(here, f)));
  return h.digest('hex');
}

function configFrom(values) {
  const focus = list(values, 'focus');
  return loadConfig(values.config ?? join(here, 'targets', 'datastores.json'), focus ? { focus } : {});
}

/**
 * Refuse a config whose self-test fails. The message is constant apart from two counts: no config value (its name, a
 * fixture or control id, a product name) reaches stderr. `rectrack selftest` lists the failing checks by id.
 */
function requireSelftest(cfg) {
  const st = selftest(cfg);
  if (!st.ok) {
    const failed = st.results.filter(x => !x.pass).length;
    throw new Error(`self-test failed (${failed} of ${st.results.length} checks): the scorer or the aliases of the config are broken; nothing was called. Run rectrack selftest with the same --config and --focus to see the failing checks`);
  }
  return st;
}

/** Read a file named by an option; a failure names the option, never the path. */
function readNamed(path, option) {
  try { return readFileSync(path, 'utf8'); } catch { throw new Error(`could not read the file named by ${option} (path not shown)`); }
}

/**
 * The key, from --key-file or (only when --key-file is absent) the file named by OPENROUTER_KEY_FILE. A setting that is
 * given but empty, an unreadable or empty file, or a file that does not hold one key is refused (exit 2). There is no
 * other source: no fallback from one setting to the other, and no key taken from any environment variable.
 */
function readKey(values, env) {
  let setting, file;
  if (values['key-file'] !== undefined) { setting = '--key-file'; file = values['key-file']; }
  else if (env.OPENROUTER_KEY_FILE !== undefined) {
    setting = 'OPENROUTER_KEY_FILE'; file = env.OPENROUTER_KEY_FILE;
    if (!String(file).trim()) throw new KeySourceError('OPENROUTER_KEY_FILE is set but empty; name the key file there or pass --key-file <path>. Nothing was read or sent');
  } else throw new UsageError('run --spend needs --key-file <path> or OPENROUTER_KEY_FILE');
  let key;
  try { key = readFileSync(file, 'utf8').trim(); } catch { throw new KeySourceError(`could not read the file named by ${setting} (path not shown); nothing was sent`); }
  if (!key) throw new KeySourceError(`the file named by ${setting} is empty (path not shown); nothing was sent`);
  try { checkKey(key); } catch (e) { throw new KeySourceError(`the file named by ${setting}: ${e.message}`); }
  return { key, file };
}

/** Prompt ids the config does not have are refused, never silently dropped from the queue. */
function promptSelector(values, cfg) {
  const ids = list(values, 'prompts');
  if (!ids) return null;
  const known = new Set(promptList(cfg).map(p => p.promptId));
  if (ids.some(id => !known.has(id))) throw new UsageError('--prompts names a prompt id the config does not have; the prompt ids are each task id in the config followed by :advice or :agent, and each control id');
  return new Set(ids);
}

async function pinnedFrom(values, fetchImpl) {
  const ids = list(values, 'models');
  if (!ids) throw new UsageError('--models is required');
  let listing;
  if (values['pricing-file'] !== undefined) {
    listing = parseJson(readNamed(values['pricing-file'], '--pricing-file'), 'the file named by --pricing-file')?.data;
    if (!Array.isArray(listing)) throw new Error('the file named by --pricing-file has no data list (a saved /api/v1/models listing has one)');
  } else listing = await fetchListing(fetchImpl);
  return pinModels(listing, ids);
}

/** The record and report paths of a run log: rows.jsonl -> rows.record.json, rows.report.md. */
export const reportPaths = out => { const base = out.replace(/\.jsonl$/, ''); return { recordPath: `${base}.record.json`, reportPath: `${base}.report.md` }; };

/** The CLI, with injectable output, fetch and environment for the tests. Returns the exit code. */
export async function main(argv, { out = s => console.log(s), err = s => console.error(s), fetchImpl = fetch, env = process.env, writeImpl = writeSync } = {}) {
  try {
    const { values, positionals } = parseCli(argv);
    const cmd = positionals[0];
    if (values.help) { out(USAGE); return 0; }
    if (!cmd) { err(USAGE); return 2; }
    // An own-property check (`in` would admit inherited names such as "constructor"), and a constant message: the text
    // in the command position is never printed (a key pasted there by mistake must not reach the terminal).
    if (!Object.hasOwn(ALLOWED, cmd)) throw new UsageError('unknown command; the commands are selftest, plan, run and score');
    if (positionals.length > (cmd === 'score' ? 2 : 1)) throw new UsageError(`${cmd} takes ${cmd === 'score' ? 'one log path' : 'no further argument'}; an extra argument is refused (a misspelled option such as -dry-run is not an option)`);
    for (const name of Object.keys(values)) {
      if (name === 'help' || ALLOWED[cmd].includes(name)) continue;
      // A paid run prices its reservations from the live listing only: a local file could carry a stale zero price.
      if (cmd === 'run' && name === 'pricing-file') throw new UsageError('run reads prices from the live OpenRouter listing only; --pricing-file is accepted by plan');
      throw new UsageError(`--${name} is not an option of ${cmd}`);
    }

    if (cmd === 'selftest') {
      const cfg = configFrom(values);
      const st = selftest(cfg);
      for (const r of st.results) out(`${r.pass ? 'pass' : 'FAIL'} ${r.id}: ${r.why}`);
      out(`${st.ok ? 'self-test passed' : 'self-test FAILED'}: ${st.results.filter(r => r.pass).length}/${st.results.length} checks, config sha256 ${String(cfg.sha256).slice(0, 12)}`);
      return st.ok ? 0 : 1;
    }

    if (cmd === 'score') {
      const path = positionals[1];
      if (!path || !path.trim()) throw new UsageError('score needs a rows.jsonl path');
      if (values.overwrite && values['record-out'] === undefined) throw new UsageError('--overwrite applies to --record-out only');
      const cfg = configFrom(values);
      requireSelftest(cfg, err);
      const log = loadLog(path, cfg, 'the log being scored');
      // A log with neither a session row nor a call row is not a run log: nothing is scored or written.
      if (!log.session && !log.calls.length) throw new UsageError('the log being scored holds no session row and no call row; it is not a run log, so nothing was scored or written');
      const rec = record(log, cfg);
      if (values['record-out'] !== undefined) {
        // The record never replaces an input (the log or the config), with or without --overwrite (publishFile). A failed
        // write or close leaves the new file incomplete and names it, or (with --overwrite) leaves the old record
        // unchanged and names the temporary file. Nothing is deleted.
        publishFile(values['record-out'], `${JSON.stringify(rec, null, 2)}\n`, { label: '--record-out', overwrite: values.overwrite === true, writeImpl,
          inputs: [{ path, role: 'the log being scored' }, { path: cfg.path, role: 'the config' }] });
      }
      out(values.json ? JSON.stringify(rec, null, 2) : markdown(rec));
      return 0;
    }

    // plan and run --spend. Every value is checked first, so a bad value is reported as such with or without --spend.
    const reps = number(values, 'reps', 3, { integer: true }), maxTokens = number(values, 'max-tokens', 6000, { integer: true });
    const budgetUsd = number(values, 'budget-usd', null, { integer: false });
    const timeoutMs = number(values, 'timeout', 180000, { integer: true, max: MAX_TIMEOUT_MS });
    list(values, 'prompts'); list(values, 'focus');
    if (!list(values, 'models')) throw new UsageError('--models is required');
    const spend = cmd === 'run';
    if (spend && values.spend !== true) {
      throw new UsageError('run sends paid requests only with --spend; without it nothing is read, fetched or sent. To see the calls and their estimated worst-case cost for free, use plan with the same --models, --reps, --max-tokens and --budget-usd');
    }
    // Every required input is checked before any network access. The order: the arguments, then the config (read and
    // self-tested), then the --prompts ids against it, then the key file.
    if (spend && budgetUsd == null) throw new UsageError('run --spend needs --budget-usd <positive amount>');
    if (spend && values.out === undefined) throw new UsageError('run --spend needs --out <rows.jsonl>');
    const cfg = configFrom(values);
    requireSelftest(cfg, err);
    const only = promptSelector(values, cfg);
    // A run's size is bounded before any queue is built (a retry's size is bounded by its log, and --reps is not used).
    if (values['retry-empty-from'] === undefined) {
      const planned = plannedCalls(list(values, 'models').length, promptList(cfg).filter(p => !only || only.has(p.promptId)).length, reps);
      if (planned > MAX_CALLS) throw new UsageError(`the run would plan ${planned} calls (models x prompts x reps); at most ${MAX_CALLS} calls are planned in one run. Lower --reps or select fewer --models or --prompts`);
    }
    let key = null, keyFile = null;
    if (spend) ({ key, file: keyFile } = readKey(values, env));
    const retryText = values['retry-empty-from'] !== undefined ? readNamed(values['retry-empty-from'], '--retry-empty-from') : null;

    if (!spend) {
      const pinned = await pinnedFrom(values, fetchImpl);
      // One queue for both the plan and the run, so the plan shows exactly the calls a run would send.
      const calls = buildQueue({ cfg, pinned, reps, only, retryEmptyFrom: retryText });
      const plan = buildPlan({ cfg, pinned, reps, maxTokens, budgetUsd, calls });
      out(values.json ? JSON.stringify(plan, null, 2) : planText(plan));
      return 0;
    }

    // Claim the log, the record and the report (exclusive create; none may be an input) before the listing is fetched.
    const { recordPath, reportPath } = reportPaths(values.out);
    const inputs = [{ path: cfg.path, role: 'the config' }, { path: keyFile, role: 'the key file' }, { path: values['retry-empty-from'], role: 'the retry log' }];
    const claim = claimFiles([{ path: values.out, label: '--out' }, { path: recordPath, label: 'the record path derived from --out' },
      { path: reportPath, label: 'the report path derived from --out' }], inputs);
    let pinned, calls, plan;
    try {
      pinned = await pinnedFrom(values, fetchImpl);
      calls = buildQueue({ cfg, pinned, reps, only, retryEmptyFrom: retryText });
      plan = buildPlan({ cfg, pinned, reps, maxTokens, budgetUsd, calls });
      if (!calls.queue.length) throw new Error('nothing to ask: the selected prompts (or the retry log) give no calls; nothing was called or written');
    } catch (e) {
      // Refused before any model request: the three paths this run claimed are left as they are (a path is never
      // removed by name; another file may have taken it) and named below as claimed, for the user to check.
      e.createdFiles = claim.release();
      throw e;
    }
    const [logFd, recordFd, reportFd] = claim.fds;
    try {
      out(planText(plan).replace('dry run: no key read, no model called, nothing written', 'running (--spend): key read from file (not shown)'));
      const res = await runCalls({ cfg, pinned, key, fd: logFd, reps, maxTokens, budgetUsd, calls, fetchImpl, timeoutMs, toolSha256: toolSha256(), log: out, writeImpl });
      // The record and the report are built from the lines this run wrote, never by reopening --out by name.
      const rec = record(logFromText(Buffer.from(res.logText, 'utf8'), cfg, basename(values.out), 'the run log'), cfg);
      writeAll(recordFd, `${JSON.stringify(rec, null, 2)}\n`, writeImpl);
      writeAll(reportFd, `${markdown(rec)}\n`, writeImpl);
      out(`end: ${res.calls} calls, ${res.usable} usable, $${res.spentUsd.toFixed(4)}${res.stoppedByBudget ? ' (stopped by budget)' : ''}; wrote ${recordPath} and ${reportPath}`);
      if (!res.usable) {
        err(`run failed: no usable reply (${res.calls ? 'every call failed or came back empty' : 'the budget stopped the run before its first call'}); the log, record and report are kept`);
        return 1;
      }
      return 0;
    } finally { closeSync(recordFd); closeSync(reportFd); }
  } catch (e) {
    // Output paths this run claimed before it was refused are never removed by the tool: they are named here, without
    // advice to remove them, because another file may have taken a name since.
    for (const p of Array.isArray(e?.createdFiles) ? e.createdFiles : []) err(`claimed by this run (another file may have taken the name since; check before removing it): ${p}`);
    if (e instanceof UsageError) { err(`${e.message}\n${USAGE}`); return 2; }
    if (e instanceof KeySourceError) { err(e.message); return 2; }
    if (e instanceof ConfigError || e instanceof OutputError) { err(e.message); return 1; }
    // A system error's own message carries a path: show its code only.
    if (typeof e?.code === 'string' && e.syscall) { err(`a file or network operation failed (${e.code}); details are not shown`); return 1; }
    err(String(e?.message ?? e)); return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
