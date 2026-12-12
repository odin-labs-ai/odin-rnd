// OpenRouter access for the recommendation tracker: the public model listing (pricing, release date), the plan and
// cost estimate, and the budget-guarded runner. `fetch` is injected everywhere, so the tests never touch the network.
//
// The runner sends one call at a time, in queue order, and never retries a call: a failed call (an error, a timeout
// or an empty reply) is recorded in the log as failed, for a manual re-run with --retry-empty-from.
//
// Budget guard: before each call the runner reserves that call's estimated worst-case price (prompt tokens counted as
// one per UTF-8 byte of the prompt plus a framing allowance, x the prompt price; + max_tokens x the higher of the
// completion and reasoning prices; + any per-request price) and does not send it when recorded spend + this
// reservation would pass --budget-usd. The refusal is a row in the log. The reservation is an estimate: the provider's
// tokenizer and billing decide the final bill, so the recorded spend can end above the budget.
// The spend is the sum of each response's usage.cost when that is a finite number >= 0. Otherwise the call is charged
// its reservation, with one exception: an HTTP 4xx whose body carries no usage (the router refused the request before
// any generation, a 429 included) is charged zero. An ambiguous failure (a 5xx such as a 504 gateway timeout, a timeout
// or a network error after the request was sent) does not show that generation stopped or was not billed, so it is
// charged its reservation.
import { createHash } from 'node:crypto';
import { closeSync, writeSync } from 'node:fs';
import { checkCallRows, parseJsonl, promptList } from './config.mjs';
import { claimFiles, writeAll } from './safe-write.mjs';

export const API = 'https://openrouter.ai/api/v1';
export const sha256 = b => createHash('sha256').update(b).digest('hex');

/** The public model listing (no key needed). Messages never quote the response body. */
export async function fetchListing(fetchImpl = fetch) {
  const res = await fetchImpl(`${API}/models`);
  if (!res.ok) throw new Error(`OpenRouter /models answered HTTP ${Number(res.status)}`);
  let json;
  try { json = await res.json(); } catch { throw new Error('the OpenRouter model listing is not valid JSON (its content is not shown)'); }
  if (!Array.isArray(json?.data)) throw new Error('the OpenRouter model listing has no data list');
  return json.data;
}

/**
 * Pin each requested id to its listing entry. Throws when an id is not listed today, or when its prompt or completion
 * price is missing, not a number or negative (router ids list "-1"): the budget guard cannot bound such a model, so it
 * is refused rather than priced at zero.
 */
export function pinModels(listing, ids) {
  if (!Array.isArray(listing)) throw new Error('the model listing has no data list');
  return ids.map((id, i) => {
    // A --models value is command-line text: a message names its position, never the value.
    const which = `model ${i + 1} of --models`;
    const m = listing.find(x => x?.id === id);
    if (!m) throw new Error(`${which} is not in OpenRouter's /api/v1/models listing`);
    const price = (key, required) => {
      const v = m.pricing?.[key];
      if (v == null) { if (required) throw new Error(`${which} lists no ${key} price; the budget guard cannot bound it`); return null; }
      // Only a number or a nonblank numeric string is a price: Number() would turn "", " ", false and [] into a zero.
      const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN;
      // The listed value is not quoted: a message never carries text from a response body.
      if (!Number.isFinite(n) || n < 0) throw new Error(`${which} lists a ${key} price that is not a number >= 0; the budget guard cannot bound it`);
      return n;
    };
    return { id, canonicalSlug: m.canonical_slug ?? null, created: m.created ? new Date(m.created * 1000).toISOString().slice(0, 10) : null,
      pricing: { prompt: price('prompt', true), completion: price('completion', true), internal_reasoning: price('internal_reasoning', false), request: price('request', false) } };
  });
}

/** Tokens allowed for the chat framing around the one user message (role markers, template tokens). */
export const FRAMING_TOKENS = 64;

/**
 * Prompt tokens, estimated high on purpose: one token per UTF-8 byte of the prompt (a token covers at least one byte in
 * byte-level and byte-fallback tokenizers) plus FRAMING_TOKENS. An estimate, not a guarantee: the provider's tokenizer
 * and any prompt the provider adds decide the billed count.
 */
