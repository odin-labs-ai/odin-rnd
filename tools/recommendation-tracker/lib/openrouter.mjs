// OpenRouter access for the recommendation tracker: the public model listing (pricing, release date), the plan and
// cost estimate, and the budget-guarded runner. `fetch` is injected everywhere, so the tests never touch the network.
//
// Budget guard: before each call the runner reserves that call's estimated worst-case price (prompt tokens counted as
// one per UTF-8 byte of the prompt plus a framing allowance, x the prompt price; + max_tokens x the higher of the
// completion and reasoning prices; + any per-request price) and does not send it when recorded spend + open
// reservations + this reservation would pass --budget-usd. The refusal is a row in the log. The reservation is an
// estimate: the provider's tokenizer and billing decide the final bill, so the recorded spend can end above the budget.
// The spend is the sum of each response's usage.cost when that is a finite number >= 0; otherwise the attempt is charged
// its reservation, except an HTTP error status (not 2xx) whose body carries no usage, which is charged zero.
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { promptList } from './config.mjs';

export const API = 'https://openrouter.ai/api/v1';
const sha256 = b => createHash('sha256').update(b).digest('hex');

/** The public model listing (no key needed). */
export async function fetchListing(fetchImpl = fetch) {
  const res = await fetchImpl(`${API}/models`);
  if (!res.ok) throw new Error(`OpenRouter /models answered ${res.status}`);
  const json = await res.json();
  return json.data ?? [];
}

/**
 * Pin each requested id to its listing entry. Throws when an id is not listed today, or when its prompt or completion
 * price is missing, not a number or negative (router ids list "-1"): the budget guard cannot bound such a model, so it
 * is refused rather than priced at zero.
 */
