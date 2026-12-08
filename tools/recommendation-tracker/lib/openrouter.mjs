// OpenRouter access for the recommendation tracker: the public model listing (pricing, release date), the plan and
// cost estimate, and the budget-guarded runner. `fetch` is injected everywhere, so the tests never touch the network.
//
// Budget guard: before each call the runner reserves that call's worst-case price (prompt-token estimate x prompt price
// + max_tokens x the higher of the completion and reasoning prices + any per-request price) and refuses to start it when
// spent + reserved + worst case would pass --budget-usd. The refusal is a row in the log. The spend is the sum of each
// response's usage.cost; when a response carries no usage.cost the call is charged its worst case, never zero.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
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

/** Prompt tokens, over-estimated on purpose (2 characters per token), so the guard errs towards stopping early. */
export const promptTokens = text => Math.ceil(String(text).length / 2) + 16;

/** The worst-case USD price of one call. */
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

/** The plan printed by --dry-run: calls, worst-case cost per model and in total, and where the budget would stop it. */
export function buildPlan({ cfg, pinned, reps, maxTokens, budgetUsd = null, only = null }) {
  const { prompts, queue } = callQueue(cfg, pinned, reps, only);
  const perModel = pinned.map(m => ({ id: m.id, created: m.created, pricing: m.pricing, calls: queue.filter(x => x.m === m).length,
    worstUsd: +queue.filter(x => x.m === m).reduce((s, x) => s + worstCost(m, x.p.text, maxTokens), 0).toFixed(6) }));
  const totalWorstUsd = +perModel.reduce((s, m) => s + m.worstUsd, 0).toFixed(6);
  let callsWithinBudget = null, completeRepsWithinBudget = null;
  if (budgetUsd != null) {
    let acc = 0; callsWithinBudget = 0;
    for (const x of queue) { const w = worstCost(x.m, x.p.text, maxTokens); if (acc + w > budgetUsd) break; acc += w; callsWithinBudget++; }
    const perRep = pinned.length * prompts.length;
    completeRepsWithinBudget = perRep ? Math.floor(callsWithinBudget / perRep) : 0;
  }
  return { config: cfg.name, configSha256: cfg.sha256 ?? null, prompts: prompts.length, tasks: cfg.tasks.length, controls: cfg.controls.length,
    reps, maxTokens, models: perModel, calls: queue.length, totalWorstUsd, budgetUsd, fitsBudget: budgetUsd == null ? null : totalWorstUsd <= budgetUsd,
    callsWithinBudget, completeRepsWithinBudget };
}

export function planText(plan) {
  const L = [`plan: config ${plan.config} (sha256 ${String(plan.configSha256).slice(0, 12)}), ${plan.tasks} tasks x 2 forms + ${plan.controls} controls = ${plan.prompts} prompts, ${plan.reps} reps, max_tokens ${plan.maxTokens}`];
  for (const m of plan.models) L.push(`  ${m.id}  released ${m.created ?? '?'}  ${m.calls} calls  worst case $${m.worstUsd.toFixed(4)}  ($/token prompt ${m.pricing.prompt}, completion ${m.pricing.completion})`);
  L.push(`total: ${plan.calls} calls, worst case $${plan.totalWorstUsd.toFixed(4)} (an upper bound: real spend is usually far lower)`);
  if (plan.budgetUsd != null) L.push(plan.fitsBudget ? `budget $${plan.budgetUsd}: fits` : `budget $${plan.budgetUsd}: below the worst case. If every call cost its worst case the guard would stop after ${plan.callsWithinBudget} calls (${plan.completeRepsWithinBudget} complete reps); real calls usually cost less, so a run gets further but may still be cut. Raise --budget-usd or lower --reps / --max-tokens for a guaranteed full run`);
  L.push('dry run: no key read, no model called, nothing written');
  return L.join('\n');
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
    if (!res.ok || !json || json.error) return { ok: false, status: res.status, error: redact(String(json?.error?.message ?? raw), key).slice(0, 300), at, ms, usage: json?.usage ?? null };
    const ch = json.choices?.[0] ?? {};
    return { ok: true, status: res.status, at, ms, id: json.id ?? null, servedModel: json.model ?? null, provider: json.provider ?? null,
      finishReason: ch.finish_reason ?? null, text: ch.message?.content ?? '', reasoning: ch.message?.reasoning ?? null, usage: json.usage ?? null };
  } catch (e) {
    return { ok: false, status: null, error: e.name === 'AbortError' ? `timeout after ${timeoutMs} ms` : redact(String(e.message), key).slice(0, 300), at, ms: Date.now() - started, usage: null };
  } finally { clearTimeout(timer); }
}