export const promptTokens = text => Buffer.byteLength(String(text), 'utf8') + FRAMING_TOKENS;

/** The estimated worst-case USD price of one call (the reservation). */
export function worstCost(pin, text, maxTokens) {
  const out = Math.max(pin.pricing.completion ?? 0, pin.pricing.internal_reasoning ?? 0);
  return (pin.pricing.prompt ?? 0) * promptTokens(text) + out * maxTokens + (pin.pricing.request ?? 0);
}

/** The most calls one run may plan (models x prompts x reps). A larger run is refused before its queue is built. */
export const MAX_CALLS = 100000;
export const plannedCalls = (models, prompts, reps) => models * prompts * reps;

/** Every call of a run, rep-major: every model and prompt of rep 1, then rep 2, ... */
export function callQueue(cfg, pinned, reps, only = null) {
  const prompts = promptList(cfg).filter(p => !only || only.has(p.promptId));
  const planned = plannedCalls(pinned.length, prompts.length, reps);
  if (!(planned <= MAX_CALLS)) throw new Error(`the run would plan ${planned} calls; at most ${MAX_CALLS} are planned in one run`);
  const q = [];
  for (let rep = 1; rep <= reps; rep++) for (const m of pinned) for (const p of prompts) q.push({ rep, m, p });
  return { prompts, queue: q };
}

/**
 * The calls of a run, built once and used for both the plan and the run. With `retryEmptyFrom` (the text of an earlier
 * log) the queue is only the cells that failed or came back with no text there, each with its original rep number,
 * for the pinned models and the selected prompts; `reps` is then not used. A cell is retried only when the prompt text
 * the config gives today hashes to the promptSha256 the earlier row recorded: an edited task or template would
 * otherwise ask a different question under the old cell's name, so a mismatch (or a row without a hash) refuses the
 * whole retry. Messages name log lines by number, never by their content.
 */
export function buildQueue({ cfg, pinned, reps, only = null, retryEmptyFrom = null }) {
  // The ordinary queue is built only for an ordinary run: a retry never reads `reps`.
  if (retryEmptyFrom == null) return { ...callQueue(cfg, pinned, reps, only), retry: null };
  const prompts = promptList(cfg).filter(p => !only || only.has(p.promptId));
  const rows = parseJsonl(retryEmptyFrom, 'the retry log').filter(x => x.row !== null && typeof x.row === 'object');
  // The same one-log-one-run rule as score: a log with two session rows mixes two runs, so its cells are not retried.
  const sessions = rows.filter(x => x.row.kind === 'session').length;
  if (sessions > 1) throw new Error(`the retry log holds ${sessions} session rows; one log holds one run, so no cell of it is retried`);
  // Every call row is checked (ok, rep, costUsd) and no cell may appear twice, failed or not, before any is selected.
  checkCallRows(rows.filter(x => x.row.kind === 'call').map(x => x.row), 'the retry log');
  const prior = rows.filter(({ row: r }) => r.kind === 'call' && (!r.ok || typeof r.text !== 'string' || !r.text.trim()));
  // A cell is retried only when the log's own session row pinned its model (a non-empty string id in its models list):
  // a log whose session pins nothing, pins other models, or has no session row selects no cell.
  const session = rows.find(x => x.row.kind === 'session')?.row;
  const logPins = new Set((Array.isArray(session?.models) ? session.models : []).map(x => x?.id).filter(id => typeof id === 'string' && id.trim()));
  const retryQueue = [];
  for (const { line, row: r } of prior) {
    const m = pinned.find(x => x.id === r.model), p = prompts.find(x => x.promptId === r.promptId);
    if (!m || !p || !logPins.has(r.model)) continue;
    if (r.promptSha256 !== sha256(p.text)) throw new Error(`the retry log's line ${line} was asked with a prompt text other than the one the config gives today (its promptSha256 differs or is missing); the task or template changed, so no cell is retried`);
    // The same ceiling as an ordinary run: a retry log cannot select more calls than one run may plan.
    if (retryQueue.length >= MAX_CALLS) throw new Error(`the retry log selects more than ${MAX_CALLS} calls; at most ${MAX_CALLS} are planned in one run, so no cell is retried`);
    retryQueue.push({ rep: r.rep, m, p });
  }
  return { prompts, queue: retryQueue, retry: { cells: prior.length, queued: retryQueue.length } };
}