export function pinModels(listing, ids) {
  return ids.map(id => {
    const m = listing.find(x => x.id === id);
    if (!m) throw new Error(`model ${id} is not in OpenRouter's /api/v1/models listing`);
    const price = (key, required) => {
      const v = m.pricing?.[key];
      if (v == null || v === '') { if (required) throw new Error(`model ${id} lists no ${key} price; the budget guard cannot bound it`); return null; }
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) throw new Error(`model ${id} lists ${key} price "${v}"; the budget guard cannot bound it`);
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

/** Every call of a run, rep-major: every model and prompt of rep 1, then rep 2, ... */
export function callQueue(cfg, pinned, reps, only = null) {
  const prompts = promptList(cfg).filter(p => !only || only.has(p.promptId));
  const q = [];
  for (let rep = 1; rep <= reps; rep++) for (const m of pinned) for (const p of prompts) q.push({ rep, m, p });
  return { prompts, queue: q };
}

/**
 * The calls of a run, built once and used for both the plan and the run. With `retryEmptyFrom` (the text of an earlier
 * log) the queue is only the cells that failed or came back with no text there, each with its original rep number,
 * for the pinned models and the selected prompts; `reps` is then not used.
 */
export function buildQueue({ cfg, pinned, reps, only = null, retryEmptyFrom = null }) {
  const { prompts, queue } = callQueue(cfg, pinned, reps, only);
  if (retryEmptyFrom == null) return { prompts, queue, retry: null };
  const prior = String(retryEmptyFrom).split('\n').filter(Boolean).map(l => JSON.parse(l))
    .filter(r => r.kind === 'call' && (!r.ok || !String(r.text ?? '').trim()));
  const retryQueue = [];
  for (const r of prior) { const m = pinned.find(x => x.id === r.model), p = prompts.find(x => x.promptId === r.promptId); if (m && p) retryQueue.push({ rep: r.rep, m, p }); }
  return { prompts, queue: retryQueue, retry: { cells: prior.length, queued: retryQueue.length } };
}

/** The plan printed by plan and run --dry-run: calls, estimated worst case per model and in total, where the budget would stop it. */
export function buildPlan({ cfg, pinned, reps, maxTokens, budgetUsd = null, only = null, calls = null }) {
  const { prompts, queue, retry } = calls ?? buildQueue({ cfg, pinned, reps, only });
  const perModel = pinned.map(m => ({ id: m.id, created: m.created, pricing: m.pricing, calls: queue.filter(x => x.m === m).length,
    worstUsd: +queue.filter(x => x.m === m).reduce((s, x) => s + worstCost(m, x.p.text, maxTokens), 0).toFixed(6) }));
  const totalWorstUsd = +perModel.reduce((s, m) => s + m.worstUsd, 0).toFixed(6);
  let callsWithinBudget = null, completeRepsWithinBudget = null;
  if (budgetUsd != null) {
    let acc = 0; callsWithinBudget = 0;
    for (const x of queue) { const w = worstCost(x.m, x.p.text, maxTokens); if (acc + w > budgetUsd) break; acc += w; callsWithinBudget++; }
    const perRep = pinned.length * prompts.length;
    completeRepsWithinBudget = retry ? null : perRep ? Math.floor(callsWithinBudget / perRep) : 0;
  }
  return { config: cfg.name, configSha256: cfg.sha256 ?? null, prompts: prompts.length, tasks: cfg.tasks.length, controls: cfg.controls.length,
    reps: retry ? null : reps, retry, maxTokens, models: perModel, calls: queue.length, totalWorstUsd, budgetUsd, fitsBudget: budgetUsd == null ? null : totalWorstUsd <= budgetUsd,
    callsWithinBudget, completeRepsWithinBudget };
}

export function planText(plan) {
  const L = [plan.retry
    ? `plan: config ${plan.config} (sha256 ${String(plan.configSha256).slice(0, 12)}), retry of the earlier log's failed or empty cells: ${plan.retry.queued} of ${plan.retry.cells} match these models and prompts, each at its original rep (--reps not used), max_tokens ${plan.maxTokens}`
    : `plan: config ${plan.config} (sha256 ${String(plan.configSha256).slice(0, 12)}), ${plan.tasks} tasks x 2 forms + ${plan.controls} controls = ${plan.prompts} prompts, ${plan.reps} reps, max_tokens ${plan.maxTokens}`];
  for (const m of plan.models) L.push(`  ${m.id}  released ${m.created ?? '?'}  ${m.calls} calls  estimated worst case $${m.worstUsd.toFixed(4)}  ($/token prompt ${m.pricing.prompt}, completion ${m.pricing.completion})`);
  L.push(`total: ${plan.calls} calls, estimated worst case $${plan.totalWorstUsd.toFixed(4)} (the guard's reservation estimate, not a forecast; the provider's tokenizer decides the bill)`);
  if (plan.budgetUsd != null) {
    const reps = plan.completeRepsWithinBudget == null ? '' : ` (${plan.completeRepsWithinBudget} complete reps)`;
    L.push(plan.fitsBudget ? `budget $${plan.budgetUsd}: fits the estimate` : `budget $${plan.budgetUsd}: below the estimated worst case. If every call cost its estimated worst case the guard would stop after ${plan.callsWithinBudget} calls${reps}; real calls usually cost less, so a run gets further but may still be cut. Raise --budget-usd or lower --reps / --max-tokens to fit the estimate`);
  }
  L.push('dry run: no key read, no model called, nothing written');
  return L.join('\n');
}

/**
 * The key must be one line of visible ASCII (no quote, no backslash) of at least 16 characters, so its text in a
 * JSON log row is exactly its text in the file and the redaction below finds every copy. Throws without showing it.
 */
export function checkKey(key) {
  if (typeof key !== 'string' || !/^[\x21-\x7e]{16,}$/.test(key) || /["\\]/.test(key)) {
    throw new Error('the key file does not hold one key of at least 16 visible ASCII characters without quotes or backslashes (contents not shown)');
  }
}

/** Never let the key reach a log line or a message, whatever an upstream response echoes. */
const redact = (v, key) => (typeof v === 'string' && key && v.includes(key) ? v.split(key).join('[redacted]') : v);

/** A usage.cost counts only when it is a finite number >= 0. */
const validCost = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const http2xx = s => typeof s === 'number' && s >= 200 && s < 300;

/**
 * What one attempt is charged, given its result and its reservation `w`:
 *   - a usage.cost that is a finite number >= 0: that cost;
 *   - an HTTP error status (not 2xx) whose body carries no usage object: zero (refused upstream);
 *   - anything else (a 2xx with an unreadable or error body, usage.cost null, "", negative or missing, a timeout or a
 *     network error): the reservation, because nothing shows the attempt was free.
 */
export function charge(r, w) {
  const v = r.usage?.cost;
  if (validCost(v)) return { cost: v, source: 'usage.cost' };
  if (r.status != null && !http2xx(r.status) && r.usage == null) return { cost: 0, source: 'none (refused upstream)' };
  return { cost: w, source: 'worst case (no valid usage.cost)' };
}

async function call({ fetchImpl, key, model, text, maxTokens, timeoutMs }) {
  const body = { model, messages: [{ role: 'user', content: text }], max_tokens: maxTokens, usage: { include: true } };
  const started = Date.now(), at = new Date().toISOString();
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${API}/chat/completions`, { method: 'POST', signal: ctl.signal,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-title': 'odin-rnd recommendation-tracker' }, body: JSON.stringify(body) });
    const raw = await res.text(); let json = null; try { json = JSON.parse(raw); } catch { /* keep raw */ }
    const ms = Date.now() - started;
    const obj = json !== null && typeof json === 'object' ? json : null;
    const usage = obj?.usage ?? null;
    if (!res.ok || !obj || obj.error) return { ok: false, status: res.status, error: redact(String(obj?.error?.message ?? raw), key).slice(0, 300), at, ms, usage };
    const ch = obj.choices?.[0] ?? {};
    return { ok: true, status: res.status, at, ms, id: obj.id ?? null, servedModel: obj.model ?? null, provider: obj.provider ?? null,
      finishReason: ch.finish_reason ?? null, text: ch.message?.content ?? '', reasoning: ch.message?.reasoning ?? null, usage };
  } catch (e) {
    return { ok: false, status: null, error: e.name === 'AbortError' ? `timeout after ${timeoutMs} ms` : redact(String(e.message), key).slice(0, 300), at, ms: Date.now() - started, usage: null };
  } finally { clearTimeout(timer); }
}

/**
 * Claim every output path with an exclusive create before any request: the log `out` and the `reserve` paths (the
 * record and the report). A path that already exists (a file, a directory or a link) is refused, and so is a second
 * process racing for the same path. On a refusal the files this call created are removed and nothing is sent.
 * Returns the open descriptor of the log.
 */
export function claimOutputs(out, reserve = []) {
  const made = [];
  let fd = null;
  try {
    for (const [i, p] of [out, ...reserve].entries()) {
      mkdirSync(dirname(p), { recursive: true });
      let h;
      try { h = openSync(p, 'wx'); } catch (e) {
        if (e.code === 'EEXIST') throw new Error(`${i === 0 ? '--out' : 'output'} ${p} already exists; write each run to a new log (its record and report paths must be new too)`);
        throw e;
      }
      made.push(p);
      if (i === 0) fd = h; else closeSync(h);
    }
    return fd;
  } catch (e) {
    if (fd !== null) closeSync(fd);
    for (const p of made) { try { unlinkSync(p); } catch { /* already gone */ } }
    throw e;
  }
}

/**
 * Run the calls. `key` is the key text (the CLI reads it from a file); it is used only in the authorization header,
 * and every row is redacted before it is written. `calls` is the queue from buildQueue (the same one the plan showed);
 * without it the queue is built here. `reserve` names further output paths claimed with the log before any request.
 * Writes JSONL rows to `out`: session, call..., budget-stop?, end.
 * Returns { calls, usable, spentUsd, stoppedByBudget }: `usable` counts calls that came back ok with non-empty text.
 */
export async function runCalls({ cfg, pinned, key, out, reps, maxTokens, budgetUsd, concurrency = 4, timeoutMs = 180000, only = null,
  calls = null, reserve = [], fetchImpl = fetch, toolSha256 = null, sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {} }) {
  if (!(budgetUsd > 0)) throw new Error('--budget-usd must be a positive number');
  if (!key) throw new Error('no key');
  checkKey(key);
  const built = calls ?? buildQueue({ cfg, pinned, reps, only });
  const { prompts, retry } = built;
  const queue = [...built.queue];
  // One log, one session: the log and its record and report are claimed with an exclusive create before any request.
  const fd = claimOutputs(out, reserve);
  const write = row => writeSync(fd, `${redact(JSON.stringify(row), key)}\n`);
  try {
    write({ kind: 'session', at: new Date().toISOString(), label: 'indicative, not a result', api: API, models: pinned,
      params: { max_tokens: maxTokens, temperature: 'model default', reasoning: 'model default', usage: { include: true } },
      reps: retry ? null : reps, budgetUsd, concurrency, prompts: prompts.length, queued: queue.length, retryEmptyFrom: retry ? 'yes' : null,
      config: cfg.name, configVersion: cfg.version, configSha256: cfg.sha256 ?? null, toolSha256 });

    let spent = 0, reserved = 0, stopped = false, done = 0, usable = 0;
    async function worker() {
      while (queue.length && !stopped) {
        const { rep, m, p } = queue.shift();
        const w = worstCost(m, p.text, maxTokens);
        // In-flight calls hold their reservation, so parallel workers cannot together pass the budget's estimate.
        if (spent + reserved + w > budgetUsd) { stopped = true; write({ kind: 'budget-stop', at: new Date().toISOString(), spentUsd: +spent.toFixed(6), budgetUsd, next: { model: m.id, promptId: p.promptId, rep }, remaining: queue.length + 1 }); break; }
        reserved += w;
        let r, attempt = 0, cost = 0, retryStoppedByBudget = false;
        const sources = [];
        for (;;) {
          attempt++;
          r = await call({ fetchImpl, key, model: m.id, text: p.text, maxTokens, timeoutMs });
          // Every attempt is charged (see charge()): an unknown price never counts as free.
          const c = charge(r, w);
          sources.push(c.source);
          cost += c.cost; spent += c.cost;
          if (r.ok || ![429, 500, 502, 503, 504, null].includes(r.status) || attempt >= 3) break;
          // A retry is a new call: it must fit the budget like any other. This call's reservation stays held, and the
          // retry reserves its own worst case on top of it.
          if (spent + reserved + w > budgetUsd) { retryStoppedByBudget = true; break; }
          await sleep(4000 * attempt);
        }
        reserved -= w;
        write({ kind: 'call', model: m.id, promptId: p.promptId, taskId: p.taskId, category: p.category, form: p.form, control: p.control, rep, attempts: attempt,
          promptSha256: sha256(p.text), ...r, costUsd: +cost.toFixed(8), costSource: sources.join(' + '), retryStoppedByBudget, spentUsd: +spent.toFixed(6) });
        done++;
        if (r.ok && String(r.text ?? '').trim()) usable++;
        if (done % 20 === 0 || !r.ok) log(`${done} calls, $${spent.toFixed(4)} spent; last ${m.id} ${p.promptId} r${rep}: ${r.ok ? 'ok' : redact(String(r.error), key)}`);
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
    write({ kind: 'end', at: new Date().toISOString(), calls: done, usable, spentUsd: +spent.toFixed(6), stoppedByBudget: stopped });
    return { calls: done, usable, spentUsd: +spent.toFixed(6), stoppedByBudget: stopped };
  } finally { closeSync(fd); }
}