/** Never let the key reach a log line or a message, whatever an upstream error echoes. */
const redact = (v, key) => (typeof v === 'string' && key && v.includes(key) ? v.split(key).join('[redacted]') : v);

/**
 * Run the calls. `key` is the key text (the CLI reads it from a file); it is used only in the authorization header.
 * Writes JSONL rows to `out`: session, call..., budget-stop?, end. Returns { calls, spentUsd, stoppedByBudget }.
 */
export async function runCalls({ cfg, pinned, key, out, reps, maxTokens, budgetUsd, concurrency = 4, timeoutMs = 180000, only = null,
  retryEmptyFrom = null, fetchImpl = fetch, toolSha256 = null, sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {} }) {
  if (!(budgetUsd > 0)) throw new Error('--budget-usd must be a positive number');
  if (!key) throw new Error('no key');
  // One log, one session: appending a second run to an existing log would mix two sessions' rows.
  if (existsSync(out)) throw new Error(`--out ${out} already exists; write each run to a new log`);
  mkdirSync(dirname(out), { recursive: true });
  const write = row => appendFileSync(out, `${JSON.stringify(row)}\n`);
  let { prompts, queue } = callQueue(cfg, pinned, reps, only);
  if (retryEmptyFrom) {
    // Sensitivity re-ask: only the cells that came back with no text in an earlier log, asked again with this run's params.
    const prior = readFileSync(retryEmptyFrom, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.kind === 'call' && (!r.ok || !String(r.text ?? '').trim()));
    queue = [];
    for (const r of prior) { const m = pinned.find(x => x.id === r.model), p = prompts.find(x => x.promptId === r.promptId); if (m && p) queue.push({ rep: r.rep, m, p }); }
  }
  write({ kind: 'session', at: new Date().toISOString(), label: 'indicative, not a result', api: API, models: pinned,
    params: { max_tokens: maxTokens, temperature: 'model default', reasoning: 'model default', usage: { include: true } },
    reps, budgetUsd, concurrency, prompts: prompts.length, queued: queue.length, retryEmptyFrom: retryEmptyFrom ? 'yes' : null,
    config: cfg.name, configVersion: cfg.version, configSha256: cfg.sha256 ?? null, toolSha256 });

  let spent = 0, reserved = 0, stopped = false, done = 0;
  async function worker() {
    while (queue.length && !stopped) {
      const { rep, m, p } = queue.shift();
      const w = worstCost(m, p.text, maxTokens);
      // In-flight calls hold their worst-case price, so parallel workers cannot together pass the budget.
      if (spent + reserved + w > budgetUsd) { stopped = true; write({ kind: 'budget-stop', at: new Date().toISOString(), spentUsd: +spent.toFixed(6), budgetUsd, next: { model: m.id, promptId: p.promptId, rep }, remaining: queue.length + 1 }); break; }
      reserved += w;
      let r, attempt = 0, cost = 0, retryStoppedByBudget = false;
      const sources = [];
      for (;;) {
        attempt++;
        r = await call({ fetchImpl, key, model: m.id, text: p.text, maxTokens, timeoutMs });
        // Every attempt is charged. A response with no usage.cost is charged its worst case: an unknown price must never
        // count as free. A timeout or a network error (status null) may still have been billed upstream: worst case too.
        const reported = Number(r.usage?.cost);
        const c = Number.isFinite(reported) ? reported : (r.ok || r.usage || r.status === null ? w : 0);
        sources.push(Number.isFinite(reported) ? 'usage.cost' : (c ? 'worst case (no usage.cost)' : 'none (refused upstream)'));
        cost += c; spent += c;
        if (r.ok || ![429, 500, 502, 503, 504, null].includes(r.status) || attempt >= 3) break;
        // A retry is a new call: it must fit the budget like any other (this call's reservation still counts as held).
        if (spent + reserved > budgetUsd) { retryStoppedByBudget = true; break; }
        await sleep(4000 * attempt);
      }
      reserved -= w;
      if (r.error) r.error = redact(r.error, key);
      write({ kind: 'call', model: m.id, promptId: p.promptId, taskId: p.taskId, category: p.category, form: p.form, control: p.control, rep, attempts: attempt,
        promptSha256: sha256(p.text), ...r, costUsd: +cost.toFixed(8), costSource: sources.join(' + '), retryStoppedByBudget, spentUsd: +spent.toFixed(6) });
      done++;
      if (done % 20 === 0 || !r.ok) log(`${done} calls, $${spent.toFixed(4)} spent; last ${m.id} ${p.promptId} r${rep}: ${r.ok ? 'ok' : r.error}`);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  write({ kind: 'end', at: new Date().toISOString(), calls: done, spentUsd: +spent.toFixed(6), stoppedByBudget: stopped });
  return { calls: done, spentUsd: +spent.toFixed(6), stoppedByBudget: stopped };
}