/** The plan printed by plan (and by run --spend before it sends): calls, estimated worst case per model and in total, where the budget would stop it. */
export function buildPlan({ cfg, pinned, reps, maxTokens, budgetUsd = null, only = null, calls = null }) {
  const { prompts, queue, retry } = calls ?? buildQueue({ cfg, pinned, reps, only });
  // Full precision for every decision; worstUsd and totalWorstUsd are rounded to 6 decimals for display only.
  const exact = pinned.map(m => queue.filter(x => x.m === m).reduce((s, x) => s + worstCost(m, x.p.text, maxTokens), 0));
  const perModel = pinned.map((m, i) => ({ id: m.id, created: m.created, pricing: m.pricing, calls: queue.filter(x => x.m === m).length, worstUsd: +exact[i].toFixed(6) }));
  const totalWorstUsd = +exact.reduce((s, v) => s + v, 0).toFixed(6);
  let callsWithinBudget = null, completeRepsWithinBudget = null;
  if (budgetUsd != null) {
    let acc = 0; callsWithinBudget = 0;
    for (const x of queue) { const w = worstCost(x.m, x.p.text, maxTokens); if (acc + w > budgetUsd) break; acc += w; callsWithinBudget++; }
    const perRep = pinned.length * prompts.length;
    completeRepsWithinBudget = retry ? null : perRep ? Math.floor(callsWithinBudget / perRep) : 0;
  }
  // "Fits" means the guard, every call at its full-precision reservation, would admit every call: the same sum the
  // runner checks, so the plan's decision and callsWithinBudget can never disagree.
  // The config is identified by its sha256 only: its `name` is config text and is never printed or written.
  return { configSha256: cfg.sha256 ?? null, prompts: prompts.length, tasks: cfg.tasks.length, controls: cfg.controls.length,
    promptIds: prompts.map(p => p.promptId), retryCells: retry ? queue.map(x => ({ model: x.m.id, promptId: x.p.promptId, rep: x.rep })) : null,
    reps: retry ? null : reps, retry, maxTokens, models: perModel, calls: queue.length, totalWorstUsd, budgetUsd, fitsBudget: budgetUsd == null ? null : callsWithinBudget === queue.length,
    callsWithinBudget, completeRepsWithinBudget };
}

export function planText(plan) {
  const L = [plan.retry
    ? `plan: config sha256 ${String(plan.configSha256).slice(0, 12)}, retry of the earlier log's failed or empty cells: ${plan.retry.queued} of ${plan.retry.cells} match these models and prompts, each at its original rep (--reps not used), max_tokens ${plan.maxTokens}`
    : `plan: config sha256 ${String(plan.configSha256).slice(0, 12)}, ${plan.tasks} tasks x 2 forms + ${plan.controls} controls = ${plan.prompts} prompts, ${plan.reps} reps, max_tokens ${plan.maxTokens}`];
  // The selection, named: every retry cell, or the prompt ids when --prompts selected fewer than the config has.
  if (plan.retryCells) for (const c of plan.retryCells) L.push(`  retry cell: ${c.model} ${c.promptId} rep ${c.rep}`);
  else if (plan.prompts < plan.tasks * 2 + plan.controls) L.push(`  prompts: ${plan.promptIds.join(', ')}`);
  for (const m of plan.models) L.push(`  ${m.id}  released ${m.created ?? '?'}  ${m.calls} calls  estimated worst case $${m.worstUsd.toFixed(4)}  ($/token prompt ${m.pricing.prompt}, completion ${m.pricing.completion})`);
  L.push(`total: ${plan.calls} calls, estimated worst case $${plan.totalWorstUsd.toFixed(4)} (one reservation per call, as each call is sent once and never retried; the guard's reservation estimate, not a forecast; the provider's tokenizer decides the bill)`);
  if (plan.budgetUsd != null) {
    const reps = plan.completeRepsWithinBudget == null ? '' : ` (${plan.completeRepsWithinBudget} complete reps)`;
    L.push(plan.fitsBudget ? `budget $${plan.budgetUsd}: fits the estimate` : `budget $${plan.budgetUsd}: below the estimated worst case. If every call cost its estimated worst case the guard would stop after ${plan.callsWithinBudget} calls${reps}; real calls usually cost less, so a run gets further but may still be cut. Raise --budget-usd or lower --reps / --max-tokens to fit the estimate`);
  }
  L.push('dry run: no key read, no model called, nothing written');
  return L.join('\n');
}

/**
 * The key must have the OpenRouter key shape and nothing else: `sk-or-v1-` and 64 lowercase hex characters. A file
 * holding anything else (a database URI, a dotenv line, another provider's key) is refused before any request header
 * is built, so its contents never leave the process. The shape also makes the key's text in a JSON log row exactly its
 * text in the file, so the redaction below finds every copy. Throws without showing it.
 */
const KEY_SHAPE = /^sk-or-v1-[0-9a-f]{64}$/;
export function checkKey(key) {
  if (typeof key !== 'string' || !KEY_SHAPE.test(key)) {
    throw new Error('the key file does not hold one key in the OpenRouter key format (sk-or-v1- and 64 lowercase hex characters); contents not shown');
  }
}

/** Never let the key reach a log line or a message, whatever an upstream response echoes. */
const redact = (v, key) => (typeof v === 'string' && key && v.includes(key) ? v.split(key).join('[redacted]') : v);

/** A usage.cost counts only when it is a finite number >= 0. */
const validCost = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const http4xx = s => typeof s === 'number' && s >= 400 && s < 500;

/**
 * What one call is charged, given its result and its reservation `w`:
 *   - a usage.cost that is a finite number >= 0: that cost;
 *   - an HTTP 4xx (a 429 included) whose body is OpenRouter's error payload (an `error` object with a string
 *     `message`) and carries no usage object and no generated content (no non-empty `choices`): zero, a confirmed
 *     refusal before generation (`refused: true`, set by call() only for such a body);
 *   - anything else: the reservation, because nothing shows the attempt was free. That covers an ambiguous upstream
 *     failure (a 5xx such as a 504 gateway timeout, a timeout, a network error after the request was sent: generation
 *     may have run and been billed), a 4xx whose body is truncated or not a JSON error, a 2xx with an unreadable or
 *     error body, and usage.cost null, "", negative or missing.
 */
export function charge(r, w) {
  const v = r.usage?.cost;
  if (validCost(v)) return { cost: v, source: 'usage.cost' };
  if (http4xx(r.status) && r.usage == null && r.refused === true) return { cost: 0, source: 'none (refused upstream)' };
  return { cost: w, source: 'worst case (no valid usage.cost)' };
}

/** The error text of an HTTP 200 whose reply has no visible text: a failed call, like any other failure. */
export const EMPTY_REPLY = 'empty reply (no text)';
/** The error text of an HTTP 200 whose message content is not a string (malformed): a failed call. */
export const NOT_TEXT = 'malformed reply (content is not text)';
/** The error text of an HTTP 200 whose finish_reason is "error": the reply is partial, a failed call. */
export const FINISH_ERROR = 'partial reply (finish_reason error)';

async function call({ fetchImpl, key, model, text, maxTokens, timeoutMs }) {
  const json = JSON.stringify({ model, messages: [{ role: 'user', content: text }], max_tokens: maxTokens, usage: { include: true } });
  const started = Date.now(), at = new Date().toISOString();
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    // One paid POST per call, never sent twice by the transport:
    //   - redirect 'error': a redirect is not followed (following it would send the paid request again); it fails the call;
    //   - a one-shot stream body: Node's fetch replays a POST after an HTTP 421 only when it can re-read the body, and a
    //     stream cannot be re-read. The explicit content-length keeps the request a plain, non-chunked body.
    const res = await fetchImpl(`${API}/chat/completions`, { method: 'POST', signal: ctl.signal, redirect: 'error', duplex: 'half',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(json)), 'x-title': 'odin-rnd recommendation-tracker' },
      body: new Blob([json]).stream() });
    const raw = await res.text(); let parsed = null; try { parsed = JSON.parse(raw); } catch { /* keep raw */ }
    const ms = Date.now() - started;
    const obj = parsed !== null && typeof parsed === 'object' ? parsed : null;
    const usage = obj?.usage ?? null;
    // `refused` records whether the body establishes a refusal: OpenRouter's documented error payload, an `error` that
    // is a plain object (not an array) with a string `message`. Any other shape ({"error":[]}, {"error":"x"}, a
    // message that is not a string) does not, so the call keeps its reservation.
    // A body that also carries generated content (a non-empty `choices`) does not establish a refusal either: generation
    // began, so the call keeps its reservation.
    const err = obj?.error;
    const noGeneration = obj?.choices == null || (Array.isArray(obj.choices) && obj.choices.length === 0);
    const refused = err !== null && typeof err === 'object' && !Array.isArray(err) && typeof err.message === 'string' && noGeneration;
    if (!res.ok || !obj || obj.error) return { ok: false, status: res.status, refused, error: redact(String(obj?.error?.message ?? raw), key).slice(0, 300), at, ms, usage };
    const ch = obj.choices?.[0] ?? {};
    const content = ch.message?.content ?? '';
    // Reply text must be a string: an object or any other type is a malformed reply. A reply that is not text, or has
    // no visible text, is a failed call (usage and charge kept), so it is never counted as a result.
    const isText = typeof content === 'string';
    // finish_reason "error": the provider stopped the generation on an error, so any text is partial: a failed call
    // (the partial text is kept in the row, never scored).
    const error = !isText ? NOT_TEXT : !content.trim() ? EMPTY_REPLY : ch.finish_reason === 'error' ? FINISH_ERROR : null;
    return { ok: !error, status: res.status, ...(error ? { error } : {}), at, ms, id: obj.id ?? null, servedModel: obj.model ?? null, provider: obj.provider ?? null,
      finishReason: ch.finish_reason ?? null, text: isText ? content : '', reasoning: ch.message?.reasoning ?? null, usage };
  } catch (e) {
    const error = e.name === 'AbortError' ? `timeout after ${timeoutMs} ms`
      : e.cause?.message === 'unexpected redirect' ? 'redirect refused: the request was not sent again'
        : redact(String(e.message), key).slice(0, 300);
    return { ok: false, status: null, error, at, ms: Date.now() - started, usage: null };
  } finally { clearTimeout(timer); }
}

/**
 * Claim the log `out` and the `reserve` paths (the record and the report) with an exclusive create before any request
 * (lib/safe-write.mjs): a path that already exists, or that is one of `inputs`, is refused, and so is a second process
 * racing for the same path. On a refusal nothing is sent; the files this call created are left in place and their
 * paths are on the error as `createdFiles` (claimFiles never removes a claimed path).
 * Returns the open descriptor of the log (the reserve files are closed).
 */
export function claimOutputs(out, reserve = [], inputs = []) {
  const labels = ['--out', 'the record path derived from --out', 'the report path derived from --out'];
  const { fds } = claimFiles([out, ...reserve].map((path, i) => ({ path, label: labels[i] ?? 'an output path' })), inputs);
  for (const fd of fds.slice(1)) closeSync(fd);
  return fds[0];
}

/**
 * Run the calls. `key` is the key text (the CLI reads it from a file); it is used only in the authorization header,
 * and every row is redacted before it is written. `calls` is the queue from buildQueue (the same one the plan showed);
 * without it the queue is built here. The log is `fd` when the caller already claimed it (the CLI claims every output
 * before it fetches the listing); otherwise `out` and the `reserve` paths are claimed here before any request.
 * Writes JSONL rows to the log: session, call..., budget-stop?, end. The calls are sent one at a time, in queue order,
 * and none is retried: a failed call is a call row with ok false (re-run it with --retry-empty-from). A row that cannot
 * be written ends the run there, before the next call is sent. The log descriptor is closed at the end.
 * Returns { calls, usable, spentUsd, stoppedByBudget, logText }: `usable` counts calls that came back ok with non-empty
 * text; `logText` is every line this run wrote to the log, byte for byte.
 */
export async function runCalls({ cfg, pinned, key, out, fd: claimedFd = null, reps, maxTokens, budgetUsd, timeoutMs = 180000, only = null,
  calls = null, reserve = [], inputs = [], fetchImpl = fetch, toolSha256 = null, log = () => {}, writeImpl = writeSync }) {
  if (!(budgetUsd > 0)) throw new Error('--budget-usd must be a positive number');
  if (!key) throw new Error('no key');
  checkKey(key);
  const { prompts, queue, retry } = calls ?? buildQueue({ cfg, pinned, reps, only });
  // One log, one session: the log and its record and report are claimed with an exclusive create before any request.
  const fd = claimedFd ?? claimOutputs(out, reserve, inputs);
  // Every line is also kept in memory, exactly as written, so the caller builds the record and the report from the
  // rows this run wrote, never by reopening the log by its name (another file may have taken that name since).
  const lines = [];
  const write = row => { const line = `${redact(JSON.stringify(row), key)}\n`; writeAll(fd, line, writeImpl); lines.push(line); };
  try {
    write({ kind: 'session', at: new Date().toISOString(), label: 'indicative, not a result', api: API, models: pinned,
      params: { max_tokens: maxTokens, temperature: 'model default', reasoning: 'model default', usage: { include: true } },
      reps: retry ? null : reps, budgetUsd, prompts: prompts.length, queued: queue.length, retryEmptyFrom: retry ? 'yes' : null,
      configVersion: cfg.version, configSha256: cfg.sha256 ?? null, toolSha256 });

    let spent = 0, stopped = false, done = 0, usable = 0;
    for (const [i, { rep, m, p }] of queue.entries()) {
      const w = worstCost(m, p.text, maxTokens);
      // Recorded spend plus this call's reservation must fit the budget before the call is sent.
      if (spent + w > budgetUsd) { stopped = true; write({ kind: 'budget-stop', at: new Date().toISOString(), spentUsd: +spent.toFixed(6), budgetUsd, next: { model: m.id, promptId: p.promptId, rep }, remaining: queue.length - i }); break; }
      const r = await call({ fetchImpl, key, model: m.id, text: p.text, maxTokens, timeoutMs });
      // Every call is charged (see charge()): an unknown price never counts as free.
      const c = charge(r, w);
      spent += c.cost;
      write({ kind: 'call', model: m.id, promptId: p.promptId, taskId: p.taskId, category: p.category, form: p.form, control: p.control, rep,
        promptSha256: sha256(p.text), ...r, costUsd: +c.cost.toFixed(8), costSource: c.source, spentUsd: +spent.toFixed(6) });
      done++;
      if (r.ok && String(r.text ?? '').trim()) usable++;
      // The progress line names the failure by its HTTP status only: the error text comes from a response body and
      // stays in the (redacted) log row.
      const how = r.ok ? 'ok' : r.error === EMPTY_REPLY ? 'failed (empty reply)' : r.error === NOT_TEXT ? 'failed (malformed reply)' : r.error === FINISH_ERROR ? 'failed (partial reply)' : r.status != null ? `failed (HTTP ${Number(r.status)})` : 'failed (no HTTP response: timeout, network error or refused redirect)';
      if (done % 20 === 0 || !r.ok) log(`${done} calls, $${spent.toFixed(4)} spent; last ${m.id} ${p.promptId} r${rep}: ${how}`);
    }
    write({ kind: 'end', at: new Date().toISOString(), calls: done, usable, spentUsd: +spent.toFixed(6), stoppedByBudget: stopped });
    return { calls: done, usable, spentUsd: +spent.toFixed(6), stoppedByBudget: stopped, logText: lines.join('') };
  } finally { closeSync(fd); }
}
